//! Database-independent schema types shared by the desktop and cloud runtimes.

use std::cmp::Ordering;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

/// Errors produced while canonicalizing or fingerprinting a schema snapshot.
#[derive(Debug, Error)]
pub enum SchemaModelError {
    #[error("failed to serialize canonical schema: {0}")]
    Serialization(#[from] serde_json::Error),
}

/// A stable, database-qualified key for an object across snapshots.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectKey {
    pub kind: ObjectKind,
    pub schema: String,
    pub name: String,
}

impl ObjectKey {
    pub fn new(kind: ObjectKind, schema: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            kind,
            schema: schema.into(),
            name: name.into(),
        }
    }

    pub fn table(schema: impl Into<String>, name: impl Into<String>) -> Self {
        Self::new(ObjectKind::Table, schema, name)
    }

    #[must_use]
    pub fn child(&self, kind: ObjectKind, name: impl Into<String>) -> Self {
        Self {
            kind,
            schema: format!("{}.{}", self.schema, self.name),
            name: name.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObjectKind {
    Schema,
    Function,
    Procedure,
    Trigger,
    Event,
    Sequence,
    CustomType,
    Extension,
    Table,
    View,
    Enum,
    Column,
    PrimaryKey,
    ForeignKey,
    Index,
    Constraint,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub database_type: DatabaseType,
    pub version: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseType {
    #[default]
    PostgreSql,
    MySql,
    Sqlite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteFile {
    pub path: String,
    /// A separately selected directory granting access to WAL sidecars on macOS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_directory: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionEnvironment {
    Production,
    Staging,
    Development,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite: Option<SqliteFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_sync: Option<ConnectionSyncIdentity>,
    /// Local provenance for a database opened from a saved server connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_source_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<ConnectionEnvironment>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only_lock: bool,
    pub id: Uuid,
    pub display_name: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    #[serde(default)]
    pub database_type: DatabaseType,
    pub ssl_mode: SslMode,
    #[serde(default)]
    pub security: ConnectionSecurity,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl DataSourceProfile {
    #[must_use]
    pub fn is_server_connection(&self) -> bool {
        matches!(
            self.database_type,
            DatabaseType::MySql | DatabaseType::PostgreSql
        ) && self.database.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSyncIdentity {
    pub origin_id: Uuid,
    pub pending: bool,
}

/// Local certificate and SSH paths only; key material is never serialized.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSecurity {
    #[serde(default)]
    pub tls: TlsConfig,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsConfig {
    pub ca_certificate: Option<String>,
    pub client_certificate: Option<String>,
    pub client_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub authentication: SshAuthentication,
    pub private_key: Option<String>,
    pub known_hosts: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshAuthentication {
    Agent,
    PrivateKey,
    Password,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseSnapshot {
    pub id: Uuid,
    pub source_id: Uuid,
    pub captured_at: DateTime<Utc>,
    pub fingerprint: String,
    pub database: DatabaseInfo,
    pub schemas: Vec<SchemaDefinition>,
}

impl DatabaseSnapshot {
    pub fn new(source_id: Uuid, database: DatabaseInfo, schemas: Vec<SchemaDefinition>) -> Self {
        Self {
            id: Uuid::new_v4(),
            source_id,
            captured_at: Utc::now(),
            fingerprint: String::new(),
            database,
            schemas,
        }
    }

    /// Sorts all unordered collections and derives a content-only SHA-256 fingerprint.
    ///
    /// # Errors
    ///
    /// Returns [`SchemaModelError::Serialization`] if the canonical model cannot be
    /// encoded as JSON before hashing.
    pub fn canonicalize(&mut self) -> Result<(), SchemaModelError> {
        for schema in &mut self.schemas {
            schema.canonicalize();
        }
        self.schemas
            .sort_by(|left, right| left.name.cmp(&right.name));

        let canonical = CanonicalSnapshot {
            database: &self.database,
            schemas: &self.schemas,
        };
        let bytes = serde_json::to_vec(&canonical)?;
        self.fingerprint = hex::encode(Sha256::digest(bytes));
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalSnapshot<'a> {
    database: &'a DatabaseInfo,
    schemas: &'a [SchemaDefinition],
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDefinition {
    pub name: String,
    pub tables: Vec<TableDefinition>,
    pub views: Vec<ViewDefinition>,
    pub enums: Vec<EnumDefinition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub programs: Vec<ProgramDefinition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<ObjectDependency>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sequences: Vec<SequenceDefinition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom_types: Vec<CustomTypeDefinition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<ExtensionDefinition>,
}

impl SchemaDefinition {
    pub fn empty(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            tables: Vec::new(),
            views: Vec::new(),
            enums: Vec::new(),
            programs: Vec::new(),
            dependencies: Vec::new(),
            sequences: Vec::new(),
            custom_types: Vec::new(),
            extensions: Vec::new(),
        }
    }

    fn canonicalize(&mut self) {
        for table in &mut self.tables {
            table.canonicalize();
        }
        self.tables.sort_by(|left, right| left.key.cmp(&right.key));
        for view in &mut self.views {
            view.indexes.sort_by(|a, b| a.name.cmp(&b.name));
        }
        self.views.sort_by(|left, right| left.key.cmp(&right.key));
        self.programs.sort_by(|a, b| a.key.cmp(&b.key));
        self.dependencies.sort();
        self.dependencies.dedup();
        self.enums.sort_by(|left, right| left.key.cmp(&right.key));
        self.sequences
            .sort_by(|left, right| left.key.cmp(&right.key));
        self.custom_types
            .sort_by(|left, right| left.key.cmp(&right.key));
        self.extensions
            .sort_by(|left, right| left.key.cmp(&right.key));
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteColumnMetadata {
    pub hidden: i64,
    pub affinity: String,
    pub generation_expression: Option<String>,
    pub generation_mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteIndexTerm {
    pub column: Option<String>,
    pub descending: bool,
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(
    clippy::struct_excessive_bools,
    reason = "Independent SQLite catalog flags, not mutually exclusive states"
)]
pub struct SqliteTableMetadata {
    #[serde(default)]
    pub columns: std::collections::BTreeMap<String, SqliteColumnMetadata>,
    #[serde(default)]
    pub index_terms: std::collections::BTreeMap<String, Vec<SqliteIndexTerm>>,
    #[serde(default)]
    pub columns_unavailable: bool,
    pub definition: String,
    pub strict: bool,
    pub without_rowid: bool,
    pub virtual_table: bool,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite: Option<SqliteTableMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub includes_inherited_rows: Option<bool>,
    pub key: ObjectKey,
    pub table_kind: TableKind,
    pub columns: Vec<ColumnDefinition>,
    pub primary_key: Option<PrimaryKeyDefinition>,
    pub foreign_keys: Vec<ForeignKeyDefinition>,
    pub indexes: Vec<IndexDefinition>,
    pub constraints: Vec<ConstraintDefinition>,
    pub comment: Option<String>,
}

impl TableDefinition {
    pub fn empty(schema: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            sqlite: None,
            includes_inherited_rows: None,
            key: ObjectKey::table(schema, name),
            table_kind: TableKind::Ordinary,
            columns: Vec::new(),
            primary_key: None,
            foreign_keys: Vec::new(),
            indexes: Vec::new(),
            constraints: Vec::new(),
            comment: None,
        }
    }

    fn canonicalize(&mut self) {
        self.columns.sort_by(|left, right| {
            left.ordinal_position
                .cmp(&right.ordinal_position)
                .then_with(|| left.name.cmp(&right.name))
        });
        self.foreign_keys
            .sort_by(|left, right| left.name.cmp(&right.name));
        self.indexes
            .sort_by(|left, right| left.name.cmp(&right.name));
        self.constraints
            .sort_by(|left, right| left.name.cmp(&right.name));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableKind {
    Ordinary,
    Partitioned,
    Foreign,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDefinition {
    pub name: String,
    pub ordinal_position: i32,
    pub formatted_type: String,
    pub type_schema: String,
    pub type_name: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub identity: Option<IdentityKind>,
    pub generated: bool,
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IdentityKind {
    Always,
    ByDefault,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryKeyDefinition {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyDefinition {
    pub name: String,
    pub columns: Vec<String>,
    pub referenced_schema: String,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
    pub on_update: ReferentialAction,
    pub on_delete: ReferentialAction,
    pub match_type: MatchType,
    pub deferrable: bool,
    pub initially_deferred: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReferentialAction {
    NoAction,
    Restrict,
    Cascade,
    SetNull,
    SetDefault,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchType {
    Simple,
    Full,
    Partial,
}

/// A field-level endpoint used by model-only relationships.
///
/// Unlike [`ForeignKeyDefinition`], this value is not a database constraint. It
/// deliberately uses stable schema/table/column names so it can be reattached
/// to future snapshots from the same data source.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipEndpoint {
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
}

impl RelationshipEndpoint {
    #[must_use]
    pub fn new(schema: impl Into<String>, table: impl Into<String>, columns: Vec<String>) -> Self {
        Self {
            schema: schema.into(),
            table: table.into(),
            columns,
        }
    }

    pub fn canonicalize(&mut self) {
        self.schema = self.schema.trim().to_owned();
        self.table = self.table.trim().to_owned();
        self.columns = self
            .columns
            .drain(..)
            .map(|column| column.trim().to_owned())
            .filter(|column| !column.is_empty())
            .collect();
    }

    #[must_use]
    pub fn display_key(&self) -> String {
        format!("{}.{}[{}]", self.schema, self.table, self.columns.join(","))
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RelationshipCardinality {
    OneToOne,
    OneToMany,
    ManyToOne,
    ManyToMany,
    #[default]
    Unspecified,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LogicalRelationshipStatus {
    #[default]
    Active,
    Disabled,
    Orphaned,
    Conflicted,
    SupersededByPhysical,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LogicalRelationshipOrigin {
    #[default]
    Manual,
    ConfirmedInference,
    Imported,
}

/// A user-confirmed relationship stored by `Nodal Studio` without modifying the
/// connected database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalRelationship {
    pub id: Uuid,
    pub source_id: Uuid,
    pub name: String,
    pub source: RelationshipEndpoint,
    pub target: RelationshipEndpoint,
    pub cardinality: RelationshipCardinality,
    pub status: LogicalRelationshipStatus,
    pub origin: LogicalRelationshipOrigin,
    pub note: Option<String>,
    #[serde(default)]
    pub evidence: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl LogicalRelationship {
    pub fn canonicalize(&mut self) {
        self.name = self.name.trim().to_owned();
        self.source.canonicalize();
        self.target.canonicalize();
        self.note = self
            .note
            .take()
            .map(|note| note.trim().to_owned())
            .filter(|note| !note.is_empty());
        self.evidence = self
            .evidence
            .drain(..)
            .map(|item| item.trim().to_owned())
            .filter(|item| !item.is_empty())
            .collect();
        self.evidence.sort();
        self.evidence.dedup();
    }

    #[must_use]
    pub fn relationship_key(&self) -> String {
        format!(
            "{}->{}",
            self.source.display_key(),
            self.target.display_key()
        )
    }
}

/// Records a dismissed inferred edge so subsequent scans do not repeatedly
/// present the same candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredRelationshipInference {
    pub source_id: Uuid,
    pub relationship_key: String,
    pub ignored_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    pub name: String,
    pub method: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    pub predicate: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConstraintDefinition {
    pub name: String,
    pub constraint_type: ConstraintType,
    pub definition: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConstraintType {
    Check,
    Unique,
    Exclusion,
}

/// Structured metadata for a `MySQL` scheduled event (`information_schema.EVENTS`).
///
/// `body` preserves SQL `NULL` as `None` when the inspecting account lacks privileges to
/// read `EVENT_DEFINITION`; never coerce `NULL` to an empty string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MySqlEventMetadata {
    pub definer: String,
    pub status: String,
    pub on_completion: String,
    pub schedule_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execute_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starts: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends: Option<String>,
    pub time_zone: String,
    pub comment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// Structured optional metadata for a stored function or procedure.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deterministic: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_data_access: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

/// Catalog-visible executable object; NULL definition means unavailable, never empty SQL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramDefinition {
    pub key: ObjectKey,
    pub definition: Option<String>,
    pub arguments: String,
    pub language: String,
    pub result_type: Option<String>,
    pub owner: String,
    pub table: Option<ObjectKey>,
    pub enabled: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_meta: Option<MySqlEventMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_meta: Option<RoutineMetadata>,
}

/// A dependency confirmed by database metadata, not guessed from SQL text.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectDependency {
    pub source: ObjectKey,
    pub target: ObjectKey,
}

/// Structured optional metadata for a database view (`PostgreSQL` `reloptions` or `MySQL` `information_schema.views`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_security: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_option: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_invoker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_barrier: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewDefinition {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub indexes: Vec<IndexDefinition>,
    pub key: ObjectKey,
    pub definition: String,
    pub materialized: bool,
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_meta: Option<ViewMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnumDefinition {
    pub key: ObjectKey,
    pub values: Vec<String>,
}

mod i64_string_serde {
    use serde::{Deserialize, Deserializer, Serializer, de};

    #[allow(clippy::trivially_copy_pass_by_ref)]
    pub fn serialize<S: Serializer>(value: &i64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum IntOrString {
            Int(i64),
            Str(String),
        }
        match IntOrString::deserialize(deserializer)? {
            IntOrString::Int(v) => Ok(v),
            IntOrString::Str(s) => s.trim().parse::<i64>().map_err(de::Error::custom),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceDefinition {
    pub key: ObjectKey,
    pub data_type: String,
    #[serde(with = "i64_string_serde")]
    pub start_value: i64,
    #[serde(with = "i64_string_serde")]
    pub min_value: i64,
    #[serde(with = "i64_string_serde")]
    pub max_value: i64,
    #[serde(with = "i64_string_serde")]
    pub increment_by: i64,
    pub cycle: bool,
    #[serde(with = "i64_string_serde")]
    pub cache_size: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTypeDefinition {
    pub key: ObjectKey,
    pub type_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDefinition {
    pub key: ObjectKey,
    pub version: String,
    pub relocatable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

impl Ord for ViewDefinition {
    fn cmp(&self, other: &Self) -> Ordering {
        self.key.cmp(&other.key)
    }
}

impl PartialOrd for ViewDefinition {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_snapshot() -> DatabaseSnapshot {
        let mut users = TableDefinition::empty("public", "users");
        users.columns = vec![
            ColumnDefinition {
                name: "email".into(),
                ordinal_position: 2,
                formatted_type: "text".into(),
                type_schema: "pg_catalog".into(),
                type_name: "text".into(),
                nullable: false,
                default_value: None,
                identity: None,
                generated: false,
                comment: None,
            },
            ColumnDefinition {
                name: "id".into(),
                ordinal_position: 1,
                formatted_type: "uuid".into(),
                type_schema: "pg_catalog".into(),
                type_name: "uuid".into(),
                nullable: false,
                default_value: Some("gen_random_uuid()".into()),
                identity: None,
                generated: false,
                comment: None,
            },
        ];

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
                tables: vec![users],
                views: Vec::new(),
                enums: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        )
    }

    #[test]
    fn fingerprint_excludes_snapshot_identity_and_capture_time() {
        let mut first = sample_snapshot();
        let mut second = sample_snapshot();
        second.id = Uuid::new_v4();
        second.captured_at = first.captured_at + chrono::Duration::seconds(30);

        first.canonicalize().unwrap();
        second.canonicalize().unwrap();

        assert_eq!(first.fingerprint, second.fingerprint);
    }

    #[test]
    fn canonicalization_sorts_columns_by_ordinal_position() {
        let mut snapshot = sample_snapshot();
        snapshot.canonicalize().unwrap();

        let columns = &snapshot.schemas[0].tables[0].columns;
        assert_eq!(columns[0].name, "id");
        assert_eq!(columns[1].name, "email");
    }

    #[test]
    fn logical_relationship_has_a_stable_canonical_key() {
        let now = Utc::now();
        let mut relationship = LogicalRelationship {
            id: Uuid::new_v4(),
            source_id: Uuid::new_v4(),
            name: "  order owner  ".into(),
            source: RelationshipEndpoint::new(" public ", " orders ", vec![" user_id ".into()]),
            target: RelationshipEndpoint::new("public", "users", vec!["id".into()]),
            cardinality: RelationshipCardinality::ManyToOne,
            status: LogicalRelationshipStatus::Active,
            origin: LogicalRelationshipOrigin::Manual,
            note: Some("  business owner  ".into()),
            evidence: vec![" type match ".into(), "type match".into()],
            created_at: now,
            updated_at: now,
        };
        relationship.canonicalize();

        assert_eq!(relationship.name, "order owner");
        assert_eq!(relationship.note.as_deref(), Some("business owner"));
        assert_eq!(relationship.evidence, ["type match"]);
        assert_eq!(
            relationship.relationship_key(),
            "public.orders[user_id]->public.users[id]"
        );
    }
    #[test]
    fn sqlite_additions_preserve_legacy_json_and_are_explicit() {
        let old = serde_json::json!({"id":Uuid::nil(),"displayName":"old","host":"localhost","port":5432,"database":"app","username":"user","databaseType":"postgreSql","sslMode":"disable","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"});
        let profile: DataSourceProfile = serde_json::from_value(old).unwrap();
        assert!(profile.sqlite.is_none());
        assert!(
            serde_json::to_value(profile)
                .unwrap()
                .get("sqlite")
                .is_none()
        );
        assert!(
            serde_json::to_value(TableDefinition::empty("public", "old"))
                .unwrap()
                .get("sqlite")
                .is_none()
        );
        assert_eq!(
            serde_json::to_value(DatabaseType::Sqlite).unwrap(),
            "sqlite"
        );
    }

    #[test]
    fn connection_safety_fields_default_for_legacy_json_and_omit_defaults_on_serialize() {
        let legacy = serde_json::json!({
            "id": Uuid::nil(),
            "displayName": "Legacy Prod",
            "host": "db.internal",
            "port": 5432,
            "database": "app",
            "username": "reader",
            "databaseType": "postgreSql",
            "sslMode": "require",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        });
        let mut profile: DataSourceProfile = serde_json::from_value(legacy).unwrap();
        assert_eq!(profile.environment, None);
        assert!(!profile.read_only_lock);

        let serialized_default = serde_json::to_value(&profile).unwrap();
        assert!(serialized_default.get("environment").is_none());
        assert!(serialized_default.get("readOnlyLock").is_none());

        profile.environment = Some(ConnectionEnvironment::Production);
        profile.read_only_lock = true;
        let serialized_explicit = serde_json::to_value(&profile).unwrap();
        assert_eq!(serialized_explicit["environment"], "production");
        assert_eq!(serialized_explicit["readOnlyLock"], true);

        let roundtripped: DataSourceProfile = serde_json::from_value(serialized_explicit).unwrap();
        assert_eq!(roundtripped, profile);

        assert_eq!(
            serde_json::to_value(ConnectionEnvironment::Staging).unwrap(),
            "staging"
        );
        assert_eq!(
            serde_json::to_value(ConnectionEnvironment::Development).unwrap(),
            "development"
        );
    }

    #[test]
    fn program_definition_event_meta_preserves_legacy_json_and_nullable_body() {
        let legacy = serde_json::json!({
            "key": { "kind": "event", "schema": "app", "name": "daily_rollup" },
            "definition": "-- Schedule: EVERY 1 DAY\n-- Time zone: +08:00 · On completion: PRESERVE",
            "arguments": "",
            "language": "SQL",
            "resultType": null,
            "owner": "admin@%",
            "table": null,
            "enabled": "ENABLED"
        });
        let mut program: ProgramDefinition = serde_json::from_value(legacy).unwrap();
        assert!(program.event_meta.is_none());

        let serialized_legacy = serde_json::to_value(&program).unwrap();
        assert!(serialized_legacy.get("eventMeta").is_none());

        program.event_meta = Some(MySqlEventMetadata {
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
            comment: "Nightly rollup".into(),
            body: None,
        });
        let serialized_without_body = serde_json::to_value(&program).unwrap();
        let meta_json = &serialized_without_body["eventMeta"];
        assert_eq!(meta_json["definer"], "admin@%");
        assert_eq!(meta_json["scheduleType"], "RECURRING");
        assert_eq!(meta_json["intervalValue"], "1");
        assert_eq!(meta_json["intervalField"], "DAY");
        assert!(meta_json.get("executeAt").is_none());
        assert!(meta_json.get("ends").is_none());
        assert!(meta_json.get("body").is_none());

        let roundtripped_null_body: ProgramDefinition =
            serde_json::from_value(serialized_without_body).unwrap();
        assert_eq!(roundtripped_null_body, program);
        assert_eq!(
            roundtripped_null_body
                .event_meta
                .as_ref()
                .and_then(|meta| meta.body.as_deref()),
            None
        );

        if let Some(meta) = program.event_meta.as_mut() {
            meta.body = Some("BEGIN CALL run_rollup(); END".into());
        }
        let serialized_with_body = serde_json::to_value(&program).unwrap();
        assert_eq!(
            serialized_with_body["eventMeta"]["body"],
            "BEGIN CALL run_rollup(); END"
        );
        let roundtripped_with_body: ProgramDefinition =
            serde_json::from_value(serialized_with_body).unwrap();
        assert_eq!(roundtripped_with_body, program);
    }

    #[test]
    fn view_meta_and_routine_meta_preserve_legacy_json_and_roundtrip() {
        let legacy_view = serde_json::json!({
            "key": { "kind": "view", "schema": "public", "name": "active_users" },
            "definition": "SELECT id FROM users WHERE active = true",
            "materialized": false,
            "comment": null
        });
        let mut view: ViewDefinition = serde_json::from_value(legacy_view).unwrap();
        assert!(view.view_meta.is_none());
        let serialized_legacy_view = serde_json::to_value(&view).unwrap();
        assert!(serialized_legacy_view.get("viewMeta").is_none());

        view.view_meta = Some(ViewMetadata {
            algorithm: Some("MERGE".into()),
            definer: Some("admin@%".into()),
            sql_security: Some("INVOKER".into()),
            check_option: Some("LOCAL".into()),
            security_invoker: Some(true),
            security_barrier: Some(false),
        });
        let serialized_view = serde_json::to_value(&view).unwrap();
        assert_eq!(serialized_view["viewMeta"]["algorithm"], "MERGE");
        assert_eq!(serialized_view["viewMeta"]["sqlSecurity"], "INVOKER");
        assert_eq!(serialized_view["viewMeta"]["checkOption"], "LOCAL");
        assert_eq!(serialized_view["viewMeta"]["securityInvoker"], true);
        assert_eq!(serialized_view["viewMeta"]["securityBarrier"], false);
        let roundtripped_view: ViewDefinition = serde_json::from_value(serialized_view).unwrap();
        assert_eq!(roundtripped_view, view);

        let legacy_routine = serde_json::json!({
            "key": { "kind": "function", "schema": "app", "name": "calc_tax" },
            "definition": "RETURN amount * 0.1;",
            "arguments": "IN amount decimal(10,2)",
            "language": "SQL",
            "resultType": "decimal(10,2)",
            "owner": "admin@%",
            "table": null,
            "enabled": null
        });
        let mut routine: ProgramDefinition = serde_json::from_value(legacy_routine).unwrap();
        assert!(routine.routine_meta.is_none());
        let serialized_legacy_routine = serde_json::to_value(&routine).unwrap();
        assert!(serialized_legacy_routine.get("routineMeta").is_none());

        routine.routine_meta = Some(RoutineMetadata {
            security_type: Some("INVOKER".into()),
            deterministic: Some(true),
            sql_data_access: Some("NO SQL".into()),
            comment: Some("Tax helper".into()),
        });
        let serialized_routine = serde_json::to_value(&routine).unwrap();
        assert_eq!(serialized_routine["routineMeta"]["securityType"], "INVOKER");
        assert_eq!(serialized_routine["routineMeta"]["deterministic"], true);
        assert_eq!(serialized_routine["routineMeta"]["sqlDataAccess"], "NO SQL");
        assert_eq!(serialized_routine["routineMeta"]["comment"], "Tax helper");
        let roundtripped_routine: ProgramDefinition =
            serde_json::from_value(serialized_routine).unwrap();
        assert_eq!(roundtripped_routine, routine);
    }
}
