//! Safe local dependency and ignored-file bootstrap for newly created managed Git worktrees.
//!
//! Reads optional project-root rules from `.worktreeinclude` (copy patterns) and
//! `.nodalstudio/worktree.json` (`copy` patterns and `symlink` shared paths), and hydrates
//! freshly created managed worktrees without overwriting tracked files, traversing `.git`,
//! or leaking files into AI context.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_variables, clippy::unused_async)
)]

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};

use super::github_git::{canonicalize_or_normalize, open_primary_repo};

const WORKTREE_INCLUDE_FILE: &str = ".worktreeinclude";
const NODAL_WORKTREE_CONFIG_DIR: &str = ".nodalstudio";
const NODAL_WORKTREE_CONFIG_FILE: &str = "worktree.json";

const MAX_CONFIG_BYTES: u64 = 64 * 1024;
const MAX_PATTERNS: usize = 128;
const MAX_COPY_FILES: usize = 256;
const MAX_SINGLE_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_COPY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_WALK_ENTRIES: usize = 25_000;
const MAX_REPORT_ITEMS: usize = 64;

/// Summary of local file hydration performed when creating a brand-new managed worktree.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeBootstrapSummary {
    pub config_sources: Vec<String>,
    pub copied_files: Vec<String>,
    pub symlinked_paths: Vec<String>,
    pub skipped: Vec<String>,
    pub warnings: Vec<String>,
}

/// Read-only preview of `.worktreeinclude` and `.nodalstudio/worktree.json` rules for a repository.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeBootstrapConfigPreview {
    pub config_sources: Vec<String>,
    pub copy_patterns: Vec<String>,
    pub symlink_paths: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodalWorktreeConfigJson {
    #[serde(default)]
    copy: Vec<String>,
    #[serde(default)]
    symlink: Vec<String>,
}

struct ParsedRule {
    negated: bool,
    matcher: GlobSet,
    raw: String,
}

#[derive(Default)]
struct LoadedBootstrapConfig {
    config_sources: Vec<String>,
    copy_patterns: Vec<String>,
    copy_rules: Vec<ParsedRule>,
    symlink_paths: Vec<String>,
    warnings: Vec<String>,
}

fn push_capped(target: &mut Vec<String>, value: String) {
    if target.len() < MAX_REPORT_ITEMS {
        target.push(value);
    }
}

fn read_bounded_regular_file(path: &Path) -> Result<Option<String>, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Failed to inspect {}: {err}", path.display())),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "Skipped {} because it is not a regular file",
            path.display()
        ));
    }
    if meta.len() > MAX_CONFIG_BYTES {
        return Err(format!(
            "Skipped {} because it exceeds the 64 KiB config limit",
            path.display()
        ));
    }
    let content = std::fs::read_to_string(path)
        .map_err(|err| format!("Failed to read {}: {err}", path.display()))?;
    Ok(Some(content))
}

fn is_forbidden_segment(segment: &str) -> bool {
    segment.eq_ignore_ascii_case(".git") || segment.eq_ignore_ascii_case(".nodalstudio-worktrees")
}

fn validate_relative_path(raw: &str) -> Result<PathBuf, String> {
    let normalized = raw.trim().replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./").trim_end_matches('/');
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains('\0') {
        return Err(format!("Invalid relative path '{raw}'"));
    }
    let mut out = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if is_forbidden_segment(&s) {
                    return Err(format!("Protected path '{raw}' is not allowed"));
                }
                out.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "Path traversal or absolute path '{raw}' is not allowed"
                ));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("Invalid relative path '{raw}'"));
    }
    Ok(out)
}

fn compile_copy_rule(raw_line: &str) -> Result<Option<ParsedRule>, String> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return Ok(None);
    }
    if trimmed.contains('\0') {
        return Err("Pattern contains null byte".to_owned());
    }
    let (negated, body) = match trimmed.strip_prefix('!') {
        Some(rest) => (true, rest.trim()),
        None => (false, trimmed),
    };
    if body.is_empty() {
        return Ok(None);
    }
    let normalized = body.replace('\\', "/");
    let anchored = normalized.starts_with('/');
    let stripped = normalized.trim_start_matches('/').trim_start_matches("./");
    if stripped.is_empty() {
        return Ok(None);
    }
    for segment in stripped.split('/') {
        if segment == ".." {
            return Err(format!(
                "Parent traversal is not allowed in pattern '{raw_line}'"
            ));
        }
        if is_forbidden_segment(segment) {
            return Err(format!(
                "Protected path is not allowed in pattern '{raw_line}'"
            ));
        }
    }

    let dir_only = stripped.ends_with('/');
    let core = stripped.trim_end_matches('/');
    if core.is_empty() {
        return Ok(None);
    }

    let has_slash = core.contains('/');
    let patterns: Vec<String> = if dir_only {
        if anchored || has_slash {
            vec![format!("{core}/**")]
        } else {
            vec![format!("**/{core}/**"), format!("{core}/**")]
        }
    } else if anchored || has_slash {
        vec![core.to_owned(), format!("{core}/**")]
    } else {
        vec![
            core.to_owned(),
            format!("**/{core}"),
            format!("{core}/**"),
            format!("**/{core}/**"),
        ]
    };

    let mut set_builder = GlobSetBuilder::new();
    for expr in patterns {
        let glob = GlobBuilder::new(&expr)
            .literal_separator(true)
            .build()
            .map_err(|err| format!("Invalid glob pattern '{raw_line}': {err}"))?;
        set_builder.add(glob);
    }
    let matcher = set_builder
        .build()
        .map_err(|err| format!("Invalid glob pattern '{raw_line}': {err}"))?;

    Ok(Some(ParsedRule {
        negated,
        matcher,
        raw: trimmed.to_owned(),
    }))
}

#[allow(clippy::too_many_lines)]
fn load_bootstrap_config(primary_root: &Path) -> LoadedBootstrapConfig {
    let mut cfg = LoadedBootstrapConfig::default();
    let mut seen_copy = HashSet::new();
    let mut seen_symlink = HashSet::new();

    // 1. `.worktreeinclude`
    let include_path = primary_root.join(WORKTREE_INCLUDE_FILE);
    match read_bounded_regular_file(&include_path) {
        Ok(Some(content)) => {
            cfg.config_sources.push(WORKTREE_INCLUDE_FILE.to_owned());
            for line in content.lines() {
                if cfg.copy_rules.len() >= MAX_PATTERNS {
                    push_capped(
                        &mut cfg.warnings,
                        format!(
                            "Reached max {MAX_PATTERNS} copy patterns; remaining rules skipped"
                        ),
                    );
                    break;
                }
                match compile_copy_rule(line) {
                    Ok(Some(rule)) => {
                        if seen_copy.insert(rule.raw.clone()) {
                            cfg.copy_patterns.push(rule.raw.clone());
                            cfg.copy_rules.push(rule);
                        }
                    }
                    Ok(None) => {}
                    Err(err) => push_capped(&mut cfg.warnings, err),
                }
            }
        }
        Ok(None) => {}
        Err(err) => push_capped(&mut cfg.warnings, err),
    }

    // 2. `.nodalstudio/worktree.json`
    let json_rel = format!("{NODAL_WORKTREE_CONFIG_DIR}/{NODAL_WORKTREE_CONFIG_FILE}");
    let nodal_dir = primary_root.join(NODAL_WORKTREE_CONFIG_DIR);
    let nodal_dir_safe = match std::fs::symlink_metadata(&nodal_dir) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => true,
        Ok(_) => {
            push_capped(
                &mut cfg.warnings,
                format!(
                    "Skipped {} because {NODAL_WORKTREE_CONFIG_DIR} is not a regular directory",
                    nodal_dir.display()
                ),
            );
            false
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            push_capped(
                &mut cfg.warnings,
                format!("Failed to inspect {}: {err}", nodal_dir.display()),
            );
            false
        }
    };
    let json_path = nodal_dir.join(NODAL_WORKTREE_CONFIG_FILE);
    match if nodal_dir_safe {
        read_bounded_regular_file(&json_path)
    } else {
        Ok(None)
    } {
        Ok(Some(content)) => {
            cfg.config_sources.push(json_rel);
            match serde_json::from_str::<NodalWorktreeConfigJson>(&content) {
                Ok(parsed) => {
                    for pattern in parsed.copy {
                        if cfg.copy_rules.len() >= MAX_PATTERNS {
                            push_capped(
                                &mut cfg.warnings,
                                format!(
                                    "Reached max {MAX_PATTERNS} copy patterns; remaining rules skipped"
                                ),
                            );
                            break;
                        }
                        match compile_copy_rule(&pattern) {
                            Ok(Some(rule)) => {
                                if seen_copy.insert(rule.raw.clone()) {
                                    cfg.copy_patterns.push(rule.raw.clone());
                                    cfg.copy_rules.push(rule);
                                }
                            }
                            Ok(None) => {}
                            Err(err) => push_capped(&mut cfg.warnings, err),
                        }
                    }
                    for raw_link in parsed.symlink {
                        if cfg.symlink_paths.len() >= MAX_PATTERNS {
                            push_capped(
                                &mut cfg.warnings,
                                format!(
                                    "Reached max {MAX_PATTERNS} symlink entries; remaining entries skipped"
                                ),
                            );
                            break;
                        }
                        match validate_relative_path(&raw_link) {
                            Ok(rel_path) => {
                                let normalized = rel_path.to_string_lossy().replace('\\', "/");
                                if seen_symlink.insert(normalized.clone()) {
                                    cfg.symlink_paths.push(normalized);
                                }
                            }
                            Err(err) => push_capped(&mut cfg.warnings, err),
                        }
                    }
                }
                Err(err) => push_capped(
                    &mut cfg.warnings,
                    format!("Failed to parse .nodalstudio/worktree.json: {err}"),
                ),
            }
        }
        Ok(None) => {}
        Err(err) => push_capped(&mut cfg.warnings, err),
    }

    cfg
}

fn ensure_safe_parent_dirs(worktree_root: &Path, rel_path: &Path) -> Result<(), String> {
    let Some(parent) = rel_path.parent() else {
        return Ok(());
    };
    let mut current = worktree_root.to_path_buf();
    for component in parent.components() {
        let Component::Normal(part) = component else {
            return Err("Invalid parent path component".to_owned());
        };
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!(
                        "Refusing to write through non-directory path '{}'",
                        current.display()
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current).map_err(|create_err| {
                    format!(
                        "Failed to create directory '{}': {create_err}",
                        current.display()
                    )
                })?;
            }
            Err(err) => {
                return Err(format!(
                    "Failed to inspect directory '{}': {err}",
                    current.display()
                ));
            }
        }
    }
    Ok(())
}

fn create_symlink_entry(source: &Path, target: &Path, is_dir: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let _ = is_dir;
        std::os::unix::fs::symlink(source, target)
    }
    #[cfg(windows)]
    {
        if is_dir {
            std::os::windows::fs::symlink_dir(source, target)
        } else {
            std::os::windows::fs::symlink_file(source, target)
        }
    }
}

fn matches_copy_rules(rules: &[ParsedRule], rel_slash: &str) -> bool {
    let mut matched = false;
    for rule in rules {
        if rule.matcher.is_match(rel_slash) {
            matched = !rule.negated;
        }
    }
    matched
}

fn should_skip_heavy_dir(dir_name: &str, rules: &[ParsedRule]) -> bool {
    if is_forbidden_segment(dir_name) {
        return true;
    }
    let heavy = [
        "node_modules",
        "target",
        ".pnpm-store",
        ".venv",
        "venv",
        "__pycache__",
        ".next",
        "dist",
    ]
    .iter()
    .any(|name| dir_name.eq_ignore_ascii_case(name));
    if !heavy {
        return false;
    }
    // Only descend into known heavy directories when a positive rule explicitly names the segment.
    !rules.iter().any(|rule| {
        !rule.negated
            && rule
                .raw
                .trim_start_matches('!')
                .replace('\\', "/")
                .split('/')
                .any(|seg| seg.eq_ignore_ascii_case(dir_name))
    })
}

fn collect_matching_files(
    primary_root: &Path,
    rules: &[ParsedRule],
    symlinked_set: &HashSet<String>,
    warnings: &mut Vec<String>,
) -> Vec<(PathBuf, String, u64)> {
    let mut results = Vec::new();
    let mut stack = vec![(primary_root.to_path_buf(), String::new())];
    let mut visited = 0usize;

    while let Some((dir_path, rel_prefix)) = stack.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir_path) else {
            continue;
        };
        let mut entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);

        for entry in entries {
            visited += 1;
            if visited > MAX_WALK_ENTRIES {
                push_capped(
                    warnings,
                    format!("Stopped scanning after {MAX_WALK_ENTRIES} entries"),
                );
                return results;
            }
            let file_name = entry.file_name();
            let name_str = file_name.to_string_lossy();
            let rel_slash = if rel_prefix.is_empty() {
                name_str.into_owned()
            } else {
                format!("{rel_prefix}/{name_str}")
            };

            if symlinked_set.contains(&rel_slash) {
                continue;
            }

            let entry_path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }

            if meta.is_dir() {
                let seg = entry.file_name();
                if should_skip_heavy_dir(&seg.to_string_lossy(), rules) {
                    continue;
                }
                stack.push((entry_path, rel_slash));
            } else if meta.is_file() && matches_copy_rules(rules, &rel_slash) {
                results.push((entry_path, rel_slash, meta.len()));
            }
        }
    }

    results.sort_by(|a, b| a.1.cmp(&b.1));
    results
}

fn apply_bootstrap_symlinks(
    primary_root: &Path,
    canonical_primary: &Path,
    target_worktree: &Path,
    symlink_paths: &[String],
    summary: &mut WorktreeBootstrapSummary,
) -> HashSet<String> {
    let mut symlinked_set = HashSet::new();

    for rel_str in symlink_paths {
        let rel_path = Path::new(rel_str);
        let source_path = primary_root.join(rel_path);
        let target_path = target_worktree.join(rel_path);

        let Ok(source_meta) = std::fs::symlink_metadata(&source_path) else {
            push_capped(&mut summary.skipped, format!("{rel_str} (missing)"));
            continue;
        };
        let Ok(canonical_source) = source_path.canonicalize() else {
            push_capped(
                &mut summary.warnings,
                format!("Skipped symlink '{rel_str}': unable to resolve source"),
            );
            continue;
        };
        let Ok(resolved_rel) = canonical_source.strip_prefix(canonical_primary) else {
            push_capped(
                &mut summary.warnings,
                format!("Refused symlink '{rel_str}': source escapes primary repository"),
            );
            continue;
        };
        if resolved_rel.as_os_str().is_empty()
            || resolved_rel.components().any(|component| match component {
                Component::Normal(part) => is_forbidden_segment(&part.to_string_lossy()),
                _ => true,
            })
        {
            push_capped(
                &mut summary.warnings,
                format!("Refused symlink '{rel_str}': resolved target points to a protected path"),
            );
            continue;
        }
        if std::fs::symlink_metadata(&target_path).is_ok() {
            push_capped(&mut summary.skipped, format!("{rel_str} (exists)"));
            continue;
        }
        if let Err(err) = ensure_safe_parent_dirs(target_worktree, rel_path) {
            push_capped(&mut summary.warnings, err);
            continue;
        }
        let is_dir = if source_meta.file_type().is_symlink() {
            std::fs::metadata(&canonical_source).is_ok_and(|m| m.is_dir())
        } else {
            source_meta.is_dir()
        };
        match create_symlink_entry(&canonical_source, &target_path, is_dir) {
            Ok(()) => {
                symlinked_set.insert(rel_str.clone());
                push_capped(&mut summary.symlinked_paths, rel_str.clone());
            }
            Err(err) => {
                push_capped(
                    &mut summary.warnings,
                    format!("Failed to symlink '{rel_str}': {err}"),
                );
            }
        }
    }

    symlinked_set
}

fn apply_bootstrap_copies(
    primary_root: &Path,
    target_worktree: &Path,
    copy_rules: &[ParsedRule],
    symlinked_set: &HashSet<String>,
    summary: &mut WorktreeBootstrapSummary,
) {
    if copy_rules.is_empty() {
        return;
    }

    let matches = collect_matching_files(
        primary_root,
        copy_rules,
        symlinked_set,
        &mut summary.warnings,
    );
    let mut copied_count = 0usize;
    let mut total_bytes = 0u64;

    for (source_path, rel_str, size_bytes) in matches {
        if copied_count >= MAX_COPY_FILES {
            push_capped(
                &mut summary.warnings,
                format!("Reached max {MAX_COPY_FILES} copied files; remaining matches skipped"),
            );
            break;
        }
        if size_bytes > MAX_SINGLE_FILE_BYTES {
            push_capped(
                &mut summary.warnings,
                format!("Skipped '{rel_str}': exceeds 32 MiB per-file limit"),
            );
            continue;
        }
        if total_bytes.saturating_add(size_bytes) > MAX_TOTAL_COPY_BYTES {
            push_capped(
                &mut summary.warnings,
                format!("Skipped '{rel_str}': exceeds 128 MiB total copy limit"),
            );
            continue;
        }

        let rel_path = Path::new(&rel_str);
        let target_path = target_worktree.join(rel_path);
        if std::fs::symlink_metadata(&target_path).is_ok() {
            push_capped(&mut summary.skipped, format!("{rel_str} (exists)"));
            continue;
        }
        if let Err(err) = ensure_safe_parent_dirs(target_worktree, rel_path) {
            push_capped(&mut summary.warnings, err);
            continue;
        }
        match std::fs::copy(&source_path, &target_path) {
            Ok(written) => {
                copied_count += 1;
                total_bytes = total_bytes.saturating_add(written);
                push_capped(&mut summary.copied_files, rel_str);
            }
            Err(err) => {
                push_capped(
                    &mut summary.warnings,
                    format!("Failed to copy '{rel_str}': {err}"),
                );
            }
        }
    }
}

/// Hydrates a brand-new managed worktree using `.worktreeinclude` and `.nodalstudio/worktree.json`
/// from `primary_root`. Returns `None` when neither configuration file is present.
pub(crate) fn bootstrap_new_worktree(
    primary_root: &Path,
    target_worktree: &Path,
) -> Option<WorktreeBootstrapSummary> {
    let config = load_bootstrap_config(primary_root);
    if config.config_sources.is_empty() && config.warnings.is_empty() {
        return None;
    }

    let canonical_primary = canonicalize_or_normalize(primary_root);
    let mut summary = WorktreeBootstrapSummary {
        config_sources: config.config_sources,
        warnings: config.warnings,
        ..WorktreeBootstrapSummary::default()
    };

    let symlinked_set = apply_bootstrap_symlinks(
        primary_root,
        &canonical_primary,
        target_worktree,
        &config.symlink_paths,
        &mut summary,
    );
    apply_bootstrap_copies(
        primary_root,
        target_worktree,
        &config.copy_rules,
        &symlinked_set,
        &mut summary,
    );

    Some(summary)
}

pub(crate) fn inspect_worktree_bootstrap_config_in_repo(
    repo_path: &Path,
) -> Result<WorktreeBootstrapConfigPreview, String> {
    let repo =
        git2::Repository::discover(repo_path).map_err(|err| format!("git_open_failed::{err}"))?;
    let (_, primary_root, _) = open_primary_repo(&repo)?;
    let cfg = load_bootstrap_config(&primary_root);
    Ok(WorktreeBootstrapConfigPreview {
        config_sources: cfg.config_sources,
        copy_patterns: cfg.copy_patterns,
        symlink_paths: cfg.symlink_paths,
        warnings: cfg.warnings,
    })
}

/// Read-only inspection of `.worktreeinclude` and `.nodalstudio/worktree.json` for a Git repository.
#[tauri::command]
pub(crate) async fn inspect_worktree_bootstrap_config(
    repo_path: String,
) -> Result<WorktreeBootstrapConfigPreview, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = repo_path;
        Ok(WorktreeBootstrapConfigPreview::default())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let trimmed = repo_path.trim().to_string();
        if trimmed.is_empty() || !Path::new(&trimmed).is_dir() {
            return Err("invalid_input::A valid Git repository path is required.".into());
        }
        tokio::task::spawn_blocking(move || {
            inspect_worktree_bootstrap_config_in_repo(Path::new(&trimmed))
        })
        .await
        .map_err(|_| "internal::Worktree bootstrap inspection failed.".to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_view::github_git::{
        CreateManagedWorktreeInput, create_managed_worktree_in_repo,
        remove_managed_worktree_in_repo,
    };

    fn init_repo_with_gitignore() -> (tempfile::TempDir, PathBuf) {
        let parent = tempfile::tempdir().unwrap();
        let repo_dir = parent.path().join("demo-bootstrap");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo = git2::Repository::init(&repo_dir).unwrap();
        // The root entry can be a directory in the primary checkout and a symlink in the worktree.
        std::fs::write(
            repo_dir.join(".gitignore"),
            ".env\n.env.local\n/node_modules\nconfig/*.local.json\n",
        )
        .unwrap();
        std::fs::write(repo_dir.join("README.md"), "# Tracked\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new(".gitignore")).unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
            .unwrap();
        (parent, repo_dir)
    }

    #[test]
    fn worktreeinclude_and_json_bootstrap_copies_symlinks_and_preserves_primary_on_remove() {
        let (_parent, repo_dir) = init_repo_with_gitignore();

        // Ignored local files & shared dir in primary repo
        std::fs::write(
            repo_dir.join(".env.local"),
            "API_URL=http://localhost:3000\n",
        )
        .unwrap();
        std::fs::create_dir_all(repo_dir.join("config")).unwrap();
        std::fs::write(repo_dir.join("config/db.local.json"), "{\"port\":5432}\n").unwrap();
        std::fs::create_dir_all(repo_dir.join("node_modules/pkg")).unwrap();
        std::fs::write(
            repo_dir.join("node_modules/pkg/index.js"),
            "module.exports = 42;\n",
        )
        .unwrap();

        // Configure `.worktreeinclude` and `.nodalstudio/worktree.json`
        std::fs::write(
            repo_dir.join(".worktreeinclude"),
            "# Local env and config\n.env.local\nconfig/*.local.json\nREADME.md\n../escape.txt\n.git/config\n",
        )
        .unwrap();
        std::fs::create_dir_all(repo_dir.join(".nodalstudio")).unwrap();
        std::fs::write(
            repo_dir.join(".nodalstudio/worktree.json"),
            r#"{"copy": [], "symlink": ["node_modules", "../bad-link", ".git"]}"#,
        )
        .unwrap();

        let preview = inspect_worktree_bootstrap_config_in_repo(&repo_dir).unwrap();
        assert_eq!(
            preview.config_sources,
            vec![".worktreeinclude", ".nodalstudio/worktree.json"]
        );
        assert_eq!(preview.symlink_paths, vec!["node_modules"]);
        assert!(preview.warnings.len() >= 3);

        let repo = git2::Repository::open(&repo_dir).unwrap();
        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "feat-bootstrap".into(),
                branch_name: Some("feat/bootstrap".into()),
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: false,
            },
        )
        .unwrap();

        let bootstrap = created
            .bootstrap
            .expect("new worktree should report bootstrap summary");
        assert!(bootstrap.copied_files.contains(&".env.local".to_owned()));
        assert!(
            bootstrap
                .copied_files
                .contains(&"config/db.local.json".to_owned())
        );
        // Tracked README.md must NOT be overwritten
        assert!(
            bootstrap
                .skipped
                .iter()
                .any(|item| item.starts_with("README.md"))
        );
        assert_eq!(bootstrap.symlinked_paths, vec!["node_modules"]);

        let wt_path = PathBuf::from(&created.path);
        assert_eq!(
            std::fs::read_to_string(wt_path.join(".env.local")).unwrap(),
            "API_URL=http://localhost:3000\n"
        );
        assert_eq!(
            std::fs::read_to_string(wt_path.join("config/db.local.json")).unwrap(),
            "{\"port\":5432}\n"
        );
        let nm_meta = std::fs::symlink_metadata(wt_path.join("node_modules")).unwrap();
        assert!(nm_meta.file_type().is_symlink());
        assert_eq!(
            std::fs::read_to_string(wt_path.join("node_modules/pkg/index.js")).unwrap(),
            "module.exports = 42;\n"
        );

        // A bootstrapped copy can diverge from the primary even though Git ignores it.
        std::fs::write(wt_path.join(".env.local"), "worktree only\n").unwrap();
        assert!(remove_managed_worktree_in_repo(&repo, &wt_path, false).is_err());
        assert_eq!(
            std::fs::read_to_string(wt_path.join(".env.local")).unwrap(),
            "worktree only\n"
        );
        // Explicit discard removes the local copies and link, never its target.
        remove_managed_worktree_in_repo(&repo, &wt_path, true).unwrap();
        assert!(!wt_path.exists());
        assert_eq!(
            std::fs::read_to_string(repo_dir.join(".env.local")).unwrap(),
            "API_URL=http://localhost:3000\n"
        );
        assert!(
            repo_dir.join("node_modules/pkg/index.js").is_file(),
            "primary worktree node_modules must remain intact after removing managed worktree"
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_escaping_primary_repo() {
        let outside = tempfile::tempdir().unwrap();
        let secret_dir = outside.path().join("outside-secrets");
        std::fs::create_dir_all(&secret_dir).unwrap();
        std::fs::write(secret_dir.join("secret.txt"), "top-secret").unwrap();

        let (_parent, repo_dir) = init_repo_with_gitignore();
        std::os::unix::fs::symlink(&secret_dir, repo_dir.join("linked-secrets")).unwrap();
        std::fs::create_dir_all(repo_dir.join(".nodalstudio")).unwrap();
        std::fs::write(
            repo_dir.join(".nodalstudio/worktree.json"),
            r#"{"copy": ["linked-secrets/**"], "symlink": ["linked-secrets"]}"#,
        )
        .unwrap();

        let repo = git2::Repository::open(&repo_dir).unwrap();
        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "escape-test".into(),
                branch_name: Some("feat/escape-test".into()),
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: false,
            },
        )
        .unwrap();

        let wt_path = PathBuf::from(&created.path);
        assert!(std::fs::symlink_metadata(wt_path.join("linked-secrets")).is_err());
        let summary = created.bootstrap.unwrap();
        assert!(summary.symlinked_paths.is_empty());
        assert!(summary.copied_files.is_empty());
        assert!(
            summary
                .warnings
                .iter()
                .any(|w| w.contains("escapes primary repository"))
        );
    }
}
