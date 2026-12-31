//! Read-through cache for the desktop page and pending count. Decisions,
//! history and relationship validation never consume a cached workspace.
use super::{
    LocalSnapshotStore, PageWindow, Result, ReviewItem, ReviewPage, ReviewQuery, ReviewSummary,
    ReviewWorkspace, RiskLevel, Uuid, page_workspace, project_workspace, review_order, workspace,
};
use sqlx::SqliteConnection;
use std::sync::{Arc, Mutex};

#[cfg(test)]
#[path = "cache_tests.rs"]
mod tests;

// Each store retains at most one source. Limit both owned bytes and row count.
// Keep definitions as compact JSON, not trees of separately allocated Values.
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_ROWS: usize = 16_384;

pub(crate) async fn initialize_connection(conn: &mut SqliteConnection) -> sqlx::Result<()> {
    // data_version is comparable only on one physical connection. A replacement
    // in the same SQLx pool must not inherit its predecessor's generation.
    sqlx::query("CREATE TEMP TABLE review_connection AS SELECT randomblob(16) AS token")
        .execute(conn)
        .await?;
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Stamp {
    source: Uuid,
    connection: Uuid,
    local_changes: i64,
    external_changes: i64,
    schema_version: i64,
    has_relationships: bool,
}

async fn stamp(conn: &mut SqliteConnection, source: Uuid) -> Result<Stamp> {
    // Reading main.logical_relationships pins the main database snapshot.
    // total_changes includes rolled-back changes (a conservative miss).
    let (has_relationships, connection, local_changes, external_changes, schema_version) =
        sqlx::query_as(
            "SELECT EXISTS(SELECT 1 FROM main.logical_relationships WHERE source_id=?),
                    token, total_changes(), data_version, schema_version
             FROM temp.review_connection, pragma_data_version, pragma_schema_version",
        )
        .bind(source.to_string())
        .fetch_one(conn)
        .await?;
    Ok(Stamp {
        source,
        connection,
        local_changes,
        external_changes,
        schema_version,
        has_relationships,
    })
}

struct Entry {
    stamp: Stamp,
    summary: ReviewSummary,
    index: Option<PageIndex>,
}

#[derive(Clone, Default)]
pub(crate) struct ReviewCache(Arc<Mutex<Option<Arc<Entry>>>>);

impl std::fmt::Debug for ReviewCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ReviewCache")
    }
}

impl ReviewCache {
    fn candidate(&self, source: Uuid) -> Option<Arc<Entry>> {
        let entry = self.0.lock().ok()?;
        entry.as_ref().filter(|e| e.stamp.source == source).cloned()
    }

    fn put(&self, entry: Entry) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Some(Arc::new(entry));
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = None;
        }
    }
}

struct PageIndex {
    header: ReviewPage,
    rows: Box<[Row]>,
}

struct Row {
    structure: bool,
    risk: Option<RiskLevel>,
    status: Box<str>,
    key: Box<str>,
    search: Box<str>,
    payload: Box<[u8]>,
}

impl PageIndex {
    fn pack(items: &mut [ReviewItem]) -> Result<Option<Box<[Row]>>> {
        if items.len() > MAX_ROWS {
            return Ok(None);
        }
        items.sort_by(review_order);
        let mut rows = Vec::with_capacity(items.len());
        let mut bytes = items.len() * std::mem::size_of::<Row>();
        for item in items {
            let search = format!("{} {}", item.title, item.kind).to_lowercase();
            let payload = serde_json::to_vec(item)?;
            bytes += search.len() + payload.len() + item.key.len() + item.status.len();
            if bytes > MAX_BYTES {
                return Ok(None);
            }
            rows.push(Row {
                structure: item.kind == "structure",
                risk: item.risk,
                status: item.status.as_str().into(),
                key: item.key.as_str().into(),
                search: search.into_boxed_str(),
                payload: payload.into_boxed_slice(),
            });
        }
        Ok(Some(rows.into_boxed_slice()))
    }

    fn page(&self, query: &ReviewQuery) -> Result<ReviewPage> {
        let window = PageWindow::new(&self.header.workspace, query)?;
        let mut page = self.header.clone();
        let mut total = 0;
        for row in &self.rows {
            if query.matches_item(row.structure, row.risk, &row.status, &row.key)
                && (window.search.is_empty() || row.search.contains(&window.search))
            {
                if total >= window.offset && page.workspace.items.len() < window.limit {
                    page.workspace
                        .items
                        .push(serde_json::from_slice(&row.payload)?);
                }
                total += 1;
            }
        }
        window.finish(page, total)
    }
}

fn summary(current: &ReviewWorkspace) -> ReviewSummary {
    ReviewSummary {
        target: current.target,
        pending_count: if current.initialized {
            super::pending_items(&current.items)
        } else {
            0
        },
    }
}

impl LocalSnapshotStore {
    // This single SELECT is the read transaction for a hit. Its statement
    // snapshot includes the relationship guard and all invalidation counters.
    // Never reuse a miss stamp across the subsequent projection transaction.
    async fn cached_review(&self, source: Uuid) -> Result<Option<Arc<Entry>>> {
        let Some(entry) = self.review_cache.candidate(source) else {
            return Ok(None);
        };
        let mut conn = self.pool.acquire().await?;
        let current = stamp(&mut conn, source).await?;
        Ok((entry.stamp == current).then_some(entry))
    }

    pub(super) async fn read_review_summary(&self, source: Uuid) -> Result<ReviewSummary> {
        if let Some(entry) = self.cached_review(source).await? {
            return Ok(entry.summary.clone());
        }
        let mut tx = self.pool.begin().await?;
        // A summary can observe a potential new round, but never starts it.
        // Its transient revision must not become a navigable page.
        let version = stamp(&mut tx, source).await?;
        let current = project_workspace(&mut tx, source, false).await?;
        let stamp = stamp(&mut tx, source).await?;
        tx.commit().await?;
        let summary = summary(&current);
        if version == stamp {
            self.review_cache.put(Entry {
                stamp,
                summary: summary.clone(),
                index: None,
            });
        }
        Ok(summary)
    }

    /// Returns a bounded page, or `None` to require the caller's existing
    /// relationship validation and full read. History always takes that path.
    /// # Errors
    /// Rejects invalid queries, expired cursors and unavailable evidence.
    pub async fn change_review_page_without_relationships(
        &self,
        source: Uuid,
        query: &ReviewQuery,
    ) -> Result<Option<ReviewPage>> {
        query.validate()?;
        if query.view.as_deref() == Some("events") {
            return Ok(None);
        }
        if let Some(entry) = self.cached_review(source).await?
            && let Some(index) = &entry.index
        {
            return index.page(query).map(Some);
        }
        let mut tx = self.pool.begin().await?;
        let version = stamp(&mut tx, source).await?;
        if version.has_relationships {
            tx.commit().await?;
            return Ok(None);
        }
        let mut current = workspace(&mut tx, source).await?;
        let stamp = stamp(&mut tx, source).await?;
        tx.commit().await?;
        if version != stamp {
            // A projection that wrote a round or knowledge state may have
            // triggered more changes. Cache only a subsequent stable read.
            return page_workspace(current, query).map(Some);
        }
        let Some(rows) = PageIndex::pack(&mut current.items)? else {
            self.review_cache.clear();
            return page_workspace(current, query).map(Some);
        };
        let summary = summary(&current);
        let mut header = ReviewPage::full(current);
        header.workspace.items = Vec::new();
        header.workspace.events = Vec::new();
        let index = PageIndex { header, rows };
        let page = index.page(query)?;
        self.review_cache.put(Entry {
            stamp,
            summary,
            index: Some(index),
        });
        Ok(Some(page))
    }
}
