//! Background retention for application-owned backup, cache, and log storage.

use std::{
    io,
    path::Path,
    time::{Duration, SystemTime},
};

use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use tauri::{AppHandle, Manager};

use crate::{github::GitHubState, local_adaptation::LocalAdaptation, update_backups};

const MAINTENANCE_INTERVAL: Duration = Duration::from_hours(24);
const LOG_MAX_AGE: Duration = Duration::from_hours(30 * 24);
const LOG_RECENT_WRITE_GRACE: Duration = Duration::from_hours(24);
const LOG_TARGET_BYTES: u64 = 50 * 1024 * 1024;

pub(crate) fn start(app: &AppHandle) {
    let app = app.clone();
    let data_dir = app.path().app_data_dir().ok();
    let log_dir = app.path().app_log_dir().ok();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(MAINTENANCE_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let data_dir = data_dir.clone();
            let log_dir = log_dir.clone();
            if tokio::task::spawn_blocking(move || {
                let now = SystemTime::now();
                if let Some(path) = data_dir
                    && let Err(error) = update_backups::prune(&path, now)
                {
                    eprintln!("Unable to prune update backups: {}", error.kind());
                }
                if let Some(path) = log_dir
                    && let Err(error) = prune_logs(&path, now)
                {
                    eprintln!("Unable to prune application logs: {}", error.kind());
                }
            })
            .await
            .is_err()
            {
                eprintln!("Unable to complete local file maintenance.");
            }

            if app.state::<GitHubState>().prune_http_cache().await.is_err() {
                eprintln!("Unable to prune the GitHub HTTP cache.");
            }
            if app
                .state::<LocalAdaptation>()
                .prune_expired()
                .await
                .is_err()
            {
                eprintln!("Unable to prune expired local usage signals.");
            }
        }
    });
}

fn is_diagnostic_log(name: &str) -> bool {
    if Path::new(name)
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("log"))
        || name.ends_with(".log.gz")
    {
        return true;
    }
    name.rsplit_once(".log.").is_some_and(|(_, suffix)| {
        let rotation = suffix.strip_suffix(".gz").unwrap_or(suffix);
        !rotation.is_empty()
            && rotation.as_bytes()[0].is_ascii_digit()
            && rotation
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b'-'))
    })
}

fn prune_logs(path: &Path, now: SystemTime) -> io::Result<()> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(());
    };
    let directory = match Dir::open_ambient_dir(parent, cap_std::ambient_authority())
        .and_then(|parent| parent.open_dir_nofollow(name))
    {
        Ok(directory) => directory,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut files = Vec::new();
    let mut bytes = 0_u64;
    for entry in directory.entries()?.flatten() {
        let name = entry.file_name();
        if !name.to_str().is_some_and(is_diagnostic_log)
            || !entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        if let Ok(metadata) = entry.metadata()
            && let Ok(modified) = metadata.modified()
        {
            bytes = bytes.saturating_add(metadata.len());
            files.push((modified.into_std(), name, metadata.len()));
        }
    }

    files.sort_unstable_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let mut result = Ok(());
    for (modified, name, size) in files {
        let age = now.duration_since(modified).unwrap_or_default();
        if age < LOG_RECENT_WRITE_GRACE || (age < LOG_MAX_AGE && bytes <= LOG_TARGET_BYTES) {
            break;
        }
        // A log may have been written or rotated since its directory entry was scanned.
        match directory.symlink_metadata(&name) {
            Ok(metadata) if metadata.is_file() => {
                if metadata.len() != size
                    || !metadata
                        .modified()
                        .is_ok_and(|time| time.into_std() == modified)
                {
                    bytes = bytes.saturating_sub(size).saturating_add(metadata.len());
                    continue;
                }
            }
            _ => {
                bytes = bytes.saturating_sub(size);
                continue;
            }
        }
        match directory.remove_file(&name) {
            Ok(()) => bytes = bytes.saturating_sub(size),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                bytes = bytes.saturating_sub(size);
            }
            Err(error) => result = Err(error),
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn log_retention_removes_expired_and_over_budget_logs_while_protecting_recent_writes() {
        let root = tempfile::tempdir().unwrap();
        let logs = root.path().join("logs");
        std::fs::create_dir(&logs).unwrap();
        let now = SystemTime::now();
        let mib = 1024 * 1024;
        let log = |name: &str, hours, size| {
            let path = logs.join(name);
            let file = File::create(&path).unwrap();
            file.set_len(size).unwrap();
            file.set_modified(now - Duration::from_hours(hours))
                .unwrap();
            path
        };
        let expired = log("expired.log", 40 * 24, 100);
        let over_budget = log("diagnostics.log.2.gz", 7 * 24, 40 * mib);
        let kept = log("latest-old.log", 2 * 24, 10 * mib);
        let active = log("current.log", 1, 20 * mib);
        let other_file = log("manual-export.json", 40 * 24, 1);

        prune_logs(&logs, now).unwrap();
        assert!(!expired.exists() && !over_budget.exists());
        assert!(kept.is_file() && active.is_file() && other_file.is_file());

        let second_active = log("other-current.log", 1, 40 * mib);
        prune_logs(&logs, now).unwrap();
        assert!(!kept.exists());
        assert!(active.is_file() && second_active.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn log_retention_leaves_symlinks_and_their_targets_alone() {
        let root = tempfile::tempdir().unwrap();
        let logs = root.path().join("logs");
        std::fs::create_dir(&logs).unwrap();
        let outside = root.path().join("elsewhere.log");
        File::create(&outside).unwrap();
        let link = logs.join("linked.log");
        std::os::unix::fs::symlink(&outside, &link).unwrap();

        prune_logs(&logs, SystemTime::now() + LOG_MAX_AGE * 2).unwrap();
        assert!(link.is_symlink() && outside.is_file());
    }
}
