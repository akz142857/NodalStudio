use std::time::Duration;

use query_engine::{
    DEFAULT_CELL_BYTES, DEFAULT_RESULT_BYTES, ExecuteQueryRequest, QueryCell, QueryError,
    execute_postgres_query, execute_postgres_query_with_batched_setup,
};
use sqlx::{PgPool, postgres::PgPoolOptions};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn request(sql: &str, row_limit: u32, timeout_ms: u64) -> ExecuteQueryRequest {
    ExecuteQueryRequest {
        query_id: Uuid::new_v4(),
        sql: sql.into(),
        row_limit,
        timeout_ms,
        max_cell_bytes: DEFAULT_CELL_BYTES,
        max_result_bytes: DEFAULT_RESULT_BYTES,
    }
}

/// Set `SQLAI_QUERY_TEST_DATABASE_URL` to a disposable `PostgreSQL` database to run
/// this fixture test locally and in CI. It never creates or mutates database objects.
#[tokio::test]
async fn postgres_read_only_fixture_covers_types_limits_timeout_and_cancel() {
    let Ok(database_url) = std::env::var("SQLAI_QUERY_TEST_DATABASE_URL") else {
        eprintln!("skipping PostgreSQL fixture: SQLAI_QUERY_TEST_DATABASE_URL is not set");
        return;
    };
    let pool = PgPool::connect(&database_url)
        .await
        .expect("connect to disposable PostgreSQL fixture");

    let typed = execute_postgres_query(
        &pool,
        &request(
            "SELECT NULL::text AS nothing, 9223372036854775807::int8 AS large, 1234567890.123456789::numeric AS precise, '{\"ok\":true}'::jsonb AS payload, gen_random_uuid() AS identifier, now() AS captured_at",
            100,
            5_000,
        ),
        &CancellationToken::new(),
    )
    .await
    .expect("read typed values");
    assert_eq!(typed.columns.len(), 6);
    assert!(matches!(typed.rows[0][0], QueryCell::Null));
    assert!(
        matches!(&typed.rows[0][1], QueryCell::Text { value, .. } if value == "9223372036854775807")
    );
    assert!(
        matches!(&typed.rows[0][2], QueryCell::Text { value, .. } if value == "1234567890.123456789")
    );
    assert!(matches!(typed.rows[0][3], QueryCell::Json { .. }));

    let limited = execute_postgres_query(
        &pool,
        &request("SELECT value FROM generate_series(1, 4) AS value", 2, 5_000),
        &CancellationToken::new(),
    )
    .await
    .expect("bounded result");
    assert_eq!(limited.row_count, 2);
    assert!(limited.truncated);

    let timed_out = execute_postgres_query(
        &pool,
        &request("SELECT pg_sleep(1)", 1, 50),
        &CancellationToken::new(),
    )
    .await;
    assert!(matches!(timed_out, Err(QueryError::Timeout)));

    let cancellation = CancellationToken::new();
    let cancel_signal = cancellation.clone();
    let cancel_pool = pool.clone();
    let running = tokio::spawn(async move {
        execute_postgres_query(
            &cancel_pool,
            &request("SELECT pg_sleep(5)", 1, 5_000),
            &cancellation,
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel_signal.cancel();
    assert!(matches!(
        running.await.expect("query task"),
        Err(QueryError::Cancelled)
    ));

    let empty = execute_postgres_query(
        &pool,
        &request("SELECT 1::int4 AS id WHERE false", 100, 5_000),
        &CancellationToken::new(),
    )
    .await
    .expect("empty result metadata");
    assert_eq!(empty.row_count, 0);
    assert_eq!(empty.columns[0].name, "id");

    pool.close().await;
}

// The version gate must match the server actually reached by SQLx.
// Accept an optional second fixture to exercise the PostgreSQL 12 fallback in the same run.
#[tokio::test]
async fn postgres_batched_setup_preserves_read_guards_and_cleans_the_session() {
    let Ok(database_url) = std::env::var("SQLAI_QUERY_TEST_DATABASE_URL") else {
        eprintln!("skipping PostgreSQL fixture: SQLAI_QUERY_TEST_DATABASE_URL is not set");
        return;
    };
    let legacy_url = std::env::var("SQLAI_QUERY_TEST_LEGACY_DATABASE_URL").ok();
    for (url, expect_batch) in
        std::iter::once((database_url, true)).chain(legacy_url.map(|url| (url, false)))
    {
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .test_before_acquire(false)
            .connect(&url)
            .await
            .expect("connect to PostgreSQL fixture");
        let version = pool.acquire().await.unwrap().server_version_num();
        assert_eq!(
            version.is_some_and(|version| version >= 130_000),
            expect_batch
        );
        let cancellation = CancellationToken::new();
        let clocks = request(
            "SELECT statement_timestamp() = transaction_timestamp() AS same_clock, current_setting('transaction_read_only') AS read_only, current_setting('statement_timeout') AS timeout, current_query() AS query_text",
            100,
            5_000,
        );
        let default = execute_postgres_query(&pool, &clocks, &cancellation)
            .await
            .expect("default read uses separate setup");
        assert_eq!(default.rows[0][0], QueryCell::Boolean { value: false });
        assert!(
            matches!(&default.rows[0][3], QueryCell::Text { value, .. } if value == &clocks.sql)
        );
        let original_name: String = sqlx::query_scalar("SHOW application_name")
            .fetch_one(&pool)
            .await
            .unwrap();
        let backend_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&pool)
            .await
            .unwrap();
        sqlx::query("SET application_name = 'nodal-setup-cleanup-test'")
            .execute(&pool)
            .await
            .unwrap();
        let observed = execute_postgres_query_with_batched_setup(&pool, &clocks, &cancellation)
            .await
            .expect("experiment or version fallback completes");
        assert_eq!(
            observed.rows[0][0],
            QueryCell::Boolean {
                value: expect_batch
            }
        );
        assert!(matches!(&observed.rows[0][1], QueryCell::Text { value, .. } if value == "on"));
        assert!(matches!(&observed.rows[0][2], QueryCell::Text { value, .. } if value == "5s"));
        let query_text = if expect_batch {
            format!(
                "BEGIN READ ONLY; SET LOCAL statement_timeout = 5000;\n{}",
                clocks.sql
            )
        } else {
            clocks.sql.clone()
        };
        assert!(
            matches!(&observed.rows[0][3], QueryCell::Text { value, .. } if value == &query_text)
        );
        let reused: (i32, String) =
            sqlx::query_as("SELECT pg_backend_pid(), current_setting('application_name')")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(reused, (backend_pid, original_name));

        let empty = execute_postgres_query_with_batched_setup(
            &pool,
            &request("SELECT 1::int4 AS id WHERE false", 100, 5_000),
            &cancellation,
        )
        .await
        .expect("describe the original SQL");
        assert_eq!(empty.row_count, 0);
        assert_eq!(empty.columns[0].name, "id");
        let timeout = execute_postgres_query_with_batched_setup(
            &pool,
            &request("SELECT pg_sleep(1)", 1, 50),
            &cancellation,
        )
        .await;
        assert!(matches!(timeout, Err(QueryError::Timeout)));
        let after_timeout: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_ne!(after_timeout, backend_pid);

        assert_cancelled_query_discards_connection(&pool, &url, after_timeout).await;
        pool.close().await;
    }
}

async fn assert_cancelled_query_discards_connection(pool: &PgPool, url: &str, backend_pid: i32) {
    let cancellation = CancellationToken::new();
    let task_pool = pool.clone();
    let task_token = cancellation.clone();
    let running = tokio::spawn(async move {
        let slow = request("SELECT pg_sleep(5)", 1, 5_000);
        execute_postgres_query_with_batched_setup(&task_pool, &slow, &task_token).await
    });
    // Wait until the server starts the query before cancelling it.
    let observer = PgPool::connect(url).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let active: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND query LIKE '%SELECT pg_sleep(5)%')",
            )
            .bind(backend_pid)
            .fetch_one(&observer)
            .await
            .unwrap();
            if active {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("slow query reached PostgreSQL");
    cancellation.cancel();
    assert!(matches!(running.await.unwrap(), Err(QueryError::Cancelled)));
    let after_cancel: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_ne!(after_cancel, backend_pid);
    observer.close().await;
}
