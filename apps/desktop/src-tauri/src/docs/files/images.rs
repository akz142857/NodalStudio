use super::{StagedItem, parent, publish_item, with_copy_stage};
use crate::code_view::files::MAX_IMAGE_BYTES;
use crate::text_file::{self, MAX_TEXT};
use base64::{Engine, engine::general_purpose::STANDARD};
use cap_fs_ext::DirExt;
use cap_std::fs::{Dir, OpenOptions};
use std::{io::Write, path::Path};
use tauri::{http::HeaderMap, ipc::InvokeBody};
use uuid::Uuid;

const INVALID: &str = "imageInvalid";
const LARGE: &str = "imageLarge";

pub(in crate::docs) fn request(
    headers: &HeaderMap,
    body: &InvokeBody,
) -> Result<(Uuid, String, Vec<u8>), String> {
    let InvokeBody::Raw(bytes) = body else {
        return Err(INVALID.into());
    };
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(LARGE.into());
    }
    let id = headers
        .get("x-nodal-docs-id")
        .and_then(|v| v.to_str().ok()?.parse().ok())
        .ok_or("access")?;
    // HTTP headers must be ASCII even for non-ASCII document names.
    let path = headers
        .get("x-nodal-docs-path")
        .and_then(|v| STANDARD.decode(v.as_bytes()).ok())
        .and_then(|v| String::from_utf8(v).ok())
        .ok_or("invalid")?;
    Ok((id, path, bytes.clone()))
}

fn extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(LARGE.into());
    }
    if bytes.len() > 45
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        && bytes.ends_with(b"\x00\x00\x00\x00IEND\xae\x42\x60\x82")
    {
        Ok("png")
    } else if bytes.len() > 16 && bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9")
    {
        Ok("jpg")
    } else {
        Err(INVALID.into())
    }
}

pub(in crate::docs) fn save(
    dir: &Dir,
    root: &Path,
    path: &str,
    bytes: &[u8],
) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    let converted;
    #[cfg(target_os = "macos")]
    let bytes = if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        let limit = usize::try_from(MAX_IMAGE_BYTES).map_err(|_| LARGE)?;
        converted = macos_window::clipboard_bitmap_png(bytes, limit).ok_or(INVALID)?;
        &converted[..]
    } else {
        bytes
    };
    let ext = extension(bytes)?;
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    save_in_assets(dir, root, path, bytes, &format!("screenshot-{stamp}"), ext)
}

fn save_in_assets(
    dir: &Dir,
    root: &Path,
    path: &str,
    bytes: &[u8],
    stem: &str,
    ext: &str,
) -> Result<String, String> {
    if !super::is_text(path) || path.to_ascii_lowercase().ends_with(".txt") {
        return Err("invalid".into());
    }
    let (folder, document) = parent(dir, path)?;
    // Don't recreate a deleted or moved document's ancestors.
    text_file::load(&folder, &document, MAX_TEXT)?;
    if let Err(error) = folder.create_dir("assets")
        && error.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err("write".into());
    }
    let assets = folder
        .open_dir_nofollow("assets")
        .map_err(|_| "imageFolder")?;
    let prefix = path.rsplit_once('/').map_or("", |(p, _)| p);
    let destination = root.join(prefix).join("assets");
    with_copy_stage(&assets, |stage, name, created| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut writer = stage.open_with("item", &opts).map_err(|_| "write")?;
        created.push(StagedItem::new(
            "item",
            &writer.metadata().map_err(|_| "write")?,
        ));
        writer
            .write_all(bytes)
            .and_then(|()| writer.sync_all())
            .map_err(|_| "write")?;
        drop(writer);
        for n in 1..=1000 {
            let file = if n == 1 {
                format!("{stem}.{ext}")
            } else {
                format!("{stem}-{n}.{ext}")
            };
            match publish_item(stage, name, &assets, &destination, &file) {
                Ok(()) => {
                    return Ok(if prefix.is_empty() {
                        format!("assets/{file}")
                    } else {
                        format!("{prefix}/assets/{file}")
                    });
                }
                Err(err) if err == "exists" => {}
                Err(err) => return Err(err),
            }
        }
        Err("exists".into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const PNG: &[u8] = include_bytes!("../../../icons/icon.png");

    #[test]
    fn binary_request_and_preview_round_trip_in_markdown_folder() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        let id = Uuid::new_v4();
        let doc = "团队 (A) #1/说明.MARKDOWN";
        super::super::create_file(&dir, doc, "keep").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-nodal-docs-id", id.to_string().parse().unwrap());
        headers.insert("x-nodal-docs-path", STANDARD.encode(doc).parse().unwrap());
        let (owner, source, bytes) = request(&headers, &InvokeBody::Raw(PNG.to_vec())).unwrap();
        assert_eq!(owner, id);
        assert_eq!(source, doc);
        let path = save(&dir, temp.path(), &source, &bytes).unwrap();
        assert!(path.starts_with("团队 (A) #1/assets/screenshot-"));
        assert_eq!(Path::new(&path).extension().unwrap(), "png");
        assert_eq!(fs::read(temp.path().join(&path)).unwrap(), PNG);
        assert_eq!(
            super::super::media(&dir, &path).unwrap()["mime"],
            "image/png"
        );
        assert_eq!(dir.read_to_string(doc).unwrap(), "keep");
        assert!(request(&headers, &InvokeBody::Json(serde_json::json!([]))).is_err());
        headers.remove("x-nodal-docs-id");
        assert!(request(&headers, &InvokeBody::Raw(PNG.to_vec())).is_err());
    }

    #[test]
    fn repeated_pastes_do_not_replace_a_previous_image() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        dir.write("Note.md", "body").unwrap();
        dir.create_dir("assets").unwrap();
        dir.write("assets/screenshot.png", "old").unwrap();
        for n in 2..=3 {
            let path =
                save_in_assets(&dir, temp.path(), "Note.md", PNG, "screenshot", "png").unwrap();
            assert_eq!(path, format!("assets/screenshot-{n}.png"));
            assert_eq!(dir.read(path).unwrap(), PNG);
        }
        assert_eq!(dir.read("assets/screenshot.png").unwrap(), b"old");
        assert_eq!(dir.read_dir("assets").unwrap().count(), 3);
    }

    #[test]
    fn refuses_invalid_data_and_missing_or_non_markdown_targets() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        dir.write("note.md", "keep").unwrap();
        dir.write("note.txt", "keep").unwrap();
        for file in [
            "../note.md",
            "note.txt",
            "missing.md",
            "gone/old.md",
            ".nodal-doc-x.md",
        ] {
            assert!(save(&dir, temp.path(), file, PNG).is_err());
        }
        for data in [&PNG[..PNG.len() - 1], b"<svg/>", b"\xff\xd8\xff"] {
            assert_eq!(
                save(&dir, temp.path(), "note.md", data).unwrap_err(),
                INVALID
            );
        }
        assert_eq!(
            extension(&vec![0; 25 * 1024 * 1024 + 1]).unwrap_err(),
            LARGE
        );
        assert!(!dir.exists("assets"));
        assert!(!dir.exists("gone"));
        dir.write("assets", "keep").unwrap();
        assert_eq!(
            save(&dir, temp.path(), "note.md", PNG).unwrap_err(),
            "imageFolder"
        );
        assert_eq!(dir.read("assets").unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn never_writes_through_symlinked_attachment_or_document_folders() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        let outside = temp.path().join("other");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        let dir = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
        dir.write("note.md", "keep").unwrap();
        fs::write(outside.join("note.md"), "other").unwrap();
        for name in ["link", "assets"] {
            std::os::unix::fs::symlink(&outside, root.join(name)).unwrap();
        }
        for file in ["note.md", "link/note.md"] {
            assert!(save(&dir, &root, file, PNG).is_err());
        }
        assert_eq!(fs::read_dir(outside).unwrap().count(), 1);
    }
}
