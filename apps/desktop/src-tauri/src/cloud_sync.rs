//! Source-scoped Cloud publication. A review is a description of a frozen
//! pair of bundles, never a client-supplied replacement metadata payload.
use std::collections::BTreeMap;

use chrono::Utc;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use settings_model::{CloudSettings, ConflictStrategy};
use sha2::{Digest, Sha256};
use snapshot_store::{LocalSnapshotStore, SyncQueueItem, cloud::CloudCommit};
use uuid::Uuid;

use crate::{
    CloudBundleEnvelope, CloudBundleReceipt, CloudSyncBundle, SyncProjectInput, SyncProjectResult,
    build_cloud_bundle, cloud_access_token, cloud_bundle_fingerprint, cloud_http_client,
    cloud_requires_sqlite_support, cloud_sync_endpoint, effective_settings, safe_store_error,
};

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Outcome {
    Complete(SyncProjectResult),
    Review { review: Review },
}

#[derive(Serialize)]
pub(super) struct Review {
    token: String,
    version: i64,
    items: Vec<Difference>,
}

#[derive(Serialize)]
struct Difference {
    key: String,
    kind: &'static str,
    label: String,
    local: Option<Value>,
    remote: Option<Value>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Side {
    Local,
    Remote,
}

#[derive(Deserialize)]
pub(super) struct Resolution {
    token: String,
    other: Side,
    choices: BTreeMap<String, Side>,
}

// A version acknowledged without a collection cannot authorize replacing
// that collection on a later upload. Do not trust receipts in stale UI drafts.
pub(crate) fn rebase_settings(next: &mut CloudSettings, current: &CloudSettings) {
    let changed_target = next.endpoint.trim_end_matches('/')
        != current.endpoint.trim_end_matches('/')
        || next.project_id != current.project_id
        || next.team_id != current.team_id;
    let expanded = (next.sync_saved_views && !current.sync_saved_views)
        || (next.sync_domains && !current.sync_domains)
        || (next.sync_semantics && !current.sync_semantics)
        || (next.sync_personal_layouts && !current.sync_personal_layouts)
        || (next.sync_snapshots && !current.sync_snapshots)
        || (next.sync_change_sets && !current.sync_change_sets);
    if changed_target || expanded {
        next.base_version = 0;
        next.last_success_at = None;
    } else {
        next.base_version = current.base_version;
        next.last_success_at.clone_from(&current.last_success_at);
    }
}

struct Batch {
    local: CloudSyncBundle,
    expected: CloudSettings,
    effective: CloudSettings,
    events: Vec<Uuid>,
    semantic_edits: bool,
}

fn included(item: &SyncQueueItem, cloud: &CloudSettings) -> bool {
    match item.event_kind.as_str() {
        "annotation.save" | "logical_relationship.save" | "logical_relationship.delete" => {
            cloud.sync_semantics
        }
        "domain.save" => cloud.sync_domains,
        "view.save" | "view.delete" => cloud.sync_saved_views,
        "layout.save" => cloud.sync_personal_layouts,
        "snapshot.capture" => cloud.sync_snapshots || cloud.sync_change_sets,
        "project.settings" => true,
        _ => false,
    }
}

impl Batch {
    async fn capture(store: &LocalSnapshotStore, input: &SyncProjectInput) -> Result<Self, String> {
        let expected = store
            .get_data_source_settings(input.source_id)
            .await
            .map_err(safe_store_error)?
            .cloud;
        let effective = effective_settings(store, Some(input.source_id)).await?;
        let cloud = effective.source.ok_or("Cloud settings unavailable.")?.cloud;
        if effective.app.privacy.offline_mode || !cloud.enabled {
            return Err("Cloud sync is disabled by Settings or completely offline mode.".into());
        }
        if cloud.endpoint.trim_end_matches('/') != input.api_url.trim_end_matches('/')
            || cloud.project_id != input.project_id.to_string()
            || cloud.base_version != input.base_version
            || expected.base_version != cloud.base_version
            || expected.project_id != cloud.project_id
            || expected.endpoint != cloud.endpoint
        {
            return Err("Cloud target does not match the saved Settings configuration.".into());
        }
        let mut events = Vec::new();
        let mut semantic_edits = false;
        for event in store.pending_sync().await.map_err(safe_store_error)? {
            if event.source_id == input.source_id && included(&event, &cloud) {
                semantic_edits |=
                    matches!(event.event_kind.as_str(), "annotation.save" | "domain.save");
                events.push(event.id);
            }
        }
        events.sort_unstable();
        let local = build_cloud_bundle(store, input, &cloud).await?;
        Ok(Self {
            local,
            expected,
            effective: cloud,
            events,
            semantic_edits,
        })
    }

    async fn finish(
        &self,
        store: &LocalSnapshotStore,
        receipt: CloudBundleReceipt,
        incoming: Option<&CloudSyncBundle>,
    ) -> Result<Outcome, String> {
        if receipt.version < self.local.base_version || receipt.fingerprint.is_empty() {
            return Err("Cloud returned an invalid sync receipt.".into());
        }
        let applied = store
            .commit_cloud_sync(
                self.local.source_id,
                &self.events,
                receipt.version,
                &Utc::now().to_rfc3339(),
                Some(CloudCommit {
                    expected: &self.expected,
                    effective: &self.effective,
                    local: &self.local,
                    incoming,
                }),
            )
            .await
            .map_err(safe_store_error)?;
        Ok(Outcome::Complete(SyncProjectResult {
            version: receipt.version,
            fingerprint: receipt.fingerprint,
            deduplicated: receipt.deduplicated,
            uploaded_events: applied.uploaded_events,
            skipped_change_set: applied.skipped_change_set,
        }))
    }

    fn review(&self, remote: &CloudBundleEnvelope) -> Result<Review, String> {
        let token = serde_json::to_vec(&(
            &self.expected,
            self.local.base_version,
            &self.local.fingerprint,
            &self.events,
            remote.version,
            &remote.bundle.fingerprint,
        ))
        .map_err(|_| "Cannot identify the Cloud review.")?;
        let scope = self.local.collections.unwrap_or_default();
        let theirs = remote.bundle.collections.unwrap_or_default();
        let mut items = Vec::new();
        if scope.annotations {
            differences(
                &mut items,
                "annotation",
                &self.local.annotations,
                &remote.bundle.annotations,
                theirs.annotations,
                |a| serde_json::to_string(&a.object_key).expect("object key"),
                |a| {
                    format!(
                        "{:?} · {}.{}",
                        a.object_key.kind, a.object_key.schema, a.object_key.name
                    )
                },
            )?;
        }
        if scope.domains {
            differences(
                &mut items,
                "domain",
                &self.local.domain_groups,
                &remote.bundle.domain_groups,
                theirs.domains,
                |g| g.id.to_string(),
                |g| g.name.clone(),
            )?;
        }
        Ok(Review {
            token: format!("{:x}", Sha256::digest(token)),
            version: remote.version,
            items,
        })
    }
}

fn visible<T: Serialize>(value: Option<&T>) -> Result<Option<Value>, String> {
    value
        .map(|item| {
            let mut json = serde_json::to_value(item)
                .map_err(|_| "Cannot display Cloud metadata.".to_owned())?;
            if let Some(object) = json.as_object_mut() {
                object.remove("sourceId");
            }
            Ok(json)
        })
        .transpose()
}

fn differences<T: Serialize + PartialEq>(
    out: &mut Vec<Difference>,
    kind: &'static str,
    local: &[T],
    remote: &[T],
    complete: bool,
    id: impl Fn(&T) -> String,
    label: impl Fn(&T) -> String,
) -> Result<(), String> {
    let mut pairs = BTreeMap::new();
    for row in local {
        pairs.insert(id(row), (Some(row), None));
    }
    for row in remote {
        pairs.entry(id(row)).or_default().1 = Some(row);
    }
    for (key, (ours, theirs)) in pairs {
        if ours == theirs || (!complete && theirs.is_none()) {
            continue;
        }
        let Some(row) = ours.or(theirs) else {
            continue;
        };
        out.push(Difference {
            key: format!("{kind}:{key}"),
            kind,
            label: label(row),
            local: visible(ours)?,
            remote: visible(theirs)?,
        });
    }
    Ok(())
}

// Missing legacy or excluded rows do not represent deletes. Preserve those
// rows on both sides of the next reviewed upload.
fn reconcile<T: Clone>(
    local: &[T],
    remote: &[T],
    complete: bool,
    choices: &BTreeMap<String, Side>,
    fallback: Side,
    key: impl Fn(&T) -> String,
) -> Vec<T> {
    let mut rows = BTreeMap::new();
    for row in local {
        rows.insert(key(row), (Some(row), None));
    }
    for row in remote {
        rows.entry(key(row)).or_default().1 = Some(row);
    }
    rows.into_iter()
        .filter_map(|(key, (ours, theirs))| {
            if choices.get(&key).copied().unwrap_or(fallback) == Side::Local
                || (!complete && theirs.is_none())
            {
                ours
            } else {
                theirs
            }
        })
        .cloned()
        .collect()
}

fn resolved(
    batch: &Batch,
    remote: &CloudBundleEnvelope,
    side: Side,
    choices: &BTreeMap<String, Side>,
) -> Result<CloudSyncBundle, String> {
    let local = &batch.local;
    let enabled = local.collections.unwrap_or_default();
    let other = &remote.bundle;
    let complete = other.collections.unwrap_or_default();
    let mut result = local.clone();
    if side == Side::Remote {
        if batch.effective.sync_snapshots {
            result.snapshot.clone_from(&other.snapshot);
        }
        if batch.effective.sync_change_sets {
            result.change_set.clone_from(&other.change_set);
        }
        result.project_settings.clone_from(&other.project_settings);
        if enabled.saved_views {
            result.saved_views = reconcile(
                &local.saved_views,
                &other.saved_views,
                complete.saved_views,
                &BTreeMap::new(),
                side,
                |v| v.id.to_string(),
            );
        }
        if enabled.annotations {
            result.logical_relationships = reconcile(
                &local.logical_relationships,
                &other.logical_relationships,
                complete.annotations,
                &BTreeMap::new(),
                side,
                |r| r.id.to_string(),
            );
        }
        if batch.effective.sync_personal_layouts {
            result.layout = other.layout.clone().map(|mut layout| {
                layout.viewport = None;
                layout
            });
        }
    }
    if enabled.annotations {
        result.annotations = reconcile(
            &local.annotations,
            &other.annotations,
            complete.annotations,
            choices,
            side,
            |a| {
                format!(
                    "annotation:{}",
                    serde_json::to_string(&a.object_key).expect("object key")
                )
            },
        );
    }
    if enabled.domains {
        result.domain_groups = reconcile(
            &local.domain_groups,
            &other.domain_groups,
            complete.domains,
            choices,
            side,
            |g| format!("domain:{}", g.id),
        );
    }
    result.base_version = remote.version;
    result.fingerprint = cloud_bundle_fingerprint(&result)?;
    Ok(result)
}

struct Transport<'a> {
    client: Client,
    endpoint: Url,
    token: &'a str,
}

impl Transport<'_> {
    async fn put(&self, bundle: &CloudSyncBundle) -> Result<Option<CloudBundleReceipt>, String> {
        let response = self
            .client
            .put(self.endpoint.clone())
            .bearer_auth(self.token)
            .json(bundle)
            .send()
            .await
            .map_err(|_| "Cloud API is unreachable; metadata remains queued locally.")?;
        if response.status() == StatusCode::CONFLICT {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(
                "Cloud rejected this metadata bundle. Check the server version and retry.".into(),
            );
        }
        let receipt = response
            .json::<CloudBundleReceipt>()
            .await
            .map_err(|_| "Cloud returned an invalid sync receipt.")?;
        if receipt.version < bundle.base_version {
            return Err("Invalid Cloud version.".into());
        }
        Ok(Some(receipt))
    }

    async fn get(&self, local: &CloudSyncBundle) -> Result<CloudBundleEnvelope, String> {
        let response = self
            .client
            .get(self.endpoint.clone())
            .bearer_auth(self.token)
            .send()
            .await
            .map_err(|_| "Cloud conflict details are unreachable.")?
            .error_for_status()
            .map_err(|_| "Cloud conflict details could not be loaded.")?;
        let remote = response
            .json::<CloudBundleEnvelope>()
            .await
            .map_err(|_| "Invalid Cloud conflict details.")?;
        remote
            .bundle
            .validate_target(local.project_id, local.source_id)
            .map_err(|_| "Remote data does not match this project and source.")?;
        if remote.version < local.base_version
            || remote.bundle.fingerprint != cloud_bundle_fingerprint(&remote.bundle)?
        {
            return Err("The remote version or fingerprint is invalid.".into());
        }
        Ok(remote)
    }
}

// The server preserves collections this device did not publish. Project
// its verified response back to the original scope for lost-receipt retries.
fn matches_upload(
    sent: &CloudSyncBundle,
    stored: &CloudSyncBundle,
    settings: &CloudSettings,
) -> Result<bool, String> {
    if stored.fingerprint == sent.fingerprint {
        return Ok(true);
    }
    let (Some(scope), Some(available)) = (sent.collections, stored.collections) else {
        return Ok(false);
    };
    if (scope.saved_views && !available.saved_views)
        || (scope.annotations && !available.annotations)
        || (scope.domains && !available.domains)
    {
        return Ok(false);
    }
    let mut projected = stored.clone();
    if !scope.saved_views {
        projected.saved_views.clear();
    }
    if !scope.annotations {
        projected.annotations.clear();
        projected.logical_relationships.clear();
    }
    if !scope.domains {
        projected.domain_groups.clear();
    }
    if !settings.sync_personal_layouts {
        projected.layout = None;
    }
    if !settings.sync_snapshots {
        projected.snapshot = None;
    }
    if !settings.sync_change_sets {
        projected.change_set = None;
    }
    projected.collections = Some(scope);
    Ok(cloud_bundle_fingerprint(&projected)? == sent.fingerprint)
}

fn remote_receipt(remote: &CloudBundleEnvelope) -> CloudBundleReceipt {
    CloudBundleReceipt {
        version: remote.version,
        fingerprint: remote.bundle.fingerprint.clone(),
        deduplicated: true,
    }
}

async fn synchronize(
    store: &LocalSnapshotStore,
    batch: &Batch,
    transport: &Transport<'_>,
    resolution: Option<&Resolution>,
) -> Result<Outcome, String> {
    // Never perform an unconditional first PUT when the UI is confirming a
    // review. Re-read both sides before accepting even a single choice.
    if resolution.is_none() {
        if let Some(receipt) = transport.put(&batch.local).await? {
            return batch.finish(store, receipt, None).await;
        }
        store
            .mark_cloud_conflict(batch.local.source_id, &batch.events)
            .await
            .map_err(safe_store_error)?;
    }
    let remote = transport.get(&batch.local).await?;
    // The server may already have accepted the exact upload before the
    // connection dropped. A matching receipt needs no second write.
    if matches_upload(&batch.local, &remote.bundle, &batch.effective)? {
        return batch.finish(store, remote_receipt(&remote), None).await;
    }
    let review = batch.review(&remote)?;
    let empty = BTreeMap::new();
    let (side, choices) = if let Some(answer) = resolution {
        if answer.token != review.token
            || answer.choices.len() != review.items.len()
            || !review
                .items
                .iter()
                .all(|item| answer.choices.contains_key(&item.key))
        {
            return Ok(Outcome::Review { review });
        }
        (answer.other, &answer.choices)
    } else {
        if batch.semantic_edits && !review.items.is_empty() {
            return Ok(Outcome::Review { review });
        }
        match batch.expected.conflict_strategy {
            ConflictStrategy::Ask => return Ok(Outcome::Review { review }),
            ConflictStrategy::KeepRemote => (Side::Remote, &empty),
            ConflictStrategy::KeepLocal if batch.local.base_version == 0 => {
                return Ok(Outcome::Review { review });
            }
            ConflictStrategy::KeepLocal => (Side::Local, &empty),
        }
    };
    if side == Side::Remote && choices.values().all(|choice| *choice == Side::Remote) {
        return batch
            .finish(store, remote_receipt(&remote), Some(&remote.bundle))
            .await;
    }
    let merged = resolved(batch, &remote, side, choices)?;
    if let Some(receipt) = transport.put(&merged).await? {
        let apply = (side == Side::Remote
            || choices.values().any(|choice| *choice == Side::Remote))
        .then_some(&merged);
        return batch.finish(store, receipt, apply).await;
    }
    // A second 409 cannot reuse the user's old choices.
    let newer = transport.get(&batch.local).await?;
    if matches_upload(&merged, &newer.bundle, &batch.effective)? {
        return batch
            .finish(store, remote_receipt(&newer), Some(&merged))
            .await;
    }
    Ok(Outcome::Review {
        review: batch.review(&newer)?,
    })
}

pub(super) async fn publish(
    store: &LocalSnapshotStore,
    input: &SyncProjectInput,
    resolution: Option<&Resolution>,
) -> Result<Outcome, String> {
    let batch = Batch::capture(store, input).await?;
    let endpoint = cloud_sync_endpoint(input)?;
    let token = cloud_access_token(input)?;
    store
        .record_external_access("cloud", "attempted")
        .await
        .map_err(safe_store_error)?;
    let client = cloud_http_client()?;
    if cloud_requires_sqlite_support(&batch.local) {
        let capability_url = format!("{}/v1/capabilities", input.api_url.trim_end_matches('/'));
        let capabilities = client
            .get(capability_url)
            .send()
            .await
            .map_err(|_| "Unable to verify Cloud SQLite support; nothing was uploaded.")?
            .error_for_status()
            .map_err(|_| "Update the Cloud server to support SQLite before publishing.")?
            .json::<Value>()
            .await
            .map_err(|_| "Cloud capability response is invalid.")?;
        if !capabilities["databaseTypes"]
            .as_array()
            .is_some_and(|types| types.iter().any(|kind| kind == "sqlite"))
        {
            return Err("This Cloud server does not support SQLite; nothing was uploaded.".into());
        }
    }
    let transport = Transport {
        client,
        endpoint,
        token: &token,
    };
    synchronize(store, &batch, &transport, resolution).await
}
#[cfg(test)]
mod tests;
