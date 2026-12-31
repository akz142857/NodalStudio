//! Opt in only on a disposable, loopback-only `MySQL` fixture. Start the server with
//! `--binlog-group-commit-sync-delay=1000000 --sync-binlog=1`. Run with
//! `cargo test -p query-engine --test mysql_commit_ack -- --ignored`.
//! No production timeout, connection setting or shared server variable is changed.

use std::time::Duration;

use query_engine::{
    NetworkCellValue, NetworkColumnMeta, NetworkInsertField, NetworkTableRowChange,
    TableMutationError, save_network_table_changes_mysql,
};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};
use sqlx::{Connection, MySqlConnection};

const DB: &str = "nodalstudio_test";

async fn wait_for_writer_commit(observer: &mut MySqlConnection, writer_id: u64) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            // Observe only the dedicated writer owned by this fixture account.
            let waiting: i64 = sqlx::query_scalar(
                "SELECT CAST(COUNT(*) AS SIGNED) FROM information_schema.PROCESSLIST
                 WHERE ID = ? AND DB = DATABASE() AND TRIM(INFO) = 'COMMIT'",
            )
            .bind(writer_id)
            .fetch_one(&mut *observer)
            .await
            .unwrap();
            if waiting == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the fixture writer must enter its delayed COMMIT");
}

async fn delayed_commit_fixture() -> (MySqlConnectOptions, MySqlConnection) {
    let options = std::env::var("NODAL_MYSQL_WRITE_TEST_URL")
        .unwrap()
        .parse::<MySqlConnectOptions>()
        .unwrap();
    assert_eq!(options.get_host(), "127.0.0.1");
    assert!(options.get_socket().is_none());
    assert_eq!(options.get_database(), Some(DB));
    let mut observer = MySqlConnection::connect_with(&options).await.unwrap();
    let delayed: i64 = sqlx::query_scalar(
        "SELECT CAST(@@GLOBAL.log_bin = 1 AND @@GLOBAL.sync_binlog = 1
         AND @@GLOBAL.binlog_group_commit_sync_delay = 1000000 AS SIGNED)",
    )
    .fetch_one(&mut observer)
    .await
    .unwrap();
    assert_eq!(
        delayed, 1,
        "start the isolated server with the documented binlog delay"
    );
    sqlx::query(
        "CREATE TABLE qa_mysql_late_commit (
            id BIGINT PRIMARY KEY AUTO_INCREMENT, status TEXT NOT NULL
        ) ENGINE=InnoDB",
    )
    .execute(&mut observer)
    .await
    .unwrap();

    (options, observer)
}

#[tokio::test]
#[ignore = "requires a disposable, delayed-commit MySQL fixture on loopback"]
async fn mysql_table_save_can_commit_after_acknowledgement_timeout() {
    let (options, mut observer) = delayed_commit_fixture().await;
    let writer = MySqlPoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap();
    let writer_id: u64 = sqlx::query_scalar("SELECT CAST(CONNECTION_ID() AS UNSIGNED)")
        .fetch_one(&writer)
        .await
        .unwrap();
    let keys = ["id".into()];
    let columns = [("id", "bigint"), ("status", "text")].map(|(name, ty)| NetworkColumnMeta {
        name: name.into(),
        database_type: ty.into(),
        nullable: false,
        generated: false,
    });
    let changes = [NetworkTableRowChange::Insert {
        fields: vec![NetworkInsertField {
            column: "status".into(),
            database_type: "text".into(),
            value: NetworkCellValue::Text {
                value: "once".into(),
            },
        }],
    }];
    let save = save_network_table_changes_mysql(
        &writer,
        DB,
        DB,
        "qa_mysql_late_commit",
        &keys,
        &columns,
        &changes,
    );
    tokio::pin!(save);
    tokio::select! {
        result = &mut save => panic!("expected the server to delay its COMMIT, got {result:?}"),
        () = wait_for_writer_commit(&mut observer, writer_id) => {}
    }

    // The actual INSERT has finished and the server has received COMMIT.
    // Advance only this test runtime past the client's five-second deadline.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(6)).await;
    tokio::time::resume();
    let response = save.await;
    let committed_rows = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let rows: Vec<String> = sqlx::query_scalar("SELECT status FROM qa_mysql_late_commit")
                .fetch_all(&mut observer)
                .await
                .unwrap();
            if !rows.is_empty() {
                return rows;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    sqlx::query("DROP TABLE qa_mysql_late_commit")
        .execute(&mut observer)
        .await
        .unwrap();
    assert!(
        matches!(response, Err(TableMutationError::OutcomeUnknown)),
        "{response:?}"
    );
    assert_eq!(
        committed_rows.expect("another session sees the committed insert"),
        ["once"]
    );
}
