//! A background lease is never anonymous. Only the scheduler can construct it.
//! The session writer owns the sole candidate. A missed scope resumes on a new child.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

// A failed stream drops its result, even when tools have already run. Recovery
// must distinguish this from a rejection before the first tool. Retain no payload.
#[derive(Default)]
pub(in crate::commands::agent_cli_driver) struct ObservedTools(AtomicBool);

impl ObservedTools {
    pub(in crate::commands::agent_cli_driver) fn observe(&self, event: &AgentCliEventPayload) {
        if event.kind == "tool" || event.tool_activity.is_some() {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    fn record_interruption(&self, evidence: &mut NativeTurnEvidence) {
        if self.0.load(Ordering::Relaxed) && evidence.tool_outcomes.is_empty() {
            evidence.tool_outcomes.push(NativeToolOutcome {
                event_id: None,
                category: "unknown".into(),
                phase: "unknown",
                exit_code: None,
                label: None,
                detail_digest: None,
            });
        }
    }
}

pub(in crate::commands::agent_cli_driver) struct Lease {
    scope: Scope,
    generation: u64,
}

pub(in crate::commands::agent_cli_driver) fn lease(
    request: &Request<'_>,
    launch: &ProcessLaunch<'_>,
) -> Option<Lease> {
    let (key, role) = launch.worker_identity()?;
    let scope = request.scope_for(Some((&key, role)))?;
    let generation = POOL.lock().ok()?.generation;
    Some(Lease { scope, generation })
}

impl Lease {
    pub(in crate::commands::agent_cli_driver) async fn connect(
        self,
        app: &AppHandle,
        checkout: &Path,
        launch: &ProcessLaunch<'_>,
        writer: &mut Option<SessionWriter>,
    ) -> Result<Connection, String> {
        let previous = writer.as_mut().and_then(|w| w.1.take());
        let mut ready = None;
        if let Some(mut idle) = previous
            && idle.connection.scope == self.scope
            && idle.connection.generation == self.generation
            && idle.expires > Instant::now()
            && let Some(prior) = idle.connection.worker_run.as_deref()
            && let Some(bound) = writer.as_ref()
            && launch.confirmed_worker(prior, bound.provider_id()).await
            && idle.connection.quiescent().await
        {
            idle.connection.warm = true;
            idle.connection.worker_run = None;
            ready = Some(idle.connection);
        }
        // Even a warm turn must consume its own attempt and pass the fresh
        // checkout, policy, cancellation and scheduler checks under the gate.
        launch
            .start(app, checkout, Some(&self.scope.profile))
            .await?;
        let child = if let Some(connection) = ready.as_mut() {
            &mut connection.child
        } else {
            let s = &self.scope;
            let mut cmd = command(&s.binary, s.tool, &s.profile, &s.cwd, &s.args, &s.env, true);
            cmd.process_group(0);
            if s.tool != AgentNativeToolKind::Codex
                && let Some(writer) = writer
            {
                cmd.args(["--resume", writer.provider_id()]);
            }
            let mut child = launch.spawn(app, checkout, &mut cmd, "CLI agent").await?;
            let wire = match Wire::attach(&mut child) {
                Ok(wire) => wire,
                Err(e) => {
                    interrupt_then_kill_child(&mut child, Duration::ZERO, true).await;
                    return Err(e);
                }
            };
            &mut ready
                .insert(Connection {
                    scope: self.scope,
                    generation: self.generation,
                    child,
                    wire,
                    warm: false,
                    initial_id: None,
                    worker_run: None,
                    worker_group: None,
                })
                .child
        };
        launch.record_process(child.id()).await?;
        ready.ok_or_else(|| "launch_failed::Missing worker.".into())
    }
}

// Only the same private group from before the first prompt may be leased.
// Capture identities, never executable names, arguments, environment or output.
// A helper moving to a different group invalidates the entire lease.
pub(super) type Group = std::collections::BTreeMap<u32, (u32, String)>;

fn group_snapshot(output: &str, leader: u32, require_idle: bool) -> Option<Group> {
    let mut group = Group::new();
    let mut outside_parents = std::collections::HashSet::new();
    for line in output.lines() {
        let mut fields = line.split_ascii_whitespace();
        let id = fields.next()?.parse::<u32>().ok()?;
        let parent = fields.next()?.parse::<u32>().ok()?;
        let pgid = fields.next()?.parse::<u32>().ok()?;
        if pgid != leader {
            outside_parents.insert(parent);
            continue;
        }
        let state = fields.next()?.as_bytes().first()?;
        if require_idle && !matches!(state, b'S' | b'I') {
            return None;
        }
        let birth = fields.collect::<Vec<_>>();
        if birth.len() != 5
            || group.len() >= 32
            || group.insert(id, (parent, birth.join(" "))).is_some()
        {
            return None;
        }
    }
    if group.get(&leader)?.0 != std::process::id()
        || group.iter().any(|(id, (parent, _))| {
            outside_parents.contains(id) || (*id != leader && !group.contains_key(parent))
        })
    {
        return None;
    }
    Some(group)
}

impl Connection {
    async fn group_snapshot(&mut self, require_idle: bool) -> Option<Group> {
        let pid = self.child.id()?;
        let output = tokio::time::timeout(
            Duration::from_millis(500),
            Command::new("/bin/ps")
                .env_clear()
                .env("LC_ALL", "C")
                .args(["-axo", "pid=,ppid=,pgid=,stat=,lstart="])
                .kill_on_drop(true)
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if !output.status.success() || !matches!(self.child.try_wait(), Ok(None)) {
            return None;
        }
        group_snapshot(std::str::from_utf8(&output.stdout).ok()?, pid, require_idle)
    }

    async fn quiescent(&mut self) -> bool {
        self.worker_group.is_some() && self.group_snapshot(true).await == self.worker_group
    }

    // A terminal frame may precede the exit of a short-lived subprocess.
    // Never accept a new baseline once the prompt has been delivered.
    async fn settled(&mut self) -> bool {
        if self.worker_group.is_none() {
            return false;
        }
        if self.quiescent().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        self.quiescent().await
    }

    pub(in crate::commands::agent_cli_driver) async fn worker_ready(
        &mut self,
    ) -> Result<(), String> {
        if !self.warm {
            tokio::time::timeout(Duration::from_secs(12), self.handshake())
                .await
                .map_err(|_| "timeout::Worker handshake timed out.")??;
            // Some CLIs acknowledge initialization just before starting their
            // own helpers. Only accept a stable group *before* sending any work.
            self.worker_group = tokio::time::timeout(Duration::from_millis(350), async {
                let mut last = self.group_snapshot(true).await;
                for _ in 0..3 {
                    tokio::time::sleep(Duration::from_millis(45)).await;
                    let next = self.group_snapshot(true).await;
                    if next.is_some() && last == next {
                        return next;
                    }
                    last = next;
                }
                None
            })
            .await
            .unwrap_or_default();
            latency::mark(if self.worker_group.is_some() {
                "worker_tracked"
            } else {
                "worker_unstable"
            });
        }
        if POOL
            .lock()
            .map_err(|_| "Worker pool unavailable.")?
            .generation
            != self.generation
        {
            return Err("cancelled::The worker was reset.".into());
        }
        Ok(())
    }

    pub(in crate::commands::agent_cli_driver) async fn finish_worker(
        mut self,
        launch: &mut ProcessLaunch<'_>,
        writer: Option<&SessionWriter>,
        result: &Result<AgentCliTurnResult, String>,
        observed: &ObservedTools,
    ) {
        if let Some(e) = launch.evidence.as_deref_mut() {
            e.usage = self.wire.usage;
            if let Ok(turn) = result {
                e.exit_code = turn.exit_code;
                e.record_tools(&turn.tool_activities);
            } else if let Err(err) = result {
                observed.record_interruption(e);
                e.provider_failure = self
                    .wire
                    .provider_failure
                    .or_else(|| ProviderFailure::from_diagnostic(err));
            }
        }
        if let Ok(turn) = result
            && let Some(writer) = writer
            && turn.provider_session_id.as_deref() == Some(writer.provider_id())
            && !turn.content.trim().is_empty()
            && turn
                .tool_activities
                .iter()
                .all(|a| matches!(a.phase, "completed" | "failed"))
            && let Some(pid) = self.child.id()
            && self.settled().await
            && launch.detach_idle(pid).await
        {
            self.worker_run = Some(launch.worker_run_id().to_owned());
            latency::mark("worker_idle");
            self.release(Some(writer));
        } else {
            interrupt_then_kill_child(&mut self.child, Duration::ZERO, true).await;
        }
    }
}

// Dropping a future, factory reset and eviction must also terminate helpers.
// An unreaped child owns its PID, so it cannot have been recycled here.
impl Drop for Connection {
    fn drop(&mut self) {
        if self.scope.mode == Mode::Worker
            && let Some(pid) = self
                .child
                .id()
                .and_then(|id| i32::try_from(id).ok())
                .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
        }
    }
}

#[cfg(test)]
#[test]
fn idle_requires_unchanged_owned_group() {
    let row = |id, parent, group, state| {
        format!("{id} {parent} {group} {state} Tue Dec 15 11:00:00 2026\n")
    };
    let leader = row(723, std::process::id(), 723, "S");
    let baseline = leader.clone() + &row(724, 723, 723, "S+");
    let first = group_snapshot(&baseline, 723, true).unwrap();
    assert_eq!(first, group_snapshot(&baseline, 723, false).unwrap());
    assert_ne!(first, group_snapshot(&leader, 723, true).unwrap());
    assert_ne!(
        first,
        group_snapshot(&baseline.replace("11:00", "11:02"), 723, true).unwrap()
    );
    for extra in [
        row(9, 724, 9, "S"),
        row(9, 1, 723, "S"),
        row(9, 723, 723, "R"),
        "unreadable".into(),
        row(723, 1, 723, "S"),
    ] {
        assert!(group_snapshot(&format!("{baseline}{extra}"), 723, true).is_none());
    }
    assert!(group_snapshot("", 723, true).is_none());
}

#[test]
fn interrupted_worker_after_a_tool_is_neither_untouched_nor_verified() {
    let observed = ObservedTools::default();
    let mut evidence = NativeTurnEvidence::default();
    observed.observe(&delta_event("worker", "working".into()));
    observed.record_interruption(&mut evidence);
    assert!(evidence.tool_outcomes.is_empty());
    observed.observe(&tool_event("worker", "sensitive command".into()));
    observed.record_interruption(&mut evidence);
    assert!(!evidence.observed_check());
    assert_eq!(
        serde_json::to_value(evidence.tool_outcomes).unwrap(),
        json!([{"category":"unknown","phase":"unknown"}])
    );
}
