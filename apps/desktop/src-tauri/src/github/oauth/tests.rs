use super::*;
use tokio::sync::Notify;

fn device(code: &str) -> DeviceAuthorization {
    DeviceAuthorization {
        device_code: Zeroizing::new(code.to_owned()),
        user_code: "AB-CD".to_owned(),
        verification_uri: "https://github.com/login/device".to_owned(),
        expires_in: 900,
        interval: 5,
    }
}

async fn begin(state: &GitHubState, code: &str) -> Uuid {
    let started = start(state, "github.com", "client", async { Ok(device(code)) })
        .await
        .unwrap();
    let wire = serde_json::to_value(&started).unwrap();
    assert!(wire.get("deviceCode").is_none());
    assert_eq!(wire["attemptId"], started.attempt_id.to_string());
    started.attempt_id
}

fn authorized() -> OAuthPollOutcome {
    OAuthPollOutcome::Authorized {
        access_token: Zeroizing::new("fixture".to_owned()),
        scopes: vec!["repo".to_owned()],
    }
}

fn alice() -> ViewerInfo {
    ViewerInfo {
        login: "alice".into(),
        avatar_url: None,
        scopes: vec![],
    }
}

async fn replay(state: &GitHubState, store: &LocalSnapshotStore, id: Uuid) -> Reply {
    poll(
        state,
        store,
        id,
        async |_, _, _| panic!("a finished attempt must not poll GitHub again"),
        async |_, _| panic!("unexpected viewer lookup"),
        async |_, _| panic!("unexpected credential write"),
    )
    .await
}

#[tokio::test]
async fn cancel_during_token_or_viewer_lookup_never_writes_an_account() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let state = GitHubState::new(dir.path());
    for waiting_for_token in [true, false] {
        let id = begin(&state, "private-device-code").await;
        let entered = Notify::new();
        let release = Notify::new();
        let request = poll(
            &state,
            &store,
            id,
            async |host, client, code| {
                assert_eq!(
                    (host, client, code),
                    ("github.com", "client", "private-device-code")
                );
                if waiting_for_token {
                    entered.notify_one();
                    release.notified().await;
                }
                Ok(authorized())
            },
            async |_, _| {
                assert!(!waiting_for_token);
                entered.notify_one();
                release.notified().await;
                Ok(alice())
            },
            async |_, _| panic!("cancelled sign-in touched the keychain"),
        );
        tokio::pin!(request);
        tokio::select! {
            () = entered.notified() => {}
            _ = &mut request => panic!("request must wait for GitHub"),
        }
        let cancelled = tokio::time::timeout(Duration::from_secs(1), state.oauth.cancel(id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancelled, status("cancelled"));
        release.notify_one();
        assert_eq!(request.await.unwrap(), cancelled);
        assert_eq!(state.oauth.cancel(id).await.unwrap(), cancelled);
        assert_eq!(replay(&state, &store, id).await.unwrap(), cancelled);
    }
    assert!(
        store
            .pending_github_token_deletions()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(state.list_accounts().await.unwrap().is_empty());
    let id = make_account_id("github.com", "alice", GitHubAccountSource::Oauth);
    assert!(state.get_cached_token(&id).await.is_none());
}

#[tokio::test]
async fn cancellation_wins_while_waiting_for_a_different_account_write() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let state = GitHubState::new(dir.path());
    let id = begin(&state, "device").await;
    let _busy = state.account_mutations.lock().await;
    let request = poll(
        &state,
        &store,
        id,
        async |_, _, _| Ok(authorized()),
        async |_, _| Ok(alice()),
        async |_, _| panic!("the pending commit must be dropped"),
    );
    tokio::pin!(request);
    assert!(futures_util::poll!(&mut request).is_pending());
    assert_eq!(state.oauth.cancel(id).await.unwrap(), status("cancelled"));
    assert_eq!(request.await.unwrap(), status("cancelled"));
    assert!(
        store
            .pending_github_token_deletions()
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn cancellation_and_duplicate_poll_observe_the_exact_commit_result() {
    for success in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let state = GitHubState::new(dir.path());
        let id = begin(&state, "device").await;
        let other = begin(&state, "other-device").await;
        let entered = Notify::new();
        let release = Notify::new();
        let request = poll(
            &state,
            &store,
            id,
            async |_, _, _| Ok(authorized()),
            async |_, _| Ok(alice()),
            async |_, secret| {
                assert_eq!(secret, "fixture");
                entered.notify_one();
                release.notified().await;
                if success {
                    Ok(())
                } else {
                    Err("locked".into())
                }
            },
        );
        tokio::pin!(request);
        tokio::select! {
            () = entered.notified() => {}
            _ = &mut request => panic!("expected an in-flight credential write"),
        }
        let cancel = state.oauth.cancel(id);
        let duplicate = replay(&state, &store, id);
        tokio::pin!(cancel, duplicate);
        assert!(futures_util::poll!(&mut cancel).is_pending());
        assert!(futures_util::poll!(&mut duplicate).is_pending());
        assert_eq!(
            state.oauth.cancel(other).await.unwrap(),
            status("cancelled")
        );
        release.notify_one();
        let (result, cancellation, retried) = tokio::join!(request, cancel, duplicate);
        assert_eq!(result, cancellation);
        assert_eq!(result, retried);
        assert_eq!(result, state.oauth.cancel(id).await);
        let accounts = state.list_accounts().await.unwrap();
        if success {
            let reply = result.unwrap();
            assert_eq!(reply.status, "authorized");
            let account = reply.account.unwrap();
            assert_eq!(account.login, "alice");
            assert_eq!(account.scopes, ["repo"]);
            assert_eq!(accounts, [account]);
        } else {
            assert_eq!(result.unwrap_err(), "locked");
            assert!(accounts.is_empty());
        }
        assert_eq!(
            store
                .pending_github_token_deletions()
                .await
                .unwrap()
                .is_empty(),
            success
        );
    }
}

#[tokio::test]
async fn pending_and_slow_down_reuse_the_original_authorization_until_denial() {
    let dir = tempfile::tempdir().unwrap();
    let state = GitHubState::new(dir.path());
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let id = begin(&state, "original").await;
    for (outcome, expected) in [
        (OAuthPollOutcome::Pending, status("pending")),
        (
            OAuthPollOutcome::SlowDown { interval: Some(15) },
            GitHubOAuthPollResponse {
                interval: Some(15),
                ..status("slow_down")
            },
        ),
        (OAuthPollOutcome::Denied, status("denied")),
    ] {
        let actual = poll(
            &state,
            &store,
            id,
            async |host, client, code| {
                assert_eq!((host, client, code), ("github.com", "client", "original"));
                Ok(outcome)
            },
            async |_, _| panic!("not authorized"),
            async |_, _| panic!("not authorized"),
        )
        .await
        .unwrap();
        assert_eq!(actual, expected);
    }
    assert_eq!(state.oauth.cancel(id).await.unwrap(), status("denied"));
    assert_eq!(
        state.oauth.cancel(Uuid::new_v4()).await.unwrap(),
        status("expired")
    );
}

#[tokio::test]
async fn committed_reset_retires_in_flight_device_requests_but_a_rollback_does_not() {
    let dir = tempfile::tempdir().unwrap();
    let state = GitHubState::new(dir.path());
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let id = begin(&state, "old").await;
    drop(state.lock_for_factory_reset().await);
    let starting = start(&state, "github.com", "client", std::future::pending());
    let polling = poll(
        &state,
        &store,
        id,
        async |_, _, _| std::future::pending().await,
        async |_, _| panic!("unexpected viewer"),
        async |_, _| panic!("unexpected credential write"),
    );
    tokio::pin!(starting, polling);
    assert!(futures_util::poll!(&mut starting).is_pending());
    assert!(futures_util::poll!(&mut polling).is_pending());
    let guard = state.lock_for_factory_reset().await;
    store.factory_reset().await.unwrap();
    drop(guard);
    state.prepare_pending_reset(&store).await.unwrap();
    assert!(starting.await.is_err());
    assert_eq!(polling.await.unwrap(), status("expired"));
    assert_eq!(state.oauth.cancel(id).await.unwrap(), status("expired"));
    assert_eq!(replay(&state, &store, id).await.unwrap(), status("expired"));
    let next = begin(&state, "new").await;
    assert_ne!(id, next);
    assert_eq!(state.oauth.cancel(next).await.unwrap(), status("cancelled"));
}

#[tokio::test]
async fn main_window_destruction_stops_pending_starts_and_viewer_lookups() {
    let dir = tempfile::tempdir().unwrap();
    let state = GitHubState::new(dir.path());
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let id = begin(&state, "waiting-for-viewer").await;
    let idle = begin(&state, "idle").await;
    let entered = Notify::new();
    let release = Notify::new();
    let starting = start(&state, "github.com", "client", std::future::pending());
    let polling = poll(
        &state,
        &store,
        id,
        async |_, _, _| Ok(authorized()),
        async |_, _| {
            entered.notify_one();
            release.notified().await;
            Ok(alice())
        },
        async |_, _| panic!("a closed window must not write a credential"),
    );
    tokio::pin!(starting, polling);
    assert!(futures_util::poll!(&mut starting).is_pending());
    tokio::select! {
        () = entered.notified() => {}
        _ = &mut polling => panic!("expected a blocked viewer lookup"),
    }
    // Destruction and exit can both fire, even while a reset owns the write lock.
    let exclusive = state.lock_for_factory_reset().await;
    state.cancel_pending_device_sign_ins();
    state.cancel_pending_device_sign_ins();
    release.notify_one();
    assert!(starting.await.is_err());
    assert_eq!(polling.await.unwrap(), status("expired"));
    assert_eq!(replay(&state, &store, id).await.unwrap(), status("expired"));
    assert_eq!(
        replay(&state, &store, idle).await.unwrap(),
        status("expired")
    );
    assert!(
        store
            .pending_github_token_deletions()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(state.list_accounts().await.unwrap().is_empty());
    store.factory_reset().await.unwrap();
    drop(exclusive);
    state.prepare_pending_reset(&store).await.unwrap();
    assert!(
        start(&state, "github.com", "client", async {
            panic!("a retired window must not contact GitHub")
        })
        .await
        .is_err()
    );
}

#[tokio::test]
async fn destruction_as_device_code_arrives_cannot_register_a_new_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let state = GitHubState::new(dir.path());
    let result = start(&state, "github.com", "client", async {
        state.cancel_pending_device_sign_ins();
        Ok(device("retired"))
    })
    .await;
    assert!(result.is_err());
    assert!(state.oauth.registry().attempts.is_empty());
}

#[tokio::test]
async fn exit_during_persistence_preserves_the_committed_login_result() {
    let dir = tempfile::tempdir().unwrap();
    let state = GitHubState::new(dir.path());
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let id = begin(&state, "committing").await;
    let result = poll(
        &state,
        &store,
        id,
        async |_, _, _| Ok(authorized()),
        async |_, _| Ok(alice()),
        async |_, _| {
            // The phase and account locks are held by this same task.
            state.cancel_pending_device_sign_ins();
            tokio::task::yield_now().await;
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(result.status, "authorized");
    assert_eq!(state.oauth.cancel(id).await.unwrap(), result);
    assert_eq!(replay(&state, &store, id).await.unwrap(), result);
    assert_eq!(
        state.list_accounts().await.unwrap(),
        [result.account.unwrap()]
    );
}

#[tokio::test]
async fn idle_expiry_releases_the_device_code_without_another_poll() {
    let attempts = Attempts::default();
    let device = Arc::new(Device {
        host: "github.com".to_owned(),
        client_id: "client".to_owned(),
        code: Zeroizing::new("expired".to_owned()),
    });
    let weak = Arc::downgrade(&device);
    let attempt = Arc::new(Attempt {
        deadline: Instant::now(),
        stop: CancellationToken::new(),
        polling: Mutex::new(()),
        phase: Mutex::new(Phase::Waiting(device)),
    });
    let id = Uuid::new_v4();
    attempts
        .registry()
        .attempts
        .insert(id, Arc::clone(&attempt));
    attempts.retire_after_expiry(id, &attempt);
    tokio::time::timeout(Duration::from_secs(1), attempt.stop.cancelled())
        .await
        .unwrap();
    assert!(weak.upgrade().is_none());
    assert_eq!(attempts.cancel(id).await.unwrap(), status("expired"));
}
