//! Native coding agent tool discovery and safe external launch commands.

#[cfg(not(feature = "mac-app-store"))]
use chrono::Utc;
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "mac-app-store"))]
use std::path::{Path, PathBuf};
#[cfg(all(unix, not(feature = "mac-app-store")))]
use std::process::Stdio;
#[cfg(not(feature = "mac-app-store"))]
use std::sync::OnceLock;
#[cfg(all(unix, not(feature = "mac-app-store")))]
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentNativeToolKind {
    Codex,
    ClaudeCode,
    Antigravity,
    Opencode,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeAgentToolStatus {
    pub id: AgentNativeToolKind,
    pub display_name: String,
    pub binary_name: String,
    pub available: bool,
    pub launch_supported: bool,
    pub resolved_path: Option<String>,
    pub launch_mode: String, // "terminal" | "app" | "copy_only"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LaunchNativeToolInput {
    pub tool: AgentNativeToolKind,
    pub worktree_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LaunchNativeToolResult {
    pub launched: bool,
    pub tool: AgentNativeToolKind,
    pub launched_at: String,
    pub launch_mode: String,
    pub message: String,
}

fn tool_metadata(tool: AgentNativeToolKind) -> (&'static str, &'static str, &'static str) {
    match tool {
        AgentNativeToolKind::Codex => ("Codex", "codex", "terminal"),
        AgentNativeToolKind::ClaudeCode => ("Claude Code", "claude", "terminal"),
        AgentNativeToolKind::Antigravity => ("Google Antigravity", "agy", "app"),
        AgentNativeToolKind::Opencode => ("OpenCode", "opencode", "terminal"),
    }
}

#[cfg(not(feature = "mac-app-store"))]
static LOGIN_SHELL_PATH: OnceLock<Option<String>> = OnceLock::new();

#[cfg(not(feature = "mac-app-store"))]
fn probe_login_shell_path() -> Option<String> {
    #[cfg(unix)]
    {
        let shell = if Path::new("/bin/zsh").is_file() {
            "/bin/zsh"
        } else if Path::new("/bin/bash").is_file() {
            "/bin/bash"
        } else {
            return None;
        };
        let mut cmd = std::process::Command::new(shell);
        crate::terminal::shell::strip_leaked_launcher_env_std(&mut cmd);
        let mut child = cmd
            .args(["-lc", "printf \"%s\" \"$PATH\""])
            .env("TERM", "dumb")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if !status.success() {
                        return None;
                    }
                    let mut buf = String::new();
                    if let Some(mut out) = child.stdout.take() {
                        use std::io::Read;
                        let _ = out.read_to_string(&mut buf);
                    }
                    let trimmed = buf.trim();
                    return if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_string())
                    };
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn resolved_shell_path_env() -> Option<String> {
    let login_path = LOGIN_SHELL_PATH.get_or_init(probe_login_shell_path).clone();
    let current_path = std::env::var("PATH").ok();
    match (login_path, current_path) {
        (Some(lp), Some(cp)) if !cp.is_empty() => Some(format!("{lp}:{cp}")),
        (Some(lp), _) => Some(lp),
        (None, cp) => cp,
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn find_binary_on_system(binary: &str) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(path_var) = resolved_shell_path_env() {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(binary));
            #[cfg(windows)]
            {
                candidates.push(dir.join(format!("{binary}.exe")));
                candidates.push(dir.join(format!("{binary}.cmd")));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            candidates.push(PathBuf::from(extra).join(binary));
        }
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            candidates.push(home_path.join(".local/bin").join(binary));
            candidates.push(home_path.join(".claude/local").join(binary));
            candidates.push(home_path.join(".cargo/bin").join(binary));
            candidates.push(home_path.join(".npm-global/bin").join(binary));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn resolve_native_tool_binary(tool: AgentNativeToolKind) -> Option<PathBuf> {
    let (_, binary_name, _) = tool_metadata(tool);
    if tool == AgentNativeToolKind::Antigravity {
        find_binary_on_system("agy")
    } else {
        find_binary_on_system(binary_name)
    }
}

#[cfg(not(feature = "mac-app-store"))]
fn find_antigravity_app() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let system_app = PathBuf::from("/Applications/Antigravity.app");
        if system_app.is_dir() {
            return Some(system_app);
        }
        if let Ok(home) = std::env::var("HOME") {
            let user_app = PathBuf::from(home).join("Applications/Antigravity.app");
            if user_app.is_dir() {
                return Some(user_app);
            }
        }
    }
    find_binary_on_system("agy")
}

#[tauri::command]
pub(crate) fn detect_native_agent_tools() -> Vec<NativeAgentToolStatus> {
    let tools = [
        AgentNativeToolKind::Codex,
        AgentNativeToolKind::ClaudeCode,
        AgentNativeToolKind::Antigravity,
        AgentNativeToolKind::Opencode,
    ];

    #[cfg(feature = "mac-app-store")]
    {
        tools
            .into_iter()
            .map(|id| {
                let (display_name, binary_name, _) = tool_metadata(id);
                NativeAgentToolStatus {
                    id,
                    display_name: display_name.into(),
                    binary_name: binary_name.into(),
                    available: false,
                    launch_supported: false,
                    resolved_path: None,
                    launch_mode: "copy_only".into(),
                }
            })
            .collect()
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        tools
            .into_iter()
            .map(|id| {
                let (display_name, binary_name, mode) = tool_metadata(id);
                let resolved = if id == AgentNativeToolKind::Antigravity {
                    find_antigravity_app()
                } else {
                    find_binary_on_system(binary_name)
                };
                let available = resolved.is_some();
                NativeAgentToolStatus {
                    id,
                    display_name: display_name.into(),
                    binary_name: binary_name.into(),
                    available,
                    launch_supported: available,
                    resolved_path: resolved.map(|p| p.to_string_lossy().into_owned()),
                    launch_mode: if available {
                        mode.into()
                    } else {
                        "copy_only".into()
                    },
                }
            })
            .collect()
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
#[allow(clippy::too_many_lines)]
pub(crate) async fn launch_native_agent_tool(
    input: LaunchNativeToolInput,
    state: tauri::State<'_, crate::AppState>,
) -> Result<LaunchNativeToolResult, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (&input.tool, &input.worktree_path, state);
        Err("sandbox_restricted::Direct tool launching is unavailable in the Mac App Store edition. Copy the handoff Markdown and worktree path instead.".into())
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        super::agent_cli_driver::ensure_remote_ai_allowed(&state.store, None).await?;
        let _ = state.store.record_external_access("ai", "attempted").await;

        let trimmed = input.worktree_path.trim();
        if trimmed.is_empty() {
            return Err("invalid_input::Worktree path is required.".into());
        }
        let worktree = Path::new(trimmed);
        if !worktree.is_dir() {
            return Err(
                "invalid_input::The selected worktree directory does not exist on this device."
                    .into(),
            );
        }
        let (display_name, binary_name, _) = tool_metadata(input.tool);

        if input.tool == AgentNativeToolKind::Antigravity {
            #[cfg(target_os = "macos")]
            {
                if find_antigravity_app()
                    .as_ref()
                    .is_some_and(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
                {
                    std::process::Command::new("open")
                        .arg("-a")
                        .arg("Antigravity")
                        .arg(worktree)
                        .spawn()
                        .map_err(|_| format!("launch_failed::Could not open {display_name}."))?;
                    return Ok(LaunchNativeToolResult {
                        launched: true,
                        tool: input.tool,
                        launched_at: Utc::now().to_rfc3339(),
                        launch_mode: "app".into(),
                        message: format!("Opened {display_name} at {}", worktree.display()),
                    });
                }
            }
            if let Some(bin) = find_binary_on_system("agy") {
                let mut cmd = std::process::Command::new(bin);
                crate::terminal::shell::strip_leaked_launcher_env_std(&mut cmd);
                cmd.arg(worktree)
                    .spawn()
                    .map_err(|_| format!("launch_failed::Could not launch {display_name}."))?;
                return Ok(LaunchNativeToolResult {
                    launched: true,
                    tool: input.tool,
                    launched_at: Utc::now().to_rfc3339(),
                    launch_mode: "app".into(),
                    message: format!("Opened {display_name} at {}", worktree.display()),
                });
            }
            return Err(format!(
                "tool_not_found::{display_name} was not found on this device. Copy the worktree path and handoff Markdown instead."
            ));
        }

        let Some(bin) = find_binary_on_system(binary_name) else {
            return Err(format!(
                "tool_not_found::{display_name} ({binary_name}) was not found in PATH. Copy the worktree path and handoff Markdown instead."
            ));
        };
        #[cfg(target_os = "macos")]
        {
            // Open native macOS Terminal at worktree using argv + `quoted form of` (zero string interpolation).
            const SCRIPT: &str = concat!(
                "on run argv\n",
                "set cmd to \"cd \" & quoted form of (item 1 of argv) & \" && \" & quoted form of (item 2 of argv)\n",
                "tell application \"Terminal\" to do script cmd\n",
                "end run"
            );
            std::process::Command::new("osascript")
                .arg("-e")
                .arg(SCRIPT)
                .arg("--")
                .arg(trimmed)
                .arg(&bin)
                .spawn()
                .map_err(|_| {
                    format!("launch_failed::Could not launch {display_name} in Terminal.")
                })?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut cmd = std::process::Command::new(&bin);
            crate::terminal::shell::strip_leaked_launcher_env_std(&mut cmd);
            cmd.current_dir(worktree)
                .spawn()
                .map_err(|_| format!("launch_failed::Could not launch {display_name}."))?;
        }
        Ok(LaunchNativeToolResult {
            launched: true,
            tool: input.tool,
            launched_at: Utc::now().to_rfc3339(),
            launch_mode: "terminal".into(),
            message: format!("Launched {display_name} in {}", worktree.display()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_all_four_native_tools_deterministically() {
        let list = detect_native_agent_tools();
        assert_eq!(list.len(), 4);
        assert_eq!(list[0].id, AgentNativeToolKind::Codex);
        assert_eq!(list[1].id, AgentNativeToolKind::ClaudeCode);
        assert_eq!(list[2].id, AgentNativeToolKind::Antigravity);
        assert_eq!(list[3].id, AgentNativeToolKind::Opencode);
    }
}
