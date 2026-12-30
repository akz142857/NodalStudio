//! Local forwards owned by the terminal's OpenSSH master. Never start a second login,
//! persist a host rule, or cancel a forward supplied by the user's SSH configuration.
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{Mutex, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::TerminalState;
use super::ssh_channel::{SshSessionTransport, forward_command};
use crate::ops::{
    OpsState,
    catalog::{PortForwardKind, PortForwardRule},
    load_host_and_all,
    tunnel::{build_copyable_ssh_command, format_forward_flag, preflight_local_ports},
};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ForwardAction {
    List,
    Start {
        name: String,
        target_host: String,
        target_port: u16,
        bind_port: u16,
    },
    Stop {
        id: Uuid,
    },
}

struct Forward {
    rule: PortForwardRule,
    stopped: CancellationToken,
}

// Serialize changes only within one PTY, including the acknowledgement from the master.
#[derive(Default)]
pub(super) struct SessionForwards(Mutex<Vec<Forward>>);

fn local_rule(
    name: &str,
    target_host: String,
    target_port: u16,
    bind_port: u16,
) -> Result<PortForwardRule, &'static str> {
    if !matches!(target_host.as_str(), "127.0.0.1" | "::1") || target_port == 0 || bind_port == 0 {
        return Err("invalidForward");
    }
    Ok(PortForwardRule {
        id: Uuid::new_v4(),
        name: name.trim().chars().take(128).collect(),
        kind: PortForwardKind::Local,
        enabled: true,
        bind_host: "127.0.0.1".into(),
        bind_port,
        target_host: Some(target_host),
        target_port: Some(target_port),
    })
}

async fn control(
    transport: &SshSessionTransport,
    rule: &PortForwardRule,
    cancel: bool,
) -> Result<(), &'static str> {
    let (_, spec) = format_forward_flag(rule).ok_or("invalidForward")?;
    let mut command = forward_command(transport.socket_path(), &spec, cancel);
    let closed = transport.cancellation();
    let result = tokio::select! {
        biased;
        () = closed.cancelled() => return Err("sessionEnded"),
        result = tokio::time::timeout(Duration::from_secs(5), command.status()) => result,
    };
    match result {
        Ok(Ok(status)) if status.success() => Ok(()),
        _ if !transport.socket_path().exists() => Err("sessionUnavailable"),
        _ if cancel => Err("cancelFailed"),
        Err(_) => Err("forwardTimeout"),
        _ => Err("forwardFailed"),
    }
}

impl SessionForwards {
    async fn stop(&self, transport: &SshSessionTransport, id: Uuid) -> Result<(), &'static str> {
        let mut forwards = self.0.lock().await;
        if let Some(index) = forwards.iter().position(|item| item.rule.id == id) {
            control(transport, &forwards[index].rule, true).await?;
            forwards.remove(index).stopped.cancel();
        }
        Ok(())
    }

    async fn start(
        &self,
        transport: &SshSessionTransport,
        rule: PortForwardRule,
        offline: &watch::Receiver<bool>,
    ) -> Result<Option<CancellationToken>, &'static str> {
        let mut forwards = self.0.lock().await;
        if *offline.borrow() || offline.has_changed().unwrap_or(true) {
            return Err("offline");
        }
        if let Some(previous) = forwards
            .iter()
            .find(|item| item.rule.bind_port == rule.bind_port)
        {
            if previous.rule.target_host == rule.target_host
                && previous.rule.target_port == rule.target_port
            {
                return Ok(None);
            }
            return Err("localPortBusy");
        }
        preflight_local_ports(std::slice::from_ref(&rule)).map_err(|_| "localPortBusy")?;
        if let Err(error) = control(transport, &rule, false).await {
            // A lost reply does not guarantee the master did not install the listener.
            if error == "forwardTimeout" {
                let _ = control(transport, &rule, true).await;
            }
            return Err(error);
        }
        let stopped = transport.cancellation().child_token();
        forwards.push(Forward {
            rule,
            stopped: stopped.clone(),
        });
        Ok(Some(stopped))
    }

    async fn list(&self) -> Vec<PortForwardRule> {
        self.0
            .lock()
            .await
            .iter()
            .map(|item| item.rule.clone())
            .collect()
    }
}

async fn stop_on_offline(
    forwards: &SessionForwards,
    transport: &SshSessionTransport,
    id: Uuid,
    mut offline: watch::Receiver<bool>,
    stopped: CancellationToken,
) -> bool {
    tokio::select! {
        () = stopped.cancelled() => return false,
        _ = offline.changed() => {}
    }
    // Also handle a quick offline/online toggle while the master was replying.
    loop {
        if forwards.stop(transport, id).await.is_ok() {
            return true;
        }
        tokio::select! {
            () = stopped.cancelled() => return false,
            () = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
    }
}

#[tauri::command]
pub(crate) async fn terminal_session_forwards(
    app: AppHandle,
    terminals: State<'_, TerminalState>,
    session_id: Uuid,
    action: ForwardAction,
) -> Result<Vec<PortForwardRule>, &'static str> {
    let session = terminals.get(session_id).map_err(|_| "sessionEnded")?;
    let transport = session.ssh_transport().map_err(|_| "sessionUnavailable")?;
    match action {
        ForwardAction::List => {}
        ForwardAction::Stop { id } => session.forwards.stop(&transport, id).await?,
        ForwardAction::Start {
            name,
            target_host,
            target_port,
            bind_port,
        } => {
            let offline = app.state::<crate::AppState>().subscribe_offline();
            if crate::ops::is_offline_mode(&app).await.unwrap_or(true) {
                return Err("offline");
            }
            let rule = local_rule(&name, target_host, target_port, bind_port)?;
            let id = rule.id;
            if let Some(stopped) = session.forwards.start(&transport, rule, &offline).await? {
                let forwards = session.forwards.clone();
                let changed = offline.clone();
                tauri::async_runtime::spawn(async move {
                    if stop_on_offline(&forwards, &transport, id, changed, stopped).await {
                        let _ = app.emit("terminal-forwards-changed", session_id);
                    }
                });
            }
            if offline.has_changed().unwrap_or(true) {
                return Err("offline");
            }
        }
    }
    Ok(session.forwards.list().await)
}

#[tauri::command]
pub(crate) async fn terminal_session_forward_command(
    app: AppHandle,
    terminals: State<'_, TerminalState>,
    ops: State<'_, OpsState>,
    session_id: Uuid,
    id: Uuid,
) -> Result<String, String> {
    let session = terminals.get(session_id).map_err(|_| "sessionEnded")?;
    let host_id = session.ssh_host_id().ok_or("sessionEnded")?;
    let rule = session
        .forwards
        .list()
        .await
        .into_iter()
        .find(|rule| rule.id == id)
        .ok_or("sessionEnded")?;
    let (mut host, all_hosts) = load_host_and_all(&app, &ops, host_id)?;
    host.tunnels = vec![rule];
    Ok(build_copyable_ssh_command(&host, &all_hosts, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    #[test]
    fn accepts_only_loopback_and_nonzero_ports() {
        for address in ["localhost", "0.0.0.0", "192.0.2.1", "::", "127.0.0.1:22"] {
            assert!(local_rule("", address.into(), 80, 8080).is_err());
        }
        assert!(local_rule("", "::1".into(), 0, 8080).is_err());
        assert!(local_rule("", "::1".into(), 80, 0).is_err());
        let rule = local_rule("", "::1".into(), 80, 8080).unwrap();
        assert_eq!(
            format_forward_flag(&rule).unwrap().1,
            "127.0.0.1:8080:[::1]:80"
        );
    }

    #[tokio::test]
    async fn missing_master_and_offline_never_start_a_forward() {
        let dir = tempfile::tempdir().unwrap();
        let transport =
            SshSessionTransport::open_ssh(dir.path().join("missing"), CancellationToken::new());
        let state = SessionForwards::default();
        let (tx, rx) = watch::channel(false);
        let rule = local_rule("", "::1".into(), 80, unused_port().await).unwrap();
        assert_eq!(
            state
                .start(&transport, rule.clone(), &rx)
                .await
                .unwrap_err(),
            "sessionUnavailable"
        );
        tx.send(true).unwrap();
        tx.send(false).unwrap();
        assert_eq!(
            state
                .start(&transport, rule.clone(), &rx)
                .await
                .unwrap_err(),
            "offline"
        );
        transport.cancellation().cancel();
        assert_eq!(
            state
                .start(&transport, rule, &tx.subscribe())
                .await
                .unwrap_err(),
            "sessionEnded"
        );
        assert!(state.list().await.is_empty());
    }

    async fn unused_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[tokio::test]
    #[ignore = "run with Scripts/fixtures/ssh-screenshot/check.py"]
    async fn reuses_authenticated_master_and_cancels_only_its_own_listener() {
        let root =
            std::path::PathBuf::from(std::env::var_os("NODAL_TEST_SCREENSHOT_FIXTURE").unwrap());
        let transport =
            SshSessionTransport::open_ssh(root.join("master"), CancellationToken::new());
        let state = SessionForwards::default();
        let (tx, rx) = watch::channel(false);
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = target.local_addr().unwrap().port();
        let rule = local_rule("Test", "127.0.0.1".into(), port, unused_port().await).unwrap();
        let (one, two) = tokio::join!(
            state.start(&transport, rule.clone(), &rx),
            state.start(&transport, rule.clone(), &rx)
        );
        assert_ne!(one.unwrap().is_some(), two.unwrap().is_some());
        let sibling = local_rule("Sibling", "127.0.0.1".into(), port, unused_port().await).unwrap();
        let stopped = state
            .start(&transport, sibling.clone(), &rx)
            .await
            .unwrap()
            .unwrap();
        let busy = local_rule("Busy", "127.0.0.1".into(), port, port).unwrap();
        assert_eq!(
            state.start(&transport, busy, &rx).await.unwrap_err(),
            "localPortBusy"
        );
        state.stop(&transport, Uuid::new_v4()).await.unwrap();
        assert_eq!(state.list().await.len(), 2);
        state.stop(&transport, rule.id).await.unwrap();
        assert!(
            TcpStream::connect(("127.0.0.1", rule.bind_port))
                .await
                .is_err()
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut client = TcpStream::connect(("127.0.0.1", sibling.bind_port))
                .await
                .unwrap();
            client.write_all(b"ping").await.unwrap();
            let (mut server, _) = target.accept().await.unwrap();
            let mut buf = [0; 4];
            server.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"ping");
            server.write_all(b"pong").await.unwrap();
            client.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"pong");
        })
        .await
        .unwrap();
        tx.send(true).unwrap();
        tx.send(false).unwrap();
        assert!(
            tokio::time::timeout(
                Duration::from_secs(5),
                stop_on_offline(&state, &transport, sibling.id, rx, stopped)
            )
            .await
            .unwrap()
        );
        assert!(
            TcpStream::connect(("127.0.0.1", sibling.bind_port))
                .await
                .is_err()
        );
        assert!(state.list().await.is_empty());
    }
}
