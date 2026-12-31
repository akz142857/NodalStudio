//! Paired in-process timings. Keep the pre-cache page and summary paths as
//! executable baselines. No timing threshold in CI: the full sample is printed.
use super::{
    LocalSnapshotStore, ReviewQuery, ReviewSummary, RiskLevel, Uuid, page_workspace, pending_items,
    project_workspace, tests::large_round,
};
use std::{future::Future, time::Instant};

async fn measure<T>(operation: impl Future<Output = T>) -> (T, u128) {
    let start = Instant::now();
    let result = operation.await;
    (result, start.elapsed().as_nanos())
}

async fn reference_summary(store: &LocalSnapshotStore, source: Uuid) -> ReviewSummary {
    let mut tx = store.pool.begin().await.unwrap();
    let full = project_workspace(&mut tx, source, false).await.unwrap();
    tx.commit().await.unwrap();
    ReviewSummary {
        target: full.target,
        pending_count: if full.initialized {
            pending_items(&full.items)
        } else {
            0
        },
    }
}

#[tokio::test]
#[ignore = "paired release-mode review timings, run explicitly with --ignored --nocapture"]
async fn paired_review_reads() {
    for mode in ["memory", "file"] {
        let path = std::env::temp_dir().join(format!("nodal-review-{}.sqlite3", Uuid::new_v4()));
        let store = if mode == "memory" {
            LocalSnapshotStore::open("sqlite::memory:").await
        } else {
            LocalSnapshotStore::open_path(&path).await
        }
        .unwrap();
        let (source, _) = large_round(&store, 2000).await;
        for sample in 0..40 {
            for name in ["page", "filter", "summary"] {
                store.review_cache.clear();
                let (base, cold, hot) = if name == "summary" {
                    let (expected, base) = measure(reference_summary(&store, source)).await;
                    let (first, cold) = measure(store.change_review_summary(source)).await;
                    let (repeat, hot) = measure(store.change_review_summary(source)).await;
                    assert_eq!(expected.pending_count, 8000);
                    for result in [first, repeat] {
                        let result = result.unwrap();
                        assert_eq!(result.target, expected.target);
                        assert_eq!(result.pending_count, expected.pending_count);
                    }
                    (base, cold, hot)
                } else {
                    let mut query = ReviewQuery {
                        view: Some("structure".into()),
                        limit: Some(50),
                        ..ReviewQuery::default()
                    };
                    let unfiltered = query.clone();
                    if name == "filter" {
                        query.status = Some("pending".into());
                        query.risk = Some(RiskLevel::Low);
                        query.search = Some(format!(" FIELD_{} ", sample % 4));
                    }
                    let (expected, base) = measure(async {
                        let full = store.change_review(source).await.unwrap();
                        page_workspace(full, &query).unwrap()
                    })
                    .await;
                    let (first, cold) =
                        measure(store.change_review_page_without_relationships(source, &query))
                            .await;
                    if name == "filter" {
                        // Seed the hot filter with an unfiltered page. No exact
                        // response from the cold run is available for replay.
                        store.review_cache.clear();
                        let warm = store
                            .change_review_page_without_relationships(source, &unfiltered)
                            .await
                            .unwrap()
                            .unwrap();
                        assert_eq!(warm.total, 8000);
                    }
                    let (repeat, hot) =
                        measure(store.change_review_page_without_relationships(source, &query))
                            .await;
                    assert_eq!(expected.total, if name == "page" { 8000 } else { 2000 });
                    assert_eq!(expected.workspace.items.len(), 50);
                    let expected = serde_json::to_value(expected).unwrap();
                    for result in [first, repeat] {
                        assert_eq!(
                            serde_json::to_value(result.unwrap().unwrap()).unwrap(),
                            expected
                        );
                    }
                    (base, cold, hot)
                };
                println!("review_ns,{mode},{sample},{name},{base},{cold},{hot}");
            }
        }
        store.close().await;
        if mode == "file" {
            std::fs::remove_file(path).unwrap();
        }
    }
}
