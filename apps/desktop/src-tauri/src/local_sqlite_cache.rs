use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use sqlx::{
    ConnectOptions, Connection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous},
};

const BUSY_TIMEOUT: Duration = Duration::from_secs(3);
const MIN_RECLAIM_BYTES: i64 = 16 * 1024 * 1024;

pub(crate) fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut sidecar = path.as_os_str().to_os_string();
    sidecar.push(suffix);
    PathBuf::from(sidecar)
}

pub(crate) async fn open_pool(
    path: &Path,
    schema: &'static str,
) -> Result<SqlitePool, sqlx::Error> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .busy_timeout(BUSY_TIMEOUT);

    // Run file-reading PRAGMAs after SQLx hands us the connection. On error,
    // await its worker's shutdown before attempting to delete an invalid cache on Windows.
    let mut connection = options.connect().await?;
    let initialized = async {
        sqlx::query("PRAGMA journal_mode = WAL")
            .execute(&mut connection)
            .await?;
        sqlx::raw_sql(schema).execute(&mut connection).await
    }
    .await;
    let closed = connection.close().await;
    initialized?;
    closed?;

    // WAL is persistent. Synchronous mode is per connection.
    SqlitePoolOptions::new()
        .max_connections(2)
        .acquire_timeout(BUSY_TIMEOUT)
        .connect_with(options.synchronous(SqliteSynchronous::Normal))
        .await
}

pub(crate) async fn open_existing_pool(
    path: &Path,
    schema: &'static str,
) -> Result<Option<SqlitePool>, sqlx::Error> {
    if !path.exists() {
        return Ok(None);
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .busy_timeout(BUSY_TIMEOUT);

    let mut connection = match options.connect().await {
        Ok(connection) => connection,
        Err(_) if !path.exists() => return Ok(None),
        Err(error) => return Err(error),
    };
    let initialized = async {
        sqlx::query("PRAGMA journal_mode = WAL")
            .execute(&mut connection)
            .await?;
        sqlx::raw_sql(schema).execute(&mut connection).await
    }
    .await;
    let closed = connection.close().await;
    initialized?;
    closed?;

    match SqlitePoolOptions::new()
        .max_connections(2)
        .acquire_timeout(BUSY_TIMEOUT)
        .connect_with(options.synchronous(SqliteSynchronous::Normal))
        .await
    {
        Ok(pool) => Ok(Some(pool)),
        Err(_) if !path.exists() => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) async fn open_or_rebuild_pool(
    path: &Path,
    schema: &'static str,
) -> Result<SqlitePool, sqlx::Error> {
    match open_pool(path, schema).await {
        Err(sqlx::Error::Database(ref error))
            if error
                .code()
                .and_then(|code| code.parse::<u32>().ok())
                .is_some_and(|code| matches!(code & 0xff, 11 | 26)) =>
        {
            // The low byte is the primary SQLite result code (CORRUPT or NOTADB).
            remove_files(path).await?;
            open_pool(path, schema).await
        }
        result => result,
    }
}

pub(crate) async fn remove_files(path: &Path) -> std::io::Result<()> {
    let wal = sidecar_path(path, "-wal");
    let shm = sidecar_path(path, "-shm");
    for file in [path, wal.as_path(), shm.as_path()] {
        match tokio::fs::remove_file(file).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub(crate) async fn is_regular_cache_file(path: &Path) -> std::io::Result<bool> {
    let Some(parent) = path.parent() else {
        return Ok(false);
    };
    let metadata = async {
        if !tokio::fs::symlink_metadata(parent).await?.is_dir() {
            return Ok::<_, std::io::Error>(false);
        }
        Ok(tokio::fs::symlink_metadata(path).await?.is_file())
    };
    match metadata.await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        result => result,
    }
}

pub(crate) async fn reclaim_free_pages(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let mut connection = pool.acquire().await?;
    let free_bytes = sqlx::query_scalar::<_, i64>(
        "SELECT freelist_count * page_size FROM pragma_freelist_count(), pragma_page_size()",
    )
    .fetch_one(&mut *connection)
    .await?;
    if free_bytes >= MIN_RECLAIM_BYTES {
        sqlx::query("VACUUM").execute(&mut *connection).await?;
    }
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(&mut *connection)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{MIN_RECLAIM_BYTES, open_or_rebuild_pool, open_pool, reclaim_free_pages};

    #[tokio::test]
    async fn cache_retention_reclaims_disk_pages_without_losing_remaining_data() {
        const SCHEMA: &str =
            "CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, body BLOB);";
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cache.sqlite3");
        let pool = open_pool(&path, SCHEMA).await.unwrap();
        sqlx::query("INSERT INTO entries VALUES (1, zeroblob(?)), (2, X'0102')")
            .bind(MIN_RECLAIM_BYTES + 4096)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&pool)
            .await
            .unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        sqlx::query("DELETE FROM entries WHERE id = 1")
            .execute(&pool)
            .await
            .unwrap();

        reclaim_free_pages(&pool).await.unwrap();
        let after = std::fs::metadata(&path).unwrap().len();
        assert!(before - after >= u64::try_from(MIN_RECLAIM_BYTES).unwrap());
        let remaining: Vec<u8> = sqlx::query_scalar("SELECT body FROM entries WHERE id = 2")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, [1, 2]);
    }

    #[tokio::test]
    async fn preserves_cache_on_non_corruption_errors() {
        const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS cache_entries (id INTEGER PRIMARY KEY);";
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cache.sqlite3");
        let pool = open_pool(&path, SCHEMA).await.unwrap();
        let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(journal, "wal");
        sqlx::query("INSERT INTO cache_entries VALUES (1)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let error = open_or_rebuild_pool(&path, "CREATE TABLE")
            .await
            .unwrap_err();
        assert!(matches!(error, sqlx::Error::Database(_)));

        let pool = open_pool(&path, SCHEMA).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM cache_entries")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);
        pool.close().await;
    }
}
