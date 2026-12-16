//! SSH tunnel forward restore suppression and live multiplexed SSH RTT measurement.

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use super::TerminalState;
use super::ssh_channel::{command, while_online};

const RTT_TIMEOUT: Duration = Duration::from_secs(3);

/// Ensures user-stopped or deleted port-forward rules never resurrect across reconnects.
#[derive(Default)]
pub(crate) struct ForwardRestoreSuppression {
    revision: u64,
    blocked: HashMap<(Uuid, Uuid), u64>,
}

impl ForwardRestoreSuppression {
    pub(crate) const fn snapshot_revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn record_stop(&mut self, host_id: Uuid, rule_id: Uuid) {
        self.revision = self.revision.saturating_add(1);
        self.blocked.insert((host_id, rule_id), self.revision);
    }

    pub(crate) fn clear_on_explicit_start(&mut self, host_id: Uuid, rule_id: Uuid) {
        self.blocked.remove(&(host_id, rule_id));
    }

    /// Removes suppression entries belonging to a deleted host to prevent unbounded map growth.
    pub(crate) fn purge_host(&mut self, host_id: Uuid) {
        self.blocked.retain(|(h, _), _| *h != host_id);
    }

    #[must_use]
    pub(crate) fn suppressed_since(&self, host_id: Uuid, rule_id: Uuid, snapshot_rev: u64) -> bool {
        self.blocked
            .get(&(host_id, rule_id))
            .is_some_and(|&rev| rev > snapshot_rev)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SshRttSnapshot {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub millis: Option<u64>,
    pub measured_at_ms: u64,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn unavailable_snapshot() -> SshRttSnapshot {
    SshRttSnapshot {
        status: "unavailable",
        millis: None,
        measured_at_ms: now_epoch_ms(),
    }
}

/// Measures live SSH round-trip latency over the session's multiplexed auxiliary channel.
#[tauri::command]
pub(crate) async fn terminal_measure_ssh_rtt(
    app: AppHandle,
    terminals: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<SshRttSnapshot, String> {
    if crate::ops::is_offline_mode(&app).await? {
        return Ok(unavailable_snapshot());
    }
    let Ok(session) = terminals.get(session_id) else {
        return Ok(unavailable_snapshot());
    };
    let Ok(transport) = session.ssh_transport() else {
        return Ok(unavailable_snapshot());
    };
    let socket = transport.socket_path().to_path_buf();
    let cancelled = transport.cancellation();
    let offline = app.state::<crate::AppState>().subscribe_offline();

    let probe = async {
        let start = Instant::now();
        let status = command(&socket)
            .arg("true")
            .status()
            .await
            .map_err(|_| ())?;
        if !status.success() {
            return Err(());
        }
        let elapsed_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        Ok(elapsed_ms.max(1))
    };

    let measured = tokio::select! {
        biased;
        () = cancelled.cancelled() => return Ok(unavailable_snapshot()),
        res = tokio::time::timeout(RTT_TIMEOUT, while_online(offline, (), probe)) => res,
    };

    let snapshot = match measured {
        Ok(Ok(millis)) => SshRttSnapshot {
            status: "measured",
            millis: Some(millis),
            measured_at_ms: now_epoch_ms(),
        },
        Err(_) => SshRttSnapshot {
            status: "timeout",
            millis: None,
            measured_at_ms: now_epoch_ms(),
        },
        Ok(Err(())) => unavailable_snapshot(),
    };
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_restore_suppression_tracks_strict_revision_and_purges_deleted_host() {
        let mut sup = ForwardRestoreSuppression::default();
        let host = Uuid::new_v4();
        let rule_a = Uuid::new_v4();
        let rule_b = Uuid::new_v4();

        // Stop rule_a before snapshot: a new explicit start clears rule_a,
        // and a snapshot taken AFTER stopping rule_b does NOT suppress rule_b on a new run
        // unless stopped again AFTER snapshot.
        let snap1 = sup.snapshot_revision();
        assert!(!sup.suppressed_since(host, rule_a, snap1));
        sup.record_stop(host, rule_a);
        assert!(sup.suppressed_since(host, rule_a, snap1));
        assert!(!sup.suppressed_since(host, rule_b, snap1));

        // Explicit restart clears suppression
        sup.clear_on_explicit_start(host, rule_a);
        let snap2 = sup.snapshot_revision();
        assert!(!sup.suppressed_since(host, rule_a, snap2));

        // Purge host cleans up memory cleanly
        sup.record_stop(host, rule_b);
        assert!(sup.suppressed_since(host, rule_b, snap2));
        sup.purge_host(host);
        assert!(!sup.suppressed_since(host, rule_b, snap2));
    }
}
