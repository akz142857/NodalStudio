use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;

use crate::commands::agent_cli_driver::{
    MAX_PREVIEW_IMAGE_BYTES, read_preview_image_data_uri_in_root, sniff_preview_image_mime,
};

pub(in crate::commands) const MAX_IMAGES: usize = 4;

#[cfg(test)]
pub(in crate::commands) const TEST_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAdsAAAAASUVORK5CYII=";

fn inline_image(data: &str, declared_mime: Option<&str>) -> Option<String> {
    let limit = usize::try_from(MAX_PREVIEW_IMAGE_BYTES).ok()?;
    if data.len() > limit.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    let mime = sniff_preview_image_mime(&bytes)?;
    if bytes.len() > limit || declared_mime.is_some_and(|declared| declared != mime) {
        return None;
    }
    Some(format!("data:{mime};base64,{data}"))
}

fn data_url(src: &str) -> Option<String> {
    let (header, data) = src.split_once(',')?;
    let mime = header.strip_prefix("data:")?.strip_suffix(";base64")?;
    inline_image(data, Some(mime))
}

fn local_source(path: &str) -> Option<String> {
    (!path.is_empty() && path.len() <= 4096 && !path.chars().any(char::is_control))
        .then(|| path.to_owned())
}

pub(in crate::commands) fn codex_input(part: &Value) -> Option<String> {
    if part["type"] == "image" {
        return data_url(part["url"].as_str()?);
    }
    let source = part["path"].as_str()?;
    let path = Path::new(source);
    if is_codex_clipboard_path(path) {
        return codex_clipboard_file(source);
    }
    local_source(source)
}

fn is_codex_clipboard_path(path: &Path) -> bool {
    path.file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("codex-clipboard-"))
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

pub(in crate::commands) fn codex_clipboard_file(source: &str) -> Option<String> {
    let path = Path::new(source);
    if is_codex_clipboard_path(path) {
        // Clipboard files from the structured user item may live in the OS temp directory.
        // Read only a direct child with the provider's clipboard naming convention.
        let temp = std::env::temp_dir();
        let parent = path.parent()?.canonicalize().ok()?;
        if parent == temp.canonicalize().ok()? {
            return read_preview_image_data_uri_in_root(&temp, source).ok();
        }
    }
    None
}

pub(in crate::commands) fn codex_output(item: &Value) -> Option<String> {
    match item["type"].as_str()? {
        "imageGeneration" if item["status"] == "completed" => item["savedPath"]
            .as_str()
            .and_then(local_source)
            .or_else(|| {
                let result = item["result"].as_str()?;
                data_url(result).or_else(|| inline_image(result, None))
            }),
        _ => None,
    }
}

pub(in crate::commands) fn claude_image(block: &Value) -> Option<String> {
    let source = &block["source"];
    if source["type"] != "base64" {
        return None;
    }
    inline_image(
        source["data"].as_str()?,
        Some(source["media_type"].as_str()?),
    )
}

pub(super) fn acp_image(block: &Value) -> Option<String> {
    inline_image(block["data"].as_str()?, Some(block["mimeType"].as_str()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_provider_images_and_rejects_remote_urls_and_invalid_formats() {
        let expected = format!("data:image/png;base64,{TEST_PNG}");
        assert_eq!(
            codex_input(&json!({"type":"image","url":expected})).as_deref(),
            Some(expected.as_str())
        );
        assert_eq!(
            codex_output(&json!({"type":"imageGeneration","status":"completed","result":TEST_PNG}))
                .as_deref(),
            Some(expected.as_str())
        );
        assert_eq!(claude_image(&json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":TEST_PNG}})).as_deref(), Some(expected.as_str()));
        assert_eq!(
            acp_image(&json!({"type":"image","mimeType":"image/png","data":TEST_PNG})).as_deref(),
            Some(expected.as_str())
        );
        assert!(
            acp_image(&json!({"type":"image","mimeType":"image/svg+xml","data":TEST_PNG}))
                .is_none()
        );
        assert!(
            codex_input(&json!({"type":"image","url":"https://example.test/image.png"})).is_none()
        );
    }

    #[test]
    fn recovers_an_existing_codex_clipboard_file_and_keeps_a_missing_one_unavailable() {
        use std::io::Write as _;
        let uuid = uuid::Uuid::new_v4();
        let mut file = tempfile::Builder::new()
            .prefix(&format!("codex-clipboard-{uuid}"))
            .rand_bytes(0)
            .suffix(".png")
            .tempfile_in(std::env::temp_dir())
            .unwrap();
        file.write_all(&STANDARD.decode(TEST_PNG).unwrap()).unwrap();
        let item = json!({"type":"localImage","path":file.path()});
        assert!(codex_input(&item).is_some_and(|src| src.starts_with("data:image/png;")));
        file.close().unwrap();
        assert!(codex_input(&item).is_none());
    }
}
