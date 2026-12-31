use super::*;

fn options(read_only: bool) -> CliLaunchExtras {
    CliLaunchExtras {
        read_only,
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
    }
}

async fn direct(
    req: &Request<'_>,
    sid: Option<&str>,
    prompt: &str,
    emit: &(dyn Fn(&AgentCliEventPayload) + Sync),
) -> Result<(String, Option<String>), String> {
    let launch = prepare_cli_launch(req.tool, prompt, sid, req.extras)?;
    let mut child = command(
        req.binary,
        req.tool,
        req.profile,
        req.cwd,
        &launch.args,
        &launch.extra_env,
        false,
    )
    .spawn()
    .map_err(|e| e.to_string())?;
    let _stderr = spawn_stderr_collector(child.stderr.take());
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut state = CliParseState::default();
    let mut content = String::new();
    let mut id = None;
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        for event in parse_cli_output_line_with_state("benchmark", req.tool, &line, &mut state) {
            if event.kind == "turn_failed" {
                return Err(event.text.unwrap_or_default());
            }
            if event.kind == "delta" || event.kind == "done" && content.is_empty() {
                emit(&event);
                content.push_str(event.text.as_deref().unwrap_or_default());
            }
            if event.provider_session_id.is_some() {
                id = event.provider_session_id;
            }
        }
    }
    if !child.wait().await.unwrap().success() || !state.saw_terminal_success {
        return Err("CLI did not confirm success".into());
    }
    Ok((content, id))
}

async fn native(
    req: &Request<'_>,
    sid: Option<&str>,
    prompt: &str,
    emit: &(dyn Fn(&AgentCliEventPayload) + Sync),
) -> Result<(String, Option<String>), String> {
    let setup = Instant::now();
    let mut writer = sid
        .map(|id| SessionWriter::for_turn(req.tool, req.profile, id))
        .transpose()?;
    let mut connection = req
        .connect("turn", &mut writer)
        .await
        .ok_or("Native handshake failed")?;
    println!(
        "LEASE {:?} warm={} setup_us={}",
        req.tool,
        connection.warm,
        setup.elapsed().as_micros()
    );
    if connection.warm != sid.is_some() && req.mode != Mode::Discussion {
        return Err("Unexpected cache state".into());
    }
    let result = if req.tool == AgentNativeToolKind::Codex {
        let (_stop, cancel) = oneshot::channel();
        let (_approve, approvals) = tokio::sync::mpsc::unbounded_channel();
        let request_id = Uuid::new_v4().to_string();
        codex_app_server::run(
            codex_app_server::Launch {
                emit: &|e| {
                    if let codex_app_server::Emission::Cli(event) = e {
                        emit(event);
                    }
                },
                active: &Mutex::default(),
                request_id: &request_id,
                run_id: &request_id,
                cwd: req.cwd.to_str().unwrap(),
                prompt,
                thread_id: sid.map(str::to_owned),
                profile: req.profile,
                session_writer: &mut writer,
                read_only: req.extras.read_only,
                cancel,
                approvals,
            },
            &mut connection.wire,
            req.mode,
            connection.warm,
        )
        .await?
    } else {
        connection
            .stream("benchmark", prompt, &mut writer, emit)
            .await?
    };
    connection.release(writer.as_ref());
    Ok((result.content, result.provider_session_id))
}

async fn compare(tool: AgentNativeToolKind, discussion: bool) -> Result<(), String> {
    let binary = resolve_native_tool_binary(tool).ok_or("Missing engine")?;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let profile = crate::commands::local_agent_sessions::engine_profile(tool.id());
    let mut extras = options(tool != AgentNativeToolKind::Antigravity);
    extras.runtime.discussion_only = discussion;
    let req = Request {
        tool,
        binary: &binary,
        profile: &profile,
        cwd: &root,
        foreground: Some(("benchmark", "chat")),
        extras: &extras,
        mode: if discussion {
            Mode::Discussion
        } else {
            Mode::Chat
        },
    };
    let mut sessions: [Option<String>; 2] = [None, None];
    for round in 0..if discussion { 2 } else { 4 } {
        let expected = format!("PONG{}", round + 1);
        let prompt =
            format!("Do not use any tools. Reply with exactly {expected} and nothing else.");
        for index in if round % 2 == 0 { [0, 1] } else { [1, 0] } {
            let label = ["direct", "nodal"][index];
            let sid = sessions[index].as_deref();
            let first = std::sync::OnceLock::new();
            let start = Instant::now();
            let observe = |event: &AgentCliEventPayload| {
                if matches!(event.kind.as_str(), "delta" | "done")
                    && event.text.as_ref().is_some_and(|s| !s.trim().is_empty())
                {
                    first.get_or_init(|| start.elapsed().as_millis());
                }
            };
            let (content, next) = tokio::time::timeout(Duration::from_secs(90), async {
                if index == 0 {
                    direct(&req, sid, &prompt, &observe).await
                } else {
                    native(&req, sid, &prompt, &observe).await
                }
            })
            .await
            .map_err(|_| "Timeout")??;
            let total = start.elapsed().as_millis();
            if content.trim() != expected
                || discussion && index == 1 && next.is_some()
                || !discussion && (next.is_none() || sid.is_some() && next != sessions[index])
            {
                return Err(format!(
                    "{tool:?} {label} invalid answer or session, {} bytes",
                    content.len()
                ));
            }
            if !discussion {
                sessions[index] = next;
            }
            println!(
                "BENCH {tool:?} discussion={discussion} {label} round={round} first_ms={} total_ms={total}",
                first.get().ok_or("No text event")?
            );
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "Uses signed-in providers and synthetic prompts in empty temporary directories"]
async fn live_native_latency() {
    let mut failures = vec![];
    for (tool, discussion) in [
        (AgentNativeToolKind::Codex, false),
        (AgentNativeToolKind::ClaudeCode, false),
        (AgentNativeToolKind::Antigravity, false),
        (AgentNativeToolKind::Codex, true),
    ] {
        if std::env::var("NODAL_BENCH_ENGINE").is_ok_and(|engine| engine != tool.id()) {
            continue;
        }
        if let Err(reason) = compare(tool, discussion).await {
            eprintln!(
                "BENCH {tool:?} discussion={discussion} failed {}",
                reason.chars().take(180).collect::<String>()
            );
            failures.push(tool);
        }
        clear();
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
fn reuse_requires_bound_scope_and_preserves_permissions() {
    use AgentNativeToolKind::{Antigravity, ClaudeCode, Codex};
    let root = tempfile::tempdir().unwrap();
    let mut extras = options(false);
    let scope = |tool, extras: &CliLaunchExtras, role: &str| {
        Request {
            tool,
            binary: Path::new("test"),
            cwd: root.path(),
            profile: "test",
            foreground: Some(("local", role)),
            extras,
            mode: Mode::Chat,
        }
        .scope()
    };
    for tool in [Antigravity, ClaudeCode, Codex] {
        let base = scope(tool, &extras, "a").unwrap();
        let (tx, ready) = oneshot::channel();
        let mut pool = Pool {
            starting: VecDeque::from([Starting {
                request: "first".into(),
                scope: base.clone(),
                expires: Instant::now() + Duration::from_secs(15),
                ready,
            }]),
            ..Pool::default()
        };
        assert!(pool.take_starting("different").is_none());
        assert!(!tx.is_closed());
        drop(pool.take_starting("first").unwrap());
        assert!(tx.is_closed());
        assert!(pool.take_starting("first").is_none());
        assert!(scope(tool, &extras, "").is_none());
        assert!(scope(tool, &extras, "b").unwrap() != base);
        extras.runtime.model = Some("other".into());
        assert!(scope(tool, &extras, "a").unwrap() != base);
        extras.runtime.model = None;
        extras.runtime.cli_sandbox = Some("full_access".into());
        assert!(scope(tool, &extras, "a").is_none());
        extras = options(false);
        extras.mcp_endpoints.push(ScopedMcpEndpoint {
            server_name: "test".into(),
            bearer_token: "sensitive".into(),
            url: "http://localhost".into(),
            queue_planning: false,
        });
        assert!(scope(tool, &extras, "a").is_none());
        extras = options(false);
        if tool == Antigravity {
            assert!(base.args.iter().any(|v| v == "--sandbox"));
            assert!(scope(tool, &options(true), "a").is_none());
        } else {
            assert!(scope(tool, &options(true), "a").unwrap() != base);
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn session_lease_streams_once_and_drops_on_other_writer() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("test-agent");
    let script = r#"#!/bin/sh
echo '{"event":"init","conversation_id":"native-test"}'
while read -r line; do
  echo '{"event":"step_update","conversation_id":"native-test","step_update":{"text_delta":"A"}}'
  echo '{"event":"step_update","conversation_id":"native-test","step_update":{"text_delta":"B"}}'
  echo '{"event":"result","result":{"conversation_id":"native-test","status":"SUCCESS","response":"AB"}}'
done
"#;
    std::fs::write(&binary, script).unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let req = Request {
        tool: AgentNativeToolKind::Antigravity,
        binary: &binary,
        profile: "test",
        cwd: root.path(),
        foreground: Some(("fake-local", "writer")),
        extras: &options(false),
        mode: Mode::Chat,
    };
    let mut writer = None;
    let mut pid = None;
    // Host pressure may intentionally disable reuse during concurrent builds.
    // Exercise eviction, then retention and reuse with deterministic budgets.
    for round in 0..3 {
        let mut conn = req.connect("turn", &mut writer).await.unwrap();
        assert_eq!(conn.warm, round == 2);
        if round == 1 {
            pid = conn.child.id();
        } else if round == 2 {
            assert_eq!(pid, conn.child.id());
        }
        let events = Mutex::new(vec![]);
        let result = conn
            .stream("r", "a\nb", &mut writer, &|ev| {
                events.lock().unwrap().push(ev.kind.clone());
            })
            .await
            .unwrap();
        assert_eq!(result.content, "AB");
        assert_eq!(events.into_inner().unwrap(), ["session", "delta", "delta"]);
        let capacity = usize::from(round != 0);
        conn.release_with_budget(
            writer.as_ref(),
            Budget {
                capacity,
                prepares: capacity,
            },
        );
        drop(writer.take());
        if round < 2 {
            writer = Some(SessionWriter::for_turn(req.tool, req.profile, "native-test").unwrap());
            assert_eq!(writer.as_ref().unwrap().1.is_some(), round == 1);
        }
    }
    drop(SessionWriter::acquire_for_profile(req.tool, req.profile, "native-test").unwrap());
    let mut next = SessionWriter::for_turn(req.tool, req.profile, "native-test").unwrap();
    assert!(next.1.take().is_none());
    let mut writer = Some(next);
    assert!(bind(&mut writer, &req.scope().unwrap(), "wrong-session").is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn handshake_failure_is_recoverable_but_partial_delivery_is_never_replayed() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("stub");
    let opts = options(false);
    let req = Request {
        tool: AgentNativeToolKind::Antigravity,
        binary: &binary,
        profile: "fake",
        cwd: root.path(),
        foreground: Some(("i", "role")),
        extras: &opts,
        mode: Mode::Chat,
    };
    let mut writer = None;
    std::fs::write(&binary, "#!/bin/sh\nexit 2\n").unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(req.connect("turn", &mut writer).await.is_none());

    std::fs::write(&binary,r#"#!/bin/sh
echo '{"event":"init","conversation_id":"interrupted"}'
read -r line
echo sent >> count
echo '{"event":"step_update","conversation_id":"interrupted","step_update":{"text_delta":"unconfirmed"}}'
exit 0
"#).unwrap();
    let mut conn = req.connect("turn", &mut writer).await.unwrap();
    let result = conn
        .stream("request", "synthetic", &mut writer, &|_| {})
        .await;
    assert!(result.is_err());
    drop(conn);
    drop(writer);
    assert!(
        SessionWriter::for_turn(req.tool, req.profile, "interrupted")
            .unwrap()
            .1
            .is_none()
    );
    assert_eq!(
        std::fs::read_to_string(root.path().join("count")).unwrap(),
        "sent\n"
    );
}

#[cfg(unix)]
#[test]
fn worker_scope_is_bound_to_role_revision_and_launch_settings() {
    use AgentNativeToolKind::{Antigravity, ClaudeCode, Codex};
    let root = tempfile::tempdir().unwrap();
    let executable = std::env::current_exe().unwrap();
    for tool in [Codex, ClaudeCode, Antigravity] {
        let mut extras = options(false);
        extras.headless_specialist = true;
        let scope = |extras: &CliLaunchExtras, key: &str, role: &str| {
            let request = Request {
                tool,
                binary: &executable,
                cwd: root.path(),
                profile: "test",
                extras,
                foreground: None,
                mode: Mode::Worker,
            };
            assert!(request.scope().is_none());
            request.scope_for(Some((key, role)))
        };
        let first = scope(&extras, "revision1", "writer").unwrap();
        assert!(first == scope(&extras, "revision1", "writer").unwrap());
        assert!(first != scope(&extras, "revision2", "writer").unwrap());
        assert!(first != scope(&extras, "revision1", "other").unwrap());
        assert!(scope(&extras, "", "writer").is_none());
        extras.runtime.cli_sandbox = Some("full_access".into());
        assert!(scope(&extras, "revision1", "writer").is_none());
        extras.runtime.cli_sandbox = Some("workspace_write".into());
        extras.mcp_endpoints.push(ScopedMcpEndpoint {
            server_name: "nodal_db".into(),
            bearer_token: "test".into(),
            url: "http://localhost".into(),
            queue_planning: false,
        });
        assert!(scope(&extras, "revision1", "writer").is_none());
    }
}

#[test]
fn bound_claude_keeps_errors_usage_and_non_streamed_replies() {
    let mut state = CliParseState::default();
    let ok = json!({"type":"result","subtype":"success","result":"reply","usage":{"input_tokens":10,"output_tokens":3}});
    assert!(bound_claude_events("turn", &ok, &mut state, true).is_empty());
    assert!(state.saw_terminal_success);
    assert_eq!(state.usage.unwrap().total_tokens, 13);
    let fallback = bound_claude_events("turn", &ok, &mut state, false);
    assert_eq!(fallback[0].text.as_deref(), Some("reply"));
    let error = json!({"type":"result","subtype":"success","is_error":true,"result":"failed"});
    let events = bound_claude_events("turn", &error, &mut state, true);
    assert!(!state.saw_terminal_success);
    assert_eq!(events[0].kind, "turn_failed");
    assert!(state.usage.is_none());
}

#[test]
fn claude_requires_unambiguous_success_even_after_streaming_text() {
    for frame in [
        json!({"type":"result","subtype":"cancelled","is_error":false,"result":"partial"}),
        json!({"type":"result","subtype":"failed","is_error":false}),
        json!({"type":"result","subtype":"success","is_error":"true"}),
        json!({"type":"result","subtype":null,"is_error":false}),
        json!({"type":"result","result":"incomplete"}),
    ] {
        let mut state = CliParseState::default();
        let events = bound_claude_events("turn", &frame, &mut state, true);
        assert!(!state.saw_terminal_success);
        assert_eq!(events[0].kind, "turn_failed");
        let events = parse_cli_value("turn", AgentNativeToolKind::ClaudeCode, &frame, &mut state);
        assert!(!state.saw_terminal_success);
        assert!(events.iter().any(|e| e.kind == "turn_failed"));
    }
    assert!(claude_success(&json!({"type":"result","is_error":false})));
}
