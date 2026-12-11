//! Read-only ACP client for the Antigravity CLI session store.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

use super::{
    ExternalSession, MAX_MESSAGE_CHARS, NativePreviewItem, PAGE_SIZE, ProjectScope,
    SESSION_UNAVAILABLE, bounded_text, images,
};
use crate::commands::agent_cli_driver::validate_provider_session_id;
use crate::commands::agent_tools::{
    AgentNativeToolKind, resolve_native_tool_binary, resolved_shell_path_env,
};

const RPC_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_FRAME: u64 = 8 * 1024 * 1024;
const MAX_HISTORY_BYTES: usize = 16 * 1024 * 1024;
const IO_ERROR: &str = "reader_unavailable::Antigravity closed the local history connection.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionInfo {
    session_id: String,
    cwd: PathBuf,
    title: Option<String>,
    updated_at: Option<String>,
    created_at: Option<String>,
}

impl SessionInfo {
    fn into_session(self, scope: &ProjectScope) -> Option<ExternalSession> {
        if validate_provider_session_id(&self.session_id).ok()? != self.session_id {
            return None;
        }
        scope.match_cwd(&self.cwd)?;
        let date = |value: Option<String>| {
            DateTime::parse_from_rfc3339(value.as_deref()?)
                .ok()
                .map(|date| date.timestamp_millis())
        };
        let created_at = date(self.created_at);
        Some(ExternalSession {
            id: self.session_id,
            cwd: self.cwd,
            title: bounded_text(self.title.as_deref().unwrap_or("").trim(), 180),
            updated_at: date(self.updated_at).or(created_at).unwrap_or_default(),
            created_at,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListPage {
    sessions: Vec<SessionInfo>,
    next_cursor: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
struct DiscoveryPosition {
    cursor: Option<String>,
    skip: usize,
}

struct Reader {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    request_id: u32,
    can_close: bool,
}

impl Drop for Reader {
    fn drop(&mut self) {
        // ACP launches a language-server child. On Unix, stop its private process group.
        #[cfg(unix)]
        if let Some(group) = self
            .child
            .id()
            .and_then(|pid| i32::try_from(pid).ok())
            .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::TERM);
        }
        let _ = self.child.start_kill();
    }
}

impl Reader {
    async fn open(cwd: &Path) -> Result<Self, String> {
        let binary = tokio::task::spawn_blocking(|| {
            resolve_native_tool_binary(AgentNativeToolKind::Antigravity)
        })
        .await
        .map_err(|_| "reader_unavailable::Could not resolve the Antigravity executable.")?
        .ok_or("tool_not_found::The Antigravity CLI is unavailable.")?;
        let mut command = std::process::Command::new(binary);
        crate::terminal::shell::strip_leaked_launcher_env_std(&mut command);
        if let Some(path) = resolved_shell_path_env() {
            command.env("PATH", path);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command
            .args([
                "acp",
                "--disable-telemetry",
                "--include-default-customizations=false",
            ])
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = tokio::process::Command::from(command)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "reader_unavailable::Could not start the Antigravity ACP server.")?;
        let mut reader = Self {
            input: child.stdin.take().ok_or(IO_ERROR)?,
            output: BufReader::new(child.stdout.take().ok_or(IO_ERROR)?),
            child,
            request_id: 0,
            can_close: false,
        };
        let init = reader
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1, "clientCapabilities": {},
                    "clientInfo": {"name": "nodal_studio", "version": env!("CARGO_PKG_VERSION")}
                }),
                |_| Ok(()),
            )
            .await?;
        let caps = &init["agentCapabilities"];
        if init["protocolVersion"] != 1
            || caps["loadSession"] != true
            || !caps["sessionCapabilities"]["list"].is_object()
        {
            return Err("reader_unsupported::Update Antigravity to a CLI with ACP session listing and replay.".into());
        }
        reader.can_close = caps["sessionCapabilities"]["close"].is_object();
        Ok(reader)
    }

    async fn send(&mut self, message: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message).map_err(|_| IO_ERROR)?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| IO_ERROR.into())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        mut observe: impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<Value, String> {
        self.request_id += 1;
        let id = self.request_id;
        tokio::time::timeout(RPC_TIMEOUT, async {
            self.send(&json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params})).await?;
            let mut frame = Vec::new();
            loop {
                frame.clear();
                let size = (&mut self.output).take(MAX_FRAME + 1).read_until(b'\n', &mut frame)
                    .await.map_err(|_| IO_ERROR)?;
                if size == 0 {
                    return Err(IO_ERROR.into());
                }
                if size as u64 > MAX_FRAME {
                    return Err("preview_too_large::The Antigravity history frame is too large.".into());
                }
                let mut response: Value = serde_json::from_slice(&frame)
                    .map_err(|_| "reader_unavailable::Invalid Antigravity ACP response.")?;
                if response.get("method").is_some() {
                    if let Some(request_id) = response.get("id") {
                        self.send(&json!({
                            "jsonrpc": "2.0", "id": request_id,
                            "error": {"code": -32601, "message": "Unavailable for read-only history"}
                        })).await?;
                    } else {
                        observe(&response)?;
                    }
                    continue;
                }
                if response["id"] != id {
                    continue;
                }
                if let Some(error) = response.get("error") {
                    let message = match error["code"].as_i64() {
                        Some(-32000) => "reader_unavailable::Sign in to the Antigravity CLI to read its history.",
                        Some(-32601) => "reader_unsupported::The installed Antigravity CLI does not support this history operation.",
                        _ => "reader_unavailable::Antigravity could not read the local conversation.",
                    };
                    return Err(message.into());
                }
                return response.get_mut("result").map(Value::take).ok_or_else(|| IO_ERROR.into());
            }
        }).await.map_err(|_| format!("reader_unavailable::Antigravity timed out during {method}."))?
    }

    async fn list(&mut self, cwd: Option<&Path>, cursor: Option<&str>) -> Result<ListPage, String> {
        let mut params = json!({});
        if let Some(cwd) = cwd {
            params["cwd"] = json!(cwd);
        }
        if let Some(cursor) = cursor {
            params["cursor"] = json!(cursor);
        }
        let result = self.request("session/list", params, |_| Ok(())).await?;
        serde_json::from_value(result)
            .map_err(|_| "reader_unsupported::Unexpected Antigravity session listing.".into())
    }

    async fn verify(&mut self, id: &str, cwd: &Path) -> Result<PathBuf, String> {
        let canonical = cwd.canonicalize().map_err(|_| SESSION_UNAVAILABLE)?;
        let mut cursor = None;
        for _ in 0..25 {
            let page = self.list(Some(cwd), cursor.as_deref()).await?;
            if let Some(session) = page.sessions.into_iter().find(|session| {
                session.session_id == id
                    && session.cwd.canonicalize().as_ref().ok() == Some(&canonical)
            }) {
                return Ok(session.cwd);
            }
            if page.next_cursor.is_none() || page.next_cursor == cursor {
                break;
            }
            cursor = page.next_cursor;
        }
        Err(SESSION_UNAVAILABLE.into())
    }
}

pub(super) async fn discover(
    scope: &ProjectScope,
    cursor: Option<&str>,
) -> Result<(Vec<ExternalSession>, Option<String>), String> {
    let mut position: DiscoveryPosition = cursor
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| "invalid_input::Invalid Antigravity discovery cursor.")?
        .unwrap_or_default();
    let tree = scope.worktrees.first().ok_or(SESSION_UNAVAILABLE)?;
    let mut reader = Reader::open(&tree.path).await?;
    let mut sessions = Vec::new();
    for _ in 0..5 {
        // A cwd filter is exact in ACP. Verify workspace membership here to include subdirectories.
        let page = reader.list(None, position.cursor.as_deref()).await?;
        let total = page.sessions.len();
        let mut unconsumed = page.sessions.into_iter().skip(position.skip);
        while sessions.len() < PAGE_SIZE {
            let Some(session) = unconsumed.next() else {
                break;
            };
            position.skip += 1;
            sessions.extend(session.into_session(scope));
        }
        if position.skip >= total {
            if page.next_cursor == position.cursor && position.cursor.is_some() {
                return Err(
                    "reader_unavailable::The Antigravity listing cursor did not advance.".into(),
                );
            }
            position = DiscoveryPosition {
                cursor: page.next_cursor,
                skip: 0,
            };
        }
        if sessions.len() >= PAGE_SIZE || (position.cursor.is_none() && position.skip == 0) {
            break;
        }
    }
    let next = (position.skip > 0 || position.cursor.is_some())
        .then(|| serde_json::to_string(&position))
        .transpose()
        .map_err(|_| IO_ERROR)?;
    Ok((sessions, next))
}

pub(super) async fn validate(id: &str, cwd: &Path) -> Result<(), String> {
    Reader::open(cwd).await?.verify(id, cwd).await?;
    Ok(())
}

#[derive(Default)]
struct Replay {
    items: Vec<NativePreviewItem>,
    message_id: Option<String>,
    remaining_chars: usize,
    total_bytes: usize,
    image_bytes: usize,
}

impl Replay {
    fn observe(&mut self, session_id: &str, frame: &Value) -> Result<(), String> {
        let params = &frame["params"];
        if frame["method"] != "session/update" || params["sessionId"] != session_id {
            return Ok(());
        }
        let update = &params["update"];
        let role = match update["sessionUpdate"].as_str() {
            Some("user_message_chunk") => "user",
            Some("agent_message_chunk") => "assistant",
            _ => return Ok(()),
        };
        let content = &update["content"];
        let image = content["type"] == "image";
        let text = match content["type"].as_str() {
            Some("text") => content["text"].as_str(),
            Some("audio") if role == "user" => Some("[audio]"),
            _ => None,
        };
        let text = text.unwrap_or_default();
        if text.is_empty() && !image {
            return Ok(());
        }
        let message_id = update["messageId"].as_str();
        if self.items.last().is_none_or(|item| item.role != role)
            || self.message_id.as_deref() != message_id
        {
            self.message_id = message_id.map(str::to_owned);
            self.remaining_chars = MAX_MESSAGE_CHARS;
            self.items.push(NativePreviewItem {
                id: self.items.len().to_string(),
                role,
                text: String::new(),
                images: Vec::new(),
            });
        }
        if image
            && let Some(item) = self.items.last_mut()
            && item.images.len() < images::MAX_IMAGES
        {
            let src = images::acp_image(content)
                .filter(|src| self.image_bytes + src.len() <= 64 * 1024 * 1024);
            self.image_bytes += src.as_ref().map_or(0, String::len);
            item.images.push(src);
        }
        if self.remaining_chars > 0
            && let Some(item) = self.items.last_mut()
        {
            let text = bounded_text(text, self.remaining_chars);
            self.remaining_chars = self.remaining_chars.saturating_sub(text.chars().count());
            self.total_bytes += text.len();
            if self.total_bytes > MAX_HISTORY_BYTES {
                return Err(
                    "preview_too_large::The Antigravity history exceeds the preview size limit."
                        .into(),
                );
            }
            item.text.push_str(&text);
        }
        Ok(())
    }
}

pub(super) async fn read(id: &str, cwd: &Path) -> Result<Vec<NativePreviewItem>, String> {
    let mut reader = Reader::open(cwd).await?;
    let original_cwd = reader.verify(id, cwd).await?;
    let mut replay = Replay::default();
    reader
        .request(
            "session/load",
            json!({"sessionId":id, "cwd":original_cwd, "mcpServers":[]}),
            |frame| replay.observe(id, frame),
        )
        .await?;
    if reader.can_close {
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            reader.request("session/close", json!({"sessionId":id}), |_| Ok(())),
        )
        .await;
    }
    Ok(replay.items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_input_and_output_images_in_their_own_acp_messages() {
        let mut replay = Replay::default();
        for (kind, id) in [
            ("user_message_chunk", "question"),
            ("agent_message_chunk", "answer"),
        ] {
            replay
                .observe(
                    "wanted",
                    &json!({"method":"session/update","params":{
                        "sessionId":"wanted", "update":{"sessionUpdate":kind,"messageId":id,
                        "content":{"type":"image","mimeType":"image/png","data":images::TEST_PNG}}
                    }}),
                )
                .unwrap();
        }
        assert_eq!(replay.items.len(), 2);
        assert_eq!(
            (replay.items[0].role, replay.items[1].role),
            ("user", "assistant")
        );
        assert!(
            replay
                .items
                .iter()
                .all(|item| item.text.is_empty() && item.images[0].is_some())
        );
    }

    #[test]
    fn reassembles_acp_message_chunks_and_discards_other_sessions_and_tools() {
        let mut replay = Replay::default();
        for (session, kind, message, text) in [
            ("another", "user_message_chunk", "x", "Unrelated"),
            ("wanted", "user_message_chunk", "question", "Read this"),
            ("wanted", "agent_message_chunk", "answer", "## Report"),
            ("wanted", "tool_call", "tool", "Unexpected tool data"),
            ("wanted", "agent_message_chunk", "answer", "\nResult"),
            ("wanted", "user_message_chunk", "next", "Thanks"),
        ] {
            replay.observe("wanted", &json!({
                "method":"session/update",
                "params":{"sessionId":session,"update":{
                    "sessionUpdate":kind,"messageId":message,"content":{"type":"text","text":text},
                }},
            })).unwrap();
        }
        assert_eq!(
            replay
                .items
                .iter()
                .map(|item| (item.role, item.text.as_str()))
                .collect::<Vec<_>>(),
            [
                ("user", "Read this"),
                ("assistant", "## Report\nResult"),
                ("user", "Thanks")
            ]
        );
    }
}
