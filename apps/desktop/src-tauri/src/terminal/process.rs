//! Process group termination and live working-directory inspection without unsafe code.
use std::path::PathBuf;

use portable_pty::ChildKiller;

/// Grace period between the polite hang-up and the forced kill of a PTY process group.
pub(crate) const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_millis(60);

#[cfg(unix)]
fn process_group(pid: Option<u32>) -> Option<rustix::process::Pid> {
    pid.and_then(|value| i32::try_from(value).ok())
        .and_then(rustix::process::Pid::from_raw)
}

/// First shutdown phase: ask the shell's process group to hang up cleanly.
///
/// The PTY child is a session leader (`setsid`), so its PID is also its process group ID.
/// Callers must only invoke this while the child has not yet been reaped; otherwise the
/// PID may have been recycled by an unrelated process group.
pub(crate) fn hangup_process_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pgid) = process_group(pid) {
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::HUP);
    }
    #[cfg(not(unix))]
    let _ = pid;
}

/// Out-of-band interrupt: send `SIGINT` directly to the PTY child's process group.
/// Used when App Sandbox denies `TIOCSCTTY` and tty line-discipline signals are unavailable.
pub(crate) fn interrupt_process_group(pid: Option<u32>) -> Result<(), String> {
    #[cfg(unix)]
    {
        let group = process_group(pid)
            .ok_or_else(|| "Terminal process group is unavailable.".to_owned())?;
        rustix::process::kill_process_group(group, rustix::process::Signal::INT)
            .map_err(|error| format!("Failed to interrupt terminal process: {error}"))
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Err("Out-of-band process-group interrupt is only supported on Unix.".to_owned())
    }
}

/// Second shutdown phase: terminate, then force-kill whatever is left of the process group.
/// The same PID-reuse precondition as [`hangup_process_group`] applies.
pub(crate) fn force_kill_process_group(
    pid: Option<u32>,
    killer: &mut Box<dyn ChildKiller + Send + Sync>,
) {
    #[cfg(unix)]
    if let Some(pgid) = process_group(pid) {
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::TERM);
    }

    let _ = killer.kill();

    #[cfg(unix)]
    if let Some(pgid) = process_group(pid) {
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL);
    }
    #[cfg(not(unix))]
    let _ = pid;
}

#[cfg(target_os = "macos")]
pub(crate) fn query_process_cwd(pid: u32) -> Option<PathBuf> {
    let output = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut in_cwd = false;
    for line in stdout.lines() {
        if line == "fcwd" {
            in_cwd = true;
            continue;
        }
        if in_cwd && let Some(path_str) = line.strip_prefix('n') {
            let path = PathBuf::from(path_str);
            if path.is_dir() {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
pub(crate) fn query_process_cwd(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()
        .filter(|path| path.is_dir())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn query_process_cwd(_pid: u32) -> Option<PathBuf> {
    None
}

/// Validates that a terminal link is a plain web URL before handing it to the OS.
pub(crate) fn parse_external_url(raw: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw.trim();
    if trimmed.len() > 8192 {
        return Err("URL is too long.".to_owned());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Invalid URL.".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http and https URLs can be opened from the terminal.".to_owned());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("Invalid URL.".to_owned());
    }
    Ok(parsed)
}

pub(crate) fn open_external_url(raw: &str) -> Result<(), String> {
    let parsed = parse_external_url(raw)?;

    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("/usr/bin/open")
        .arg(parsed.as_str())
        .status();

    // Never route URLs through `cmd /C start`: cmd.exe would interpret `&`, `|`, `^` … in the
    // query string as command separators. The URL protocol handler takes the URL verbatim.
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", parsed.as_str()])
        .status();

    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open")
        .arg(parsed.as_str())
        .status();

    match status {
        Ok(code) if code.success() => Ok(()),
        Ok(code) => Err(format!("Could not open URL (exit status {code}).")),
        Err(error) => Err(format!("Could not open URL: {error}")),
    }
}
