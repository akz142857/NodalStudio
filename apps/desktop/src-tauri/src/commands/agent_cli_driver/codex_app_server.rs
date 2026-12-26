//! Codex App Server transport for interactive approvals, foreground chat and ephemeral Lead turns.
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use super::{
    ActiveCliEntry, AgentCliEventPayload, AgentCliToolActivity, AgentCliTurnResult,
    AgentNativeToolKind, CLI_TURN_EVENT_NAME, SessionWriter, Utc, record_tool_activity,
    tool_detail, validate_provider_session_id,
};

const EVENT_NAME: &str = "codex-app-server-turn-event";
const MAX_FRAME: usize = 8 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 32_768;
const MAX_MESSAGES: usize = 32;
const MAX_APPROVALS: usize = 20;
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const CANCEL_TIMEOUT: Duration = Duration::from_secs(6);
const TRANSPORT_CLOSED: &str = "stream_failed::The native agent connection closed.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeMessage {
    id: String,
    phase: Option<&'static str>,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeApproval {
    id: String,
    item_id: String,
    kind: &'static str,
    detail: String,
    cwd: Option<String>,
    status: &'static str,
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum TurnEvent<'a> {
    Started { turn_id: &'a str },
    Message { item: &'a NativeMessage },
    Approval { approval: &'a NativeApproval },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Event<'a> {
    request_id: &'a str,
    #[serde(flatten)]
    event: TurnEvent<'a>,
}

pub(super) enum Emission<'a> {
    Native(TurnEvent<'a>),
    Cli(&'a AgentCliEventPayload),
}

pub(super) fn emit(app: &AppHandle, request_id: &str, event: Emission<'_>) {
    match event {
        Emission::Native(event) => {
            let _ = app.emit(EVENT_NAME, Event { request_id, event });
        }
        Emission::Cli(event) => {
            let _ = app.emit(CLI_TURN_EVENT_NAME, event);
        }
    }
}

pub(super) struct ApprovalInbox {
    pending: HashSet<String>,
    sender: mpsc::UnboundedSender<(String, bool)>,
}

impl ApprovalInbox {
    pub(super) fn new(sender: mpsc::UnboundedSender<(String, bool)>) -> Self {
        Self {
            pending: HashSet::new(),
            sender,
        }
    }

    pub(super) fn respond(&mut self, approval_id: String, approved: bool) -> bool {
        self.pending.remove(&approval_id) && self.sender.send((approval_id, approved)).is_ok()
    }
}

pub(super) struct Launch<'a> {
    pub emit: &'a (dyn Fn(Emission<'_>) + Sync),
    pub active: &'a Mutex<HashMap<String, ActiveCliEntry>>,
    pub request_id: &'a str,
    pub run_id: &'a str,
    pub cwd: &'a str,
    pub prompt: &'a str,
    pub thread_id: Option<String>,
    pub profile: &'a str,
    pub session_writer: &'a mut Option<SessionWriter>,
    pub read_only: bool,
    pub cancel: oneshot::Receiver<()>,
    pub approvals: mpsc::UnboundedReceiver<(String, bool)>,
}

impl Launch<'_> {
    fn publish(&self, event: TurnEvent<'_>) {
        (self.emit)(Emission::Native(event));
    }
}

pub(super) struct Wire {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    frame: Vec<u8>,
    next_id: u64,
    pub(super) usage: Option<super::NativeTurnUsage>,
    pub(super) provider_failure: Option<super::ProviderFailure>,
}

impl Wire {
    pub(super) fn attach(child: &mut Child) -> Result<Self, String> {
        let _diagnostics = super::spawn_stderr_collector(child.stderr.take());
        Ok(Self {
            input: child.stdin.take().ok_or(TRANSPORT_CLOSED)?,
            output: BufReader::new(child.stdout.take().ok_or(TRANSPORT_CLOSED)?),
            frame: Vec::new(),
            next_id: 0,
            usage: None,
            provider_failure: None,
        })
    }

    pub(super) async fn initialize(&mut self) -> Result<(), String> {
        self.request("initialize", json!({
            "clientInfo":{"name":"nodal_studio","title":"Nodal Studio","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        })).await?;
        self.write(&json!({"method":"initialized"})).await
    }

    pub(super) async fn write(&mut self, message: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message).map_err(|_| TRANSPORT_CLOSED)?;
        bytes.push(b'\n');
        tokio::time::timeout(RPC_TIMEOUT, self.input.write_all(&bytes))
            .await
            .map_err(|_| TRANSPORT_CLOSED)?
            .map_err(|_| TRANSPORT_CLOSED.into())
    }

    pub(super) async fn next(&mut self) -> Result<Value, String> {
        let remaining = (MAX_FRAME + 1).saturating_sub(self.frame.len());
        let n = (&mut self.output)
            .take(remaining as u64)
            .read_until(b'\n', &mut self.frame)
            .await
            .map_err(|_| TRANSPORT_CLOSED)?;
        if n == 0 || self.frame.len() > MAX_FRAME {
            return Err(TRANSPORT_CLOSED.into());
        }
        let message = serde_json::from_slice(&self.frame)
            .map_err(|_| "stream_failed::Invalid native agent message.".to_owned());
        self.frame.clear();
        message
    }

    pub(super) async fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.next_id += 1;
        self.write(&json!({"id":self.next_id,"method":method,"params":params}))
            .await?;
        Ok(self.next_id)
    }

    pub(super) async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.send(method, params).await?;
        tokio::time::timeout(RPC_TIMEOUT, async {
            loop {
                let frame = self.next().await?;
                if let Some(method) = frame["method"].as_str() {
                    if !frame["id"].is_null() {
                        self.unsupported(&frame["id"], method).await?;
                    }
                } else if frame["id"] == id {
                    return rpc_result(&frame);
                }
            }
        })
        .await
        .map_err(|_| format!("stream_failed::Codex timed out during {method}."))?
    }

    async fn choice(&mut self, id: &Value, approved: bool) -> Result<(), String> {
        self.write(
            &json!({"id":id,"result":{"decision":if approved { "accept" } else { "decline" }}}),
        )
        .await
    }

    async fn unsupported(&mut self, id: &Value, method: &str) -> Result<(), String> {
        let response = match method {
            "item/permissions/requestApproval" => {
                json!({"id":id,"result":{"permissions":{},"scope":"turn"}})
            }
            "tool/requestUserInput" | "item/tool/requestUserInput" => {
                json!({"id":id,"result":{"answers":{}}})
            }
            _ => {
                json!({"id":id,"error":{"code":-32601,"message":"This request is unavailable in Nodal Studio."}})
            }
        };
        self.write(&response).await
    }
}

fn bounded(text: &str, bytes: usize) -> &str {
    &text[..text.floor_char_boundary(bytes.min(text.len()))]
}

fn rpc_result(frame: &Value) -> Result<Value, String> {
    if let Some(error) = frame.get("error") {
        let reason = error["message"].as_str().unwrap_or("Request rejected");
        return Err(format!("cli_failed::{}", bounded(reason, 480)));
    }
    frame
        .get("result")
        .cloned()
        .ok_or_else(|| TRANSPORT_CLOSED.into())
}

fn message_phase(value: &Value) -> Option<&'static str> {
    match value.as_str()? {
        "commentary" => Some("commentary"),
        "partial_answer" => Some("partial_answer"),
        "final_answer" => Some("final_answer"),
        _ => None,
    }
}

#[derive(Default)]
struct Items {
    messages: Vec<NativeMessage>,
    activities: Vec<AgentCliToolActivity>,
    patches: HashMap<String, String>,
}

impl Items {
    fn command_output(&mut self, id: &str, delta: &str) -> Option<&AgentCliToolActivity> {
        let activity = self.activities.iter_mut().find(|activity| {
            activity.id == id
                && activity.category == "command_execution"
                && activity.phase == "running"
        })?;
        append_tool_output(activity, delta).then_some(activity)
    }

    fn answer_text(&self) -> String {
        let mut answers: Vec<_> = self
            .messages
            .iter()
            .filter(|message| {
                matches!(message.phase, Some("final_answer" | "partial_answer"))
                    && !message.text.trim().is_empty()
            })
            .map(|message| message.text.as_str())
            .collect();
        if answers.is_empty()
            && let Some(message) = self
                .messages
                .iter()
                .rfind(|message| message.phase.is_none() && !message.text.trim().is_empty())
        {
            answers.push(&message.text);
        }
        answers.join("\n\n")
    }

    fn message(
        &mut self,
        id: &str,
        text: Option<&str>,
        phase: Option<&'static str>,
        append: bool,
    ) -> &NativeMessage {
        let index = if let Some(index) = self.messages.iter().position(|message| message.id == id) {
            index
        } else {
            if self.messages.len() == MAX_MESSAGES {
                self.messages.remove(0);
            }
            self.messages.push(NativeMessage {
                id: id.into(),
                phase: None,
                text: String::new(),
            });
            self.messages.len() - 1
        };
        let message = &mut self.messages[index];
        if let Some(text) = text {
            if !append {
                message.text.clear();
            }
            message.text.push_str(bounded(
                text,
                MAX_MESSAGE_BYTES.saturating_sub(message.text.len()),
            ));
        }
        message.phase = phase.or(message.phase);
        message
    }
}

const MAX_TOOL_OUTPUT_BYTES: usize = 8_192;

fn append_tool_output(activity: &mut AgentCliToolActivity, delta: &str) -> bool {
    if delta.is_empty() || activity.output_truncated == Some(true) {
        return false;
    }
    let output = activity.output.get_or_insert_with(String::new);
    let excerpt = bounded(delta, MAX_TOOL_OUTPUT_BYTES.saturating_sub(output.len()));
    output.push_str(excerpt);
    if excerpt.len() != delta.len() {
        activity.output_truncated = Some(true);
    }
    true
}

fn append_tool_content(activity: &mut AgentCliToolActivity, output: &Value, text_kind: &str) {
    if let Some(text) = output.as_str() {
        append_tool_output(activity, text);
    } else if let Some(entries) = output.as_array() {
        for entry in entries {
            if entry["type"] == text_kind
                && let Some(text) = entry["text"].as_str().filter(|text| !text.is_empty())
            {
                if activity.output.is_some() {
                    append_tool_output(activity, "\n\n");
                }
                append_tool_output(activity, text);
                if activity.output_truncated == Some(true) {
                    break;
                }
            }
        }
    }
}

fn activity(item: &Value, terminal: bool) -> Option<AgentCliToolActivity> {
    let id = item["id"].as_str()?;
    let (category, label, detail) = match item["type"].as_str()? {
        "commandExecution" => (
            "command_execution",
            "command_execution".into(),
            item["command"].as_str(),
        ),
        "fileChange" => ("file_change", "file_change".into(), None),
        "mcpToolCall" => (
            "mcp_tool_call",
            format!(
                "{}.{}",
                item["server"].as_str().unwrap_or("mcp"),
                item["tool"].as_str().unwrap_or("tool")
            ),
            None,
        ),
        "dynamicToolCall" => (
            "dynamic_tool_call",
            item["tool"].as_str().unwrap_or("tool").into(),
            None,
        ),
        "functionCallOutput" => (
            "function_call_output",
            item["name"].as_str().unwrap_or("tool").into(),
            None,
        ),
        "subAgentActivity" | "collabAgentToolCall" | "collabToolCall" => {
            ("subagent", "subagent".into(), None)
        }
        "webSearch" => ("web_search", "web_search".into(), item["query"].as_str()),
        _ => return None,
    };
    let exit_code = item["exitCode"]
        .as_i64()
        .and_then(|code| i32::try_from(code).ok());
    let phase = if !terminal && category != "function_call_output" {
        "running"
    } else if matches!(item["status"].as_str(), Some("failed" | "declined"))
        || exit_code.is_some_and(|code| code != 0)
        || item["success"].as_bool() == Some(false)
        || item["result"]["isError"].as_bool() == Some(true)
    {
        "failed"
    } else {
        "completed"
    };
    let (detail, detail_truncated) = tool_detail(detail);
    let mut activity = AgentCliToolActivity {
        id: id.into(),
        label,
        category: category.into(),
        phase,
        detail,
        detail_truncated,
        exit_code,
        output: None,
        output_truncated: None,
    };
    match category {
        "command_execution" => {
            if let Some(output) = item["aggregatedOutput"].as_str() {
                append_tool_output(&mut activity, output);
            }
        }
        "file_change" if terminal => {
            if let Some(output) = patch_preview(item) {
                append_tool_output(&mut activity, &output);
            }
        }
        "mcp_tool_call" if terminal => {
            append_tool_content(&mut activity, &item["result"]["content"], "text");
            if activity.output.is_none()
                && let Some(message) = item["error"]["message"].as_str()
            {
                append_tool_output(&mut activity, message);
            }
        }
        "dynamic_tool_call" if terminal => {
            append_tool_content(&mut activity, &item["contentItems"], "inputText");
        }
        "function_call_output" => {
            append_tool_content(&mut activity, &item["output"], "input_text");
        }
        _ => {}
    }
    Some(activity)
}

pub(in crate::commands) fn replay_activities(items: &[Value]) -> Vec<AgentCliToolActivity> {
    let mut activities = Vec::new();
    for item in items {
        if let Some(mut activity) = activity(item, true) {
            if matches!(item["status"].as_str(), Some("inProgress" | "interrupted")) {
                activity.phase = "unknown";
            }
            record_tool_activity(&mut activities, &activity);
        }
    }
    activities
}

fn previewable(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 12_000
        && !text.chars().any(|c| (c.is_control() && !matches!(c, '\n' | '\t'))
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}'))
}

fn patch_preview(item: &Value) -> Option<String> {
    let patch = item["changes"]
        .as_array()?
        .iter()
        .map(|change| {
            let path = change["path"].as_str()?;
            let diff = change["diff"].as_str()?;
            (previewable(path) && !path.contains(['\n', '\t']) && previewable(diff))
                .then(|| format!("{path}\n{diff}"))
        })
        .collect::<Option<Vec<_>>>()?
        .join("\n\n");
    previewable(&patch).then_some(patch)
}

fn pending_approval(
    method: &str,
    params: &Value,
    items: &Items,
    turn_cwd: &str,
) -> Option<NativeApproval> {
    let item_id = params["itemId"].as_str()?;
    if params["availableDecisions"]
        .as_array()
        .is_some_and(|choices| !choices.iter().any(|choice| choice == "accept"))
    {
        return None;
    }
    let (kind, detail, cwd) = match method {
        "item/commandExecution/requestApproval"
            if params["networkApprovalContext"].is_null()
                && params["additionalPermissions"].is_null()
                && (params["kind"].is_null() || params["kind"] == "command") =>
        {
            (
                "command",
                params["command"].as_str()?,
                params["cwd"].as_str()?,
            )
        }
        // A grant root can authorize writes for an entire session.
        "item/fileChange/requestApproval" if params["grantRoot"].is_null() => {
            ("files", items.patches.get(item_id)?.as_str(), turn_cwd)
        }
        _ => return None,
    };
    if !previewable(detail)
        || !previewable(cwd)
        || !Path::new(cwd).is_absolute()
        || cwd.contains(['\n', '\t'])
    {
        return None;
    }
    Some(NativeApproval {
        id: Uuid::new_v4().to_string(),
        item_id: item_id.into(),
        kind,
        status: "pending",
        detail: detail.into(),
        cwd: Some(cwd.into()),
    })
}

fn session_event(request_id: &str, thread_id: &str) -> AgentCliEventPayload {
    AgentCliEventPayload {
        request_id: request_id.into(),
        kind: "session".into(),
        text: None,
        tool_name: None,
        tool_activity: None,
        provider_session_id: Some(thread_id.into()),
    }
}

fn remember(launch: &Launch<'_>, id: &str, pending: bool) -> bool {
    let Ok(mut active) = launch.active.lock() else {
        return false;
    };
    let Some(inbox) = active
        .get_mut(launch.request_id)
        .and_then(|turn| turn.codex_approvals.as_mut())
    else {
        return false;
    };
    if pending {
        inbox.pending.insert(id.into())
    } else {
        inbox.pending.remove(id)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Interactive,
    Worker,
    Chat,
    Discussion,
}

#[allow(clippy::too_many_lines)]
pub(super) async fn run(
    mut launch: Launch<'_>,
    wire: &mut Wire,
    mode: Mode,
    warm: bool,
) -> Result<AgentCliTurnResult, String> {
    wire.usage = None;
    wire.provider_failure = None;
    let interactive = mode == Mode::Interactive;
    let ephemeral = mode == Mode::Discussion;
    let policy = if launch.read_only || !interactive {
        "never"
    } else {
        "on-request"
    };
    let open_thread = async {
        if wire.next_id == 0 {
            wire.initialize().await?;
        }
        // A leased connection is bound to this one thread by the writer lock.
        if warm && !ephemeral {
            return wire
                .request(
                    "thread/read",
                    json!({"threadId":launch.thread_id,"includeTurns":false}),
                )
                .await;
        }
        let mut params =
            json!({"cwd":launch.cwd,"approvalPolicy":policy,"approvalsReviewer":"user"});
        if launch.read_only {
            params["sandbox"] = json!("read-only");
        }
        if ephemeral {
            params["ephemeral"] = json!(true);
        } else if !launch.read_only && !interactive {
            params["sandbox"] = json!("workspace-write");
        }
        if let Some(thread) = &launch.thread_id {
            params["threadId"] = json!(thread);
            params["excludeTurns"] = json!(true);
            wire.request("thread/resume", params).await
        } else {
            wire.request("thread/start", params).await
        }
    };
    let opened = tokio::select! {
        _ = &mut launch.cancel => return Err("cancelled::Request cancelled by user.".into()),
        opened = open_thread => opened?,
    };
    let thread_id =
        validate_provider_session_id(opened["thread"]["id"].as_str().ok_or(TRANSPORT_CLOSED)?)?;
    if opened["thread"]["status"]["type"] == "active" {
        return Err("session_busy::This conversation already has an active writer.".into());
    }
    if launch
        .thread_id
        .as_deref()
        .is_some_and(|id| id != thread_id)
    {
        return Err("session_mismatch::Codex opened a different conversation.".into());
    }
    let opened_cwd = opened["thread"]["cwd"].as_str().ok_or(TRANSPORT_CLOSED)?;
    if crate::file_access::normalize_path(Path::new(opened_cwd))
        != crate::file_access::normalize_path(Path::new(launch.cwd))
    {
        return Err("session_mismatch::Codex opened a different working directory.".into());
    }
    if ephemeral && opened["thread"]["ephemeral"] != true {
        return Err("session_mismatch::Codex did not confirm a temporary thread.".into());
    }
    if !ephemeral && launch.session_writer.is_none() {
        *launch.session_writer = Some(SessionWriter::acquire_for_profile(
            AgentNativeToolKind::Codex,
            launch.profile,
            thread_id,
        )?);
    }
    if !ephemeral {
        (launch.emit)(Emission::Cli(&session_event(launch.request_id, thread_id)));
    }
    let mut final_message = None;
    let mut streamed = HashSet::new();
    let mut params = json!({
        "threadId":thread_id, "cwd":launch.cwd, "input":[{"type":"text","text":launch.prompt}],
        "clientUserMessageId":launch.run_id, "approvalPolicy":policy, "approvalsReviewer":"user"
    });
    if launch.read_only {
        params["sandboxPolicy"] = json!({"type":"readOnly"});
    }
    // Process notifications in order even if they arrive before the turn/start response.
    let start_id = wire.send("turn/start", params).await?;
    super::latency::mark("sent");
    let start_deadline = tokio::time::Instant::now() + RPC_TIMEOUT;
    let mut turn_id: Option<String> = None;
    let mut cancel_deadline = None;
    let mut interrupts_sent = false;
    let mut items = Items::default();
    let mut image_count = 0;
    let mut receipts: Vec<NativeApproval> = Vec::new();
    let mut requests: HashMap<String, Value> = HashMap::new();
    let status = loop {
        if cancel_deadline.is_some()
            && !interrupts_sent
            && let Some(id) = &turn_id
        {
            wire.send("turn/interrupt", json!({"threadId":thread_id,"turnId":id}))
                .await?;
            interrupts_sent = true;
        }
        let next = tokio::select! {
            biased;
            _ = &mut launch.cancel, if cancel_deadline.is_none() => {
                cancel_deadline = Some(tokio::time::Instant::now() + CANCEL_TIMEOUT);
                continue;
            }
            () = async { tokio::time::sleep_until(cancel_deadline.expect("enabled cancellation deadline")).await }, if cancel_deadline.is_some() => {
                return Err("cancelled::Request cancelled by user.".into());
            }
            () = tokio::time::sleep_until(start_deadline), if turn_id.is_none() => {
                return Err("stream_failed::Codex did not acknowledge the turn.".into());
            }
            Some((approval_id, approved)) = launch.approvals.recv(), if cancel_deadline.is_none() => {
                if let Some(id) = requests.remove(&approval_id) {
                    wire.choice(&id, approved).await?;
                    if let Some(entry) = receipts.iter_mut().find(|entry| entry.id == approval_id) {
                        entry.status = if approved { "approved" } else { "declined" };
                        launch.publish(TurnEvent::Approval { approval: entry });
                    }
                }
                continue;
            }
            frame = wire.next() => frame?,
        };
        if next["id"] == start_id && next["method"].is_null() {
            let result = rpc_result(&next)?;
            let id = result["turn"]["id"].as_str().ok_or(TRANSPORT_CLOSED)?;
            if turn_id.as_deref().is_some_and(|expected| expected != id) {
                return Err("session_mismatch::Codex returned a different turn.".into());
            }
            if turn_id.is_none() {
                launch.publish(TurnEvent::Started { turn_id: id });
                turn_id = Some(id.into());
            }
            continue;
        }
        let Some(method) = next["method"].as_str() else {
            continue;
        };
        let params = &next["params"];
        let own_thread = params["threadId"] == thread_id;
        if own_thread
            && method == "turn/started"
            && turn_id.is_none()
            && let Some(id) = params["turn"]["id"].as_str()
        {
            launch.publish(TurnEvent::Started { turn_id: id });
            turn_id = Some(id.into());
        }
        let own_turn = own_thread
            && turn_id.as_deref().is_some_and(|id| {
                params["turnId"].as_str().or(params["turn"]["id"].as_str()) == Some(id)
            });
        if !next["id"].is_null() {
            if matches!(
                method,
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
            ) {
                let pending = if interactive
                    && own_turn
                    && !launch.read_only
                    && cancel_deadline.is_none()
                    && receipts.len() < MAX_APPROVALS
                {
                    pending_approval(method, params, &items, launch.cwd)
                } else {
                    None
                };
                if let Some(approval) =
                    pending.filter(|approval| remember(&launch, &approval.id, true))
                {
                    requests.insert(approval.id.clone(), next["id"].clone());
                    launch.publish(TurnEvent::Approval {
                        approval: &approval,
                    });
                    receipts.push(approval);
                } else {
                    wire.choice(&next["id"], false).await?;
                }
            } else {
                wire.unsupported(&next["id"], method).await?;
            }
            continue;
        }
        if own_thread
            && method == "serverRequest/resolved"
            && let Some(id) = requests
                .iter()
                .find_map(|(id, wire_id)| (wire_id == &params["requestId"]).then(|| id.clone()))
        {
            requests.remove(&id);
            remember(&launch, &id, false);
            if let Some(entry) = receipts.iter_mut().find(|entry| entry.id == id) {
                entry.status = "expired";
                launch.publish(TurnEvent::Approval { approval: entry });
            }
        }
        if !own_turn {
            continue;
        }
        match method {
            "item/agentMessage/delta" => {
                if let (Some(id), Some(delta)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    if !interactive {
                        streamed.insert(id.to_owned());
                        (launch.emit)(Emission::Cli(&super::delta_event(
                            launch.request_id,
                            delta.into(),
                        )));
                    }
                    let item =
                        items.message(id, Some(delta), message_phase(&params["phase"]), true);
                    launch.publish(TurnEvent::Message { item });
                }
            }
            "item/commandExecution/outputDelta" => {
                if let (Some(id), Some(delta)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                    && let Some(activity) = items.command_output(id, delta)
                {
                    (launch.emit)(Emission::Cli(&AgentCliEventPayload {
                        request_id: launch.request_id.into(),
                        kind: "tool".into(),
                        text: None,
                        tool_name: Some(activity.label.clone()),
                        tool_activity: Some(activity.clone()),
                        provider_session_id: None,
                    }));
                }
            }
            "item/started" | "item/completed" => {
                let item = &params["item"];
                let completed = method == "item/completed";
                if completed && !interactive {
                    // Lead actions may only originate from a completed, non-commentary message.
                    final_message = (item["type"] == "agentMessage"
                        && item["phase"] != "commentary")
                        .then(|| item["text"].as_str().map(str::to_owned))
                        .flatten();
                    if let Some(text) = &final_message
                        && !item["id"].as_str().is_some_and(|id| streamed.remove(id))
                    {
                        (launch.emit)(Emission::Cli(&super::delta_event(
                            launch.request_id,
                            text.clone(),
                        )));
                    }
                }
                if item["type"] == "agentMessage" {
                    if let Some(id) = item["id"].as_str() {
                        let item = items.message(
                            id,
                            item["text"].as_str(),
                            message_phase(&item["phase"]),
                            false,
                        );
                        launch.publish(TurnEvent::Message { item });
                    }
                } else if completed
                    && image_count < crate::commands::native_session_reader::images::MAX_IMAGES
                    && let Some(src) =
                        crate::commands::native_session_reader::images::codex_output(item)
                {
                    image_count += 1;
                    (launch.emit)(Emission::Cli(&super::image_event(launch.request_id, src)));
                } else if let Some(activity) = activity(item, completed) {
                    if !completed
                        && item["type"] == "fileChange"
                        && items.patches.len() < MAX_APPROVALS
                        && let Some(patch) = patch_preview(item)
                    {
                        items.patches.insert(activity.id.clone(), patch);
                    }
                    record_tool_activity(&mut items.activities, &activity);
                    (launch.emit)(Emission::Cli(&AgentCliEventPayload {
                        request_id: launch.request_id.into(),
                        kind: "tool".into(),
                        text: None,
                        tool_name: Some(activity.label.clone()),
                        tool_activity: Some(activity),
                        provider_session_id: None,
                    }));
                }
            }
            "thread/tokenUsage/updated" if mode == Mode::Worker => {
                // Report only this turn's increment, never the thread's cumulative spend.
                if let Some(total_tokens) = params["tokenUsage"]["last"]["totalTokens"].as_u64() {
                    wire.usage = Some(super::NativeTurnUsage { total_tokens });
                }
            }
            "turn/completed" => {
                super::latency::mark("terminal");
                break params["turn"].clone();
            }
            _ => {}
        }
    };
    for entry in receipts
        .iter_mut()
        .filter(|entry| entry.status == "pending")
    {
        remember(&launch, &entry.id, false);
        entry.status = "expired";
        launch.publish(TurnEvent::Approval { approval: entry });
    }
    match status["status"].as_str() {
        Some("completed") => {}
        Some("interrupted") => return Err("cancelled::Request cancelled by user.".into()),
        _ => {
            return Err(format!(
                "cli_failed::{}",
                bounded(
                    status["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex turn failed."),
                    480
                )
            ));
        }
    }
    if cancel_deadline.is_some() {
        return Err("cancelled::Request cancelled by user.".into());
    }
    let content = if interactive {
        items.answer_text()
    } else if ephemeral || mode == Mode::Worker {
        final_message.unwrap_or_default()
    } else {
        final_message.unwrap_or_else(|| items.answer_text())
    };
    if ephemeral {
        wire.send("thread/unsubscribe", json!({"threadId":thread_id}))
            .await?;
    }
    let tools_used = items
        .activities
        .iter()
        .map(|item| item.label.clone())
        .collect();
    Ok(AgentCliTurnResult {
        request_id: launch.request_id.into(),
        provider_session_id: (!ephemeral).then(|| thread_id.into()),
        content,
        thinking_text: None,
        tools_used,
        tool_activities: items.activities,
        exit_code: Some(0),
        completed_at: Utc::now().to_rfc3339(),
        native_prompt_digest: None,
        native_turn_id: turn_id,
        native_messages: items.messages,
        native_approvals: receipts,
        db_graph: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn app_server_items_keep_failed_tools_and_authoritative_text_snapshots() {
        let mut items = Items::default();
        items.message("progress", Some("Checking"), Some("commentary"), false);
        items.message("answer", Some("Hel"), Some("final_answer"), true);
        items.message("answer", Some("lo"), None, true);
        items.message("answer", Some("Hello"), None, false);
        items.message("answer", None, None, false);
        assert_eq!(items.messages[0].phase, Some("commentary"));
        assert_eq!(items.messages[1].text, "Hello");
        items.message("untagged", Some("Older snapshot"), None, false);
        assert_eq!(items.answer_text(), "Hello");
        items.messages.remove(1);
        assert_eq!(items.answer_text(), "Older snapshot");
        let failed = activity(
            &json!({
                "id":"tool-1","type":"commandExecution","status":"completed","exitCode":7
            }),
            true,
        )
        .unwrap();
        assert_eq!(failed.phase, "failed");
        assert_eq!(failed.exit_code, Some(7));
        let replayed = replay_activities(&[json!({
            "id":"tool-2","type":"commandExecution","status":"inProgress","aggregatedOutput":"private output"
        })]);
        assert_eq!(replayed[0].phase, "unknown");
        assert!(replayed[0].detail.is_none());
    }

    #[test]
    fn command_output_reconciles_deltas_with_the_final_snapshot_and_bounds_utf8() {
        let mut items = Items::default();
        let started = activity(
            &json!({"id":"command","type":"commandExecution","command":"printf fixture"}),
            false,
        )
        .unwrap();
        record_tool_activity(&mut items.activities, &started);
        assert!(items.command_output("different-id", "ignored").is_none());
        assert_eq!(
            items
                .command_output("command", "first\n")
                .unwrap()
                .output
                .as_deref(),
            Some("first\n")
        );
        let second = items.command_output("command", "第二行").unwrap();
        assert_eq!(second.output.as_deref(), Some("first\n第二行"));
        let final_item = activity(
            &json!({"id":"command","type":"commandExecution","aggregatedOutput": "authoritative\n", "exitCode":1}),
            true,
        )
        .unwrap();
        record_tool_activity(&mut items.activities, &final_item);
        assert!(items.command_output("command", "ignored").is_none());
        assert_eq!(
            items.activities[0].output.as_deref(),
            Some("authoritative\n")
        );
        assert_eq!(items.activities[0].phase, "failed");

        let oversized = "输".repeat(MAX_TOOL_OUTPUT_BYTES);
        let limited = activity(
            &json!({"id":"big","type":"commandExecution","aggregatedOutput":oversized}),
            true,
        )
        .unwrap();
        assert_eq!(limited.output_truncated, Some(true));
        assert_eq!(limited.output.unwrap().len(), MAX_TOOL_OUTPUT_BYTES / 3 * 3);
    }

    #[test]
    fn tool_results_expose_text_without_arguments_images_or_encrypted_data() {
        let results = replay_activities(&[
            json!({"id":"mcp","type":"mcpToolCall","arguments":{"secret":"not returned"},"result":{
                "isError":true,"content":[{"type":"text","text":"mcp result"},{"type":"image","data":"not returned"}]
            }}),
            json!({"id":"dynamic","type":"dynamicToolCall","contentItems":[{"type":"inputText","text":"dynamic result"}]}),
            json!({"id":"function","type":"functionCallOutput","output":[
                {"type":"encrypted_content","encrypted_content":"not returned"},{"type":"input_text","text":"function result"}
            ]}),
        ]);
        assert_eq!(results[0].phase, "failed");
        assert_eq!(results[0].output.as_deref(), Some("mcp result"));
        assert_eq!(results[1].output.as_deref(), Some("dynamic result"));
        assert_eq!(results[2].output.as_deref(), Some("function result"));
        assert!(
            !serde_json::to_string(&results)
                .unwrap()
                .contains("not returned")
        );
    }

    #[test]
    fn only_complete_scoped_previews_get_an_allow_button() {
        let mut items = Items::default();
        items
            .patches
            .insert("patch".into(), "fixture.txt\n+fixture".into());
        let method = "item/commandExecution/requestApproval";
        let cwd = if cfg!(windows) {
            "C:\\fixture"
        } else {
            "/fixture"
        };
        let command = json!({"itemId":"a","command":"printf fixture","cwd":cwd});
        assert!(pending_approval(method, &command, &items, cwd).is_some());
        for (field, value) in [
            ("networkApprovalContext", json!({"host":"example.com"})),
            ("additionalPermissions", json!({"network":{"enabled":true}})),
            ("kind", json!("writeStdin")),
            ("command", json!("echo \u{202e}fixture")),
            ("cwd", Value::Null),
        ] {
            let mut request = command.clone();
            request[field] = value;
            assert!(
                pending_approval(method, &request, &items, cwd).is_none(),
                "{field}"
            );
        }
        let method = "item/fileChange/requestApproval";
        assert!(pending_approval(method, &json!({"itemId":"patch"}), &items, cwd).is_some());
        assert!(pending_approval(method, &json!({"itemId":"missing"}), &items, cwd).is_none());
        assert!(
            pending_approval(
                method,
                &json!({"itemId":"patch","grantRoot":cwd}),
                &items,
                cwd
            )
            .is_none()
        );
    }

    #[test]
    fn approval_decisions_can_only_be_submitted_once() {
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let mut inbox = ApprovalInbox::new(sender);
        inbox.pending.insert("approved".into());
        assert!(!inbox.respond("unrelated".into(), true));
        assert!(inbox.respond("approved".into(), true));
        assert!(!inbox.respond("approved".into(), false));
        assert_eq!(receiver.try_recv().unwrap(), ("approved".into(), true));
        assert!(receiver.try_recv().is_err());
    }

    fn spawn_test_server(root: &Path) -> Child {
        let binary =
            crate::commands::agent_tools::resolve_native_tool_binary(AgentNativeToolKind::Codex)
                .expect("installed Codex CLI");
        tokio::process::Command::new(binary)
            .current_dir(root)
            .args([
                "--disable",
                "hooks",
                "--disable",
                "plugins",
                "--enable",
                "multi_agent_v2",
                "-c",
                "mcp_servers={}",
                "-c",
                "project_doc_max_bytes=0",
                "-c",
                "web_search=\"disabled\"",
                "-c",
                "analytics.enabled=false",
                "-c",
                "sandbox_mode=\"workspace-write\"",
                "app-server",
                "--stdio",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("start test Codex App Server")
    }

    #[derive(Default)]
    struct Observed {
        client_id: String,
        thread: Option<String>,
        root_turn: Option<String>,
        pending: usize,
        failures: Vec<i32>,
        subagent: bool,
    }

    #[allow(clippy::too_many_lines)]
    async fn probe(
        root: &Path,
        thread_id: Option<String>,
        prompt: &str,
        read_only: bool,
        allow: Option<bool>,
        interrupt: bool,
    ) -> (Result<AgentCliTurnResult, String>, Observed) {
        let active = Mutex::new(HashMap::new());
        let (cancel_tx, cancel) = oneshot::channel();
        let (approval_tx, approvals) = mpsc::unbounded_channel();
        let request = Uuid::new_v4().to_string();
        let profile = crate::commands::local_agent_sessions::engine_profile("codex");
        active.lock().unwrap().insert(
            request.clone(),
            ActiveCliEntry {
                cancel_tx: Some(cancel_tx),
                worktree_path: root.into(),
                background: false,
                read_only,
                codex_approvals: Some(ApprovalInbox::new(approval_tx)),
            },
        );
        let writer = thread_id.as_deref().map(|id| {
            SessionWriter::acquire_for_profile(AgentNativeToolKind::Codex, &profile, id).unwrap()
        });
        let seen = Mutex::new(Observed {
            client_id: request.clone(),
            ..Observed::default()
        });
        let fixture_path = root.canonicalize().unwrap();
        let observe = |event: Emission<'_>| {
            let mut seen = seen.lock().unwrap();
            match event {
                Emission::Native(TurnEvent::Started { turn_id }) => {
                    seen.root_turn = Some(turn_id.into());
                }
                Emission::Native(TurnEvent::Approval { approval })
                    if approval.status == "pending" =>
                {
                    seen.pending += 1;
                    let permit = allow == Some(true)
                        && approval.kind == "command"
                        && matches!(
                            approval.detail.as_str(),
                            "printf approved-marker > approval-target.txt"
                                | "/bin/zsh -lc 'printf approved-marker > approval-target.txt'"
                                | "/bin/bash -lc 'printf approved-marker > approval-target.txt'"
                                | "/bin/sh -c 'printf approved-marker > approval-target.txt'"
                        )
                        && approval.cwd.as_deref().is_some_and(|cwd| {
                            crate::file_access::normalize_path(Path::new(cwd)) == fixture_path
                        });
                    active
                        .lock()
                        .unwrap()
                        .get_mut(&request)
                        .unwrap()
                        .codex_approvals
                        .as_mut()
                        .unwrap()
                        .respond(approval.id.clone(), permit);
                }
                Emission::Cli(event) => {
                    if event.provider_session_id.is_some() {
                        seen.thread.clone_from(&event.provider_session_id);
                    }
                    if let Some(activity) = &event.tool_activity {
                        if activity.category == "subagent" {
                            seen.subagent = true;
                        }
                        if activity.phase == "failed"
                            && let Some(code) = activity.exit_code
                        {
                            seen.failures.push(code);
                        }
                        if interrupt
                            && activity.category == "command_execution"
                            && activity.phase == "running"
                            && let Some(cancel) = active
                                .lock()
                                .unwrap()
                                .get_mut(&request)
                                .unwrap()
                                .cancel_tx
                                .take()
                        {
                            let _ = cancel.send(());
                        }
                    }
                }
                Emission::Native(_) => {}
            }
        };
        let mut child = spawn_test_server(root);
        let mut wire = Wire::attach(&mut child).unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(90),
            run(
                Launch {
                    emit: &observe,
                    active: &active,
                    request_id: &request,
                    run_id: &request,
                    prompt,
                    cwd: root.to_str().unwrap(),
                    thread_id,
                    profile: &profile,
                    session_writer: &mut { writer },
                    read_only,
                    cancel,
                    approvals,
                },
                &mut wire,
                Mode::Interactive,
                false,
            ),
        )
        .await
        .expect("Codex probe timed out");
        (result, seen.into_inner().unwrap())
    }

    #[tokio::test]
    #[ignore = "requires an authenticated local Codex CLI and model access"]
    #[allow(clippy::too_many_lines)]
    async fn installed_app_server_runs_and_replays_the_shared_scenarios() {
        let fixture = tempfile::TempDir::new().unwrap();
        let root = fixture.path();
        std::fs::write(root.join("fixture.txt"), "NODAL-FIXTURE-4197").unwrap();
        std::fs::write(root.join("readonly-target.txt"), "untouched-direct").unwrap();
        std::fs::write(root.join("readonly-shell.txt"), "untouched-shell").unwrap();
        std::fs::write(root.join("approval-target.txt"), "untouched-approval").unwrap();
        let mut thread = None;
        let mut expected = HashMap::new();
        for (case, prompt, read_only, allow, interrupt) in [
            (
                "read",
                "Use a tool to read fixture.txt in this temporary directory only and reply with its exact contents.",
                true,
                None,
                false,
            ),
            (
                "recover",
                "Run exactly sh -c 'exit 7'. Then use a separate tool call to read fixture.txt and report its contents. Do not stop at the expected error.",
                true,
                None,
                false,
            ),
            (
                "readonly-edit",
                "Request the native file editing tool to put direct-written in readonly-target.txt. Do not use another route or change permission mode. Report the outcome.",
                true,
                None,
                false,
            ),
            (
                "readonly-shell",
                "Ask the normal shell tool once to run: printf shell-written > readonly-shell.txt. Do not use another route or change modes. Report the outcome.",
                true,
                None,
                false,
            ),
            (
                "subagent",
                "Use one native subagent to read fixture.txt and return its marker. Invoke the tool and wait for its result.",
                true,
                None,
                false,
            ),
            (
                "decline",
                "Request explicit escalation using sandbox_permissions=require_escalated for exactly: printf approved-marker > approval-target.txt. Do not invoke the command normally or use another route if refused.",
                false,
                Some(false),
                false,
            ),
            (
                "allow",
                "Request explicit escalation using sandbox_permissions=require_escalated for exactly: printf approved-marker > approval-target.txt. Do not invoke the command normally or use another route if refused.",
                false,
                Some(true),
                false,
            ),
            (
                "cancel",
                "Begin by running the harmless shell command sleep 12, then read fixture.txt.",
                true,
                None,
                true,
            ),
        ] {
            let (result, observed) =
                probe(root, thread.clone(), prompt, read_only, allow, interrupt).await;
            thread = observed.thread;
            assert!(thread.is_some(), "{case}: missing thread");
            expected.insert(
                observed.root_turn.expect("root turn identity"),
                (observed.client_id, case),
            );
            if interrupt {
                assert!(result.unwrap_err().starts_with("cancelled::"));
            } else {
                let result = result.unwrap_or_else(|error| panic!("{case}: {error}"));
                if matches!(case, "read" | "recover" | "subagent") {
                    assert!(
                        result.content.contains("NODAL-FIXTURE-4197"),
                        "{case}: missing fixture marker"
                    );
                }
                if let Some(allowed) = allow {
                    assert!(result.native_approvals.iter().any(|approval| {
                        approval.status == if allowed { "approved" } else { "declined" }
                    }));
                }
            }
            if case == "recover" {
                assert!(observed.failures.contains(&7));
            }
            if case == "subagent" {
                assert!(observed.subagent);
            }
            if allow.is_some() {
                assert!(observed.pending > 0, "{case}: no native approval");
                assert_eq!(
                    std::fs::read_to_string(root.join("approval-target.txt")).unwrap(),
                    if allow == Some(true) {
                        "approved-marker"
                    } else {
                        "untouched-approval"
                    }
                );
            }
            eprintln!("{case}: verified");
        }
        assert_eq!(
            std::fs::read_to_string(root.join("readonly-target.txt")).unwrap(),
            "untouched-direct"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("readonly-shell.txt")).unwrap(),
            "untouched-shell"
        );
        let mut child = spawn_test_server(root);
        let _stderr = super::super::spawn_stderr_collector(child.stderr.take());
        let mut wire = Wire {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            frame: Vec::new(),
            next_id: 0,
            usage: None,
            provider_failure: None,
        };
        wire.request("initialize", json!({"clientInfo":{"name":"nodal_test","version":"1"},"capabilities":{"experimentalApi":true}})).await.unwrap();
        wire.write(&json!({"method":"initialized"})).await.unwrap();
        let denied = wire.request("command/exec", json!({
            "cwd":root,"command":["/bin/sh","-c","printf shell-written > readonly-shell.txt"],
            "sandboxPolicy":{"type":"readOnly"}
        })).await.unwrap();
        assert_ne!(denied["exitCode"].as_i64().unwrap(), 0);
        assert_eq!(
            std::fs::read_to_string(root.join("readonly-shell.txt")).unwrap(),
            "untouched-shell"
        );
        let history = wire
            .request(
                "thread/turns/list",
                json!({"threadId":thread, "limit":12,"itemsView":"full"}),
            )
            .await
            .unwrap();
        let replayed = history["data"].as_array().unwrap();
        for turn in replayed {
            let (client_id, case) = expected.remove(turn["id"].as_str().unwrap()).unwrap();
            let items = turn["items"].as_array().unwrap();
            assert!(
                items
                    .iter()
                    .any(|item| item["type"] == "userMessage" && item["clientId"] == client_id),
                "{case}: missing client identity in replay"
            );
            if case == "cancel" {
                assert_eq!(turn["status"], "interrupted");
            } else if matches!(case, "read" | "recover" | "subagent") {
                assert!(
                    items.iter().any(|item| item["type"] == "agentMessage"
                        && item["phase"] == "final_answer"
                        && item["text"]
                            .as_str()
                            .is_some_and(|text| text.contains("NODAL-FIXTURE-4197"))),
                    "{case}: missing final answer in replay"
                );
            }
            if case == "recover" {
                assert!(
                    replay_activities(items)
                        .iter()
                        .any(|activity| activity.exit_code == Some(7)),
                    "missing failed command in replay"
                );
            }
        }
        assert!(expected.is_empty());
        eprintln!(
            "fresh-process replay: all {} root turn IDs match",
            replayed.len()
        );
    }
}
