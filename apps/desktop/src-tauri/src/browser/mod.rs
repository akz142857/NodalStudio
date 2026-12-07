//! Local Dev Preview & Chrome CDP Bridge state, Tauri commands, and lifecycle management.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_imports, unused_variables, clippy::unused_async)
)]

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) mod cdp_client;
pub(crate) mod chrome_launcher;
pub(crate) mod url_policy;
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) mod ws_client;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{Manager, State};
use tokio::sync::Mutex;

#[cfg(any(test, not(feature = "mac-app-store")))]
use self::cdp_client::{
    BrowserDiagnosticsResult, BrowserPageInfo, BrowserPickedElement, BrowserScreenshotResult,
    CdpClient,
};
use self::chrome_launcher::{
    BrowserProfileMode, DetectedBrowserBinary, PortProbeResult, probe_local_ports,
};
#[cfg(any(test, not(feature = "mac-app-store")))]
use self::chrome_launcher::{
    ManagedChromeProcess, detect_chromium_binaries, launch_isolated_chrome, wait_for_cdp_endpoint,
};
use self::url_policy::normalize_allowed_origin;
#[cfg(any(test, not(feature = "mac-app-store")))]
use self::url_policy::validate_and_normalize_url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BrowserMcpMode {
    #[default]
    ObserveOnly,
    Interactive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserBridgeStatus {
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    pub state: String, // "disconnected" | "running_isolated" | "attached"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debug_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_mode: Option<BrowserProfileMode>,
    pub allowed_origins: Vec<String>,
    pub detected_binaries: Vec<DetectedBrowserBinary>,
    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub pages: Vec<BrowserPageInfo>,
    #[cfg(all(feature = "mac-app-store", not(test)))]
    pub pages: Vec<serde_json::Value>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Default)]
struct BrowserBridgeInner {
    managed: Option<ManagedChromeProcess>,
    attached_port: Option<u16>,
    attached_browser_name: Option<String>,
    cdp: Option<Arc<CdpClient>>,
    extra_allowed_origins: Vec<String>,
}

#[cfg(all(feature = "mac-app-store", not(test)))]
#[derive(Default)]
struct BrowserBridgeInner {
    extra_allowed_origins: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct BrowserBridgeState {
    cache_dir: PathBuf,
    inner: Arc<Mutex<BrowserBridgeInner>>,
    lifecycle_lock: Arc<Mutex<()>>,
}

impl BrowserBridgeState {
    pub(crate) fn new(cache_dir: &Path) -> Self {
        Self {
            cache_dir: cache_dir.to_path_buf(),
            inner: Arc::new(Mutex::new(BrowserBridgeInner::default())),
            lifecycle_lock: Arc::new(Mutex::new(())),
        }
    }

    pub(crate) fn screenshot_dir(&self) -> PathBuf {
        self.cache_dir.join("browser-bridge").join("screenshots")
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) async fn get_active_cdp_context(
        &self,
    ) -> Result<(Arc<CdpClient>, Vec<String>, PathBuf), String> {
        let mut guard = self.inner.lock().await;
        if let Some(managed) = guard.managed.as_mut()
            && !managed.is_alive()
        {
            managed.stop_and_cleanup().await;
            guard.managed = None;
            if let Some(cdp) = guard.cdp.take() {
                cdp.close_all().await;
            }
        }
        let Some(cdp) = guard.cdp.clone() else {
            return Err(
                "browser_not_running::Preview Chrome bridge is not running. Launch Preview Chrome or attach a local debugging port first.".into(),
            );
        };
        let origins = guard.extra_allowed_origins.clone();
        drop(guard);
        Ok((cdp, origins, self.screenshot_dir()))
    }

    /// Returns the active CDP context, or transparently launches an isolated Preview Chrome
    /// instance on demand when `initial_url` is supplied (used for zero-setup Agent MCP calls).
    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) async fn ensure_active_cdp_context(
        &self,
        initial_url: Option<&str>,
        profile_mode: BrowserProfileMode,
        repo_key: Option<&str>,
        binary_path: Option<&str>,
    ) -> Result<(Arc<CdpClient>, Vec<String>, PathBuf, bool), String> {
        if let Ok((cdp, origins, dir)) = self.get_active_cdp_context().await {
            return Ok((cdp, origins, dir, false));
        }

        let lifecycle_guard = self.lifecycle_lock.lock().await;
        if let Ok((cdp, origins, dir)) = self.get_active_cdp_context().await {
            drop(lifecycle_guard);
            return Ok((cdp, origins, dir, false));
        }

        let allowed_origins = self.inner.lock().await.extra_allowed_origins.clone();
        let validated_url = match initial_url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(validate_and_normalize_url(raw, &allowed_origins)?),
            None => None,
        };
        let binaries = detect_chromium_binaries(binary_path);
        let binary = binaries.first().cloned().ok_or_else(|| {
            "browser_not_found::No installed Chrome, Edge, Brave, or Chromium binary was detected."
                .to_string()
        })?;
        let proc = launch_isolated_chrome(
            &self.cache_dir,
            &binary,
            profile_mode,
            repo_key,
            validated_url.as_deref(),
        )
        .await?;
        let cdp = Arc::new(CdpClient::new(proc.debug_port)?);
        cdp.attach_allowed_pages(&allowed_origins).await;
        {
            let mut guard = self.inner.lock().await;
            guard.managed = Some(proc);
            guard.cdp = Some(Arc::clone(&cdp));
        }
        drop(lifecycle_guard);

        if validated_url.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            cdp.attach_allowed_pages(&allowed_origins).await;
        }
        Ok((cdp, allowed_origins, self.screenshot_dir(), true))
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) async fn status_snapshot(
        &self,
        custom_binary_override: Option<&str>,
    ) -> BrowserBridgeStatus {
        let detected_binaries = detect_chromium_binaries(custom_binary_override);
        let (state_str, debug_port, browser_name, profile_mode, allowed_origins, cdp_opt) = {
            let mut guard = self.inner.lock().await;
            if let Some(managed) = guard.managed.as_mut()
                && !managed.is_alive()
            {
                managed.stop_and_cleanup().await;
                guard.managed = None;
                if let Some(cdp) = guard.cdp.take() {
                    cdp.close_all().await;
                }
            }
            if let Some(managed) = guard.managed.as_ref() {
                (
                    "running_isolated".to_string(),
                    Some(managed.debug_port),
                    Some(managed.browser_name.clone()),
                    Some(managed.profile_mode),
                    guard.extra_allowed_origins.clone(),
                    guard.cdp.clone(),
                )
            } else if let Some(port) = guard.attached_port {
                (
                    "attached".to_string(),
                    Some(port),
                    guard.attached_browser_name.clone(),
                    None,
                    guard.extra_allowed_origins.clone(),
                    guard.cdp.clone(),
                )
            } else {
                (
                    "disconnected".to_string(),
                    None,
                    None,
                    None,
                    guard.extra_allowed_origins.clone(),
                    None,
                )
            }
        };

        let mut pages = Vec::new();
        let mut final_state = state_str;
        let mut final_port = debug_port;
        let mut final_name = browser_name;
        if let Some(cdp) = cdp_opt {
            match cdp.list_pages(&allowed_origins).await {
                Ok(list) => {
                    cdp.attach_allowed_pages(&allowed_origins).await;
                    pages = list;
                }
                Err(_) if final_state == "attached" => {
                    let mut guard = self.inner.lock().await;
                    guard.attached_port = None;
                    guard.attached_browser_name = None;
                    guard.cdp = None;
                    final_state = "disconnected".to_string();
                    final_port = None;
                    final_name = None;
                }
                Err(_) => {}
            }
        }

        BrowserBridgeStatus {
            supported: true,
            unsupported_reason: None,
            state: final_state,
            debug_port: final_port,
            browser_name: final_name,
            profile_mode,
            allowed_origins,
            detected_binaries,
            pages,
        }
    }

    #[cfg(all(feature = "mac-app-store", not(test)))]
    pub(crate) async fn status_snapshot(
        &self,
        _custom_binary_override: Option<&str>,
    ) -> BrowserBridgeStatus {
        let allowed_origins = self.inner.lock().await.extra_allowed_origins.clone();
        BrowserBridgeStatus {
            supported: false,
            unsupported_reason: Some(
                "Managed Chrome CDP bridge is unavailable in the Mac App Store sandboxed edition. Localhost preview links still open in your default browser."
                    .to_string(),
            ),
            state: "disconnected".to_string(),
            debug_port: None,
            browser_name: None,
            profile_mode: None,
            allowed_origins,
            detected_binaries: Vec::new(),
            pages: Vec::new(),
        }
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) async fn stop(&self) {
        let (managed, cdp) = {
            let mut guard = self.inner.lock().await;
            guard.attached_port = None;
            guard.attached_browser_name = None;
            (guard.managed.take(), guard.cdp.take())
        };
        if let Some(cdp_client) = cdp {
            cdp_client.close_all().await;
        }
        if let Some(mut proc) = managed {
            proc.stop_and_cleanup().await;
        }
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) fn cleanup_on_exit_sync(&self) {
        if let Ok(mut guard) = self.inner.try_lock() {
            guard.attached_port = None;
            guard.attached_browser_name = None;
            guard.cdp = None;
            if let Some(mut proc) = guard.managed.take() {
                proc.force_cleanup_sync();
            }
        }
    }
}

pub(crate) fn close_on_exit(app: &tauri::AppHandle) {
    #[cfg(any(test, not(feature = "mac-app-store")))]
    if let Some(state) = app.try_state::<BrowserBridgeState>() {
        state.cleanup_on_exit_sync();
    }
    #[cfg(all(feature = "mac-app-store", not(test)))]
    let _ = app;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LaunchBrowserBridgeInput {
    #[serde(default)]
    pub profile_mode: Option<BrowserProfileMode>,
    #[serde(default)]
    pub repo_key: Option<String>,
    #[serde(default)]
    pub initial_url: Option<String>,
    #[serde(default)]
    pub binary_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenBrowserBridgeUrlInput {
    pub url: String,
    #[serde(default)]
    pub profile_mode: Option<BrowserProfileMode>,
    #[serde(default)]
    pub repo_key: Option<String>,
    #[serde(default)]
    pub binary_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureScreenshotInput {
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureDiagnosticsInput {
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickElementInput {
    #[serde(default)]
    pub target_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn probe_local_preview_ports(
    ports: Vec<u16>,
) -> Result<Vec<PortProbeResult>, String> {
    Ok(probe_local_ports(&ports).await)
}

#[tauri::command]
pub(crate) async fn browser_bridge_status(
    state: State<'_, BrowserBridgeState>,
    binary_path: Option<String>,
) -> Result<BrowserBridgeStatus, String> {
    Ok(state.status_snapshot(binary_path.as_deref()).await)
}

#[tauri::command]
pub(crate) async fn browser_bridge_launch(
    state: State<'_, BrowserBridgeState>,
    input: Option<LaunchBrowserBridgeInput>,
) -> Result<BrowserBridgeStatus, String> {
    #[cfg(all(feature = "mac-app-store", not(test)))]
    {
        let _ = (state, input);
        Err("sandbox_restricted::Managed Chrome CDP bridge is unavailable in the Mac App Store edition.".into())
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    {
        let opts = input.unwrap_or(LaunchBrowserBridgeInput {
            profile_mode: None,
            repo_key: None,
            initial_url: None,
            binary_path: None,
        });
        let profile_mode = opts.profile_mode.unwrap_or_default();
        let binaries = detect_chromium_binaries(opts.binary_path.as_deref());
        let binary = binaries.first().cloned().ok_or_else(|| {
            "browser_not_found::No installed Chrome, Edge, Brave, or Chromium binary was detected. Configure a custom browser path in Settings.".to_string()
        })?;

        let allowed_origins = state.inner.lock().await.extra_allowed_origins.clone();
        let initial_url = match opts
            .initial_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => Some(validate_and_normalize_url(raw, &allowed_origins)?),
            None => None,
        };

        let lifecycle_guard = state.lifecycle_lock.lock().await;
        state.stop().await;
        let proc = launch_isolated_chrome(
            &state.cache_dir,
            &binary,
            profile_mode,
            opts.repo_key.as_deref(),
            initial_url.as_deref(),
        )
        .await?;
        let cdp = Arc::new(CdpClient::new(proc.debug_port)?);
        cdp.attach_allowed_pages(&allowed_origins).await;
        {
            let mut guard = state.inner.lock().await;
            guard.managed = Some(proc);
            guard.cdp = Some(cdp);
        }
        drop(lifecycle_guard);
        Ok(state.status_snapshot(opts.binary_path.as_deref()).await)
    }
}

#[tauri::command]
pub(crate) async fn browser_bridge_attach(
    state: State<'_, BrowserBridgeState>,
    port: u16,
) -> Result<BrowserBridgeStatus, String> {
    #[cfg(all(feature = "mac-app-store", not(test)))]
    {
        let _ = (state, port);
        Err("sandbox_restricted::Attaching a Chrome debugging port is unavailable in the Mac App Store edition.".into())
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    {
        if port == 0 {
            return Err("invalid_port::Debug port must be between 1 and 65535.".into());
        }
        let lifecycle_guard = state.lifecycle_lock.lock().await;
        let browser_name = wait_for_cdp_endpoint(port).await?;
        let cdp = Arc::new(CdpClient::new(port)?);
        let allowed_origins = state.inner.lock().await.extra_allowed_origins.clone();
        state.stop().await;
        cdp.attach_allowed_pages(&allowed_origins).await;
        {
            let mut guard = state.inner.lock().await;
            guard.attached_port = Some(port);
            guard.attached_browser_name = Some(browser_name);
            guard.cdp = Some(cdp);
        }
        drop(lifecycle_guard);
        Ok(state.status_snapshot(None).await)
    }
}

#[tauri::command]
pub(crate) async fn browser_bridge_stop(
    state: State<'_, BrowserBridgeState>,
) -> Result<BrowserBridgeStatus, String> {
    #[cfg(any(test, not(feature = "mac-app-store")))]
    {
        let _lifecycle_guard = state.lifecycle_lock.lock().await;
        state.stop().await;
    }
    Ok(state.status_snapshot(None).await)
}

#[tauri::command]
pub(crate) async fn browser_bridge_open_url(
    state: State<'_, BrowserBridgeState>,
    input: OpenBrowserBridgeUrlInput,
) -> Result<BrowserBridgeStatus, String> {
    #[cfg(all(feature = "mac-app-store", not(test)))]
    {
        let _ = (state, input);
        Err("sandbox_restricted::Managed Chrome CDP bridge is unavailable in the Mac App Store edition.".into())
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    {
        let lifecycle_guard = state.lifecycle_lock.lock().await;
        let allowed_origins = state.inner.lock().await.extra_allowed_origins.clone();
        let validated = validate_and_normalize_url(&input.url, &allowed_origins)?;

        // Auto-launch an isolated Preview Chrome instance if none is running yet.
        let active_cdp = state.get_active_cdp_context().await;
        if let Ok((cdp, origins, _)) = active_cdp {
            cdp.open_url(&validated, &origins).await?;
        } else {
            let binaries = detect_chromium_binaries(input.binary_path.as_deref());
            let binary = binaries.first().cloned().ok_or_else(|| {
                "browser_not_found::No installed Chrome, Edge, Brave, or Chromium binary was detected.".to_string()
            })?;
            let profile_mode = input.profile_mode.unwrap_or_default();
            let proc = launch_isolated_chrome(
                &state.cache_dir,
                &binary,
                profile_mode,
                input.repo_key.as_deref(),
                Some(&validated),
            )
            .await?;
            let cdp = Arc::new(CdpClient::new(proc.debug_port)?);
            cdp.attach_allowed_pages(&allowed_origins).await;
            {
                let mut guard = state.inner.lock().await;
                guard.managed = Some(proc);
                guard.cdp = Some(Arc::clone(&cdp));
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            cdp.attach_allowed_pages(&allowed_origins).await;
        }
        drop(lifecycle_guard);
        Ok(state.status_snapshot(input.binary_path.as_deref()).await)
    }
}

#[tauri::command]
pub(crate) async fn browser_bridge_set_allowed_origins(
    state: State<'_, BrowserBridgeState>,
    origins: Vec<String>,
) -> Result<Vec<String>, String> {
    let mut normalized = Vec::new();
    for raw in origins.into_iter().take(16) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let origin = normalize_allowed_origin(trimmed)?;
        if !normalized.contains(&origin) {
            normalized.push(origin);
        }
    }
    state
        .inner
        .lock()
        .await
        .extra_allowed_origins
        .clone_from(&normalized);
    Ok(normalized)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[tauri::command]
pub(crate) async fn browser_bridge_capture_screenshot(
    state: State<'_, BrowserBridgeState>,
    input: Option<CaptureScreenshotInput>,
) -> Result<BrowserScreenshotResult, String> {
    let (cdp, origins, screenshot_dir) = state.get_active_cdp_context().await?;
    let opts = input.unwrap_or(CaptureScreenshotInput {
        target_id: None,
        selector: None,
    });
    cdp.capture_screenshot(
        opts.target_id.as_deref(),
        opts.selector.as_deref(),
        &screenshot_dir,
        &origins,
    )
    .await
}

#[cfg(all(feature = "mac-app-store", not(test)))]
#[tauri::command]
pub(crate) async fn browser_bridge_capture_screenshot(
    state: State<'_, BrowserBridgeState>,
    input: Option<CaptureScreenshotInput>,
) -> Result<serde_json::Value, String> {
    let _ = (state, input);
    Err("sandbox_restricted::Chrome screenshot capture is unavailable in the Mac App Store edition.".into())
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[tauri::command]
pub(crate) async fn browser_bridge_capture_diagnostics(
    state: State<'_, BrowserBridgeState>,
    input: Option<CaptureDiagnosticsInput>,
) -> Result<BrowserDiagnosticsResult, String> {
    let (cdp, origins, _) = state.get_active_cdp_context().await?;
    let opts = input.unwrap_or(CaptureDiagnosticsInput {
        target_id: None,
        level: None,
        limit: None,
    });
    cdp.get_diagnostics(
        opts.target_id.as_deref(),
        opts.level.as_deref(),
        opts.limit.unwrap_or(40),
        &origins,
    )
    .await
}

#[cfg(all(feature = "mac-app-store", not(test)))]
#[tauri::command]
pub(crate) async fn browser_bridge_capture_diagnostics(
    state: State<'_, BrowserBridgeState>,
    input: Option<CaptureDiagnosticsInput>,
) -> Result<serde_json::Value, String> {
    let _ = (state, input);
    Err("sandbox_restricted::Chrome diagnostics capture is unavailable in the Mac App Store edition.".into())
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[tauri::command]
pub(crate) async fn browser_bridge_pick_element(
    state: State<'_, BrowserBridgeState>,
    input: Option<PickElementInput>,
) -> Result<BrowserPickedElement, String> {
    let (cdp, origins, screenshot_dir) = state.get_active_cdp_context().await?;
    let opts = input.unwrap_or(PickElementInput { target_id: None });
    cdp.pick_element(opts.target_id.as_deref(), &screenshot_dir, &origins)
        .await
}

#[cfg(all(feature = "mac-app-store", not(test)))]
#[tauri::command]
pub(crate) async fn browser_bridge_pick_element(
    state: State<'_, BrowserBridgeState>,
    input: Option<PickElementInput>,
) -> Result<serde_json::Value, String> {
    let _ = (state, input);
    Err(
        "sandbox_restricted::Chrome element picker is unavailable in the Mac App Store edition."
            .into(),
    )
}
