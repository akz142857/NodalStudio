//! Host-controlled restoration from immutable lock data. No model-generated commands.
use super::{
    AppHandle, Execution, OrchestratorPlan, PipelineRun, ProcessLaunch, Value,
    WorkspaceFingerprint, compute_workspace_fingerprint, ensure_remote_ai_allowed, json,
};
use crate::commands::{
    agent_cli_driver::pipeline_test::run_tracked,
    agent_tools::{find_binary_on_system, resolved_shell_path_env},
};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

const BAD_LOCK: &str = "dependency_lock::Use committed, hash-locked public registry dependencies.";
const TARGET: &str =
    "dependency_target::The dependency directory must be Git-ignored, absent and untracked.";
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Python,
    Npm,
}
impl Kind {
    fn detect(diagnostic: &Value) -> Option<Self> {
        let line = diagnostic.as_str()?;
        if line.contains("ModuleNotFoundError: No module named") {
            Some(Self::Python)
        } else if [
            "Cannot find module",
            "Cannot find package",
            "ERR_MODULE_NOT_FOUND",
        ]
        .iter()
        .any(|s| line.contains(s))
        {
            Some(Self::Npm)
        } else {
            None
        }
    }
    fn target(self) -> &'static str {
        match self {
            Self::Python => ".deps",
            Self::Npm => "node_modules",
        }
    }
    fn lock(self) -> &'static str {
        match self {
            Self::Python => "requirements.txt",
            Self::Npm => "package-lock.json",
        }
    }
}

pub(super) fn supported(root: &str, diagnostic: &Value) -> bool {
    Kind::detect(diagnostic).is_some_and(|kind| Path::new(root).join(kind.lock()).is_file())
}

fn committed(root: &Path, name: &str) -> Result<Vec<u8>, String> {
    let p = root.join(name);
    if !p
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 4_194_304)
    {
        return Err(BAD_LOCK.into());
    }
    let content = fs::read(p).map_err(|_| BAD_LOCK)?;
    let original = std::process::Command::new("git")
        .args(["show", &format!("HEAD:{name}")])
        .current_dir(root)
        .output()
        .map_err(|_| BAD_LOCK)?;
    if !original.status.success() || original.stdout != content {
        return Err(BAD_LOCK.into());
    }
    Ok(content)
}

fn check_destination(root: &Path, kind: Kind) -> Result<(), String> {
    if !matches!(root.join(kind.target()).symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
    {
        return Err(TARGET.into());
    }
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
    };
    if !git(&["check-ignore", "--quiet", &format!("{}/", kind.target())])
        .is_ok_and(|o| o.status.success())
        || !git(&["ls-files", "--", kind.target()])
            .is_ok_and(|o| o.status.success() && o.stdout.is_empty())
    {
        return Err(TARGET.into());
    }
    Ok(())
}

fn requirements(raw: &[u8]) -> Result<Vec<String>, String> {
    let rule=regex::Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*==[0-9][a-zA-Z0-9._+!-]*(?:[ \t]+--hash=sha256:[a-fA-F0-9]{64})+$").expect("static rule");
    let text = std::str::from_utf8(raw)
        .map_err(|_| BAD_LOCK)?
        .replace("\\\r\n", " ")
        .replace("\\\n", " ");
    let lines: Vec<_> = text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
        .collect();
    if lines.is_empty() || lines.len() > 256 || !lines.iter().all(|s| rule.is_match(s)) {
        return Err(BAD_LOCK.into());
    }
    Ok(lines.into_iter().map(str::to_owned).collect())
}

// Only stage matching wheels, never arbitrary links from a project find-links directory.
fn stage_wheels(root: &Path, stage: &Path, pins: &[String]) -> bool {
    let cache = root.join("wheelhouse");
    if !cache.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return false;
    }
    let Ok(entries) = fs::read_dir(cache) else {
        return false;
    };
    let mut matched = std::collections::HashSet::new();
    for item in entries.flatten().take(512) {
        let path = item.path();
        if path.extension().is_none_or(|e| e != "whl")
            || !path
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() <= 32 * 1024 * 1024)
        {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let digest = format!("--hash=sha256:{:x}", Sha256::digest(&bytes));
        if let Some(index) = pins.iter().position(|s| s.contains(&digest))
            && fs::write(stage.join(item.file_name()), bytes).is_ok()
        {
            matched.insert(index);
        }
    }
    matched.len() == pins.len()
}

fn npm_lock(lock: &Value, manifest: &Value) -> bool {
    let Some(packages) = lock["packages"].as_object() else {
        return false;
    };
    if lock["lockfileVersion"] != 3
        || packages.len() < 2
        || packages.len() > 8192
        || manifest.get("workspaces").is_some()
        || !packages.contains_key("")
    {
        return false;
    }
    let safe_spec = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._~^*+-<>= |".contains(&c))
    };
    let safe_dependencies = |pkg: &Value| {
        [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ]
        .iter()
        .all(|k| {
            pkg.get(k).is_none_or(|v| {
                v.as_object()
                    .is_some_and(|deps| deps.values().all(|s| s.as_str().is_some_and(safe_spec)))
            })
        })
    };
    safe_dependencies(manifest)
        && packages.iter().all(|(key, p)| {
            safe_dependencies(p)
                && (key.is_empty()
                    || (key.starts_with("node_modules/")
                        && !key.contains("..")
                        && !key.contains('\\')
                        && p.get("link").is_none()
                        && p["resolved"].as_str().is_some_and(|s| {
                            s.starts_with("https://registry.npmjs.org/")
                                && Path::new(s)
                                    .extension()
                                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tgz"))
                                && !s.contains("..")
                                && !s.contains('\\')
                        })
                        && p["integrity"]
                            .as_str()
                            .and_then(|s| s.strip_prefix("sha512-"))
                            .is_some_and(|s| {
                                s.len() == 88
                                    && s.bytes()
                                        .all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c))
                            })))
        })
}

fn prepare(root: &Path, stage: &Path, kind: Kind) -> Result<(Command, &'static str), String> {
    check_destination(root, kind)?;
    let lock = committed(root, kind.lock())?;
    let program = if kind == Kind::Python {
        "python3"
    } else {
        "npm"
    };
    let binary =
        find_binary_on_system(program).ok_or("dependency_tool::Package manager unavailable.")?;
    if !binary.is_absolute() || binary.starts_with(root) {
        return Err(BAD_LOCK.into());
    }
    let mut cmd = Command::new(binary);
    cmd.env_clear()
        .current_dir(stage)
        .env("HOME", stage)
        .env("PATH", resolved_shell_path_env().unwrap_or_default())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    if let Some(path) = std::env::var_os("SYSTEMROOT") {
        cmd.env("SYSTEMROOT", path);
    }
    let source = match kind {
        Kind::Python => {
            let pins = requirements(&lock)?;
            fs::write(stage.join(kind.lock()), pins.join("\n")).map_err(|_| BAD_LOCK)?;
            let cached = stage_wheels(root, stage, &pins);
            let native_tls = cfg!(target_os = "macos") && !cached;
            cmd.arg("-I");
            if native_tls {
                cmd.args(["-c", include_str!("packages/fetch_wheels.py")]);
            } else {
                cmd.args(["-m", "pip"]);
            }
            cmd.env(
                "PIP_CONFIG_FILE",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .args([
                "--isolated",
                "--disable-pip-version-check",
                "--no-input",
                "install",
                "--no-cache-dir",
                "--no-compile",
                "--no-deps",
                "--only-binary=:all:",
                "--require-hashes",
                "--target",
                kind.target(),
                "-r",
                kind.lock(),
                "--find-links",
                ".",
            ]);
            if cached {
                cmd.arg("--no-index");
                "wheelhouse"
            } else {
                if !native_tls {
                    cmd.args(["--index-url", "https://pypi.org/simple/"]);
                }
                "pypi"
            }
        }
        Kind::Npm => {
            let manifest = committed(root, "package.json")?;
            if !npm_lock(
                &serde_json::from_slice(&lock).map_err(|_| BAD_LOCK)?,
                &serde_json::from_slice(&manifest).map_err(|_| BAD_LOCK)?,
            ) {
                return Err(BAD_LOCK.into());
            }
            fs::write(stage.join("package.json"), manifest).map_err(|_| BAD_LOCK)?;
            fs::write(stage.join(kind.lock()), lock).map_err(|_| BAD_LOCK)?;
            cmd.env("NODE_USE_SYSTEM_CA", "1").args([
                "ci",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--prefer-offline",
                "--no-bin-links",
                "--registry=https://registry.npmjs.org",
                "--fetch-retries=1",
            ]);
            "npm"
        }
    };
    Ok((cmd, source))
}

pub(super) async fn restore(
    app: &AppHandle,
    plan: &OrchestratorPlan,
    execution: &Execution,
    run: &PipelineRun,
    before: &WorkspaceFingerprint,
    evidence: &Value,
) -> Result<Value, String> {
    let kind = Kind::detect(&evidence["detail"]).ok_or(BAD_LOCK)?;
    let root = Path::new(&plan.worktree_path);
    let stage = tempfile::tempdir()
        .map_err(|_| "dependency_setup::Cannot prepare isolated installation.")?;
    let checkout = root.to_owned();
    let staging = stage.path().to_owned();
    let (cmd, source) = tokio::task::spawn_blocking(move || prepare(&checkout, &staging, kind))
        .await
        .map_err(|_| BAD_LOCK)??;
    ensure_remote_ai_allowed(&execution.store, None).await?;
    let output = Box::pin(run_tracked(
        app,
        &run.id,
        &plan.worktree_path,
        cmd,
        ProcessLaunch {
            #[cfg(unix)]
            worker_role: None,
            execution,
            before,
            model: None,
            evidence: None,
        },
        Duration::from_mins(3),
    ))
    .await?;
    if output.exit_code != Some(0) {
        return Err(format!(
            "dependency_setup::{source} failed. {}",
            super::delivery::tail(&output.content)
                .chars()
                .take(450)
                .collect::<String>()
        ));
    }
    if execution.cancel.is_cancelled() || execution.begin_result().await != Some(false) {
        return Err("cancelled::Installation stopped.".into());
    }
    execution.check_task().await?;
    let after = compute_workspace_fingerprint(&plan.worktree_path).await;
    if before.fingerprint != after.fingerprint || before.head_commit != after.head_commit {
        return Err("worktree_changed::Recheck dependency lock.".into());
    }
    check_destination(root, kind)?;
    let target = kind.target();
    fs::rename(stage.path().join(target), root.join(target)).map_err(
        |_| "dependency_setup::Cannot move verified dependencies to the task directory.",
    )?;
    if compute_workspace_fingerprint(&plan.worktree_path)
        .await
        .fingerprint
        != before.fingerprint
    {
        return Err("contract_violation::Unexpected checkout change during setup.".into());
    }
    Ok(
        json!({"mode":"recovery","status":"completed","afterFingerprint":after.fingerprint,"headCommit":after.head_commit,"source":source,"target":target,"exitCode":0,"hashVerified":true}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_pinned_wheels_without_directives_can_reach_pip() {
        let hash = "a".repeat(64);
        let valid = format!("tinycss2==1.4.0 --hash=sha256:{hash}");
        assert_eq!(requirements(valid.as_bytes()).unwrap(), vec![valid.clone()]);
        for value in [
            "tinycss2==1.4.0",
            "-r other",
            "pkg @ file:///local",
            "--index-url https://example.org",
            "x>=1",
            "--extra-index-url http://localhost",
            "../pkg.whl",
            "-e .",
        ] {
            assert!(requirements(format!("{valid}\n{value}").as_bytes()).is_err());
        }
    }
    #[tokio::test]
    #[ignore = "Downloads a pinned public npm tarball in a new isolated temporary directory"]
    async fn live_npm_restore_does_not_execute_scripts() {
        let dir = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let manifest = json!({"name":"restore-test","version":"1.0.0","dependencies":{"is-number":"7.0.0"},
            "scripts":{"postinstall":"node -e \"require('fs').writeFileSync('installs-ran','yes')\""}});
        let lock = json!({"name":"restore-test","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{
          "":manifest,"node_modules/is-number":{"version":"7.0.0","resolved":"https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz",
          "integrity":"sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng=="}}});
        let mut index = repo.index().unwrap();
        for (name, text) in [
            ("package.json", manifest.to_string()),
            ("package-lock.json", lock.to_string()),
            (".gitignore", "node_modules/\n".to_owned()),
        ] {
            fs::write(dir.path().join(name), text).unwrap();
            index.add_path(Path::new(name)).unwrap();
        }
        index.write().unwrap();
        let author = git2::Signature::now("QA", "test@example.invalid").unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        repo.commit(Some("HEAD"), &author, &author, "test", &tree, &[])
            .unwrap();
        let (mut command, _) = prepare(dir.path(), stage.path(), Kind::Npm).unwrap();
        let out = command.output().await.unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            stage
                .path()
                .join("node_modules/is-number/index.js")
                .is_file()
        );
        assert!(!stage.path().join("installs-ran").exists());
        assert!(!dir.path().join("node_modules").exists());
    }

    #[test]
    fn npm_refuses_links_git_sources_and_missing_integrity() {
        let manifest = json!({"dependencies":{"pkg":"1.0.0"}});
        let mut lock = json!({"lockfileVersion":3,"packages":{"":manifest,"node_modules/pkg":{
            "version":"1.0.0","resolved":"https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz","integrity":format!("sha512-{}==","A".repeat(86))}}});
        assert!(npm_lock(&lock, &manifest));
        for (field, value) in [
            ("link", json!(true)),
            ("integrity", Value::Null),
            ("resolved", json!("https://registry.npmjs.org.evil/pkg.tgz")),
            ("resolved", json!("file:///tmp/pkg.tgz")),
        ] {
            let mut modified = lock.clone();
            modified["packages"]["node_modules/pkg"][field] = value;
            assert!(!npm_lock(&modified, &manifest));
        }
        lock["packages"][""]["dependencies"]["pkg"] = json!("git+ssh://example.org");
        assert!(!npm_lock(&lock, &manifest));
    }
}
