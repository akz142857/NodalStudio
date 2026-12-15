//! Debug-only resident-client comparison in the isolated Lead stress bundle.
use super::{
    AgentNativeToolKind, AppHandle, AppState, CliLaunchExtras, CliRuntimeLaunchOptions, Connection,
    Duration, Emitter, Instant, Manager, Mode, Request, Uuid, Wire, clear,
    ensure_remote_ai_allowed, json, resolve_native_tool_binary,
};
use serde_json::Value;
use tauri::Listener;

type Check<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

// Keep only process setup and frame decoding in common. No pool lookup, session
// store, Nodal event parsing, policy checks or UI in the direct timing loop.
async fn raw_turn(
    wire: &mut Wire,
    tool: AgentNativeToolKind,
    thread: &Value,
    prompt: &str,
    expected: &str,
) -> Check<(u128, u128)> {
    let start = Instant::now();
    let mut first = None;
    let mut answer = String::new();
    if tool == AgentNativeToolKind::Codex {
        wire.send(
            "turn/start",
            json!({"threadId":thread,"input":[{"type":"text","text":prompt}],
            "approvalPolicy":"never","sandboxPolicy":{"type":"readOnly"}}),
        )
        .await?;
    } else {
        wire.write(&Connection::user_frame(tool, prompt)).await?;
    }
    loop {
        let frame = wire.next().await?;
        if !frame["error"].is_null()
            || !frame["method"].is_null() && !frame["id"].is_null()
            || frame["type"] == "control_request"
        {
            return Err("unexpected error or tool request in native baseline".into());
        }
        let p = &frame["params"];
        let delta = match tool {
            AgentNativeToolKind::Codex
                if p["threadId"] == *thread && frame["method"] == "item/agentMessage/delta" =>
            {
                p["delta"].as_str()
            }
            AgentNativeToolKind::ClaudeCode => frame["event"]["delta"]["text"].as_str(),
            AgentNativeToolKind::Antigravity
                if frame["step_update"]["step_type"] != "USER_INPUT" =>
            {
                frame["step_update"]["text_delta"].as_str()
            }
            _ => None,
        };
        if let Some(text) = delta
            && !text.trim().is_empty()
        {
            first.get_or_insert_with(|| start.elapsed().as_millis());
        }
        if frame["method"] == "item/completed"
            && p["threadId"] == *thread
            && p["item"]["type"] == "agentMessage"
        {
            p["item"]["text"]
                .as_str()
                .unwrap_or_default()
                .clone_into(&mut answer);
        }
        if frame["method"] == "turn/completed"
            && p["threadId"] == *thread
            && p["turn"]["status"] == "completed"
        {
            break;
        }
        if frame["type"] == "result" && frame["subtype"] == "success" {
            frame["result"]
                .as_str()
                .unwrap_or_default()
                .clone_into(&mut answer);
            break;
        }
        if frame["event"] == "result" && frame["result"]["status"] == "SUCCESS" {
            frame["result"]["response"]
                .as_str()
                .unwrap_or_default()
                .clone_into(&mut answer);
            break;
        }
        if frame["event"] == "result"
            || frame["type"] == "result"
            || frame["method"] == "turn/completed"
        {
            return Err("native turn failed".into());
        }
    }
    let end = start.elapsed().as_millis();
    if answer.trim() != expected {
        return Err("incorrect native response".into());
    }
    Ok((first.ok_or("missing native stream")?, end))
}

pub(crate) async fn run(app: &AppHandle) -> Check<()> {
    let temp = tempfile::Builder::new()
        .prefix("nodal-resident-")
        .tempdir()?;
    let cwd = temp.path().canonicalize()?;
    git2::Repository::init(&cwd)?;
    let root = cwd.to_str().ok_or("root")?;
    let project = json!(
        crate::code_view::review::register_chosen_project(app.clone(), root.to_owned(), None)
            .await?
    );
    let repo = project["repoKey"].as_str().ok_or("repo")?;
    ensure_remote_ai_allowed(&app.state::<AppState>().store, None).await?;
    if let Some(peer) = app.get_webview_window("peer") {
        peer.hide()?;
    }
    let main = app
        .get_webview_window("main")
        .ok_or("missing benchmark window")?;
    main.show()?;
    main.unminimize()?;
    main.set_focus()?;
    let (tx, mut rx) = tokio::sync::mpsc::channel(8);
    let listener = app.listen("resident-result", move |event| {
        if let Ok(data) = serde_json::from_str::<Value>(event.payload()) {
            let _ = tx.try_send(data);
        }
    });
    let ticket = Uuid::new_v4().to_string();
    let mut ready = false;
    for _ in 0..40 {
        app.emit_to("main", "resident-query", json!({"ticket":ticket}))?;
        if let Ok(Some(reply)) = tokio::time::timeout(Duration::from_millis(250), rx.recv()).await
            && reply["ready"] == ticket
        {
            ready = true;
            break;
        }
    }
    if !ready {
        return Err("WebKit listener unavailable".into());
    }
    for tool in [
        AgentNativeToolKind::Codex,
        AgentNativeToolKind::ClaudeCode,
        AgentNativeToolKind::Antigravity,
    ] {
        if std::env::var("NODAL_BENCH_ENGINE").is_ok_and(|filter| filter != tool.id()) {
            continue;
        }
        measure_engine(app, &mut rx, &ticket, root, repo, tool).await?;
    }
    app.unlisten(listener);
    clear();
    Ok(())
}

async fn measure_engine(
    app: &AppHandle,
    rx: &mut tokio::sync::mpsc::Receiver<Value>,
    ticket: &str,
    root: &str,
    repo: &str,
    tool: AgentNativeToolKind,
) -> Check<()> {
    let cwd = std::path::Path::new(root);
    let read_only = tool != AgentNativeToolKind::Antigravity;
    let extras = CliLaunchExtras {
        runtime: CliRuntimeLaunchOptions {
            cli_sandbox: Some(
                if read_only {
                    "plan_readonly"
                } else {
                    "workspace_write"
                }
                .into(),
            ),
            ..Default::default()
        },
        ..Default::default()
    };
    let binary = resolve_native_tool_binary(tool).ok_or("CLI unavailable")?;
    let profile = crate::commands::local_agent_sessions::engine_profile(tool.id());
    let req = Request {
        tool,
        binary: &binary,
        profile: &profile,
        cwd,
        foreground: Some(("direct", "benchmark")),
        extras: &extras,
        mode: Mode::Chat,
    };
    let mut connection = Request::spawn(req.scope().ok_or("scope")?, 0, None)
        .await
        .ok_or("handshake")?;
    let wire = &mut connection.wire;
    let thread = if tool == AgentNativeToolKind::Codex {
        wire.request(
            "thread/start",
            json!({"cwd":root,"approvalPolicy":"never","sandbox":"read-only"}),
        )
        .await?["thread"]["id"]
            .clone()
    } else {
        Value::Null
    };
    let seed = Uuid::new_v4().simple().to_string()[..8].to_owned();
    for round in 0..=4 {
        let expected = if round == 4 || round == 0 {
            seed.clone()
        } else {
            format!("PONG{round}")
        };
        let prompt = if round == 4 {
            "No tools. Reply with just the eight-character code from my first message.".into()
        } else {
            format!("No tools. Reply with only the code {expected}.")
        };
        for direct in [round % 2 == 0, round % 2 != 0] {
            if direct {
                let (first, total) = tokio::time::timeout(
                    Duration::from_mins(1),
                    raw_turn(wire, tool, &thread, &prompt, &expected),
                )
                .await??;
                eprintln!("RESIDENT {tool:?} {round} direct {first} {total}");
            } else {
                let id = Uuid::new_v4().to_string();
                app.emit_to("main","resident-query",json!({"ticket":ticket,"id":id,"root":root,"repo":repo,"tool":tool.id(),"round":round,"prompt":prompt,"expected":expected,"sandbox":extras.runtime.cli_sandbox}))?;
                loop {
                    let data = tokio::time::timeout(Duration::from_secs(65), rx.recv())
                        .await?
                        .ok_or("closed")?;
                    if data["id"] != id {
                        continue;
                    }
                    if data.get("error").is_some() {
                        eprintln!("BENCH_ERROR {}", data["error"]);
                        return Err("desktop failed".into());
                    }
                    eprintln!(
                        "RESIDENT {tool:?} {round} desktop {} {} {} {} {}",
                        data["first"],
                        data["total"],
                        data["committed"],
                        data["submit"],
                        data["visible"]
                    );
                    break;
                }
            }
        }
    }
    Ok(())
}
