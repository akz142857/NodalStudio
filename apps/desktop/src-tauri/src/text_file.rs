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
    if meta.nlink() != 1 {
        return Err("access".into());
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
    Ok((raw, meta))
}
pub(crate) fn version(meta: &cap_std::fs::Metadata, text: &str) -> String {
    format!(
        "{}-{}-{:x}",
        meta.dev(),
        meta.ino(),
        Sha256::digest(text.as_bytes())
    )
}

pub(crate) fn load(dir: &Dir, name: &str, limit: u64) -> Result<Document, String> {
    let (raw, meta) = read_bytes(dir, name, limit)?;
    let raw = std::str::from_utf8(&raw).map_err(|_| "encoding")?;
    let version = version(&meta, raw);
    let crlf = raw.contains("\r\n");
    Ok(Document {
        text: raw
            .strip_prefix('\u{feff}')
            .unwrap_or(raw)
            .replace("\r\n", "\n"),
        version,
        bom: raw.starts_with('\u{feff}'),
        crlf,
    })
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
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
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
    exchange().map_err(|_| "write")?;
    if load(dir, tmp, MAX_TEXT).is_ok_and(|old| old.version == expected) {
        let _ = dir.remove_file(tmp);
        return Ok(());
    }
    if load(dir, name, MAX_TEXT).is_ok_and(|current| current.version == written)
        && exchange().is_ok()
    {
        return Err("conflict".into());
    }
    // A second writer also changed the new path. Keep the displaced bytes for recovery.
    Err("displaced".into())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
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
        let before = load(folder, name, limit).map_err(|_| "conflict")?;
        if before.version != version {
            return Err("conflict".into());
        }
        Some(before)
    } else {
        None
    };
    let mut bytes = if previous.as_ref().is_some_and(|p| p.bom) {
        "\u{feff}".to_owned()
    } else {
        String::new()
    };
    if previous.as_ref().is_some_and(|p| p.crlf) {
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
        if previous.is_some() {
            let permissions = folder
                .symlink_metadata(name)
                .map_err(|_| "conflict")?
                .permissions();
            if permissions.readonly() {
                return Err("write".into());
            }
            file.set_permissions(permissions).map_err(|_| "write")?;
        }
        file.write_all(bytes.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|_| "write")?;
        drop(file);
        let written = load(folder, &tmp, limit)?;
        if let Some(version) = expected {
            if load(folder, name, limit).map_err(|_| "conflict")?.version != version {
                return Err("conflict".into());
            }
            replace_existing(folder, &tmp, name, version, &written.version)?;
        } else {
            publish_new(folder, &tmp, folder, name)?;
        }
        Ok(written)
    })();
    if result.as_ref().is_err_and(|e| e != "displaced") {
        let _ = folder.remove_file(&tmp);
    }
    result
}
