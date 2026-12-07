//! Read-only `PostgreSQL` schema introspection.

mod programs;
use std::time::Duration;

use schema_model::{
    ColumnDefinition, ConstraintDefinition, ConstraintType, CustomTypeDefinition, DatabaseInfo,
    DatabaseSnapshot, DatabaseType, EnumDefinition, ExtensionDefinition, ForeignKeyDefinition,
    IdentityKind, IndexDefinition, MatchType, ObjectKey, ObjectKind, PrimaryKeyDefinition,
    ReferentialAction, SchemaDefinition, SequenceDefinition, TableDefinition, TableKind,
    ViewDefinition, ViewMetadata,
};
use sqlx::{
    PgPool, Row,
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
};
use thiserror::Error;
use uuid::Uuid;

#[derive(Clone)]
pub struct PostgresConnectionOptions {
    connection: PostgresConnection,
    pub max_connections: u32,
    pub connect_timeout: Duration,
}

#[derive(Clone)]
enum PostgresConnection {
    Url(String),
    Fields(Box<PgConnectOptions>),
}

#[derive(Debug, Clone, Copy)]
pub enum PostgresSslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

impl PostgresConnectionOptions {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            connection: PostgresConnection::Url(url.into()),
            max_connections: 2,
            connect_timeout: Duration::from_secs(15),
        }
    }

    pub fn from_fields(
        host: &str,
        port: u16,
        database: &str,
        username: &str,
        password: &str,
        ssl_mode: PostgresSslMode,
    ) -> Self {
        let ssl_mode = match ssl_mode {
            PostgresSslMode::Disable => PgSslMode::Disable,
            PostgresSslMode::Prefer => PgSslMode::Prefer,
            PostgresSslMode::Require => PgSslMode::Require,
            PostgresSslMode::VerifyCa => PgSslMode::VerifyCa,
            PostgresSslMode::VerifyFull => PgSslMode::VerifyFull,
        };
        let connect_options = PgConnectOptions::new()
            .host(host)
            .port(port)
            .database(database)
            .username(username)
            .password(password)
            .ssl_mode(ssl_mode);
        Self {
            connection: PostgresConnection::Fields(Box::new(connect_options)),
            max_connections: 2,
            connect_timeout: Duration::from_secs(15),
        }
    }

    /// Apply local PEM files without including their contents in the saved profile.
    #[must_use]
    pub fn with_tls(mut self, tls: &schema_model::TlsConfig) -> Self {
        if let PostgresConnection::Fields(options) = self.connection {
            let mut options = *options;
            if let Some(path) = &tls.ca_certificate {
                options = options.ssl_root_cert(path);
            }
            if let Some(path) = &tls.client_certificate {
                options = options.ssl_client_cert(path);
            }
            if let Some(path) = &tls.client_key {
                options = options.ssl_client_key(path);
            }
            self.connection = PostgresConnection::Fields(Box::new(options));
        }
        self
    }

    /// Keep the database hostname for TLS identity verification while routing via SSH.
    #[must_use]
    pub fn with_socket(mut self, path: Option<&std::path::Path>) -> Self {
        if let (Some(path), PostgresConnection::Fields(options)) = (path, &mut self.connection) {
            **options = (**options).clone().socket(path);
        }
        self
    }

    /// Select a database for options constructed from fields.
    #[must_use]
    pub fn with_database(mut self, database: &str) -> Self {
        if let PostgresConnection::Fields(options) = &mut self.connection {
            **options = (**options).clone().database(database);
        }
        self
    }

    #[must_use]
    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }
}

#[derive(Debug, Error)]
pub enum PostgresAdapterError {
    #[error("PostgreSQL query failed: {0}")]
    Database(#[from] sqlx::Error),
    #[error("failed to canonicalize PostgreSQL snapshot: {0}")]
    Canonicalization(#[from] schema_model::SchemaModelError),
    #[error("unsupported PostgreSQL relation kind: {0}")]
    UnsupportedRelationKind(String),
    #[error("unsupported PostgreSQL referential action: {0}")]
    UnsupportedReferentialAction(String),
    #[error("unsupported PostgreSQL foreign-key match type: {0}")]
    UnsupportedMatchType(String),
    #[error("metadata referenced unknown table {schema}.{table}")]
    UnknownTable { schema: String, table: String },
}

/// Creates a small connection pool for metadata queries.
///
/// # Errors
///
/// Returns [`PostgresAdapterError::Database`] when the target cannot be reached or
/// rejects the supplied credentials.
pub async fn connect(options: &PostgresConnectionOptions) -> Result<PgPool, PostgresAdapterError> {
    let pool_options = PgPoolOptions::new()
        .max_connections(options.max_connections)
        .acquire_timeout(options.connect_timeout);
    connect_with_pool(options, pool_options).await
}

/// Connects a bounded pool for short-lived desktop sessions.
///
/// # Errors
///
/// Returns an error when the connection options are invalid or the server cannot be reached.
pub async fn connect_reusable(
    options: &PostgresConnectionOptions,
) -> Result<PgPool, PostgresAdapterError> {
    use sqlx::Connection;
    let pool = PgPoolOptions::new()
        .max_connections(options.max_connections)
        .acquire_timeout(options.connect_timeout)
        .idle_timeout(Duration::from_secs(90))
        .max_lifetime(Duration::from_mins(2))
        .test_before_acquire(false)
        .before_acquire(|connection, metadata| {
            Box::pin(async move {
                if metadata.idle_for >= Duration::from_secs(5) {
                    connection.ping().await?;
                }
                Ok(true)
            })
        });
    connect_with_pool(options, pool).await
}

async fn connect_with_pool(
    options: &PostgresConnectionOptions,
    pool_options: PgPoolOptions,
) -> Result<PgPool, PostgresAdapterError> {
    match &options.connection {
        PostgresConnection::Url(url) => Ok(pool_options.connect(url).await?),
        PostgresConnection::Fields(connect_options) => Ok(pool_options
            .connect_with(connect_options.as_ref().clone())
            .await?),
    }
}

/// Reads the database name and server version without touching application data.
///
/// # Errors
///
/// Returns [`PostgresAdapterError::Database`] when the metadata query fails.
pub async fn test_connection(pool: &PgPool) -> Result<DatabaseInfo, PostgresAdapterError> {
    read_identity(pool).await
}

async fn read_identity<'e>(
    executor: impl sqlx::Executor<'e, Database = sqlx::Postgres>,
) -> Result<DatabaseInfo, PostgresAdapterError> {
    let row = sqlx::query(
        "SELECT current_database() AS name, current_setting('server_version') AS version",
    )
    .fetch_one(executor)
    .await?;

    Ok(DatabaseInfo {
        name: row.try_get("name")?,
        database_type: DatabaseType::PostgreSql,
        version: row.try_get("version")?,
    })
}

/// Captures the supported physical schema metadata and derives a stable fingerprint.
///
/// # Errors
///
/// Returns an error when a metadata query fails, when the server reports an unknown
/// catalog code, or when the canonical snapshot cannot be serialized.
pub async fn inspect_schema(
    pool: &PgPool,
    source_id: Uuid,
) -> Result<DatabaseSnapshot, PostgresAdapterError> {
    let mut connection = pool.acquire().await?;
    let database = read_identity(&mut *connection).await?;
    let mut schemas = load_schemas(&mut connection).await?;
    load_tables(&mut connection, &mut schemas).await?;
    load_columns(&mut connection, &mut schemas).await?;
    load_primary_keys(&mut connection, &mut schemas).await?;
    load_foreign_keys(&mut connection, &mut schemas).await?;
    load_views(&mut connection, &mut schemas).await?;
    load_indexes(&mut connection, &mut schemas).await?;
    load_constraints(&mut connection, &mut schemas).await?;
    load_enums(&mut connection, &mut schemas).await?;
    load_sequences(&mut connection, &mut schemas).await?;
    load_custom_types(&mut connection, &mut schemas).await?;
    load_extensions(&mut connection, &mut schemas).await?;
    programs::load(&mut connection, &mut schemas).await?;

    let mut snapshot = DatabaseSnapshot::new(source_id, database, schemas);
    snapshot.canonicalize()?;
    Ok(snapshot)
}

async fn load_schemas(
    connection: &mut sqlx::PgConnection,
) -> Result<Vec<SchemaDefinition>, PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT nspname AS schema_name
        FROM pg_namespace
        WHERE nspname <> 'information_schema'
          AND nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY nspname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    rows.into_iter()
        .map(|row| {
            row.try_get::<String, _>("schema_name")
                .map(SchemaDefinition::empty)
                .map_err(PostgresAdapterError::from)
        })
        .collect()
}

async fn load_tables(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS table_name,
            relation.relkind::text AS relation_kind,
            relation.relkind = 'r' AND EXISTS (
                SELECT 1 FROM pg_inherits WHERE inhparent = relation.oid
            ) AS includes_inherited_rows,
            obj_description(relation.oid, 'pg_class') AS comment
        FROM pg_class relation
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE relation.relkind IN ('r', 'p', 'f')
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY namespace.nspname, relation.relname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        let relation_kind: String = row.try_get("relation_kind")?;
        let mut table = TableDefinition::empty(&schema_name, table_name);
        table.table_kind = parse_table_kind(&relation_kind)?;
        table.includes_inherited_rows = Some(row.try_get("includes_inherited_rows")?);
        table.comment = row.try_get("comment")?;
        find_schema_mut(schemas, &schema_name)?.tables.push(table);
    }
    Ok(())
}

async fn load_columns(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS table_name,
            attribute.attname AS column_name,
            attribute.attnum::int4 AS ordinal_position,
            format_type(attribute.atttypid, attribute.atttypmod) AS formatted_type,
            type_namespace.nspname AS type_schema,
            data_type.typname AS type_name,
            NOT attribute.attnotnull AS nullable,
            pg_get_expr(default_value.adbin, default_value.adrelid) AS default_value,
            attribute.attidentity::text AS identity_kind,
            attribute.attgenerated <> '' AS generated,
            col_description(attribute.attrelid, attribute.attnum) AS comment
        FROM pg_attribute attribute
        JOIN pg_class relation ON relation.oid = attribute.attrelid
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        JOIN pg_type data_type ON data_type.oid = attribute.atttypid
        JOIN pg_namespace type_namespace ON type_namespace.oid = data_type.typnamespace
        LEFT JOIN pg_attrdef default_value
          ON default_value.adrelid = attribute.attrelid
         AND default_value.adnum = attribute.attnum
        WHERE relation.relkind IN ('r', 'p', 'f')
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY namespace.nspname, relation.relname, attribute.attnum
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        let identity: String = row.try_get("identity_kind")?;
        find_table_mut(schemas, &schema_name, &table_name)?
            .columns
            .push(ColumnDefinition {
                name: row.try_get("column_name")?,
                ordinal_position: row.try_get("ordinal_position")?,
                formatted_type: row.try_get("formatted_type")?,
                type_schema: row.try_get("type_schema")?,
                type_name: row.try_get("type_name")?,
                nullable: row.try_get("nullable")?,
                default_value: row.try_get("default_value")?,
                identity: parse_identity(&identity),
                generated: row.try_get("generated")?,
                comment: row.try_get("comment")?,
            });
    }
    Ok(())
}

async fn load_primary_keys(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS table_name,
            constraint_row.conname AS constraint_name,
            array_agg(attribute.attname::text ORDER BY key_column.ordinality) AS columns
        FROM pg_constraint constraint_row
        JOIN pg_class relation ON relation.oid = constraint_row.conrelid
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        JOIN LATERAL unnest(constraint_row.conkey)
          WITH ORDINALITY AS key_column(attnum, ordinality) ON TRUE
        JOIN pg_attribute attribute
          ON attribute.attrelid = relation.oid
         AND attribute.attnum = key_column.attnum
        WHERE constraint_row.contype = 'p'
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        GROUP BY namespace.nspname, relation.relname, constraint_row.conname
        ORDER BY namespace.nspname, relation.relname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        find_table_mut(schemas, &schema_name, &table_name)?.primary_key =
            Some(PrimaryKeyDefinition {
                name: row.try_get("constraint_name")?,
                columns: row.try_get("columns")?,
            });
    }
    Ok(())
}

async fn load_foreign_keys(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            source_namespace.nspname AS schema_name,
            source_relation.relname AS table_name,
            constraint_row.conname AS constraint_name,
            array_agg(source_attribute.attname::text ORDER BY source_key.ordinality) AS columns,
            target_namespace.nspname AS referenced_schema,
            target_relation.relname AS referenced_table,
            array_agg(target_attribute.attname::text ORDER BY target_key.ordinality) AS referenced_columns,
            constraint_row.confupdtype::text AS on_update,
            constraint_row.confdeltype::text AS on_delete,
            constraint_row.confmatchtype::text AS match_type,
            constraint_row.condeferrable AS deferrable,
            constraint_row.condeferred AS initially_deferred
        FROM pg_constraint constraint_row
        JOIN pg_class source_relation ON source_relation.oid = constraint_row.conrelid
        JOIN pg_namespace source_namespace ON source_namespace.oid = source_relation.relnamespace
        JOIN pg_class target_relation ON target_relation.oid = constraint_row.confrelid
        JOIN pg_namespace target_namespace ON target_namespace.oid = target_relation.relnamespace
        JOIN LATERAL unnest(constraint_row.conkey)
          WITH ORDINALITY AS source_key(attnum, ordinality) ON TRUE
        JOIN LATERAL unnest(constraint_row.confkey)
          WITH ORDINALITY AS target_key(attnum, ordinality)
          ON target_key.ordinality = source_key.ordinality
        JOIN pg_attribute source_attribute
          ON source_attribute.attrelid = source_relation.oid
         AND source_attribute.attnum = source_key.attnum
        JOIN pg_attribute target_attribute
          ON target_attribute.attrelid = target_relation.oid
         AND target_attribute.attnum = target_key.attnum
        WHERE constraint_row.contype = 'f'
          AND source_namespace.nspname <> 'information_schema'
          AND source_namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        GROUP BY
            source_namespace.nspname,
            source_relation.relname,
            constraint_row.conname,
            target_namespace.nspname,
            target_relation.relname,
            constraint_row.confupdtype,
            constraint_row.confdeltype,
            constraint_row.confmatchtype,
            constraint_row.condeferrable,
            constraint_row.condeferred
        ORDER BY source_namespace.nspname, source_relation.relname, constraint_row.conname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        let on_update: String = row.try_get("on_update")?;
        let on_delete: String = row.try_get("on_delete")?;
        let match_type: String = row.try_get("match_type")?;
        find_table_mut(schemas, &schema_name, &table_name)?
            .foreign_keys
            .push(ForeignKeyDefinition {
                name: row.try_get("constraint_name")?,
                columns: row.try_get("columns")?,
                referenced_schema: row.try_get("referenced_schema")?,
                referenced_table: row.try_get("referenced_table")?,
                referenced_columns: row.try_get("referenced_columns")?,
                on_update: parse_referential_action(&on_update)?,
                on_delete: parse_referential_action(&on_delete)?,
                match_type: parse_match_type(&match_type)?,
                deferrable: row.try_get("deferrable")?,
                initially_deferred: row.try_get("initially_deferred")?,
            });
    }
    Ok(())
}

async fn load_indexes(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS table_name,
            index_relation.relname AS index_name,
            pg_get_indexdef(index_row.indexrelid) AS definition,
            access_method.amname AS method,
            index_row.indisunique AS unique,
            index_row.indisprimary AS primary,
            pg_get_expr(index_row.indpred, index_row.indrelid) AS predicate,
            array_agg(
                pg_get_indexdef(index_row.indexrelid, position.position, TRUE)
                ORDER BY position.position
            ) AS columns
        FROM pg_index index_row
        JOIN pg_class relation ON relation.oid = index_row.indrelid
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        JOIN pg_class index_relation ON index_relation.oid = index_row.indexrelid
        JOIN pg_am access_method ON access_method.oid = index_relation.relam
        JOIN LATERAL generate_series(1, index_row.indnkeyatts) AS position(position) ON TRUE
        WHERE namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        GROUP BY
            namespace.nspname,
            relation.relname,
            index_relation.relname,
            access_method.amname,
            index_row.indisunique,
            index_row.indisprimary,
            index_row.indpred,
            index_row.indrelid, index_row.indexrelid
        ORDER BY namespace.nspname, relation.relname, index_relation.relname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        let schema = find_schema_mut(schemas, &schema_name)?;
        let indexes =
            if let Some(table) = schema.tables.iter_mut().find(|t| t.key.name == table_name) {
                &mut table.indexes
            } else if let Some(view) = schema.views.iter_mut().find(|v| v.key.name == table_name) {
                &mut view.indexes
            } else {
                return Err(PostgresAdapterError::UnknownTable {
                    schema: schema_name,
                    table: table_name,
                });
            };
        indexes.push(IndexDefinition {
            definition: row.try_get("definition")?,
            name: row.try_get("index_name")?,
            method: row.try_get("method")?,
            columns: row.try_get("columns")?,
            unique: row.try_get("unique")?,
            primary: row.try_get("primary")?,
            predicate: row.try_get("predicate")?,
        });
    }
    Ok(())
}

async fn load_constraints(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS table_name,
            constraint_row.conname AS constraint_name,
            constraint_row.contype::text AS constraint_type,
            pg_get_constraintdef(constraint_row.oid, TRUE) AS definition
        FROM pg_constraint constraint_row
        JOIN pg_class relation ON relation.oid = constraint_row.conrelid
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE constraint_row.contype IN ('c', 'u', 'x')
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY namespace.nspname, relation.relname, constraint_row.conname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let table_name: String = row.try_get("table_name")?;
        let constraint_type: String = row.try_get("constraint_type")?;
        let constraint_type = match constraint_type.as_str() {
            "c" => ConstraintType::Check,
            "u" => ConstraintType::Unique,
            "x" => ConstraintType::Exclusion,
            _ => continue,
        };
        find_table_mut(schemas, &schema_name, &table_name)?
            .constraints
            .push(ConstraintDefinition {
                name: row.try_get("constraint_name")?,
                constraint_type,
                definition: row.try_get("definition")?,
            });
    }
    Ok(())
}

async fn load_views(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            relation.relname AS view_name,
            pg_get_viewdef(relation.oid, TRUE) AS definition,
            relation.relkind = 'm' AS materialized,
            obj_description(relation.oid, 'pg_class') AS comment,
            relation.reloptions AS reloptions
        FROM pg_class relation
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE relation.relkind IN ('v', 'm')
          AND namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY namespace.nspname, relation.relname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let view_name: String = row.try_get("view_name")?;
        let reloptions: Option<Vec<String>> = row.try_get("reloptions")?;
        find_schema_mut(schemas, &schema_name)?
            .views
            .push(ViewDefinition {
                indexes: Vec::new(),
                key: ObjectKey::new(ObjectKind::View, &schema_name, view_name),
                definition: row.try_get("definition")?,
                materialized: row.try_get("materialized")?,
                comment: row.try_get("comment")?,
                view_meta: Some(parse_pg_view_reloptions(reloptions.as_deref())),
            });
    }
    Ok(())
}

fn parse_pg_reloption_bool(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" | "t" | "on" | "1" | "yes" => Some(true),
        "false" | "f" | "off" | "0" | "no" => Some(false),
        _ => None,
    }
}

fn parse_pg_view_reloptions(reloptions: Option<&[String]>) -> ViewMetadata {
    let mut meta = ViewMetadata::default();
    let Some(options) = reloptions else {
        return meta;
    };
    for entry in options {
        let Some((raw_key, raw_value)) = entry.split_once('=') else {
            continue;
        };
        let value = raw_value.trim();
        if raw_key.trim().eq_ignore_ascii_case("security_invoker") {
            meta.security_invoker = parse_pg_reloption_bool(value);
        } else if raw_key.trim().eq_ignore_ascii_case("security_barrier") {
            meta.security_barrier = parse_pg_reloption_bool(value);
        } else if raw_key.trim().eq_ignore_ascii_case("check_option") && !value.is_empty() {
            meta.check_option = Some(value.to_ascii_uppercase());
        }
    }
    meta
}

async fn load_enums(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            namespace.nspname AS schema_name,
            data_type.typname AS enum_name,
            array_agg(enum_value.enumlabel::text ORDER BY enum_value.enumsortorder) AS values
        FROM pg_type data_type
        JOIN pg_namespace namespace ON namespace.oid = data_type.typnamespace
        JOIN pg_enum enum_value ON enum_value.enumtypid = data_type.oid
        WHERE namespace.nspname <> 'information_schema'
          AND namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        GROUP BY namespace.nspname, data_type.typname
        ORDER BY namespace.nspname, data_type.typname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let enum_name: String = row.try_get("enum_name")?;
        find_schema_mut(schemas, &schema_name)?
            .enums
            .push(EnumDefinition {
                key: ObjectKey::new(ObjectKind::Enum, &schema_name, enum_name),
                values: row.try_get("values")?,
            });
    }
    Ok(())
}

async fn load_sequences(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            ns.nspname AS schema_name,
            cls.relname AS sequence_name,
            format_type(seq.seqtypid, NULL) AS data_type,
            seq.seqstart AS start_value,
            seq.seqmin AS min_value,
            seq.seqmax AS max_value,
            seq.seqincrement AS increment_by,
            seq.seqcycle AS cycle,
            seq.seqcache AS cache_size,
            pg_get_userbyid(cls.relowner) AS owner,
            obj_description(cls.oid, 'pg_class') AS comment,
            (
                SELECT quote_ident(owner_ns.nspname) || '.' || quote_ident(owner_cls.relname) || '.' || quote_ident(owner_att.attname)
                FROM pg_depend dep
                JOIN pg_class owner_cls ON owner_cls.oid = dep.refobjid
                JOIN pg_namespace owner_ns ON owner_ns.oid = owner_cls.relnamespace
                JOIN pg_attribute owner_att
                  ON owner_att.attrelid = dep.refobjid
                 AND owner_att.attnum = dep.refobjsubid
                WHERE dep.classid = 'pg_class'::regclass
                  AND dep.refclassid = 'pg_class'::regclass
                  AND dep.objid = cls.oid
                  AND dep.refobjsubid > 0
                  AND NOT owner_att.attisdropped
                  AND dep.deptype IN ('a', 'i')
                LIMIT 1
            ) AS owned_by
        FROM pg_sequence seq
        JOIN pg_class cls ON cls.oid = seq.seqrelid
        JOIN pg_namespace ns ON ns.oid = cls.relnamespace
        WHERE cls.relkind = 'S'
          AND ns.nspname <> 'information_schema'
          AND ns.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY ns.nspname, cls.relname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let sequence_name: String = row.try_get("sequence_name")?;
        find_schema_mut(schemas, &schema_name)?
            .sequences
            .push(SequenceDefinition {
                key: ObjectKey::new(ObjectKind::Sequence, &schema_name, sequence_name),
                data_type: row.try_get("data_type")?,
                start_value: row.try_get("start_value")?,
                min_value: row.try_get("min_value")?,
                max_value: row.try_get("max_value")?,
                increment_by: row.try_get("increment_by")?,
                cycle: row.try_get("cycle")?,
                cache_size: row.try_get("cache_size")?,
                owned_by: row.try_get("owned_by")?,
                owner: row.try_get("owner")?,
                comment: row.try_get("comment")?,
            });
    }
    Ok(())
}

async fn load_custom_types(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            ns.nspname AS schema_name,
            t.typname AS type_name,
            CASE t.typtype
                WHEN 'c' THEN 'composite'
                WHEN 'd' THEN 'domain'
                WHEN 'r' THEN 'range'
                WHEN 'm' THEN 'multirange'
                ELSE 'base'
            END AS type_kind,
            pg_get_userbyid(t.typowner) AS owner,
            obj_description(t.oid, 'pg_type') AS comment,
            CASE
                WHEN t.typtype = 'c' THEN (
                    SELECT 'CREATE TYPE ' || quote_ident(ns.nspname) || '.' || quote_ident(t.typname)
                        || E' AS (\n' || COALESCE(
                            string_agg(
                                '  ' || quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod),
                                E',\n' ORDER BY a.attnum
                            ),
                            ''
                        ) || E'\n);'
                    FROM pg_attribute a
                    WHERE a.attrelid = t.typrelid
                      AND a.attnum > 0
                      AND NOT a.attisdropped
                )
                WHEN t.typtype = 'd' THEN (
                    'CREATE DOMAIN ' || quote_ident(ns.nspname) || '.' || quote_ident(t.typname)
                    || ' AS ' || format_type(t.typbasetype, t.typtypmod)
                    || CASE
                        WHEN t.typdefaultbin IS NOT NULL OR t.typdefault IS NOT NULL THEN
                            ' DEFAULT ' || COALESCE(pg_get_expr(t.typdefaultbin, 0), quote_literal(t.typdefault))
                        ELSE ''
                    END
                    || CASE WHEN t.typnotnull THEN ' NOT NULL' ELSE '' END
                    || COALESCE(
                        (
                            SELECT ' ' || string_agg(pg_get_constraintdef(c.oid), ' ' ORDER BY c.conname)
                            FROM pg_constraint c
                            WHERE c.contypid = t.oid
                        ),
                        ''
                    )
                    || ';'
                )
                WHEN t.typtype = 'r' THEN (
                    SELECT 'CREATE TYPE ' || quote_ident(ns.nspname) || '.' || quote_ident(t.typname)
                        || ' AS RANGE (subtype = ' || format_type(r.rngsubtype, NULL) || ');'
                    FROM pg_range r
                    WHERE r.rngtypid = t.oid
                )
                ELSE NULL
            END AS definition
        FROM pg_type t
        JOIN pg_namespace ns ON ns.oid = t.typnamespace
        LEFT JOIN pg_class rel ON rel.oid = t.typrelid
        WHERE t.typtype IN ('c', 'd', 'r', 'm')
          AND (t.typtype <> 'c' OR rel.relkind = 'c')
          AND ns.nspname <> 'information_schema'
          AND ns.nspname NOT LIKE 'pg\_%' ESCAPE '\'
        ORDER BY ns.nspname, t.typname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let type_name: String = row.try_get("type_name")?;
        find_schema_mut(schemas, &schema_name)?
            .custom_types
            .push(CustomTypeDefinition {
                key: ObjectKey::new(ObjectKind::CustomType, &schema_name, type_name),
                type_kind: row.try_get("type_kind")?,
                definition: row.try_get("definition")?,
                owner: row.try_get("owner")?,
                comment: row.try_get("comment")?,
            });
    }
    Ok(())
}

async fn load_extensions(
    connection: &mut sqlx::PgConnection,
    schemas: &mut [SchemaDefinition],
) -> Result<(), PostgresAdapterError> {
    let rows = sqlx::query(
        r"
        SELECT
            ns.nspname AS schema_name,
            ext.extname AS extension_name,
            ext.extversion AS version,
            ext.extrelocatable AS relocatable,
            obj_description(ext.oid, 'pg_extension') AS comment
        FROM pg_extension ext
        JOIN pg_namespace ns ON ns.oid = ext.extnamespace
        ORDER BY ns.nspname, ext.extname
        ",
    )
    .fetch_all(&mut *connection)
    .await?;

    for row in rows {
        let schema_name: String = row.try_get("schema_name")?;
        let extension_name: String = row.try_get("extension_name")?;
        // Extensions installed into pg_catalog (like plpgsql) belong to a system schema;
        // attach them to the matching user schema when present, or the first schema if needed.
        let target_schema = if let Some(schema) = schemas.iter_mut().find(|s| s.name == schema_name)
        {
            schema
        } else if let Some(public_schema) = schemas.iter_mut().find(|s| s.name == "public") {
            public_schema
        } else if let Some(first) = schemas.first_mut() {
            first
        } else {
            continue;
        };
        let key_schema = target_schema.name.clone();
        target_schema.extensions.push(ExtensionDefinition {
            key: ObjectKey::new(ObjectKind::Extension, key_schema, extension_name),
            version: row.try_get("version")?,
            relocatable: row.try_get("relocatable")?,
            installed_schema: Some(schema_name),
            comment: row.try_get("comment")?,
        });
    }
    Ok(())
}

fn find_schema_mut<'a>(
    schemas: &'a mut [SchemaDefinition],
    schema_name: &str,
) -> Result<&'a mut SchemaDefinition, PostgresAdapterError> {
    schemas
        .iter_mut()
        .find(|schema| schema.name == schema_name)
        .ok_or_else(|| PostgresAdapterError::UnknownTable {
            schema: schema_name.into(),
            table: "<schema>".into(),
        })
}

fn find_table_mut<'a>(
    schemas: &'a mut [SchemaDefinition],
    schema_name: &str,
    table_name: &str,
) -> Result<&'a mut TableDefinition, PostgresAdapterError> {
    find_schema_mut(schemas, schema_name)?
        .tables
        .iter_mut()
        .find(|table| table.key.name == table_name)
        .ok_or_else(|| PostgresAdapterError::UnknownTable {
            schema: schema_name.into(),
            table: table_name.into(),
        })
}

fn parse_table_kind(code: &str) -> Result<TableKind, PostgresAdapterError> {
    match code {
        "r" => Ok(TableKind::Ordinary),
        "p" => Ok(TableKind::Partitioned),
        "f" => Ok(TableKind::Foreign),
        other => Err(PostgresAdapterError::UnsupportedRelationKind(other.into())),
    }
}

fn parse_identity(code: &str) -> Option<IdentityKind> {
    match code {
        "a" => Some(IdentityKind::Always),
        "d" => Some(IdentityKind::ByDefault),
        _ => None,
    }
}

fn parse_referential_action(code: &str) -> Result<ReferentialAction, PostgresAdapterError> {
    match code {
        "a" => Ok(ReferentialAction::NoAction),
        "r" => Ok(ReferentialAction::Restrict),
        "c" => Ok(ReferentialAction::Cascade),
        "n" => Ok(ReferentialAction::SetNull),
        "d" => Ok(ReferentialAction::SetDefault),
        other => Err(PostgresAdapterError::UnsupportedReferentialAction(
            other.into(),
        )),
    }
}

fn parse_match_type(code: &str) -> Result<MatchType, PostgresAdapterError> {
    match code {
        "s" => Ok(MatchType::Simple),
        "f" => Ok(MatchType::Full),
        "p" => Ok(MatchType::Partial),
        other => Err(PostgresAdapterError::UnsupportedMatchType(other.into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_postgres_catalog_codes() {
        assert_eq!(parse_table_kind("p").unwrap(), TableKind::Partitioned);
        assert_eq!(
            parse_referential_action("c").unwrap(),
            ReferentialAction::Cascade
        );
        assert_eq!(parse_match_type("f").unwrap(), MatchType::Full);
        assert_eq!(parse_identity("d"), Some(IdentityKind::ByDefault));
    }

    #[test]
    fn parses_postgres_view_reloptions() {
        assert_eq!(parse_pg_view_reloptions(None), ViewMetadata::default());
        let opts = vec![
            "security_invoker=true".to_owned(),
            "security_barrier=false".to_owned(),
            "check_option=local".to_owned(),
        ];
        assert_eq!(
            parse_pg_view_reloptions(Some(&opts)),
            ViewMetadata {
                algorithm: None,
                definer: None,
                sql_security: None,
                check_option: Some("LOCAL".into()),
                security_invoker: Some(true),
                security_barrier: Some(false),
            }
        );
    }
}
