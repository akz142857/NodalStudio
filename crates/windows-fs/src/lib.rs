//! Safe access to Windows file replacement with a recoverable original.
#![cfg(windows)]

use std::{fs::File, io, os::windows::ffi::OsStrExt, path::Path, ptr};
use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, ReplaceFileW};

fn sibling(dir: &Path, name: &str) -> io::Result<Vec<u16>> {
    if matches!(name, "" | "." | "..") || name.contains(['/', '\\', ':', '\0']) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(dir
        .join(name)
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect())
}

/// Move an entry only if the target name is still free at publication.
///
/// # Errors
///
/// Returns an error for invalid directories or names, an existing target,
/// a move across volumes, or another filesystem error.
pub fn rename_exclusive(from: &File, name: &str, to: &File, target: &str) -> io::Result<()> {
    if !from.metadata()?.is_dir() || !to.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    let source = sibling(&winx::file::get_file_path(from)?, name)?;
    let destination = sibling(&winx::file::get_file_path(to)?, target)?;
    // SAFETY: Both UTF-16 paths are NUL terminated and live through the
    // synchronous call. Zero flags disallow replacement and copy/delete.
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Replace a file in an already opened directory, retaining the displaced
/// file under a fresh sibling name. Callers must check for that file even
/// on error because Windows can fail after moving the original.
///
/// # Errors
///
/// Returns an error for invalid names or a failed filesystem operation.
pub fn replace_with_backup(dir: &File, name: &str, tmp: &str, backup: &str) -> io::Result<()> {
    if !dir.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    let root = winx::file::get_file_path(dir)?;
    let target = sibling(&root, name)?;
    let candidate = sibling(&root, tmp)?;
    let previous = sibling(&root, backup)?;
    // SAFETY: The three NUL-terminated UTF-16 buffers live for the entire
    // synchronous call. Both reserved pointers are null as required by Win32.
    let result = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            candidate.as_ptr(),
            previous.as_ptr(),
            0,
            ptr::null(),
            ptr::null(),
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;

    #[test]
    fn only_allows_single_filenames() {
        let dir = Path::new(r"C:\docs");
        for path in ["", ".", "..", "../a", r"..\a", r"C:\a", "a:stream", "a\0b"] {
            assert!(sibling(dir, path).is_err());
        }
        assert!(sibling(dir, "说明.md").is_ok());
    }

    #[test]
    fn exclusive_rename_keeps_a_competing_destination_and_the_original() {
        let temp = tempfile::tempdir().unwrap();
        let open = |path: &Path| {
            File::options()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .unwrap()
        };
        let destination = temp.path().join("目标");
        fs::create_dir(&destination).unwrap();
        let from = open(temp.path());
        let to = open(&destination);
        let file = temp.path().join("说明.md");
        fs::write(&file, "original").unwrap();
        fs::write(destination.join("existing"), "other").unwrap();
        assert!(rename_exclusive(&from, "说明.md", &to, "existing").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "original");
        assert_eq!(
            fs::read_to_string(destination.join("existing")).unwrap(),
            "other"
        );
        rename_exclusive(&from, "说明.md", &to, "new").unwrap();
        assert_eq!(
            fs::read_to_string(destination.join("new")).unwrap(),
            "original"
        );
        assert!(!file.exists());
    }

    #[test]
    fn preserves_the_actual_displaced_version_in_the_open_directory() {
        let temp = tempfile::tempdir().unwrap();
        let dir = File::options()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(temp.path())
            .unwrap();
        let target = temp.path().join("说明.md");
        let candidate = temp.path().join("candidate");
        let backup = temp.path().join("previous");
        fs::write(&target, "v1").unwrap();
        fs::write(&candidate, "pending edit").unwrap();
        fs::write(&target, "v2").unwrap();
        replace_with_backup(&dir, "说明.md", "candidate", "previous").unwrap();
        assert_eq!(fs::read_to_string(&backup).unwrap(), "v2");
        assert_eq!(fs::read_to_string(&target).unwrap(), "pending edit");
        assert!(!candidate.exists());
    }
}
