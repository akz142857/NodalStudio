//! Rollback backups shared by the updater and background storage maintenance.

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use semver::Version;
use std::{
    collections::HashSet,
    fs::{File, TryLockError},
    io,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tempfile::{Builder, TempDir};
use uuid::Uuid;

const DIRECTORY: &str = "update-backups";
const STAGING_PREFIX: &str = ".pending-";
const STAGING_SUFFIX_LEN: usize = 32;
const RETAINED_VERSIONS: usize = 3;
const INCOMPLETE_MAX_AGE: Duration = Duration::from_hours(7 * 24);
pub(crate) const DATABASE: &str = "nodalstudio.sqlite3";
pub(crate) const APPLICATION: &str = "Nodal Studio.app";

pub(crate) struct UpdateBackups {
    directory: Dir,
    path: PathBuf,
    _lock: File,
}

impl UpdateBackups {
    pub(crate) fn try_open(data_dir: &Path, create: bool) -> io::Result<Option<Self>> {
        let data = match Dir::open_ambient_dir(data_dir, cap_std::ambient_authority()) {
            Ok(data) => data,
            Err(error) if !create && error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                std::fs::create_dir_all(data_dir)?;
                Dir::open_ambient_dir(data_dir, cap_std::ambient_authority())?
            }
            Err(error) => return Err(error),
        };
        if create {
            match data.create_dir(DIRECTORY) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        let directory = match data.open_dir_nofollow(DIRECTORY) {
            Ok(directory) => directory,
            Err(error) if !create && error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };

        let lock = directory
            .open_with(
                ".storage.lock",
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .truncate(false)
                    .follow(FollowSymlinks::No),
            )?
            .into_std();
        if !lock.metadata()?.is_file() {
            return Err(io::Error::other("Invalid update backup lock"));
        }
        match lock.try_lock() {
            Ok(()) => Ok(Some(Self {
                directory,
                path: data_dir.join(DIRECTORY),
                _lock: lock,
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }

    pub(crate) fn stage(&self) -> io::Result<TempDir> {
        Builder::new()
            .prefix(STAGING_PREFIX)
            .rand_bytes(STAGING_SUFFIX_LEN)
            .tempdir_in(&self.path)
    }

    /// Publish the two completed copies together before the installer replaces the app.
    pub(crate) fn publish(&self, staged: TempDir, version: &Version) -> io::Result<PathBuf> {
        let staging_name = staged
            .path()
            .file_name()
            .ok_or_else(|| io::Error::other("Missing update backup staging name"))?;
        let name = format!("{version}-{}", Uuid::new_v4());
        self.directory
            .rename(staging_name, &self.directory, &name)?;
        let _ = staged.keep();
        Ok(self.path.join(name))
    }

    fn prune(&self, now: SystemTime) -> io::Result<()> {
        let mut complete = Vec::new();
        let mut obsolete = Vec::new();
        for entry in self.directory.entries()?.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let version = backup_version(name);
            if version.is_none() && !is_staging_name(name) {
                continue;
            }
            let Ok(modified) = entry.metadata().and_then(|metadata| metadata.modified()) else {
                continue;
            };
            let modified = modified.into_std();
            if let Some(version) = version {
                match self
                    .directory
                    .open_dir_nofollow(name)
                    .and_then(|backup| is_complete(&backup))
                {
                    Ok(true) => {
                        complete.push((modified, name.to_owned(), version.to_owned()));
                        continue;
                    }
                    Ok(false) => {}
                    Err(_) => continue,
                }
            }
            if now
                .duration_since(modified)
                .is_ok_and(|age| age >= INCOMPLETE_MAX_AGE)
            {
                obsolete.push(name.to_owned());
            }
        }

        complete.sort_unstable_by(|a, b| (b.0, &b.1).cmp(&(a.0, &a.1)));
        let mut retained = HashSet::new();
        for (_, name, version) in complete {
            if retained.len() < RETAINED_VERSIONS && retained.insert(version) {
                continue;
            }
            obsolete.push(name);
        }
        let mut result = Ok(());
        for name in obsolete {
            if let Err(error) = self.directory.remove_dir_all(&name)
                && error.kind() != io::ErrorKind::NotFound
            {
                result = Err(error);
            }
        }
        result
    }
}

pub(crate) fn prune(data_dir: &Path, now: SystemTime) -> io::Result<()> {
    if let Some(backups) = UpdateBackups::try_open(data_dir, false)? {
        backups.prune(now)?;
    }
    Ok(())
}

fn backup_version(name: &str) -> Option<&str> {
    let (version, suffix) = name.split_at_checked(name.len().checked_sub(37)?)?;
    let id = Uuid::try_parse(suffix.strip_prefix('-')?).ok()?;
    Version::parse(version).ok()?;
    (id.get_version_num() == 4).then_some(version)
}

fn is_staging_name(name: &str) -> bool {
    name.strip_prefix(STAGING_PREFIX).is_some_and(|suffix| {
        suffix.len() == STAGING_SUFFIX_LEN
            && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

fn is_complete(backup: &Dir) -> io::Result<bool> {
    // Older versions have no completion marker. Check that the expected database
    // and application bundle are present before using them as rollback points.
    let result = (|| -> io::Result<bool> {
        let database = backup.symlink_metadata(DATABASE)?;
        let bundle = backup.open_dir_nofollow(APPLICATION)?;
        let contents = bundle.open_dir_nofollow("Contents")?;
        let plist = contents.symlink_metadata("Info.plist")?;
        let binaries = contents.open_dir_nofollow("MacOS")?;
        let has_binary = binaries.entries()?.flatten().any(|entry| {
            entry
                .metadata()
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
        });
        Ok(database.is_file()
            && database.len() > 0
            && plist.is_file()
            && plist.len() > 0
            && has_binary)
    })();
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cap_fs_ext::SystemTimeSpec;

    fn write_backup(path: &Path) {
        std::fs::write(path.join(DATABASE), b"database").unwrap();
        let contents = path.join(APPLICATION).join("Contents");
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        std::fs::write(contents.join("Info.plist"), b"application").unwrap();
        std::fs::write(contents.join("MacOS/nodalstudio"), b"executable").unwrap();
    }

    fn age_backup(
        backups: &UpdateBackups,
        version: &str,
        modified: SystemTime,
        complete: bool,
    ) -> PathBuf {
        let name = format!("{version}-{}", Uuid::new_v4());
        let path = backups.path.join(&name);
        std::fs::create_dir(&path).unwrap();
        if complete {
            write_backup(&path);
        }
        backups
            .directory
            .set_mtime(
                name,
                SystemTimeSpec::Absolute(cap_std::time::SystemTime::from_std(modified)),
            )
            .unwrap();
        path
    }

    #[test]
    fn update_backup_retention_keeps_three_distinct_versions_and_reaps_old_incomplete_backups() {
        let data = tempfile::tempdir().unwrap();
        let backups = UpdateBackups::try_open(data.path(), true).unwrap().unwrap();
        let now = SystemTime::now();
        let days_ago = |days: u64| now - Duration::from_hours(days * 24);
        let oldest = age_backup(&backups, "1.8.2", days_ago(9), true);
        let older_retry = age_backup(&backups, "1.8.5", days_ago(4), true);
        let stale = age_backup(&backups, "1.9.1", days_ago(8), false);
        let staged = backups.stage().unwrap().keep();
        backups
            .directory
            .set_mtime(
                staged.file_name().unwrap(),
                SystemTimeSpec::Absolute(cap_std::time::SystemTime::from_std(days_ago(8))),
            )
            .unwrap();
        let kept = [
            age_backup(&backups, "1.8.5", days_ago(2), true),
            age_backup(&backups, "1.8.4-rc.1", days_ago(5), true),
            age_backup(&backups, "1.8.3", days_ago(6), true),
            age_backup(&backups, "1.9.0", days_ago(1), false),
        ];
        let manual = backups.path.join("manual-copy");
        std::fs::create_dir(&manual).unwrap();
        drop(backups);

        prune(data.path(), now).unwrap();
        prune(data.path(), now).unwrap();
        assert!(kept.iter().all(|path| path.is_dir()));
        assert!(manual.is_dir());
        assert!(!oldest.exists() && !older_retry.exists() && !stale.exists() && !staged.exists());
    }

    #[test]
    fn update_backup_retention_skips_an_install_holding_the_backup_lock() {
        let data = tempfile::tempdir().unwrap();
        let backups = UpdateBackups::try_open(data.path(), true).unwrap().unwrap();
        let staged = backups.stage().unwrap();
        let later = SystemTime::now() + INCOMPLETE_MAX_AGE * 2;

        assert!(
            UpdateBackups::try_open(data.path(), true)
                .unwrap()
                .is_none()
        );
        prune(data.path(), later).unwrap();
        assert!(staged.path().is_dir());
        write_backup(staged.path());
        let staged_path = staged.path().to_path_buf();
        let published = backups.publish(staged, &Version::new(1, 8, 7)).unwrap();
        assert!(!staged_path.exists());
        drop(backups);

        prune(data.path(), later).unwrap();
        assert!(published.join(DATABASE).is_file());
        assert!(published.join(APPLICATION).is_dir());
    }

    #[test]
    fn update_backup_retention_ignores_missing_data_dir_and_creates_it_when_requested() {
        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("missing-data-dir");
        prune(&missing, SystemTime::now()).unwrap();
        assert!(!missing.exists());

        let backups = UpdateBackups::try_open(&missing, true).unwrap().unwrap();
        assert!(missing.join(DIRECTORY).is_dir());
        drop(backups);
    }

    #[cfg(unix)]
    #[test]
    fn update_backup_retention_skips_symlinked_backup_directories() {
        let data = tempfile::tempdir().unwrap();
        let backups = UpdateBackups::try_open(data.path(), true).unwrap().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = backups.path.join(format!("1.8.7-{}", Uuid::new_v4()));
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        drop(backups);

        prune(data.path(), SystemTime::now() + INCOMPLETE_MAX_AGE * 2).unwrap();
        assert!(link.is_symlink() && outside.path().is_dir());
    }
}
