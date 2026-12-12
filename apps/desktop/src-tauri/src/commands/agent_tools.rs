//! Native coding agent tool discovery and safe external launch commands.

#[cfg(not(feature = "mac-app-store"))]
use chrono::Utc;
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "mac-app-store"))]
use std::collections::HashMap;
#[cfg(all(unix, not(feature = "mac-app-store")))]
use std::os::unix::fs::PermissionsExt;
#[cfg(not(feature = "mac-app-store"))]
use std::path::{Path, PathBuf};
#[cfg(all(unix, not(feature = "mac-app-store")))]
use std::process::Stdio;
#[cfg(not(feature = "mac-app-store"))]
use std::sync::{Mutex, OnceLock};
#[cfg(not(feature = "mac-app-store"))]
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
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
    pub supports_dynamic_models: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeAgentModelDescriptor {
    pub id: String,
    pub display_name: String,
    pub tier: String, // "primary" | "more"
    pub effort_levels: Vec<String>,
    pub supports_fast: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeAgentModelCatalog {
    pub tool: AgentNativeToolKind,
    pub models: Vec<NativeAgentModelDescriptor>,
    pub supports_refresh: bool,
    pub source: String, // "curated" | "local_config" | "local_cache" | "cli_probe"
    pub refreshed_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListNativeAgentModelsInput {
    pub tool: AgentNativeToolKind,
    #[serde(default)]
    pub force_refresh: bool,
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
        AgentNativeToolKind::Antigravity => ("Google Antigravity", "agy", "terminal"),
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
    }
    #[cfg(unix)]
    if let Ok(home) = std::env::var("HOME") {
        let home_path = PathBuf::from(home);
        for directory in [
            ".local/bin",
            ".claude/local",
            ".cargo/bin",
            ".npm-global/bin",
            ".opencode/bin",
        ] {
            candidates.push(home_path.join(directory).join(binary));
        }
    }
    candidates.into_iter().find(|path| {
        let Ok(metadata) = path.metadata() else {
            return false;
        };
        #[cfg(unix)]
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
        metadata.is_file()
    })
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn resolve_native_tool_binary(tool: AgentNativeToolKind) -> Option<PathBuf> {
    let (_, binary_name, _) = tool_metadata(tool);
    find_binary_on_system(binary_name)
}

fn tool_supports_dynamic_models(tool: AgentNativeToolKind) -> bool {
    matches!(
        tool,
        AgentNativeToolKind::Codex
            | AgentNativeToolKind::Antigravity
            | AgentNativeToolKind::Opencode
    )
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
                    supports_dynamic_models: tool_supports_dynamic_models(id),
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
                let resolved = resolve_native_tool_binary(id);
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
                    supports_dynamic_models: tool_supports_dynamic_models(id),
                }
            })
            .collect()
    }
}

fn make_model_descriptor(
    id: &str,
    display_name: &str,
    tier: &str,
    efforts: &[&str],
    supports_fast: bool,
) -> NativeAgentModelDescriptor {
    NativeAgentModelDescriptor {
        id: id.into(),
        display_name: display_name.into(),
        tier: tier.into(),
        effort_levels: efforts.iter().map(|s| (*s).into()).collect(),
        supports_fast,
    }
}

#[allow(clippy::too_many_lines)]
pub(crate) fn curated_models_for_tool(
    tool: AgentNativeToolKind,
) -> Vec<NativeAgentModelDescriptor> {
    match tool {
        AgentNativeToolKind::Codex => vec![
            make_model_descriptor(
                "gpt-5.4",
                "GPT-5.4",
                "primary",
                &["minimal", "low", "medium", "high", "xhigh"],
                true,
            ),
            make_model_descriptor(
                "gpt-5.4-mini",
                "GPT-5.4 Mini",
                "primary",
                &["low", "medium", "high"],
                true,
            ),
            make_model_descriptor(
                "o4-mini",
                "o4-mini",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor("o3", "o3", "primary", &["low", "medium", "high"], false),
            make_model_descriptor(
                "gpt-5.3-codex",
                "GPT-5.3 Codex",
                "more",
                &["minimal", "low", "medium", "high", "xhigh"],
                true,
            ),
            make_model_descriptor(
                "gpt-5.2-codex",
                "GPT-5.2 Codex",
                "more",
                &["low", "medium", "high", "xhigh"],
                false,
            ),
            make_model_descriptor("gpt-4.1", "GPT-4.1", "more", &[], false),
            make_model_descriptor(
                "codex-mini-latest",
                "Codex Mini",
                "more",
                &["low", "medium", "high"],
                false,
            ),
        ],
        AgentNativeToolKind::ClaudeCode => vec![
            make_model_descriptor(
                "opus",
                "Opus",
                "primary",
                &["low", "medium", "high", "max"],
                true,
            ),
            make_model_descriptor(
                "sonnet",
                "Sonnet",
                "primary",
                &["low", "medium", "high", "max"],
                true,
            ),
            make_model_descriptor(
                "haiku",
                "Haiku",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "claude-opus-4-6",
                "Claude Opus 4.6",
                "more",
                &["low", "medium", "high", "max"],
                true,
            ),
            make_model_descriptor(
                "claude-sonnet-4-6",
                "Claude Sonnet 4.6",
                "more",
                &["low", "medium", "high", "max"],
                true,
            ),
            make_model_descriptor(
                "claude-haiku-4-5",
                "Claude Haiku 4.5",
                "more",
                &["low", "medium", "high"],
                false,
            ),
        ],
        AgentNativeToolKind::Antigravity => vec![
            make_model_descriptor(
                "gemini-4-neon",
                "Gemini 4 Neon",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "gemini-4-carbon",
                "Gemini 4 Carbon",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "gemini-4-hydrogen",
                "Gemini 4 Hydrogen",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "gemini-3.1-pro",
                "Gemini 3.1 Pro",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "gemini-3-flash",
                "Gemini 3 Flash",
                "primary",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "claude-opus-4-6",
                "Claude Opus 4.6",
                "more",
                &["low", "medium", "high"],
                false,
            ),
            make_model_descriptor(
                "claude-sonnet-4-6",
                "Claude Sonnet 4.6",
                "more",
                &["low", "medium", "high"],
                false,
            ),
        ],
        AgentNativeToolKind::Opencode => vec![
            make_model_descriptor(
                "anthropic/claude-sonnet-4-6",
                "anthropic/claude-sonnet-4-6",
                "primary",
                &[],
                false,
            ),
            make_model_descriptor("openai/gpt-5.4", "openai/gpt-5.4", "primary", &[], false),
            make_model_descriptor(
                "google/gemini-3.1-pro",
                "google/gemini-3.1-pro",
                "primary",
                &[],
                false,
            ),
            make_model_descriptor(
                "anthropic/claude-opus-4-6",
                "anthropic/claude-opus-4-6",
                "primary",
                &[],
                false,
            ),
        ],
    }
}

#[cfg(not(feature = "mac-app-store"))]
const MODEL_CATALOG_CACHE_TTL: Duration = Duration::from_mins(5);

#[cfg(not(feature = "mac-app-store"))]
static MODEL_CATALOG_CACHE: OnceLock<
    Mutex<HashMap<AgentNativeToolKind, (Instant, NativeAgentModelCatalog)>>,
> = OnceLock::new();

#[cfg(not(feature = "mac-app-store"))]
fn is_safe_discovered_model_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-' | '/' | '@'))
}

#[cfg(not(feature = "mac-app-store"))]
fn codex_model_directory() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))
}

// Cache membership is a discovery hint, never proof of account entitlement.
#[cfg(not(feature = "mac-app-store"))]
fn cached_codex_models(path: &Path) -> Option<Vec<NativeAgentModelDescriptor>> {
    use std::io::Read;
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if u64::try_from(bytes.len()).ok()? > MAX_BYTES {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for model in data["models"].as_array()?.iter().take(256) {
        let Some(id) = model["slug"].as_str() else {
            continue;
        };
        if model["visibility"] != "list"
            || !is_safe_discovered_model_id(id)
            || id.trim() != id
            || !seen.insert(id.to_ascii_lowercase())
        {
            continue;
        }
        let efforts: Vec<_> = model["supported_reasoning_levels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["effort"].as_str())
            .filter(|effort| {
                matches!(
                    *effort,
                    "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
                )
            })
            .collect();
        let fast = model["additional_speed_tiers"]
            .as_array()
            .is_some_and(|tiers| tiers.iter().any(|tier| tier == "fast"));
        let tier = if models.len() < 5 { "primary" } else { "more" };
        models.push(make_model_descriptor(id, id, tier, &efforts, fast));
    }
    (!models.is_empty()).then_some(models)
}

#[cfg(not(feature = "mac-app-store"))]
fn read_codex_configured_model() -> Option<String> {
    let path = codex_model_directory()?.join("config.toml");
    let text = std::fs::read_to_string(path).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("model") {
            let rest = rest.trim_start();
            if let Some(val) = rest.strip_prefix('=') {
                let candidate = val
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .trim_matches('"')
                    .trim_matches('\'');
                if is_safe_discovered_model_id(candidate) {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    None
}

#[cfg(not(feature = "mac-app-store"))]
fn read_claude_configured_model() -> Option<String> {
    let home = std::env::var("HOME").ok()?;
    let path = PathBuf::from(home).join(".claude/settings.json");
    let text = std::fs::read_to_string(path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let candidate = json.get("model")?.as_str()?.trim();
    is_safe_discovered_model_id(candidate).then(|| candidate.to_string())
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
const MAX_CLI_MODEL_STDOUT_BYTES: u64 = 1_048_576;

#[cfg(all(unix, not(feature = "mac-app-store")))]
async fn run_bounded_cli_stdout(binary: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    use tokio::io::AsyncReadExt;

    let mut std_cmd = std::process::Command::new(binary);
    crate::terminal::shell::strip_leaked_launcher_env_std(&mut std_cmd);
    if let Some(path_env) = resolved_shell_path_env() {
        std_cmd.env("PATH", path_env);
    }
    std_cmd
        .args(args)
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;

    let read_future = async {
        let mut reader = stdout.take(MAX_CLI_MODEL_STDOUT_BYTES);
        let mut bytes = Vec::new();
        let read_res = reader.read_to_end(&mut bytes).await;
        let status = child.wait().await;
        match (read_res, status) {
            (Ok(_), Ok(s)) if s.success() => Some(String::from_utf8_lossy(&bytes).into_owned()),
            _ => None,
        }
    };

    if let Ok(result) = tokio::time::timeout(timeout, read_future).await {
        result
    } else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        None
    }
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
async fn probe_opencode_models() -> Option<Vec<NativeAgentModelDescriptor>> {
    let bin = tokio::task::spawn_blocking(|| find_binary_on_system("opencode"))
        .await
        .ok()??;
    let output = run_bounded_cli_stdout(&bin, &["models"], Duration::from_secs(3)).await?;
    let mut seen = std::collections::HashSet::new();
    let mut parsed = Vec::new();
    for line in output.lines() {
        let token = line.split_whitespace().next().unwrap_or("").trim();
        if token.contains('/')
            && is_safe_discovered_model_id(token)
            && seen.insert(token.to_string())
        {
            let tier = if parsed.len() < 5 { "primary" } else { "more" };
            parsed.push(make_model_descriptor(token, token, tier, &[], false));
            if parsed.len() >= 120 {
                break;
            }
        }
    }
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

#[cfg(not(feature = "mac-app-store"))]
async fn build_fresh_model_catalog(tool: AgentNativeToolKind) -> NativeAgentModelCatalog {
    let mut models = curated_models_for_tool(tool);
    let mut source = "curated";

    match tool {
        AgentNativeToolKind::Codex => {
            if let Ok(Some(local)) = tokio::task::spawn_blocking(|| {
                cached_codex_models(&codex_model_directory()?.join("models_cache.json"))
            })
            .await
            {
                source = "local_cache";
                models = local;
            } else if let Some(configured) =
                tokio::task::spawn_blocking(read_codex_configured_model)
                    .await
                    .ok()
                    .flatten()
            {
                source = "local_config";
                if !models
                    .iter()
                    .any(|m| m.id.eq_ignore_ascii_case(&configured))
                {
                    models.insert(
                        0,
                        make_model_descriptor(
                            &configured,
                            &configured,
                            "primary",
                            &["minimal", "low", "medium", "high", "xhigh"],
                            true,
                        ),
                    );
                }
            }
        }
        AgentNativeToolKind::ClaudeCode => {
            if let Some(configured) = tokio::task::spawn_blocking(read_claude_configured_model)
                .await
                .ok()
                .flatten()
            {
                source = "local_config";
                if !models
                    .iter()
                    .any(|m| m.id.eq_ignore_ascii_case(&configured))
                {
                    models.insert(
                        0,
                        make_model_descriptor(
                            &configured,
                            &configured,
                            "primary",
                            &["low", "medium", "high", "max"],
                            true,
                        ),
                    );
                }
            }
        }
        AgentNativeToolKind::Opencode =>
        {
            #[cfg(unix)]
            if let Some(probed) = probe_opencode_models().await {
                models = probed;
                source = "cli_probe";
            }
        }
        AgentNativeToolKind::Antigravity => {
            // Antigravity currently exposes curated models; refresh invalidates cache cleanly.
        }
    }

    NativeAgentModelCatalog {
        tool,
        models,
        supports_refresh: tool_supports_dynamic_models(tool),
        source: source.into(),
        refreshed_at: Utc::now().to_rfc3339(),
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn list_native_agent_models(
    input: ListNativeAgentModelsInput,
) -> NativeAgentModelCatalog {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = input.force_refresh;
        NativeAgentModelCatalog {
            tool: input.tool,
            models: curated_models_for_tool(input.tool),
            supports_refresh: tool_supports_dynamic_models(input.tool),
            source: "curated".into(),
            refreshed_at: String::new(),
        }
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        let cache = MODEL_CATALOG_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if !input.force_refresh
            && let Ok(guard) = cache.lock()
            && let Some((cached_at, catalog)) = guard.get(&input.tool)
            && cached_at.elapsed() < MODEL_CATALOG_CACHE_TTL
        {
            return catalog.clone();
        }
        let fresh = build_fresh_model_catalog(input.tool).await;
        if let Ok(mut guard) = cache.lock() {
            guard.insert(input.tool, (Instant::now(), fresh.clone()));
        }
        fresh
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

        let Some(bin) = resolve_native_tool_binary(input.tool) else {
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

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn codex_cache_uses_visible_models_and_discovered_capabilities_only() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("models_cache.json");
        assert!(cached_codex_models(&file).is_none());
        std::fs::write(
            &file,
            r#"{"models":[
            {"slug":"hidden","visibility":"hide"},
            {"slug":"-flag","visibility":"list"},
            {"slug":"valid","visibility":"list","additional_speed_tiers":["fast"],
              "supported_reasoning_levels":[{"effort":"high"},{"effort":"invalid"}]},
            {"slug":"VALID","visibility":"list"}
        ]}"#,
        )
        .unwrap();
        let models = cached_codex_models(&file).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].effort_levels, ["high"]);
        assert!(models[0].supports_fast);
        std::fs::write(&file, "{").unwrap();
        assert!(cached_codex_models(&file).is_none());
    }

    #[test]
    fn curated_model_catalog_covers_all_four_engines() {
        for tool in [
            AgentNativeToolKind::Codex,
            AgentNativeToolKind::ClaudeCode,
            AgentNativeToolKind::Antigravity,
            AgentNativeToolKind::Opencode,
        ] {
            let models = curated_models_for_tool(tool);
            assert!(!models.is_empty(), "expected curated models for {tool:?}");
            assert!(
                models.iter().any(|m| m.tier == "primary"),
                "expected primary models for {tool:?}"
            );
        }
    }
}
