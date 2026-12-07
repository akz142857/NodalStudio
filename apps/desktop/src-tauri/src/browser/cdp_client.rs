//! Pure-Rust Chrome `DevTools` Protocol (`CDP`) client built on our loopback `WebSocket` transport.
//!
//! Maintains bounded per-page `Console` and `Network` failure buffers, supports screenshots,
//! accessibility/DOM snapshots, zero-extension native `Overlay.setInspectMode` element picking,
//! and opt-in interactive commands (`navigate`, `click`, `fill`).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::url_policy::{
    canonical_origin, is_url_allowed, sanitize_url_for_diagnostics, truncate_bounded,
    validate_and_normalize_url, wrap_untrusted_browser_content,
};
use super::ws_client::{WsMessage, WsWriteHalf, connect_loopback_ws};

const MAX_CONSOLE_ENTRIES: usize = 200;
const MAX_NETWORK_FAILURES: usize = 200;
const MAX_INFLIGHT_REQUESTS: usize = 512;
const CDP_CALL_TIMEOUT: Duration = Duration::from_secs(15);
const PICK_ELEMENT_TIMEOUT: Duration = Duration::from_mins(1);
const MAX_RETAINED_SCREENSHOTS: usize = 50;
pub(crate) const MAX_BROWSER_TOOL_RESPONSE_CHARS: usize = 16_000;

type PendingCdpMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserPageInfo {
    pub target_id: String,
    pub title: String,
    pub url: String,
    pub allowed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserConsoleEntry {
    pub timestamp: String,
    pub level: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserNetworkFailure {
    pub timestamp: String,
    pub method: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserScreenshotResult {
    pub target_id: String,
    pub url: String,
    pub title: String,
    pub file_path: String,
    pub data_uri: String,
    pub width: u32,
    pub height: u32,
    pub captured_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ElementBoundingBox {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserPickedElement {
    pub target_id: String,
    pub url: String,
    pub title: String,
    pub selector: String,
    pub tag_name: String,
    pub text_preview: String,
    pub attributes: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounding_box: Option<ElementBoundingBox>,
    pub computed_styles: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_data_uri: Option<String>,
    pub captured_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserDiagnosticsResult {
    pub target_id: String,
    pub url: String,
    pub title: String,
    pub console_logs: Vec<BrowserConsoleEntry>,
    pub network_failures: Vec<BrowserNetworkFailure>,
}

#[derive(Debug, Clone)]
struct PendingRequestMeta {
    method: String,
    url: String,
    resource_type: Option<String>,
}

#[derive(Default)]
struct SessionBuffers {
    console_logs: VecDeque<BrowserConsoleEntry>,
    network_failures: VecDeque<BrowserNetworkFailure>,
    inflight_requests: HashMap<String, PendingRequestMeta>,
}

impl SessionBuffers {
    fn push_console(&mut self, entry: BrowserConsoleEntry) {
        if self.console_logs.len() >= MAX_CONSOLE_ENTRIES {
            self.console_logs.pop_front();
        }
        self.console_logs.push_back(entry);
    }

    fn push_network_failure(&mut self, failure: BrowserNetworkFailure) {
        if self.network_failures.len() >= MAX_NETWORK_FAILURES {
            self.network_failures.pop_front();
        }
        self.network_failures.push_back(failure);
    }

    fn record_request(&mut self, req_id: String, meta: PendingRequestMeta) {
        if self.inflight_requests.len() >= MAX_INFLIGHT_REQUESTS {
            self.inflight_requests.clear();
        }
        self.inflight_requests.insert(req_id, meta);
    }
}

pub(crate) struct CdpTargetSession {
    writer: Arc<Mutex<WsWriteHalf>>,
    next_id: AtomicU64,
    pending: PendingCdpMap,
    buffers: Arc<Mutex<SessionBuffers>>,
    inspect_waiter: Arc<Mutex<Option<oneshot::Sender<i64>>>>,
    reader_task: JoinHandle<()>,
}

impl CdpTargetSession {
    async fn connect(ws_url: &str) -> Result<Arc<Self>, String> {
        let (mut read_half, write_half) = connect_loopback_ws(ws_url).await?;
        let writer = Arc::new(Mutex::new(write_half));
        let pending: PendingCdpMap = Arc::new(Mutex::new(HashMap::new()));
        let buffers = Arc::new(Mutex::new(SessionBuffers::default()));
        let inspect_waiter: Arc<Mutex<Option<oneshot::Sender<i64>>>> = Arc::new(Mutex::new(None));

        let writer_for_task = Arc::clone(&writer);
        let pending_for_task = Arc::clone(&pending);
        let buffers_for_task = Arc::clone(&buffers);
        let inspect_for_task = Arc::clone(&inspect_waiter);

        let reader_task = tokio::spawn(async move {
            loop {
                match read_half.read_message().await {
                    Ok(Some(WsMessage::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<Value>(&text) {
                            handle_cdp_incoming(
                                &msg,
                                &pending_for_task,
                                &buffers_for_task,
                                &inspect_for_task,
                            )
                            .await;
                        }
                    }
                    Ok(Some(WsMessage::Ping(payload))) => {
                        let mut guard = writer_for_task.lock().await;
                        let _ = guard.send_pong(&payload).await;
                    }
                    Ok(Some(WsMessage::Binary(_) | WsMessage::Pong(_))) => {}
                    Ok(Some(WsMessage::Close) | None) | Err(_) => break,
                }
            }
            let mut guard = pending_for_task.lock().await;
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(
                    "cdp_disconnected::Chrome DevTools session disconnected.".to_string(),
                ));
            }
        });

        let session = Arc::new(Self {
            writer,
            next_id: AtomicU64::new(1),
            pending,
            buffers,
            inspect_waiter,
            reader_task,
        });

        // Enable core observability domains on attach; tolerate individual domain errors cleanly.
        let _ = session.call("Runtime.enable", json!({})).await;
        let _ = session.call("Log.enable", json!({})).await;
        let _ = session.call("Network.enable", json!({})).await;
        let _ = session.call("Page.enable", json!({})).await;
        let _ = session.call("DOM.enable", json!({})).await;

        Ok(session)
    }

    fn is_closed(&self) -> bool {
        self.reader_task.is_finished()
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let text = serde_json::to_string(&payload)
            .map_err(|e| format!("cdp_serialize::Failed to serialize CDP request: {e}"))?;

        if let Err(err) = self.writer.lock().await.send_text(&text).await {
            self.pending.lock().await.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(CDP_CALL_TIMEOUT, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("cdp_disconnected::Chrome DevTools session closed.".into()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("cdp_timeout::CDP command '{method}' timed out."))
            }
        }
    }

    async fn close(&self) {
        let _ = self.writer.lock().await.send_close().await;
        self.reader_task.abort();
    }
}

#[allow(clippy::too_many_lines)]
async fn handle_cdp_incoming(
    msg: &Value,
    pending: &PendingCdpMap,
    buffers: &Arc<Mutex<SessionBuffers>>,
    inspect_waiter: &Arc<Mutex<Option<oneshot::Sender<i64>>>>,
) {
    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        if let Some(tx) = pending.lock().await.remove(&id) {
            if let Some(err) = msg.get("error") {
                let text = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown CDP error");
                let _ = tx.send(Err(format!("cdp_error::{text}")));
            } else {
                let result = msg.get("result").cloned().unwrap_or_else(|| json!({}));
                let _ = tx.send(Ok(result));
            }
        }
        return;
    }

    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return;
    };
    let params = msg.get("params").unwrap_or(&Value::Null);
    let now = Utc::now().to_rfc3339();

    match method {
        "Runtime.consoleAPICalled" => {
            let level = params
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("log")
                .to_ascii_lowercase();
            let args = params
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(format_remote_object)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let top_frame = params
                .get("stackTrace")
                .and_then(|st| st.get("callFrames"))
                .and_then(Value::as_array)
                .and_then(|frames| frames.first());
            let url = top_frame
                .and_then(|f| f.get("url"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(sanitize_url_for_diagnostics);
            let line_number = top_frame
                .and_then(|f| f.get("lineNumber"))
                .and_then(Value::as_u64)
                .map(|n| n.saturating_add(1));
            buffers.lock().await.push_console(BrowserConsoleEntry {
                timestamp: now,
                level,
                text: truncate_bounded(&args, 2000),
                url,
                line_number,
            });
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails").unwrap_or(&Value::Null);
            let text = details
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(Value::as_str)
                .or_else(|| details.get("text").and_then(Value::as_str))
                .unwrap_or("Uncaught exception");
            let url = details
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(sanitize_url_for_diagnostics);
            let line_number = details
                .get("lineNumber")
                .and_then(Value::as_u64)
                .map(|n| n.saturating_add(1));
            buffers.lock().await.push_console(BrowserConsoleEntry {
                timestamp: now,
                level: "error".to_string(),
                text: truncate_bounded(text, 2000),
                url,
                line_number,
            });
        }
        "Log.entryAdded" => {
            let entry = params.get("entry").unwrap_or(&Value::Null);
            let level = entry
                .get("level")
                .and_then(Value::as_str)
                .unwrap_or("info")
                .to_ascii_lowercase();
            let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
            let url = entry
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(sanitize_url_for_diagnostics);
            let line_number = entry.get("lineNumber").and_then(Value::as_u64);
            buffers.lock().await.push_console(BrowserConsoleEntry {
                timestamp: now,
                level,
                text: truncate_bounded(text, 2000),
                url,
                line_number,
            });
        }
        "Network.requestWillBeSent" => {
            if let Some(req_id) = params.get("requestId").and_then(Value::as_str) {
                let req = params.get("request").unwrap_or(&Value::Null);
                let method_str = req
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_string();
                let raw_url = req.get("url").and_then(Value::as_str).unwrap_or("");
                let resource_type = params
                    .get("type")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                buffers.lock().await.record_request(
                    req_id.to_string(),
                    PendingRequestMeta {
                        method: method_str,
                        url: sanitize_url_for_diagnostics(raw_url),
                        resource_type,
                    },
                );
            }
        }
        "Network.responseReceived" => {
            let resp = params.get("response").unwrap_or(&Value::Null);
            let status_u64 = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
            if status_u64 >= 400 {
                let req_id = params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mut guard = buffers.lock().await;
                let meta = guard.inflight_requests.remove(req_id);
                let method_str = meta
                    .as_ref()
                    .map_or_else(|| "GET".to_string(), |m| m.method.clone());
                let url = meta
                    .as_ref()
                    .map(|m| m.url.clone())
                    .or_else(|| {
                        resp.get("url")
                            .and_then(Value::as_str)
                            .map(sanitize_url_for_diagnostics)
                    })
                    .unwrap_or_default();
                let resource_type = meta.and_then(|m| m.resource_type).or_else(|| {
                    params
                        .get("type")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                });
                let status = u16::try_from(status_u64).ok();
                let status_text = resp
                    .get("statusText")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_bounded(s, 120));
                guard.push_network_failure(BrowserNetworkFailure {
                    timestamp: now,
                    method: method_str,
                    url,
                    status,
                    status_text,
                    error_text: None,
                    resource_type,
                });
            }
        }
        "Network.loadingFailed" => {
            let req_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let error_text = params
                .get("errorText")
                .and_then(Value::as_str)
                .unwrap_or("Request failed");
            let canceled = params
                .get("canceled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !canceled {
                let mut guard = buffers.lock().await;
                let meta = guard.inflight_requests.remove(req_id);
                guard.push_network_failure(BrowserNetworkFailure {
                    timestamp: now,
                    method: meta
                        .as_ref()
                        .map_or_else(|| "GET".to_string(), |m| m.method.clone()),
                    url: meta.as_ref().map_or_else(String::new, |m| m.url.clone()),
                    status: None,
                    status_text: None,
                    error_text: Some(truncate_bounded(error_text, 240)),
                    resource_type: meta.and_then(|m| m.resource_type).or_else(|| {
                        params
                            .get("type")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    }),
                });
            }
        }
        "Overlay.inspectNodeRequested" => {
            if let Some(backend_node_id) = params.get("backendNodeId").and_then(Value::as_i64)
                && let Some(tx) = inspect_waiter.lock().await.take()
            {
                let _ = tx.send(backend_node_id);
            }
        }
        _ => {}
    }
}

fn format_remote_object(val: &Value) -> String {
    if let Some(s) = val.get("value").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(v) = val.get("value")
        && !v.is_null()
    {
        return v.to_string();
    }
    if let Some(desc) = val.get("description").and_then(Value::as_str) {
        return desc.to_string();
    }
    val.get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_string()
}

fn parse_png_dimensions(png_bytes: &[u8]) -> (u32, u32) {
    // Standard PNG header: 8-byte signature + 4-byte IHDR len + 4-byte "IHDR" + 4-byte width + 4-byte height.
    if png_bytes.len() >= 24 && &png_bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let width =
            u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
        let height =
            u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
        return (width, height);
    }
    (0, 0)
}

#[derive(Debug, Deserialize)]
struct CdpTargetListing {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(rename = "type", default)]
    target_type: String,
    #[serde(rename = "webSocketDebuggerUrl")]
    ws_url: Option<String>,
}

pub(crate) struct CdpClient {
    debug_port: u16,
    http: reqwest::Client,
    sessions: Arc<Mutex<HashMap<String, Arc<CdpTargetSession>>>>,
}

impl CdpClient {
    pub(crate) fn new(debug_port: u16) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .map_err(|e| format!("cdp_http::Failed to build CDP HTTP client: {e}"))?;
        Ok(Self {
            debug_port,
            http,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub(crate) async fn close_all(&self) {
        let sessions: Vec<Arc<CdpTargetSession>> = {
            let mut guard = self.sessions.lock().await;
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in sessions {
            session.close().await;
        }
    }

    async fn fetch_raw_targets(&self) -> Result<Vec<CdpTargetListing>, String> {
        let url = format!("http://127.0.0.1:{}/json/list", self.debug_port);
        let resp = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("cdp_unreachable::Failed to query Chrome targets: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "cdp_unreachable::Chrome /json/list returned HTTP {}.",
                resp.status()
            ));
        }
        let targets = resp
            .json::<Vec<CdpTargetListing>>()
            .await
            .map_err(|e| format!("cdp_parse::Failed to decode Chrome target list: {e}"))?;
        Ok(targets
            .into_iter()
            .filter(|t| t.target_type == "page")
            .collect())
    }

    pub(crate) async fn list_pages(
        &self,
        extra_allowed_origins: &[String],
    ) -> Result<Vec<BrowserPageInfo>, String> {
        let raw = self.fetch_raw_targets().await?;
        Ok(raw
            .into_iter()
            .map(|t| BrowserPageInfo {
                allowed: is_url_allowed(&t.url, extra_allowed_origins),
                target_id: t.id,
                title: truncate_bounded(&t.title, 180),
                url: sanitize_url_for_diagnostics(&t.url),
            })
            .collect())
    }

    async fn resolve_allowed_target(
        &self,
        target_id: Option<&str>,
        extra_allowed_origins: &[String],
    ) -> Result<CdpTargetListing, String> {
        let targets = self.fetch_raw_targets().await?;
        let chosen = if let Some(tid) = target_id.map(str::trim).filter(|s| !s.is_empty()) {
            targets
                .into_iter()
                .find(|t| t.id == tid)
                .ok_or_else(|| format!("target_not_found::Page target '{tid}' not found."))?
        } else {
            targets
                .into_iter()
                .find(|t| is_url_allowed(&t.url, extra_allowed_origins))
                .ok_or_else(|| {
                    "no_allowed_page::No open page matches the allowed local preview policy. Open a http://localhost:<port> page first.".to_string()
                })?
        };
        if !is_url_allowed(&chosen.url, extra_allowed_origins) {
            return Err(format!(
                "url_blocked::Page '{}' is outside the allowed local preview origins.",
                sanitize_url_for_diagnostics(&chosen.url)
            ));
        }
        Ok(chosen)
    }

    async fn get_or_attach_session(
        &self,
        target: &CdpTargetListing,
    ) -> Result<Arc<CdpTargetSession>, String> {
        {
            let mut guard = self.sessions.lock().await;
            if let Some(existing) = guard.get(&target.id) {
                if !existing.is_closed() {
                    return Ok(Arc::clone(existing));
                }
                guard.remove(&target.id);
            }
        }
        let ws_url = target.ws_url.clone().unwrap_or_else(|| {
            format!(
                "ws://127.0.0.1:{}/devtools/page/{}",
                self.debug_port, target.id
            )
        });
        let session = CdpTargetSession::connect(&ws_url).await?;
        self.sessions
            .lock()
            .await
            .insert(target.id.clone(), Arc::clone(&session));
        Ok(session)
    }

    /// Proactively attaches CDP sessions to all currently open allowed page tabs so Console and
    /// Network events are recorded immediately instead of only after the first capture call.
    pub(crate) async fn attach_allowed_pages(&self, extra_allowed_origins: &[String]) {
        let Ok(targets) = self.fetch_raw_targets().await else {
            return;
        };
        for target in targets {
            if is_url_allowed(&target.url, extra_allowed_origins) {
                let _ = self.get_or_attach_session(&target).await;
            }
        }
    }

    /// Opens or focuses a policy-validated URL inside the managed Chrome instance and attaches CDP.
    pub(crate) async fn open_url(
        &self,
        raw_url: &str,
        extra_allowed_origins: &[String],
    ) -> Result<BrowserPageInfo, String> {
        let validated = validate_and_normalize_url(raw_url, extra_allowed_origins)?;
        let targets = self.fetch_raw_targets().await?;

        // Reuse an exact URL match or an initial `about:blank` tab before opening a new tab.
        if let Some(existing) = targets.iter().find(|t| t.url == validated) {
            let _ = self
                .http
                .get(format!(
                    "http://127.0.0.1:{}/json/activate/{}",
                    self.debug_port, existing.id
                ))
                .send()
                .await;
            let session = self.get_or_attach_session(existing).await?;
            let _ = session.call("Page.bringToFront", json!({})).await;
            return Ok(BrowserPageInfo {
                target_id: existing.id.clone(),
                title: truncate_bounded(&existing.title, 180),
                url: sanitize_url_for_diagnostics(&existing.url),
                allowed: true,
            });
        }

        if let Some(blank) = targets.iter().find(|t| t.url == "about:blank") {
            let session = self.get_or_attach_session(blank).await?;
            session
                .call("Page.navigate", json!({ "url": validated }))
                .await?;
            let _ = session.call("Page.bringToFront", json!({})).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let refreshed = self
                .fetch_raw_targets()
                .await
                .ok()
                .and_then(|list| list.into_iter().find(|t| t.id == blank.id));
            let final_url = refreshed
                .as_ref()
                .map_or(validated.as_str(), |t| t.url.as_str());
            let final_title = refreshed
                .as_ref()
                .map_or(blank.title.as_str(), |t| t.title.as_str());
            return Ok(BrowserPageInfo {
                target_id: blank.id.clone(),
                title: truncate_bounded(final_title, 180),
                url: sanitize_url_for_diagnostics(final_url),
                allowed: is_url_allowed(final_url, extra_allowed_origins),
            });
        }

        // Chrome 111+ prefers PUT /json/new?<url>; fall back to GET if needed.
        let mut new_endpoint =
            reqwest::Url::parse(&format!("http://127.0.0.1:{}/json/new", self.debug_port))
                .map_err(|e| format!("cdp_http::Invalid /json/new URL: {e}"))?;
        new_endpoint.set_query(Some(&validated));

        let resp = match self.http.put(new_endpoint.clone()).send().await {
            Ok(r) if r.status().is_success() => r,
            _ => self
                .http
                .get(new_endpoint)
                .send()
                .await
                .map_err(|e| format!("cdp_new_tab::Failed to open tab in Chrome: {e}"))?,
        };
        if !resp.status().is_success() {
            return Err(format!(
                "cdp_new_tab::Chrome refused opening tab (HTTP {}).",
                resp.status()
            ));
        }
        let created = resp
            .json::<CdpTargetListing>()
            .await
            .map_err(|e| format!("cdp_parse::Failed to decode new tab target: {e}"))?;
        let session = self.get_or_attach_session(&created).await?;
        let _ = session.call("Page.bringToFront", json!({})).await;
        Ok(BrowserPageInfo {
            target_id: created.id,
            title: truncate_bounded(&created.title, 180),
            url: sanitize_url_for_diagnostics(&validated),
            allowed: true,
        })
    }

    pub(crate) async fn capture_screenshot(
        &self,
        target_id: Option<&str>,
        selector: Option<&str>,
        screenshot_dir: &Path,
        extra_allowed_origins: &[String],
    ) -> Result<BrowserScreenshotResult, String> {
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;

        let mut params = json!({ "format": "png", "fromSurface": true });
        if let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) {
            let node_id = query_selector_node(&session, sel).await?;
            let _ = session
                .call("DOM.scrollIntoViewIfNeeded", json!({ "nodeId": node_id }))
                .await;
            if let Some(bbox) = read_node_box_model(&session, Some(node_id), None).await {
                params["captureBeyondViewport"] = json!(true);
                params["clip"] = json!({
                    "x": bbox.x,
                    "y": bbox.y,
                    "width": bbox.width.max(1.0),
                    "height": bbox.height.max(1.0),
                    "scale": 1
                });
            }
        }

        let res = session.call("Page.captureScreenshot", params).await?;
        let data_b64 = res
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "cdp_screenshot::Chrome returned no screenshot payload.".to_string())?;
        let png_bytes = BASE64_STANDARD
            .decode(data_b64)
            .map_err(|e| format!("cdp_screenshot::Failed to decode screenshot base64: {e}"))?;
        let (width, height) = parse_png_dimensions(&png_bytes);

        std::fs::create_dir_all(screenshot_dir)
            .map_err(|e| format!("screenshot_io::Failed to create screenshot dir: {e}"))?;
        let filename = format!("browser-shot-{}.png", Uuid::new_v4().simple());
        let file_path: PathBuf = screenshot_dir.join(filename);
        std::fs::write(&file_path, &png_bytes)
            .map_err(|e| format!("screenshot_io::Failed to persist screenshot PNG: {e}"))?;
        super::chrome_launcher::prune_old_screenshots(screenshot_dir, MAX_RETAINED_SCREENSHOTS);

        Ok(BrowserScreenshotResult {
            target_id: target.id,
            url: sanitize_url_for_diagnostics(&target.url),
            title: truncate_bounded(&target.title, 180),
            file_path: file_path.to_string_lossy().to_string(),
            data_uri: format!("data:image/png;base64,{data_b64}"),
            width,
            height,
            captured_at: Utc::now().to_rfc3339(),
        })
    }

    pub(crate) async fn get_diagnostics(
        &self,
        target_id: Option<&str>,
        level_filter: Option<&str>,
        limit: usize,
        extra_allowed_origins: &[String],
    ) -> Result<BrowserDiagnosticsResult, String> {
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;
        let clamped_limit = limit.clamp(1, MAX_CONSOLE_ENTRIES);
        let filter_lower = level_filter
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty() && s != "all");

        let guard = session.buffers.lock().await;
        let mut console_logs: Vec<BrowserConsoleEntry> = guard
            .console_logs
            .iter()
            .filter(|entry| {
                filter_lower
                    .as_deref()
                    .is_none_or(|wanted| entry.level == wanted)
            })
            .rev()
            .take(clamped_limit)
            .cloned()
            .collect();
        console_logs.reverse();

        let mut network_failures: Vec<BrowserNetworkFailure> = guard
            .network_failures
            .iter()
            .rev()
            .take(clamped_limit)
            .cloned()
            .collect();
        network_failures.reverse();

        Ok(BrowserDiagnosticsResult {
            target_id: target.id,
            url: sanitize_url_for_diagnostics(&target.url),
            title: truncate_bounded(&target.title, 180),
            console_logs,
            network_failures,
        })
    }

    pub(crate) async fn get_dom_snapshot(
        &self,
        target_id: Option<&str>,
        selector: Option<&str>,
        extra_allowed_origins: &[String],
    ) -> Result<(BrowserPageInfo, String), String> {
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;
        let origin = reqwest::Url::parse(&target.url)
            .ok()
            .and_then(|u| canonical_origin(&u))
            .unwrap_or_else(|| sanitize_url_for_diagnostics(&target.url));

        let raw_outline = if let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) {
            let node_id = query_selector_node(&session, sel).await?;
            let html_res = session
                .call("DOM.getOuterHTML", json!({ "nodeId": node_id }))
                .await?;
            html_res
                .get("outerHTML")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        } else {
            let _ = session.call("Accessibility.enable", json!({})).await;
            let ax = session
                .call("Accessibility.getFullAXTree", json!({ "depth": 8 }))
                .await?;
            format_compact_ax_tree(&ax)
        };

        let wrapped =
            wrap_untrusted_browser_content(&origin, &raw_outline, MAX_BROWSER_TOOL_RESPONSE_CHARS);
        let page = BrowserPageInfo {
            target_id: target.id,
            title: truncate_bounded(&target.title, 180),
            url: sanitize_url_for_diagnostics(&target.url),
            allowed: true,
        };
        Ok((page, wrapped))
    }

    /// Zero-extension element picker using Chrome's native `Overlay.setInspectMode`.
    #[allow(clippy::too_many_lines)]
    pub(crate) async fn pick_element(
        &self,
        target_id: Option<&str>,
        screenshot_dir: &Path,
        extra_allowed_origins: &[String],
    ) -> Result<BrowserPickedElement, String> {
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;
        let _ = session.call("CSS.enable", json!({})).await;
        let _ = session.call("Overlay.enable", json!({})).await;
        let _ = session.call("Page.bringToFront", json!({})).await;

        let (tx, rx) = oneshot::channel::<i64>();
        *session.inspect_waiter.lock().await = Some(tx);

        let inspect_params = json!({
            "mode": "searchForNode",
            "highlightConfig": {
                "showInfo": true,
                "showStyles": true,
                "contentColor": { "r": 111, "g": 168, "b": 220, "a": 0.66 },
                "paddingColor": { "r": 147, "g": 196, "b": 125, "a": 0.55 },
                "borderColor": { "r": 255, "g": 229, "b": 153, "a": 0.66 },
                "marginColor": { "r": 246, "g": 178, "b": 107, "a": 0.55 }
            }
        });
        if let Err(err) = session.call("Overlay.setInspectMode", inspect_params).await {
            *session.inspect_waiter.lock().await = None;
            return Err(err);
        }

        let pick_result = tokio::time::timeout(PICK_ELEMENT_TIMEOUT, rx).await;
        let _ = session
            .call(
                "Overlay.setInspectMode",
                json!({ "mode": "none", "highlightConfig": {} }),
            )
            .await;
        *session.inspect_waiter.lock().await = None;

        let backend_node_id = match pick_result {
            Ok(Ok(id)) => id,
            Ok(Err(_)) => return Err("pick_cancelled::Element picker was cancelled.".into()),
            Err(_) => {
                return Err(
                    "pick_timeout::Timed out waiting for element selection in Chrome.".into(),
                );
            }
        };

        let described = session
            .call(
                "DOM.describeNode",
                json!({ "backendNodeId": backend_node_id, "depth": 2 }),
            )
            .await?;
        let node = described.get("node").unwrap_or(&Value::Null);
        let tag_name = node
            .get("localName")
            .and_then(Value::as_str)
            .or_else(|| node.get("nodeName").and_then(Value::as_str))
            .unwrap_or("element")
            .to_ascii_lowercase();
        let attributes = extract_node_attributes(node);
        let selector = build_selector_from_attributes(&tag_name, &attributes);
        let text_preview = extract_node_text_preview(node);

        let bounding_box = read_node_box_model(&session, None, Some(backend_node_id)).await;

        let mut computed_styles = Vec::new();
        if let Ok(pushed) = session
            .call(
                "DOM.pushNodesByBackendIdsToFrontend",
                json!({ "backendNodeIds": [backend_node_id] }),
            )
            .await
            && let Some(node_id) = pushed
                .get("nodeIds")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_i64)
            && node_id > 0
            && let Ok(styles_res) = session
                .call("CSS.getComputedStyleForNode", json!({ "nodeId": node_id }))
                .await
            && let Some(arr) = styles_res.get("computedStyle").and_then(Value::as_array)
        {
            const INTERESTING_STYLES: &[&str] = &[
                "display",
                "position",
                "width",
                "height",
                "color",
                "background-color",
                "font-size",
                "font-weight",
                "z-index",
            ];
            for item in arr {
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                if INTERESTING_STYLES.contains(&name) {
                    let val = item.get("value").and_then(Value::as_str).unwrap_or("");
                    computed_styles.push((name.to_string(), truncate_bounded(val, 120)));
                }
            }
        }

        let (screenshot_path, screenshot_data_uri) = if let Some(bbox) = &bounding_box
            && bbox.width >= 2.0
            && bbox.height >= 2.0
        {
            let pad = 12.0;
            let clip_params = json!({
                "format": "png",
                "fromSurface": true,
                "captureBeyondViewport": true,
                "clip": {
                    "x": (bbox.x - pad).max(0.0),
                    "y": (bbox.y - pad).max(0.0),
                    "width": bbox.width + pad * 2.0,
                    "height": bbox.height + pad * 2.0,
                    "scale": 1
                }
            });
            if let Ok(shot) = session.call("Page.captureScreenshot", clip_params).await
                && let Some(b64) = shot.get("data").and_then(Value::as_str)
                && let Ok(bytes) = BASE64_STANDARD.decode(b64)
                && std::fs::create_dir_all(screenshot_dir).is_ok()
            {
                let p = screenshot_dir.join(format!("browser-el-{}.png", Uuid::new_v4().simple()));
                if std::fs::write(&p, &bytes).is_ok() {
                    super::chrome_launcher::prune_old_screenshots(
                        screenshot_dir,
                        MAX_RETAINED_SCREENSHOTS,
                    );
                    (
                        Some(p.to_string_lossy().to_string()),
                        Some(format!("data:image/png;base64,{b64}")),
                    )
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        Ok(BrowserPickedElement {
            target_id: target.id,
            url: sanitize_url_for_diagnostics(&target.url),
            title: truncate_bounded(&target.title, 180),
            selector,
            tag_name,
            text_preview,
            attributes,
            bounding_box,
            computed_styles,
            screenshot_path,
            screenshot_data_uri,
            captured_at: Utc::now().to_rfc3339(),
        })
    }

    pub(crate) async fn navigate(
        &self,
        target_id: Option<&str>,
        raw_url: &str,
        extra_allowed_origins: &[String],
    ) -> Result<BrowserPageInfo, String> {
        let validated = validate_and_normalize_url(raw_url, extra_allowed_origins)?;
        let targets = self.fetch_raw_targets().await?;
        let target = if let Some(tid) = target_id.map(str::trim).filter(|s| !s.is_empty()) {
            let found = targets
                .into_iter()
                .find(|t| t.id == tid)
                .ok_or_else(|| format!("target_not_found::Page target '{tid}' not found."))?;
            if found.url != "about:blank" && !is_url_allowed(&found.url, extra_allowed_origins) {
                return Err(format!(
                    "url_blocked::Refusing to attach or navigate disallowed tab '{}'.",
                    sanitize_url_for_diagnostics(&found.url)
                ));
            }
            found
        } else if let Some(first_safe) = targets
            .into_iter()
            .find(|t| t.url == "about:blank" || is_url_allowed(&t.url, extra_allowed_origins))
        {
            first_safe
        } else {
            return self.open_url(&validated, extra_allowed_origins).await;
        };
        let session = self.get_or_attach_session(&target).await?;
        let res = session
            .call("Page.navigate", json!({ "url": validated }))
            .await?;
        if let Some(err_text) = res.get("errorText").and_then(Value::as_str) {
            return Err(format!("cdp_navigate_failed::{err_text}"));
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
        let refreshed = self
            .fetch_raw_targets()
            .await
            .ok()
            .and_then(|list| list.into_iter().find(|t| t.id == target.id));
        let landed_url = refreshed
            .as_ref()
            .map_or(validated.as_str(), |t| t.url.as_str());
        if !is_url_allowed(landed_url, extra_allowed_origins) {
            return Err(format!(
                "url_blocked::Navigation redirected to disallowed origin '{}'.",
                sanitize_url_for_diagnostics(landed_url)
            ));
        }
        let landed_title = refreshed
            .as_ref()
            .map_or(target.title.as_str(), |t| t.title.as_str());
        Ok(BrowserPageInfo {
            target_id: target.id,
            title: truncate_bounded(landed_title, 180),
            url: sanitize_url_for_diagnostics(landed_url),
            allowed: true,
        })
    }

    pub(crate) async fn click_element(
        &self,
        target_id: Option<&str>,
        selector: &str,
        extra_allowed_origins: &[String],
    ) -> Result<Value, String> {
        let sel = selector.trim();
        if sel.is_empty() || sel.len() > 512 {
            return Err("invalid_selector::CSS selector must be 1..=512 characters.".into());
        }
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;
        let node_id = query_selector_node(&session, sel).await?;
        let _ = session
            .call("DOM.scrollIntoViewIfNeeded", json!({ "nodeId": node_id }))
            .await;
        let bbox = read_node_box_model(&session, Some(node_id), None)
            .await
            .ok_or_else(|| {
                format!("element_not_visible::Element '{sel}' has no visible bounding box.")
            })?;
        // Convert document coordinates from DOM.getBoxModel into viewport coordinates for Input.dispatchMouseEvent.
        let (scroll_x, scroll_y) = read_visual_viewport_offset(&session).await;
        let cx = (bbox.x - scroll_x) + bbox.width / 2.0;
        let cy = (bbox.y - scroll_y) + bbox.height / 2.0;

        session
            .call(
                "Input.dispatchMouseEvent",
                json!({ "type": "mouseMoved", "x": cx, "y": cy }),
            )
            .await?;
        session
            .call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mousePressed",
                    "x": cx,
                    "y": cy,
                    "button": "left",
                    "clickCount": 1
                }),
            )
            .await?;
        session
            .call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mouseReleased",
                    "x": cx,
                    "y": cy,
                    "button": "left",
                    "clickCount": 1
                }),
            )
            .await?;

        Ok(json!({
            "clicked": true,
            "targetId": target.id,
            "selector": sel,
            "x": cx,
            "y": cy,
        }))
    }

    pub(crate) async fn fill_element(
        &self,
        target_id: Option<&str>,
        selector: &str,
        value: &str,
        clear_first: bool,
        extra_allowed_origins: &[String],
    ) -> Result<Value, String> {
        let sel = selector.trim();
        if sel.is_empty() || sel.len() > 512 {
            return Err("invalid_selector::CSS selector must be 1..=512 characters.".into());
        }
        if value.len() > 8192 {
            return Err("invalid_input::Input value exceeds 8192 byte limit.".into());
        }
        let target = self
            .resolve_allowed_target(target_id, extra_allowed_origins)
            .await?;
        let session = self.get_or_attach_session(&target).await?;
        let node_id = query_selector_node(&session, sel).await?;
        let _ = session
            .call("DOM.scrollIntoViewIfNeeded", json!({ "nodeId": node_id }))
            .await;
        session
            .call("DOM.focus", json!({ "nodeId": node_id }))
            .await?;

        if clear_first {
            // Select-all using Meta on macOS or Control elsewhere, then Backspace.
            let modifiers = if cfg!(target_os = "macos") { 4 } else { 2 };
            let _ = session
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyDown",
                        "key": "a",
                        "code": "KeyA",
                        "windowsVirtualKeyCode": 65,
                        "modifiers": modifiers
                    }),
                )
                .await;
            let _ = session
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyUp",
                        "key": "a",
                        "code": "KeyA",
                        "windowsVirtualKeyCode": 65,
                        "modifiers": modifiers
                    }),
                )
                .await;
            let _ = session
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyDown",
                        "key": "Backspace",
                        "code": "Backspace",
                        "windowsVirtualKeyCode": 8
                    }),
                )
                .await;
            let _ = session
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyUp",
                        "key": "Backspace",
                        "code": "Backspace",
                        "windowsVirtualKeyCode": 8
                    }),
                )
                .await;
        }

        if !value.is_empty() {
            session
                .call("Input.insertText", json!({ "text": value }))
                .await?;
        }

        Ok(json!({
            "filled": true,
            "targetId": target.id,
            "selector": sel,
            "clearedFirst": clear_first,
            "charLength": value.chars().count(),
        }))
    }
}

async fn query_selector_node(session: &CdpTargetSession, selector: &str) -> Result<i64, String> {
    let doc = session
        .call("DOM.getDocument", json!({ "depth": 1 }))
        .await?;
    let root_id = doc
        .get("root")
        .and_then(|r| r.get("nodeId"))
        .and_then(Value::as_i64)
        .ok_or_else(|| "cdp_dom::Failed to resolve document root node.".to_string())?;
    let queried = session
        .call(
            "DOM.querySelector",
            json!({ "nodeId": root_id, "selector": selector }),
        )
        .await?;
    let node_id = queried.get("nodeId").and_then(Value::as_i64).unwrap_or(0);
    if node_id <= 0 {
        return Err(format!(
            "element_not_found::No element matched CSS selector '{selector}'."
        ));
    }
    Ok(node_id)
}

async fn read_visual_viewport_offset(session: &CdpTargetSession) -> (f64, f64) {
    let Ok(metrics) = session.call("Page.getLayoutMetrics", json!({})).await else {
        return (0.0, 0.0);
    };
    let vp = metrics
        .get("cssVisualViewport")
        .or_else(|| metrics.get("visualViewport"));
    let x = vp
        .and_then(|v| v.get("pageX"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let y = vp
        .and_then(|v| v.get("pageY"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    (x, y)
}

async fn read_node_box_model(
    session: &CdpTargetSession,
    node_id: Option<i64>,
    backend_node_id: Option<i64>,
) -> Option<ElementBoundingBox> {
    let params = if let Some(nid) = node_id {
        json!({ "nodeId": nid })
    } else if let Some(bnid) = backend_node_id {
        json!({ "backendNodeId": bnid })
    } else {
        return None;
    };
    let res = session.call("DOM.getBoxModel", params).await.ok()?;
    let border = res
        .get("model")
        .and_then(|m| m.get("border"))
        .and_then(Value::as_array)?;
    if border.len() < 8 {
        return None;
    }
    let xs = [
        border[0].as_f64()?,
        border[2].as_f64()?,
        border[4].as_f64()?,
        border[6].as_f64()?,
    ];
    let ys = [
        border[1].as_f64()?,
        border[3].as_f64()?,
        border[5].as_f64()?,
        border[7].as_f64()?,
    ];
    let min_x = xs.into_iter().fold(f64::INFINITY, f64::min);
    let max_x = xs.into_iter().fold(f64::NEG_INFINITY, f64::max);
    let min_y = ys.into_iter().fold(f64::INFINITY, f64::min);
    let max_y = ys.into_iter().fold(f64::NEG_INFINITY, f64::max);
    Some(ElementBoundingBox {
        x: min_x,
        y: min_y,
        width: (max_x - min_x).max(0.0),
        height: (max_y - min_y).max(0.0),
    })
}

fn extract_node_attributes(node: &Value) -> Vec<(String, String)> {
    let Some(arr) = node.get("attributes").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < arr.len() {
        let name = arr[i].as_str().unwrap_or("");
        let val = arr[i + 1].as_str().unwrap_or("");
        if !name.is_empty() && !name.eq_ignore_ascii_case("style") {
            out.push((name.to_string(), truncate_bounded(val, 160)));
        }
        i += 2;
    }
    out
}

fn build_selector_from_attributes(tag_name: &str, attrs: &[(String, String)]) -> String {
    if let Some((_, id)) = attrs
        .iter()
        .find(|(k, v)| k == "id" && !v.trim().is_empty())
    {
        return format!("#{}", id.trim());
    }
    if let Some((_, testid)) = attrs
        .iter()
        .find(|(k, v)| (k == "data-testid" || k == "data-test") && !v.trim().is_empty())
    {
        return format!("{tag_name}[data-testid=\"{}\"]", testid.trim());
    }
    if let Some((_, class_attr)) = attrs.iter().find(|(k, _)| k == "class") {
        let classes: Vec<&str> = class_attr
            .split_whitespace()
            .filter(|c| !c.is_empty() && !c.contains(':'))
            .take(3)
            .collect();
        if !classes.is_empty() {
            return format!("{tag_name}.{}", classes.join("."));
        }
    }
    if let Some((_, aria)) = attrs
        .iter()
        .find(|(k, v)| k == "aria-label" && !v.trim().is_empty())
    {
        return format!("{tag_name}[aria-label=\"{}\"]", aria.trim());
    }
    tag_name.to_string()
}

fn extract_node_text_preview(node: &Value) -> String {
    let mut parts = Vec::new();
    collect_text_nodes(node, &mut parts, 0);
    let joined = parts.join(" ");
    truncate_bounded(joined.trim(), 240)
}

fn collect_text_nodes(node: &Value, parts: &mut Vec<String>, depth: usize) {
    if depth > 3 || parts.len() >= 12 {
        return;
    }
    if node.get("nodeType").and_then(Value::as_i64) == Some(3)
        && let Some(val) = node.get("nodeValue").and_then(Value::as_str)
    {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_string());
        }
        return;
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_text_nodes(child, parts, depth + 1);
        }
    }
}

fn format_compact_ax_tree(ax_res: &Value) -> String {
    let Some(nodes) = ax_res.get("nodes").and_then(Value::as_array) else {
        return String::new();
    };
    let mut lines = Vec::new();
    for node in nodes.iter().take(400) {
        if node
            .get("ignored")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        let role = node
            .get("role")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if role.is_empty() || role == "none" || role == "generic" || role == "InlineTextBox" {
            continue;
        }
        let name = node
            .get("name")
            .and_then(|n| n.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let value = node
            .get("value")
            .and_then(|v| v.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if name.is_empty()
            && value.is_empty()
            && !matches!(role, "RootWebArea" | "main" | "navigation" | "dialog")
        {
            continue;
        }
        let mut line = format!("- [{role}]");
        if !name.is_empty() {
            line.push(' ');
            line.push_str(&truncate_bounded(name, 160));
        }
        if !value.is_empty() {
            line.push_str(" (value=");
            line.push_str(&truncate_bounded(value, 120));
            line.push(')');
        }
        lines.push(line);
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_stable_selectors_from_attributes() {
        assert_eq!(
            build_selector_from_attributes(
                "button",
                &[
                    ("id".into(), "submit-btn".into()),
                    ("class".into(), "primary".into())
                ]
            ),
            "#submit-btn"
        );
        assert_eq!(
            build_selector_from_attributes("div", &[("data-testid".into(), "order-card".into())]),
            "div[data-testid=\"order-card\"]"
        );
        assert_eq!(
            build_selector_from_attributes(
                "button",
                &[("class".into(), "btn btn-primary hover:bg-blue".into())]
            ),
            "button.btn.btn-primary"
        );
    }

    #[test]
    fn formats_compact_accessibility_tree() {
        let sample = json!({
            "nodes": [
                { "ignored": true, "role": { "value": "generic" } },
                { "role": { "value": "RootWebArea" }, "name": { "value": "Dashboard" } },
                { "role": { "value": "button" }, "name": { "value": "Save changes" } },
                { "role": { "value": "textbox" }, "name": { "value": "Search" }, "value": { "value": "orders" } }
            ]
        });
        let text = format_compact_ax_tree(&sample);
        assert!(text.contains("[RootWebArea] Dashboard"));
        assert!(text.contains("[button] Save changes"));
        assert!(text.contains("[textbox] Search (value=orders)"));
    }
}
