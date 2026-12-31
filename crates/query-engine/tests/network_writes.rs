//! Opt-in write tests. CI runs these against its isolated, disposable databases.
use std::time::Duration;

use query_engine::{
    NetworkCellValue, NetworkColumnMeta, NetworkFieldUpdate, NetworkKeyPredicate,
    NetworkTableRowChange, SqlDialectKind, TableMutationError, WriteSqlError, classify_sql,
    execute_write_sql_postgres, save_network_table_changes_mysql,
    save_network_table_changes_postgres,
};
use sqlx::{MySqlPool, PgPool};
use tokio_util::sync::CancellationToken;

const DB: &str = "nodalstudio_test";

async fn postgres_fixture() -> PgPool {
    let url = std::env::var("NODAL_PG_WRITE_TEST_URL").unwrap();
    let pool = PgPool::connect(&url).await.unwrap();
    let name: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(name, DB, "use the disposable PostgreSQL fixture");
    pool
}

// Hold the parent row until the deferred foreign key check reaches COMMIT.
// The writer is polled on this task, so pausing it prevents reading the reply
// even while the server completes the commit and another session sees the row.
#[tokio::test]
#[ignore = "requires NODAL_PG_WRITE_TEST_URL pointing at a disposable nodalstudio_test"]
async fn postgres_explicit_commit_interruption_never_promises_rollback() {
    let pool = postgres_fixture().await;
    sqlx::raw_sql(
        "CREATE TABLE qa_commit (id INT PRIMARY KEY, parent INT REFERENCES qa_commit(id)
            DEFERRABLE INITIALLY DEFERRED);
         INSERT INTO qa_commit VALUES (1, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (blocker, pid) = lock_parent(&pool).await;
    let cancel = CancellationToken::new();
    let batch = classify_sql(
        SqlDialectKind::PostgreSql,
        DB,
        false,
        "BEGIN; INSERT INTO qa_commit VALUES (2, 1); COMMIT",
    )
    .unwrap();
    let write = execute_write_sql_postgres(&pool, DB, &batch, 10, 10_000, true, &cancel);
    tokio::pin!(write);
    tokio::select! {
        result = &mut write => panic!("expected blocked commit, got {result:?}"),
        () = wait_for_commit(&pool, pid) => {}
    }
    blocker.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM qa_commit WHERE id = 2)")
            .fetch_one(&pool)
            .await
            .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("server committed before the client read its reply");
    cancel.cancel();
    let interrupted = write.await.unwrap_err();
    assert!(
        matches!(interrupted, WriteSqlError::OutcomeUnknown),
        "{interrupted}"
    );
    assert!(!interrupted.rolled_back());
    assert_eq!(interrupted.audit_message(), "Outcome unknown");

    assert_blocked_commit_timeout(&pool).await;
    assert_acknowledged_commit_survives_stop(&pool).await;

    // A definite server rejection of COMMIT must still report the constraint failure.
    let rejected = classify_sql(
        SqlDialectKind::PostgreSql,
        DB,
        false,
        "BEGIN; INSERT INTO qa_commit VALUES (3, 999); COMMIT",
    )
    .unwrap();
    let error = execute_write_sql_postgres(
        &pool,
        DB,
        &rejected,
        10,
        5_000,
        true,
        &CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(
            error,
            WriteSqlError::Database {
                statement_index: Some(2),
                rolled_back: true,
                ..
            }
        ),
        "{error}"
    );
    // The timed-out COMMIT for id 4 can have either outcome.
    let ids: Vec<i32> = sqlx::query_scalar("SELECT id FROM qa_commit WHERE id <= 3 ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(ids, [1, 2]);
    sqlx::query("DROP TABLE qa_commit")
        .execute(&pool)
        .await
        .unwrap();
}

async fn lock_parent(pool: &PgPool) -> (sqlx::Transaction<'static, sqlx::Postgres>, i32) {
    let mut blocker = pool.begin().await.unwrap();
    let pid: i32 =
        sqlx::query_scalar("SELECT pg_backend_pid() FROM qa_commit WHERE id = 1 FOR UPDATE")
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
    (blocker, pid)
}

async fn assert_acknowledged_commit_survives_stop(pool: &PgPool) {
    // Once the final COMMIT has replied, Stop during the housekeeping probe
    // must not erase the confirmed result. Poll one round trip at a time.
    let batch = classify_sql(
        SqlDialectKind::PostgreSql,
        DB,
        false,
        "BEGIN; INSERT INTO qa_commit VALUES (5, 1); COMMIT",
    )
    .unwrap();
    let (blocker, pid) = lock_parent(pool).await;
    let stop = CancellationToken::new();
    let write = execute_write_sql_postgres(pool, DB, &batch, 10, 10_000, true, &stop);
    tokio::pin!(write);
    tokio::select! {
        result = &mut write => panic!("expected blocked commit, got {result:?}"),
        () = wait_for_commit(pool, pid) => {}
    }
    blocker.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            // A fast loopback server can also finish the entire probe in a
            // single poll. Its result must be successful in either ordering.
            if let std::task::Poll::Ready(result) = futures_util::poll!(&mut write) {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
            let probing: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                 AND query = 'SAVEPOINT __nodal_tx_probe') AND EXISTS (SELECT 1 FROM qa_commit WHERE id = 5)",
            )
            .fetch_one(pool)
            .await
            .unwrap();
            if probing {
                stop.cancel();
                break write.await;
            }
        }
    })
    .await
    .expect("writer completed the post-commit probe")
    .unwrap();
    assert!(!result.rolled_back);
    assert_eq!(result.total_rows_affected, 1);
}

async fn assert_blocked_commit_timeout(pool: &PgPool) {
    // Keep the deferred check blocked through the client or server timeout.
    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM qa_commit WHERE id = 1 FOR UPDATE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let timed = classify_sql(
        SqlDialectKind::PostgreSql,
        DB,
        false,
        "BEGIN; INSERT INTO qa_commit VALUES (4, 1); COMMIT AND CHAIN; ROLLBACK",
    )
    .unwrap();
    let timed_out =
        execute_write_sql_postgres(pool, DB, &timed, 10, 1000, true, &CancellationToken::new())
            .await
            .unwrap_err();
    assert!(
        matches!(timed_out, WriteSqlError::OutcomeUnknown),
        "{timed_out}"
    );
    blocker.rollback().await.unwrap();
}

async fn wait_for_commit(pool: &PgPool, blocker: i32) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                 AND query ILIKE '%COMMIT%' AND $1 = ANY(pg_blocking_pids(pid)))",
            )
            .bind(blocker)
            .fetch_one(pool)
            .await
            .unwrap();
            if waiting {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("deferred check blocked COMMIT");
}

const CREATE: &str = "CREATE TABLE qa_row_edit (id BIGINT PRIMARY KEY, status TEXT NOT NULL)";
const SEED: &str = "INSERT INTO qa_row_edit VALUES (1, 'v1'), (2, 'v1')";
const CONCURRENT: &str = "UPDATE qa_row_edit SET status = 'v2' WHERE id = 2";
const READ: &str = "SELECT status FROM qa_row_edit ORDER BY id";
const DROP_TABLE: &str = "DROP TABLE qa_row_edit";

fn columns() -> [NetworkColumnMeta; 2] {
    [("id", "bigint"), ("status", "text")].map(|(name, ty)| NetworkColumnMeta {
        name: name.into(),
        database_type: ty.into(),
        nullable: false,
        generated: false,
    })
}

fn edits() -> [NetworkTableRowChange; 2] {
    [1, 2].map(|id| NetworkTableRowChange::Update {
        key: vec![NetworkKeyPredicate {
            column: "id".into(),
            database_type: "bigint".into(),
            value: NetworkCellValue::Number {
                value: id.to_string(),
            },
        }],
        fields: vec![NetworkFieldUpdate {
            column: "status".into(),
            database_type: "text".into(),
            value: NetworkCellValue::Text {
                value: "local".into(),
            },
            original_value: Some(NetworkCellValue::Text { value: "v1".into() }),
            skip_optimistic_check: false,
        }],
    })
}

#[tokio::test]
#[ignore = "requires NODAL_PG_WRITE_TEST_URL pointing at a disposable nodalstudio_test"]
async fn postgres_stale_original_rolls_back_the_entire_edit_batch() {
    let pool = postgres_fixture().await;
    for sql in [CREATE, SEED, CONCURRENT] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    let result = save_network_table_changes_postgres(
        &pool,
        DB,
        "public",
        "qa_row_edit",
        &["id".into()],
        &columns(),
        &edits(),
    )
    .await;
    let values: Vec<String> = sqlx::query_scalar(READ).fetch_all(&pool).await.unwrap();
    // After re-reading the originals, a fresh preview can be submitted.
    let saved = save_network_table_changes_postgres(
        &pool,
        DB,
        "public",
        "qa_row_edit",
        &["id".into()],
        &columns(),
        &edits()[..1],
    )
    .await
    .unwrap();
    let confirmed: Vec<String> = sqlx::query_scalar(READ).fetch_all(&pool).await.unwrap();
    assert_eq!(saved.updated, 1);
    assert_eq!(confirmed, ["local", "v2"]);
    sqlx::query(DROP_TABLE).execute(&pool).await.unwrap();
    assert!(
        matches!(result, Err(TableMutationError::ConcurrencyConflict)),
        "{result:?}"
    );
    assert_eq!(values, ["v1", "v2"]);
}

#[tokio::test]
#[ignore = "requires NODAL_MYSQL_WRITE_TEST_URL pointing at a disposable nodalstudio_test"]
async fn mysql_stale_original_rolls_back_the_entire_edit_batch() {
    let url = std::env::var("NODAL_MYSQL_WRITE_TEST_URL").unwrap();
    let pool = MySqlPool::connect(&url).await.unwrap();
    let name: String = sqlx::query_scalar("SELECT DATABASE()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(name, DB, "use the disposable MySQL fixture");
    for sql in [CREATE, SEED, CONCURRENT] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    let result = save_network_table_changes_mysql(
        &pool,
        DB,
        DB,
        "qa_row_edit",
        &["id".into()],
        &columns(),
        &edits(),
    )
    .await;
    let values: Vec<String> = sqlx::query_scalar(READ).fetch_all(&pool).await.unwrap();
    // After re-reading the originals, a fresh preview can be submitted.
    let saved = save_network_table_changes_mysql(
        &pool,
        DB,
        DB,
        "qa_row_edit",
        &["id".into()],
        &columns(),
        &edits()[..1],
    )
    .await
    .unwrap();
    let confirmed: Vec<String> = sqlx::query_scalar(READ).fetch_all(&pool).await.unwrap();
    assert_eq!(saved.updated, 1);
    assert_eq!(confirmed, ["local", "v2"]);
    sqlx::query(DROP_TABLE).execute(&pool).await.unwrap();
    assert!(
        matches!(result, Err(TableMutationError::ConcurrencyConflict)),
        "{result:?}"
    );
    assert_eq!(values, ["v1", "v2"]);
}

// Delay only the deferred COMMIT phase beyond the engine's acknowledgement
// deadline. A second session can observe a committed change after the caller
// has already received OutcomeUnknown. Replaying the edit would be unsafe.
#[tokio::test]
#[ignore = "requires NODAL_PG_WRITE_TEST_URL pointing at a disposable nodalstudio_test"]
async fn postgres_table_save_can_commit_after_acknowledgement_timeout() {
    let pool = postgres_fixture().await;
    sqlx::raw_sql(
        "CREATE TABLE qa_late_commit (id BIGINT PRIMARY KEY, status TEXT NOT NULL);
         INSERT INTO qa_late_commit VALUES (1, 'v1');
         CREATE FUNCTION qa_defer_reply() RETURNS TRIGGER LANGUAGE plpgsql AS $$
         BEGIN
             PERFORM pg_sleep(6);
             RETURN NEW;
         END $$;
         CREATE CONSTRAINT TRIGGER delay_commit AFTER UPDATE ON qa_late_commit
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa_defer_reply()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let response = save_network_table_changes_postgres(
        &pool,
        DB,
        "public",
        "qa_late_commit",
        &["id".into()],
        &columns(),
        &edits()[..1],
    )
    .await;
    let observed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let status: String = sqlx::query_scalar("SELECT status FROM qa_late_commit WHERE id=1")
                .fetch_one(&pool)
                .await
                .unwrap();
            if status == "local" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    sqlx::raw_sql("DROP TABLE qa_late_commit; DROP FUNCTION qa_defer_reply()")
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        matches!(response, Err(TableMutationError::OutcomeUnknown)),
        "{response:?}"
    );
    observed.expect("the first save should commit even without an acknowledgement");
}
