//! Credential-isolated Chrome `DevTools` Bridge MCP tools (`nodal_browser`).
//!
//! Serves local browser observation tools (`list_pages`, `screenshot`, `console_logs`,
//! `network_failures`, `dom_snapshot`) and opt-in interactive tools (`navigate`, `click`,
//! `fill`) over an isolated `/mcp-browser/{browser_context_id}` endpoint with its own
//! random 256-bit Bearer token.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_variables, clippy::unused_async)
)]

#[cfg(any(test, not(feature = "mac-app-store")))]
use serde_json::{Value, json};

#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::browser::cdp_client::MAX_BROWSER_TOOL_RESPONSE_CHARS;
#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::browser::chrome_launcher::BrowserProfileMode;
#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::browser::url_policy::wrap_untrusted_browser_content;
#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::browser::{BrowserBridgeState, BrowserMcpMode};

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) const BROWSER_MCP_SERVER_NAME: &str = "nodal_browser";

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Clone)]
pub(crate) struct BrowserMcpContext {
    pub browser_bearer_token: String,
    pub mode: BrowserMcpMode,
    pub bridge: BrowserBridgeState,
    pub default_preview_url: Option<String>,
    pub profile_mode: BrowserProfileMode,
    pub repo_key: Option<String>,
    pub binary_path: Option<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
pub(crate) fn browser_mcp_tool_schemas(mode: BrowserMcpMode) -> Value {
    let mut tools = vec![
        json!({
            "name": "nodal_browser_list_pages",
            "description": "List open tabs in the managed Preview Chrome instance and whether each tab is permitted by the local preview URL policy.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "nodal_browser_screenshot",
            "description": "Capture a PNG screenshot of an allowed Preview Chrome page (or a specific CSS selector) and save it locally so you can inspect it visually via its returned filePath.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId from nodal_browser_list_pages." },
                    "selector": { "type": "string", "description": "Optional CSS selector to clip the screenshot around a specific element." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "nodal_browser_console_logs",
            "description": "Read recent Console messages and uncaught exceptions from an allowed Preview Chrome page. Output is wrapped in <untrusted_browser_content>.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." },
                    "level": { "type": "string", "enum": ["all", "error", "warning", "warn", "log", "info"], "description": "Optional log level filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max entries to return (default 40)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "nodal_browser_network_failures",
            "description": "Read recent failed or HTTP 4xx/5xx network requests observed on an allowed Preview Chrome page. Sensitive headers and query secrets are redacted.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max entries to return (default 40)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "nodal_browser_dom_snapshot",
            "description": "Return a bounded compact accessibility tree (or outerHTML for a CSS selector) of an allowed Preview Chrome page, wrapped in <untrusted_browser_content>.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." },
                    "selector": { "type": "string", "description": "Optional CSS selector to inspect a specific subtree." }
                },
                "additionalProperties": false
            }
        }),
    ];

    if mode == BrowserMcpMode::Interactive {
        tools.push(json!({
            "name": "nodal_browser_navigate",
            "description": "Navigate an allowed Preview Chrome tab to a policy-permitted URL (localhost/127.0.0.1 by default, or session-allowlisted origins).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "Target http:// or https:// URL allowed by the local preview policy." },
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." }
                },
                "required": ["url"],
                "additionalProperties": false
            }
        }));
        tools.push(json!({
            "name": "nodal_browser_click",
            "description": "Click a visible element matching a CSS selector on an allowed Preview Chrome page using native mouse input events.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector of the element to click." },
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." }
                },
                "required": ["selector"],
                "additionalProperties": false
            }
        }));
        tools.push(json!({
            "name": "nodal_browser_fill",
            "description": "Focus an input/textarea matching a CSS selector and insert text on an allowed Preview Chrome page.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector of the input element." },
                    "value": { "type": "string", "description": "Text value to insert." },
                    "clear_first": { "type": "boolean", "description": "Whether to clear existing text before typing (default true)." },
                    "target_id": { "type": "string", "description": "Optional Chrome page targetId." }
                },
                "required": ["selector", "value"],
                "additionalProperties": false
            }
        }));
    }

    Value::Array(tools)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
pub(crate) async fn execute_browser_mcp_tool(
    ctx: &BrowserMcpContext,
    tool_name: &str,
    args: Value,
) -> Result<Value, String> {
    let target_id = args.get("target_id").and_then(Value::as_str);

    match tool_name {
        "nodal_browser_list_pages" => {
            if let Ok((cdp, origins, _)) = ctx.bridge.get_active_cdp_context().await {
                let pages = cdp.list_pages(&origins).await?;
                Ok(json!({
                    "running": true,
                    "mode": ctx.mode,
                    "pages": pages,
                }))
            } else {
                Ok(json!({
                    "running": false,
                    "mode": ctx.mode,
                    "pages": [],
                    "defaultPreviewUrl": ctx.default_preview_url,
                    "hint": "Preview Chrome has not been launched yet. Calling nodal_browser_navigate (in Interactive mode) or any observation tool when a local dev server port is detected will auto-launch it."
                }))
            }
        }
        "nodal_browser_screenshot" => {
            let selector = args.get("selector").and_then(Value::as_str);
            let (cdp, origins, screenshot_dir) = resolve_or_autolaunch_cdp(ctx).await?;
            let shot = cdp
                .capture_screenshot(target_id, selector, &screenshot_dir, &origins)
                .await?;
            // Return local filePath & metadata without the giant base64 blob so LLM context stays compact.
            Ok(json!({
                "targetId": shot.target_id,
                "url": shot.url,
                "title": shot.title,
                "filePath": shot.file_path,
                "width": shot.width,
                "height": shot.height,
                "capturedAt": shot.captured_at,
                "note": "Screenshot saved locally as PNG. Inspect the image at filePath."
            }))
        }
        "nodal_browser_console_logs" => {
            let level = args.get("level").and_then(Value::as_str);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(40)
                .clamp(1, 100);
            let (cdp, origins, _) = resolve_or_autolaunch_cdp(ctx).await?;
            let diag = cdp
                .get_diagnostics(target_id, level, limit, &origins)
                .await?;
            let formatted = serde_json::to_string_pretty(&diag.console_logs)
                .unwrap_or_else(|_| "[]".to_string());
            let wrapped = wrap_untrusted_browser_content(
                &diag.url,
                &formatted,
                MAX_BROWSER_TOOL_RESPONSE_CHARS,
            );
            Ok(json!({
                "targetId": diag.target_id,
                "url": diag.url,
                "title": diag.title,
                "count": diag.console_logs.len(),
                "consoleLogs": wrapped,
            }))
        }
        "nodal_browser_network_failures" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(40)
                .clamp(1, 100);
            let (cdp, origins, _) = resolve_or_autolaunch_cdp(ctx).await?;
            let diag = cdp
                .get_diagnostics(target_id, None, limit, &origins)
                .await?;
            let formatted = serde_json::to_string_pretty(&diag.network_failures)
                .unwrap_or_else(|_| "[]".to_string());
            let wrapped = wrap_untrusted_browser_content(
                &diag.url,
                &formatted,
                MAX_BROWSER_TOOL_RESPONSE_CHARS,
            );
            Ok(json!({
                "targetId": diag.target_id,
                "url": diag.url,
                "title": diag.title,
                "count": diag.network_failures.len(),
                "networkFailures": wrapped,
            }))
        }
        "nodal_browser_dom_snapshot" => {
            let selector = args.get("selector").and_then(Value::as_str);
            let (cdp, origins, _) = resolve_or_autolaunch_cdp(ctx).await?;
            let (page, snapshot) = cdp.get_dom_snapshot(target_id, selector, &origins).await?;
            Ok(json!({
                "targetId": page.target_id,
                "url": page.url,
                "title": page.title,
                "snapshot": snapshot,
            }))
        }
        "nodal_browser_navigate" => {
            ensure_interactive_mode(ctx.mode, tool_name)?;
            let url = args
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| "invalid_params::Missing required 'url' parameter.".to_string())?;
            let (cdp, origins, _, just_launched) = ctx
                .bridge
                .ensure_active_cdp_context(
                    Some(url),
                    ctx.profile_mode,
                    ctx.repo_key.as_deref(),
                    ctx.binary_path.as_deref(),
                )
                .await?;
            let page = if just_launched {
                let pages = cdp.list_pages(&origins).await?;
                pages.into_iter().find(|p| p.allowed).ok_or_else(|| {
                    "no_allowed_page::Launched Chrome did not open an allowed page.".to_string()
                })?
            } else {
                cdp.navigate(target_id, url, &origins).await?
            };
            Ok(json!({
                "navigated": true,
                "autoLaunched": just_launched,
                "page": page,
            }))
        }
        "nodal_browser_click" => {
            ensure_interactive_mode(ctx.mode, tool_name)?;
            let selector = args
                .get("selector")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    "invalid_params::Missing required 'selector' parameter.".to_string()
                })?;
            let (cdp, origins, _) = resolve_or_autolaunch_cdp(ctx).await?;
            cdp.click_element(target_id, selector, &origins).await
        }
        "nodal_browser_fill" => {
            ensure_interactive_mode(ctx.mode, tool_name)?;
            let selector = args
                .get("selector")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    "invalid_params::Missing required 'selector' parameter.".to_string()
                })?;
            let value = args
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| "invalid_params::Missing required 'value' parameter.".to_string())?;
            let clear_first = args
                .get("clear_first")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let (cdp, origins, _) = resolve_or_autolaunch_cdp(ctx).await?;
            cdp.fill_element(target_id, selector, value, clear_first, &origins)
                .await
        }
        _ => Err(format!(
            "unknown_tool::Unknown browser MCP tool: {tool_name}"
        )),
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn resolve_or_autolaunch_cdp(
    ctx: &BrowserMcpContext,
) -> Result<
    (
        std::sync::Arc<crate::browser::cdp_client::CdpClient>,
        Vec<String>,
        std::path::PathBuf,
    ),
    String,
> {
    if let Ok(active) = ctx.bridge.get_active_cdp_context().await {
        return Ok(active);
    }
    if let Some(url) = ctx
        .default_preview_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (cdp, origins, dir, _) = ctx
            .bridge
            .ensure_active_cdp_context(
                Some(url),
                ctx.profile_mode,
                ctx.repo_key.as_deref(),
                ctx.binary_path.as_deref(),
            )
            .await?;
        return Ok((cdp, origins, dir));
    }
    ctx.bridge.get_active_cdp_context().await
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn ensure_interactive_mode(mode: BrowserMcpMode, tool_name: &str) -> Result<(), String> {
    if mode != BrowserMcpMode::Interactive {
        return Err(format!(
            "mode_restricted::Tool '{tool_name}' requires Interactive browser bridge mode. Current session is Observe-Only."
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemas_hide_interactive_tools_in_observe_only_mode() {
        let observe = browser_mcp_tool_schemas(BrowserMcpMode::ObserveOnly);
        let observe_names: Vec<&str> = observe
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(observe_names.len(), 5);
        assert!(observe_names.contains(&"nodal_browser_screenshot"));
        assert!(!observe_names.contains(&"nodal_browser_click"));

        let interactive = browser_mcp_tool_schemas(BrowserMcpMode::Interactive);
        let interactive_names: Vec<&str> = interactive
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(interactive_names.len(), 8);
        assert!(interactive_names.contains(&"nodal_browser_navigate"));
        assert!(interactive_names.contains(&"nodal_browser_click"));
        assert!(interactive_names.contains(&"nodal_browser_fill"));
    }

    #[tokio::test]
    async fn observe_only_mode_rejects_interactive_calls_fail_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = BrowserMcpContext {
            browser_bearer_token: "test-token".into(),
            mode: BrowserMcpMode::ObserveOnly,
            bridge: BrowserBridgeState::new(tmp.path()),
            default_preview_url: None,
            profile_mode: BrowserProfileMode::Ephemeral,
            repo_key: None,
            binary_path: None,
        };
        for tool in [
            "nodal_browser_navigate",
            "nodal_browser_click",
            "nodal_browser_fill",
        ] {
            let err = execute_browser_mcp_tool(&ctx, tool, json!({}))
                .await
                .unwrap_err();
            assert!(
                err.contains("mode_restricted"),
                "expected mode_restricted for {tool}, got: {err}"
            );
        }
    }
}
