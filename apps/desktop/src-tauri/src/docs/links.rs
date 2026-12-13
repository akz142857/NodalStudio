//! Local-only navigation metadata. Never serialize excerpts or workspace records here.
use super::{Repository, Workspace, files, private_write, storage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Links {
    schema_version: u8,
    projects: Vec<(Uuid, String)>,
    sources: Vec<Source>,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Selection {
    from: usize,
    to: usize,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Source {
    repo: String,
    folder: Uuid,
    task: String,
    revision: u64,
    path: String,
    version: String,
    line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    range: Option<Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    excerpt_digest: Option<String>,
}

impl Source {
    // CodeMirror uses UTF-16 offsets in the normalized text, not byte offsets.
    fn anchor(&mut self, text: &str) -> Result<(), String> {
        self.excerpt_digest = None;
        let Some(range) = &self.range else {
            return Ok(());
        };
        let units: Vec<_> = text.encode_utf16().collect();
        let selected = units.get(range.from..range.to).ok_or("invalid")?;
        let excerpt = String::from_utf16(selected).map_err(|_| "invalid")?;
        if excerpt.trim().is_empty() {
            return Err("invalid".into());
        }
        let line = 1 + units[..range.from].iter().filter(|&&c| c == 10).count();
        self.line = Some(u32::try_from(line).map_err(|_| "invalid")?);
        self.excerpt_digest = Some(format!("{:x}", Sha256::digest(excerpt.as_bytes())));
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Change {
    Remember {
        id: Uuid,
        repo: String,
    },
    Unlink {
        folder: Uuid,
        repo: String,
    },
    Bind {
        id: Uuid,
        source: Source,
        previous: Option<Box<Source>>,
    },
    Forget {
        repo: String,
        task: String,
    },
}

fn read(path: &Path) -> Result<Links, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let data: Links = serde_json::from_slice(&bytes).map_err(|_| "invalid")?;
            if data.schema_version != 1 {
                return Err("invalid".into());
            }
            Ok(data)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Links {
            schema_version: 1,
            ..Links::default()
        }),
        Err(_) => Err("access".into()),
    }
}

// Called with Workspace::current locked. The file operation has already
// succeeded, so a missing or damaged sidecar must never make it look failed.
pub(super) fn moved(
    app: &tauri::AppHandle,
    folder: Uuid,
    from: &str,
    to: &str,
) -> Result<(), String> {
    let path = storage(app)?.join("links.json");
    let mut data = read(&path)?;
    if data.relocate(folder, from, to) {
        private_write(&path, &data)?;
    }
    Ok(())
}

impl Links {
    fn relocate(&mut self, folder: Uuid, from: &str, to: &str) -> bool {
        let mut changed = false;
        for source in self.sources.iter_mut().filter(|s| s.folder == folder) {
            if let Some(rest) = source
                .path
                .strip_prefix(from)
                .filter(|s| s.is_empty() || s.starts_with('/'))
            {
                // Preserve the original device/inode/content version. Opening the
                // new path still requires an exact match, even after a rename.
                source.path = format!("{to}{rest}");
                changed = true;
            }
        }
        changed
    }

    fn unlink(&mut self, folder: Uuid, repo: &str) {
        self.projects.retain(|(f, r)| *f != folder || r != repo);
        self.sources
            .retain(|s| s.folder != folder || s.repo != repo);
    }
    // Do not overwrite a link changed or cleared while the comparison was open.
    fn bind(&mut self, source: Source, previous: Option<&Source>) -> Result<(), String> {
        let current = self
            .sources
            .iter()
            .find(|s| s.repo == source.repo && s.task == source.task);
        if current == Some(&source) {
            return Ok(());
        }
        if current != previous {
            return Err("changed".into());
        }
        self.forget(&source.repo, &source.task);
        self.sources.push(source);
        Ok(())
    }

    fn forget(&mut self, repo: &str, task: &str) {
        self.sources.retain(|s| s.repo != repo || s.task != task);
    }
}

#[tauri::command]
pub(crate) async fn docs_links(
    app: tauri::AppHandle,
    change: Option<Change>,
) -> Result<Links, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        // Serialize with docs_action, including in-app renames.
        let state = app.state::<Workspace>();
        let slot = state.current.lock().map_err(|_| "access")?;
        let path = storage(&app)?.join("links.json");
        let mut data = read(&path)?;
        let Some(change) = change else {
            return Ok(data);
        };
        match change {
            Change::Unlink { folder, repo } => data.unlink(folder, &repo),
            Change::Forget { repo, task } => {
                let before = data.sources.len();
                data.forget(&repo, &task);
                if data.sources.len() == before {
                    return Ok(data);
                }
            }
            change => {
                let session = slot.as_ref().ok_or("access")?;
                let grant = &session.grant;
                match change {
                    Change::Remember { id, repo } if session.id == id => {
                        let pair = (grant.id, repo);
                        if !data.projects.contains(&pair) {
                            data.projects.push(pair);
                        }
                    }
                    Change::Bind {
                        id,
                        mut source,
                        previous,
                    } if session.id == id && source.folder == grant.id => {
                        let (repository, _) =
                            Repository::open_directory(&grant.path, Some(&grant.identity))
                                .map_err(|_| "access")?;
                        let file = files::read(&repository.dir, &source.path)?;
                        if file.version != source.version {
                            return Err("changed".into());
                        }
                        source.anchor(&file.text)?;
                        data.bind(source, previous.as_deref())?;
                    }
                    _ => return Err("access".into()),
                }
            }
        }
        private_write(&path, &data)?;
        Ok(data)
    })
    .await
    .map_err(|_| "access")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_links_remove_only_the_requested_pair_and_preserve_unknown_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("links.json");
        let mut data = read(&path).unwrap();
        let folder = Uuid::new_v4();
        for repo in ["shop", "billing"] {
            data.projects.push((folder, repo.into()));
            data.sources.push(Source {
                repo: repo.into(),
                folder,
                task: "same".into(),
                revision: 1,
                path: "a.md".into(),
                version: "v".into(),
                line: Some(3),
                range: None,
                excerpt_digest: None,
            });
        }
        private_write(&path, &data).unwrap();
        let mut restored = read(&path).unwrap();
        assert!(!restored.relocate(Uuid::new_v4(), "a.md", "other.md"));
        assert!(!restored.relocate(folder, "a", "b"));
        assert!(restored.relocate(folder, "a.md", "notes/b.md"));
        assert!(restored.relocate(folder, "notes", "archive"));
        assert_eq!(restored.sources[0].path, "archive/b.md");
        assert_eq!(restored.sources[0].version, "v");
        restored.unlink(folder, "shop");
        assert_eq!(restored.sources.len(), 1);
        assert_eq!(restored.sources[0].repo, "billing");
        assert_eq!(restored.projects.len(), 1);
        restored.forget("billing", "same");
        assert!(restored.sources.is_empty());
        data.schema_version = 2;
        private_write(&path, &data).unwrap();
        assert!(read(&path).is_err());
    }

    #[test]
    fn relink_rejects_a_concurrent_edit_or_unlink_and_allows_retries() {
        let folder = Uuid::new_v4();
        let source = |version: &str| -> Source {
            serde_json::from_value(serde_json::json!({
                "repo":"shop","task":"t","revision":1,"folder":folder,
                "path":"policy.md","version":version
            }))
            .unwrap()
        };
        let mut data = Links::default();
        data.bind(source("old"), None).unwrap();
        assert!(data.bind(source("new"), None).is_err());
        data.bind(source("new"), Some(&source("old"))).unwrap();
        data.bind(source("new"), Some(&source("old"))).unwrap();
        assert!(data.bind(source("stale"), Some(&source("old"))).is_err());
        assert_eq!(data.sources.len(), 1);
        assert_eq!(data.sources[0].version, "new");
        data.unlink(folder, "shop");
        assert!(data.bind(source("stale"), Some(&source("new"))).is_err());
        assert!(data.sources.is_empty());
    }

    #[test]
    fn legacy_links_and_exact_utf16_anchors_never_store_the_excerpt() {
        let mut source: Source = serde_json::from_value(serde_json::json!({
            "repo":"shop","task":"t","revision":1,"folder":Uuid::new_v4(),
            "path":"policy.md","version":"v","line":1
        }))
        .unwrap();
        assert!(source.range.is_none());
        source.range = Some(Selection { from: 3, to: 6 });
        source.anchor("📄\n退款期\n附录").unwrap();
        assert_eq!(source.line, Some(2));
        assert_eq!(
            source.excerpt_digest,
            Some(format!("{:x}", Sha256::digest("退款期".as_bytes())))
        );
        assert!(!serde_json::to_string(&source).unwrap().contains("退款期"));
        for (from, to) in [(0, 1), (2, 2), (3, 99), (6, 3)] {
            source.range = Some(Selection { from, to });
            assert!(source.anchor("📄\n退款期").is_err());
        }
    }
}
