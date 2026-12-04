//! Deterministic per-entity DAG head selection and field/collection-level 3-way merge.
use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use uuid::Uuid;

use crate::model::{
    EntityBaseState, EntityChange, EntityOp, FieldDiff, MergeOutcome, ReviewReason,
};
use crate::sanitize::canonicalize_json;

/// Configuration hints guiding array-level 3-way merge for structured payloads.
#[derive(Debug, Clone, Default)]
pub struct MergeConfig {
    /// Object field names whose JSON arrays contain objects keyed by `"id"` (string).
    pub id_keyed_array_fields: BTreeSet<String>,
    /// Object field names whose JSON arrays represent unordered sets of primitive/canonical items.
    pub set_array_fields: BTreeSet<String>,
}

impl MergeConfig {
    /// Default merge hints matching Nodal Studio's synchronized schemas.
    pub fn nodal_defaults() -> Self {
        Self {
            id_keyed_array_fields: BTreeSet::from(["tunnels".to_owned(), "payload".to_owned()]),
            set_array_fields: BTreeSet::from([
                "tagIds".to_owned(),
                "rootTableKeys".to_owned(),
                "evidence".to_owned(),
            ]),
        }
    }
}

/// Selects the causal tips (heads) from a set of revisions for a single entity, sorted
/// deterministically by `(hlc, rev_id)` ascending (never random UUID order alone).
pub fn select_entity_heads(changes: &[EntityChange]) -> Vec<EntityChange> {
    let mut by_id: BTreeMap<Uuid, &EntityChange> = BTreeMap::new();
    for change in changes {
        by_id.insert(change.rev_id, change);
    }
    let mut referenced_parents: BTreeSet<Uuid> = BTreeSet::new();
    for change in by_id.values() {
        for parent in &change.parent_revs {
            if by_id.contains_key(parent) {
                referenced_parents.insert(*parent);
            }
        }
    }
    let mut heads: Vec<EntityChange> = by_id
        .values()
        .filter(|change| !referenced_parents.contains(&change.rev_id))
        .map(|change| (*change).clone())
        .collect();
    // Guard against degenerate cycles: fall back to all items if every rev was referenced.
    if heads.is_empty() && !by_id.is_empty() {
        heads = by_id.values().map(|change| (*change).clone()).collect();
    }
    heads.sort_by(|a, b| a.hlc.cmp(&b.hlc).then_with(|| a.rev_id.cmp(&b.rev_id)));
    heads
}

/// Collects all ancestor revision IDs reachable from `start_revs` within `changes`.
fn collect_ancestors(start_revs: &[Uuid], changes: &[EntityChange]) -> BTreeSet<Uuid> {
    let by_id: BTreeMap<Uuid, &EntityChange> = changes.iter().map(|c| (c.rev_id, c)).collect();
    let mut visited = BTreeSet::new();
    let mut stack: Vec<Uuid> = start_revs.to_vec();
    while let Some(rev) = stack.pop() {
        if !visited.insert(rev) {
            continue;
        }
        if let Some(node) = by_id.get(&rev) {
            for parent in &node.parent_revs {
                if !visited.contains(parent) {
                    stack.push(*parent);
                }
            }
        }
    }
    visited
}

/// Result of a JSON 3-way merge attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonMergeResult {
    /// Merged canonical JSON value (populated when `conflicts` is empty).
    pub merged: Option<Value>,
    /// Fields that changed relative to `local` (applied from `remote`).
    pub applied_diffs: Vec<FieldDiff>,
    /// True concurrent conflicts where both sides changed the same field/item differently.
    pub conflicts: Vec<FieldDiff>,
}

/// Performs deterministic 3-way merge on canonical JSON values (objects, ID-keyed arrays, sets).
pub fn three_way_merge_json(
    base: Option<&Value>,
    local: &Value,
    remote: &Value,
    config: &MergeConfig,
) -> JsonMergeResult {
    let base_c = base.map(canonicalize_json);
    let local_c = canonicalize_json(local);
    let remote_c = canonicalize_json(remote);

    if local_c == remote_c {
        return JsonMergeResult {
            merged: Some(local_c),
            applied_diffs: Vec::new(),
            conflicts: Vec::new(),
        };
    }
    if base_c.as_ref() == Some(&local_c) {
        let diffs = compute_diffs("", base_c.as_ref(), Some(&local_c), Some(&remote_c));
        return JsonMergeResult {
            merged: Some(remote_c),
            applied_diffs: diffs,
            conflicts: Vec::new(),
        };
    }
    if base_c.as_ref() == Some(&remote_c) {
        return JsonMergeResult {
            merged: Some(local_c),
            applied_diffs: Vec::new(),
            conflicts: Vec::new(),
        };
    }

    // Top-level ID-keyed JSON arrays (e.g. saved_query, preflight_review, code_review_line_comment).
    if let (Value::Array(loc_arr), Value::Array(rem_arr)) = (&local_c, &remote_c)
        && (is_id_keyed_array(loc_arr) && is_id_keyed_array(rem_arr))
    {
        let base_arr = match base_c.as_ref() {
            Some(Value::Array(arr)) if is_id_keyed_array(arr) => arr.as_slice(),
            _ => &[],
        };
        return merge_id_keyed_array("", base_arr, loc_arr, rem_arr, config);
    }

    // Object-level field-by-field 3-way merge.
    if let (Value::Object(loc_obj), Value::Object(rem_obj)) = (&local_c, &remote_c) {
        let base_obj = match base_c.as_ref() {
            Some(Value::Object(obj)) => Some(obj),
            _ => None,
        };
        return merge_objects("", base_obj, loc_obj, rem_obj, config);
    }

    // Primitive or mismatched JSON types modified differently on both sides -> conflict.
    let conflict = FieldDiff {
        field: "$".to_owned(),
        base: base_c,
        local: Some(local_c),
        remote: Some(remote_c),
    };
    JsonMergeResult {
        merged: None,
        applied_diffs: Vec::new(),
        conflicts: vec![conflict],
    }
}

fn is_id_keyed_array(items: &[Value]) -> bool {
    !items.is_empty()
        && items.iter().all(|item| {
            item.as_object()
                .and_then(|obj| obj.get("id"))
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
        })
}

#[allow(clippy::too_many_lines)]
fn merge_objects(
    prefix: &str,
    base: Option<&Map<String, Value>>,
    local: &Map<String, Value>,
    remote: &Map<String, Value>,
    config: &MergeConfig,
) -> JsonMergeResult {
    let mut keys: BTreeSet<&String> = BTreeSet::new();
    keys.extend(local.keys());
    keys.extend(remote.keys());
    if let Some(b) = base {
        keys.extend(b.keys());
    }

    let mut out = Map::new();
    let mut applied_diffs = Vec::new();
    let mut conflicts = Vec::new();

    for key in keys {
        let field_path = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        let b_val = base.and_then(|m| m.get(key));
        let l_val = local.get(key);
        let r_val = remote.get(key);

        if l_val == r_val {
            if let Some(v) = l_val {
                out.insert(key.clone(), v.clone());
            }
            continue;
        }
        if l_val == b_val {
            if let Some(v) = r_val {
                out.insert(key.clone(), v.clone());
            }
            applied_diffs.push(FieldDiff {
                field: field_path,
                base: b_val.cloned(),
                local: l_val.cloned(),
                remote: r_val.cloned(),
            });
            continue;
        }
        if r_val == b_val {
            if let Some(v) = l_val {
                out.insert(key.clone(), v.clone());
            }
            continue;
        }

        // Both sides changed `key` differently: try nested object / ID-array / set merge.
        match (l_val, r_val) {
            (Some(Value::Object(lo)), Some(Value::Object(ro))) => {
                let bo = b_val.and_then(Value::as_object);
                let nested = merge_objects(&field_path, bo, lo, ro, config);
                applied_diffs.extend(nested.applied_diffs);
                if let Some(val) = nested.merged {
                    out.insert(key.clone(), val);
                } else {
                    conflicts.extend(nested.conflicts);
                }
            }
            (Some(Value::Array(la)), Some(Value::Array(ra)))
                if config.id_keyed_array_fields.contains(key)
                    && (la.is_empty() || is_id_keyed_array(la))
                    && (ra.is_empty() || is_id_keyed_array(ra)) =>
            {
                let ba = b_val
                    .and_then(Value::as_array)
                    .map_or(&[][..], Vec::as_slice);
                let nested = merge_id_keyed_array(&field_path, ba, la, ra, config);
                applied_diffs.extend(nested.applied_diffs);
                if let Some(val) = nested.merged {
                    out.insert(key.clone(), val);
                } else {
                    conflicts.extend(nested.conflicts);
                }
            }
            (Some(Value::Array(la)), Some(Value::Array(ra)))
                if config.set_array_fields.contains(key) =>
            {
                let ba = b_val
                    .and_then(Value::as_array)
                    .map_or(&[][..], Vec::as_slice);
                let merged_set = merge_set_array(ba, la, ra);
                if Value::Array(merged_set.clone()) != Value::Array(la.clone()) {
                    applied_diffs.push(FieldDiff {
                        field: field_path,
                        base: b_val.cloned(),
                        local: l_val.cloned(),
                        remote: Some(Value::Array(merged_set.clone())),
                    });
                }
                out.insert(key.clone(), Value::Array(merged_set));
            }
            _ => {
                conflicts.push(FieldDiff {
                    field: field_path,
                    base: b_val.cloned(),
                    local: l_val.cloned(),
                    remote: r_val.cloned(),
                });
            }
        }
    }

    JsonMergeResult {
        merged: conflicts.is_empty().then_some(Value::Object(out)),
        applied_diffs,
        conflicts,
    }
}

fn index_by_id(items: &[Value]) -> BTreeMap<String, &Value> {
    let mut map = BTreeMap::new();
    for item in items {
        if let Some(id) = item
            .as_object()
            .and_then(|o| o.get("id"))
            .and_then(Value::as_str)
        {
            map.insert(id.to_owned(), item);
        }
    }
    map
}

fn merge_id_keyed_array(
    prefix: &str,
    base: &[Value],
    local: &[Value],
    remote: &[Value],
    config: &MergeConfig,
) -> JsonMergeResult {
    let b_map = index_by_id(base);
    let l_map = index_by_id(local);
    let r_map = index_by_id(remote);

    let mut ids: BTreeSet<&String> = BTreeSet::new();
    ids.extend(b_map.keys());
    ids.extend(l_map.keys());
    ids.extend(r_map.keys());

    let mut out = Vec::new();
    let mut applied_diffs = Vec::new();
    let mut conflicts = Vec::new();

    for id in ids {
        let item_path = if prefix.is_empty() {
            format!("[{id}]")
        } else {
            format!("{prefix}[{id}]")
        };
        let bv = b_map.get(id).copied();
        let lv = l_map.get(id).copied();
        let rv = r_map.get(id).copied();

        if lv == rv {
            if let Some(v) = lv {
                out.push(v.clone());
            }
        } else if lv == bv {
            if let Some(v) = rv {
                out.push(v.clone());
            }
            applied_diffs.push(FieldDiff {
                field: item_path,
                base: bv.cloned(),
                local: lv.cloned(),
                remote: rv.cloned(),
            });
        } else if rv == bv {
            if let Some(v) = lv {
                out.push(v.clone());
            }
        } else {
            match (lv, rv) {
                (Some(Value::Object(lo)), Some(Value::Object(ro))) => {
                    let bo = bv.and_then(Value::as_object);
                    let nested = merge_objects(&item_path, bo, lo, ro, config);
                    applied_diffs.extend(nested.applied_diffs);
                    if let Some(v) = nested.merged {
                        out.push(v);
                    } else {
                        conflicts.extend(nested.conflicts);
                    }
                }
                _ => {
                    conflicts.push(FieldDiff {
                        field: item_path,
                        base: bv.cloned(),
                        local: lv.cloned(),
                        remote: rv.cloned(),
                    });
                }
            }
        }
    }

    JsonMergeResult {
        merged: conflicts.is_empty().then_some(Value::Array(out)),
        applied_diffs,
        conflicts,
    }
}

fn merge_set_array(base: &[Value], local: &[Value], remote: &[Value]) -> Vec<Value> {
    let key_of = |v: &Value| serde_json::to_string(&canonicalize_json(v)).unwrap_or_default();
    let b_keys: BTreeSet<String> = base.iter().map(key_of).collect();
    let l_map: BTreeMap<String, Value> = local
        .iter()
        .map(|v| (key_of(v), canonicalize_json(v)))
        .collect();
    let r_map: BTreeMap<String, Value> = remote
        .iter()
        .map(|v| (key_of(v), canonicalize_json(v)))
        .collect();

    let mut result: BTreeMap<String, Value> = BTreeMap::new();
    // Keep items present on both sides.
    for (k, v) in &l_map {
        if r_map.contains_key(k) {
            result.insert(k.clone(), v.clone());
        } else if !b_keys.contains(k) {
            // Added locally since base.
            result.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in &r_map {
        if !l_map.contains_key(k) && !b_keys.contains(k) {
            // Added remotely since base.
            result.insert(k.clone(), v.clone());
        }
    }
    result.into_values().collect()
}

fn compute_diffs(
    prefix: &str,
    base: Option<&Value>,
    local: Option<&Value>,
    remote: Option<&Value>,
) -> Vec<FieldDiff> {
    if local == remote {
        return Vec::new();
    }
    if let (Some(Value::Object(lo)), Some(Value::Object(ro))) = (local, remote) {
        let bo = base.and_then(Value::as_object);
        let mut keys: BTreeSet<&String> = BTreeSet::new();
        keys.extend(lo.keys());
        keys.extend(ro.keys());
        let mut diffs = Vec::new();
        for key in keys {
            if lo.get(key) != ro.get(key) {
                let field = if prefix.is_empty() {
                    key.clone()
                } else {
                    format!("{prefix}.{key}")
                };
                diffs.push(FieldDiff {
                    field,
                    base: bo.and_then(|m| m.get(key)).cloned(),
                    local: lo.get(key).cloned(),
                    remote: ro.get(key).cloned(),
                });
            }
        }
        return diffs;
    }
    vec![FieldDiff {
        field: if prefix.is_empty() {
            "$".to_owned()
        } else {
            prefix.to_owned()
        },
        base: base.cloned(),
        local: local.cloned(),
        remote: remote.cloned(),
    }]
}

/// Reconciles one entity's persisted 3-way base state and current local payload against one or
/// more unseen remote revisions for the same `(kind, entity_id)`.
///
/// Guarantees:
/// - Fast-forward single-device edits produce `AutoApply` (never duplicate entities).
/// - Non-overlapping concurrent field edits auto-merge and set `needs_merge_commit = true`
///   with `merged_parents = [local_rev, remote_revs...]` so the DAG converges.
/// - Same-field concurrent edits and edit-vs-delete conflicts produce `NeedsReview(Conflict)`.
/// - Multiple concurrent remote heads are reduced deterministically by HLC order (never random UUID).
#[allow(clippy::too_many_lines)]
pub fn reconcile_entity(
    base_state: Option<&EntityBaseState>,
    local_current: Option<&Value>,
    remote_changes: &[EntityChange],
    config: &MergeConfig,
) -> Option<MergeOutcome> {
    if remote_changes.is_empty() {
        return None;
    }

    let heads = select_entity_heads(remote_changes);
    let primary = heads.last()?.clone();
    let all_head_revs: Vec<Uuid> = heads.iter().map(|h| h.rev_id).collect();
    let remote_ancestors = collect_ancestors(&all_head_revs, remote_changes);

    let base_rev = base_state.and_then(|s| s.base_rev_id);
    let local_head_rev = base_state.and_then(|s| s.head_rev_id).or(base_rev);
    let base_payload = base_state.and_then(|s| s.base_payload.as_ref());
    let base_deleted = base_state.is_some_and(|s| s.base_deleted);

    let local_c = local_current.map(canonicalize_json);
    let base_c = base_payload.map(canonicalize_json);

    // Determine whether local has been modified since the last synced base.
    let local_unchanged = match (&local_c, base_deleted, &base_c) {
        (None, true, _) => true,
        (None, false, None) => base_state.is_none(),
        (Some(loc), false, Some(base)) => loc == base,
        _ => false,
    };

    // If there are multiple concurrent remote heads, attempt deterministic pairwise reduction.
    let (effective_remote_op, remote_multi_head_conflict, remote_multi_diffs) = if heads.len() == 1
    {
        (primary.op.clone(), false, Vec::new())
    } else {
        reduce_remote_heads(&heads, base_c.as_ref(), config)
    };

    let mut merged_parents = Vec::new();
    if let Some(lrev) = local_head_rev
        && !remote_ancestors.contains(&lrev)
    {
        merged_parents.push(lrev);
    }
    for hrev in &all_head_revs {
        if !merged_parents.contains(hrev) {
            merged_parents.push(*hrev);
        }
    }

    // If remote heads themselves conflicted with each other, surface Conflict with latest-HLC remote.
    if remote_multi_head_conflict {
        return Some(MergeOutcome::NeedsReview {
            reason: ReviewReason::Conflict,
            base: base_c,
            local: local_c,
            remote: effective_remote_op.payload().map(canonicalize_json),
            local_deleted: local_current.is_none(),
            remote_deleted: effective_remote_op.is_delete(),
            diffs: remote_multi_diffs,
            remote_rev: primary.rev_id,
            remote_hlc: primary.hlc,
            remote_device_name: primary.device_name,
            local_rev: local_head_rev,
            merged_parents,
        });
    }

    let remote_c = effective_remote_op.payload().map(canonicalize_json);
    let remote_deleted = effective_remote_op.is_delete();

    // Case 1: Local already equals remote (both deleted or identical canonical payload).
    if (local_c.is_none() && remote_deleted) || (local_c.is_some() && local_c == remote_c) {
        return Some(MergeOutcome::NoOp {
            absorb_rev: primary.rev_id,
            absorb_hlc: primary.hlc,
            merged_parents,
        });
    }

    // Case 2: Remote is already equal to base (e.g. peer did O -> Y -> O while local edited or
    // deleted O) -> keep unpublished local changes and advance head cursor to peer's latest rev.
    let remote_equals_base = match (&remote_c, remote_deleted, base_deleted, &base_c) {
        (_, true, true, _) => base_state.is_some(),
        (Some(rem), false, false, Some(base)) => rem == base,
        _ => false,
    };
    if remote_equals_base && base_rev.is_some_and(|b| remote_ancestors.contains(&b)) {
        return Some(MergeOutcome::KeepLocal {
            advance_head_to: Some((primary.rev_id, primary.hlc)),
            merged_parents,
        });
    }

    // Case 2b: Stale compacted checkpoint root (`parent_revs` empty) whose HLC is strictly older
    // than our local head -> never roll back a newer local head or overwrite unpublished local
    // mutations with an older checkpoint!
    let local_head_hlc = base_state.and_then(|s| s.head_hlc.or(s.base_hlc));
    if heads.len() == 1
        && primary.parent_revs.is_empty()
        && local_head_hlc.is_some_and(|lh| primary.hlc < lh)
    {
        return Some(MergeOutcome::KeepLocal {
            advance_head_to: None,
            merged_parents: Vec::new(),
        });
    }

    // Case 3: True Fast-Forward ONLY when:
    //   - local has never synced this entity yet (`base_state.is_none()`), OR
    //   - local is unchanged since `base` AND the remote chain actually descends from `local_head_rev`
    //     (preventing two concurrently pushed edits from silently swapping/overwriting each other!).
    let remote_descends_from_local = match local_head_rev {
        None => true,
        Some(lrev) => remote_ancestors.contains(&lrev),
    };
    if local_unchanged && (base_state.is_none() || remote_descends_from_local) {
        let changed_fields =
            compute_diffs("", base_c.as_ref(), local_c.as_ref(), remote_c.as_ref());
        return Some(MergeOutcome::AutoApply {
            op: match remote_c {
                Some(payload) => EntityOp::Upsert { payload },
                None => EntityOp::Delete,
            },
            remote_rev: primary.rev_id,
            remote_hlc: primary.hlc,
            remote_device_name: primary.device_name,
            merged_parents,
            needs_merge_commit: heads.len() > 1,
            changed_fields,
        });
    }

    // Case 4: True concurrent modification (either uncommitted local edit OR concurrently pushed branch).
    // `base_c` is a valid 3-way common ancestor ONLY when `base_rev` is an ancestor of `remote`
    // (when Device B already pushed its divergent branch `R3` overwriting `base_rev`, `R3` is not in
    // `remote_ancestors`, so passing `None` avoids falsely treating B's pushed branch as the LCA!).
    let remote_descends_from_base = base_rev.is_some_and(|b| remote_ancestors.contains(&b));
    let merge_base = if remote_descends_from_base {
        base_c.as_ref()
    } else {
        None
    };
    if let (Some(loc), Some(rem)) = (&local_c, &remote_c) {
        let merged = three_way_merge_json(merge_base, loc, rem, config);
        if merged.conflicts.is_empty()
            && let Some(payload) = merged.merged
        {
            Some(MergeOutcome::AutoApply {
                op: EntityOp::Upsert { payload },
                remote_rev: primary.rev_id,
                remote_hlc: primary.hlc,
                remote_device_name: primary.device_name,
                merged_parents,
                needs_merge_commit: true,
                changed_fields: merged.applied_diffs,
            })
        } else {
            Some(MergeOutcome::NeedsReview {
                reason: ReviewReason::Conflict,
                base: base_c,
                local: Some(loc.clone()),
                remote: Some(rem.clone()),
                local_deleted: false,
                remote_deleted: false,
                diffs: merged.conflicts,
                remote_rev: primary.rev_id,
                remote_hlc: primary.hlc,
                remote_device_name: primary.device_name,
                local_rev: local_head_rev,
                merged_parents,
            })
        }
    } else {
        // Edit vs Delete conflict (one side deleted while the other modified/created).
        let diffs = compute_diffs("", base_c.as_ref(), local_c.as_ref(), remote_c.as_ref());
        Some(MergeOutcome::NeedsReview {
            reason: ReviewReason::Conflict,
            base: base_c,
            local: local_c,
            remote: remote_c,
            local_deleted: local_current.is_none(),
            remote_deleted,
            diffs,
            remote_rev: primary.rev_id,
            remote_hlc: primary.hlc,
            remote_device_name: primary.device_name,
            local_rev: local_head_rev,
            merged_parents,
        })
    }
}

fn reduce_remote_heads(
    heads: &[EntityChange],
    base: Option<&Value>,
    config: &MergeConfig,
) -> (EntityOp, bool, Vec<FieldDiff>) {
    let mut acc = heads[0].op.clone();
    for next in &heads[1..] {
        match (&acc, &next.op) {
            (EntityOp::Delete, EntityOp::Delete) => {}
            (EntityOp::Upsert { payload: a }, EntityOp::Upsert { payload: b }) => {
                let res = three_way_merge_json(base, a, b, config);
                if let Some(merged) = res.merged {
                    acc = EntityOp::Upsert { payload: merged };
                } else {
                    return (next.op.clone(), true, res.conflicts);
                }
            }
            _ => {
                let diffs = compute_diffs("", base, acc.payload(), next.op.payload());
                return (next.op.clone(), true, diffs);
            }
        }
    }
    (acc, false, Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hlc::HlcTimestamp;
    use crate::model::EntityKind;
    use serde_json::json;

    fn make_change(
        entity_id: &str,
        rev_id: Uuid,
        parents: Vec<Uuid>,
        wall_ms: u64,
        dev: u128,
        op: EntityOp,
    ) -> EntityChange {
        EntityChange {
            kind: EntityKind::Connection,
            entity_id: entity_id.to_owned(),
            rev_id,
            parent_revs: parents,
            hlc: HlcTimestamp {
                wall_ms,
                logical: 0,
                device_id: Uuid::from_u128(dev),
            },
            device_id: Uuid::from_u128(dev),
            device_name: format!("Device-{dev}"),
            op,
        }
    }

    #[test]
    fn fast_forward_port_change_is_auto_apply_not_conflict() {
        let base_rev = Uuid::from_u128(1);
        let remote_rev = Uuid::from_u128(2);
        let base_val = json!({"displayName": "Prod", "host": "db.internal", "port": 5432});
        let mut remote_val = base_val.clone();
        remote_val["port"] = json!(5433);

        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: Some("local-1".into()),
            base_rev_id: Some(base_rev),
            base_hlc: Some(HlcTimestamp::zero(Uuid::from_u128(1))),
            base_payload: Some(base_val.clone()),
            base_deleted: false,
            head_rev_id: Some(base_rev),
            head_hlc: None,
            tombstone_at: None,
        };
        let remote = make_change(
            "c1",
            remote_rev,
            vec![base_rev],
            1000,
            2,
            EntityOp::Upsert {
                payload: remote_val.clone(),
            },
        );

        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&base_val),
            &[remote],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();

        match outcome {
            MergeOutcome::AutoApply {
                op,
                changed_fields,
                needs_merge_commit,
                ..
            } => {
                assert_eq!(
                    op,
                    EntityOp::Upsert {
                        payload: remote_val
                    }
                );
                assert!(!needs_merge_commit);
                assert_eq!(changed_fields.len(), 1);
                assert_eq!(changed_fields[0].field, "port");
            }
            other => panic!("expected AutoApply, got {other:?}"),
        }
    }

    #[test]
    fn non_overlapping_concurrent_edits_auto_merge_with_both_parents() {
        let base_rev = Uuid::from_u128(1);
        let local_rev = Uuid::from_u128(2);
        let remote_rev = Uuid::from_u128(3);
        let base_val = json!({"name": "View 1", "relationshipDepth": 1, "rootTableKeys": ["a"]});
        let local_val =
            json!({"name": "Orders View", "relationshipDepth": 1, "rootTableKeys": ["a", "b"]});
        let remote_val =
            json!({"name": "View 1", "relationshipDepth": 2, "rootTableKeys": ["a", "c"]});

        let base_state = EntityBaseState {
            kind: EntityKind::ModelView,
            entity_id: "v1".into(),
            local_ref_id: Some("v1".into()),
            base_rev_id: Some(base_rev),
            base_hlc: None,
            base_payload: Some(base_val),
            base_deleted: false,
            head_rev_id: Some(local_rev),
            head_hlc: None,
            tombstone_at: None,
        };
        let remote = make_change(
            "v1",
            remote_rev,
            vec![base_rev],
            2000,
            2,
            EntityOp::Upsert {
                payload: remote_val,
            },
        );

        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_val),
            &[remote],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();

        match outcome {
            MergeOutcome::AutoApply {
                op: EntityOp::Upsert { payload },
                needs_merge_commit,
                merged_parents,
                ..
            } => {
                assert!(needs_merge_commit);
                assert_eq!(merged_parents, vec![local_rev, remote_rev]);
                assert_eq!(payload["name"], "Orders View");
                assert_eq!(payload["relationshipDepth"], 2);
                assert_eq!(payload["rootTableKeys"], json!(["a", "b", "c"]));
            }
            other => panic!("expected AutoApply, got {other:?}"),
        }
    }

    #[test]
    fn same_field_concurrent_edit_surfaces_conflict_with_field_diff() {
        let base_rev = Uuid::from_u128(1);
        let local_rev = Uuid::from_u128(2);
        let remote_rev = Uuid::from_u128(3);
        let base_val = json!({"displayName": "Prod", "port": 5432});
        let local_val = json!({"displayName": "Prod", "port": 5433});
        let remote_val = json!({"displayName": "Prod", "port": 6432});

        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: None,
            base_rev_id: Some(base_rev),
            base_hlc: None,
            base_payload: Some(base_val),
            base_deleted: false,
            head_rev_id: Some(local_rev),
            head_hlc: None,
            tombstone_at: None,
        };
        let remote = make_change(
            "c1",
            remote_rev,
            vec![base_rev],
            2000,
            2,
            EntityOp::Upsert {
                payload: remote_val,
            },
        );

        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_val),
            &[remote],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();

        match outcome {
            MergeOutcome::NeedsReview {
                reason,
                diffs,
                merged_parents,
                ..
            } => {
                assert_eq!(reason, ReviewReason::Conflict);
                assert_eq!(diffs.len(), 1);
                assert_eq!(diffs[0].field, "port");
                assert_eq!(diffs[0].local, Some(json!(5433)));
                assert_eq!(diffs[0].remote, Some(json!(6432)));
                assert_eq!(merged_parents, vec![local_rev, remote_rev]);
            }
            other => panic!("expected Conflict, got {other:?}"),
        }
    }

    #[test]
    fn edit_vs_delete_surfaces_conflict_and_fast_forward_delete_auto_applies() {
        let base_rev = Uuid::from_u128(1);
        let base_val = json!({"name": "Saved View"});
        let base_state = EntityBaseState {
            kind: EntityKind::ModelView,
            entity_id: "v1".into(),
            local_ref_id: None,
            base_rev_id: Some(base_rev),
            base_hlc: None,
            base_payload: Some(base_val.clone()),
            base_deleted: false,
            head_rev_id: Some(base_rev),
            head_hlc: None,
            tombstone_at: None,
        };
        let remote_del = make_change(
            "v1",
            Uuid::from_u128(2),
            vec![base_rev],
            1000,
            2,
            EntityOp::Delete,
        );

        // Local untouched -> fast-forward delete auto-applies!
        let ff = reconcile_entity(
            Some(&base_state),
            Some(&base_val),
            std::slice::from_ref(&remote_del),
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert!(matches!(
            ff,
            MergeOutcome::AutoApply {
                op: EntityOp::Delete,
                ..
            }
        ));

        // Local edited while remote deleted -> conflict!
        let local_edited = json!({"name": "Renamed View"});
        let conflict = reconcile_entity(
            Some(&base_state),
            Some(&local_edited),
            &[remote_del],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert!(matches!(
            conflict,
            MergeOutcome::NeedsReview {
                reason: ReviewReason::Conflict,
                remote_deleted: true,
                local_deleted: false,
                ..
            }
        ));
    }

    #[test]
    fn id_keyed_arrays_merge_concurrently_added_saved_queries() {
        let base = json!([{"id": "q1", "name": "Users", "sql": "SELECT 1"}]);
        let local = json!([
            {"id": "q1", "name": "Users", "sql": "SELECT 1"},
            {"id": "q2", "name": "Orders", "sql": "SELECT 2"}
        ]);
        let remote = json!([
            {"id": "q1", "name": "Users", "sql": "SELECT 1"},
            {"id": "q3", "name": "Invoices", "sql": "SELECT 3"}
        ]);

        let res =
            three_way_merge_json(Some(&base), &local, &remote, &MergeConfig::nodal_defaults());
        assert!(res.conflicts.is_empty());
        let merged = res.merged.unwrap();
        let arr = merged.as_array().unwrap();
        assert_eq!(arr.len(), 3);
        assert!(arr.iter().any(|item| item["id"] == "q1"));
        assert!(arr.iter().any(|item| item["id"] == "q2"));
        assert!(arr.iter().any(|item| item["id"] == "q3"));
    }

    #[test]
    fn multiple_remote_heads_order_deterministically_by_hlc_not_uuid() {
        let base_rev = Uuid::from_u128(1);
        let base = json!({"a": 1, "b": 1});
        // Give the earlier HLC a LARGER UUID to prove UUID order does not win.
        let r_early = make_change(
            "e1",
            Uuid::from_u128(0xffff_ffff),
            vec![base_rev],
            1000,
            1,
            EntityOp::Upsert {
                payload: json!({"a": 2, "b": 1}),
            },
        );
        let r_late = make_change(
            "e1",
            Uuid::from_u128(0x0000_0002),
            vec![base_rev],
            2000,
            2,
            EntityOp::Upsert {
                payload: json!({"a": 1, "b": 3}),
            },
        );
        let heads = select_entity_heads(&[r_late.clone(), r_early.clone()]);
        assert_eq!(heads[0].rev_id, r_early.rev_id);
        assert_eq!(heads[1].rev_id, r_late.rev_id);

        // Non-overlapping remote heads cleanly collapse!
        let base_state = EntityBaseState {
            kind: EntityKind::ModelView,
            entity_id: "e1".into(),
            local_ref_id: None,
            base_rev_id: Some(base_rev),
            base_hlc: None,
            base_payload: Some(base.clone()),
            base_deleted: false,
            head_rev_id: Some(base_rev),
            head_hlc: None,
            tombstone_at: None,
        };
        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&base),
            &[r_late, r_early],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        match outcome {
            MergeOutcome::AutoApply {
                op: EntityOp::Upsert { payload },
                needs_merge_commit,
                ..
            } => {
                assert!(needs_merge_commit);
                assert_eq!(payload, json!({"a": 2, "b": 3}));
            }
            other => panic!("expected collapsed AutoApply, got {other:?}"),
        }
    }

    #[test]
    fn concurrently_pushed_branches_surface_conflict_instead_of_silently_swapping() {
        let r1 = Uuid::from_u128(1);
        let r2_remote = Uuid::from_u128(2);
        let r3_local = Uuid::from_u128(3);
        let local_val = json!({"displayName": "Prod-B", "host": "db.internal", "port": 5432});
        let remote_val = json!({"displayName": "Prod-A", "host": "db.internal", "port": 5432});

        // Device B already pushed R3, so base == local == Prod-B, head_rev_id == R3.
        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: Some("local-1".into()),
            base_rev_id: Some(r3_local),
            base_hlc: Some(HlcTimestamp {
                wall_ms: 2000,
                logical: 0,
                device_id: Uuid::from_u128(2),
            }),
            base_payload: Some(local_val.clone()),
            base_deleted: false,
            head_rev_id: Some(r3_local),
            head_hlc: Some(HlcTimestamp {
                wall_ms: 2000,
                logical: 0,
                device_id: Uuid::from_u128(2),
            }),
            tombstone_at: None,
        };
        // Device A's concurrent push R2 (parent R1, NOT R3) arrives.
        let remote = make_change(
            "c1",
            r2_remote,
            vec![r1],
            1900,
            1,
            EntityOp::Upsert {
                payload: remote_val,
            },
        );

        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_val),
            &[remote],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();

        match outcome {
            MergeOutcome::NeedsReview {
                reason,
                diffs,
                merged_parents,
                ..
            } => {
                assert_eq!(reason, ReviewReason::Conflict);
                assert_eq!(diffs.len(), 1);
                assert_eq!(diffs[0].field, "displayName");
                assert_eq!(merged_parents, vec![r3_local, r2_remote]);
            }
            other => panic!("expected Conflict on divergent pushed branches, got {other:?}"),
        }
    }

    #[test]
    fn stale_compacted_checkpoint_never_rolls_back_newer_local_head() {
        let r1 = Uuid::from_u128(1);
        let r2_local = Uuid::from_u128(2);
        let local_val = json!({"displayName": "Newer Local"});
        let old_ckpt_val = json!({"displayName": "Older Checkpoint"});

        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: Some("local-1".into()),
            base_rev_id: Some(r2_local),
            base_hlc: Some(HlcTimestamp {
                wall_ms: 5000,
                logical: 0,
                device_id: Uuid::from_u128(2),
            }),
            base_payload: Some(local_val.clone()),
            base_deleted: false,
            head_rev_id: Some(r2_local),
            head_hlc: Some(HlcTimestamp {
                wall_ms: 5000,
                logical: 0,
                device_id: Uuid::from_u128(2),
            }),
            tombstone_at: None,
        };
        // Compacted checkpoint entity has parent_revs = [] and older HLC (1000 < 5000).
        let stale_ckpt = make_change(
            "c1",
            r1,
            vec![],
            1000,
            1,
            EntityOp::Upsert {
                payload: old_ckpt_val,
            },
        );

        let outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_val),
            &[stale_ckpt],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert_eq!(
            outcome,
            MergeOutcome::KeepLocal {
                advance_head_to: None,
                merged_parents: Vec::new(),
            }
        );
    }

    #[test]
    fn case2_peer_reverted_to_base_preserves_unpublished_local_edit_and_delete() {
        let base_rev = Uuid::from_u128(10);
        let peer_y_rev = Uuid::from_u128(11);
        let peer_revert_rev = Uuid::from_u128(12);
        let base_val = json!({"displayName": "Original", "port": 5432});
        let peer_y_val = json!({"displayName": "Temp", "port": 5432});
        let local_x_val = json!({"displayName": "LocalEdit", "port": 5432});

        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: Some("local-1".into()),
            base_rev_id: Some(base_rev),
            base_hlc: Some(HlcTimestamp {
                wall_ms: 1000,
                logical: 0,
                device_id: Uuid::from_u128(1),
            }),
            base_payload: Some(base_val.clone()),
            base_deleted: false,
            head_rev_id: Some(base_rev),
            head_hlc: Some(HlcTimestamp {
                wall_ms: 1000,
                logical: 0,
                device_id: Uuid::from_u128(1),
            }),
            tombstone_at: None,
        };
        let peer_y = make_change(
            "c1",
            peer_y_rev,
            vec![base_rev],
            2000,
            2,
            EntityOp::Upsert {
                payload: peer_y_val,
            },
        );
        let peer_revert = make_change(
            "c1",
            peer_revert_rev,
            vec![peer_y_rev],
            3000,
            2,
            EntityOp::Upsert { payload: base_val },
        );

        // Local has an unpublished edit O -> X.
        let edit_outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_x_val),
            &[peer_y.clone(), peer_revert.clone()],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert_eq!(
            edit_outcome,
            MergeOutcome::KeepLocal {
                advance_head_to: Some((peer_revert_rev, peer_revert.hlc)),
                merged_parents: vec![peer_revert_rev],
            }
        );

        // Local has an unpublished deletion of O.
        let delete_outcome = reconcile_entity(
            Some(&base_state),
            None,
            &[peer_y, peer_revert.clone()],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert_eq!(
            delete_outcome,
            MergeOutcome::KeepLocal {
                advance_head_to: Some((peer_revert_rev, peer_revert.hlc)),
                merged_parents: vec![peer_revert_rev],
            }
        );
    }

    #[test]
    fn case2b_stale_checkpoint_preserves_unpublished_local_edit_and_delete() {
        let base_rev = Uuid::from_u128(20);
        let ckpt_rev = Uuid::from_u128(19);
        let base_val = json!({"displayName": "Base", "port": 5432});
        let local_edit_val = json!({"displayName": "UnpublishedEdit", "port": 5432});
        let old_ckpt_val = json!({"displayName": "Ancient", "port": 5432});

        let base_state = EntityBaseState {
            kind: EntityKind::Connection,
            entity_id: "c1".into(),
            local_ref_id: Some("local-1".into()),
            base_rev_id: Some(base_rev),
            base_hlc: Some(HlcTimestamp {
                wall_ms: 5000,
                logical: 0,
                device_id: Uuid::from_u128(1),
            }),
            base_payload: Some(base_val),
            base_deleted: false,
            head_rev_id: Some(base_rev),
            head_hlc: Some(HlcTimestamp {
                wall_ms: 5000,
                logical: 0,
                device_id: Uuid::from_u128(1),
            }),
            tombstone_at: None,
        };
        let stale_ckpt = make_change(
            "c1",
            ckpt_rev,
            vec![],
            1000,
            2,
            EntityOp::Upsert {
                payload: old_ckpt_val,
            },
        );

        let edit_outcome = reconcile_entity(
            Some(&base_state),
            Some(&local_edit_val),
            std::slice::from_ref(&stale_ckpt),
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert_eq!(
            edit_outcome,
            MergeOutcome::KeepLocal {
                advance_head_to: None,
                merged_parents: Vec::new(),
            }
        );

        let delete_outcome = reconcile_entity(
            Some(&base_state),
            None,
            &[stale_ckpt],
            &MergeConfig::nodal_defaults(),
        )
        .unwrap();
        assert_eq!(
            delete_outcome,
            MergeOutcome::KeepLocal {
                advance_head_to: None,
                merged_parents: Vec::new(),
            }
        );
    }
}
