//! Structural diffing between two canonical database snapshots.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schema_model::{
    ColumnDefinition, ConstraintDefinition, DatabaseSnapshot, EnumDefinition, ForeignKeyDefinition,
    IndexDefinition, ObjectKey, ObjectKind, PrimaryKeyDefinition, ProgramDefinition,
    TableDefinition, ViewDefinition,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaChangeSet {
    pub id: Uuid,
    pub before_snapshot_id: Uuid,
    pub after_snapshot_id: Uuid,
    pub created_at: DateTime<Utc>,
    pub operations: Vec<SchemaOperation>,
    pub risk_summary: RiskSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaOperation<T = String> {
    pub operation_type: OperationType,
    pub object: ObjectKey,
    pub risk: RiskLevel,
    pub before: Option<T>,
    pub after: Option<T>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OperationType {
    AddTable,
    DropTable,
    AddColumn,
    DropColumn,
    RenameColumn,
    AlterColumn,
    AddPrimaryKey,
    DropPrimaryKey,
    AddForeignKey,
    DropForeignKey,
    AddIndex,
    DropIndex,
    AddConstraint,
    DropConstraint,
    AddView,
    DropView,
    AlterView,
    AddEnum,
    DropEnum,
    AlterEnum,
    AddProgram,
    DropProgram,
    AlterProgram,
    AlterDependencies,
    AlterTable,
    AddSequence,
    DropSequence,
    AlterSequence,
    AddCustomType,
    DropCustomType,
    AlterCustomType,
    AddExtension,
    DropExtension,
    AlterExtension,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RiskLevel {
    Informational,
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskSummary {
    pub informational: usize,
    pub low: usize,
    pub medium: usize,
    pub high: usize,
}

impl RiskSummary {
    pub fn record(&mut self, level: RiskLevel) {
        match level {
            RiskLevel::Informational => self.informational += 1,
            RiskLevel::Low => self.low += 1,
            RiskLevel::Medium => self.medium += 1,
            RiskLevel::High => self.high += 1,
        }
    }
}

pub fn diff_snapshots(before: &DatabaseSnapshot, after: &DatabaseSnapshot) -> SchemaChangeSet {
    let operations = compare_objects(before, after);
    let mut risk_summary = RiskSummary::default();
    for operation in &operations {
        risk_summary.record(operation.risk);
    }

    SchemaChangeSet {
        id: Uuid::new_v4(),
        before_snapshot_id: before.id,
        after_snapshot_id: after.id,
        created_at: Utc::now(),
        operations,
        risk_summary,
    }
}

// Keep the transport summaries used by existing integrations separate from the
// complete object definitions that authorize reuse of a local review decision.
trait Evidence: Sized {
    fn capture(value: &impl Serialize, summary: impl FnOnce() -> String) -> Self;

    // A same-name replacement is represented as Drop + Add. Local review of
    // either operation requires both definitions, even across separate pages.
    fn replacement_side(_: &impl Serialize) -> Option<Self> {
        None
    }

    fn json(value: &impl Serialize) -> Self {
        Self::capture(value, || {
            serde_json::to_string(value).expect("serializable schema metadata")
        })
    }
}

impl Evidence for String {
    fn capture(_: &impl Serialize, summary: impl FnOnce() -> String) -> Self {
        summary()
    }
}

impl Evidence for serde_json::Value {
    fn replacement_side(value: &impl Serialize) -> Option<Self> {
        Some(Self::json(value))
    }

    fn capture(value: &impl Serialize, _: impl FnOnce() -> String) -> Self {
        serde_json::to_value(value).expect("serializable schema metadata")
    }
}

/// Local-only review projection. The same matching and risk rules drive both
/// projections, including inferred column renames and composite keys.
#[must_use]
pub fn review_operations(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
) -> Vec<SchemaOperation<serde_json::Value>> {
    compare_objects(before, after)
}

fn compare_objects<D: Evidence>(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
) -> Vec<SchemaOperation<D>> {
    let before_tables = table_map(before);
    let after_tables = table_map(after);
    let mut operations = Vec::new();

    for (key, table) in &after_tables {
        match before_tables.get(key) {
            None => operations.push(SchemaOperation {
                operation_type: OperationType::AddTable,
                object: (*key).clone(),
                risk: RiskLevel::Low,
                before: None,
                after: Some(D::capture(table, || table_summary(table))),
            }),
            Some(previous) => diff_table(previous, table, &mut operations),
        }
    }

    for (key, table) in &before_tables {
        if !after_tables.contains_key(key) {
            operations.push(SchemaOperation {
                operation_type: OperationType::DropTable,
                object: (*key).clone(),
                risk: RiskLevel::High,
                before: Some(D::capture(table, || table_summary(table))),
                after: None,
            });
        }
    }

    diff_views(before, after, &mut operations);
    diff_enums(before, after, &mut operations);
    diff_programs(before, after, &mut operations);
    diff_catalog(
        before,
        after,
        |s| &s.sequences,
        |v| &v.key,
        [
            OperationType::AddSequence,
            OperationType::AlterSequence,
            OperationType::DropSequence,
        ],
        &mut operations,
    );
    diff_catalog(
        before,
        after,
        |s| &s.custom_types,
        |v| &v.key,
        [
            OperationType::AddCustomType,
            OperationType::AlterCustomType,
            OperationType::DropCustomType,
        ],
        &mut operations,
    );
    diff_catalog(
        before,
        after,
        |s| &s.extensions,
        |v| &v.key,
        [
            OperationType::AddExtension,
            OperationType::AlterExtension,
            OperationType::DropExtension,
        ],
        &mut operations,
    );

    operations.sort_by(|left, right| {
        left.object.cmp(&right.object).then_with(|| {
            operation_order(left.operation_type).cmp(&operation_order(right.operation_type))
        })
    });

    operations
}

fn diff_catalog<T: Serialize + Eq, D: Evidence>(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
    objects: impl Fn(&schema_model::SchemaDefinition) -> &[T],
    key: impl Fn(&T) -> &ObjectKey,
    [add, modify, drop]: [OperationType; 3],
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let old: BTreeMap<_, _> = before
        .schemas
        .iter()
        .flat_map(&objects)
        .map(|item| (key(item), item))
        .collect();
    let new: BTreeMap<_, _> = after
        .schemas
        .iter()
        .flat_map(&objects)
        .map(|item| (key(item), item))
        .collect();
    for (name, current) in &new {
        let previous = old.get(name);
        if previous == Some(current) {
            continue;
        }
        operations.push(SchemaOperation {
            operation_type: if previous.is_some() { modify } else { add },
            object: (*name).clone(),
            risk: if previous.is_some() {
                RiskLevel::Medium
            } else {
                RiskLevel::Low
            },
            before: previous.map(D::json),
            after: Some(D::json(current)),
        });
    }
    for (name, previous) in old {
        if !new.contains_key(name) {
            operations.push(SchemaOperation {
                operation_type: drop,
                object: name.clone(),
                risk: RiskLevel::High,
                before: Some(D::json(previous)),
                after: None,
            });
        }
    }
}

fn program_unchanged(old: &ProgramDefinition, current: &ProgramDefinition) -> bool {
    if old == current {
        return true;
    }
    // Upgrade compatibility (R01): legacy snapshots stored MySQL events without
    // structured `event_meta`. Avoid false-positive AlterProgram diffs when only
    // `event_meta` is newly populated and all legacy fields are identical.
    if old.key.kind == ObjectKind::Event && old.event_meta.is_none() && current.event_meta.is_some()
    {
        return old.definition == current.definition
            && old.arguments == current.arguments
            && old.language == current.language
            && old.result_type == current.result_type
            && old.owner == current.owner
            && old.table == current.table
            && old.enabled == current.enabled
            && old.routine_meta == current.routine_meta;
    }
    // Upgrade compatibility: legacy snapshots stored functions/procedures without
    // structured `routine_meta`. Avoid false-positive AlterProgram diffs when only
    // `routine_meta` is newly populated and all legacy fields are identical.
    if matches!(old.key.kind, ObjectKind::Function | ObjectKind::Procedure)
        && old.routine_meta.is_none()
        && current.routine_meta.is_some()
    {
        return old.definition == current.definition
            && old.arguments == current.arguments
            && old.language == current.language
            && old.result_type == current.result_type
            && old.owner == current.owner
            && old.table == current.table
            && old.enabled == current.enabled
            && old.event_meta == current.event_meta;
    }
    false
}

fn view_unchanged(old: &ViewDefinition, current: &ViewDefinition) -> bool {
    if old == current {
        return true;
    }
    // Upgrade compatibility: legacy snapshots stored views without structured
    // `view_meta`. Avoid false-positive AlterView diffs when only `view_meta` is
    // newly populated and all legacy fields are identical.
    if old.view_meta.is_none() && current.view_meta.is_some() {
        return old.definition == current.definition
            && old.materialized == current.materialized
            && old.comment == current.comment
            && old.indexes == current.indexes;
    }
    false
}

fn diff_programs<D: Evidence>(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let previous: BTreeMap<_, _> = before
        .schemas
        .iter()
        .flat_map(|s| &s.programs)
        .map(|p| (p.key.clone(), p))
        .collect();
    let current: BTreeMap<_, _> = after
        .schemas
        .iter()
        .flat_map(|s| &s.programs)
        .map(|p| (p.key.clone(), p))
        .collect();
    for (key, value) in &current {
        let old = previous.get(key);
        if old.is_some_and(|old| program_unchanged(old, value)) {
            continue;
        }
        operations.push(SchemaOperation {
            object: key.clone(),
            operation_type: if old.is_some() {
                OperationType::AlterProgram
            } else {
                OperationType::AddProgram
            },
            risk: RiskLevel::Medium,
            before: old.map(D::json),
            after: Some(D::json(value)),
        });
    }
    for (key, value) in &previous {
        if !current.contains_key(key) {
            operations.push(SchemaOperation {
                object: key.clone(),
                operation_type: OperationType::DropProgram,
                risk: RiskLevel::High,
                before: Some(D::json(value)),
                after: None,
            });
        }
    }
    let deps = |snapshot: &DatabaseSnapshot| {
        let mut grouped: BTreeMap<ObjectKey, Vec<ObjectKey>> = BTreeMap::new();
        for edge in snapshot.schemas.iter().flat_map(|s| &s.dependencies) {
            grouped
                .entry(edge.source.clone())
                .or_default()
                .push(edge.target.clone());
        }
        for targets in grouped.values_mut() {
            targets.sort();
            targets.dedup();
        }
        grouped
    };
    let old = deps(before);
    let new = deps(after);
    let keys: std::collections::BTreeSet<_> = old.keys().chain(new.keys()).collect();
    for key in keys {
        if old.get(key) != new.get(key) {
            operations.push(SchemaOperation {
                object: key.clone(),
                operation_type: OperationType::AlterDependencies,
                risk: RiskLevel::Informational,
                before: old.get(key).map(D::json),
                after: new.get(key).map(D::json),
            });
        }
    }
}

fn diff_views<D: Evidence>(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let before_views = view_map(before);
    let after_views = view_map(after);
    for (key, current) in &after_views {
        match before_views.get(key) {
            None => operations.push(SchemaOperation {
                operation_type: OperationType::AddView,
                object: (*key).clone(),
                risk: RiskLevel::Low,
                before: None,
                after: Some(D::capture(current, || view_summary(current))),
            }),
            Some(previous) if !view_unchanged(previous, current) => {
                operations.push(SchemaOperation {
                    operation_type: OperationType::AlterView,
                    object: (*key).clone(),
                    risk: RiskLevel::Medium,
                    before: Some(D::capture(previous, || view_summary(previous))),
                    after: Some(D::capture(current, || view_summary(current))),
                });
            }
            Some(_) => {}
        }
    }
    for (key, previous) in &before_views {
        if !after_views.contains_key(key) {
            operations.push(SchemaOperation {
                operation_type: OperationType::DropView,
                object: (*key).clone(),
                risk: RiskLevel::Medium,
                before: Some(D::capture(previous, || view_summary(previous))),
                after: None,
            });
        }
    }
}

fn diff_enums<D: Evidence>(
    before: &DatabaseSnapshot,
    after: &DatabaseSnapshot,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let before_enums = enum_map(before);
    let after_enums = enum_map(after);
    for (key, current) in &after_enums {
        match before_enums.get(key) {
            None => operations.push(SchemaOperation {
                operation_type: OperationType::AddEnum,
                object: (*key).clone(),
                risk: RiskLevel::Low,
                before: None,
                after: Some(D::capture(current, || enum_summary(current))),
            }),
            Some(previous) if *previous != *current => operations.push(SchemaOperation {
                operation_type: OperationType::AlterEnum,
                object: (*key).clone(),
                risk: if previous
                    .values
                    .iter()
                    .all(|value| current.values.contains(value))
                {
                    RiskLevel::Medium
                } else {
                    RiskLevel::High
                },
                before: Some(D::capture(previous, || enum_summary(previous))),
                after: Some(D::capture(current, || enum_summary(current))),
            }),
            Some(_) => {}
        }
    }
    for (key, previous) in &before_enums {
        if !after_enums.contains_key(key) {
            operations.push(SchemaOperation {
                operation_type: OperationType::DropEnum,
                object: (*key).clone(),
                risk: RiskLevel::High,
                before: Some(D::capture(previous, || enum_summary(previous))),
                after: None,
            });
        }
    }
}

fn diff_table<D: Evidence>(
    before: &TableDefinition,
    after: &TableDefinition,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    if sqlite_structure_changed(before, after) {
        operations.push(SchemaOperation {
            operation_type: OperationType::AlterTable,
            object: after.key.clone(),
            risk: RiskLevel::Medium,
            before: sqlite_table_summary(before).as_ref().map(D::json),
            after: sqlite_table_summary(after).as_ref().map(D::json),
        });
    }
    if before
        .sqlite
        .as_ref()
        .is_some_and(|s| s.columns_unavailable)
        || after.sqlite.as_ref().is_some_and(|s| s.columns_unavailable)
    {
        // Missing module metadata is not evidence of dropped columns or constraints.
        return;
    }
    diff_columns(before, after, operations);
    diff_primary_key(before, after, operations);
    diff_named_objects(
        &before.key,
        ObjectKind::ForeignKey,
        &before.foreign_keys,
        &after.foreign_keys,
        OperationType::AddForeignKey,
        OperationType::DropForeignKey,
        RiskLevel::High,
        operations,
    );
    diff_named_objects(
        &before.key,
        ObjectKind::Index,
        &before.indexes,
        &after.indexes,
        OperationType::AddIndex,
        OperationType::DropIndex,
        RiskLevel::Medium,
        operations,
    );
    diff_named_objects(
        &before.key,
        ObjectKind::Constraint,
        &before.constraints,
        &after.constraints,
        OperationType::AddConstraint,
        OperationType::DropConstraint,
        RiskLevel::High,
        operations,
    );
}

fn sqlite_structure_changed(before: &TableDefinition, after: &TableDefinition) -> bool {
    match (&before.sqlite, &after.sqlite) {
        (Some(before), Some(after)) => {
            before.definition != after.definition
                || before.strict != after.strict
                || before.without_rowid != after.without_rowid
                || before.virtual_table != after.virtual_table
                || (!before.columns_unavailable
                    && !after.columns_unavailable
                    && (before.columns != after.columns || before.index_terms != after.index_terms))
        }
        (None, None) => false,
        _ => true,
    }
}

fn sqlite_table_summary(table: &TableDefinition) -> Option<serde_json::Value> {
    table.sqlite.as_ref().map(|metadata| {
        // Coverage diagnostics are not structural evidence. Include the compared
        // properties so an option change never produces identical Before/After text.
        serde_json::json!({
            "definition": metadata.definition,
            "strict": metadata.strict,
            "withoutRowid": metadata.without_rowid,
            "virtualTable": metadata.virtual_table,
            "columns": (!metadata.columns_unavailable).then_some(&metadata.columns),
            "indexTerms": (!metadata.columns_unavailable).then_some(&metadata.index_terms),
        })
    })
}

fn table_map(snapshot: &DatabaseSnapshot) -> BTreeMap<&ObjectKey, &TableDefinition> {
    snapshot
        .schemas
        .iter()
        .flat_map(|schema| &schema.tables)
        .map(|table| (&table.key, table))
        .collect()
}

fn view_map(snapshot: &DatabaseSnapshot) -> BTreeMap<&ObjectKey, &ViewDefinition> {
    snapshot
        .schemas
        .iter()
        .flat_map(|schema| &schema.views)
        .map(|view| (&view.key, view))
        .collect()
}

fn enum_map(snapshot: &DatabaseSnapshot) -> BTreeMap<&ObjectKey, &EnumDefinition> {
    snapshot
        .schemas
        .iter()
        .flat_map(|schema| &schema.enums)
        .map(|item| (&item.key, item))
        .collect()
}

fn diff_columns<D: Evidence>(
    before: &TableDefinition,
    after: &TableDefinition,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let before_columns: BTreeMap<&str, &ColumnDefinition> = before
        .columns
        .iter()
        .map(|column| (column.name.as_str(), column))
        .collect();
    let after_columns: BTreeMap<&str, &ColumnDefinition> = after
        .columns
        .iter()
        .map(|column| (column.name.as_str(), column))
        .collect();

    for (name, column) in &after_columns {
        let object = before.key.child(ObjectKind::Column, *name);
        match before_columns.get(name) {
            Some(previous) if *previous != *column => operations.push(SchemaOperation {
                operation_type: OperationType::AlterColumn,
                object,
                risk: altered_column_risk(previous, column),
                before: Some(D::capture(previous, || column_summary(previous))),
                after: Some(D::capture(column, || column_summary(column))),
            }),
            Some(_) | None => {}
        }
    }

    let removed = before_columns
        .iter()
        .filter(|(name, _)| !after_columns.contains_key(*name))
        .map(|(name, column)| (*name, *column))
        .collect::<Vec<_>>();
    let added = after_columns
        .iter()
        .filter(|(name, _)| !before_columns.contains_key(*name))
        .map(|(name, column)| (*name, *column))
        .collect::<Vec<_>>();
    let renames = removed
        .iter()
        .filter_map(|(old_name, old_column)| {
            let candidates = added
                .iter()
                .filter(|(_, new_column)| same_column_structure(old_column, new_column))
                .collect::<Vec<_>>();
            let candidate = candidates.first().filter(|_| candidates.len() == 1)?;
            let reverse_matches = removed
                .iter()
                .filter(|(_, candidate_old)| same_column_structure(candidate_old, candidate.1))
                .count();
            (reverse_matches == 1).then_some((*old_name, candidate.0))
        })
        .collect::<Vec<_>>();

    for (old_name, new_name) in &renames {
        let old_column = before_columns[old_name];
        let new_column = after_columns[new_name];
        operations.push(SchemaOperation {
            operation_type: OperationType::RenameColumn,
            object: before.key.child(ObjectKind::Column, *old_name),
            risk: RiskLevel::High,
            before: Some(D::capture(old_column, || {
                format!("{old_name}: {}", column_summary(old_column))
            })),
            after: Some(D::capture(new_column, || {
                format!("{new_name}: {}", column_summary(new_column))
            })),
        });
    }

    for (name, column) in &added {
        if !renames.iter().any(|(_, new_name)| new_name == name) {
            operations.push(SchemaOperation {
                operation_type: OperationType::AddColumn,
                object: after.key.child(ObjectKind::Column, *name),
                risk: if column.nullable || column.default_value.is_some() {
                    RiskLevel::Low
                } else {
                    RiskLevel::Medium
                },
                before: None,
                after: Some(D::capture(column, || column_summary(column))),
            });
        }
    }

    for (name, column) in &before_columns {
        if !after_columns.contains_key(name)
            && !renames.iter().any(|(old_name, _)| old_name == name)
        {
            operations.push(SchemaOperation {
                operation_type: OperationType::DropColumn,
                object: before.key.child(ObjectKind::Column, *name),
                risk: RiskLevel::High,
                before: Some(D::capture(column, || column_summary(column))),
                after: None,
            });
        }
    }
}

fn same_column_structure(left: &ColumnDefinition, right: &ColumnDefinition) -> bool {
    left.formatted_type == right.formatted_type
        && left.type_schema == right.type_schema
        && left.type_name == right.type_name
        && left.nullable == right.nullable
        && left.default_value == right.default_value
        && left.identity == right.identity
        && left.generated == right.generated
        && left.comment == right.comment
}

fn altered_column_risk(before: &ColumnDefinition, after: &ColumnDefinition) -> RiskLevel {
    if before.formatted_type != after.formatted_type || (before.nullable && !after.nullable) {
        RiskLevel::High
    } else if before.default_value != after.default_value {
        RiskLevel::Medium
    } else {
        RiskLevel::Low
    }
}

fn diff_primary_key<D: Evidence>(
    before: &TableDefinition,
    after: &TableDefinition,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    if before.primary_key == after.primary_key {
        return;
    }
    if let Some(primary_key) = &before.primary_key {
        operations.push(SchemaOperation {
            operation_type: OperationType::DropPrimaryKey,
            object: before.key.child(ObjectKind::PrimaryKey, &primary_key.name),
            risk: RiskLevel::High,
            before: Some(D::capture(primary_key, || primary_key.summary())),
            after: after
                .primary_key
                .as_ref()
                .filter(|next| next.name == primary_key.name)
                .and_then(D::replacement_side),
        });
    }
    if let Some(primary_key) = &after.primary_key {
        operations.push(SchemaOperation {
            operation_type: OperationType::AddPrimaryKey,
            object: after.key.child(ObjectKind::PrimaryKey, &primary_key.name),
            risk: RiskLevel::Medium,
            before: before
                .primary_key
                .as_ref()
                .filter(|old| old.name == primary_key.name)
                .and_then(D::replacement_side),
            after: Some(D::capture(primary_key, || primary_key.summary())),
        });
    }
}

trait NamedSchemaObject {
    fn name(&self) -> &str;
    fn summary(&self) -> String;
}

impl NamedSchemaObject for PrimaryKeyDefinition {
    fn name(&self) -> &str {
        &self.name
    }

    fn summary(&self) -> String {
        self.columns.join(", ")
    }
}

impl NamedSchemaObject for ForeignKeyDefinition {
    fn name(&self) -> &str {
        &self.name
    }

    fn summary(&self) -> String {
        format!(
            "({}) -> {}.{}({})",
            self.columns.join(", "),
            self.referenced_schema,
            self.referenced_table,
            self.referenced_columns.join(", ")
        )
    }
}

impl NamedSchemaObject for IndexDefinition {
    fn name(&self) -> &str {
        &self.name
    }

    fn summary(&self) -> String {
        self.definition
            .clone()
            .unwrap_or_else(|| format!("{} ({})", self.method, self.columns.join(", ")))
    }
}

impl NamedSchemaObject for ConstraintDefinition {
    fn name(&self) -> &str {
        &self.name
    }

    fn summary(&self) -> String {
        self.definition.clone()
    }
}

#[allow(clippy::too_many_arguments)]
fn diff_named_objects<T: NamedSchemaObject + Eq + Serialize, D: Evidence>(
    table_key: &ObjectKey,
    object_kind: ObjectKind,
    before: &[T],
    after: &[T],
    add_operation: OperationType,
    drop_operation: OperationType,
    drop_risk: RiskLevel,
    operations: &mut Vec<SchemaOperation<D>>,
) {
    let before_objects: BTreeMap<&str, &T> =
        before.iter().map(|item| (item.name(), item)).collect();
    let after_objects: BTreeMap<&str, &T> = after.iter().map(|item| (item.name(), item)).collect();

    for (name, previous) in &before_objects {
        match after_objects.get(name) {
            None => operations.push(SchemaOperation {
                operation_type: drop_operation,
                object: table_key.child(object_kind, *name),
                risk: drop_risk,
                before: Some(D::capture(previous, || previous.summary())),
                after: None,
            }),
            Some(current) if *previous != *current => {
                operations.push(SchemaOperation {
                    operation_type: drop_operation,
                    object: table_key.child(object_kind, *name),
                    risk: drop_risk,
                    before: Some(D::capture(previous, || previous.summary())),
                    after: D::replacement_side(current),
                });
                operations.push(SchemaOperation {
                    operation_type: add_operation,
                    object: table_key.child(object_kind, *name),
                    // A replacement must not allow the new FK target or cascade
                    // rule to bypass individual review via the batch action.
                    risk: if object_kind == ObjectKind::ForeignKey {
                        RiskLevel::High
                    } else {
                        RiskLevel::Low
                    },
                    before: D::replacement_side(previous),
                    after: Some(D::capture(current, || current.summary())),
                });
            }
            Some(_) => {}
        }
    }

    for (name, current) in &after_objects {
        if !before_objects.contains_key(name) {
            operations.push(SchemaOperation {
                operation_type: add_operation,
                object: table_key.child(object_kind, *name),
                risk: RiskLevel::Low,
                before: None,
                after: Some(D::capture(current, || current.summary())),
            });
        }
    }
}

fn table_summary(table: &TableDefinition) -> String {
    format!("{} columns", table.columns.len())
}

fn column_summary(column: &ColumnDefinition) -> String {
    format!(
        "{}{}",
        column.formatted_type,
        if column.nullable {
            " nullable"
        } else {
            " not null"
        }
    )
}

fn view_summary(view: &ViewDefinition) -> String {
    format!(
        "{}: {}",
        if view.materialized {
            "materialized view"
        } else {
            "view"
        },
        view.definition
    )
}

fn enum_summary(item: &EnumDefinition) -> String {
    item.values.join(", ")
}

const fn operation_order(operation: OperationType) -> u8 {
    match operation {
        OperationType::AddTable => 0,
        OperationType::DropTable => 1,
        OperationType::AddColumn => 2,
        OperationType::DropColumn => 3,
        OperationType::RenameColumn => 4,
        OperationType::AlterColumn => 5,
        OperationType::AddPrimaryKey => 6,
        OperationType::DropPrimaryKey => 7,
        OperationType::AddForeignKey => 8,
        OperationType::DropForeignKey => 9,
        OperationType::AddIndex => 10,
        OperationType::DropIndex => 11,
        OperationType::AddConstraint => 12,
        OperationType::DropConstraint => 13,
        OperationType::AddView => 14,
        OperationType::DropView => 15,
        OperationType::AlterView => 16,
        OperationType::AddEnum => 17,
        OperationType::DropEnum => 18,
        OperationType::AlterEnum => 19,
        OperationType::AddProgram => 20,
        OperationType::DropProgram => 21,
        OperationType::AlterProgram => 22,
        OperationType::AlterDependencies => 23,
        OperationType::AlterTable => 24,
        OperationType::AddSequence => 25,
        OperationType::DropSequence => 26,
        OperationType::AlterSequence => 27,
        OperationType::AddCustomType => 28,
        OperationType::DropCustomType => 29,
        OperationType::AlterCustomType => 30,
        OperationType::AddExtension => 31,
        OperationType::DropExtension => 32,
        OperationType::AlterExtension => 33,
    }
}

#[cfg(test)]
mod tests {
    use schema_model::{
        DatabaseInfo, DatabaseType, EnumDefinition, IndexDefinition, ObjectKey, ObjectKind,
        SchemaDefinition, TableDefinition,
    };

    use super::*;

    fn snapshot_with_table(table: TableDefinition) -> DatabaseSnapshot {
        DatabaseSnapshot::new(
            Uuid::nil(),
            DatabaseInfo {
                name: "app".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                programs: Vec::new(),
                dependencies: Vec::new(),
                name: "public".into(),
                tables: vec![table],
                views: Vec::new(),
                enums: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        )
    }

    fn column(name: &str, nullable: bool) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            ordinal_position: 1,
            formatted_type: "text".into(),
            type_schema: "pg_catalog".into(),
            type_name: "text".into(),
            nullable,
            default_value: None,
            identity: None,
            generated: false,
            comment: None,
        }
    }

    #[test]
    fn postgres_catalog_changes_are_not_reported_as_empty() {
        use schema_model::{CustomTypeDefinition, ExtensionDefinition, SequenceDefinition};
        let empty = snapshot_with_table(TableDefinition::empty("public", "orders"));
        let mut initial = empty.clone();
        let schema = &mut initial.schemas[0];
        schema.sequences.push(SequenceDefinition {
            key: ObjectKey::new(ObjectKind::Sequence, "public", "order_ids"),
            data_type: "bigint".into(),
            start_value: 1,
            min_value: 1,
            max_value: i64::MAX,
            increment_by: 1,
            cycle: false,
            cache_size: 1,
            owned_by: None,
            owner: None,
            comment: None,
        });
        schema.custom_types.push(CustomTypeDefinition {
            key: ObjectKey::new(ObjectKind::CustomType, "public", "price"),
            type_kind: "domain".into(),
            definition: Some("CHECK (value > 0)".into()),
            owner: None,
            comment: None,
        });
        schema.extensions.push(ExtensionDefinition {
            key: ObjectKey::new(ObjectKind::Extension, "public", "inventory"),
            version: "1".into(),
            relocatable: false,
            installed_schema: Some("public".into()),
            comment: None,
        });
        let mut updated = initial.clone();
        updated.schemas[0].sequences[0].increment_by = 2;
        updated.schemas[0].custom_types[0].definition = Some("CHECK (value > 100)".into());
        updated.schemas[0].extensions[0].version = "2".into();

        for (old, new, verb) in [
            (&empty, &initial, "add"),
            (&initial, &updated, "alter"),
            (&updated, &empty, "drop"),
        ] {
            let changes = diff_snapshots(old, new);
            assert_eq!(changes.operations.len(), 3);
            for (op, kind) in changes
                .operations
                .iter()
                .zip(["Sequence", "CustomType", "Extension"])
            {
                assert_eq!(
                    serde_json::to_value(op.operation_type).unwrap(),
                    format!("{verb}{kind}")
                );
                assert_ne!(op.before, op.after);
                if verb == "drop" {
                    assert_eq!(op.risk, RiskLevel::High);
                }
            }
        }
        assert!(diff_snapshots(&updated, &updated).operations.is_empty());
    }

    #[test]
    fn foreign_key_replacement_preserves_both_sides_in_local_review_only() {
        use schema_model::{MatchType, ReferentialAction};
        let mut table = TableDefinition::empty("public", "orders");
        let no_fk = snapshot_with_table(table.clone());
        table.foreign_keys.push(ForeignKeyDefinition {
            name: "orders_owner".into(),
            columns: vec!["tenant".into(), "owner_id".into()],
            referenced_schema: "public".into(),
            referenced_table: "users".into(),
            referenced_columns: vec!["tenant".into(), "id".into()],
            on_update: ReferentialAction::NoAction,
            on_delete: ReferentialAction::Restrict,
            match_type: MatchType::Simple,
            deferrable: false,
            initially_deferred: false,
        });
        let before = snapshot_with_table(table.clone());
        let added = review_operations(&no_fk, &before);
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].operation_type, OperationType::AddForeignKey);
        assert_eq!(added[0].risk, RiskLevel::Low);
        table.foreign_keys[0].on_delete = ReferentialAction::Cascade;
        let after = snapshot_with_table(table);
        let review = review_operations(&before, &after);
        assert_eq!(review.len(), 2);
        for op in &review {
            assert_eq!(op.risk, RiskLevel::High);
            assert_eq!(op.before.as_ref().unwrap()["onDelete"], "restrict");
            assert_eq!(op.after.as_ref().unwrap()["onDelete"], "cascade");
        }
        let summary = diff_snapshots(&before, &after);
        for (op, detail) in summary.operations.iter().zip(&review) {
            assert_eq!(op.operation_type, detail.operation_type);
            assert_eq!(op.risk, detail.risk);
            assert_ne!(op.before.is_some(), op.after.is_some());
        }
    }

    #[test]
    fn sqlite_options_are_compared_but_unavailable_columns_are_not_deletions() {
        let mut table = TableDefinition::empty("main", "items");
        table.columns.push(column("value", true));
        table.sqlite = Some(schema_model::SqliteTableMetadata {
            definition: "CREATE TABLE items(value TEXT)".into(),
            strict: false,
            without_rowid: false,
            virtual_table: false,
            diagnostics: Vec::new(),
            columns: BTreeMap::new(),
            index_terms: BTreeMap::new(),
            columns_unavailable: false,
        });
        let mut changed = table.clone();
        changed.sqlite.as_mut().unwrap().strict = true;
        changed
            .sqlite
            .as_mut()
            .unwrap()
            .definition
            .push_str(" STRICT");
        let diff = diff_snapshots(
            &snapshot_with_table(table.clone()),
            &snapshot_with_table(changed),
        );
        assert_eq!(diff.operations.len(), 1);
        assert_eq!(diff.operations[0].operation_type, OperationType::AlterTable);
        assert_ne!(diff.operations[0].before, diff.operations[0].after);
        let mut incomplete = table.clone();
        incomplete.sqlite.as_mut().unwrap().columns_unavailable = true;
        incomplete
            .sqlite
            .as_mut()
            .unwrap()
            .diagnostics
            .push("Module unavailable".into());
        incomplete.columns.clear();
        for (before, after) in [(&table, &incomplete), (&incomplete, &table)] {
            let diff = diff_snapshots(
                &snapshot_with_table(before.clone()),
                &snapshot_with_table(after.clone()),
            );
            assert!(diff.operations.is_empty());
        }
        incomplete
            .sqlite
            .as_mut()
            .unwrap()
            .definition
            .push_str(" /* changed */");
        let diff = diff_snapshots(
            &snapshot_with_table(table.clone()),
            &snapshot_with_table(incomplete),
        );
        assert_eq!(diff.operations.len(), 1);
        assert_eq!(diff.operations[0].operation_type, OperationType::AlterTable);

        let mut diagnostic_only = table.clone();
        diagnostic_only
            .sqlite
            .as_mut()
            .unwrap()
            .diagnostics
            .push("More detailed coverage".into());
        let diff = diff_snapshots(
            &snapshot_with_table(table.clone()),
            &snapshot_with_table(diagnostic_only),
        );
        assert!(diff.operations.is_empty());

        let mut option_only = table.clone();
        option_only.sqlite.as_mut().unwrap().strict = true;
        let diff = diff_snapshots(
            &snapshot_with_table(table),
            &snapshot_with_table(option_only),
        );
        assert_eq!(diff.operations.len(), 1);
        assert_ne!(diff.operations[0].before, diff.operations[0].after);
    }

    #[test]
    fn detects_added_and_dropped_tables() {
        let before = snapshot_with_table(TableDefinition::empty("public", "users"));
        let after = snapshot_with_table(TableDefinition::empty("public", "accounts"));

        let changes = diff_snapshots(&before, &after);

        assert_eq!(changes.operations.len(), 2);
        assert!(changes.operations.iter().any(|change| {
            change.operation_type == OperationType::DropTable && change.risk == RiskLevel::High
        }));
        assert!(
            changes
                .operations
                .iter()
                .any(|change| change.operation_type == OperationType::AddTable)
        );
    }

    #[test]
    fn making_a_column_not_null_is_high_risk() {
        let mut before_table = TableDefinition::empty("public", "users");
        before_table.columns.push(column("email", true));
        let mut after_table = before_table.clone();
        after_table.columns[0].nullable = false;

        let changes = diff_snapshots(
            &snapshot_with_table(before_table),
            &snapshot_with_table(after_table),
        );

        assert_eq!(changes.operations.len(), 1);
        assert_eq!(
            changes.operations[0].operation_type,
            OperationType::AlterColumn
        );
        assert_eq!(changes.operations[0].risk, RiskLevel::High);
    }

    #[test]
    fn detects_an_unambiguous_column_rename() {
        let mut before_table = TableDefinition::empty("public", "users");
        before_table.columns.push(column("display_name", false));
        let mut after_table = before_table.clone();
        after_table.columns[0].name = "full_name".into();

        let changes = diff_snapshots(
            &snapshot_with_table(before_table),
            &snapshot_with_table(after_table),
        );

        assert_eq!(changes.operations.len(), 1);
        assert_eq!(
            changes.operations[0].operation_type,
            OperationType::RenameColumn
        );
        assert_eq!(changes.operations[0].object.name, "display_name");
        assert!(
            changes.operations[0]
                .after
                .as_deref()
                .is_some_and(|summary| summary.starts_with("full_name:"))
        );
    }

    #[test]
    fn keeps_add_and_drop_when_a_column_rename_is_ambiguous() {
        let mut before_table = TableDefinition::empty("public", "users");
        before_table.columns.push(column("first_name", false));
        before_table.columns.push(column("last_name", false));
        let mut after_table = TableDefinition::empty("public", "users");
        after_table.columns.push(column("given_name", false));
        after_table.columns.push(column("family_name", false));

        let changes = diff_snapshots(
            &snapshot_with_table(before_table),
            &snapshot_with_table(after_table),
        );

        assert_eq!(changes.operations.len(), 4);
        assert!(
            !changes
                .operations
                .iter()
                .any(|operation| operation.operation_type == OperationType::RenameColumn)
        );
    }

    #[test]
    fn dropping_an_index_is_medium_risk() {
        let mut before_table = TableDefinition::empty("public", "users");
        before_table.indexes.push(IndexDefinition {
            definition: None,
            name: "users_email_idx".into(),
            method: "btree".into(),
            columns: vec!["email".into()],
            unique: false,
            primary: false,
            predicate: None,
        });
        let after_table = TableDefinition::empty("public", "users");

        let changes = diff_snapshots(
            &snapshot_with_table(before_table),
            &snapshot_with_table(after_table),
        );

        assert_eq!(changes.operations.len(), 1);
        assert_eq!(
            changes.operations[0].operation_type,
            OperationType::DropIndex
        );
        assert_eq!(changes.operations[0].risk, RiskLevel::Medium);
    }

    #[test]
    fn removing_an_enum_value_is_high_risk() {
        let before = DatabaseSnapshot::new(
            Uuid::nil(),
            DatabaseInfo {
                name: "app".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                programs: Vec::new(),
                dependencies: Vec::new(),
                name: "public".into(),
                tables: Vec::new(),
                views: Vec::new(),
                enums: vec![EnumDefinition {
                    key: ObjectKey::new(ObjectKind::Enum, "public", "status"),
                    values: vec!["draft".into(), "paid".into()],
                }],
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        let mut after = before.clone();
        after.id = Uuid::new_v4();
        after.schemas[0].enums[0].values = vec!["paid".into()];

        let changes = diff_snapshots(&before, &after);

        assert_eq!(changes.operations.len(), 1);
        assert_eq!(
            changes.operations[0].operation_type,
            OperationType::AlterEnum
        );
        assert_eq!(changes.operations[0].risk, RiskLevel::High);
    }
}

#[cfg(test)]
mod program_tests {
    use super::*;
    use schema_model::{
        DatabaseInfo, DatabaseType, MySqlEventMetadata, ObjectDependency, ProgramDefinition,
        RoutineMetadata, SchemaDefinition, ViewMetadata,
    };
    #[test]
    fn tracks_program_definition_and_dependency_changes() {
        let mut schema = SchemaDefinition::empty("app");
        let key = ObjectKey::new(ObjectKind::Function, "app", "total()");
        schema.programs.push(ProgramDefinition {
            key: key.clone(),
            definition: Some("SELECT 1".into()),
            arguments: String::new(),
            language: "sql".into(),
            result_type: Some("integer".into()),
            owner: "test".into(),
            table: None,
            enabled: None,
            event_meta: None,
            routine_meta: None,
        });
        let before = DatabaseSnapshot::new(
            Uuid::nil(),
            DatabaseInfo {
                name: "test".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![schema],
        );
        let mut after = before.clone();
        after.schemas[0].programs[0].definition = Some("SELECT count(*) FROM app.orders".into());
        after.schemas[0].dependencies.push(ObjectDependency {
            source: key,
            target: ObjectKey::table("app", "orders"),
        });
        let diff = diff_snapshots(&before, &after);
        assert!(
            diff.operations
                .iter()
                .any(|o| o.operation_type == OperationType::AlterProgram)
        );
        assert!(
            diff.operations
                .iter()
                .any(|o| o.operation_type == OperationType::AlterDependencies)
        );
        assert!(diff_snapshots(&after, &after).operations.is_empty());
        after.schemas[0].programs.clear();
        assert!(
            diff_snapshots(&before, &after)
                .operations
                .iter()
                .any(
                    |o| o.operation_type == OperationType::DropProgram && o.risk == RiskLevel::High
                )
        );
    }
    #[test]
    fn old_snapshot_schema_defaults_are_empty() {
        let schema: SchemaDefinition =
            serde_json::from_str(r#"{"name":"app","tables":[],"views":[],"enums":[]}"#).unwrap();
        assert!(schema.programs.is_empty());
        assert!(schema.dependencies.is_empty());
        assert_eq!(
            serde_json::to_value(schema).unwrap(),
            serde_json::json!({"name":"app","tables":[],"views":[],"enums":[]})
        );
    }

    fn mysql_event_snapshot(event: ProgramDefinition) -> DatabaseSnapshot {
        let mut schema = SchemaDefinition::empty("app");
        schema.programs.push(event);
        DatabaseSnapshot::new(
            Uuid::nil(),
            DatabaseInfo {
                name: "app".into(),
                database_type: DatabaseType::MySql,
                version: "8.0".into(),
            },
            vec![schema],
        )
    }

    fn sample_event_meta() -> MySqlEventMetadata {
        MySqlEventMetadata {
            definer: "admin@%".into(),
            status: "ENABLED".into(),
            on_completion: "PRESERVE".into(),
            schedule_type: "RECURRING".into(),
            execute_at: None,
            interval_value: Some("1".into()),
            interval_field: Some("DAY".into()),
            starts: Some("2026-01-01 00:00:00".into()),
            ends: None,
            time_zone: "+08:00".into(),
            comment: "Nightly cleanup".into(),
            body: Some("DELETE FROM app.sessions WHERE expired = 1".into()),
        }
    }

    #[test]
    fn mysql_event_upgrade_from_legacy_without_event_meta_emits_no_false_diff() {
        let legacy_event = ProgramDefinition {
            key: ObjectKey::new(ObjectKind::Event, "app", "nightly_cleanup"),
            definition: Some(
                "-- Schedule: EVERY 1 DAY STARTS 2026-01-01 00:00:00\n-- Time zone: +08:00 · On completion: PRESERVE\n\nDELETE FROM app.sessions WHERE expired = 1"
                    .into(),
            ),
            arguments: String::new(),
            language: "SQL".into(),
            result_type: None,
            owner: "admin@%".into(),
            table: None,
            enabled: Some("ENABLED".into()),
            event_meta: None,
            routine_meta: None,
        };
        let mut upgraded_event = legacy_event.clone();
        upgraded_event.event_meta = Some(sample_event_meta());

        let before = mysql_event_snapshot(legacy_event);
        let after = mysql_event_snapshot(upgraded_event);
        let diff = diff_snapshots(&before, &after);
        assert!(
            diff.operations.is_empty(),
            "upgrading legacy snapshot to structured event_meta must not emit false AlterProgram"
        );
    }

    #[test]
    fn mysql_event_upgrade_still_detects_real_legacy_field_changes() {
        let legacy_event = ProgramDefinition {
            key: ObjectKey::new(ObjectKind::Event, "app", "nightly_cleanup"),
            definition: Some(
                "-- Schedule: EVERY 1 DAY\n-- Time zone: +08:00 · On completion: PRESERVE".into(),
            ),
            arguments: String::new(),
            language: "SQL".into(),
            result_type: None,
            owner: "admin@%".into(),
            table: None,
            enabled: Some("ENABLED".into()),
            event_meta: None,
            routine_meta: None,
        };
        let mut changed_event = legacy_event.clone();
        changed_event.enabled = Some("DISABLED".into());
        let mut meta = sample_event_meta();
        meta.status = "DISABLED".into();
        changed_event.event_meta = Some(meta);

        let diff = diff_snapshots(
            &mysql_event_snapshot(legacy_event),
            &mysql_event_snapshot(changed_event),
        );
        assert_eq!(diff.operations.len(), 1);
        assert_eq!(
            diff.operations[0].operation_type,
            OperationType::AlterProgram
        );
    }

    #[test]
    fn mysql_event_structured_metadata_changes_emit_alter_program() {
        let base_event = ProgramDefinition {
            key: ObjectKey::new(ObjectKind::Event, "app", "nightly_cleanup"),
            definition: Some(
                "-- Schedule: EVERY 1 DAY\n-- Time zone: +08:00 · On completion: PRESERVE\n\nDELETE FROM app.sessions WHERE expired = 1"
                    .into(),
            ),
            arguments: String::new(),
            language: "SQL".into(),
            result_type: None,
            owner: "admin@%".into(),
            table: None,
            enabled: Some("ENABLED".into()),
            event_meta: Some(sample_event_meta()),
            routine_meta: None,
        };

        let mut comment_changed = base_event.clone();
        comment_changed.event_meta.as_mut().unwrap().comment = "Updated cleanup comment".into();
        let comment_diff = diff_snapshots(
            &mysql_event_snapshot(base_event.clone()),
            &mysql_event_snapshot(comment_changed),
        );
        assert_eq!(comment_diff.operations.len(), 1);
        assert_eq!(
            comment_diff.operations[0].operation_type,
            OperationType::AlterProgram
        );

        let mut schedule_changed = base_event.clone();
        schedule_changed.event_meta.as_mut().unwrap().interval_value = Some("2".into());
        let schedule_diff = diff_snapshots(
            &mysql_event_snapshot(base_event),
            &mysql_event_snapshot(schedule_changed),
        );
        assert_eq!(schedule_diff.operations.len(), 1);
        assert_eq!(
            schedule_diff.operations[0].operation_type,
            OperationType::AlterProgram
        );
    }

    fn view_snapshot(view: ViewDefinition) -> DatabaseSnapshot {
        let mut schema = SchemaDefinition::empty("public");
        schema.views.push(view);
        DatabaseSnapshot::new(
            Uuid::nil(),
            DatabaseInfo {
                name: "app".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![schema],
        )
    }

    #[test]
    fn view_upgrade_from_legacy_without_view_meta_emits_no_false_diff() {
        let legacy_view = ViewDefinition {
            indexes: Vec::new(),
            key: ObjectKey::new(ObjectKind::View, "public", "active_users"),
            definition: "SELECT id FROM users WHERE active = true".into(),
            materialized: false,
            comment: Some("Active accounts".into()),
            view_meta: None,
        };
        let mut upgraded_view = legacy_view.clone();
        upgraded_view.view_meta = Some(ViewMetadata {
            algorithm: None,
            definer: None,
            sql_security: None,
            check_option: Some("LOCAL".into()),
            security_invoker: Some(true),
            security_barrier: Some(false),
        });

        let diff = diff_snapshots(
            &view_snapshot(legacy_view.clone()),
            &view_snapshot(upgraded_view.clone()),
        );
        assert!(
            diff.operations.is_empty(),
            "upgrading legacy snapshot to structured view_meta must not emit false AlterView"
        );

        let mut definition_changed = upgraded_view.clone();
        definition_changed.definition = "SELECT id, email FROM users WHERE active = true".into();
        let legacy_diff = diff_snapshots(
            &view_snapshot(legacy_view),
            &view_snapshot(definition_changed),
        );
        assert_eq!(legacy_diff.operations.len(), 1);
        assert_eq!(
            legacy_diff.operations[0].operation_type,
            OperationType::AlterView
        );

        let mut meta_changed = upgraded_view.clone();
        meta_changed.view_meta.as_mut().unwrap().security_barrier = Some(true);
        let meta_diff = diff_snapshots(&view_snapshot(upgraded_view), &view_snapshot(meta_changed));
        assert_eq!(meta_diff.operations.len(), 1);
        assert_eq!(
            meta_diff.operations[0].operation_type,
            OperationType::AlterView
        );
    }

    #[test]
    fn routine_upgrade_from_legacy_without_routine_meta_emits_no_false_diff() {
        let legacy_routine = ProgramDefinition {
            key: ObjectKey::new(ObjectKind::Function, "app", "calc_tax"),
            definition: Some("RETURN amount * 0.1;".into()),
            arguments: "IN amount decimal(10,2)".into(),
            language: "SQL".into(),
            result_type: Some("decimal(10,2)".into()),
            owner: "admin@%".into(),
            table: None,
            enabled: None,
            event_meta: None,
            routine_meta: None,
        };
        let mut upgraded_routine = legacy_routine.clone();
        upgraded_routine.routine_meta = Some(RoutineMetadata {
            security_type: Some("DEFINER".into()),
            deterministic: Some(true),
            sql_data_access: Some("NO SQL".into()),
            comment: Some("Tax calculation".into()),
        });

        let diff = diff_snapshots(
            &mysql_event_snapshot(legacy_routine.clone()),
            &mysql_event_snapshot(upgraded_routine.clone()),
        );
        assert!(
            diff.operations.is_empty(),
            "upgrading legacy snapshot to structured routine_meta must not emit false AlterProgram"
        );

        let mut body_changed = upgraded_routine.clone();
        body_changed.definition = Some("RETURN amount * 0.2;".into());
        let legacy_diff = diff_snapshots(
            &mysql_event_snapshot(legacy_routine),
            &mysql_event_snapshot(body_changed),
        );
        assert_eq!(legacy_diff.operations.len(), 1);
        assert_eq!(
            legacy_diff.operations[0].operation_type,
            OperationType::AlterProgram
        );

        let mut meta_changed = upgraded_routine.clone();
        meta_changed.routine_meta.as_mut().unwrap().deterministic = Some(false);
        let meta_diff = diff_snapshots(
            &mysql_event_snapshot(upgraded_routine),
            &mysql_event_snapshot(meta_changed),
        );
        assert_eq!(meta_diff.operations.len(), 1);
        assert_eq!(
            meta_diff.operations[0].operation_type,
            OperationType::AlterProgram
        );
    }
}
