//! Process group termination and live working-directory inspection without unsafe code.
use std::path::PathBuf;
use std::time::Duration;

use portable_pty::ChildKiller;

pub(crate) fn terminate_process_tree(
    pid: Option<u32>,
    killer: &mut Box<dyn ChildKiller + Send + Sync>,
) {
    #[cfg(unix)]
    if let Some(raw_pid) = pid.and_then(|value| i32::try_from(value).ok())
        && let Some(pgid) = rustix::process::Pid::from_raw(raw_pid)
    {
        // Ask the foreground shell process group to hang up cleanly first.
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::HUP);
        std::thread::sleep(Duration::from_millis(60));
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::TERM);
    }

    let _ = killer.kill();

    #[cfg(unix)]
    if let Some(raw_pid) = pid.and_then(|value| i32::try_from(value).ok())
        && let Some(pgid) = rustix::process::Pid::from_raw(raw_pid)
    {
        let _ = rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL);
    }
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

pub(crate) fn open_external_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Invalid URL.".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http and https URLs can be opened from the terminal.".to_owned());
    }

    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("/usr/bin/open")
        .arg(parsed.as_str())
        .status();

    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", parsed.as_str()])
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
