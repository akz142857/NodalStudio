use std::path::Path;
use std::process::Stdio;

use tokio::process::Command;
use tokio::sync::watch;

/// If the OS cannot host a private multiplexing socket, ordinary SSH still works.
#[cfg(unix)]
pub(super) fn configure_master(args: &mut Vec<String>) -> Option<tempfile::TempDir> {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::Builder::new()
        .prefix("ns")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .ok()?;
    let socket = dir.path().join("s");
    let path = socket.to_str()?;
    // OpenSSH appends a random suffix before it binds and renames the socket.
    if path.len() + 17 >= 104 || path.contains('%') {
        return None;
    }
    args.extend([
        "-S".into(),
        path.into(),
        "-oControlMaster=auto".into(),
        "-oControlPersist=no".into(),
    ]);
    Some(dir)
}

#[cfg(not(unix))]
pub(super) fn configure_master(_args: &mut Vec<String>) -> Option<tempfile::TempDir> {
    None
}

pub(super) fn command(socket: &Path) -> Command {
    let mut command = channel(socket);
    command.args(["--", "nodalstudio.invalid"]);
    command
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn sftp_command(socket: &Path) -> Command {
    let mut command = channel(socket);
    command.args(["-s", "--", "nodalstudio.invalid", "sftp"]);
    command
}

fn channel(socket: &Path) -> Command {
    let mut command = Command::new(crate::ops::tunnel::ssh_binary());
    command
        .args(["-F", "/dev/null", "-T", "-S"])
        .arg(socket)
        // A missing master must never reconnect, resolve a host or ask for credentials.
        .args([
            "-oControlMaster=no",
            "-oProxyCommand=/usr/bin/false",
            "-oBatchMode=yes",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

pub(super) async fn while_online<T, E>(
    mut offline: watch::Receiver<bool>,
    offline_error: E,
    transfer: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    if *offline.borrow() {
        return Err(offline_error);
    }
    tokio::select! {
        biased;
        // A quick offline/online toggle since subscription invalidates this operation.
        _ = offline.changed() => Err(offline_error),
        result = transfer => result,
    }
}
