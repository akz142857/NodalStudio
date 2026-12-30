//! Compare two immutable Git trees. The working directory, index and persistent
//! code graph can describe other revisions, so none supplies evidence here.
use std::{cell::OnceCell, collections::HashMap, str};

use git2::{DiffFile, DiffFindOptions, DiffOptions, FileMode, Oid, Repository};
use schema_model::DatabaseSnapshot;
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use super::{
    DetailedTableLookup, FileReferences, MAX_BYTES, ReviewState, STALE, UNAVAILABLE,
    inspect_authorized, inspect_sql, is_safe_mcp_relative_path,
};
use crate::{
    AppState,
    code_view::{review::open_git, table_links::classify_language_label},
    local_code_graph::{
        GraphSymbolRecord,
        overlay::{extract_tier0_file_edges, extract_tier0_file_symbols},
    },
};

const MAX_FILES: usize = 128;
const MAX_INPUT: usize = 4 * 1024 * 1024;
const MAX_OUTPUT: usize = 384 * 1024;
const MAX_CALLS: usize = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InspectRangeInput {
    project_id: Uuid,
    source_id: Uuid,
    snapshot_id: Uuid,
    base_sha: String,
    head_sha: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RangeImpact {
    base_sha: String,
    head_sha: String,
    total: usize,
    scanned: usize,
    partial: bool,
    files: Vec<RangeFile>,
    calls: Vec<Call>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RangeFile {
    path: String,
    previous_path: Option<String>,
    before: FileReferences,
    after: FileReferences,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Call {
    caller: String,
    line: u32,
    callee: String,
    target_line: u32,
    schema: String,
    table: String,
    before: bool,
}

struct CodeFile {
    path: String,
    text: String,
    symbols: Vec<GraphSymbolRecord>,
}

#[derive(Default)]
struct Side {
    files: Vec<CodeFile>,
    // The parser emits a location per candidate table. Only attach to a
    // one-hop call when that location falls inside this exact symbol.
    targets: HashMap<String, Vec<(u32, [String; 2])>>,
}

impl Side {
    fn inspect(&mut self, path: &str, text: &str, lookup: &DetailedTableLookup) -> FileReferences {
        let mut result = FileReferences {
            partial: true,
            ..FileReferences::default()
        };
        let symbols = if text.len() <= 64 * 1024 {
            extract_tier0_file_symbols(path, text)
        } else {
            Vec::new()
        };
        let can_trace = !symbols.is_empty() && symbols.len() <= 256;
        for link in lookup.scan_file(path, text) {
            if result.tables.len() >= super::MAX_TABLES {
                break;
            }
            result.add_key(&link.table_key, None, true);
            if can_trace
                && let Some(line) = link.line
                && let Some(symbol) = symbols
                    .iter()
                    .find(|s| s.start_line <= line && line <= s.end_line)
                && let Ok(key) = serde_json::from_str(&link.table_key)
            {
                self.targets
                    .entry(symbol.symbol_id.clone())
                    .or_default()
                    .push((line, key));
            }
        }
        if can_trace {
            self.files.push(CodeFile {
                path: path.to_owned(),
                text: text.to_owned(),
                symbols,
            });
        }
        result
    }

    fn calls(&self, result: &mut RangeImpact, before: bool, remaining: &mut usize) {
        if self.targets.is_empty() {
            return;
        }
        let mut ids = HashMap::<String, Vec<String>>::new();
        let mut symbols = HashMap::new();
        for sym in self.files.iter().flat_map(|file| &file.symbols) {
            ids.entry(sym.name.clone())
                .or_default()
                .push(sym.symbol_id.clone());
            symbols.insert(&sym.symbol_id, sym);
        }
        // Do not infer a specific callee from an ambiguous short name.
        ids.retain(|_, candidates| candidates.len() == 1);
        for file in &self.files {
            for edge in extract_tier0_file_edges(&file.path, &file.text, &file.symbols, &ids) {
                let Some(targets) = self.targets.get(&edge.to_symbol_id) else {
                    continue;
                };
                let Some(target) = symbols.get(&edge.to_symbol_id) else {
                    continue;
                };
                if target.rel_path == file.path {
                    continue;
                }
                for (target_line, [schema, table]) in targets {
                    let call = Call {
                        caller: file.path.clone(),
                        line: edge.line,
                        callee: target.rel_path.clone(),
                        target_line: *target_line,
                        schema: schema.clone(),
                        table: table.clone(),
                        before,
                    };
                    if result.calls.len() == MAX_CALLS || !reserve(&call, remaining) {
                        result.partial = true;
                        return;
                    }
                    result.calls.push(call);
                }
            }
        }
    }
}

fn reserve<T: Serialize>(item: &T, remaining: &mut usize) -> bool {
    let Ok(bytes) = serde_json::to_vec(item) else {
        return false;
    };
    let Some(rest) = remaining.checked_sub(bytes.len() + 1) else {
        return false;
    };
    *remaining = rest;
    true
}

struct Scan<'a> {
    db: &'a DatabaseSnapshot,
    repo: &'a Repository,
    lookup: OnceCell<DetailedTableLookup>,
    remaining: usize,
}

impl Scan<'_> {
    fn read(&mut self, file: &DiffFile<'_>, path: &str, side: &mut Side) -> Option<FileReferences> {
        if file.mode() == FileMode::Unreadable && file.id().is_zero() {
            return Some(FileReferences::default());
        }
        if !matches!(file.mode(), FileMode::Blob | FileMode::BlobExecutable) {
            return None;
        }
        let language = classify_language_label(path)?;
        let (bytes, kind) = self.repo.odb().ok()?.read_header(file.id()).ok()?;
        if bytes > MAX_BYTES || kind != git2::ObjectType::Blob {
            return None;
        }
        self.remaining = self.remaining.checked_sub(bytes)?;
        let blob = self.repo.find_blob(file.id()).ok()?;
        let text = str::from_utf8(blob.content()).ok()?;
        if text.contains('\0') {
            return None;
        }
        if language == "sql" {
            return Some(inspect_sql(text, self.db, &self.lookup));
        }
        Some(
            side.inspect(
                path,
                text,
                self.lookup
                    .get_or_init(|| DetailedTableLookup::for_review(self.db)),
            ),
        )
    }
}

fn safe_path(file: &DiffFile<'_>) -> Option<String> {
    let path = str::from_utf8(file.path_bytes()?).ok()?;
    (path.len() <= 4096 && is_safe_mcp_relative_path(path)).then(|| path.to_owned())
}

fn inspect_range(
    repo: &Repository,
    db: &DatabaseSnapshot,
    base: &str,
    head: &str,
) -> Result<RangeImpact, String> {
    let resolve = |id: &str| {
        if id.len() != 40 {
            return Err(STALE);
        }
        let oid = Oid::from_str(id).map_err(|_| STALE)?;
        repo.find_commit(oid).map_err(|_| STALE)
    };
    let base = resolve(base)?;
    let head = resolve(head)?;
    if base.id() != head.id()
        && !repo
            .graph_descendant_of(head.id(), base.id())
            .map_err(|_| STALE)?
    {
        return Err(STALE.into());
    }
    let mut diff = repo
        .diff_tree_to_tree(
            Some(&base.tree().map_err(|_| STALE)?),
            Some(&head.tree().map_err(|_| STALE)?),
            Some(DiffOptions::new().skip_binary_check(true)),
        )
        .map_err(|_| UNAVAILABLE)?;
    // Exact renames can be paired without reading unbounded blobs. An edited
    // rename can also be represented faithfully as a deletion plus an addition.
    if diff.deltas().len() <= MAX_FILES {
        diff.find_similar(Some(
            DiffFindOptions::new().renames(true).exact_match_only(true),
        ))
        .map_err(|_| UNAVAILABLE)?;
    }
    let total = diff.deltas().len();
    let mut result = RangeImpact {
        base_sha: base.id().to_string(),
        head_sha: head.id().to_string(),
        total,
        scanned: 0,
        partial: total > MAX_FILES,
        files: Vec::new(),
        calls: Vec::new(),
    };
    let mut scan = Scan {
        db,
        repo,
        lookup: OnceCell::new(),
        remaining: MAX_INPUT,
    };
    let (mut old, mut new) = (Side::default(), Side::default());
    let mut remaining = MAX_OUTPUT;
    for delta in diff.deltas().take(MAX_FILES) {
        let (left, right) = (delta.old_file(), delta.new_file());
        let (Some(previous), Some(path)) = (safe_path(&left), safe_path(&right)) else {
            result.partial = true;
            continue;
        };
        let before = scan.read(&left, &previous, &mut old);
        let after = scan.read(&right, &path, &mut new);
        if before.is_none() || after.is_none() {
            result.partial = true;
        }
        if (before.is_none() || left.id().is_zero()) && (after.is_none() || right.id().is_zero()) {
            continue;
        }
        let skipped = || FileReferences {
            partial: true,
            ..FileReferences::default()
        };
        let file = RangeFile {
            previous_path: (previous != path).then_some(previous),
            path,
            before: before.unwrap_or_else(skipped),
            after: after.unwrap_or_else(skipped),
        };
        result.partial |= file.before.partial || file.after.partial;
        if !reserve(&file, &mut remaining) {
            result.partial = true;
            break;
        }
        result.scanned += 1;
        result.files.push(file);
    }
    new.calls(&mut result, false, &mut remaining);
    old.calls(&mut result, true, &mut remaining);
    Ok(result)
}

#[tauri::command]
pub(crate) async fn inspect_code_range(
    input: InspectRangeInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
) -> Result<RangeImpact, String> {
    inspect_authorized(
        input.project_id,
        input.source_id,
        input.snapshot_id,
        &state.store,
        &review,
        move |project, db| {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            inspect_range(&repo, db, &input.base_sha, &input.head_sha)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::super::tests::snapshot;
    use super::*;
    use git2::Signature;

    fn commit(repo: &Repository, parent: Option<Oid>, files: &[(&str, &[u8], i32)]) -> Oid {
        let mut builder = repo.treebuilder(None).unwrap();
        for &(path, bytes, mode) in files {
            builder
                .insert(path, repo.blob(bytes).unwrap(), mode)
                .unwrap();
        }
        let tree = repo.find_tree(builder.write().unwrap()).unwrap();
        let sig = Signature::now("test", "dev@example.test").unwrap();
        let previous = parent.map(|id| repo.find_commit(id).unwrap());
        repo.commit(
            None,
            &sig,
            &sig,
            "fixture",
            &tree,
            &previous.iter().collect::<Vec<_>>(),
        )
        .unwrap()
    }

    #[test]
    fn range_never_borrows_another_branch_or_dirty_disk_and_keeps_both_sides() {
        let root = tempfile::tempdir().unwrap();
        let repo = Repository::init(root.path()).unwrap();
        let db = snapshot();
        let base = commit(
            &repo,
            None,
            &[
                ("old.sql", b"SELECT id FROM orders", 0o100_644),
                ("deleted.sql", b"SELECT name FROM accounts", 0o100_644),
            ],
        );
        let head = commit(
            &repo,
            Some(base),
            &[
                ("new.sql", b"SELECT id FROM orders", 0o100_644),
                ("added.sql", b"SELECT paid FROM orders", 0o100_644),
            ],
        );
        let other = commit(
            &repo,
            Some(base),
            &[("new.sql", b"SELECT id FROM accounts", 0o100_644)],
        );
        std::fs::write(root.path().join("new.sql"), b"SELECT id FROM public.audit").unwrap();
        let impact = inspect_range(&repo, &db, &base.to_string(), &head.to_string()).unwrap();
        assert!(!impact.partial && impact.total == 3 && impact.scanned == 3);
        let row = |path: &str| impact.files.iter().find(|f| f.path == path).unwrap();
        assert_eq!(row("new.sql").previous_path.as_deref(), Some("old.sql"));
        assert_eq!(row("new.sql").after.tables[0].table, "orders");
        assert_eq!(row("deleted.sql").before.tables[0].columns, ["name"]);
        assert_eq!(row("added.sql").after.tables[0].columns, ["paid"]);
        assert!(!serde_json::to_string(&impact).unwrap().contains("SELECT"));
        assert!(inspect_range(&repo, &db, &other.to_string(), &head.to_string()).is_err());
        assert!(inspect_range(&repo, &db, "HEAD", &head.to_string()).is_err());
        assert!(inspect_range(&repo, &db, &base.to_string(), &Oid::ZERO_SHA1.to_string()).is_err());
    }

    #[test]
    fn bounds_unsafe_large_and_non_text_paths() {
        let root = tempfile::tempdir().unwrap();
        let repo = Repository::init(root.path()).unwrap();
        let base = commit(&repo, None, &[]);
        let large = vec![b'x'; MAX_BYTES + 1];
        let entries = (0..=MAX_FILES)
            .map(|i| format!("query_{i}.sql"))
            .collect::<Vec<_>>();
        let mut files = vec![
            ("a.sql", &large[..], 0o100_644),
            ("b.sql", b"SELECT paid FROM orders", 0o120_000),
            ("c.sql", b"SELECT paid FROM orders\0", 0o100_644),
        ];
        files.extend(
            entries
                .iter()
                .map(|name| (name.as_str(), &b"SELECT id FROM accounts"[..], 0o100_644)),
        );
        let head = commit(&repo, Some(base), &files);
        let impact =
            inspect_range(&repo, &snapshot(), &base.to_string(), &head.to_string()).unwrap();
        assert!(impact.partial && impact.scanned == MAX_FILES - 3 && impact.total == MAX_FILES + 4);
        assert!(
            impact
                .files
                .iter()
                .all(|file| file.after.tables[0].table == "accounts")
        );
    }

    #[test]
    fn one_hop_calls_are_side_specific_and_never_guess_an_ambiguous_callee() {
        let root = tempfile::tempdir().unwrap();
        let repo = Repository::init(root.path()).unwrap();
        let base = commit(&repo, None, &[]);
        let mut files = vec![
            (
                "api.ts",
                &b"function handler() {\n  return queryOrders();\n}"[..],
                0o100_644,
            ),
            (
                "service.ts",
                br#"function queryOrders() {
  return db.query("SELECT id FROM orders");
}"#,
                0o100_644,
            ),
        ];
        let head = commit(&repo, Some(base), &files);
        let inspect = |a: Oid, b: Oid| {
            inspect_range(&repo, &snapshot(), &a.to_string(), &b.to_string()).unwrap()
        };
        let result = inspect(base, head);
        assert_eq!(result.calls.len(), 1);
        let call = &result.calls[0];
        assert_eq!(
            (
                &*call.caller,
                call.line,
                &*call.callee,
                &*call.table,
                call.before
            ),
            ("api.ts", 2, "service.ts", "orders", false)
        );
        files.push(("alt.ts", b"function queryOrders() {}", 0o100_644));
        let duplicate = commit(&repo, Some(head), &files);
        assert!(inspect(base, duplicate).calls.is_empty());
        let removed = commit(&repo, Some(head), &[]);
        assert!(inspect(head, removed).calls[0].before);
    }
}
