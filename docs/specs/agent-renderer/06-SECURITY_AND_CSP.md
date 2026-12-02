# 06 — 安全、严格 CSP 与后端图片预览参考实现

Agent 输出属于**不可信外部内容（Untrusted Model Output）**，可能包含提示词注入诱导生成的恶意链接、伪装图片路径或控制字符。渲染系统在前端与后端必须同时建立纵深防御。

## 1. 前端安全红线

1. **零 `dangerouslySetInnerHTML`**：所有 Markdown 文本、代码行、Mermaid SVG 节点文字均作为 React 转义文本渲染。
2. **严格 CSP 策略**：推荐桌面端与 Web 端启用 `img-src 'self' data: blob:`，不加载任意外链追踪像素。
3. **禁止 SVG Data URI**：`ImageBlockCard` 仅放行 `data:image/(png|jpeg|jpg|webp|gif);base64,` 与 `blob:`，严格拒绝 `data:image/svg+xml` 与 `.svg` 文件预览。
4. **终端防注入清洗**：向终端发送 Shell 代码块前必须调用 `sanitizeShellSnippet` / `stripTerminalControlChars`，剥离 CSI/OSC 转义序列（含 `\x1b[201~` bracketed-paste 逃逸）与 C0/C1 控制字节。

---

## 2. 本地图片预览后端安全 7 条红线

若宿主后端暴露 `resolveLocalImage(worktreePath, imagePath)`（如 Tauri Command、Electron IPC 或本地 HTTP 代理），必须全部满足：

1. **服务端白名单根目录校验**：拒绝信任前端任意 `worktreePath`，必须比对服务端已授权的工作区目录列表；**严禁放行 `/tmp` 或 `std::env::temp_dir()`**（防多用户环境与提示词注入窃取临时文件）。
2. **零存在性侧信道与 Windows NTLM 防护**：在触碰磁盘前先拒绝 UNC（`\\` / `//`）与非本机 `file://` authority，纯词法剥离根目录并拒绝越界 `..`，所有越界路径统一返回 `permission_denied`。
3. **RFC 3986 全量解码**：仅对 `file://`（忽略大小写，仅允许 `file:///` 与 `file://localhost/`）执行 UTF-8 percent-decode，拒绝 `%00` 空字节，先剥离 `?query` 与 `#fragment`，Windows 剥离 `/C:/` 前导 `/`。
4. **沙盒书签授权（macOS App Store）**：打开目录前先获取 security-scoped bookmark（如 `file_access::access(root)`）。
5. **抗 TOCTOU 软链逃逸与 FIFO 阻塞**：基于目录句柄（`cap-std::fs::Dir`）逐级 `FollowSymlinks::No` 遍历，最终打开文件时设置 `FollowSymlinks::No` + Unix `OFlags::NONBLOCK`，并对打开后的 fd 校验 `metadata().is_file()`。
6. **有界读取与异步卸载**：使用 `file.take(MAX_PREVIEW_IMAGE_BYTES + 1)`（8 MiB）防止特殊文件或并发写造成 OOM，且在 `spawn_blocking` 后台线程执行。
7. **魔数嗅探而非仅信扩展名**：按前 12 字节验证真实栅格图片头并派生 MIME，拒绝将文本/配置文件改名 `.png` 偷读。

---

## 3. Rust 后端核心参考实现（可复用于 Tauri / Axum / Actix）

```rust
use base64::Engine as _;
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions as CapOpenOptions};
use std::io::Read as _;
use std::path::Path;

const MAX_PREVIEW_IMAGE_BYTES: u64 = 8 * 1024 * 1024;

pub fn sniff_preview_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Opens `relative_file` strictly beneath an already-authorized `root_dir` without
/// following symlinks or blocking on FIFOs, caps read at 8 MiB, and validates magic bytes.
pub fn read_bounded_image_data_uri(parent_dir: &Dir, filename: &Path) -> Result<String, String> {
    let before = parent_dir
        .symlink_metadata(filename)
        .map_err(|_| "not_found::Preview image file was not found.".to_string())?;
    if before.file_type().is_symlink() {
        return Err("permission_denied::Symlink preview target rejected.".into());
    }
    if !before.is_file() {
        return Err("invalid_input::Preview target is not a regular file.".into());
    }
    if before.len() > MAX_PREVIEW_IMAGE_BYTES {
        return Err("invalid_input::Image exceeds the 8 MB inline preview limit.".into());
    }

    let mut options = CapOpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed());
    }
    let file = parent_dir
        .open_with(filename, &options)
        .map_err(|_| "io_error::Failed to open preview image file.".to_string())?;
    if !file
        .metadata()
        .map_err(|_| "io_error::Failed to inspect preview image metadata.".to_string())?
        .is_file()
    {
        return Err("invalid_input::Preview target is not a regular file.".into());
    }

    let mut bytes = Vec::with_capacity(usize::try_from(before.len()).unwrap_or(0));
    file.take(MAX_PREVIEW_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "io_error::Failed to read preview image file.".to_string())?;
    if bytes.len() as u64 > MAX_PREVIEW_IMAGE_BYTES {
        return Err("invalid_input::Image exceeds the 8 MB inline preview limit.".into());
    }
    let Some(mime) = sniff_preview_image_mime(&bytes) else {
        return Err("invalid_input::Unsupported image format for preview.".into());
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}
```
