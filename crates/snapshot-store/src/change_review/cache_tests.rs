use super::{
    LocalSnapshotStore, MAX_ROWS, PageIndex, ReviewPage, ReviewQuery, RiskLevel, Uuid, stamp,
};
use crate::change_review::{
    baseline_in, page_workspace,
    tests::{action, fixture, large_round, request, start_at},
};
use serde_json::json;

fn structure() -> ReviewQuery {
    ReviewQuery {
        view: Some("structure".into()),
        limit: Some(3),
        ..Default::default()
    }
}

async fn page(store: &LocalSnapshotStore, source: Uuid, query: &ReviewQuery) -> ReviewPage {
    store
        .change_review_page_without_relationships(source, query)
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn indexed_pages_match_authoritative_reads_and_stale_decisions_fail() {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let (source, _) = large_round(&store, 5).await;
    let mut q = structure();
    let full = store.change_review(source).await.unwrap();
    let first = page(&store, source, &q).await;
    let original = store.cached_review(source).await.unwrap().unwrap();
    loop {
        let expected = page_workspace(full.clone(), &q).unwrap();
        let actual = page(&store, source, &q).await;
        assert_eq!(json!(actual), json!(expected));
        if actual.next_cursor.is_none() {
            break;
        }
        q.cursor = actual.next_cursor;
    }
    assert!(std::sync::Arc::ptr_eq(
        &original,
        &store.cached_review(source).await.unwrap().unwrap()
    ));
    q.status = Some("pending".into());
    assert!(
        store
            .change_review_page_without_relationships(source, &q)
            .await
            .is_err()
    );
    let one = &first.workspace.items[0];
    let stale = request(&first.workspace, "seen", Some(one), "");
    let deferred = action(&store, &full, "defer", Some(one), "review with owner").await;
    assert!(store.apply_change_review(&stale).await.is_err());
    q.status = None;
    assert!(
        store
            .change_review_page_without_relationships(source, &q)
            .await
            .is_err()
    );
    let filtered = ReviewQuery {
        risk: Some(RiskLevel::Low),
        status: Some("deferred".into()),
        search: Some(" ORDERS_ ".into()),
        ..structure()
    };
    let actual = page(&store, source, &filtered).await;
    assert_eq!(
        json!(actual),
        json!(page_workspace(deferred.clone(), &filtered).unwrap())
    );
    assert_eq!(actual.total, 1);
    action(&store, &deferred, "seen", Some(one), "").await;
    assert_eq!(
        store
            .change_review_summary(source)
            .await
            .unwrap()
            .pending_count,
        19
    );
    assert_eq!(page(&store, source, &filtered).await.total, 0);
}

#[tokio::test]
async fn summaries_do_not_advance_rounds_and_pruning_invalidates_completed_pair() {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let source = Uuid::new_v4();
    let old = start_at(&store, &fixture(source, false)).await;
    let done = action(&store, &old, "complete", None, "").await;
    store
        .save_captured_snapshot(&fixture(source, true))
        .await
        .unwrap();
    for _ in 0..2 {
        assert_eq!(
            store
                .change_review_summary(source)
                .await
                .unwrap()
                .pending_count,
            1
        );
        let mut tx = store.pool.begin().await.unwrap();
        let base = baseline_in(&mut tx, source).await.unwrap().unwrap();
        assert!(base.completed);
        assert_eq!(Some(base.round), done.round_id);
        tx.commit().await.unwrap();
    }
    let current = page(&store, source, &structure()).await.workspace;
    assert_ne!(current.round_id, done.round_id);
    assert_eq!(
        current.revision,
        page(&store, source, &structure()).await.workspace.revision
    );
    let seen = action(&store, &current, "seen", Some(&current.items[0]), "").await;
    action(&store, &seen, "complete", None, "").await;
    let complete = page(&store, source, &structure()).await.workspace;
    assert!(complete.completed_comparison.is_some());
    store
        .prune_snapshots(source, Some(1), None, false)
        .await
        .unwrap();
    let pruned = page(&store, source, &structure()).await.workspace;
    assert!(pruned.completed_comparison.is_none());
    assert_ne!(complete.revision, pruned.revision);
}

#[tokio::test]
async fn external_wal_commits_rollback_reconnect_and_close_never_revive_old_evidence() {
    let path = std::env::temp_dir().join(format!("review-{}.sqlite3", Uuid::new_v4()));
    let store = LocalSnapshotStore::open_path(&path).await.unwrap();
    let writer = LocalSnapshotStore::open_path(&path).await.unwrap();
    let (source, _) = large_round(&store, 2).await;
    let original = page(&store, source, &structure()).await;
    let mut tx = store.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM change_review_receipts")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(store.cached_review(source).await.unwrap().is_none());
    assert_eq!(
        json!(page(&store, source, &structure()).await),
        json!(original)
    );
    let mut tx = store.pool.begin().await.unwrap();
    let before = stamp(&mut tx, source).await.unwrap();
    writer.record_review_capture_failure(source).await.unwrap();
    assert!(stamp(&mut tx, source).await.unwrap() == before);
    tx.commit().await.unwrap();
    let failed = page(&store, source, &structure()).await;
    assert!(failed.blocked_coverage);
    assert_eq!(failed.pending_count, 9);
    assert_ne!(failed.workspace.revision, original.workspace.revision);
    let expired = request(
        &original.workspace,
        "seen",
        Some(&original.workspace.items[0]),
        "",
    );
    assert!(store.apply_change_review(&expired).await.is_err());
    store.pool.acquire().await.unwrap().close().await.unwrap();
    assert!(store.cached_review(source).await.unwrap().is_none());
    assert_eq!(
        json!(page(&store, source, &structure()).await),
        json!(failed)
    );
    store.close().await;
    assert!(store.change_review_summary(source).await.is_err());
    writer.close().await;
    std::fs::remove_file(path).unwrap();
}

#[tokio::test]
async fn cache_is_scoped_to_store_and_source_and_never_skips_relationship_validation() {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let other = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let (source, _) = large_round(&store, 2).await;
    let (second, _) = large_round(&store, 3).await;
    let snapshot = fixture(source, false);
    other.save_captured_snapshot(&snapshot).await.unwrap();
    let first = page(&store, source, &structure()).await;
    assert_eq!(first.total, 8);
    assert_eq!(page(&store.clone(), second, &structure()).await.total, 12);
    assert_eq!(
        page(&other, source, &structure()).await.workspace.target,
        snapshot.id
    );
    let mut q = structure();
    q.cursor = first.next_cursor;
    assert!(
        store
            .change_review_page_without_relationships(second, &q)
            .await
            .is_err()
    );
    let history = ReviewQuery {
        view: Some("events".into()),
        ..Default::default()
    };
    assert!(
        store
            .change_review_page_without_relationships(source, &history)
            .await
            .unwrap()
            .is_none()
    );
    page(&store, source, &structure()).await;
    sqlx::query("INSERT INTO logical_relationships VALUES('x',?,'x','active','now','{}')")
        .bind(source.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(
        store
            .change_review_page_without_relationships(source, &structure())
            .await
            .unwrap()
            .is_none()
    );
    let mut oversized = vec![first.workspace.items[0].clone(); MAX_ROWS + 1];
    assert!(PageIndex::pack(&mut oversized).unwrap().is_none());
}

#[tokio::test]
async fn changed_profile_blocks_a_cached_round_and_a_semantic_write_refreshes_impact() {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let (source, _) = large_round(&store, 1).await;
    let first = page(&store, source, &structure()).await;
    assert_eq!(first.impact_count, 0);
    let annotation = semantic_model::ObjectAnnotation {
        source_id: source,
        object_key: schema_model::ObjectKey::table("app", "orders_0"),
        description: Some("Order placed by a partner.".into()),
        tags: vec![],
        owner: None,
        is_core: false,
        updated_at: chrono::Utc::now(),
    };
    store.save_annotation(&annotation).await.unwrap();
    let impact = page(&store, source, &ReviewQuery::default()).await;
    assert_eq!(impact.impact_count, 1);
    assert_eq!(impact.workspace.items[0].kind, "annotation");
    assert_ne!(first.workspace.revision, impact.workspace.revision);
    let profile = serde_json::from_value(json!({
        "id": source, "displayName": "other", "host": "db.example", "port": 5432,
        "database": "review_fixture", "username": "operator", "sslMode": "prefer",
        "createdAt": chrono::Utc::now(), "updatedAt": chrono::Utc::now()
    }))
    .unwrap();
    store.save_data_source(&profile).await.unwrap();
    let blocked = page(&store, source, &structure()).await;
    assert!(blocked.blocked_coverage);
    assert!(blocked.workspace.identity_changed);
    assert!(
        store
            .apply_change_review(&request(
                &blocked.workspace,
                "seen",
                Some(&blocked.workspace.items[0]),
                ""
            ))
            .await
            .is_err()
    );
}
