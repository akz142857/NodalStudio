//! Manage the current user's OpenSSH agent. Only public metadata crosses back to
//! the webview. File selection and destructive confirmation are native dialogs.
use serde::Serialize;
use std::{
    ffi::OsString,
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};
use tauri::{AppHandle, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::{io::AsyncWriteExt, process::Command};
use zeroize::Zeroizing;

use super::{host_key::sha256_fingerprint_from_base64_blob, pick_private_key};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentKey {
    fingerprint: String,
    algorithm: String,
    bits: u32,
}

type ResultCode<T> = Result<T, &'static str>;

fn valid_fingerprint(value: &str) -> bool {
    value.strip_prefix("SHA256:").is_some_and(|s| {
        s.len() == 43
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/".contains(&b))
    })
}

fn identity(line: &str) -> Option<AgentKey> {
    let mut fields = line.split_ascii_whitespace();
    let bits = fields.next()?.parse().ok()?;
    let fingerprint = fields.next()?;
    let algorithm = fields.next_back()?.strip_prefix('(')?.strip_suffix(')')?;
    if !valid_fingerprint(fingerprint)
        || algorithm.is_empty()
        || algorithm.len() > 64
        || !algorithm
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_@.".contains(&c))
    {
        return None;
    }
    Some(AgentKey {
        fingerprint: fingerprint.to_owned(),
        algorithm: algorithm.to_owned(),
        bits,
    })
}

// Reconstruct exactly one public key from the current agent. Never accept a
// filename, encoded key, comment or command argument from the removal request.
fn removal_line(output: &str, fingerprint: &str) -> ResultCode<String> {
    for line in output.lines() {
        let mut fields = line.split_ascii_whitespace();
        let (Some(kind), Some(blob)) = (fields.next(), fields.next()) else {
            continue;
        };
        if kind.contains("-cert-")
            || !kind
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-@._".contains(&b))
        {
            continue;
        }
        if sha256_fingerprint_from_base64_blob(blob).as_deref() == Some(fingerprint) {
            return Ok(format!("{kind} {blob}\n"));
        }
    }
    Err("changed")
}

struct Agent(OsString);

impl Agent {
    fn current(webview: &Webview) -> ResultCode<Self> {
        if webview.label() != "main" {
            return Err("unavailable");
        }
        let socket = std::env::var_os("SSH_AUTH_SOCK").ok_or("unavailable")?;
        if !Path::new(&socket).is_absolute() {
            return Err("unavailable");
        }
        Ok(Self(socket))
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new("/usr/bin/ssh-add");
        cmd.env_clear()
            .env("SSH_AUTH_SOCK", &self.0)
            .env("LC_ALL", "C")
            .env("PATH", "/usr/bin:/bin")
            .env("DISPLAY", "nodalstudio:0")
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("SSH_ASKPASS", "/usr/bin/false")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        cmd
    }

    async fn run(mut cmd: Command, input: Option<String>) -> ResultCode<Output> {
        if input.is_some() {
            cmd.stdin(Stdio::piped());
        }
        let result = tokio::time::timeout(Duration::from_secs(12), async {
            let mut child = cmd.spawn().map_err(|_| "unavailable")?;
            if let Some(line) = input {
                let mut stdin = child.stdin.take().ok_or("failed")?;
                stdin
                    .write_all(line.as_bytes())
                    .await
                    .map_err(|_| "failed")?;
            }
            child.wait_with_output().await.map_err(|_| "failed")
        })
        .await
        .map_err(|_| "timeout")??;
        if result.status.code() == Some(2) {
            return Err("unavailable");
        }
        Ok(result)
    }

    async fn list(&self) -> ResultCode<Vec<AgentKey>> {
        let mut cmd = self.command();
        cmd.args(["-l", "-E", "sha256"]);
        let output = Self::run(cmd, None).await?;
        let lines = String::from_utf8_lossy(&output.stdout);
        if output.status.code() == Some(1) && lines.trim() == "The agent has no identities." {
            return Ok(vec![]);
        }
        if !output.status.success() {
            return Err("failed");
        }
        lines
            .lines()
            .map(|line| identity(line).ok_or("failed"))
            .collect()
    }

    async fn add(&self, path: &Path, seconds: u32, passphrase: &str) -> ResultCode<()> {
        use std::os::unix::fs::PermissionsExt;
        if !matches!(seconds, 3600 | 28800) || !path.is_absolute() {
            return Err("file");
        }
        let meta = tokio::fs::symlink_metadata(path)
            .await
            .map_err(|_| "file")?;
        if !meta.is_file() || meta.len() > 1024 * 1024 || meta.permissions().mode() & 0o077 != 0 {
            return Err("file");
        }
        // Re-adding an existing identity can silently replace its constraints.
        let mut inspect = Command::new("/usr/bin/ssh-keygen");
        inspect
            .args(["-l", "-E", "sha256", "-f"])
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env_clear()
            .env("LC_ALL", "C")
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("SSH_ASKPASS", "/usr/bin/false");
        let info = Self::run(inspect, None).await?;
        let fingerprint = String::from_utf8_lossy(&info.stdout)
            .split_ascii_whitespace()
            .nth(1)
            .filter(|s| valid_fingerprint(s))
            .ok_or("file")?
            .to_owned();
        if self
            .list()
            .await?
            .iter()
            .any(|key| key.fingerprint == fingerprint)
        {
            return Err("duplicate");
        }
        let mut cmd = self.command();
        // Skip sibling certificates. Never use --apple-use-keychain or persist a passphrase.
        cmd.args(["-k", "-t", &seconds.to_string()]).arg(path);
        let helper = (!passphrase.is_empty())
            .then(|| crate::connection_security::start_ops_askpass(passphrase))
            .transpose()
            .map_err(|_| "failed")?;
        if let Some(helper) = &helper {
            cmd.env("SSH_ASKPASS", &helper.executable)
                .env("NODAL_SSH_ASKPASS", "1")
                .env("NODAL_SSH_ASKPASS_SOCKET", &helper.socket)
                .env("NODAL_SSH_ASKPASS_TOKEN", &helper.token);
        }
        let output = Self::run(cmd, None).await?;
        if !output.status.success() {
            return Err("unlock");
        }
        Ok(())
    }

    async fn remove(&self, fingerprint: &str) -> ResultCode<()> {
        let mut cmd = self.command();
        cmd.arg("-L");
        let output = Self::run(cmd, None).await?;
        if !output.status.success() {
            return Err("changed");
        }
        let line = removal_line(&String::from_utf8_lossy(&output.stdout), fingerprint)?;
        let mut cmd = self.command();
        cmd.args(["-d", "-k", "-"]);
        if !Self::run(cmd, Some(line)).await?.status.success() {
            return Err("failed");
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn ops_list_agent_keys(webview: Webview) -> ResultCode<Vec<AgentKey>> {
    Agent::current(&webview)?.list().await
}

#[tauri::command]
pub(crate) async fn ops_add_agent_key(
    app: AppHandle,
    webview: Webview,
    seconds: u32,
    passphrase: String,
) -> ResultCode<bool> {
    let passphrase = Zeroizing::new(passphrase);
    let agent = Agent::current(&webview)?;
    let Some(path) = pick_private_key(app).await.map_err(|_| "file")? else {
        return Ok(false);
    };
    agent.add(Path::new(&path), seconds, &passphrase).await?;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn ops_remove_agent_key(
    app: AppHandle,
    webview: Webview,
    fingerprint: String,
    chinese: bool,
) -> ResultCode<bool> {
    let agent = Agent::current(&webview)?;
    if !valid_fingerprint(&fingerprint) {
        return Err("changed");
    }
    let (title, note, yes, cancel) = if chinese {
        (
            "从 SSH Agent 移除密钥？",
            "使用此代理的其他应用也将无法再通过它使用这把密钥。磁盘上的文件会保留。",
            "移除",
            "取消",
        )
    } else {
        (
            "Remove key from SSH Agent?",
            "Other apps using this agent will also lose access to this key through it. The file on disk will be kept.",
            "Remove",
            "Cancel",
        )
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!("{fingerprint}\n\n{note}"))
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.into(),
            cancel.into(),
        ))
        .show(move |ok| {
            let _ = tx.send(ok);
        });
    if !rx.await.unwrap_or(false) {
        return Ok(false);
    }
    agent.remove(&fingerprint).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_exports_comments_or_accepts_free_form_removals() {
        let fp = sha256_fingerprint_from_base64_blob("YWJj").unwrap();
        let key = identity(&format!("256 {fp} /private/path user@machine (ED25519)")).unwrap();
        assert_eq!(key.algorithm, "ED25519");
        assert!(!serde_json::to_string(&key).unwrap().contains("private"));
        assert!(identity("256 --some-option (RSA)").is_none());
        assert!(!valid_fingerprint(&format!("{fp}\n-D")));
        assert_eq!(
            removal_line("ssh-ed25519 YWJj comment with spaces\nssh-rsa eHl6", &fp).unwrap(),
            "ssh-ed25519 YWJj\n"
        );
        assert!(removal_line("ssh-ed25519 eHl6", &fp).is_err());
    }

    #[tokio::test]
    #[ignore = "launches a private OpenSSH agent for the test"]
    async fn isolated_agent_round_trip() {
        let dir = tempfile::Builder::new()
            .prefix("agent")
            .tempdir_in("/tmp")
            .unwrap();
        let socket = dir.path().join("test.sock");
        let mut child = Command::new("/usr/bin/ssh-agent")
            .env_clear()
            .args(["-D", "-a"])
            .arg(&socket)
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        for _ in 0..100 {
            if socket.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(socket.exists());
        let agent = Agent(socket.into_os_string());
        assert!(agent.list().await.unwrap().is_empty());
        let first = dir.path().join("key one");
        // A built Nodal Studio executable can also exercise the real one-shot
        // askpass helper; never invoke the test runner itself as an SSH helper.
        let phrase = if std::env::var_os("NODAL_TEST_ASKPASS_EXECUTABLE").is_some() {
            "test-phrase"
        } else {
            ""
        };
        for (path, password) in [(&first, ""), (&dir.path().join("key two"), phrase)] {
            assert!(
                Command::new("/usr/bin/ssh-keygen")
                    .env_clear()
                    .args(["-q", "-t", "ed25519", "-N", password, "-f"])
                    .arg(path)
                    .status()
                    .await
                    .unwrap()
                    .success()
            );
            if !password.is_empty() {
                assert_eq!(agent.add(path, 3600, "wrong").await, Err("unlock"));
            }
            agent.add(path, 3600, password).await.unwrap();
            assert_eq!(agent.add(path, 3600, "").await, Err("duplicate"));
        }
        let keys = agent.list().await.unwrap();
        assert_eq!(keys.len(), 2);
        agent.remove(&keys[0].fingerprint).await.unwrap();
        assert_eq!(agent.remove(&keys[0].fingerprint).await, Err("changed"));
        let remaining = agent.list().await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].fingerprint, keys[1].fingerprint);
        assert!(first.exists());
        child.kill().await.unwrap();
    }
}
