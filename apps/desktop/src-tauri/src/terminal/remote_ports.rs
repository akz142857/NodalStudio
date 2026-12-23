//! Non-invasive remote TCP listening port discovery over the SSH session's auxiliary exec channel.
//!
//! Invariant: Output is delimited by a per-call random nonce so remote MOTD/login banners
//! can never pollute listening-port parsing.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use super::TerminalState;
use super::ssh_channel::{command, while_online};

const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_PROBE_BYTES: u64 = 64 * 1024;

// Single-line POSIX probe executed inside `sh -c '...' sh <nonce>`.
// On macOS/BSD, prefer `lsof` so process names and PIDs are captured, then supplement with
// `netstat` for root/system listeners that non-root `lsof` cannot see.
const PORT_PROBE_SCRIPT: &str = concat!(
    r#"printf "%s\n" "$1"; "#,
    r#"case "$(uname -s)" in "#,
    // Keep established connections out of the bounded SSH response.
    r#"Darwin|*BSD) ok=0; lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null && ok=1; netstat -an -p tcp 2>/dev/null | grep -E "^Proto|LISTEN" && ok=1; [ "$ok" -eq 1 ] ;; "#,
    "*) ss -tlnp 2>/dev/null || ss -tln 2>/dev/null || ",
    "netstat -tlnp 2>/dev/null || netstat -tln 2>/dev/null ;; ",
    "esac || lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null",
);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteListeningPort {
    pub port: u16,
    pub bind_address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_hint: Option<String>,
}

fn known_service_hint(port: u16, process: Option<&str>) -> Option<&'static str> {
    if let Some(proc_name) = process {
        let lower = proc_name.to_ascii_lowercase();
        if lower.contains("postgres") {
            return Some("PostgreSQL");
        }
        if lower.contains("mysql") || lower.contains("mariadbd") {
            return Some("MySQL");
        }
        if lower.contains("redis") {
            return Some("Redis");
        }
        if lower.contains("mongod") {
            return Some("MongoDB");
        }
        if lower.contains("jupyter") {
            return Some("Jupyter");
        }
        if lower.contains("tensorboard") {
            return Some("TensorBoard");
        }
        if lower.contains("nginx") || lower.contains("caddy") || lower.contains("traefik") {
            return Some("HTTP Proxy");
        }
        if lower.contains("ollama") {
            return Some("Ollama");
        }
        if lower.contains("grafana") {
            return Some("Grafana");
        }
        if lower.contains("prometheus") {
            return Some("Prometheus");
        }
        if lower.contains("minio") {
            return Some("MinIO");
        }
        if lower.contains("clickhouse") {
            return Some("ClickHouse");
        }
        if lower.contains("screensharingd") {
            return Some("Screen Sharing");
        }
        if lower.contains("controlce") {
            return Some("Control Center");
        }
        if lower.contains("mihomo") || lower.contains("clash") || lower.contains("sing-box") {
            return Some("Proxy");
        }
    }
    match port {
        5432 => Some("PostgreSQL"),
        3306 => Some("MySQL"),
        6379 => Some("Redis"),
        27017 => Some("MongoDB"),
        8888 => Some("Jupyter"),
        6006 => Some("TensorBoard"),
        5173 | 5174 | 4173 => Some("Vite"),
        3000 | 3001 | 4000 | 8000 | 8080 | 8443 | 9000 => Some("Web / API"),
        5672 => Some("RabbitMQ"),
        15672 => Some("RabbitMQ UI"),
        9090 => Some("Prometheus"),
        9092 => Some("Kafka"),
        9200 => Some("Elasticsearch"),
        11434 => Some("Ollama"),
        5900 => Some("VNC"),
        _ => None,
    }
}

fn parse_endpoint_host_port(raw: &str) -> Option<(String, u16)> {
    let trimmed = raw.trim().trim_end_matches("(LISTEN)").trim();
    if trimmed.is_empty() {
        return None;
    }
    let separator = trimmed.rfind([':', '.'])?;
    let port_str = &trimmed[separator + 1..];
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 || port == 22 {
        return None;
    }
    let host_part = trimmed[..separator]
        .trim_start_matches('[')
        .trim_end_matches(']');
    let bind = if host_part.is_empty()
        || host_part == "*"
        || host_part == "0.0.0.0"
        || host_part == "::"
    {
        "0.0.0.0".to_owned()
    } else if let Some((base, _)) = host_part.split_once('%') {
        base.to_owned()
    } else {
        host_part.to_owned()
    };
    Some((bind, port))
}

fn extract_ss_process(rest: &str) -> (Option<String>, Option<u32>) {
    let proc_name = rest
        .split("((\"")
        .nth(1)
        .and_then(|after| after.split('"').next())
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    let pid = rest.split("pid=").nth(1).and_then(|after| {
        after
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u32>()
            .ok()
    });
    (proc_name, pid)
}

fn extract_netstat_process(field: &str) -> (Option<String>, Option<u32>) {
    let Some((pid_part, proc_part)) = field.split_once('/') else {
        return (None, None);
    };
    let pid = pid_part.trim().parse::<u32>().ok();
    let name = proc_part
        .trim()
        .trim_end_matches(':')
        .split_whitespace()
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (name, pid)
}

fn strip_before_nonce<'a>(output: &'a str, nonce: &str) -> Option<&'a str> {
    let marker = format!("{nonce}\n");
    output.split_once(&marker).map(|(_, body)| body)
}

/// Parses output from `ss -tlnp`, `netstat -tlnp`, or `lsof -iTCP -sTCP:LISTEN -nP`.
pub(crate) fn parse_listening_ports(output: &str) -> Vec<RemoteListeningPort> {
    let mut by_port: BTreeMap<u16, RemoteListeningPort> = BTreeMap::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("State")
            || trimmed.starts_with("Proto")
            || trimmed.starts_with("Active ")
            || trimmed.starts_with("COMMAND")
        {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }

        let parsed: Option<(String, u16, Option<String>, Option<u32>)> = if cols[0] == "LISTEN" {
            parse_endpoint_host_port(cols[3]).map(|(bind, port)| {
                let rest = cols
                    .get(5..)
                    .map(|slice| slice.join(" "))
                    .unwrap_or_default();
                let (proc_name, pid) = extract_ss_process(&rest);
                (bind, port, proc_name, pid)
            })
        } else if cols[0].starts_with("tcp") && cols.contains(&"LISTEN") {
            parse_endpoint_host_port(cols[3]).map(|(bind, port)| {
                let (proc_name, pid) = cols
                    .get(6)
                    .map_or((None, None), |field| extract_netstat_process(field));
                (bind, port, proc_name, pid)
            })
        } else if cols.len() >= 9 && trimmed.contains("(LISTEN)") {
            let endpoint = cols
                .iter()
                .rev()
                .find(|token| token.contains(':') && !token.contains("(LISTEN)"))
                .copied();
            endpoint
                .and_then(parse_endpoint_host_port)
                .map(|(bind, port)| {
                    let proc_name = Some(cols[0].replace("\\x20", " "));
                    let pid = cols[1].parse::<u32>().ok();
                    (bind, port, proc_name, pid)
                })
        } else {
            None
        };

        let Some((bind_address, port, process, pid)) = parsed else {
            continue;
        };

        let service_hint = known_service_hint(port, process.as_deref()).map(str::to_owned);
        by_port
            .entry(port)
            .and_modify(|existing| {
                if existing.bind_address == "::1"
                    && (bind_address == "127.0.0.1" || bind_address == "0.0.0.0")
                {
                    existing.bind_address.clone_from(&bind_address);
                }
                if existing.process.is_none() && process.is_some() {
                    existing.process.clone_from(&process);
                }
                if existing.pid.is_none() && pid.is_some() {
                    existing.pid = pid;
                }
                if existing.service_hint.is_none() && service_hint.is_some() {
                    existing.service_hint.clone_from(&service_hint);
                }
            })
            .or_insert(RemoteListeningPort {
                port,
                bind_address,
                process,
                pid,
                service_hint,
            });
    }

    by_port.into_values().collect()
}

#[tauri::command]
pub(crate) async fn terminal_discover_remote_ports(
    app: AppHandle,
    terminals: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<Vec<RemoteListeningPort>, String> {
    if crate::ops::is_offline_mode(&app).await? {
        return Err("Remote port discovery is unavailable in offline mode.".into());
    }
    let session = terminals
        .get(session_id)
        .map_err(|_| "Terminal session not found.".to_owned())?;
    let transport = session
        .ssh_transport()
        .map_err(|_| "SSH auxiliary channel is unavailable for this session.".to_owned())?;
    let offline = app.state::<crate::AppState>().subscribe_offline();
    let socket = transport.socket_path().to_path_buf();
    let cancelled = transport.cancellation();
    let nonce = format!("NS_PORTS_{}", Uuid::new_v4().simple());

    let probe = async {
        let mut child = command(&socket)
            .arg(format!("sh -c '{PORT_PROBE_SCRIPT}' sh {nonce}"))
            .spawn()
            .map_err(|_| "Failed to start remote port discovery channel.".to_owned())?;
        let Some(stdout) = child.stdout.take() else {
            return Err("Remote port discovery channel had no stdout.".to_owned());
        };
        let mut buf = Vec::new();
        let mut reader = stdout.take(MAX_PROBE_BYTES + 1);
        reader
            .read_to_end(&mut buf)
            .await
            .map_err(|_| "Failed reading remote listening ports.".to_owned())?;
        if buf.len() as u64 > MAX_PROBE_BYTES {
            return Err("Remote port listing exceeded the size limit.".to_owned());
        }
        if !child.wait().await.is_ok_and(|status| status.success()) {
            return Err("Remote port discovery failed. Check SSH access and availability of ss, netstat or lsof.".to_owned());
        }
        let text = String::from_utf8_lossy(&buf);
        let body = strip_before_nonce(&text, &nonce)
            .ok_or_else(|| "Missing remote port discovery marker.".to_owned())?;
        Ok(parse_listening_ports(body))
    };

    tokio::select! {
        biased;
        () = cancelled.cancelled() => Err("SSH session disconnected.".into()),
        res = tokio::time::timeout(PROBE_TIMEOUT, while_online(offline, "Offline mode active.".to_owned(), probe)) => {
            res.map_err(|_| "Remote port discovery timed out.".to_owned())?
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bsd_netstat_listeners_and_ignores_established_connections() {
        let output = "tcp4 0 0 127.0.0.1.8080 *.* LISTEN
tcp6 0 0 ::1.8888 *.* LISTEN
tcp46 0 0 *.22 *.* LISTEN
tcp4 0 0 127.0.0.1.5432 127.0.0.1.53671 ESTABLISHED";
        assert!(strip_before_nonce(output, "missing").is_none());
        let ports = parse_listening_ports(output);
        assert_eq!(ports.len(), 2);
        assert_eq!(
            (ports[0].bind_address.as_str(), ports[0].port),
            ("127.0.0.1", 8080)
        );
        assert_eq!(
            (ports[1].bind_address.as_str(), ports[1].port),
            ("::1", 8888)
        );
    }

    #[test]
    fn parses_ss_netstat_lsof_and_ignores_motd_before_nonce() {
        let with_motd = "\
LISTEN 0 128 0.0.0.0:9999 0.0.0.0:* fake-motd-line
NS_PORTS_abc123
State   Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN  0      128    0.0.0.0:22         0.0.0.0:*         users:((\"sshd\",pid=101,fd=3))
LISTEN  0      128    127.0.0.1:5432     0.0.0.0:*         users:((\"postgres\",pid=901,fd=5))
LISTEN  0      511    [::]:8888          [::]:*            users:((\"jupyter-lab\",pid=902,fd=7))
";
        let ports =
            parse_listening_ports(strip_before_nonce(with_motd, "NS_PORTS_abc123").unwrap());
        assert_eq!(ports.len(), 2);
        assert_eq!(ports[0].port, 5432);
        assert_eq!(ports[0].process.as_deref(), Some("postgres"));
        assert_eq!(ports[0].pid, Some(901));
        assert_eq!(ports[0].service_hint.as_deref(), Some("PostgreSQL"));
        assert_eq!(ports[1].port, 8888);
        assert_eq!(ports[1].service_hint.as_deref(), Some("Jupyter"));

        let linux = parse_listening_ports("tcp 0 0 127.0.0.1:8080 0.0.0.0:* LISTEN 123/node");
        assert_eq!(linux[0].port, 8080);
        assert_eq!(linux[0].process.as_deref(), Some("node"));

        let lsof_output = "\
COMMAND  PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
node    4812 dev  22u IPv4 0x1234 0t0      TCP 127.0.0.1:3000 (LISTEN)
";
        let lsof_ports = parse_listening_ports(lsof_output);
        assert_eq!(lsof_ports.len(), 1);
        assert_eq!(lsof_ports[0].port, 3000);
        assert_eq!(lsof_ports[0].process.as_deref(), Some("node"));
        assert_eq!(lsof_ports[0].pid, Some(4812));
    }

    #[test]
    fn merges_macos_lsof_processes_with_netstat_system_listeners() {
        let combined = "\
COMMAND      PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
node        5104 ziy  23u IPv6 0x1111 0t0      TCP [::1]:5174 (LISTEN)
mihomo      1120 ziy  12u IPv4 0x2222 0t0      TCP 127.0.0.1:7890 (LISTEN)
Control\\x20Center 512 ziy 10u IPv4 0x3333 0t0 TCP *:5000 (LISTEN)
Proto Recv-Q Send-Q Local Address Foreign Address (state)
tcp4 0 0 127.0.0.1.5174 *.* LISTEN
tcp4 0 0 *.5900 *.* LISTEN
";
        let ports = parse_listening_ports(combined);
        assert_eq!(ports.len(), 4);
        assert_eq!(ports[0].port, 5000);
        assert_eq!(ports[0].process.as_deref(), Some("Control Center"));
        assert_eq!(ports[1].port, 5174);
        assert_eq!(ports[1].bind_address, "127.0.0.1");
        assert_eq!(ports[1].process.as_deref(), Some("node"));
        assert_eq!(ports[1].pid, Some(5104));
        assert_eq!(ports[1].service_hint.as_deref(), Some("Vite"));
        assert_eq!(ports[2].port, 5900);
        assert_eq!(ports[2].service_hint.as_deref(), Some("VNC"));
        assert_eq!(ports[3].port, 7890);
        assert_eq!(ports[3].process.as_deref(), Some("mihomo"));
        assert_eq!(ports[3].service_hint.as_deref(), Some("Proxy"));
    }
}
