//! Read-only planning hints. Report fixed labels only, never file contents, paths or environment values.
use crate::commands::agent_tools::find_binary_on_system;
use std::path::Path;

fn probe(root: &Path, available: impl Fn(&str) -> bool) -> String {
    let mut markers = Vec::new();
    let mut tools: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for (file, candidates) in [
        ("package.json", &["node", "npm"][..]),
        ("package-lock.json", &["npm"]),
        ("pnpm-lock.yaml", &["pnpm"]),
        ("yarn.lock", &["yarn"]),
        ("bun.lock", &["bun"]),
        ("pyproject.toml", &["python3", "pip"]),
        ("requirements.txt", &["python3", "pip"]),
        ("uv.lock", &["uv"]),
        ("poetry.lock", &["poetry"]),
        ("Cargo.toml", &["rustc", "cargo"]),
        ("Cargo.lock", &["cargo"]),
        ("go.mod", &["go"]),
        ("pom.xml", &["java", "mvn"]),
        ("gradlew", &["java"]),
        ("Gemfile", &["ruby", "bundle"]),
        ("Makefile", &["make"]),
        ("CMakeLists.txt", &["cmake"]),
    ] {
        if root
            .join(file)
            .symlink_metadata()
            .is_ok_and(|m| m.is_file())
        {
            markers.push(file);
            tools.extend(candidates.iter().copied());
        }
    }
    let dirs = ["node_modules", ".venv", "vendor"]
        .into_iter()
        .filter(|dir| root.join(dir).symlink_metadata().is_ok_and(|m| m.is_dir()))
        .collect::<Vec<_>>();
    let (found, missing): (Vec<_>, Vec<_>) = tools.into_iter().partition(|tool| available(tool));
    format!(
        "Read-only root probe ({}/{}): manifests {:?}, dependency directories {:?}, tools detected {:?}, not detected {:?}. Hints only. Verify versions, nested packages and actual readiness before relying on them.",
        std::env::consts::OS,
        std::env::consts::ARCH,
        markers,
        dirs,
        found,
        missing
    )
}

pub(super) async fn summary(root: String) -> String {
    tokio::task::spawn_blocking(move || {
        probe(Path::new(&root), |name| {
            find_binary_on_system(name).is_some()
        })
    })
    .await
    .unwrap_or_else(|_| "Environment probe unavailable. Check prerequisites directly.".into())
}

#[cfg(test)]
#[test]
fn detects_only_known_markers_without_reading_project_text() {
    let root = tempfile::tempdir().unwrap();
    for name in ["pnpm-lock.yaml", "package.json", ".env", "other-private"] {
        std::fs::write(root.path().join(name), "secret").unwrap();
    }
    let result = probe(root.path(), |name| name != "pnpm");
    assert!(result.contains("not detected [\"pnpm\"]") && result.contains("node"));
    assert!(!result.contains("secret") && !result.contains("private") && !result.contains(".env"));
}
