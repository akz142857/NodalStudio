//! Atomic application of Cloud metadata, source version and frozen queue acknowledgements.
use super::{
    BTreeSet, CanvasLayout, DatabaseSnapshot, DomainGroup, LocalSnapshotStore, LogicalRelationship,
    ObjectAnnotation, ProjectSettings, SavedView, SchemaChangeSet, SnapshotStoreError, Uuid,
};
use serde::{Deserialize, Serialize};
use settings_model::CloudSettings;
use sqlx::{Sqlite, Transaction};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncBundle {
    pub project_id: Uuid,
    pub source_id: Uuid,
    pub source_label: String,
    pub fingerprint: String,
    pub snapshot: Option<DatabaseSnapshot>,
    pub change_set: Option<SchemaChangeSet>,
    pub annotations: Vec<ObjectAnnotation>,
    pub domain_groups: Vec<DomainGroup>,
    pub saved_views: Vec<SavedView>,
    #[serde(default)]
    pub logical_relationships: Vec<LogicalRelationship>,
    pub layout: Option<CanvasLayout>,
    pub project_settings: Option<ProjectSettings>,
    pub base_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<settings_model::CloudCollections>,
}

/// A local batch was read with these settings. Apply only metadata that
/// participated in that batch, leaving private categories untouched.
pub struct CloudCommit<'a> {
    pub effective: &'a CloudSettings,
    pub expected: &'a CloudSettings,
    pub local: &'a CloudSyncBundle,
    pub incoming: Option<&'a CloudSyncBundle>,
}

pub struct CloudCommitReceipt {
    pub uploaded_events: usize,
    pub skipped_change_set: bool,
}

fn changed() -> SnapshotStoreError {
    SnapshotStoreError::ReviewConflict("Cloud data changed. Reload and review again.".into())
}

impl CloudSyncBundle {
    /// # Errors
    /// Rejects a mismatched project, source, nested owner, or duplicate identity.
    pub fn validate_target(&self, project: Uuid, source: Uuid) -> Result<(), SnapshotStoreError> {
        if self.project_id != project
            || self.source_id != source
            || self
                .snapshot
                .as_ref()
                .is_some_and(|s| s.source_id != source)
            || self
                .layout
                .as_ref()
                .is_some_and(|l| l.source_id != source || l.view_id.is_some())
            || self
                .project_settings
                .as_ref()
                .is_some_and(|s| s.project_id != project.to_string())
            || self.annotations.iter().any(|a| a.source_id != source)
            || self.domain_groups.iter().any(|g| g.source_id != source)
            || self.saved_views.iter().any(|v| v.source_id != source)
            || self
                .logical_relationships
                .iter()
                .any(|r| r.source_id != source)
            || self
                .annotations
                .iter()
                .map(|a| &a.object_key)
                .collect::<BTreeSet<_>>()
                .len()
                != self.annotations.len()
            || self
                .domain_groups
                .iter()
                .map(|g| g.id)
                .collect::<BTreeSet<_>>()
                .len()
                != self.domain_groups.len()
            || self
                .saved_views
                .iter()
                .map(|v| v.id)
                .collect::<BTreeSet<_>>()
                .len()
                != self.saved_views.len()
            || self
                .logical_relationships
                .iter()
                .map(|r| r.id)
                .collect::<BTreeSet<_>>()
                .len()
                != self.logical_relationships.len()
        {
            return Err(changed());
        }
        Ok(())
    }
}

// The desktop gate serializes most edits. Recheck under the SQLite lock as
// imports and other connections can still edit records during the HTTP call.
async fn verify_rows<T: serde::de::DeserializeOwned + Serialize>(
    tx: &mut Transaction<'_, Sqlite>,
    query: &'static str,
    source: Uuid,
    expected: &[T],
) -> Result<(), SnapshotStoreError> {
    let rows: Vec<String> = sqlx::query_scalar(query)
        .bind(source.to_string())
        .fetch_all(&mut **tx)
        .await?;
    let actual = rows
        .iter()
        .map(|s| serde_json::from_str::<T>(s).and_then(|v| serde_json::to_string(&v)))
        .collect::<Result<BTreeSet<_>, _>>()?;
    let expected = expected
        .iter()
        .map(serde_json::to_string)
        .collect::<Result<BTreeSet<_>, _>>()?;
    if actual != expected {
        return Err(changed());
    }
    Ok(())
}

impl CloudCommit<'_> {
    pub(super) async fn apply(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        source: Uuid,
        current: &CloudSettings,
    ) -> Result<bool, SnapshotStoreError> {
        if self.expected != current
            || self.local.source_id != source
            || self.local.project_id.to_string() != current.project_id
            || self.local.base_version != current.base_version
        {
            return Err(changed());
        }
        let Some(incoming) = self.incoming else {
            return Ok(false);
        };
        incoming.validate_target(self.local.project_id, source)?;
        let scoped = self.local.collections.unwrap_or_default();
        if scoped.saved_views {
            verify_rows(
                tx,
                "SELECT payload_json FROM saved_views WHERE source_id = ?",
                source,
                &self.local.saved_views,
            )
            .await?;
        }
        if scoped.annotations {
            verify_rows(
                tx,
                "SELECT payload_json FROM object_annotations WHERE source_id = ?",
                source,
                &self.local.annotations,
            )
            .await?;
            verify_rows(
                tx,
                "SELECT payload_json FROM logical_relationships WHERE source_id = ?",
                source,
                &self.local.logical_relationships,
            )
            .await?;
        }
        if scoped.domains {
            verify_rows(
                tx,
                "SELECT payload_json FROM domain_groups WHERE source_id = ?",
                source,
                &self.local.domain_groups,
            )
            .await?;
        }
        incoming.store_in(tx, scoped, self.effective).await
    }
}

impl CloudSyncBundle {
    async fn store_in(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        enabled: settings_model::CloudCollections,
        settings: &CloudSettings,
    ) -> Result<bool, SnapshotStoreError> {
        let source = self.source_id.to_string();
        let complete = self.collections.unwrap_or_default();
        if let Some(snapshot) = &self.snapshot
            && settings.sync_snapshots
        {
            LocalSnapshotStore::save_snapshot_in(tx, snapshot).await?;
        }
        // Cloud can publish a diff without its snapshots. It is not a
        // standalone artifact in the local schema, which requires both FKs.
        let mut skipped_change_set = false;
        if let Some(change) = &self.change_set
            && settings.sync_change_sets
        {
            skipped_change_set = !store_change(tx, change, &source).await?;
        }
        if enabled.saved_views {
            if complete.saved_views {
                // A view definition is synchronized, its per-device canvas is not.
                sqlx::query("DELETE FROM saved_views WHERE source_id = ?")
                    .bind(&source)
                    .execute(&mut **tx)
                    .await?;
            }
            for view in &self.saved_views {
                LocalSnapshotStore::save_view_in(tx, view).await?;
            }
        }
        if enabled.annotations {
            if complete.annotations {
                sqlx::query("DELETE FROM object_annotations WHERE source_id = ?")
                    .bind(&source)
                    .execute(&mut **tx)
                    .await?;
                sqlx::query("DELETE FROM logical_relationships WHERE source_id = ?")
                    .bind(&source)
                    .execute(&mut **tx)
                    .await?;
            }
            for annotation in &self.annotations {
                LocalSnapshotStore::save_annotation_in(tx, annotation).await?;
            }
            for relationship in &self.logical_relationships {
                LocalSnapshotStore::save_logical_relationship_in(tx, relationship).await?;
            }
        }
        if enabled.domains {
            if complete.domains {
                sqlx::query("DELETE FROM domain_groups WHERE source_id = ?")
                    .bind(&source)
                    .execute(&mut **tx)
                    .await?;
            }
            for group in &self.domain_groups {
                LocalSnapshotStore::save_domain_group_in(tx, group).await?;
            }
        }
        if let Some(layout) = &self.layout
            && settings.sync_personal_layouts
        {
            let previous: Option<String> = sqlx::query_scalar("SELECT payload_json FROM canvas_layouts WHERE source_id=? AND layout_key='default'")
                .bind(&source).fetch_optional(&mut **tx).await?;
            let mut layout = layout.clone();
            layout.viewport = previous
                .map(|s| serde_json::from_str::<CanvasLayout>(&s))
                .transpose()?
                .and_then(|l| l.viewport);
            LocalSnapshotStore::save_layout_in(tx, &layout).await?;
        }
        if let Some(settings) = &self.project_settings {
            LocalSnapshotStore::save_project_settings_in(tx, settings).await?;
        }
        Ok(skipped_change_set)
    }
}

async fn store_change(
    tx: &mut Transaction<'_, Sqlite>,
    change: &SchemaChangeSet,
    source: &str,
) -> Result<bool, SnapshotStoreError> {
    for snapshot_id in [change.before_snapshot_id, change.after_snapshot_id] {
        let owner: Option<String> =
            sqlx::query_scalar("SELECT source_id FROM schema_snapshots WHERE id=?")
                .bind(snapshot_id.to_string())
                .fetch_optional(&mut **tx)
                .await?;
        if owner.as_deref() != Some(source) {
            return Ok(false);
        }
    }
    let existing: Option<String> =
        sqlx::query_scalar("SELECT payload_json FROM schema_change_sets WHERE id=?")
            .bind(change.id.to_string())
            .fetch_optional(&mut **tx)
            .await?;
    if let Some(json) = existing {
        if serde_json::from_str::<SchemaChangeSet>(&json)? != *change {
            return Err(changed());
        }
    } else {
        LocalSnapshotStore::save_change_set_in(tx, change).await?;
    }
    Ok(true)
}

impl LocalSnapshotStore {
    /// Mark only IDs sent in this attempt, without reviving completed events.
    /// # Errors
    /// Returns an error if the status update cannot be committed.
    pub async fn mark_cloud_conflict(
        &self,
        source: Uuid,
        ids: &[Uuid],
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        for id in ids {
            sqlx::query("UPDATE sync_queue SET state='conflict', attempts=attempts+1 WHERE id=? AND source_id=? AND state IN ('pending','conflict')")
                .bind(id.to_string()).bind(source.to_string()).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
