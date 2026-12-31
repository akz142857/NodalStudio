//! Explicit, bounded Code checks. Only a regenerated query can reach the read-only engine.
//! The ordinary query history, local adaptation and agent context never receive this sample.
use std::{
    panic::AssertUnwindSafe,
    path::Path,
    time::{Duration, Instant},
};

use cap_fs_ext::MetadataExt;
use chrono::{DateTime, Utc};
use futures_util::FutureExt;
use query_engine::{ExecuteQueryRequest, QueryCell, QueryError, QueryExecutionResult};
use schema_model::{DataSourceProfile, DatabaseSnapshot, DatabaseType, ObjectKey, TableKind};
use serde::{Deserialize, Serialize};
use sqlx::Connection;
use tauri::{State, ipc::Channel};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{AppState, DatabasePool, commands::query, sqlite_source};

type Checked<T> = Result<T, &'static str>;
const STALE: &str = "stale";
const UNSUPPORTED: &str = "unsupported";
const FAILED: &str = "failed";
const CANCELLED: &str = "cancelled";
const SAMPLE: u32 = 100;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(9);

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Target {
    source_id: Uuid,
    snapshot_id: Uuid,
    connection_revision: DateTime<Utc>,
    parent_revision: Option<DateTime<Utc>>,
    schema: String,
    table: String,
    column: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Execution {
    #[serde(flatten)]
    target: Target,
    query_id: Uuid,
    sql: String,
    binding: String,
}

#[derive(Serialize)]
pub(crate) struct Preview {
    sql: String,
    binding: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    query_id: Uuid,
    sampled: u32,
    nulls: Option<u32>,
    duration_ms: u64,
}

#[derive(PartialEq, Eq)]
struct Binding {
    profile: DataSourceProfile,
    parent: Option<DataSourceProfile>,
    snapshot_fingerprint: String,
    local_file: Option<(u64, u64, String)>,
}

impl Binding {
    fn digest(&self, target: &Target) -> String {
        // Never serialize the full profile, credential handles or SQLite grants.
        semantic_model::knowledge::digest(&(
            target,
            &self.snapshot_fingerprint,
            &self.local_file,
            self.profile.server_source_id,
            semantic_model::knowledge::source_identity(Some(&self.profile)),
            self.profile
                .security
                .ssh
                .as_ref()
                .map(|ssh| (&ssh.host, ssh.port, &ssh.username)),
        ))
    }
}

fn validate_parent(
    profile: &DataSourceProfile,
    parent: Option<&DataSourceProfile>,
    revision: Option<DateTime<Utc>>,
    captured: DateTime<Utc>,
) -> Checked<()> {
    if profile.server_source_id != parent.map(|p| p.id) || parent.map(|p| p.updated_at) != revision
    {
        return Err(STALE);
    }
    if let Some(server) = parent {
        if !server.is_server_connection()
            || server.server_source_id.is_some()
            || server.updated_at > captured
            || server.database_type != profile.database_type
            || server.host != profile.host
            || server.port != profile.port
            || server.username != profile.username
            || server.security != profile.security
            || server.ssl_mode != profile.ssl_mode
        {
            return Err(STALE);
        }
        crate::connection_credentials::require_binding(server).map_err(|_| UNSUPPORTED)?;
    }
    Ok(())
}

fn sqlite_identity(profile: &DataSourceProfile, captured: DateTime<Utc>) -> Checked<(u64, u64)> {
    let file = profile.sqlite.as_ref().ok_or(UNSUPPORTED)?;
    let _grant = sqlite_source::access(file).map_err(|_| UNSUPPORTED)?;
    let path = Path::new(&file.path);
    if path.file_name().and_then(|n| n.to_str()) != Some(&profile.database)
        || !path.symlink_metadata().is_ok_and(|meta| meta.is_file())
    {
        return Err(STALE);
    }
    let handle = cap_std::fs::File::from_std(std::fs::File::open(path).map_err(|_| UNSUPPORTED)?);
    let meta = handle.metadata().map_err(|_| FAILED)?;
    if !meta.is_file()
        || meta
            .created()
            .is_ok_and(|created| DateTime::<Utc>::from(created.into_std()) > captured)
    {
        return Err(STALE);
    }
    Ok((meta.dev(), meta.ino()))
}

fn resolve_table<'a>(
    target: &Target,
    snapshot: &'a DatabaseSnapshot,
) -> Checked<&'a schema_model::TableDefinition> {
    let schema = &target.schema;
    let key = ObjectKey::table(schema, &target.table);
    let mut candidates = snapshot
        .schemas
        .iter()
        .filter(|s| &s.name == schema)
        .flat_map(|s| &s.tables)
        .filter(|t| t.key == key);
    let table = candidates.next().ok_or(STALE)?;
    if candidates.next().is_some()
        || table.table_kind != TableKind::Ordinary
        || table.includes_inherited_rows == Some(true)
        || table.sqlite.as_ref().is_some_and(|meta| meta.virtual_table)
    {
        return Err(UNSUPPORTED);
    }
    if let Some(column) = &target.column
        && table.columns.iter().filter(|c| &c.name == column).count() != 1
    {
        return Err(STALE);
    }
    Ok(table)
}

async fn bind(state: &AppState, target: &Target) -> Checked<Binding> {
    let get = |id| state.store.get_data_source(id);
    let profile = get(target.source_id)
        .await
        .map_err(|_| FAILED)?
        .ok_or(STALE)?;
    let snapshot = state
        .store
        .latest_snapshot(target.source_id)
        .await
        .map_err(|_| FAILED)?
        .ok_or(STALE)?;
    if profile.id != target.source_id
        || profile.updated_at != target.connection_revision
        || snapshot.id != target.snapshot_id
        || snapshot.source_id != target.source_id
        || profile.database != snapshot.database.name
        || profile.database_type != snapshot.database.database_type
    {
        return Err(STALE);
    }
    crate::write_guard::ensure_database_scoped_profile(&profile).map_err(|_| UNSUPPORTED)?;
    if profile
        .connection_sync
        .is_some_and(|identity| identity.pending)
    {
        return Err(UNSUPPORTED);
    }
    let parent = match profile.server_source_id {
        Some(id) => Some(get(id).await.map_err(|_| FAILED)?.ok_or(STALE)?),
        None => None,
    };
    let captured = state
        .store
        .code_verification_captured_at(&snapshot, &profile)
        .await
        .map_err(|_| STALE)?;
    if profile.updated_at > captured {
        return Err(STALE);
    }
    validate_parent(&profile, parent.as_ref(), target.parent_revision, captured)?;
    let table = resolve_table(target, &snapshot)?;
    let local_file = match profile.database_type {
        DatabaseType::Sqlite => {
            if target.schema != "main" || parent.is_some() {
                return Err(UNSUPPORTED);
            }
            let ddl = table.sqlite.as_ref().ok_or(UNSUPPORTED)?.definition.clone();
            let (device, inode) = sqlite_identity(&profile, captured)?;
            Some((device, inode, ddl))
        }
        DatabaseType::PostgreSql | DatabaseType::MySql => {
            crate::connection_credentials::require_binding(&profile).map_err(|_| UNSUPPORTED)?;
            if (profile.database_type == DatabaseType::MySql && target.schema != profile.database)
                || profile.sqlite.is_some()
                || crate::effective_settings(&state.store, Some(profile.id))
                    .await
                    .map_err(|_| FAILED)?
                    .app
                    .privacy
                    .offline_mode
            {
                return Err(UNSUPPORTED);
            }
            None
        }
    };
    Ok(Binding {
        profile,
        parent,
        snapshot_fingerprint: snapshot.fingerprint,
        local_file,
    })
}

fn statement(target: &Target, dialect: DatabaseType) -> Checked<String> {
    let (delimiter, cast) = if dialect == DatabaseType::MySql {
        ('`', "CHAR")
    } else {
        ('"', "TEXT")
    };
    let quote = |name: &str| {
        if name.is_empty() || name.len() > 1024 || name.chars().any(char::is_control) {
            return Err(UNSUPPORTED);
        }
        let escaped = name.replace(delimiter, &format!("{delimiter}{delimiter}"));
        Ok(format!("{delimiter}{escaped}{delimiter}"))
    };
    let schema = quote(&target.schema)?;
    let table = quote(&target.table)?;
    let relation = match dialect {
        // Exclude descendants even if a child is added after the metadata check.
        DatabaseType::PostgreSql => format!("ONLY ({schema}.{table})"),
        _ => format!("{schema}.{table}"),
    };
    // Qualifying the column also prevents SQLite from treating a missing quoted name as a literal.
    let (projection, nulls) = if let Some(column) = &target.column {
        (
            format!("t.{}", quote(column)?),
            format!(", CAST(COUNT(*) - COUNT(sample_value) AS {cast}) AS null_count"),
        )
    } else {
        ("1".to_owned(), String::new())
    };
    let sql = format!(
        "SELECT CAST(COUNT(*) AS {cast}) AS sampled{nulls}\nFROM (\n  SELECT {projection} AS sample_value\n  FROM {relation} AS t\n  LIMIT {SAMPLE}\n) AS sample_rows"
    );
    match dialect {
        DatabaseType::Sqlite => query_engine::validate_read_only_sqlite(&sql),
        DatabaseType::MySql => query_engine::validate_read_only_mysql(&sql),
        DatabaseType::PostgreSql => query_engine::validate_read_only_postgres(&sql),
    }
    .map_err(|_| UNSUPPORTED)?;
    Ok(sql)
}

fn query_error(error: &QueryError) -> &'static str {
    match error {
        QueryError::Timeout => "timeout",
        QueryError::Cancelled => CANCELLED,
        _ => FAILED,
    }
}

fn receipt(input: &Execution, result: &QueryExecutionResult) -> Checked<Receipt> {
    let fields = if input.target.column.is_some() { 2 } else { 1 };
    let [row] = result.rows.as_slice() else {
        return Err(FAILED);
    };
    if result.query_id != input.query_id
        || result.truncated
        || result.row_count != 1
        || row.len() != fields
        || result.columns.len() != fields
        || result.columns[0].name != "sampled"
        || (fields == 2 && result.columns[1].name != "null_count")
    {
        return Err(FAILED);
    }
    let count = |cell: &QueryCell| match cell {
        QueryCell::Text {
            value,
            truncated: false,
        } => value.parse::<u32>().map_err(|_| FAILED),
        _ => Err(FAILED),
    };
    let sampled = count(&row[0])?;
    let nulls = row.get(1).map(count).transpose()?;
    if sampled > SAMPLE || nulls.is_some_and(|n| n > sampled) {
        return Err(FAILED);
    }
    Ok(Receipt {
        query_id: input.query_id,
        sampled,
        nulls,
        duration_ms: result.duration_ms,
    })
}

async fn recheck(state: &AppState, target: &Target, binding: &Binding) -> Checked<()> {
    if &bind(state, target).await? != binding {
        return Err(STALE);
    }
    Ok(())
}

async fn sqlite_sample(
    state: &AppState,
    target: &Target,
    binding: &Binding,
    request: &ExecuteQueryRequest,
    token: &CancellationToken,
) -> Checked<QueryExecutionResult> {
    let file = binding.profile.sqlite.as_ref().ok_or(UNSUPPORTED)?;
    let (_, _, expected_ddl) = binding.local_file.as_ref().ok_or(UNSUPPORTED)?;
    let _grant = sqlite_source::access(file).map_err(|_| UNSUPPORTED)?;
    let mut connection = tokio::time::timeout(
        CONNECT_TIMEOUT,
        sqlite_adapter::connect(Path::new(&file.path)),
    )
    .await
    .map_err(|_| "timeout")?
    .map_err(|_| FAILED)?;
    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
    let result = async {
        recheck(state, target, binding).await?;
        if token.is_cancelled() {
            return Err(CANCELLED);
        }
        sqlite_adapter::set_deadline(&mut connection, token.clone(), deadline)
            .await
            .map_err(|_| FAILED)?;
        // Check the actual relation and sample it in the same read transaction.
        let mut tx = connection.begin().await.map_err(|_| FAILED)?;
        let ddl: Option<String> = sqlx::query_scalar(
            "SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?",
        )
        .bind(&target.table)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| FAILED)?;
        if ddl.as_ref() != Some(expected_ddl) {
            return Err(STALE);
        }
        query_engine::execute_sqlite_query(&mut tx, request, token)
            .await
            .map_err(|e| query_error(&e))
    }
    .await;
    connection.close().await.map_err(|_| FAILED)?;
    if Instant::now() >= deadline {
        return Err("timeout");
    }
    result
}

async fn network_sample(
    state: &AppState,
    target: &Target,
    binding: &Binding,
    request: &ExecuteQueryRequest,
    token: &CancellationToken,
) -> Checked<QueryExecutionResult> {
    let mut offline = state.subscribe_offline();
    let session = tokio::select! {
        biased;
        () = token.cancelled() => return Err(CANCELLED),
        _ = offline.wait_for(|mode| *mode) => return Err(UNSUPPORTED),
        result = tokio::time::timeout(CONNECT_TIMEOUT, query::prepare_read_session(state, &binding.profile, None)) =>
            result.map_err(|_| "timeout")?.map_err(|e| query_error(&e))?,
    };
    recheck(state, target, binding).await?;
    let query = async {
        match &session.pool {
            DatabasePool::MySql(pool) => {
                query_engine::execute_mysql_query_for_base_table(
                    pool,
                    request,
                    token,
                    &binding.profile.database,
                    &target.table,
                )
                .await
            }
            DatabasePool::Postgres(pool) => {
                query_engine::execute_postgres_query_for_base_table(
                    pool,
                    request,
                    token,
                    &binding.profile.database,
                    &target.schema,
                    &target.table,
                )
                .await
            }
        }
    };
    tokio::pin!(query);
    tokio::select! {
        biased;
        () = async { let _ = offline.wait_for(|mode| *mode).await; } => {
            token.cancel();
            let _ = query.await;
            Err(CANCELLED)
        }
        result = &mut query => result.map_err(|e| match e {
            QueryError::Validation(_) => STALE,
            _ => query_error(&e),
        }),
    }
}

async fn run(state: &AppState, input: &Execution, token: &CancellationToken) -> Checked<Receipt> {
    let target = &input.target;
    let binding = bind(state, target).await?;
    let sql = statement(target, binding.profile.database_type)?;
    if sql != input.sql || binding.digest(target) != input.binding {
        return Err(STALE);
    }
    if token.is_cancelled() {
        return Err(CANCELLED);
    }
    let request = ExecuteQueryRequest {
        query_id: input.query_id,
        sql,
        row_limit: 1,
        timeout_ms: 5_000,
        max_cell_bytes: 64,
        max_result_bytes: 1024,
    };
    let result = if binding.local_file.is_some() {
        sqlite_sample(state, target, &binding, &request, token).await?
    } else {
        network_sample(state, target, &binding, &request, token).await?
    };
    recheck(state, target, &binding).await?;
    receipt(input, &result)
}

#[tauri::command]
pub(crate) async fn preview_code_verification(
    input: Target,
    state: State<'_, AppState>,
) -> Result<Preview, String> {
    preview(&state, &input).await.map_err(str::to_owned)
}

async fn preview(state: &AppState, target: &Target) -> Checked<Preview> {
    let binding = bind(state, target).await?;
    Ok(Preview {
        sql: statement(target, binding.profile.database_type)?,
        binding: binding.digest(target),
    })
}

async fn execute(
    input: Execution,
    state: &AppState,
    on_registered: Channel<()>,
) -> Checked<Receipt> {
    let token = CancellationToken::new();
    let _cancel = token.clone().drop_guard();
    let id = input.query_id;
    let registration =
        query::register_active_read_query(state, input.target.source_id, id, token.clone())
            .await
            .map_err(|_| "busy")?;
    // No await after registration until a detached owner is responsible for cleanup.
    let state = state.clone();
    tokio::spawn(async move {
        let outcome = AssertUnwindSafe(async {
            on_registered.send(()).map_err(|_| CANCELLED)?;
            run(&state, &input, &token).await
        })
        .catch_unwind()
        .await
        .unwrap_or(Err(FAILED));
        registration.finish().await;
        if token.is_cancelled() {
            Err(CANCELLED)
        } else {
            outcome
        }
    })
    .await
    .map_err(|_| FAILED)?
}

#[tauri::command]
pub(crate) async fn execute_code_verification(
    input: Execution,
    state: State<'_, AppState>,
    on_registered: Channel<()>,
) -> Result<Receipt, String> {
    execute(input, &state, on_registered)
        .await
        .map_err(str::to_owned)
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use crate::sqlite_source::tests::{app_state, profile};
    use sqlx::Executor;

    async fn fixture() -> (tempfile::TempDir, AppState, Target) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("local.db");
        let mut db = sqlx::SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
        db.execute(
            "CREATE TABLE \"order.items\" (\"ref\"\"und\" TEXT);
             CREATE TABLE empty_table (n INT);
             CREATE VIEW view_only AS SELECT n FROM empty_table;
             WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<120)
             INSERT INTO \"order.items\" SELECT CASE WHEN n%4 = 0 THEN NULL ELSE 'private' END FROM seq;"
        ).await.unwrap();
        db.close().await.unwrap();
        let user = profile(&path);
        let state = app_state(&user).await;
        let snapshot = sqlite_source::capture(user.clone(), Duration::from_secs(4))
            .await
            .unwrap();
        state.store.save_snapshot(&snapshot).await.unwrap();
        let target = Target {
            source_id: user.id,
            snapshot_id: snapshot.id,
            connection_revision: user.updated_at,
            parent_revision: None,
            schema: "main".into(),
            table: "order.items".into(),
            column: Some("ref\"und".into()),
        };
        (temp, state, target)
    }

    async fn input(state: &AppState, target: &Target) -> Execution {
        let preview = preview(state, target).await.unwrap();
        Execution {
            sql: preview.sql,
            binding: preview.binding,
            query_id: Uuid::new_v4(),
            target: target.clone(),
        }
    }

    fn channel() -> Channel<()> {
        Channel::new(|_| Ok(()))
    }

    #[tokio::test]
    async fn preview_rejects_older_same_schema_sqlite_file_swapped_before_execution() {
        let (older, _, _) = fixture().await;
        let (dir, state, target) = fixture().await;
        let request = input(&state, &target).await;
        let path = dir.path().join("local.db");
        std::fs::rename(&path, dir.path().join("original.db")).unwrap();
        std::fs::rename(older.path().join("local.db"), &path).unwrap();
        let fresh = preview(&state, &target).await.unwrap();
        assert_eq!(fresh.sql, request.sql);
        assert_ne!(fresh.binding, request.binding);
        assert!(matches!(
            execute(request, &state, channel()).await,
            Err(STALE)
        ));
        assert!(state.active_queries.lock().await.is_empty());
    }

    #[tokio::test]
    async fn rejects_swapped_sqlite_file_and_missing_local_binding() {
        let (dir, state, target) = fixture().await;
        let before = bind(&state, &target).await.unwrap();
        let path = dir.path().join("local.db");
        let original = dir.path().join("saved.db");
        std::fs::rename(&path, &original).unwrap();
        std::fs::copy(&original, &path).unwrap();
        assert_eq!(recheck(&state, &target, &before).await, Err(STALE));
        let mut imported = before.profile;
        imported.sqlite = None;
        state.store.save_data_source(&imported).await.unwrap();
        assert_eq!(bind(&state, &target).await.err(), Some(UNSUPPORTED));
    }

    #[tokio::test]
    async fn invalid_aggregates_cannot_become_receipts() {
        let (_dir, state, target) = fixture().await;
        let request = input(&state, &target).await;
        let count = |n: u32| QueryCell::Text {
            value: n.to_string(),
            truncated: false,
        };
        let mut result = QueryExecutionResult {
            query_id: request.query_id,
            columns: ["sampled", "null_count"]
                .map(|name| query_engine::QueryColumn {
                    name: name.to_owned(),
                    database_type: "TEXT".to_owned(),
                })
                .to_vec(),
            rows: vec![vec![count(100), count(1)]],
            row_count: 1,
            truncated: false,
            duration_ms: 1,
            notices: vec![],
        };
        assert!(receipt(&request, &result).is_ok());
        result.truncated = true;
        assert!(matches!(receipt(&request, &result), Err(FAILED)));
        result.truncated = false;
        for row in [
            vec![count(101), count(0)],
            vec![count(2), count(3)],
            vec![count(1)],
            vec![count(1), QueryCell::Null],
        ] {
            result.rows[0] = row;
            assert!(matches!(receipt(&request, &result), Err(FAILED)));
        }
        assert_eq!(query_error(&QueryError::Timeout), "timeout");
    }

    #[test]
    fn generated_aggregates_are_bounded_and_dialect_quoted() {
        let mut target = Target {
            source_id: Uuid::new_v4(),
            snapshot_id: Uuid::new_v4(),
            connection_revision: Utc::now(),
            parent_revision: None,
            schema: "sales.us".into(),
            table: "order`s".into(),
            column: Some("ref\"und".into()),
        };
        for dialect in [
            DatabaseType::MySql,
            DatabaseType::PostgreSql,
            DatabaseType::Sqlite,
        ] {
            let sql = statement(&target, dialect).unwrap();
            assert!(sql.contains("LIMIT 100\n) AS sample_rows"));
            assert!(sql.contains("COUNT(*) - COUNT(sample_value)"));
            if dialect == DatabaseType::MySql {
                assert!(sql.contains("FROM `sales.us`.`order``s` AS t"));
                assert!(sql.contains("SELECT t.`ref\"und`"));
            } else {
                if dialect == DatabaseType::PostgreSql {
                    assert!(sql.contains("FROM ONLY (\"sales.us\".\"order`s\") AS t"));
                } else {
                    assert!(sql.contains("FROM \"sales.us\".\"order`s\" AS t"));
                }
                assert!(sql.contains("SELECT t.\"ref\"\"und\""));
            }
        }
        target.column = None;
        assert!(
            statement(&target, DatabaseType::Sqlite)
                .unwrap()
                .contains("SELECT 1 AS sample_value")
        );
        target.table = "bad\0name".into();
        assert_eq!(statement(&target, DatabaseType::MySql), Err(UNSUPPORTED));
    }

    #[tokio::test]
    async fn sqlite_returns_only_counts_leaves_file_and_history_untouched() {
        let (dir, state, mut target) = fixture().await;
        let path = dir.path().join("local.db");
        let bytes = std::fs::read(&path).unwrap();
        let mut settings = state.store.get_app_settings().await.unwrap();
        settings.privacy.offline_mode = true;
        state.store.save_app_settings(&settings).await.unwrap();
        let result = execute(input(&state, &target).await, &state, channel())
            .await
            .unwrap();
        assert_eq!((result.sampled, result.nulls), (100, Some(25)));
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 4);
        assert!(!json.to_string().contains("private"));
        target.column = None;
        let table = execute(input(&state, &target).await, &state, channel())
            .await
            .unwrap();
        assert_eq!((table.sampled, table.nulls), (100, None));
        target.table = "empty_table".into();
        target.column = Some("n".into());
        let empty = execute(input(&state, &target).await, &state, channel())
            .await
            .unwrap();
        assert_eq!((empty.sampled, empty.nulls), (0, Some(0)));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert!(state.active_queries.lock().await.is_empty());
        assert!(
            state
                .store
                .list_query_history(target.source_id, 100)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn rejects_modified_sql_schema_drift_and_wrong_snapshot() {
        let (dir, state, target) = fixture().await;
        let mut changed = input(&state, &target).await;
        changed.sql.push_str("; DELETE FROM empty_table");
        assert!(matches!(
            execute(changed, &state, channel()).await,
            Err(STALE)
        ));
        let mut wrong = target.clone();
        wrong.snapshot_id = Uuid::new_v4();
        assert_eq!(bind(&state, &wrong).await.err(), Some(STALE));
        wrong = target.clone();
        wrong.column = Some("missing".into());
        assert_eq!(bind(&state, &wrong).await.err(), Some(STALE));
        wrong = target.clone();
        wrong.table = "view_only".to_owned();
        assert_eq!(bind(&state, &wrong).await.err(), Some(STALE));
        let before = bind(&state, &target).await.unwrap();
        let mut db = sqlx::SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new().filename(dir.path().join("local.db")),
        )
        .await
        .unwrap();
        db.execute("ALTER TABLE \"order.items\" ADD COLUMN changed TEXT")
            .await
            .unwrap();
        db.close().await.unwrap();
        assert!(matches!(
            execute(input(&state, &target).await, &state, channel()).await,
            Err(STALE)
        ));
        let mut profile = before.profile.clone();
        profile.updated_at = Utc::now();
        state.store.save_data_source(&profile).await.unwrap();
        assert_eq!(recheck(&state, &target, &before).await, Err(STALE));
        let revised = Target {
            connection_revision: profile.updated_at,
            ..target
        };
        assert_eq!(bind(&state, &revised).await.err(), Some(STALE));
        assert!(state.active_queries.lock().await.is_empty());
    }

    #[tokio::test]
    async fn cancellation_and_duplicate_ids_keep_registration_consistent() {
        let (_dir, state, target) = fixture().await;
        let request = input(&state, &target).await;
        let id = request.query_id;
        let active = state.active_queries.clone();
        let stop = Channel::new(move |_| {
            active.try_lock().unwrap().get(&id).unwrap().1.cancel();
            Ok(())
        });
        assert!(matches!(
            execute(request, &state, stop).await,
            Err(CANCELLED)
        ));
        assert!(state.active_queries.lock().await.is_empty());
        let duplicate = input(&state, &target).await;
        let first = CancellationToken::new();
        let _registration = query::register_active_read_query(
            &state,
            target.source_id,
            duplicate.query_id,
            first.clone(),
        )
        .await
        .unwrap();
        assert!(matches!(
            execute(duplicate, &state, channel()).await,
            Err("busy")
        ));
        assert_eq!(state.active_queries.lock().await.len(), 1);
        assert!(!first.is_cancelled());
    }

    async fn network_fixture() -> (
        AppState,
        DataSourceProfile,
        DataSourceProfile,
        DatabaseSnapshot,
        Target,
    ) {
        let (_dir, state, target) = fixture().await;
        let mut server = state
            .store
            .get_data_source(target.source_id)
            .await
            .unwrap()
            .unwrap();
        server.id = Uuid::new_v4();
        server.database_type = DatabaseType::MySql;
        server.database.clear();
        server.sqlite = None;
        server.host = "db.invalid".into();
        server.username = "user".into();
        server.port = 3306;
        let mut child = server.clone();
        child.server_source_id = Some(server.id);
        child.id = Uuid::new_v4();
        child.database = "sales".to_string();
        let mut schema = schema_model::SchemaDefinition::empty("sales");
        schema
            .tables
            .push(schema_model::TableDefinition::empty("sales", "orders"));
        let snapshot = DatabaseSnapshot::new(
            child.id,
            schema_model::DatabaseInfo {
                name: "sales".into(),
                database_type: DatabaseType::MySql,
                version: "8".into(),
            },
            vec![schema],
        );
        state.store.save_data_source(&server).await.unwrap();
        state.store.save_data_source(&child).await.unwrap();
        state
            .store
            .save_captured_snapshot_for(&child, &snapshot)
            .await
            .unwrap();
        let input = Target {
            source_id: child.id,
            snapshot_id: snapshot.id,
            connection_revision: child.updated_at,
            parent_revision: Some(server.updated_at),
            schema: "sales".into(),
            table: "orders".into(),
            column: None,
        };
        (state, server, child, snapshot, input)
    }

    fn sample_request(target: &Target, dialect: DatabaseType) -> ExecuteQueryRequest {
        ExecuteQueryRequest {
            query_id: Uuid::new_v4(),
            sql: statement(target, dialect).unwrap(),
            row_limit: 1,
            timeout_ms: 5_000,
            max_cell_bytes: 64,
            max_result_bytes: 1024,
        }
    }

    fn sample_counts(
        target: &Target,
        request: &ExecuteQueryRequest,
        result: &QueryExecutionResult,
    ) -> (u32, Option<u32>) {
        let input = Execution {
            target: target.clone(),
            sql: request.sql.clone(),
            binding: String::new(),
            query_id: request.query_id,
        };
        let sample = receipt(&input, result).unwrap();
        (sample.sampled, sample.nulls)
    }

    #[tokio::test]
    #[ignore = "requires a disposable NODAL_CODE_MYSQL_URL with sales.orders(n) = (1), (NULL), (3) and a sales.view_only view"]
    async fn mysql_sample_and_reject_live_view() {
        let pool = sqlx::MySqlPool::connect(&std::env::var("NODAL_CODE_MYSQL_URL").unwrap())
            .await
            .unwrap();
        let (_, _, _, _, mut target) = network_fixture().await;
        target.column = Some("n".into());
        for table in ["orders", "view_only"] {
            target.table = table.into();
            let request = sample_request(&target, DatabaseType::MySql);
            let result = query_engine::execute_mysql_query_for_base_table(
                &pool,
                &request,
                &CancellationToken::new(),
                &target.schema,
                table,
            )
            .await;
            if table == "view_only" {
                assert!(matches!(result, Err(QueryError::Validation(_))));
            } else {
                assert_eq!(
                    sample_counts(&target, &request, &result.unwrap()),
                    (3, Some(1))
                );
            }
        }
        pool.close().await;
    }

    // The disposable ns_code_fixture database has sales.orders(n) = (1), (NULL), (3),
    // view_only over orders, parent_orders(n) = (1) and an inheriting child with (NULL).
    #[tokio::test]
    #[ignore = "requires a disposable NODAL_CODE_POSTGRES_URL with sales orders, view and inheritance fixtures"]
    async fn postgres_sample_rejects_views_and_inheritance() {
        let pool = sqlx::PgPool::connect(&std::env::var("NODAL_CODE_POSTGRES_URL").unwrap())
            .await
            .unwrap();
        let (_, _, _, _, mut target) = network_fixture().await;
        target.column = Some("n".into());
        let token = CancellationToken::new();
        for table in ["orders", "view_only", "parent_orders"] {
            target.table = table.into();
            let request = sample_request(&target, DatabaseType::PostgreSql);
            let result = query_engine::execute_postgres_query_for_base_table(
                &pool,
                &request,
                &token,
                "ns_code_fixture",
                &target.schema,
                table,
            )
            .await;
            if table == "orders" {
                assert_eq!(
                    sample_counts(&target, &request, &result.unwrap()),
                    (3, Some(1))
                );
            } else {
                assert!(
                    matches!(result, Err(QueryError::Validation(_))),
                    "{table}: {result:?}"
                );
            }
            if table == "parent_orders" {
                // Exercise ONLY independently of the metadata guard.
                let only = query_engine::execute_postgres_query(&pool, &request, &token)
                    .await
                    .unwrap();
                assert_eq!(sample_counts(&target, &request, &only), (1, Some(0)));
            }
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn identical_refresh_requires_current_connection_and_parent_without_connecting() {
        let (state, mut server, mut child, snapshot, mut input) = network_fixture().await;
        let before = preview(&state, &input).await.unwrap();
        server.host = "other.invalid".into();
        child.host.clone_from(&server.host);
        // Even a host change without a timestamp update invalidates the original receipt.
        state.store.save_data_source(&server).await.unwrap();
        state.store.save_data_source(&child).await.unwrap();
        assert_eq!(bind(&state, &input).await.err(), Some(STALE));
        server.updated_at = Utc::now();
        child.updated_at = server.updated_at;
        input.parent_revision = Some(server.updated_at);
        input.connection_revision = child.updated_at;
        state.store.save_data_source(&server).await.unwrap();
        state.store.save_data_source(&child).await.unwrap();
        assert!(child.updated_at > snapshot.captured_at);
        let refresh = DatabaseSnapshot::new(
            child.id,
            snapshot.database.clone(),
            snapshot.schemas.clone(),
        );
        let saved = state
            .store
            .save_captured_snapshot_for(&child, &refresh)
            .await
            .unwrap();
        assert!(!saved.stored);
        assert_eq!(saved.snapshot.id, snapshot.id);
        assert_eq!(saved.snapshot.captured_at, snapshot.captured_at);
        let after = preview(&state, &input).await.unwrap();
        assert_ne!(before.binding, after.binding);
        server.host = "different-parent.invalid".into();
        state.store.save_data_source(&server).await.unwrap();
        assert_eq!(bind(&state, &input).await.err(), Some(STALE));
    }

    #[tokio::test]
    async fn network_offline_parent_revision_and_capture_age_are_checked_without_connecting() {
        let (state, mut server, _, snapshot, mut input) = network_fixture().await;
        assert!(bind(&state, &input).await.is_ok());
        input.parent_revision = None;
        assert_eq!(bind(&state, &input).await.err(), Some(STALE));
        input.parent_revision = Some(server.updated_at);
        let mut settings = state.store.get_app_settings().await.unwrap();
        settings.privacy.offline_mode = true;
        state.store.save_app_settings(&settings).await.unwrap();
        assert_eq!(bind(&state, &input).await.err(), Some(UNSUPPORTED));
        server.updated_at = snapshot.captured_at + chrono::Duration::seconds(1);
        state.store.save_data_source(&server).await.unwrap();
        input.parent_revision = Some(server.updated_at);
        assert_eq!(bind(&state, &input).await.err(), Some(STALE));
    }
}
