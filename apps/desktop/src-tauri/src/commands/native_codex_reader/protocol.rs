//! Short-lived stdio client for native conversation history and archive state.
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

use crate::commands::agent_tools::{
    AgentNativeToolKind, resolve_native_tool_binary, resolved_shell_path_env,
};
use crate::commands::native_session_reader::{
    CodexPreviewMeta, NativeHistoryPage, NativePreviewItem, NativePreviewTurn, bounded_text, images,
};

const MAX_FRAME: u64 = 8 * 1024 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(12);
pub(super) const SOURCES: [&str; 4] = ["cli", "vscode", "exec", "appServer"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Thread {
    pub id: String,
    pub cwd: PathBuf,
    pub path: Option<PathBuf>,
    pub updated_at: i64,
    pub created_at: Option<i64>,
    pub name: Option<String>,
    #[serde(default)]
    pub preview: String,
    pub source: Value,
    pub status: Value,
    #[serde(default)]
    pub ephemeral: bool,
}

impl Thread {
    pub(super) fn archived(&self, profile: &Path) -> Option<bool> {
        let normalized_profile = crate::file_access::normalize_path(profile);
        let normalized_path = crate::file_access::normalize_path(self.path.as_ref()?);
        let directory = normalized_path
            .strip_prefix(&normalized_profile)
            .ok()?
            .components()
            .next()?;
        match directory.as_os_str().to_str()? {
            "sessions" => Some(false),
            "archived_sessions" => Some(true),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct Turn {
    id: String,
    items: Vec<Value>,
    status: Option<String>,
}

#[derive(Deserialize)]
struct Metadata {
    thread: Thread,
}

pub(super) struct Reader {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u32,
}

impl Reader {
    pub(super) async fn open(profile: &str) -> Result<Self, String> {
        let binary = tokio::task::spawn_blocking(|| {
            resolve_native_tool_binary(AgentNativeToolKind::Codex)
        })
        .await
        .map_err(|_| "reader_unavailable::Could not resolve the Codex executable.")?
        .ok_or(
            "tool_not_found::Codex is unavailable. Previously saved summaries remain available.",
        )?;
        Self::open_binary(&binary, Path::new(profile)).await
    }

    async fn open_binary(binary: &Path, profile: &Path) -> Result<Self, String> {
        if !profile.is_absolute() || !profile.is_dir() {
            return Err(
                "profile_unavailable::The local Codex profile directory is unavailable.".into(),
            );
        }
        let mut command = std::process::Command::new(binary);
        crate::terminal::shell::strip_leaked_launcher_env_std(&mut command);
        if let Some(path) = resolved_shell_path_env() {
            command.env("PATH", path);
        }
        command
            .args([
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                "analytics.enabled=false",
            ])
            .env("CODEX_HOME", profile)
            .current_dir(profile)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = tokio::process::Command::from(command)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "reader_unavailable::Could not start the local Codex App Server.")?;
        let mut reader = Self {
            input: child
                .stdin
                .take()
                .ok_or("reader_unavailable::Codex input is unavailable.")?,
            output: BufReader::new(
                child
                    .stdout
                    .take()
                    .ok_or("reader_unavailable::Codex output is unavailable.")?,
            ),
            _child: child,
            next_id: 0,
        };
        let _: Value = reader.request("initialize", json!({
            "clientInfo": {"name":"nodal_studio","title":"Nodal Studio","version":env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi":true}
        })).await?;
        reader.write(&json!({"method":"initialized"})).await?;
        Ok(reader)
    }

    async fn write(&mut self, message: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message)
            .map_err(|_| "reader_unavailable::Invalid Codex request.")?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| "reader_unavailable::Codex closed its input.".to_string())
    }

    async fn request<T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<T, String> {
        self.next_id += 1;
        let id = self.next_id;
        tokio::time::timeout(RPC_TIMEOUT, async {
            self.write(&json!({"id":id, "method":method, "params":params}))
                .await?;
            loop {
                let mut frame = Vec::new();
                let len = (&mut self.output)
                    .take(MAX_FRAME + 1)
                    .read_until(b'\n', &mut frame)
                    .await
                    .map_err(|_| "reader_unavailable::Could not read Codex history.")?;
                if len == 0 {
                    return Err("reader_unavailable::Codex closed the local history reader.".into());
                }
                if len as u64 > MAX_FRAME {
                    return Err(
                        "preview_too_large::The Codex history page exceeds the preview size limit."
                            .into(),
                    );
                }
                let mut response: Value = serde_json::from_slice(&frame)
                    .map_err(|_| "reader_unavailable::Invalid Codex response.")?;
                if response.get("id").and_then(Value::as_u64) != Some(u64::from(id))
                    || response.get("method").is_some()
                {
                    continue;
                }
                if let Some(error) = response.get("error") {
                    if error.get("code").and_then(Value::as_i64) == Some(-32601) {
                        return Err(format!(
                            "reader_unsupported::Installed Codex does not provide {method}."
                        ));
                    }
                    let detail = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Request rejected");
                    return Err(format!(
                        "reader_unavailable::Codex {method}: {}",
                        bounded_text(detail, 320)
                    ));
                }
                let result = response
                    .get_mut("result")
                    .ok_or("reader_unavailable::Missing Codex response result.")?
                    .take();
                return serde_json::from_value(result).map_err(|_| {
                    format!("reader_unsupported::Unexpected Codex {method} response format.")
                });
            }
        })
        .await
        .map_err(|_| format!("reader_unavailable::Codex timed out during {method}."))?
    }

    pub(super) async fn list(
        &mut self,
        cursor: Option<&str>,
        limit: usize,
        archived: bool,
    ) -> Result<Page<Thread>, String> {
        self.request(
            "thread/list",
            json!({
                "cursor":cursor, "limit":limit, "sortKey":"updated_at", "sortDirection":"desc",
                "modelProviders":[], "sourceKinds": SOURCES, "archived":archived,
            }),
        )
        .await
    }

    pub(super) async fn set_archived(&mut self, id: &str, archived: bool) -> Result<(), String> {
        let method = if archived {
            "thread/archive"
        } else {
            "thread/unarchive"
        };
        self.request::<Value>(method, json!({"threadId":id}))
            .await?;
        Ok(())
    }

    pub(super) async fn metadata(&mut self, id: &str) -> Result<Thread, String> {
        let result: Metadata = self
            .request("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        Ok(result.thread)
    }

    pub(super) async fn turns(
        &mut self,
        id: &str,
        cursor: Option<&str>,
        include_tool_items: bool,
    ) -> Result<NativeHistoryPage, String> {
        let items_view = if include_tool_items {
            "full"
        } else {
            "summary"
        };
        let page: Page<Turn> = self.request("thread/turns/list", json!({
            "threadId":id, "cursor":cursor, "limit":12, "sortDirection":"desc", "itemsView":items_view,
        })).await?;
        tokio::task::spawn_blocking(move || {
            let mut history = NativeHistoryPage {
                turns: page.data.into_iter().rev().map(preview_turn).collect(),
                next_cursor: page.next_cursor,
            };
            history.limit_inline_images();
            history
        })
        .await
        .map_err(|_| "reader_unavailable::Could not prepare the Codex history.".into())
    }
}

fn preview_turn(turn: Turn) -> NativePreviewTurn {
    let client_message_id = turn
        .items
        .iter()
        .find_map(|item| {
            (item["type"] == "userMessage")
                .then(|| item["clientId"].as_str())
                .flatten()
        })
        .filter(|id| super::super::agent_cli_driver::validate_provider_session_id(id).is_ok())
        .map(ToOwned::to_owned);
    let codex = Some(CodexPreviewMeta {
        client_message_id,
        status: turn.status,
        tool_activities: super::super::agent_cli_driver::codex_app_server::replay_activities(
            &turn.items,
        ),
        phases: turn
            .items
            .iter()
            .filter_map(|item| {
                let phase = item["phase"].as_str()?;
                if !matches!(phase, "commentary" | "partial_answer" | "final_answer") {
                    return None;
                }
                Some((item["id"].as_str()?.to_owned(), phase.to_owned()))
            })
            .collect(),
    });
    NativePreviewTurn {
        id: turn.id,
        items: turn.items.iter().filter_map(preview_item).collect(),
        codex,
    }
}

fn preview_item(item: &Value) -> Option<NativePreviewItem> {
    let id = item.get("id")?.as_str()?.to_owned();
    let mut images = Vec::new();
    let (role, content) = match item.get("type")?.as_str()? {
        "agentMessage" => ("assistant", item.get("text")?.as_str()?.to_owned()),
        "imageGeneration" => {
            images.push(Some(images::codex_output(item)?));
            ("assistant", String::new())
        }
        "userMessage" => {
            let content: Vec<_> = item
                .get("content")?
                .as_array()?
                .iter()
                .filter_map(|part| match part.get("type")?.as_str()? {
                    "text" => part.get("text")?.as_str(),
                    "image" | "localImage" => {
                        if images.len() < images::MAX_IMAGES {
                            images.push(images::codex_input(part));
                        }
                        None
                    }
                    "audio" | "localAudio" => Some("[audio]"),
                    "skill" | "mention" => part.get("name")?.as_str(),
                    _ => None,
                })
                .collect();
            let text = content.join("\n");
            if text.starts_with("# Files mentioned by the user:")
                && !images.is_empty()
                && images.iter().all(Option::is_none)
            {
                let attachments = text
                    .split_once("\n## My request:")
                    .map_or("", |(header, _)| header);
                let sources = attachments
                    .lines()
                    .filter_map(|line| {
                        let (name, path) = line.trim_start_matches('#').trim().split_once(": ")?;
                        let path = path.trim();
                        (name.starts_with("codex-clipboard-")
                            && Path::new(path).file_name()?.to_str()? == name)
                            .then_some(path)
                    })
                    .take(images::MAX_IMAGES + 1)
                    .collect::<Vec<_>>();
                if sources.len() == images.len() {
                    for (image, path) in images.iter_mut().zip(sources) {
                        *image = images::codex_clipboard_file(path);
                    }
                }
            }
            ("user", text)
        }
        _ => return None,
    };
    Some(NativePreviewItem {
        id,
        role,
        text: bounded_text(&content, 32_768),
        images,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_recovers_tool_output_and_message_phases_without_a_nodal_client_id() {
        let turn = preview_turn(Turn {
            id: "native-turn".into(),
            status: Some("completed".into()),
            items: vec![
                json!({"id":"user","type":"userMessage","content":[{"type":"text","text":"question"}]}),
                json!({"id":"tool","type":"commandExecution","command":"printf fixture","aggregatedOutput":"fixture\n","exitCode":0}),
                json!({"id":"answer","type":"agentMessage","phase":"final_answer","text":"answer"}),
            ],
        });
        assert_eq!(turn.items.len(), 2);
        let serialized = serde_json::to_value(turn).unwrap();
        assert!(serialized["codex"].get("clientMessageId").is_none());
        assert_eq!(serialized["codex"]["phases"]["answer"], "final_answer");
        assert_eq!(
            serialized["codex"]["toolActivities"][0]["output"],
            "fixture\n"
        );
    }

    #[test]
    fn preview_keeps_message_identity_and_omits_tool_output_and_attachment_data() {
        let item = preview_item(&json!({"type":"userMessage","id":"item-1","content":[
            {"type":"text","text":"question"},{"type":"image","url":"data:private"},
            {"type":"localAudio","path":"/private/location"},
            {"type":"mention","name":"context","path":"/private/mention"}
        ]}))
        .unwrap();
        assert_eq!(
            (item.id.as_str(), item.role, item.text.as_str()),
            ("item-1", "user", "question\n[audio]\ncontext")
        );
        assert_eq!(item.images, vec![None]);
        assert!(
            preview_item(&json!({"type":"reasoning","id":"x","content":["private"]})).is_none()
        );
        assert!(
            preview_item(&json!({"type":"commandExecution","id":"x","aggregatedOutput":"private"}))
                .is_none()
        );
        assert_eq!(bounded_text("树A🌱B", 3), "树A🌱…");
    }

    fn fixture_answer(index: usize) -> String {
        if index == 14 {
            "## Build report\n\n> Verified locally\n\n| Check | Result |\n| --- | --- |\n| Unit tests | Pass |\n\n```text\nfixture output\n```".into()
        } else {
            format!("answer {index}")
        }
    }

    fn write_fixture_thread(profile: &std::path::Path, path: &std::path::Path, session_id: &str) {
        use std::io::Write;
        let now = chrono::Utc::now();
        let sessions = profile
            .join("sessions")
            .join(now.format("%Y/%m/%d").to_string());
        std::fs::create_dir_all(&sessions).unwrap();
        let timestamp = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let file = sessions.join(format!(
            "rollout-{}-{session_id}.jsonl",
            now.format("%Y-%m-%dT%H-%M-%S")
        ));
        let mut file = std::fs::File::create(file).unwrap();
        let mut push = |kind: &str, payload: Value| {
            writeln!(
                file,
                "{}",
                json!({"timestamp":timestamp,"type":kind,"payload":payload})
            )
            .unwrap();
        };
        push(
            "session_meta",
            json!({
                "id":session_id,"timestamp":timestamp,"cwd":path,"originator":"codex_cli_rs",
                "cli_version":"0.173.0","source":"cli","model_provider":"openai"
            }),
        );
        for n in 0..15 {
            let turn_id = uuid::Uuid::new_v4().to_string();
            push(
                "event_msg",
                json!({"type":"task_started","turn_id":turn_id,"collaboration_mode_kind":"default"}),
            );
            push(
                "turn_context",
                json!({"turn_id":turn_id,"cwd":path,"approval_policy":"never","sandbox_policy":{"type":"read-only"},"model":"test","summary":"auto"}),
            );
            let images = if n == 14 {
                vec![format!("data:image/png;base64,{}", images::TEST_PNG)]
            } else {
                Vec::new()
            };
            push(
                "event_msg",
                json!({"type":"user_message","message":format!("user {n}"),"images":images,"local_images":[],"text_elements":[]}),
            );
            push(
                "event_msg",
                json!({"type":"agent_message","message":fixture_answer(n),"phase":"final_answer"}),
            );
            push(
                "event_msg",
                json!({"type":"task_complete","turn_id":turn_id,"last_agent_message":fixture_answer(n)}),
            );
        }
    }

    /// Run explicitly with a local Codex executable. All persisted history below is synthetic.
    #[tokio::test]
    #[ignore = "requires a locally installed Codex supporting thread/turns/list"]
    async fn real_codex_scopes_discovery_and_pages_chronological_history_without_a_model() {
        use super::super::local;
        use crate::commands::local_agent_sessions::project_scope;
        let binary = resolve_native_tool_binary(AgentNativeToolKind::Codex).unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let profile = fixture.path().join("profile");
        let project = fixture.path().join("project");
        let cwd = project.join("apps/frontend");
        let outside = fixture.path().join("project-copy");
        for dir in [&cwd, &outside] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let id = uuid::Uuid::new_v4().to_string();
        let foreign_id = uuid::Uuid::new_v4().to_string();
        write_fixture_thread(&profile, &cwd, &id);
        write_fixture_thread(&profile, &outside, &foreign_id);
        let profile = profile.canonicalize().unwrap();
        let profile_string = profile.to_str().unwrap();
        let scope = project_scope(&project).unwrap();
        let mut reader = Reader::open_binary(&binary, &profile).await.unwrap();
        let discovered = local::discover(&mut reader, &scope, profile_string, None, 50, false)
            .await
            .unwrap();
        assert!(discovered.next_cursor.is_none());
        assert_eq!(discovered.sessions.len(), 1);
        assert_eq!(discovered.sessions[0].target.provider_session_id, id);
        assert!(
            local::find_session(&mut reader, &scope, &foreign_id, profile_string)
                .await
                .is_err()
        );
        let summary = local::find_session(&mut reader, &scope, &id, profile_string)
            .await
            .unwrap();
        local::check_target(&summary, &discovered.sessions[0].target).unwrap();
        let latest = reader.turns(&id, None, false).await.unwrap();
        let earlier = reader
            .turns(&id, latest.next_cursor.as_deref(), false)
            .await
            .unwrap();
        assert_eq!((earlier.turns.len(), latest.turns.len()), (3, 12));
        assert!(earlier.next_cursor.is_none());
        let again = reader.turns(&id, None, false).await.unwrap();
        assert_eq!(
            serde_json::to_value(&latest).unwrap(),
            serde_json::to_value(&again).unwrap()
        );
        let full = reader.turns(&id, None, true).await.unwrap();
        assert_eq!(full.turns.last().unwrap().items[1].text, fixture_answer(14));
        assert!(
            full.turns.last().unwrap().items[0].images[0]
                .as_deref()
                .is_some_and(|src| src.starts_with("data:image/png;"))
        );
        for (n, turn) in earlier.turns.iter().chain(&latest.turns).enumerate() {
            assert_eq!(turn.items.len(), 2);
            assert_eq!(turn.items[0].text, format!("user {n}"));
            assert_eq!(turn.items[1].text, fixture_answer(n));
        }
        reader.set_archived(&id, true).await.unwrap();
        let mut other_client = Reader::open_binary(&binary, &profile).await.unwrap();
        let archived = local::discover(&mut other_client, &scope, profile_string, None, 50, true)
            .await
            .unwrap();
        assert_eq!(archived.sessions.len(), 1);
        assert_eq!(archived.sessions[0].target.provider_session_id, id);
        assert_eq!(
            other_client.metadata(&id).await.unwrap().archived(&profile),
            Some(true)
        );
        assert!(
            local::discover(&mut other_client, &scope, profile_string, None, 50, false)
                .await
                .unwrap()
                .sessions
                .is_empty()
        );
        other_client.set_archived(&id, false).await.unwrap();
        let mut reader = Reader::open_binary(&binary, &profile).await.unwrap();
        let active = local::discover(&mut reader, &scope, profile_string, None, 50, false)
            .await
            .unwrap();
        assert_eq!(active.sessions.len(), 1);
        assert_eq!(active.sessions[0].target.provider_session_id, id);
        assert_eq!(
            reader.metadata(&id).await.unwrap().archived(&profile),
            Some(false)
        );
    }
}
