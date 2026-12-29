use super::*;
use axum::{Json, Router, routing::get};
use schema_model::{
    DataSourceProfile, DatabaseInfo, DatabaseSnapshot, DatabaseType, ObjectKey, SslMode,
};
use semantic_model::{
    CanvasLayout, CanvasPosition, CanvasViewport, DomainGroup, ObjectAnnotation, SavedView,
};
use serde_json::json;
use settings_model::DataSourceSettings;
use std::sync::{Arc, Mutex};

async fn fixture() -> (LocalSnapshotStore, SyncProjectInput) {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let source = Uuid::new_v4();
    let project = Uuid::new_v4();
    let now = Utc::now();
    store
        .save_data_source(&DataSourceProfile {
            id: source,
            display_name: "fixture".into(),
            database: "sample".into(),
            host: "fixture.invalid".into(),
            port: 5432,
            username: "sample".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Require,
            created_at: now,
            updated_at: now,
            security: schema_model::ConnectionSecurity::default(),
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock: false,
        })
        .await
        .unwrap();
    let snapshot = DatabaseSnapshot::new(
        source,
        DatabaseInfo {
            name: "fixture".into(),
            database_type: DatabaseType::PostgreSql,
            version: "17".into(),
        },
        Vec::new(),
    );
    store.save_snapshot(&snapshot).await.unwrap();
    let mut settings = DataSourceSettings::defaults_for(source);
    let input = SyncProjectInput {
        source_id: source,
        project_id: project,
        base_version: 0,
        access_token: String::new(),
        api_url: "https://fixture.invalid".into(),
    };
    settings.cloud.enabled = true;
    settings.cloud.endpoint.clone_from(&input.api_url);
    settings.cloud.project_id = project.to_string();
    settings.cloud.conflict_strategy = ConflictStrategy::KeepRemote;
    store.save_data_source_settings(&settings).await.unwrap();
    (store, input)
}

fn view(source: Uuid) -> SavedView {
    SavedView {
        source_id: source,
        id: Uuid::new_v4(),
        name: "Orders".into(),
        root_table_keys: vec![ObjectKey::table("public", "orders")],
        relationship_depth: 1,
        updated_at: Utc::now(),
    }
}

async fn queue(store: &LocalSnapshotStore, source: Uuid, kind: &str) -> Uuid {
    let id = Uuid::new_v4();
    store
        .enqueue_sync(&SyncQueueItem {
            id,
            source_id: source,
            event_kind: kind.into(),
            idempotency_key: id.to_string(),
            payload: json!({}),
            base_version: 0,
            attempts: 0,
            state: "pending".into(),
            created_at: Utc::now().to_rfc3339(),
        })
        .await
        .unwrap();
    id
}

fn envelope(mut bundle: CloudSyncBundle, version: i64) -> CloudBundleEnvelope {
    bundle.base_version = version - 1;
    bundle.fingerprint = cloud_bundle_fingerprint(&bundle).unwrap();
    CloudBundleEnvelope { version, bundle }
}

#[tokio::test]
async fn only_personal_opt_in_can_publish_default_positions_and_viewport_always_stays_local() {
    let (store, input) = fixture().await;
    let layout = CanvasLayout {
        source_id: input.source_id,
        view_id: None,
        positions: BTreeMap::from([(
            "orders".into(),
            CanvasPosition {
                x: 37.,
                y: 81.,
                width: Some(99.),
                height: Some(77.),
                pinned: true,
            },
        )]),
        viewport: Some(CanvasViewport {
            x: 1.,
            y: 2.,
            zoom: 1.5,
        }),
        updated_at: Utc::now(),
    };
    store.save_layout(&layout).await.unwrap();
    let mut settings = store
        .get_data_source_settings(input.source_id)
        .await
        .unwrap();
    for shared in [true, false] {
        for personal in [false, true] {
            settings.cloud.sync_shared_layouts = shared;
            settings.cloud.sync_personal_layouts = personal;
            store.save_data_source_settings(&settings).await.unwrap();
            let batch = Batch::capture(&store, &input).await.unwrap();
            let wire = serde_json::to_value(&batch.local).unwrap();
            if personal {
                assert_eq!(
                    wire["layout"]["positions"]["orders"],
                    json!({"x":37.,"y":81.,"width":99.,"height":77.,"pinned":true})
                );
                assert!(wire["layout"].get("viewport").is_none());
            } else {
                assert!(wire["layout"].is_null());
                assert!(!wire.to_string().contains("pinned"));
            }
        }
    }
}

#[tokio::test]
async fn only_complete_enabled_view_collections_delete_missing_views_on_next_sync() {
    for (enabled, complete) in [
        (true, Some(true)),
        (true, None),
        (true, Some(false)),
        (false, Some(true)),
    ] {
        let (store, input) = fixture().await;
        let source = input.source_id;
        let mut settings = store.get_data_source_settings(source).await.unwrap();
        settings.cloud.sync_saved_views = enabled;
        store.save_data_source_settings(&settings).await.unwrap();
        let ours = view(source);
        let other = view(Uuid::new_v4());
        store.save_view(&ours).await.unwrap();
        store.save_view(&other).await.unwrap();
        queue(&store, source, "view.save").await;
        let batch = Batch::capture(&store, &input).await.unwrap();
        let mut remote = batch.local.clone();
        remote.saved_views.clear();
        remote.collections = complete.map(|saved_views| settings_model::CloudCollections {
            saved_views,
            ..Default::default()
        });
        let remote = envelope(remote, 4);
        batch
            .finish(&store, remote_receipt(&remote), Some(&remote.bundle))
            .await
            .unwrap();
        let removed = enabled && complete == Some(true);
        assert_eq!(store.list_views(source).await.unwrap().is_empty(), removed);
        assert_eq!(
            store.list_views(other.source_id).await.unwrap(),
            vec![other]
        );
        let updated = store.get_data_source_settings(source).await.unwrap();
        assert_eq!(updated.cloud.base_version, 4);
        let next = build_cloud_bundle(&store, &input, &updated.cloud)
            .await
            .unwrap();
        assert_eq!(next.saved_views.is_empty(), !enabled || removed);
        assert_eq!(store.pending_sync().await.unwrap().is_empty(), enabled);
    }
}

#[tokio::test]
async fn foreign_view_collision_and_late_editor_leave_batch_and_version_intact() {
    let (store, input) = fixture().await;
    let source = input.source_id;
    let ours = view(source);
    let other = view(Uuid::new_v4());
    store.save_view(&ours).await.unwrap();
    store.save_view(&other).await.unwrap();
    queue(&store, source, "view.save").await;
    let batch = Batch::capture(&store, &input).await.unwrap();
    let mut incoming = batch.local.clone();
    incoming.saved_views = vec![SavedView {
        source_id: source,
        ..other.clone()
    }];
    let remote = envelope(incoming, 2);
    // DELETE succeeds, then the INSERT conflicts with a different owner's ID.
    assert!(
        batch
            .finish(&store, remote_receipt(&remote), Some(&remote.bundle))
            .await
            .is_err()
    );
    assert_eq!(store.list_views(source).await.unwrap(), vec![ours]);
    assert_eq!(
        store.list_views(other.source_id).await.unwrap(),
        vec![other]
    );
    let later = view(source);
    store.save_view(&later).await.unwrap();
    let mut clean = batch.local.clone();
    clean.saved_views.clear();
    assert!(
        batch
            .finish(&store, remote_receipt(&remote), Some(&clean))
            .await
            .is_err()
    );
    assert!(store.list_views(source).await.unwrap().contains(&later));
    assert_eq!(store.pending_sync().await.unwrap().len(), 1);
    assert_eq!(
        store
            .get_data_source_settings(source)
            .await
            .unwrap()
            .cloud
            .base_version,
        0
    );
}

async fn conflict_fixture() -> (
    LocalSnapshotStore,
    SyncProjectInput,
    Batch,
    CloudBundleEnvelope,
) {
    let (store, input) = fixture().await;
    let source = input.source_id;
    store
        .save_annotation(&ObjectAnnotation {
            source_id: source,
            object_key: ObjectKey::table("public", "orders"),
            description: Some("local note".into()),
            tags: vec![],
            owner: None,
            is_core: false,
            updated_at: Utc::now(),
        })
        .await
        .unwrap();
    store
        .save_domain_group(&DomainGroup {
            id: Uuid::new_v4(),
            source_id: source,
            name: "local domain".into(),
            description: None,
            color: "#333".into(),
            table_keys: vec![],
            updated_at: Utc::now(),
        })
        .await
        .unwrap();
    queue(&store, source, "annotation.save").await;
    queue(&store, source, "domain.save").await;
    let batch = Batch::capture(&store, &input).await.unwrap();
    let mut remote = batch.local.clone();
    remote.annotations[0].description = Some("remote note".into());
    remote.domain_groups[0].name = "remote domain".into();
    (store, input, batch, envelope(remote, 3))
}

struct Server {
    remote: Arc<Mutex<CloudBundleEnvelope>>,
    puts: Arc<Mutex<Vec<CloudSyncBundle>>>,
    task: tokio::task::JoinHandle<()>,
    http: Transport<'static>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn server(initial: CloudBundleEnvelope) -> Server {
    serve(initial, false).await
}

async fn serve(initial: CloudBundleEnvelope, conflict_again: bool) -> Server {
    let remote = Arc::new(Mutex::new(initial));
    let puts = Arc::new(Mutex::new(Vec::new()));
    let reader = remote.clone();
    let writer = remote.clone();
    let requests = puts.clone();
    let route = get(move || async move {
        let current = reader.lock().unwrap();
        Json(json!({"version":current.version,"bundle":current.bundle}))
    }).put(move |Json(bundle):Json<CloudSyncBundle>| async move {
        let mut current = writer.lock().unwrap();
        requests.lock().unwrap().push(bundle.clone());
        if conflict_again && current.version == bundle.base_version {
            current.version += 1;
            current.bundle.domain_groups[0].name = "newer".into();
            current.bundle.fingerprint = cloud_bundle_fingerprint(&current.bundle).unwrap();
        }
        if bundle.base_version != current.version {
            return Err(StatusCode::CONFLICT);
        }
        assert_eq!(bundle.fingerprint, cloud_bundle_fingerprint(&bundle).unwrap());
        let version = current.version + 1;
        *current = envelope(bundle, version);
        Ok(Json(json!({"version":version,"fingerprint":current.bundle.fingerprint,"deduplicated":false})))
    });
    let app = Router::new().route("/bundle", route);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint =
        Url::parse(&format!("http://{}/bundle", listener.local_addr().unwrap())).unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Server {
        remote,
        puts,
        task,
        http: Transport {
            client: Client::builder().no_proxy().build().unwrap(),
            endpoint,
            token: "fixture",
        },
    }
}

fn answer(review: Review) -> Resolution {
    assert_eq!(review.items.len(), 2);
    Resolution {
        token: review.token,
        other: Side::Remote,
        choices: review
            .items
            .into_iter()
            .map(|d| {
                let side = if d.kind == "annotation" {
                    Side::Local
                } else {
                    Side::Remote
                };
                (d.key, side)
            })
            .collect(),
    }
}

#[tokio::test]
async fn explicit_per_item_review_updates_both_sides_and_finishes_only_the_reviewed_batch() {
    let (store, input, batch, remote) = conflict_fixture().await;
    let server = server(remote).await;
    let Outcome::Review { review } = synchronize(&store, &batch, &server.http, None)
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(review.version, 3);
    assert_eq!(
        review.items[0].local.as_ref().unwrap()["description"],
        "local note"
    );
    assert_eq!(
        review.items[0].remote.as_ref().unwrap()["description"],
        "remote note"
    );
    assert!(
        store
            .pending_sync()
            .await
            .unwrap()
            .iter()
            .all(|q| q.state == "conflict")
    );
    let mut answer = answer(review);
    let retry = Batch::capture(&store, &input).await.unwrap();
    let choices = std::mem::take(&mut answer.choices);
    assert!(matches!(
        synchronize(&store, &retry, &server.http, Some(&answer))
            .await
            .unwrap(),
        Outcome::Review { .. }
    ));
    assert_eq!(server.puts.lock().unwrap().len(), 1);
    answer.choices = choices;
    let later = queue(&store, input.source_id, "domain.save").await;
    let Outcome::Complete(receipt) = synchronize(&store, &retry, &server.http, Some(&answer))
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!((receipt.version, receipt.uploaded_events), (4, 2));
    let pending = store.pending_sync().await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, later);
    assert_eq!(
        store.list_domain_groups(input.source_id).await.unwrap()[0].name,
        "remote domain"
    );
    assert_eq!(
        store.list_annotations(input.source_id).await.unwrap(),
        batch.local.annotations
    );
    assert_eq!(
        store
            .get_data_source_settings(input.source_id)
            .await
            .unwrap()
            .cloud
            .base_version,
        4
    );
    let puts = server.puts.lock().unwrap();
    assert_eq!(puts.len(), 2);
    assert_eq!(puts[1].base_version, 3);
    assert_eq!(puts[1].annotations, batch.local.annotations);
    assert_eq!(puts[1].domain_groups[0].name, "remote domain");
}

#[tokio::test]
async fn later_local_edits_and_newer_remote_versions_require_fresh_decisions() {
    let (store, input, batch, mut remote) = conflict_fixture().await;
    let original = answer(batch.review(&remote).unwrap());
    remote.version += 1;
    let server = server(remote).await;
    let Outcome::Review { review } = synchronize(&store, &batch, &server.http, Some(&original))
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(review.version, 4);
    let old = answer(review);
    let mut edited = batch.local.annotations[0].clone();
    edited.description = Some("latest".into());
    store.save_annotation(&edited).await.unwrap();
    let next = Batch::capture(&store, &input).await.unwrap();
    assert!(matches!(
        synchronize(&store, &next, &server.http, Some(&old))
            .await
            .unwrap(),
        Outcome::Review { .. }
    ));
    assert!(server.puts.lock().unwrap().is_empty());
    assert_eq!(server.remote.lock().unwrap().version, 4);
    assert_eq!(store.pending_sync().await.unwrap().len(), 2);
    assert_eq!(
        store
            .get_data_source_settings(input.source_id)
            .await
            .unwrap()
            .cloud
            .base_version,
        0
    );
}

#[tokio::test]
async fn lost_receipt_reconciles_only_an_identical_bundle_without_an_extra_publish() {
    let (store, input, batch, _) = conflict_fixture().await;
    let server = server(envelope(batch.local.clone(), 1)).await;
    let Outcome::Complete(receipt) = synchronize(&store, &batch, &server.http, None)
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(receipt.version, 1);
    assert!(receipt.deduplicated);
    assert_eq!(server.puts.lock().unwrap().len(), 1);
    assert!(store.pending_sync().await.unwrap().is_empty());
    assert_eq!(
        store
            .get_data_source_settings(input.source_id)
            .await
            .unwrap()
            .cloud
            .base_version,
        1
    );
}

#[tokio::test]
async fn another_conflict_during_confirm_does_not_ack_or_apply_the_obsolete_review() {
    let (store, input, batch, remote) = conflict_fixture().await;
    let answer = answer(batch.review(&remote).unwrap());
    let server = serve(remote, true).await;
    let Outcome::Review { review } = synchronize(&store, &batch, &server.http, Some(&answer))
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_ne!(review.token, answer.token);
    assert_eq!(review.version, 4);
    assert_eq!(review.items[1].remote.as_ref().unwrap()["name"], "newer");
    assert_eq!(
        store.list_domain_groups(input.source_id).await.unwrap()[0].name,
        "local domain"
    );
    assert_eq!(store.pending_sync().await.unwrap().len(), 2);
    assert_eq!(
        store
            .get_data_source_settings(input.source_id)
            .await
            .unwrap()
            .cloud
            .base_version,
        0
    );
    assert_eq!(server.puts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn lost_receipt_with_server_retained_views_still_checks_every_published_field() {
    let (store, input, _, _) = conflict_fixture().await;
    let mut settings = store
        .get_data_source_settings(input.source_id)
        .await
        .unwrap();
    settings.cloud.sync_saved_views = false;
    store.save_data_source_settings(&settings).await.unwrap();
    let batch = Batch::capture(&store, &input).await.unwrap();
    let mut retained = batch.local.clone();
    retained.layout = Some(CanvasLayout {
        source_id: input.source_id,
        view_id: None,
        positions: BTreeMap::new(),
        viewport: None,
        updated_at: Utc::now(),
    });
    retained.saved_views.push(view(input.source_id));
    retained.collections.as_mut().unwrap().saved_views = true;
    let remote = envelope(retained, 2);
    let expanded = CloudSettings {
        sync_personal_layouts: true,
        ..batch.effective.clone()
    };
    assert!(!matches_upload(&batch.local, &remote.bundle, &expanded).unwrap());
    let mut different = remote.bundle.clone();
    different.annotations[0].owner = Some("changed".into());
    assert!(
        !matches_upload(
            &batch.local,
            &envelope(different, 3).bundle,
            &batch.effective
        )
        .unwrap()
    );
    let server = server(remote).await;
    let Outcome::Complete(receipt) = synchronize(&store, &batch, &server.http, None)
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(receipt.version, 2);
    assert!(store.list_views(input.source_id).await.unwrap().is_empty());
    assert!(store.pending_sync().await.unwrap().is_empty());
    assert_eq!(server.puts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn detached_change_sets_do_not_block_other_metadata_or_silently_claim_import() {
    for missing in [true, false] {
        let (store, input, batch, mut remote) = conflict_fixture().await;
        let snapshot = store
            .latest_snapshot(input.source_id)
            .await
            .unwrap()
            .unwrap();
        let mut change = schema_diff::diff_snapshots(&snapshot, &snapshot);
        if missing {
            change.after_snapshot_id = Uuid::new_v4();
        }
        remote.bundle.change_set = Some(change);
        let remote = envelope(remote.bundle, 3);
        let Outcome::Complete(receipt) = batch
            .finish(&store, remote_receipt(&remote), Some(&remote.bundle))
            .await
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(receipt.skipped_change_set, missing);
        assert_eq!(
            store
                .latest_change_set_for_source(input.source_id, None)
                .await
                .unwrap()
                .is_none(),
            missing
        );
        assert_eq!(
            store.list_domain_groups(input.source_id).await.unwrap()[0].name,
            "remote domain"
        );
        assert_eq!(
            store
                .get_data_source_settings(input.source_id)
                .await
                .unwrap()
                .cloud
                .base_version,
            3
        );
        assert!(store.pending_sync().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn stale_drafts_cannot_reuse_the_version_of_a_disabled_collection() {
    let (store, input) = fixture().await;
    let mut settings = store
        .get_data_source_settings(input.source_id)
        .await
        .unwrap();
    let current = CloudSettings {
        sync_saved_views: false,
        base_version: 6,
        last_success_at: Some("previous".into()),
        conflict_strategy: ConflictStrategy::KeepLocal,
        ..settings.cloud.clone()
    };
    let mut stale = CloudSettings {
        base_version: 1,
        last_success_at: None,
        ..current.clone()
    };
    rebase_settings(&mut stale, &current);
    assert_eq!(stale, current);
    for mut expanded in [
        CloudSettings {
            sync_saved_views: true,
            ..current.clone()
        },
        CloudSettings {
            project_id: Uuid::new_v4().to_string(),
            ..current.clone()
        },
        CloudSettings {
            endpoint: "https://another.invalid".into(),
            ..current.clone()
        },
    ] {
        rebase_settings(&mut expanded, &current);
        assert_eq!(expanded.base_version, 0);
        assert!(expanded.last_success_at.is_none());
    }
    settings.cloud.conflict_strategy = ConflictStrategy::KeepLocal;
    rebase_settings(&mut settings.cloud, &current);
    store.save_data_source_settings(&settings).await.unwrap();
    let batch = Batch::capture(&store, &input).await.unwrap();
    let mut remote = batch.local.clone();
    remote.saved_views.push(view(input.source_id));
    let server = server(envelope(remote, 6)).await;
    let Outcome::Review { review } = synchronize(&store, &batch, &server.http, None)
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(review.version, 6);
    assert_eq!(server.puts.lock().unwrap().len(), 1);
    let answer = Resolution {
        token: review.token,
        other: Side::Remote,
        choices: BTreeMap::new(),
    };
    let Outcome::Complete(receipt) = synchronize(&store, &batch, &server.http, Some(&answer))
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(receipt.version, 6);
    assert_eq!(store.list_views(input.source_id).await.unwrap().len(), 1);
    assert_eq!(server.puts.lock().unwrap().len(), 1);
}
