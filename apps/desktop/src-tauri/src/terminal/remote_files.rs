//! Read paths through a non-interactive channel of a managed SSH terminal.
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use uuid::Uuid;

use super::TerminalState;
use super::ssh_channel::{command, while_online};

const MAX_ENTRIES: usize = 2_000;
const MAX_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
const QUEUE_TIMEOUT: Duration = Duration::from_secs(5);
const READ_TIMEOUT: Duration = Duration::from_secs(20);
static READS: Semaphore = Semaphore::const_new(4);

// The path is stdin data. NUL separates names without parsing ls output or
// globbing the user's path. The nonce lets us skip any login banner on stdout.
const READ_INPUT_PATH: &str = "path=$(cat && printf .); path=${path%.};";
const TERMINAL_CWD: &str = include_str!("remote-cwd.sh");
const READ_PATH: &str = concat!(
    r#"case "$path" in ""|"~") path=$HOME;; "~/"*) path="$HOME/${path#??}";; /*) ;; *) path="./$path";; esac; "#,
    r#"case "$4" in d|a) if [ -d "$path" ]; then "#,
    r#"cd -P "$path"; test -r .; printf "%s\000d\000" "$1"; pwd -P; printf "\000"; "#,
    r#"count=0; for name in .? .??* *; do case "$name" in .|..) continue;; esac; "#,
    r#"if [ -d "$name" ]; then kind=d; elif [ -f "$name" ]; then kind=f; else continue; fi; "#,
    r#"printf "%s\000%s\000" "$kind" "$name"; count=$((count+1)); test "$count" -lt "$2" || break; done; "#,
    r#"exit 0; fi;; esac; "#,
    r#"case "$4" in f|a) if [ -f "$path" ]; then printf "%s\000f\000" "$1"; exec head -c "$3" < "$path"; fi;; esac; exit 1"#,
);

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteFilesError {
    Connection,
    Offline,
    InvalidPath,
    WorkingDirectoryUnavailable,
    Unavailable,
    NotText,
    Timeout,
    Busy,
}

#[derive(Debug, Clone, Copy, serde::Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemotePathKind {
    Directory,
    File,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub(crate) struct RemoteEntry {
    name: String,
    kind: RemotePathKind,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum RemotePath {
    Directory {
        path: String,
        entries: Vec<RemoteEntry>,
        truncated: bool,
    },
    File {
        text: String,
        truncated: bool,
    },
}

fn remote_command(
    nonce: &str,
    expected_kind: Option<RemotePathKind>,
    from_terminal: bool,
) -> String {
    let kind = match expected_kind {
        Some(RemotePathKind::Directory) => 'd',
        Some(RemotePathKind::File) => 'f',
        None => 'a',
    };
    let args = format!(
        "sh {nonce} {} {} {kind}",
        MAX_ENTRIES + 1,
        MAX_PREVIEW_BYTES + 1
    );
    if !from_terminal {
        return format!("sh -c 'set -eu; unset CDPATH; {READ_INPUT_PATH} {READ_PATH}' {args}");
    }

    let read_from_terminal = r#"cwd=$(terminal_cwd && printf .) || exit 3
cwd=${cwd%.}
if [ -z "$path" ]; then path=$cwd; else path=${cwd%/}/$path; fi"#;
    // Keep the script on one line for csh/tcsh and encode backslashes for
    // shells that interpret them inside single quotes, such as fish.
    let script = format!("set -eu; unset CDPATH\n{TERMINAL_CWD}\n{READ_INPUT_PATH}\n{read_from_terminal}\n{READ_PATH}")
        .replace('\\', "\\0134")
        .replace('\'', "\\0047")
        .replace('\n', "\\0012")
        .replace('!', "\\0041");
    format!(
        r#"sh -c 'script=$(printf "%b" "$1"); shift; exec sh -c "$script" "$@"' sh '{script}' {args}"#
    )
}

fn decode_directory(bytes: &[u8]) -> Result<RemotePath, RemoteFilesError> {
    let records = bytes
        .strip_suffix(b"\0")
        .ok_or(RemoteFilesError::Unavailable)?;
    let mut records = records.split(|&byte| byte == 0);
    let path = records
        .next()
        .and_then(|path| path.strip_suffix(b"\n"))
        .and_then(|path| std::str::from_utf8(path).ok())
        .filter(|path| path.starts_with('/'))
        .ok_or(RemoteFilesError::Unavailable)?;

    let mut entries = Vec::new();
    let mut truncated = false;
    for index in 0..=MAX_ENTRIES {
        let kind = match records.next() {
            Some(b"d") => RemotePathKind::Directory,
            Some(b"f") => RemotePathKind::File,
            Some(_) => return Err(RemoteFilesError::Unavailable),
            None => break,
        };
        let name = records.next().ok_or(RemoteFilesError::Unavailable)?;
        if index == MAX_ENTRIES {
            truncated = true;
            break;
        }
        if let Ok(name) = std::str::from_utf8(name)
            && !name.is_empty()
            && !name.contains('/')
            && !matches!(name, "." | "..")
        {
            entries.push(RemoteEntry {
                name: name.to_owned(),
                kind,
            });
        }
    }
    entries.sort_unstable_by(|left, right| {
        left.kind
            .cmp(&right.kind)
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(RemotePath::Directory {
        path: path.to_owned(),
        entries,
        truncated,
    })
}

fn decode_preview(bytes: &[u8]) -> Result<RemotePath, RemoteFilesError> {
    let truncated = bytes.len() > MAX_PREVIEW_BYTES;
    let prefix = &bytes[..bytes.len().min(MAX_PREVIEW_BYTES)];
    if prefix.contains(&0) {
        return Err(RemoteFilesError::NotText);
    }
    let text = match std::str::from_utf8(prefix) {
        Ok(text) => text,
        Err(error) if truncated && error.error_len().is_none() => {
            std::str::from_utf8(&prefix[..error.valid_up_to()])
                .map_err(|_| RemoteFilesError::NotText)?
        }
        Err(_) => return Err(RemoteFilesError::NotText),
    };
    Ok(RemotePath::File {
        text: text.to_owned(),
        truncated,
    })
}

fn decode_response(
    bytes: &[u8],
    nonce: &str,
    expected_kind: Option<RemotePathKind>,
) -> Result<RemotePath, RemoteFilesError> {
    let marker = format!("{nonce}\0");
    let start = bytes
        .windows(marker.len())
        .position(|part| part == marker.as_bytes())
        .ok_or(RemoteFilesError::Unavailable)?;
    let mut data = bytes[start + marker.len()..].splitn(2, |&byte| byte == 0);
    match (data.next(), data.next(), expected_kind) {
        (Some(b"d"), Some(bytes), None | Some(RemotePathKind::Directory)) => {
            decode_directory(bytes)
        }
        (Some(b"f"), Some(bytes), None | Some(RemotePathKind::File)) => decode_preview(bytes),
        _ => Err(RemoteFilesError::Unavailable),
    }
}

async fn read_path(
    socket: &Path,
    path: Option<&str>,
    expected_kind: Option<RemotePathKind>,
) -> Result<RemotePath, RemoteFilesError> {
    let from_terminal = path.is_none_or(|path| {
        !matches!(path, "" | "~") && !path.starts_with('/') && !path.starts_with("~/")
    });
    let nonce = Uuid::new_v4().simple().to_string();
    let mut child = command(socket)
        .arg(remote_command(&nonce, expected_kind, from_terminal))
        .spawn()
        .map_err(|_| RemoteFilesError::Connection)?;
    let mut input = child.stdin.take().ok_or(RemoteFilesError::Connection)?;
    let output = child.stdout.take().ok_or(RemoteFilesError::Connection)?;
    let send = async move {
        input
            .write_all(path.unwrap_or_default().as_bytes())
            .await
            .map_err(|_| RemoteFilesError::Connection)?;
        drop(input);
        Ok(())
    };
    let receive = async {
        let mut bytes = Vec::new();
        let count = output
            .take(MAX_RESPONSE_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| RemoteFilesError::Connection)?;
        if count as u64 > MAX_RESPONSE_BYTES {
            return Err(RemoteFilesError::Unavailable);
        }
        Ok(bytes)
    };
    let ((), bytes) = tokio::try_join!(send, receive)?;
    let status = child
        .wait()
        .await
        .map_err(|_| RemoteFilesError::Connection)?;
    match status.code() {
        Some(0) => decode_response(&bytes, &nonce, expected_kind),
        Some(3) if from_terminal => Err(RemoteFilesError::WorkingDirectoryUnavailable),
        Some(255) | None => Err(RemoteFilesError::Connection),
        _ => Err(RemoteFilesError::Unavailable),
    }
}

#[tauri::command]
pub(crate) async fn terminal_read_remote_path(
    app: AppHandle,
    state: State<'_, TerminalState>,
    session_id: Uuid,
    path: Option<String>,
    expected_kind: Option<RemotePathKind>,
) -> Result<RemotePath, RemoteFilesError> {
    if path
        .as_deref()
        .is_some_and(|path| path.len() > 4_096 || path.contains('\0'))
    {
        return Err(RemoteFilesError::InvalidPath);
    }
    let session = state
        .get(session_id)
        .map_err(|_| RemoteFilesError::Connection)?;
    let transport = session
        .ssh_transport()
        .map_err(|_| RemoteFilesError::Connection)?;
    let cancelled = transport.cancellation();
    let offline = app.state::<crate::AppState>().subscribe_offline();
    if crate::ops::is_offline_mode(&app)
        .await
        .map_err(|_| RemoteFilesError::Unavailable)?
    {
        return Err(RemoteFilesError::Offline);
    }
    tokio::select! {
        biased;
        () = cancelled.cancelled() => Err(RemoteFilesError::Connection),
        result = while_online(offline, RemoteFilesError::Offline, async {
            let _permit = tokio::time::timeout(QUEUE_TIMEOUT, READS.acquire())
                .await
                .map_err(|_| RemoteFilesError::Busy)?
                .map_err(|_| RemoteFilesError::Unavailable)?;
            tokio::time::timeout(READ_TIMEOUT, read_path(transport.socket_path(), path.as_deref(), expected_kind))
                .await
                .map_err(|_| RemoteFilesError::Timeout)?
        }) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_stop_at_a_utf8_boundary_and_reject_binary_data() {
        let mut bytes = vec![b'a'; MAX_PREVIEW_BYTES - 1];
        bytes.extend_from_slice("远".as_bytes());
        let preview = decode_preview(&bytes).unwrap();
        assert_eq!(
            preview,
            RemotePath::File {
                text: "a".repeat(MAX_PREVIEW_BYTES - 1),
                truncated: true,
            }
        );
        assert_eq!(decode_preview(b"abc\0def"), Err(RemoteFilesError::NotText));
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "run python3 Scripts/fixtures/ssh-screenshot/check.py"]
    async fn reads_paths_over_an_existing_ssh_connection() {
        let fixture =
            std::path::PathBuf::from(std::env::var_os("NODAL_TEST_SCREENSHOT_FIXTURE").unwrap());
        let socket = fixture.join("master");
        let directory = tempfile::tempdir_in(&fixture).unwrap();
        let root = directory.path().canonicalize().unwrap();
        let file_name = "-notes $(printf literal) '远程'\n.md";
        let text = "# 远程文件\n";
        std::fs::write(root.join(file_name), text).unwrap();
        std::fs::write(root.join(".hidden"), "").unwrap();
        std::fs::create_dir(root.join("docs")).unwrap();

        let listing = read_path(&socket, root.to_str(), Some(RemotePathKind::Directory))
            .await
            .unwrap();
        assert_eq!(
            listing,
            RemotePath::Directory {
                path: root.to_str().unwrap().to_owned(),
                entries: vec![
                    RemoteEntry {
                        name: "docs".into(),
                        kind: RemotePathKind::Directory
                    },
                    RemoteEntry {
                        name: file_name.into(),
                        kind: RemotePathKind::File
                    },
                    RemoteEntry {
                        name: ".hidden".into(),
                        kind: RemotePathKind::File
                    },
                ],
                truncated: false,
            }
        );
        let file = root.join(file_name);
        assert_eq!(
            read_path(&socket, file.to_str(), Some(RemotePathKind::File)).await,
            Ok(RemotePath::File {
                text: text.into(),
                truncated: false,
            })
        );
        assert_eq!(
            read_path(&socket, file.to_str(), Some(RemotePathKind::Directory)).await,
            Err(RemoteFilesError::Unavailable)
        );
        assert_eq!(
            read_path(&socket, root.to_str(), Some(RemotePathKind::File)).await,
            Err(RemoteFilesError::Unavailable)
        );
        let missing = root.join("missing");
        assert_eq!(
            read_path(&socket, missing.to_str(), None).await,
            Err(RemoteFilesError::Unavailable)
        );

        let worktree = fixture
            .join("remote worktree '远程'")
            .canonicalize()
            .unwrap();
        assert_eq!(
            read_path(&socket, None, Some(RemotePathKind::Directory)).await,
            Ok(RemotePath::Directory {
                path: worktree.to_str().unwrap().to_owned(),
                entries: vec![RemoteEntry {
                    name: "README.md".into(),
                    kind: RemotePathKind::File
                }],
                truncated: false,
            })
        );
        assert_eq!(
            read_path(&socket, Some("README.md"), Some(RemotePathKind::File)).await,
            Ok(RemotePath::File {
                text: "# SSH worktree\n".into(),
                truncated: false
            })
        );
        assert_eq!(
            read_path(
                &fixture.join("command-only"),
                None,
                Some(RemotePathKind::Directory)
            )
            .await,
            Err(RemoteFilesError::WorkingDirectoryUnavailable)
        );
    }
}
