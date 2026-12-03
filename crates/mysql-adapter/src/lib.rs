//! Read-only `MySQL` schema introspection through `information_schema`.

mod programs;
use std::{collections::BTreeMap, fmt::Write, time::Duration};

use schema_model::{
    ColumnDefinition, DatabaseInfo, DatabaseSnapshot, DatabaseType, ForeignKeyDefinition,
    IdentityKind, IndexDefinition, MatchType, ObjectKey, PrimaryKeyDefinition, ReferentialAction,
    SchemaDefinition, TableDefinition, TableKind, ViewDefinition, ViewMetadata,
};
use sqlx::{
    MySqlPool, Row,
    mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode},
};
use thiserror::Error;
use uuid::Uuid;

#[derive(Clone)]
pub struct MySqlConnectionOptions {
    connection: MySqlConnection,
    pub max_connections: u32,
    pub connect_timeout: Duration,
}

#[derive(Clone)]
enum MySqlConnection {
    Url(String),
    Fields(Box<MySqlConnectOptions>),
}

impl MySqlConnectionOptions {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            connection: MySqlConnection::Url(url.into()),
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
        ssl_mode: MySqlSslMode,
    ) -> Self {
        let mut options = MySqlConnectOptions::new()
            .host(host)
            .port(port)
            .username(username)
            .password(password)
            .ssl_mode(ssl_mode);
        if !database.is_empty() {
            options = options.database(database);
        }
        Self {
            connection: MySqlConnection::Fields(Box::new(options)),
            max_connections: 2,
            connect_timeout: Duration::from_secs(15),
        }
    }

    /// Apply local PEM files without including their contents in the saved profile.
    #[must_use]
    pub fn with_tls(mut self, tls: &schema_model::TlsConfig) -> Self {
        if let MySqlConnection::Fields(options) = self.connection {
            let mut options = *options;
            if let Some(path) = &tls.ca_certificate {
                options = options.ssl_ca(path);
            }
            if let Some(path) = &tls.client_certificate {
                options = options.ssl_client_cert(path);
            }
            if let Some(path) = &tls.client_key {
                options = options.ssl_client_key(path);
            }
            self.connection = MySqlConnection::Fields(Box::new(options));
        }
        self
    }

    /// Keep the database hostname for TLS identity verification while routing via SSH.
    #[must_use]
    pub fn with_socket(mut self, path: Option<&std::path::Path>) -> Self {
        if let (Some(path), MySqlConnection::Fields(options)) = (path, &mut self.connection) {
            **options = (**options).clone().socket(path);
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
pub enum MySqlAdapterError {
    #[error("MySQL query failed: {0}")]
    Database(#[from] sqlx::Error),
    #[error("unable to read MySQL {stage} metadata: {source}")]
    Metadata {
        stage: &'static str,
        #[source]
        source: sqlx::Error,
    },
    #[error("failed to canonicalize MySQL snapshot: {0}")]
    Canonicalization(#[from] schema_model::SchemaModelError),
    #[error("MySQL metadata referenced unknown table {0}")]
    UnknownTable(String),
    #[error("unsupported MySQL referential action {0}")]
    ReferentialAction(String),
}

/// Creates a small `MySQL` pool used only for catalog queries.
///
/// # Errors
///
/// Returns an error when the connection cannot be established.
pub async fn connect(options: &MySqlConnectionOptions) -> Result<MySqlPool, MySqlAdapterError> {
    let pool = MySqlPoolOptions::new()
        .max_connections(options.max_connections)
        .acquire_timeout(options.connect_timeout);
    connect_with_pool(options, pool).await
}

/// Connects a bounded pool for short-lived desktop sessions.
///
/// # Errors
///
/// Returns an error when the connection options are invalid or the server cannot be reached.
pub async fn connect_reusable(
    options: &MySqlConnectionOptions,
) -> Result<MySqlPool, MySqlAdapterError> {
    use sqlx::Connection;
    let pool = MySqlPoolOptions::new()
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
    options: &MySqlConnectionOptions,
    pool: MySqlPoolOptions,
) -> Result<MySqlPool, MySqlAdapterError> {
    match &options.connection {
        MySqlConnection::Url(url) => Ok(pool.connect(url).await?),
        MySqlConnection::Fields(fields) => Ok(pool.connect_with(fields.as_ref().clone()).await?),
    }
}

/// Reads database identity without accessing application rows.
///
/// # Errors
///
/// Returns an error when the metadata query fails.
pub async fn test_connection(pool: &MySqlPool) -> Result<DatabaseInfo, MySqlAdapterError> {
    read_identity(pool).await
}

async fn read_identity<'e>(
    executor: impl sqlx::Executor<'e, Database = sqlx::MySql>,
) -> Result<DatabaseInfo, MySqlAdapterError> {
    let row = sqlx::query("SELECT DATABASE() AS name, VERSION() AS version")
        .fetch_one(executor)
        .await?;
    Ok(DatabaseInfo {
        name: row.try_get("name")?,
        database_type: DatabaseType::MySql,
        version: row.try_get("version")?,
    })
}

/// Captures tables, columns, keys, indexes, and views from `information_schema`.
///
/// # Errors
///
/// Returns an error for failed catalog queries or invalid normalized metadata.
pub async fn inspect_schema(
    pool: &MySqlPool,
    source_id: Uuid,
) -> Result<DatabaseSnapshot, MySqlAdapterError> {
    let mut connection = pool.acquire().await?;
    let database = read_identity(&mut *connection).await?;
    let schema_name = database.name.clone();
    let mut schema = SchemaDefinition::empty(&schema_name);
    load_tables(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("table", error))?;
    load_columns(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("column", error))?;
    load_primary_keys(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("primary key", error))?;
    load_foreign_keys(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("foreign key", error))?;
    load_indexes(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("index", error))?;
    load_views(&mut connection, &mut schema)
        .await
        .map_err(|error| metadata_error("view", error))?;
    programs::load(&mut connection, &mut schema).await?;
    let mut snapshot = DatabaseSnapshot::new(source_id, database, vec![schema]);
    snapshot.canonicalize()?;
    Ok(snapshot)
}

async fn load_tables(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    let rows = sqlx::query("SELECT TABLE_NAME AS table_name, TABLE_COMMENT AS table_comment FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'").fetch_all(&mut *connection).await?;
    for row in rows {
        schema.tables.push(TableDefinition {
            sqlite: None,
            includes_inherited_rows: None,
            key: ObjectKey::table(&schema.name, row.try_get::<String, _>("table_name")?),
            table_kind: TableKind::Ordinary,
            columns: vec![],
            primary_key: None,
            foreign_keys: vec![],
            indexes: vec![],
            constraints: vec![],
            comment: non_empty(row.try_get("table_comment")?),
        });
    }
    // Catalog order follows the server collation. Use Rust's string order for
    // repeated table lookups while assembling the rest of the snapshot.
    schema
        .tables
        .sort_unstable_by(|a, b| a.key.name.cmp(&b.key.name));
    Ok(())
}

async fn load_columns(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    let rows = sqlx::query("SELECT c.TABLE_NAME AS table_name, c.COLUMN_NAME AS column_name, c.ORDINAL_POSITION AS ordinal_position, c.COLUMN_TYPE AS column_type, c.DATA_TYPE AS data_type, c.IS_NULLABLE AS is_nullable, c.COLUMN_DEFAULT AS column_default, c.EXTRA AS extra, c.COLUMN_COMMENT AS column_comment FROM information_schema.columns c JOIN information_schema.tables t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE='BASE TABLE' ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION").fetch_all(&mut *connection).await?;
    for row in rows {
        let table_name: String = row.try_get("table_name")?;
        let extra: String = row.try_get("extra")?;
        table_mut(schema, &table_name)?
            .columns
            .push(ColumnDefinition {
                name: row.try_get("column_name")?,
                ordinal_position: row
                    .try_get::<u32, _>("ordinal_position")?
                    .try_into()
                    .unwrap_or(i32::MAX),
                formatted_type: row.try_get("column_type")?,
                type_schema: "mysql".into(),
                type_name: row.try_get("data_type")?,
                nullable: row.try_get::<String, _>("is_nullable")? == "YES",
                default_value: row.try_get("column_default")?,
                identity: extra
                    .contains("auto_increment")
                    .then_some(IdentityKind::ByDefault),
                generated: extra.contains("VIRTUAL GENERATED")
                    || extra.contains("STORED GENERATED"),
                comment: non_empty(row.try_get("column_comment")?),
            });
    }
    Ok(())
}

async fn load_primary_keys(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    let rows = sqlx::query("SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name FROM information_schema.key_column_usage WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION").fetch_all(&mut *connection).await?;
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for row in rows {
        grouped
            .entry(row.try_get("table_name")?)
            .or_default()
            .push(row.try_get("column_name")?);
    }
    for (table, columns) in grouped {
        table_mut(schema, &table)?.primary_key = Some(PrimaryKeyDefinition {
            name: "PRIMARY".into(),
            columns,
        });
    }
    Ok(())
}

async fn load_foreign_keys(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    // Fetch each catalog once. Joining these views on the server can scan
    // the referential constraints repeatedly as the number of keys grows.
    let rules = sqlx::query(
        "SELECT TABLE_NAME, CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE
         FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?",
    )
    .bind(&schema.name)
    .fetch_all(&mut *connection)
    .await?;
    let mut rules_by_key = BTreeMap::new();
    for row in rules {
        rules_by_key.insert(
            (
                row.try_get::<String, _>("TABLE_NAME")?,
                row.try_get::<String, _>("CONSTRAINT_NAME")?,
            ),
            (
                parse_action(row.try_get("UPDATE_RULE")?)?,
                parse_action(row.try_get("DELETE_RULE")?)?,
            ),
        );
    }
    let rows = sqlx::query(
        "SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA,
                REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
         FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
    )
    .bind(&schema.name)
    .fetch_all(&mut *connection)
    .await?;
    let mut grouped: BTreeMap<(String, String), ForeignKeyDefinition> = BTreeMap::new();
    for row in rows {
        let key = (row.try_get("TABLE_NAME")?, row.try_get("CONSTRAINT_NAME")?);
        let Some(&(on_update, on_delete)) = rules_by_key.get(&key) else {
            continue;
        };
        let name = key.1.clone();
        let entry = grouped.entry(key).or_insert(ForeignKeyDefinition {
            name,
            columns: vec![],
            referenced_schema: row.try_get("REFERENCED_TABLE_SCHEMA")?,
            referenced_table: row.try_get("REFERENCED_TABLE_NAME")?,
            referenced_columns: vec![],
            on_update,
            on_delete,
            match_type: MatchType::Simple,
            deferrable: false,
            initially_deferred: false,
        });
        entry.columns.push(row.try_get("COLUMN_NAME")?);
        entry
            .referenced_columns
            .push(row.try_get("REFERENCED_COLUMN_NAME")?);
    }
    for ((table, _), key) in grouped {
        table_mut(schema, &table)?.foreign_keys.push(key);
    }
    Ok(())
}

async fn load_indexes(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    let expressions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM information_schema.columns WHERE TABLE_SCHEMA='information_schema' AND TABLE_NAME='STATISTICS' AND COLUMN_NAME='EXPRESSION'").fetch_one(&mut *connection).await?;
    let query = if expressions > 0 {
        "SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, INDEX_TYPE AS index_type, CAST(NON_UNIQUE AS SIGNED) AS non_unique, COLUMN_NAME AS column_name, EXPRESSION AS expression, CAST(SUB_PART AS SIGNED) AS prefix_length, COLLATION AS direction FROM information_schema.statistics WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX"
    } else {
        "SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, INDEX_TYPE AS index_type, CAST(NON_UNIQUE AS SIGNED) AS non_unique, COLUMN_NAME AS column_name, NULL AS expression, CAST(SUB_PART AS SIGNED) AS prefix_length, COLLATION AS direction FROM information_schema.statistics WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX"
    };
    let rows = sqlx::query(query).fetch_all(&mut *connection).await?;
    let mut grouped: BTreeMap<(String, String), IndexDefinition> = BTreeMap::new();
    for row in rows {
        let table: String = row.try_get("table_name")?;
        let name: String = row.try_get("index_name")?;
        let entry = grouped
            .entry((table, name.clone()))
            .or_insert(IndexDefinition {
                definition: None,
                name: name.clone(),
                method: row.try_get("index_type")?,
                columns: vec![],
                // NON_UNIQUE was read as u8 and always failed to decode, so
                // the fallback it used to have reported every index as
                // non-unique. Its width also varies — INT on MySQL 8, BIGINT on
                // MariaDB and 5.7 — so the query casts it and we read one type
                // rather than guessing per server.
                unique: row.try_get::<i64, _>("non_unique")? == 0,
                primary: name == "PRIMARY",
                predicate: None,
            });
        let column_name: Option<String> = row.try_get("column_name")?;
        let expression: Option<String> = row.try_get("expression")?;
        let mut part = column_name
            .map(|name| format!("`{}`", name.replace('`', "``")))
            .or_else(|| expression.map(|value| format!("({value})")))
            .unwrap_or_else(|| index_part(None));
        if let Some(prefix) = row.try_get::<Option<i64>, _>("prefix_length")? {
            let _ = write!(part, "({prefix})");
        }
        if row.try_get::<Option<String>, _>("direction")?.as_deref() == Some("D") {
            part.push_str(" DESC");
        }
        let definition = entry.definition.get_or_insert_with(String::new);
        if !definition.is_empty() {
            definition.push_str(", ");
        }
        definition.push_str(&part);
        let column: Option<String> = row.try_get("column_name")?;
        entry.columns.push(
            column
                .or(row.try_get("expression")?)
                .unwrap_or_else(|| index_part(None)),
        );
    }
    for ((table, _), mut index) in grouped {
        index.definition = Some(if index.primary {
            format!(
                "PRIMARY KEY USING {} ({})",
                index.method,
                index.definition.as_deref().unwrap_or("")
            )
        } else {
            format!(
                "{}INDEX `{}` USING {} ({})",
                if index.unique { "UNIQUE " } else { "" },
                index.name.replace('`', "``"),
                index.method,
                index.definition.as_deref().unwrap_or("")
            )
        });
        table_mut(schema, &table)?.indexes.push(index);
    }
    Ok(())
}

async fn load_views(
    connection: &mut sqlx::MySqlConnection,
    schema: &mut SchemaDefinition,
) -> Result<(), MySqlAdapterError> {
    let rows = sqlx::query(
        "SELECT TABLE_NAME AS table_name, VIEW_DEFINITION AS view_definition, \
         DEFINER AS definer, SECURITY_TYPE AS security_type, CHECK_OPTION AS check_option \
         FROM information_schema.views WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME",
    )
    .fetch_all(&mut *connection)
    .await?;
    for row in rows {
        let definer = row
            .try_get::<Option<String>, _>("definer")?
            .and_then(non_empty);
        let sql_security = row
            .try_get::<Option<String>, _>("security_type")?
            .and_then(non_empty);
        let check_option = row
            .try_get::<Option<String>, _>("check_option")?
            .and_then(non_empty);
        schema.views.push(ViewDefinition {
            indexes: Vec::new(),
            key: ObjectKey::new(
                schema_model::ObjectKind::View,
                &schema.name,
                row.try_get::<String, _>("table_name")?,
            ),
            definition: row.try_get("view_definition")?,
            materialized: false,
            comment: None,
            view_meta: Some(ViewMetadata {
                algorithm: Some("UNDEFINED".into()),
                definer,
                sql_security,
                check_option,
                security_invoker: None,
                security_barrier: None,
            }),
        });
    }
    Ok(())
}

fn table_mut<'a>(
    schema: &'a mut SchemaDefinition,
    name: &str,
) -> Result<&'a mut TableDefinition, MySqlAdapterError> {
    let index = schema
        .tables
        .binary_search_by(|table| table.key.name.as_str().cmp(name))
        .map_err(|_| MySqlAdapterError::UnknownTable(name.into()))?;
    Ok(&mut schema.tables[index])
}
fn non_empty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}
fn index_part(column_name: Option<String>) -> String {
    // MySQL 8.0.13+ reports NULL here for functional key parts. The expression
    // is not available on older servers, so retain a stable placeholder rather
    // than failing the entire schema capture.
    column_name.unwrap_or_else(|| "(expression)".into())
}
fn metadata_error(stage: &'static str, error: MySqlAdapterError) -> MySqlAdapterError {
    match error {
        MySqlAdapterError::Database(source) => MySqlAdapterError::Metadata { stage, source },
        other => other,
    }
}
fn parse_action(value: &str) -> Result<ReferentialAction, MySqlAdapterError> {
    match value {
        "NO ACTION" => Ok(ReferentialAction::NoAction),
        "RESTRICT" => Ok(ReferentialAction::Restrict),
        "CASCADE" => Ok(ReferentialAction::Cascade),
        "SET NULL" => Ok(ReferentialAction::SetNull),
        "SET DEFAULT" => Ok(ReferentialAction::SetDefault),
        other => Err(MySqlAdapterError::ReferentialAction(other.into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_mysql_referential_actions() {
        assert_eq!(parse_action("CASCADE").unwrap(), ReferentialAction::Cascade);
        assert!(parse_action("UNKNOWN").is_err());
    }
    #[test]
    fn removes_empty_catalog_comments() {
        assert_eq!(non_empty("  ".into()), None);
        assert_eq!(non_empty("Accounts".into()).as_deref(), Some("Accounts"));
    }
    #[test]
    fn keeps_functional_index_parts_without_a_column_name() {
        assert_eq!(index_part(None), "(expression)");
        assert_eq!(index_part(Some("email".into())), "email");
    }
}
