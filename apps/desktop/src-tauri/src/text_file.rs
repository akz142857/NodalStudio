//! Shared text I/O for Docs and Code. Callers validate paths and supply a
//! capability for the immediate parent and a single filename.
use crate::code_view::files::open_regular_file_nofollow;
use cap_fs_ext::MetadataExt;
use cap_std::fs::{Dir, OpenOptions};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::Path,
};
use uuid::Uuid;

pub(crate) const MAX_TEXT: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    pub text: String,
    pub version: String,
    bom: bool,
    crlf: bool,
}
// Search needs validated bytes, not a save token or a second normalized copy.
pub(crate) fn read_bytes(
    dir: &Dir,
    name: &str,
    limit: u64,
) -> Result<(Vec<u8>, cap_std::fs::Metadata), String> {
    let (file, meta) = open_regular_file_nofollow(dir, Path::new(name), limit).map_err(|err| {
        if err.kind() == std::io::ErrorKind::FileTooLarge {
            "large"
        } else {
            "missing"
        }
    })?;
    let bytes = read_open_bytes(file, &meta, limit)?;
    Ok((bytes, meta))
}

// Also used for single files granted by the OS without access to their parent.
pub(crate) fn read_open_bytes(
    file: cap_std::fs::File,
    meta: &cap_std::fs::Metadata,
    limit: u64,
) -> Result<Vec<u8>, String> {
    if !meta.is_file() || meta.nlink() != 1 {
        return Err("access".into());
    }
    if meta.len() > limit {
        return Err("large".into());
    }
    let mut raw = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0) + 1);
    file.take(limit + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "missing")?;
    if raw.len() as u64 > limit {
        return Err("large".into());
    }
    if raw.contains(&0) {
        return Err("encoding".into());
    }
    Ok(raw)
}
pub(crate) fn version(meta: &cap_std::fs::Metadata, text: &str) -> String {
    format!(
        "{}-{}-{:x}",
        meta.dev(),
        meta.ino(),
        Sha256::digest(text.as_bytes())
    )
}

pub(crate) fn normalize(raw: &str) -> String {
    raw.strip_prefix('\u{feff}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
}

pub(crate) fn load(dir: &Dir, name: &str, limit: u64) -> Result<Document, String> {
    load_with_permissions(dir, name, limit).map(|(doc, _)| doc)
}

fn load_with_permissions(
    dir: &Dir,
    name: &str,
    limit: u64,
) -> Result<(Document, cap_std::fs::Permissions), String> {
    let (raw, meta) = read_bytes(dir, name, limit)?;
    let raw = std::str::from_utf8(&raw).map_err(|_| "encoding")?;
    let version = version(&meta, raw);
    let crlf = raw.contains("\r\n");
    Ok((
        Document {
            text: normalize(raw),
            version,
            bom: raw.starts_with('\u{feff}'),
            crlf,
        },
        meta.permissions(),
    ))
}
pub(crate) fn publish_new(from: &Dir, name: &str, to: &Dir, target: &str) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    return rustix::fs::renameat_with(from, name, to, target, rustix::fs::RenameFlags::NOREPLACE)
        .map_err(|err| {
            if err == rustix::io::Errno::EXIST {
                "exists".into()
            } else {
                "write".into()
            }
        });
    #[cfg(windows)]
    {
        let handle = |dir: &Dir| dir.try_clone().map(Dir::into_std_file).map_err(|_| "write");
        windows_fs::rename_exclusive(&handle(from)?, name, &handle(to)?, target).map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists
                || to.symlink_metadata(target).is_ok()
            {
                "exists".into()
            } else {
                "write".into()
            }
        })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        if to.symlink_metadata(target).is_ok() {
            return Err("exists".into());
        }
        from.rename(name, to, target).map_err(|_| "write".into())
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn replace_existing(
    dir: &Dir,
    tmp: &str,
    name: &str,
    expected: &str,
    written: &str,
) -> Result<(), String> {
    use rustix::fs::{RenameFlags, renameat_with};
    let exchange = || renameat_with(dir, tmp, dir, name, RenameFlags::EXCHANGE);
    match exchange() {
        Ok(()) => {}
        // HFS+ supports exclusive rename, but not RENAME_SWAP. Never fall back
        // on a permissions, disk space or ordinary I/O error.
        #[cfg(target_os = "macos")]
        Err(rustix::io::Errno::NOTSUP | rustix::io::Errno::OPNOTSUPP) => {
            return checked_backup_replace(dir, tmp, name, expected, written, |backup| {
                replace_exclusively(dir, tmp, name, backup)
            });
        }
        Err(_) => return Err("write".into()),
    }
    let current_is_ours = load(dir, name, MAX_TEXT).is_ok_and(|current| current.version == written);
    if current_is_ours && load(dir, tmp, MAX_TEXT).is_ok_and(|old| old.version == expected) {
        let _ = dir.remove_file(tmp);
        return Ok(());
    }
    // After a rollback, only let the caller remove our own unchanged candidate.
    if current_is_ours
        && exchange().is_ok()
        && load(dir, tmp, MAX_TEXT).is_ok_and(|candidate| candidate.version == written)
    {
        return Err("conflict".into());
    }
    // A second writer also changed the new path. Keep the displaced bytes for recovery.
    Err("displaced".into())
}

// Without exchange there is a short interval with no file at the original
// name. Both publishing and restoring must leave a concurrent creator alone.
// The backup stays in the same directory until both versions are verified.
#[cfg(target_os = "macos")]
fn replace_exclusively(dir: &Dir, tmp: &str, name: &str, backup: &str) -> std::io::Result<()> {
    use rustix::fs::{RenameFlags, renameat_with};
    let move_new = |from: &str, to: &str| renameat_with(dir, from, dir, to, RenameFlags::NOREPLACE);
    move_new(name, backup)?;
    if let Err(error) = move_new(tmp, name) {
        let _ = move_new(backup, name);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn replace_existing(
    dir: &Dir,
    tmp: &str,
    name: &str,
    expected: &str,
    written: &str,
) -> Result<(), String> {
    checked_backup_replace(dir, tmp, name, expected, written, |backup| {
        windows_fs::replace_with_backup(&dir.try_clone()?.into_std_file(), name, tmp, backup)
    })
}

// A failed replacement can leave the original at the backup path. Never retry
// over a potentially newer writer or clean up an unknown file.
#[cfg(any(windows, target_os = "macos", test))]
fn checked_backup_replace(
    dir: &Dir,
    tmp: &str,
    name: &str,
    expected: &str,
    written: &str,
    replace: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<(), String> {
    let backup = format!(".nodal-doc-{}", Uuid::new_v4());
    if replace(&backup).is_err() {
        if dir
            .symlink_metadata(&backup)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            && load(dir, tmp, MAX_TEXT).is_ok_and(|candidate| candidate.version == written)
        {
            return Err("write".into());
        }
        return Err("displaced".into());
    }
    if load(dir, name, MAX_TEXT).is_ok_and(|current| current.version == written)
        && load_with_permissions(dir, &backup, MAX_TEXT)
            .is_ok_and(|(old, permissions)| old.version == expected && !permissions.readonly())
    {
        let _ = dir.remove_file(&backup);
        return Ok(());
    }
    // Replacing the target again could undo a third writer. Leave the original
    // beside the document and surface the existing recovery instructions.
    Err("displaced".into())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(crate) fn replace_existing(
    dir: &Dir,
    tmp: &str,
    name: &str,
    _expected: &str,
    _written: &str,
) -> Result<(), String> {
    dir.rename(tmp, dir, name).map_err(|_| "write".into())
}

pub(crate) fn save(
    folder: &Dir,
    name: &str,
    text: &str,
    expected: Option<&str>,
    limit: u64,
) -> Result<Document, String> {
    if text.len() as u64 > limit {
        return Err("large".into());
    }
    if text.contains('\0') {
        return Err("invalid".into());
    }
    let previous = if let Some(version) = expected {
        let (before, permissions) =
            load_with_permissions(folder, name, limit).map_err(|_| "conflict")?;
        if permissions.readonly() {
            return Err("write".into());
        }
        if before.version != version {
            return Err("conflict".into());
        }
        Some((before, permissions))
    } else {
        None
    };
    let mut bytes = if previous.as_ref().is_some_and(|(doc, _)| doc.bom) {
        "\u{feff}".to_owned()
    } else {
        String::new()
    };
    if previous.as_ref().is_some_and(|(doc, _)| doc.crlf) {
        bytes.push_str(&text.replace("\r\n", "\n").replace('\n', "\r\n"));
    } else {
        bytes.push_str(text);
    }
    if bytes.len() as u64 > limit {
        return Err("large".into());
    }
    let tmp = format!(".nodal-doc-{}", Uuid::new_v4());
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = folder.open_with(&tmp, &options).map_err(|_| "write")?;
    let result = (|| {
        file.write_all(bytes.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|_| "write")?;
        let candidate = version(&file.metadata().map_err(|_| "write")?, &bytes);
        let written = load(folder, &tmp, limit).map_err(|_| "displaced")?;
        if written.version != candidate {
            return Err("displaced".into());
        }
        if let Some((before, permissions)) = previous {
            let (current, current_permissions) =
                load_with_permissions(folder, name, limit).map_err(|_| "conflict")?;
            if current.version != before.version || current_permissions != permissions {
                return Err("conflict".into());
            }
            // Use the permissions of the verified original, never a new path lookup.
            file.set_permissions(permissions).map_err(|_| "write")?;
            drop(file);
            replace_existing(folder, &tmp, name, &before.version, &written.version)?;
        } else {
            drop(file);
            publish_new(folder, &tmp, folder, name)?;
        }
        Ok(written)
    })();
    if result.as_ref().is_err_and(|e| e != "displaced") {
        let _ = folder.remove_file(&tmp);
    }
    result
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn unexpected_candidate_cannot_destroy_the_original_or_report_success() {
    let temp = tempfile::tempdir().unwrap();
    let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
    let before = save(&dir, "source", "original", None, MAX_TEXT).unwrap();
    let candidate = save(&dir, "candidate", "edit", None, MAX_TEXT).unwrap();
    dir.write("candidate", "concurrent write").unwrap();
    assert_eq!(
        replace_existing(
            &dir,
            "candidate",
            "source",
            &before.version,
            &candidate.version
        ),
        Err("displaced".into())
    );
    assert_eq!(dir.read_to_string("candidate").unwrap(), "original");
    assert_eq!(dir.read_to_string("source").unwrap(), "concurrent write");
}

#[cfg(test)]
mod backup_replace_tests {
    use super::*;

    fn replace(dir: &Dir, backup: &str) -> std::io::Result<()> {
        #[cfg(windows)]
        return windows_fs::replace_with_backup(
            &dir.try_clone()?.into_std_file(),
            "source",
            "candidate",
            backup,
        );
        #[cfg(target_os = "macos")]
        return replace_exclusively(dir, "candidate", "source", backup);
        // Exercise the postconditions on Linux CI too.
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            dir.rename("source", dir, backup)?;
            dir.rename("candidate", dir, "source")
        }
    }

    #[test]
    fn backup_replace_preserves_intervening_edits_and_rejects_partial_replacements() {
        for scenario in ["normal", "before", "after", "partial", "denied"] {
            let temp = tempfile::tempdir().unwrap();
            let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
            let original = save(&dir, "source", "v1", None, MAX_TEXT).unwrap();
            let candidate = save(&dir, "candidate", "our edit", None, MAX_TEXT).unwrap();
            let mut displaced = String::new();
            let result = checked_backup_replace(
                &dir,
                "candidate",
                "source",
                &original.version,
                &candidate.version,
                |backup| {
                    backup.clone_into(&mut displaced);
                    if scenario == "denied" {
                        return Err(std::io::ErrorKind::PermissionDenied.into());
                    }
                    if scenario == "partial" {
                        dir.rename("source", &dir, backup)?;
                        return Err(std::io::ErrorKind::PermissionDenied.into());
                    }
                    // Finish another writer after the final pre-save check.
                    if scenario == "before" {
                        dir.write("source", "v2")?;
                    }
                    replace(&dir, backup)?;
                    if scenario == "after" {
                        dir.write("source", "v3")?;
                    }
                    Ok(())
                },
            );
            match scenario {
                "normal" => {
                    assert_eq!(result, Ok(()));
                    assert_eq!(dir.read_to_string("source").unwrap(), "our edit");
                    assert!(!dir.exists(&displaced));
                }
                "denied" => {
                    assert_eq!(result, Err("write".into()));
                    assert_eq!(dir.read_to_string("source").unwrap(), "v1");
                    assert!(!dir.exists(&displaced));
                }
                _ => {
                    assert_eq!(result, Err("displaced".into()));
                    assert!(displaced.starts_with(".nodal-doc-"));
                    let previous = if scenario == "before" { "v2" } else { "v1" };
                    assert_eq!(dir.read_to_string(&displaced).unwrap(), previous);
                    if scenario == "after" {
                        assert_eq!(dir.read_to_string("source").unwrap(), "v3");
                    }
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn exclusive_rename_restores_on_failure_and_never_clobbers_an_existing_backup() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        dir.write("source", "original").unwrap();
        assert!(replace_exclusively(&dir, "missing", "source", "backup").is_err());
        assert_eq!(dir.read_to_string("source").unwrap(), "original");
        assert!(!dir.exists("backup"));
        dir.write("backup", "another writer").unwrap();
        dir.write("candidate", "our edit").unwrap();
        assert!(replace_exclusively(&dir, "candidate", "source", "backup").is_err());
        assert_eq!(dir.read_to_string("source").unwrap(), "original");
        assert_eq!(dir.read_to_string("backup").unwrap(), "another writer");
        assert_eq!(dir.read_to_string("candidate").unwrap(), "our edit");
    }
}
