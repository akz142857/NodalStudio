//! Desktop-owned GitHub device authorizations. No network request holds a
//! commit lock. Once persistence starts, cancellation observes its real result.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex, MutexGuard},
    time::Duration,
};

use chrono::Utc;
use snapshot_store::LocalSnapshotStore;
use tokio::{sync::Mutex, time::Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    GitHubState,
    client::{DeviceAuthorization, OAuthPollOutcome, ViewerInfo},
    commands::persist_login,
    types::{
        ERR_NETWORK, ERR_UNAUTHENTICATED, GitHubAccountSource, GitHubAccountSummary,
        GitHubOAuthPollResponse, GitHubOAuthStartResponse, github_err, make_account_id,
    },
};

type Reply = Result<GitHubOAuthPollResponse, String>;

fn status(name: &str) -> GitHubOAuthPollResponse {
    GitHubOAuthPollResponse {
        status: name.into(),
        account: None,
        interval: None,
    }
}

struct Device {
    host: String,
    client_id: String,
    code: Zeroizing<String>,
}

enum Phase {
    Waiting(Arc<Device>),
    Finished(Reply),
}

struct Attempt {
    deadline: Instant,
    stop: CancellationToken,
    polling: Mutex<()>,
    phase: Mutex<Phase>,
}

impl Attempt {
    // Call only while holding the phase lock. The completion replaces the
    // device code, allowing repeat cancellations without retaining a secret.
    fn settle(&self, phase: &mut Phase, reply: Reply) -> Reply {
        *phase = Phase::Finished(reply.clone());
        self.stop.cancel();
        reply
    }

    fn completed(&self, phase: &mut Phase) -> Option<Reply> {
        if let Phase::Finished(reply) = phase {
            return Some(reply.clone());
        }
        if self.stop.is_cancelled() || Instant::now() >= self.deadline {
            return Some(self.settle(phase, Ok(status("expired"))));
        }
        None
    }
}

#[derive(Default)]
struct Registry {
    workspace: CancellationToken,
    attempts: HashMap<Uuid, Arc<Attempt>>,
}

#[derive(Default)]
pub(super) struct Attempts(Arc<StdMutex<Registry>>);

impl GitHubState {
    /// Called on main-window destruction or confirmed exit. The event thread
    /// only signals pending work. A login already committing keeps its receipt.
    pub(crate) fn cancel_pending_device_sign_ins(&self) {
        self.oauth.registry().workspace.cancel();
    }
}

impl Attempts {
    // Only short synchronous operations use this lock. Never hold it across
    // a provider request, the per-attempt phase lock, or any other await.
    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn reset(&self) {
        let mut registry = self.registry();
        // A reset replaces the workspace. If the main window was destroyed
        // first, a late reset completion must not enable sign-ins again.
        if !registry.workspace.is_cancelled() {
            registry.workspace.cancel();
            registry.workspace = CancellationToken::new();
        }
        registry.attempts.clear();
    }

    pub(super) async fn cancel(&self, id: Uuid) -> Reply {
        let Some(attempt) = self.lookup(id) else {
            return Ok(status("expired"));
        };
        let mut phase = attempt.phase.lock().await;
        if let Some(reply) = attempt.completed(&mut phase) {
            return reply;
        }
        attempt.settle(&mut phase, Ok(status("cancelled")))
    }

    fn lookup(&self, id: Uuid) -> Option<Arc<Attempt>> {
        self.registry().attempts.get(&id).cloned()
    }

    fn retire_after_expiry(&self, id: Uuid, attempt: &Arc<Attempt>) {
        let registry = Arc::downgrade(&self.0);
        let deadline = attempt.deadline;
        let stop = attempt.stop.clone();
        let attempt = Arc::downgrade(attempt);
        tokio::spawn(async move {
            tokio::select! {
                () = stop.cancelled() => {}
                () = tokio::time::sleep_until(deadline) => {}
            }
            // Release idle device codes after window destruction, and start
            // receipt retention only once any in-progress commit has settled.
            if let Some(attempt) = attempt.upgrade() {
                let mut phase = attempt.phase.lock().await;
                let _ = attempt.completed(&mut phase);
            }
            // Allow a late UI cancellation to obtain the committed result.
            tokio::time::sleep(Duration::from_mins(1)).await;
            if let Some(registry) = registry.upgrade() {
                Attempts(registry).registry().attempts.remove(&id);
            }
        });
    }
}

pub(super) async fn start(
    state: &GitHubState,
    host: &str,
    client_id: &str,
    request: impl Future<Output = Result<DeviceAuthorization, String>>,
) -> Result<GitHubOAuthStartResponse, String> {
    let workspace = state.oauth.registry().workspace.clone();
    let retired = || github_err(ERR_UNAUTHENTICATED, "The GitHub authorization has expired.");
    let prepare = async {
        drop(state.begin_operation().await?);
        let device = request.await?;
        let deadline = Instant::now()
            .checked_add(Duration::from_secs(device.expires_in))
            .ok_or_else(|| github_err(ERR_NETWORK, "Invalid GitHub device code expiration."))?;
        Ok::<_, String>((device, deadline, state.begin_operation().await?))
    };
    let (device, deadline, _access) = tokio::select! {
        biased;
        () = workspace.cancelled() => return Err(retired()),
        result = prepare => result?,
    };
    let attempt_id = Uuid::new_v4();
    let attempt = Arc::new(Attempt {
        deadline,
        stop: workspace.child_token(),
        polling: Mutex::new(()),
        phase: Mutex::new(Phase::Waiting(Arc::new(Device {
            host: host.to_owned(),
            client_id: client_id.to_owned(),
            code: device.device_code,
        }))),
    });
    {
        let mut registry = state.oauth.registry();
        if workspace.is_cancelled() || Instant::now() >= deadline {
            return Err(retired());
        }
        registry.attempts.insert(attempt_id, Arc::clone(&attempt));
    }
    state.oauth.retire_after_expiry(attempt_id, &attempt);
    Ok(GitHubOAuthStartResponse {
        attempt_id,
        user_code: device.user_code,
        verification_uri: device.verification_uri,
        expires_in: device.expires_in,
        interval: device.interval,
    })
}

enum Progress {
    Wait(GitHubOAuthPollResponse),
    End(GitHubOAuthPollResponse),
    Verified(GitHubAccountSummary, Zeroizing<String>),
}

async fn exchange(
    device: &Device,
    token: impl AsyncFnOnce(&str, &str, &str) -> Result<OAuthPollOutcome, String>,
    viewer: impl AsyncFnOnce(&str, &Zeroizing<String>) -> Result<ViewerInfo, String>,
) -> Result<Progress, String> {
    match token(&device.host, &device.client_id, &device.code).await? {
        OAuthPollOutcome::Pending => Ok(Progress::Wait(status("pending"))),
        OAuthPollOutcome::SlowDown { interval } => Ok(Progress::Wait(GitHubOAuthPollResponse {
            interval,
            ..status("slow_down")
        })),
        OAuthPollOutcome::Expired => Ok(Progress::End(status("expired"))),
        OAuthPollOutcome::Denied => Ok(Progress::End(status("denied"))),
        OAuthPollOutcome::Authorized {
            access_token,
            scopes,
        } => {
            let viewer = viewer(&device.host, &access_token).await?;
            let summary = GitHubAccountSummary {
                id: make_account_id(&device.host, &viewer.login, GitHubAccountSource::Oauth),
                host: device.host.clone(),
                login: viewer.login,
                source: GitHubAccountSource::Oauth,
                scopes: if viewer.scopes.is_empty() {
                    scopes
                } else {
                    viewer.scopes
                },
                avatar_url: viewer.avatar_url,
                updated_at: Utc::now().to_rfc3339(),
            };
            Ok(Progress::Verified(summary, access_token))
        }
    }
}

pub(super) async fn poll(
    state: &GitHubState,
    store: &LocalSnapshotStore,
    id: Uuid,
    token: impl AsyncFnOnce(&str, &str, &str) -> Result<OAuthPollOutcome, String>,
    viewer: impl AsyncFnOnce(&str, &Zeroizing<String>) -> Result<ViewerInfo, String>,
    save: impl AsyncFnOnce(&str, &str) -> Result<(), String>,
) -> Reply {
    let Some(attempt) = state.oauth.lookup(id) else {
        return Ok(status("expired"));
    };
    let _polling = attempt.polling.lock().await;
    let device = {
        let mut phase = attempt.phase.lock().await;
        if let Some(reply) = attempt.completed(&mut phase) {
            return reply;
        }
        let Phase::Waiting(device) = &*phase else {
            unreachable!()
        };
        Arc::clone(device)
    };
    // Wait for other account changes *before* claiming this attempt. The
    // network futures and the lock waits may be dropped, persistence may not.
    let prepare = async {
        let next = exchange(&device, token, viewer).await?;
        let guards = if matches!(next, Progress::Verified(..)) {
            Some((
                state.begin_operation().await?,
                state.account_mutations.lock().await,
            ))
        } else {
            None
        };
        Ok::<_, String>((next, guards))
    };
    let prepared = tokio::select! {
        biased;
        () = attempt.stop.cancelled() => None,
        () = tokio::time::sleep_until(attempt.deadline) => None,
        result = prepare => Some(result),
    };
    let mut phase = attempt.phase.lock().await;
    if let Some(reply) = attempt.completed(&mut phase) {
        return reply;
    }
    let (next, _guards) = match prepared {
        Some(Ok(result)) => result,
        Some(Err(error)) => return attempt.settle(&mut phase, Err(error)),
        None => return attempt.settle(&mut phase, Ok(status("expired"))),
    };
    match next {
        Progress::Wait(reply) => Ok(reply),
        Progress::End(reply) => attempt.settle(&mut phase, Ok(reply)),
        Progress::Verified(summary, secret) => {
            let saved =
                persist_login(state, store, &summary, &secret, save(&summary.id, &secret)).await;
            let result = saved.map(|()| GitHubOAuthPollResponse {
                account: Some(summary),
                ..status("authorized")
            });
            attempt.settle(&mut phase, result)
        }
    }
}

#[cfg(test)]
mod tests;
