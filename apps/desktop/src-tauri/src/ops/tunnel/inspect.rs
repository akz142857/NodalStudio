//! Inspect a running OpenSSH process without accepting arbitrary endpoints from IPC.
use super::{PortForwardKind, PortForwardRule, RunningTunnel, TunnelConnectionState};
use crate::ops::{OpsState, ensure_online};
use serde::Serialize;
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, State, Webview};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{Semaphore, mpsc, oneshot},
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, crypto::ring, pki_types::ServerName},
};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionInfo {
    id: Uuid,
    rule_ids: Vec<Uuid>,
    state: TunnelConnectionState,
    connected_at: Option<u64>,
    authenticated_key: Option<String>,
}

impl From<&RunningTunnel> for SessionInfo {
    fn from(run: &RunningTunnel) -> Self {
        Self {
            id: run.access.id,
            rule_ids: run.rule_ids.clone(),
            state: run.state,
            connected_at: run.connected_at,
            authenticated_key: run.authenticated_key.clone(),
        }
    }
}

pub(super) struct SessionAccess {
    pub(super) id: Uuid,
    rules: Vec<PortForwardRule>,
    logs: mpsc::Sender<oneshot::Sender<Vec<String>>>,
    probes: Arc<Semaphore>,
}

impl SessionAccess {
    pub(super) fn new(
        rules: &[PortForwardRule],
        logs: mpsc::Sender<oneshot::Sender<Vec<String>>>,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            rules: rules.to_vec(),
            logs,
            probes: Arc::new(Semaphore::new(1)),
        }
    }
}

const CHANGED: &str = "sessionChanged";

fn with_session<T>(
    state: &OpsState,
    host_id: Uuid,
    session_id: Uuid,
    action: impl FnOnce(&RunningTunnel) -> Result<T, String>,
) -> Result<T, String> {
    let hosts = state.tunnels.hosts.lock().map_err(|_| CHANGED)?;
    let run = hosts
        .get(&host_id)
        .and_then(|host| {
            host.runs.values().find(|run| {
                run.access.id == session_id
                    && run.state == TunnelConnectionState::Connected
                    && !run.cancel.is_cancelled()
            })
        })
        .ok_or(CHANGED)?;
    action(run)
}

#[tauri::command]
pub(crate) async fn ops_tunnel_logs(
    webview: Webview,
    state: State<'_, OpsState>,
    host_id: Uuid,
    session_id: Uuid,
) -> Result<Vec<String>, String> {
    if webview.label() != "main" {
        return Err(CHANGED.into());
    }
    let (tx, rx) = oneshot::channel();
    with_session(&state, host_id, session_id, |run| {
        run.access.logs.try_send(tx).map_err(|_| CHANGED.to_owned())
    })?;
    let logs = timeout(Duration::from_secs(2), rx)
        .await
        .map_err(|_| CHANGED)?
        .map_err(|_| CHANGED)?;
    with_session(&state, host_id, session_id, |_| Ok(logs))
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Probe {
    TlsVerified,
    TlsFailed,
    Greeting,
    Silent,
    Closed,
    Unavailable,
    Unsupported,
    SocksReady,
    SocksFailed,
    TimedOut,
}

fn listener(rule: &PortForwardRule) -> Option<SocketAddr> {
    if rule.kind == PortForwardKind::Remote || rule.bind_port == 0 {
        return None;
    }
    let host = rule.bind_host.trim_matches(['[', ']']);
    let ip = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        match host.parse::<IpAddr>().ok()? {
            IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip if ip.is_loopback() => ip,
            _ => return None,
        }
    };
    Some(SocketAddr::new(ip, rule.bind_port))
}

// Use the configured target solely for SNI and certificate validation. No
// target DNS lookup, redirect, proxy, HTTP payload or fallback to direct access.
async fn verify_tls(stream: TcpStream, target: &str) -> Probe {
    let Ok(name) = ServerName::try_from(target.trim_matches(['[', ']']).to_owned()) else {
        return Probe::TlsFailed;
    };
    let Ok(roots) = tokio::task::spawn_blocking(|| {
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        roots
    })
    .await
    else {
        return Probe::TlsFailed;
    };
    let Ok(config) = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
    else {
        return Probe::TlsFailed;
    };
    let connector = TlsConnector::from(Arc::new(
        config.with_root_certificates(roots).with_no_client_auth(),
    ));
    match connector.connect(name, stream).await {
        Ok(mut tls) => {
            let _ = tls.shutdown().await;
            Probe::TlsVerified
        }
        Err(_) => Probe::TlsFailed,
    }
}

async fn probe(rule: &PortForwardRule, tls: bool) -> Probe {
    let Some(address) = listener(rule) else {
        return Probe::Unsupported;
    };
    let Ok(mut stream) = TcpStream::connect(address).await else {
        return Probe::Unavailable;
    };
    if rule.kind == PortForwardKind::Dynamic {
        // Negotiate the SOCKS version only. Never issue CONNECT to a third party.
        let mut reply = [0; 2];
        return if stream.write_all(&[5, 1, 0]).await.is_ok()
            && stream.read_exact(&mut reply).await.is_ok()
            && reply == [5, 0]
        {
            Probe::SocksReady
        } else {
            Probe::SocksFailed
        };
    }
    if tls {
        return verify_tls(stream, rule.target_host.as_deref().unwrap_or("127.0.0.1")).await;
    }
    // A successful TCP connect proves only that the local SSH listener exists.
    // Do not send speculative application data to unknown protocols.
    match timeout(Duration::from_secs(3), stream.peek(&mut [0])).await {
        Err(_) => Probe::Silent,
        Ok(Ok(0) | Err(_)) => Probe::Closed,
        Ok(Ok(_)) => Probe::Greeting,
    }
}

#[tauri::command]
pub(crate) async fn ops_probe_tunnel(
    app: AppHandle,
    webview: Webview,
    state: State<'_, OpsState>,
    host_id: Uuid,
    session_id: Uuid,
    rule_id: Uuid,
    tls: bool,
) -> Result<Probe, String> {
    if webview.label() != "main" {
        return Err(CHANGED.into());
    }
    ensure_online(&app).await.map_err(|_| "offline")?;
    let (rule, cancel, _permit) = with_session(&state, host_id, session_id, |run| {
        let rule = run
            .access
            .rules
            .iter()
            .find(|r| r.id == rule_id)
            .ok_or(CHANGED)?;
        let permit = run
            .access
            .probes
            .clone()
            .try_acquire_owned()
            .map_err(|_| "busy")?;
        Ok((rule.clone(), run.cancel.clone(), permit))
    })?;
    let result = tokio::select! {
        () = cancel.cancelled() => return Err(CHANGED.into()),
        res = timeout(Duration::from_secs(8),probe(&rule,tls)) => res.unwrap_or(Probe::TimedOut),
    };
    with_session(&state, host_id, session_id, |_| Ok(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn local_rule(port: u16) -> PortForwardRule {
        PortForwardRule {
            id: Uuid::new_v4(),
            name: String::new(),
            enabled: true,
            kind: PortForwardKind::Local,
            bind_host: "127.0.0.1".into(),
            bind_port: port,
            target_host: Some("example.invalid".into()),
            target_port: Some(443),
        }
    }

    #[test]
    fn only_probes_local_listeners() {
        let mut rule = local_rule(8443);
        for host in ["example.com", "192.0.2.1", "169.254.169.254", "fe80::1"] {
            rule.bind_host = host.into();
            assert!(listener(&rule).is_none());
        }
        for host in ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::"] {
            rule.bind_host = host.into();
            assert!(listener(&rule).unwrap().ip().is_loopback());
        }
        rule.kind = PortForwardKind::Remote;
        assert!(listener(&rule).is_none());
    }

    #[tokio::test]
    async fn local_accept_alone_is_not_success() {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rule = local_rule(socket.local_addr().unwrap().port());
        let (result, ()) = tokio::join!(probe(&rule, false), async {
            drop(socket.accept().await.unwrap());
        });
        assert_eq!(result, Probe::Closed);
        let (result, ()) = tokio::join!(probe(&rule, false), async {
            let (mut stream, _) = socket.accept().await.unwrap();
            stream.write_all(b"hello").await.unwrap();
        });
        assert_eq!(result, Probe::Greeting);
        let (result, ()) = tokio::join!(probe(&rule, true), async {
            let (mut stream, _) = socket.accept().await.unwrap();
            stream.write_all(b"not TLS").await.unwrap();
        });
        assert_eq!(result, Probe::TlsFailed);
    }

    #[tokio::test]
    async fn socks_probe_never_sends_connect() {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut rule = local_rule(socket.local_addr().unwrap().port());
        rule.kind = PortForwardKind::Dynamic;
        let (result, ()) = tokio::join!(probe(&rule, false), async {
            let (mut stream, _) = socket.accept().await.unwrap();
            let mut greeting = [0; 3];
            stream.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            stream.write_all(&[5, 0]).await.unwrap();
            assert_eq!(stream.read(&mut greeting).await.unwrap(), 0);
        });
        assert_eq!(result, Probe::SocksReady);
    }
}
