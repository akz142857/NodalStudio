//! Safe macOS temporary-directory discovery and private atomic file operations.
#![cfg(target_os = "macos")]

use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Maximum payload size accepted for private focus state files (64 KiB).
pub const MAX_PRIVATE_FILE_BYTES: usize = 64 * 1024;

static TEMP_FILE_NONCE: AtomicU64 = AtomicU64::new(0);

/// Returns the macOS per-user temporary directory via `_CS_DARWIN_USER_TEMP_DIR`.
///
/// Unlike `std::env::temp_dir()`, this never reads `$TMPDIR` and never falls back to `/tmp`.
pub fn darwin_user_temp_dir() -> io::Result<PathBuf> {
    // SAFETY: Passing null/0 queries the required buffer size including the NUL terminator.
    let len = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, std::ptr::null_mut(), 0) };
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "Darwin per-user temporary directory is unavailable.",
        ));
    }

    let mut buf = vec![0_u8; len];
    // SAFETY: `buf` is writable for `len` bytes, matching the size argument passed to `confstr`.
    let written = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buf.as_mut_ptr().cast::<libc::c_char>(),
            len,
        )
    };
    if written == 0 || written > len {
        return Err(io::Error::other(
            "Failed to read Darwin per-user temporary directory.",
        ));
    }

    let cstr = CStr::from_bytes_until_nul(&buf[..written]).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Darwin per-user temporary directory was not NUL-terminated.",
        )
    })?;
    let path = PathBuf::from(OsStr::from_bytes(cstr.to_bytes()));
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Darwin per-user temporary directory is not an absolute path.",
        ));
    }
    Ok(path)
}

fn validate_file_name(file_name: &str) -> io::Result<CString> {
    if file_name.is_empty()
        || file_name == "."
        || file_name == ".."
        || file_name.contains('/')
        || file_name.contains('\0')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "File name must be a single path component.",
        ));
    }
    CString::new(file_name)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "File name contains NUL byte."))
}

fn path_to_cstring(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Path contains NUL byte."))
}

fn open_verified_private_dir(dir: &Path, create_if_missing: bool) -> io::Result<Option<OwnedFd>> {
    let dir_cstr = path_to_cstring(dir)?;
    if create_if_missing {
        // SAFETY: `dir_cstr` is a valid NUL-terminated path.
        let rc = unsafe { libc::mkdir(dir_cstr.as_ptr(), 0o700) };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EEXIST) {
                return Err(err);
            }
        }
    }

    // SAFETY: `dir_cstr` is a valid NUL-terminated path. `O_DIRECTORY | O_NOFOLLOW`
    // guarantees we never follow a symlink and only open an actual directory.
    let raw_fd = unsafe {
        libc::open(
            dir_cstr.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw_fd < 0 {
        let err = io::Error::last_os_error();
        if !create_if_missing && err.raw_os_error() == Some(libc::ENOENT) {
            return Ok(None);
        }
        return Err(err);
    }
    // SAFETY: `raw_fd` is a newly opened descriptor owned exclusively here.
    let dir_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };

    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `dir_fd` is open and `stat` is a valid out-pointer.
    if unsafe { libc::fstat(dir_fd.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fstat` succeeded and initialized `stat`.
    let stat = unsafe { stat.assume_init() };

    if (stat.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Target path is not a directory.",
        ));
    }
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    let euid = unsafe { libc::geteuid() };
    if stat.st_uid != euid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Private directory is not owned by the current user.",
        ));
    }
    if create_if_missing && (stat.st_mode & 0o777) != 0o700 {
        // SAFETY: `dir_fd` is a verified directory owned by the current user.
        if unsafe { libc::fchmod(dir_fd.as_raw_fd(), 0o700) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }

    Ok(Some(dir_fd))
}

/// Atomically writes a private `0600` regular file inside a `0700` non-symlink directory
/// owned by the current user.
pub fn write_private_file_atomic(dir: &Path, file_name: &str, bytes: &[u8]) -> io::Result<()> {
    if bytes.len() > MAX_PRIVATE_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Private file payload exceeds 64 KiB limit.",
        ));
    }

    let target_cstr = validate_file_name(file_name)?;
    let dir_fd = open_verified_private_dir(dir, true)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Private directory unavailable."))?;

    let seq = TEMP_FILE_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".focus-{}-{seq}.tmp", std::process::id());
    let tmp_cstr = validate_file_name(&tmp_name)?;

    // SAFETY: `dir_fd` is a verified open directory fd, `tmp_cstr` is a valid NUL-terminated
    // single component name, and `0o600` is passed as `libc::c_uint` for C variadic promotion.
    let tmp_raw_fd = unsafe {
        libc::openat(
            dir_fd.as_raw_fd(),
            tmp_cstr.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600_u32 as libc::c_uint,
        )
    };
    if tmp_raw_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `tmp_raw_fd` is a newly created descriptor owned exclusively by `tmp_file`.
    let mut tmp_file = File::from(unsafe { OwnedFd::from_raw_fd(tmp_raw_fd) });

    let write_result = (|| -> io::Result<()> {
        // SAFETY: `tmp_file` holds an open regular file descriptor created above.
        if unsafe { libc::fchmod(tmp_file.as_raw_fd(), 0o600) } != 0 {
            return Err(io::Error::last_os_error());
        }
        tmp_file.write_all(bytes)?;
        tmp_file.sync_all()?;
        Ok(())
    })();

    drop(tmp_file);
    if let Err(err) = write_result {
        // SAFETY: `dir_fd` is open and `tmp_cstr` is a valid NUL-terminated name.
        unsafe {
            libc::unlinkat(dir_fd.as_raw_fd(), tmp_cstr.as_ptr(), 0);
        }
        return Err(err);
    }

    // SAFETY: `dir_fd` is open; `tmp_cstr` and `target_cstr` are valid NUL-terminated names.
    if unsafe {
        libc::renameat(
            dir_fd.as_raw_fd(),
            tmp_cstr.as_ptr(),
            dir_fd.as_raw_fd(),
            target_cstr.as_ptr(),
        )
    } != 0
    {
        let err = io::Error::last_os_error();
        // SAFETY: Clean up temporary file on rename failure.
        unsafe {
            libc::unlinkat(dir_fd.as_raw_fd(), tmp_cstr.as_ptr(), 0);
        }
        return Err(err);
    }

    Ok(())
}

/// Resolves the macOS slave PTY device path (e.g. `"/dev/ttys005"`) from a master PTY fd
/// using Darwin's thread-safe `TIOCPTYGNAME` ioctl (128-byte kernel out-buffer), which does
/// not rely on scanning `/dev` or the non-reentrant `ptsname` buffer.
pub fn pty_slave_name(master_fd: RawFd) -> Option<String> {
    if master_fd < 0 {
        return None;
    }
    let mut buf = [0_u8; 128];
    // SAFETY: `TIOCPTYGNAME` is `_IOR('t', 83, char[128])`; Darwin writes a NUL-terminated
    // device path of at most 128 bytes into `buf` and validates `master_fd` in the kernel.
    let rc = unsafe {
        libc::ioctl(
            master_fd,
            libc::c_ulong::from(libc::TIOCPTYGNAME),
            buf.as_mut_ptr().cast::<libc::c_char>(),
        )
    };
    if rc != 0 {
        return None;
    }
    let name = CStr::from_bytes_until_nul(&buf).ok()?.to_str().ok()?;
    let suffix = name.strip_prefix("/dev/ttys")?;
    (!suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .then(|| name.to_owned())
}

/// Removes a private file from a verified non-symlink directory owned by the current user.
/// Missing directories or files are treated as `Ok(())`.
pub fn remove_private_file(dir: &Path, file_name: &str) -> io::Result<()> {
    let target_cstr = validate_file_name(file_name)?;
    let Some(dir_fd) = open_verified_private_dir(dir, false)? else {
        return Ok(());
    };
    // SAFETY: `dir_fd` is a verified open directory fd and `target_cstr` is NUL-terminated.
    if unsafe { libc::unlinkat(dir_fd.as_raw_fd(), target_cstr.as_ptr(), 0) } != 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOENT) {
            return Err(err);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{
        MAX_PRIVATE_FILE_BYTES, darwin_user_temp_dir, remove_private_file,
        write_private_file_atomic,
    };

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn unique_test_dir(prefix: &str) -> std::path::PathBuf {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        darwin_user_temp_dir()
            .expect("darwin user temp dir")
            .join(format!(
                "nodal-macos-fs-{prefix}-{}-{id}",
                std::process::id()
            ))
    }

    #[test]
    fn darwin_user_temp_dir_returns_absolute_non_slash_tmp_path() {
        let dir = darwin_user_temp_dir().expect("should resolve _CS_DARWIN_USER_TEMP_DIR");
        assert!(dir.is_absolute());
        assert!(dir.is_dir());
        assert_ne!(dir, std::path::Path::new("/tmp"));
    }

    #[test]
    fn writes_0700_dir_and_0600_file_atomically_and_removes_cleanly() {
        let dir = unique_test_dir("atomic");
        let _ = fs::remove_dir_all(&dir);

        let payload = br#"{"version":1,"focused":true}"#;
        write_private_file_atomic(&dir, "focus.json", payload).expect("initial write");

        let dir_meta = fs::symlink_metadata(&dir).expect("dir metadata");
        assert!(dir_meta.is_dir());
        assert!(!dir_meta.file_type().is_symlink());
        assert_eq!(dir_meta.permissions().mode() & 0o777, 0o700);

        let file_path = dir.join("focus.json");
        let file_meta = fs::symlink_metadata(&file_path).expect("file metadata");
        assert!(file_meta.is_file());
        assert!(!file_meta.file_type().is_symlink());
        assert_eq!(file_meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read(&file_path).expect("read initial"), payload);

        let updated = br#"{"version":1,"focused":false}"#;
        write_private_file_atomic(&dir, "focus.json", updated).expect("atomic overwrite");
        assert_eq!(fs::read(&file_path).expect("read updated"), updated);

        remove_private_file(&dir, "focus.json").expect("remove file");
        assert!(!file_path.exists());
        // Removing an already missing file is a no-op.
        remove_private_file(&dir, "focus.json").expect("idempotent remove");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_symlink_directory() {
        let real_dir = unique_test_dir("real");
        let link_dir = unique_test_dir("link");
        let _ = fs::remove_dir_all(&real_dir);
        let _ = fs::remove_file(&link_dir);
        fs::create_dir_all(&real_dir).expect("create real dir");
        symlink(&real_dir, &link_dir).expect("create symlink");

        let err = write_private_file_atomic(&link_dir, "focus.json", b"{}")
            .expect_err("symlink directory must be rejected");
        assert!(matches!(
            err.raw_os_error(),
            Some(libc::ELOOP | libc::ENOTDIR)
        ));
        assert!(!real_dir.join("focus.json").exists());

        let _ = fs::remove_file(&link_dir);
        let _ = fs::remove_dir_all(&real_dir);
    }

    #[test]
    fn tightens_permissive_dir_and_replaces_target_symlink_without_following() {
        let dir = unique_test_dir("tighten");
        let victim = unique_test_dir("victim-file");
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&victim);

        fs::create_dir_all(&dir).expect("create dir");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        fs::write(&victim, b"untouched").expect("write victim");
        let focus_path = dir.join("focus.json");
        symlink(&victim, &focus_path).expect("create target symlink");

        write_private_file_atomic(&dir, "focus.json", br#"{"version":1}"#)
            .expect("atomic replace over symlink");

        let dir_meta = fs::symlink_metadata(&dir).expect("dir metadata");
        assert_eq!(dir_meta.permissions().mode() & 0o777, 0o700);
        let file_meta = fs::symlink_metadata(&focus_path).expect("focus metadata");
        assert!(file_meta.is_file());
        assert!(!file_meta.file_type().is_symlink());
        assert_eq!(file_meta.permissions().mode() & 0o777, 0o600);
        // The symlink target must never have been overwritten.
        assert_eq!(fs::read(&victim).expect("read victim"), b"untouched");

        let _ = fs::remove_file(&victim);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_oversized_payload_and_invalid_names() {
        let dir = unique_test_dir("invalid");
        let huge = vec![b'a'; MAX_PRIVATE_FILE_BYTES + 1];
        assert!(write_private_file_atomic(&dir, "focus.json", &huge).is_err());
        assert!(write_private_file_atomic(&dir, "../escape", b"{}").is_err());
        assert!(write_private_file_atomic(&dir, "a/b", b"{}").is_err());
        assert!(!dir.exists());
    }
}
