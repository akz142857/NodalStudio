//! Isolated Chromium-family browser discovery, process management, and loopback port probing.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_imports, unused_variables, clippy::unused_async)
)]

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};

const MAX_PORTS_PER_PROBE: usize = 32;
const PORT_PROBE_TIMEOUT: Duration = Duration::from_millis(250);
const CHROME_READY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BrowserProfileMode {
    #[default]
    Ephemeral,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DetectedBrowserBinary {
    pub name: String,
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortProbeResult {
    pub port: u16,
    pub alive: bool,
}

/// Probes up to 32 loopback TCP ports (`127.0.0.1:<port>`) with a 250ms timeout.
pub(crate) async fn probe_local_ports(ports: &[u16]) -> Vec<PortProbeResult> {
    let mut unique: Vec<u16> = Vec::new();
    for &port in ports {
        if port > 0 && !unique.contains(&port) {
            unique.push(port);
            if unique.len() >= MAX_PORTS_PER_PROBE {
                break;
            }
        }
    }

    let mut handles = Vec::with_capacity(unique.len());
    for port in unique {
        handles.push(tokio::spawn(async move {
            let alive =
                tokio::time::timeout(PORT_PROBE_TIMEOUT, TcpStream::connect(("127.0.0.1", port)))
                    .await
                    .is_ok_and(|res| res.is_ok());
            PortProbeResult { port, alive }
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        if let Ok(item) = handle.await {
            out.push(item);
        }
    }
    out
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) struct ManagedChromeProcess {
    child: Child,
    pub debug_port: u16,
    pub browser_name: String,
    pub profile_mode: BrowserProfileMode,
    ephemeral_dir: Option<PathBuf>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl ManagedChromeProcess {
    pub(crate) fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub(crate) async fn stop_and_cleanup(&mut self) {
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
        if let Some(dir) = self.ephemeral_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    pub(crate) fn force_cleanup_sync(&mut self) {
        let _ = self.child.start_kill();
        if let Some(dir) = self.ephemeral_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
fn candidate_binaries() -> Vec<(&'static str, &'static str, PathBuf)> {
    #[cfg(target_os = "macos")]
    {
        let mut items = vec![
            (
                "Google Chrome",
                "chrome",
                PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            ),
            (
                "Google Chrome Canary",
                "chrome_canary",
                PathBuf::from(
                    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
                ),
            ),
            (
                "Microsoft Edge",
                "edge",
                PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            ),
            (
                "Brave Browser",
                "brave",
                PathBuf::from("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
            ),
            (
                "Chromium",
                "chromium",
                PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
            ),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let user_apps = PathBuf::from(home).join("Applications");
            items.push((
                "Google Chrome",
                "chrome",
                user_apps.join("Google Chrome.app/Contents/MacOS/Google Chrome"),
            ));
        }
        items
    }

    #[cfg(target_os = "windows")]
    {
        let mut items = Vec::new();
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                let root = PathBuf::from(base);
                items.push((
                    "Google Chrome",
                    "chrome",
                    root.join("Google\\Chrome\\Application\\chrome.exe"),
                ));
                items.push((
                    "Microsoft Edge",
                    "edge",
                    root.join("Microsoft\\Edge\\Application\\msedge.exe"),
                ));
                items.push((
                    "Brave Browser",
                    "brave",
                    root.join("BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
                ));
                items.push((
                    "Chromium",
                    "chromium",
                    root.join("Chromium\\Application\\chrome.exe"),
                ));
            }
        }
        items
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        vec![
            (
                "Google Chrome",
                "chrome",
                PathBuf::from("/usr/bin/google-chrome"),
            ),
            (
                "Google Chrome",
                "chrome",
                PathBuf::from("/usr/bin/google-chrome-stable"),
            ),
            ("Chromium", "chromium", PathBuf::from("/usr/bin/chromium")),
            (
                "Chromium",
                "chromium",
                PathBuf::from("/usr/bin/chromium-browser"),
            ),
            (
                "Microsoft Edge",
                "edge",
                PathBuf::from("/usr/bin/microsoft-edge"),
            ),
            (
                "Brave Browser",
                "brave",
                PathBuf::from("/usr/bin/brave-browser"),
            ),
        ]
    }
}

/// Detects installed Chromium-family browsers, putting a valid user-configured path first.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn detect_chromium_binaries(
    custom_override: Option<&str>,
) -> Vec<DetectedBrowserBinary> {
    let mut found = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();

    if let Some(raw) = custom_override.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw);
        if path.is_file() {
            let normalized = path.to_string_lossy().to_string();
            seen_paths.insert(normalized.clone());
            found.push(DetectedBrowserBinary {
                name: "Custom Chromium".to_string(),
                path: normalized,
                kind: "custom".to_string(),
            });
        }
    }

    for (name, kind, path) in candidate_binaries() {
        if path.is_file() {
            let normalized = path.to_string_lossy().to_string();
            if seen_paths.insert(normalized.clone()) {
                found.push(DetectedBrowserBinary {
                    name: name.to_string(),
                    path: normalized,
                    kind: kind.to_string(),
                });
            }
        }
    }

    found
}

/// Computes a safe, isolated Chromium `--user-data-dir` path inside `NodalStudio`'s cache directory.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn resolve_isolated_profile_dir(
    cache_dir: &Path,
    mode: BrowserProfileMode,
    repo_key: Option<&str>,
) -> Result<(PathBuf, Option<PathBuf>), String> {
    let base = cache_dir.join("browser-bridge").join("profiles");
    std::fs::create_dir_all(&base)
        .map_err(|e| format!("browser_profile_dir::Failed to create browser profile dir: {e}"))?;
    match mode {
        BrowserProfileMode::Ephemeral => {
            let dir = base.join(format!("ephemeral-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!("browser_profile_dir::Failed to create ephemeral profile dir: {e}")
            })?;
            Ok((dir.clone(), Some(dir)))
        }
        BrowserProfileMode::Project => {
            let key = repo_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            let mut hasher = Sha256::new();
            hasher.update(key.as_bytes());
            let hash = hex::encode(hasher.finalize());
            let short = &hash[..16];
            let dir = base.join(format!("project-{short}"));
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!("browser_profile_dir::Failed to create project profile dir: {e}")
            })?;
            Ok((dir, None))
        }
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn pick_ephemeral_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("browser_port::Failed to bind ephemeral loopback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("browser_port::Failed to inspect ephemeral port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn validate_cdp_version_payload(val: &serde_json::Value, port: u16) -> Option<String> {
    let browser = val
        .get("Browser")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let ws_url = val
        .get("webSocketDebuggerUrl")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)?;
    let parsed = reqwest::Url::parse(ws_url).ok()?;
    if parsed.scheme() != "ws" || parsed.port() != Some(port) {
        return None;
    }
    let host = parsed.host_str()?;
    if !super::url_policy::is_loopback_host(host) {
        return None;
    }
    Some(browser.to_string())
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn wait_for_cdp_endpoint(port: u16) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .no_proxy()
        .build()
        .map_err(|e| format!("browser_http::Failed to build loopback HTTP client: {e}"))?;
    let url = format!("http://127.0.0.1:{port}/json/version");
    let deadline = tokio::time::Instant::now() + CHROME_READY_TIMEOUT;
    loop {
        if let Ok(resp) = client.get(&url).send().await
            && resp.status().is_success()
            && let Ok(val) = resp.json::<serde_json::Value>().await
            && let Some(browser) = validate_cdp_version_payload(&val, port)
        {
            return Ok(browser);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "browser_cdp_timeout::No Chrome DevTools endpoint responded on 127.0.0.1:{port} within {}s.",
                CHROME_READY_TIMEOUT.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Keeps at most `max_files` newest PNG screenshots in `screenshot_dir` to bound disk usage.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn prune_old_screenshots(screenshot_dir: &Path, max_files: usize) {
    let Ok(entries) = std::fs::read_dir(screenshot_dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("png") {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();
    if files.len() <= max_files {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, stale) in files.into_iter().skip(max_files) {
        let _ = std::fs::remove_file(stale);
    }
}

/// Spawns an isolated Chromium-family browser process bound strictly to loopback `127.0.0.1`.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn launch_isolated_chrome(
    cache_dir: &Path,
    binary: &DetectedBrowserBinary,
    mode: BrowserProfileMode,
    repo_key: Option<&str>,
    initial_url: Option<&str>,
) -> Result<ManagedChromeProcess, String> {
    let debug_port = pick_ephemeral_loopback_port().await?;
    let (profile_dir, ephemeral_dir) = resolve_isolated_profile_dir(cache_dir, mode, repo_key)?;

    let mut cmd = Command::new(&binary.path);
    cmd.arg(format!("--remote-debugging-port={debug_port}"))
        .arg("--remote-debugging-address=127.0.0.1")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-default-apps")
        .arg("--disable-sync")
        .arg("--new-window")
        .arg(initial_url.unwrap_or("about:blank"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        if let Some(dir) = &ephemeral_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        format!(
            "browser_spawn_failed::Failed to launch {} ({}): {e}",
            binary.name, binary.path
        )
    })?;

    if let Err(err) = wait_for_cdp_endpoint(debug_port).await {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        if let Some(dir) = &ephemeral_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        return Err(err);
    }

    Ok(ManagedChromeProcess {
        child,
        debug_port,
        browser_name: binary.name.clone(),
        profile_mode: mode,
        ephemeral_dir,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn probes_live_and_closed_loopback_ports() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let open_port = listener.local_addr().unwrap().port();
        let closed_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let results = probe_local_ports(&[open_port, closed_port, open_port]).await;
        assert_eq!(results.len(), 2);
        let open_res = results.iter().find(|r| r.port == open_port).unwrap();
        let closed_res = results.iter().find(|r| r.port == closed_port).unwrap();
        assert!(open_res.alive);
        assert!(!closed_res.alive);
    }

    #[test]
    fn isolates_ephemeral_and_project_profile_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let (eph_dir, eph_cleanup) =
            resolve_isolated_profile_dir(tmp.path(), BrowserProfileMode::Ephemeral, Some("repo"))
                .unwrap();
        assert!(eph_dir.is_dir());
        assert_eq!(eph_cleanup, Some(eph_dir));

        let (proj_a, proj_cleanup_a) = resolve_isolated_profile_dir(
            tmp.path(),
            BrowserProfileMode::Project,
            Some("github:owner/repo"),
        )
        .unwrap();
        let (proj_b, _) = resolve_isolated_profile_dir(
            tmp.path(),
            BrowserProfileMode::Project,
            Some("github:owner/repo"),
        )
        .unwrap();
        assert_eq!(proj_a, proj_b);
        assert!(proj_cleanup_a.is_none());
        // Path traversal input must still hash into a safe child directory under cache_dir.
        let (evil_proj, _) = resolve_isolated_profile_dir(
            tmp.path(),
            BrowserProfileMode::Project,
            Some("../../etc/passwd"),
        )
        .unwrap();
        assert!(evil_proj.starts_with(tmp.path()));
    }

    #[test]
    fn validates_cdp_version_payload_and_prunes_old_screenshots() {
        let valid = serde_json::json!({
            "Browser": "Chrome/136.0.0.0",
            "webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/abc"
        });
        assert_eq!(
            validate_cdp_version_payload(&valid, 9222).as_deref(),
            Some("Chrome/136.0.0.0")
        );
        // Wrong port or non-CDP JSON must be rejected.
        assert!(validate_cdp_version_payload(&valid, 9333).is_none());
        assert!(validate_cdp_version_payload(&serde_json::json!({ "ok": true }), 9222).is_none());

        let tmp = tempfile::tempdir().unwrap();
        for idx in 0..5 {
            std::fs::write(tmp.path().join(format!("shot-{idx}.png")), b"png").unwrap();
        }
        prune_old_screenshots(tmp.path(), 2);
        let remaining = std::fs::read_dir(tmp.path()).unwrap().count();
        assert_eq!(remaining, 2);
    }
}
