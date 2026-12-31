//! Bounded, exclusive leases for local agents. No replay after delivery.
use super::*;
use codex_app_server::{Mode, Wire};
use serde_json::json;
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

mod budget;
#[cfg(unix)]
pub(super) mod worker;
use budget::Budget;

#[derive(Default)]
struct Pool {
    generation: u64,
    idle: VecDeque<Box<Idle>>,
    starting: VecDeque<Starting>,
    sweeping: bool,
}

static POOL: Mutex<Pool> = Mutex::new(Pool {
    generation: 0,
    idle: VecDeque::new(),
    starting: VecDeque::new(),
    sweeping: false,
});

pub(super) struct Idle {
    session: Option<SessionWriterKey>,
    expires: Instant,
    connection: Connection,
}

impl std::fmt::Debug for Idle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Idle native agent")
    }
}

pub(super) fn clear() {
    if let Ok(mut pool) = POOL.lock() {
        pool.generation += 1;
        pool.idle.clear();
        pool.starting.clear();
    }
}

pub(super) fn claim(key: &SessionWriterKey) -> Option<Box<Idle>> {
    let mut pool = POOL.lock().ok()?;
    let index = pool
        .idle
        .iter()
        .position(|idle| idle.session.as_ref() == Some(key))?;
    pool.idle.remove(index)
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    tool: AgentNativeToolKind,
    profile: String,
    binary: PathBuf,
    // A CLI update at the same path must invalidate open runtimes.
    #[cfg(unix)]
    image: Option<(u64, u64, i64, i64)>,
    cwd: PathBuf,
    #[cfg(unix)]
    directory: (u64, u64),
    local: String,
    role: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
    mode: Mode,
}

pub(super) struct Connection {
    scope: Scope,
    generation: u64,
    child: Child,
    pub wire: Wire,
    pub warm: bool,
    initial_id: Option<String>,
    #[cfg(unix)]
    worker_run: Option<String>,
    #[cfg(unix)]
    worker_group: Option<worker::Group>,
}

impl Connection {
    pub fn release(self, writer: Option<&SessionWriter>) {
        self.release_with_budget(writer, Budget::current());
    }

    fn release_with_budget(self, writer: Option<&SessionWriter>, budget: Budget) {
        let session = writer.map(|writer| writer.0.clone());
        if (self.scope.mode == Mode::Discussion) != session.is_none() {
            return;
        }
        let Ok(mut pool) = POOL.lock() else { return };
        if pool.generation != self.generation {
            return;
        }
        pool.trim(budget);
        if budget.capacity == 0 {
            return;
        }
        let expires = Instant::now() + budget.retention(self.warm);
        pool.idle
            .retain(|old| old.session != session || old.connection.scope != self.scope);
        if pool.idle.len() >= budget.capacity {
            pool.idle.pop_front();
        }
        pool.idle.push_back(Box::new(Idle {
            session,
            expires,
            connection: self,
        }));
        pool.schedule_sweep();
    }

    async fn handshake(&mut self) -> Result<(), String> {
        match self.scope.tool {
            AgentNativeToolKind::Codex => self.wire.initialize().await,
            AgentNativeToolKind::ClaudeCode => {
                let id = Uuid::new_v4().to_string();
                self.wire.write(&json!({"type":"control_request","request_id":id,"request":{"subtype":"initialize"}})).await?;
                loop {
                    let frame = self.wire.next().await?;
                    if frame["type"] == "control_response" && frame["response"]["request_id"] == id
                    {
                        return if frame["response"]["subtype"] == "success" {
                            Ok(())
                        } else {
                            Err("Claude initialization failed".into())
                        };
                    }
                }
            }
            AgentNativeToolKind::Antigravity => {
                let frame = self.wire.next().await?;
                if frame["event"] != "init" {
                    return Err("Missing Antigravity initialization".into());
                }
                let id = validate_provider_session_id(
                    frame["conversation_id"].as_str().unwrap_or_default(),
                )?;
                self.initial_id = Some(id.to_owned());
                Ok(())
            }
            AgentNativeToolKind::Opencode => unreachable!(),
        }
    }
}

pub(super) fn command(
    binary: &Path,
    tool: AgentNativeToolKind,
    profile: &str,
    cwd: &Path,
    args: &[String],
    env: &[(String, String)],
    piped: bool,
) -> Command {
    let mut cmd = Command::new(binary);
    if tool == AgentNativeToolKind::Codex {
        cmd.env("CODEX_HOME", profile);
    }
    for (key, _) in std::env::vars_os() {
        if let Some(name) = key.to_str()
            && crate::terminal::shell::is_leaked_launcher_env_key(name)
        {
            cmd.env_remove(&key);
        }
    }
    cmd.args(args)
        .current_dir(cwd)
        .stdin(if piped { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(path) = resolved_shell_path_env() {
        cmd.env("PATH", path);
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd
}

pub(super) struct Request<'a> {
    pub tool: AgentNativeToolKind,
    pub binary: &'a Path,
    pub profile: &'a str,
    pub cwd: &'a Path,
    pub foreground: Option<(&'a str, &'a str)>,
    pub extras: &'a CliLaunchExtras,
    pub mode: Mode,
}

impl Request<'_> {
    fn scope(&self) -> Option<Scope> {
        self.scope_for(None)
    }

    fn scope_for(&self, worker: Option<(&str, &str)>) -> Option<Scope> {
        let extras = self.extras;
        if extras.headless_specialist != worker.is_some()
            || (self.mode == Mode::Worker) != worker.is_some()
            || !extras.mcp_endpoints.is_empty()
            || !matches!(
                extras.runtime.cli_sandbox.as_deref(),
                Some("workspace_write" | "plan_readonly")
            )
            || std::env::var_os("NODAL_DISABLE_NATIVE_REUSE").is_some()
        {
            return None;
        }
        let (local, role) = if let Some((key, role)) = worker {
            if key.is_empty()
                || role.is_empty()
                || extras.runtime.discussion_only
                || self.foreground.is_some()
                || extras.codex_app_server
                || extras.read_only
                    != (extras.runtime.cli_sandbox.as_deref() == Some("plan_readonly"))
                || !self.binary.is_absolute()
                || !matches!(
                    self.tool,
                    AgentNativeToolKind::Codex
                        | AgentNativeToolKind::ClaudeCode
                        | AgentNativeToolKind::Antigravity
                )
            {
                return None;
            }
            (key, role)
        } else if extras.runtime.discussion_only {
            if self.mode != Mode::Discussion
                || self.tool != AgentNativeToolKind::Codex
                || !extras.read_only
            {
                return None;
            }
            ("", "")
        } else {
            let (local, role) = self.foreground?;
            if local.is_empty() || role.is_empty() || self.mode == Mode::Discussion {
                return None;
            }
            (local, role)
        };
        // None selects a stdin transport. No prompt or resume id is retained in cached argv.
        let launch = build_launch(self.tool, None, None, extras, false).ok()?;
        let cwd = self.cwd.canonicalize().ok()?;
        #[cfg(unix)]
        let directory = {
            use std::os::unix::fs::MetadataExt;
            let meta = cwd.metadata().ok()?;
            (meta.dev(), meta.ino())
        };
        Some(Scope {
            tool: self.tool,
            profile: self.profile.to_owned(),
            binary: self.binary.to_owned(),
            #[cfg(unix)]
            image: if self.binary.is_absolute() {
                use std::os::unix::fs::MetadataExt;
                let metadata = self.binary.metadata().ok()?;
                Some((
                    metadata.dev(),
                    metadata.ino(),
                    metadata.ctime(),
                    metadata.ctime_nsec(),
                ))
            } else {
                None
            },
            cwd,
            #[cfg(unix)]
            directory,
            local: local.to_owned(),
            role: role.to_owned(),
            args: launch.args,
            env: launch.extra_env,
            mode: self.mode,
        })
    }

    // None is the only safe fallback point. No user message has been written yet.
    pub async fn connect(
        &self,
        request_id: &str,
        writer: &mut Option<SessionWriter>,
    ) -> Option<Connection> {
        let scope = self.scope()?;
        let (generation, previous, starting) = {
            let mut pool = POOL.lock().ok()?;
            let previous = if self.mode == Mode::Discussion {
                let index = pool
                    .idle
                    .iter()
                    .position(|idle| idle.session.is_none() && idle.connection.scope == scope);
                index.and_then(|i| pool.idle.remove(i))
            } else {
                writer.as_mut().and_then(|w| w.1.take())
            };
            let starting = pool
                .take_starting(request_id)
                .filter(|s| writer.is_none() && s.scope == scope);
            (pool.generation, previous, starting)
        };
        if let Some(starting) = starting {
            let mut ready = starting.ready.await.ok()??;
            let current_generation = POOL.lock().ok()?.generation;
            if ready.generation != current_generation
                || ready.scope != self.scope()?
                || !matches!(ready.child.try_wait(), Ok(None))
            {
                return None;
            }
            return Some(ready);
        }
        if let Some(mut idle) = previous
            && idle.connection.generation == generation
            && idle.expires > Instant::now()
            && idle.connection.scope == scope
            && matches!(idle.connection.child.try_wait(), Ok(None))
        {
            idle.connection.warm = true;
            return Some(idle.connection);
        }
        Self::spawn(scope, generation, writer.as_ref()).await
    }

    async fn spawn(
        scope: Scope,
        generation: u64,
        writer: Option<&SessionWriter>,
    ) -> Option<Connection> {
        let mut cmd = command(
            &scope.binary,
            scope.tool,
            &scope.profile,
            &scope.cwd,
            &scope.args,
            &scope.env,
            true,
        );
        if scope.tool != AgentNativeToolKind::Codex
            && let Some(writer) = writer
        {
            cmd.args(["--resume", writer.provider_id()]);
        }
        let mut child = cmd.spawn().ok()?;
        let wire = Wire::attach(&mut child).ok()?;
        let mut connection = Connection {
            scope,
            generation,
            child,
            wire,
            warm: false,
            initial_id: None,
            #[cfg(unix)]
            worker_run: None,
            #[cfg(unix)]
            worker_group: None,
        };
        tokio::time::timeout(Duration::from_secs(12), connection.handshake())
            .await
            .ok()?
            .ok()?;
        Some(connection)
    }
}

// Skip duplicate session events only after an exact ID match. Successful
// Claude terminal frames repeat the entire answer; avoid copying it when
// deltas have already supplied the text. Still require authoritative success.
fn bound_claude_events(
    request_id: &str,
    frame: &serde_json::Value,
    state: &mut CliParseState,
    streamed: bool,
) -> Vec<AgentCliEventPayload> {
    if frame["type"] == "result" {
        state.saw_terminal_success = claude_success(frame);
        state.usage = NativeTurnUsage::reported(AgentNativeToolKind::ClaudeCode, frame);
        if streamed && state.saw_terminal_success {
            return Vec::new();
        }
    }
    let mut events = Vec::new();
    parse_claude_json(request_id, frame, state, &mut events);
    events
}

fn bind(writer: &mut Option<SessionWriter>, scope: &Scope, id: &str) -> Result<(), String> {
    if let Some(previous) = writer {
        if previous.provider_id() != id {
            return Err("session_mismatch::The engine changed conversations.".into());
        }
    } else {
        *writer = Some(SessionWriter::acquire_for_profile(
            scope.tool,
            &scope.profile,
            id,
        )?);
    }
    Ok(())
}

impl Connection {
    fn user_frame(tool: AgentNativeToolKind, prompt: &str) -> serde_json::Value {
        match tool {
            AgentNativeToolKind::ClaudeCode => {
                json!({"type":"user","message":{"role":"user","content":prompt}})
            }
            AgentNativeToolKind::Antigravity => {
                json!({"event":"user","message":{"content":prompt}})
            }
            _ => unreachable!(),
        }
    }

    async fn read_events(
        &mut self,
        request_id: &str,
        state: &mut CliParseState,
        writer: Option<&SessionWriter>,
        has_content: bool,
    ) -> Result<(bool, Vec<AgentCliEventPayload>), String> {
        let tool = self.scope.tool;
        loop {
            let frame = self.wire.next().await?;
            if frame["type"] == "control_request" {
                self.wire.write(&json!({"type":"control_response","response":{
                    "subtype":"error","request_id":frame["request_id"],"error":"Permission unavailable"
                }})).await?;
                continue;
            }
            let terminal = frame["event"] == "result" || frame["type"] == "result";
            if terminal {
                super::latency::mark("terminal");
            }
            let events = if tool == AgentNativeToolKind::ClaudeCode
                && writer.is_some_and(|w| frame["session_id"] == w.provider_id())
            {
                bound_claude_events(request_id, &frame, state, has_content)
            } else {
                parse_cli_value(request_id, tool, &frame, state)
            };
            if terminal {
                self.wire.usage = state.usage;
                self.wire.provider_failure = state.provider_failure;
            }
            return Ok((terminal, events));
        }
    }

    pub async fn stream(
        &mut self,
        request_id: &str,
        prompt: &str,
        writer: &mut Option<SessionWriter>,
        emit: &(dyn Fn(&AgentCliEventPayload) + Sync),
    ) -> Result<AgentCliTurnResult, String> {
        if let Some(id) = &self.initial_id {
            bind(writer, &self.scope, id)?;
        }
        let tool = self.scope.tool;
        let mut state = CliParseState::default();
        let mut announced = false;
        let mut content = String::new();
        let mut thinking = String::new();
        let mut count = 0;
        let mut tools_used = Vec::new();
        let mut tool_activities = Vec::new();
        self.wire.usage = None;
        self.wire.provider_failure = None;
        self.wire.write(&Self::user_frame(tool, prompt)).await?;
        super::latency::mark("sent");
        loop {
            let (terminal, events) = self
                .read_events(
                    request_id,
                    &mut state,
                    writer.as_ref().filter(|_| announced),
                    !content.is_empty(),
                )
                .await?;
            for event in events {
                if let Some(id) = &event.provider_session_id {
                    bind(writer, &self.scope, id)?;
                    if announced {
                        continue;
                    }
                    announced = true;
                }
                let text = event.text.as_deref().unwrap_or_default();
                match event.kind.as_str() {
                    "error" | "turn_failed" => {
                        return Err(format!(
                            "cli_failed::{}",
                            text.chars().take(480).collect::<String>()
                        ));
                    }
                    "delta" => {
                        if content.len() + text.len() > 8 * 1024 * 1024 {
                            return Err("stream_failed::Native response is too large.".into());
                        }
                        content.push_str(text);
                    }
                    "thinking" => append_bounded_thinking(&mut thinking, &mut count, text),
                    "tool" => {
                        if let Some(label) = &event.tool_name {
                            tools_used.retain(|name| name != label);
                            if tools_used.len() == MAX_TURN_TOOLS {
                                tools_used.remove(0);
                            }
                            tools_used.push(label.clone());
                        }
                        if let Some(activity) = &event.tool_activity {
                            record_tool_activity(&mut tool_activities, activity);
                        }
                    }
                    "done" => {
                        if content.is_empty() && !text.is_empty() {
                            content.push_str(text);
                            emit(&delta_event(request_id, text.into()));
                        }
                        continue;
                    }
                    _ => {}
                }
                emit(&event);
            }
            if terminal {
                if !state.saw_terminal_success || !announced {
                    return Err("stream_failed::Unconfirmed native turn or session.".into());
                }
                break;
            }
        }
        for activity in &mut tool_activities {
            if activity.phase == "running" {
                activity.phase = "unknown";
            }
        }
        Ok(AgentCliTurnResult {
            request_id: request_id.into(),
            provider_session_id: writer.as_ref().map(|w| w.provider_id().into()),
            content,
            thinking_text: (!thinking.is_empty()).then_some(thinking),
            tools_used,
            tool_activities,
            exit_code: Some(0),
            completed_at: Utc::now().to_rfc3339(),
            native_prompt_digest: None,
            native_turn_id: None,
            native_messages: vec![],
            native_approvals: vec![],
            db_graph: None,
        })
    }
}
#[cfg(test)]
mod tests;

// A single speculative handshake may overlap foreground persistence and Git reads.
// A receiver is single-use. Dropping it cancels the handshake, including on reset.
impl Pool {
    fn can_prepare(&self, budget: Budget, request: &str, scope: &Scope) -> bool {
        self.starting.len() < budget.prepares
            && !self
                .starting
                .iter()
                .any(|s| s.request == request || &s.scope == scope)
    }

    fn take_starting(&mut self, request: &str) -> Option<Starting> {
        let index = self.starting.iter().position(|s| s.request == request)?;
        self.starting
            .remove(index)
            .filter(|s| s.expires > Instant::now())
    }

    fn trim(&mut self, budget: Budget) {
        let now = Instant::now();
        self.starting.retain(|s| s.expires > now);
        self.starting.truncate(budget.prepares);
        self.idle.retain(|s| s.expires > now);
        while self.idle.len() > budget.capacity {
            self.idle.pop_front();
        }
    }

    // One timer for all engines. In-flight requests never live in this pool.
    fn schedule_sweep(&mut self) {
        if self.sweeping {
            return;
        }
        self.sweeping = true;
        tokio::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let budget = Budget::current();
                let Ok(mut pool) = POOL.lock() else { return };
                pool.trim(budget);
                if pool.idle.is_empty() && pool.starting.is_empty() {
                    pool.sweeping = false;
                    return;
                }
            }
        });
    }
}

pub(super) fn cancel_prepare(request: &str) {
    if let Ok(mut pool) = POOL.lock() {
        pool.take_starting(request.trim());
    }
}

struct Starting {
    request: String,
    scope: Scope,
    expires: Instant,
    ready: oneshot::Receiver<Option<Connection>>,
}

pub(super) async fn prepare(
    app: &AppHandle,
    project: &str,
    local: &str,
    request: &str,
    tool: AgentNativeToolKind,
    runtime: CliRuntimeLaunchOptions,
    interactive: bool,
) -> Option<()> {
    let request = request.trim();
    if request.is_empty() {
        return None;
    }
    let lifecycle = app.state::<AgentOrchestratorState>().turn_lifecycle().await;
    let row = crate::commands::local_agent_sessions::validate_execution(app, project, local)
        .await
        .ok()?;
    if row.engine != tool.id()
        || row.source != "nodal"
        || row.task_id.is_some()
        || row.compare_run_id.is_some()
        || row.pipeline_read_only
        || row.provider_session_id.is_some()
        || lifecycle.is_cancelled()
    {
        return None;
    }
    let cwd = Path::new(row.cwd.as_deref()?);
    let extras = CliLaunchExtras {
        runtime,
        ..Default::default()
    };
    let binary = resolve_native_tool_binary(tool)?;
    let scope = Request {
        tool,
        binary: &binary,
        profile: &row.profile,
        cwd,
        foreground: Some((local, row.role_id.as_deref()?)),
        extras: &extras,
        mode: if cfg!(debug_assertions) && interactive && tool == AgentNativeToolKind::Codex {
            Mode::Interactive
        } else {
            Mode::Chat
        },
    }
    .scope()?;
    let state = app.state::<AgentCliState>();
    let gate = crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
        .lock()
        .await;
    if state.active.lock().ok()?.contains_key(request) {
        return None;
    }
    crate::commands::local_agent_sessions::recheck_execution_checkout(&row, cwd).ok()?;
    let checkout = crate::file_access::normalize_path(Path::new(row.worktree_path.as_deref()?));
    let read_only = extras.runtime.cli_sandbox.as_deref() == Some("plan_readonly");
    state
        .check_worktree_launch(&checkout, false, read_only)
        .ok()?;
    let _writer = (!read_only)
        .then(|| WorktreeWriter::acquire(&checkout, false))
        .transpose()
        .ok()?;
    let ticket = Uuid::new_v4();
    let (mut tx, ready) = oneshot::channel();
    let budget = Budget::current();
    let generation = {
        let mut pool = POOL.lock().ok()?;
        pool.trim(budget);
        if !pool.can_prepare(budget, request, &scope) || lifecycle.is_cancelled() {
            return None;
        }
        pool.starting.push_back(Starting {
            request: request.to_owned(),
            scope: scope.clone(),
            expires: Instant::now() + Duration::from_secs(15),
            ready,
        });
        pool.schedule_sweep();
        pool.generation
    };
    let (stop, mut cancelled) = oneshot::channel();
    let _active = state
        .track_turn(
            &format!("prepare-{ticket}"),
            ActiveCliEntry {
                cancel_tx: Some(stop),
                worktree_path: checkout,
                background: false,
                read_only,
                codex_approvals: None,
            },
        )
        .ok()?;
    drop(gate);
    let result = tokio::select! {
        biased;
        ()=lifecycle.cancelled()=>None,
        _=&mut cancelled=>None,
        ()=tx.closed()=>None,
        result=Request::spawn(scope,generation,None)=>result,
    };
    let _ = tx.send(result);
    Some(())
}

#[cfg(all(debug_assertions, feature = "lead-desktop-qa"))]
pub(crate) mod resident_bench;
