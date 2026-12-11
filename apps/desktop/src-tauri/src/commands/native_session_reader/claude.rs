//! Read the Claude Code profile's local JSONL transcripts without launching Claude.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use super::{
    ExternalSession, MAX_MESSAGE_CHARS, NativePreviewItem, PAGE_SIZE, ProjectScope,
    SESSION_UNAVAILABLE, bounded_text, images,
};

const SAMPLE_BYTES: u64 = 64 * 1024;
const MAX_LINE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES: u64 = 128 * 1024 * 1024;
const READ_FAILED: &str = "reader_unavailable::Could not read the Claude Code transcript.";

fn project_dirs(profile: &Path) -> Result<Vec<PathBuf>, String> {
    let projects = profile.join("projects");
    let dirs = match fs::read_dir(&projects) {
        Ok(dirs) => dirs,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(READ_FAILED.into()),
    };
    Ok(dirs
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect())
}

fn project_prefix(root: &Path) -> String {
    let path = root.to_string_lossy();
    let path = path.strip_prefix(r"\\?\UNC\").map_or_else(
        || path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned(),
        |path| format!("\\\\{path}"),
    );
    path.nfc()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .take(200)
        .collect()
}

fn belongs_to_tree(name: &str, prefix: &str) -> bool {
    let Some((head, rest)) = name.split_at_checked(prefix.len()) else {
        return false;
    };
    let matches = head == prefix || (cfg!(windows) && head.eq_ignore_ascii_case(prefix));
    matches && (rest.is_empty() || rest.starts_with('-'))
}

fn is_session_entry(entry: &Value, id: &str) -> bool {
    entry["sessionId"].as_str() == Some(id) && entry["isSidechain"].as_bool() != Some(true)
}

fn message_text(entry: &Value, role: &str) -> Option<String> {
    if entry["isMeta"].as_bool() == Some(true) {
        return None;
    }
    let content = &entry["message"]["content"];
    let text = if let Some(text) = content.as_str() {
        bounded_text(text, MAX_MESSAGE_CHARS)
    } else {
        let parts =
            content
                .as_array()?
                .iter()
                .filter_map(|block| match block["type"].as_str()? {
                    "text" => block["text"].as_str(),
                    "document" if role == "user" => Some("[document]"),
                    _ => None,
                });
        let joined = parts
            .scan(0, |count, part| {
                if *count >= MAX_MESSAGE_CHARS {
                    return None;
                }
                let part = bounded_text(part, MAX_MESSAGE_CHARS - *count);
                *count += part.chars().count() + 2;
                Some(part)
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        bounded_text(&joined, MAX_MESSAGE_CHARS)
    };
    (!text.trim().is_empty()
        && !text.starts_with("<local-command-stdout>")
        && !text.starts_with("<local-command-caveat>")
        && !text.starts_with("<session-start-hook>"))
    .then_some(text)
}

fn metadata(path: &Path, id: &str, updated_at: i64) -> Option<ExternalSession> {
    let mut file = File::open(path).ok()?;
    let mut head = Vec::new();
    Read::by_ref(&mut file)
        .take(SAMPLE_BYTES)
        .read_to_end(&mut head)
        .ok()?;
    let mut tail = Vec::new();
    let size = file.metadata().ok()?.len();
    if size > SAMPLE_BYTES {
        file.seek(SeekFrom::Start(size.saturating_sub(SAMPLE_BYTES)))
            .ok()?;
        file.take(SAMPLE_BYTES).read_to_end(&mut tail).ok()?;
    }
    let mut cwd = None;
    let mut created_at = None;
    let mut custom_title = None;
    let mut generated_title = None;
    let mut first_prompt = None;
    for (from_head, line) in head
        .split(|byte| *byte == b'\n')
        .map(|line| (true, line))
        .chain(
            tail.split(|byte| *byte == b'\n')
                .skip(1)
                .map(|line| (false, line)),
        )
    {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if is_session_entry(&entry, id) {
            if let Some(path) = entry["cwd"].as_str() {
                cwd = Some(PathBuf::from(path));
            }
            if from_head && created_at.is_none() {
                created_at = entry["timestamp"]
                    .as_str()
                    .and_then(|timestamp| DateTime::parse_from_rfc3339(timestamp).ok())
                    .map(|date| date.timestamp_millis());
            }
            if first_prompt.is_none() && entry["type"] == "user" {
                first_prompt = message_text(&entry, "user");
            }
        }
        if entry["sessionId"]
            .as_str()
            .is_some_and(|session| session != id)
        {
            continue;
        }
        match entry["type"].as_str() {
            Some("custom-title") => custom_title = entry["customTitle"].as_str().map(str::to_owned),
            Some("ai-title") => generated_title = entry["aiTitle"].as_str().map(str::to_owned),
            Some("summary") if generated_title.is_none() => {
                generated_title = entry["summary"].as_str().map(str::to_owned);
            }
            _ => (),
        }
    }
    let title = custom_title
        .filter(|title| !title.trim().is_empty())
        .or(generated_title.filter(|title| !title.trim().is_empty()))
        .or(first_prompt)
        .unwrap_or_default();
    Some(ExternalSession {
        id: id.to_owned(),
        cwd: cwd?,
        title: bounded_text(
            title
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .trim(),
            180,
        ),
        updated_at,
        created_at,
    })
}

pub(super) fn discover(
    profile: &Path,
    scope: &ProjectScope,
    cursor: Option<&str>,
) -> Result<(Vec<ExternalSession>, Option<String>), String> {
    let before: Option<(i64, String)> = cursor
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| "invalid_input::Invalid Claude Code discovery cursor.")?;
    let prefixes = scope
        .worktrees
        .iter()
        .map(|tree| project_prefix(&tree.path))
        .collect::<Vec<_>>();
    let custom_dir = std::env::var("CLAUDE_CODE_PROJECT_DIR_NAME").ok();
    let mut candidates = Vec::new();
    for dir in project_dirs(profile)? {
        let Some(name) = dir.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if custom_dir.as_deref() != Some(name)
            && !prefixes.iter().any(|prefix| belongs_to_tree(name, prefix))
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            let Some(id) = session_file_id(&path) else {
                continue;
            };
            let Ok(info) = entry.metadata() else { continue };
            if !info.is_file() || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Ok(modified) = info.modified() else {
                continue;
            };
            let key = (
                DateTime::<Utc>::from(modified).timestamp_millis(),
                id.to_owned(),
            );
            if before.as_ref().is_none_or(|before| key < *before) {
                candidates.push((key, path));
            }
        }
    }
    candidates.sort_unstable_by(|left, right| right.0.cmp(&left.0));
    let mut candidates = candidates.into_iter().peekable();
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    let mut last = None;
    for ((updated_at, id), path) in candidates.by_ref().take(PAGE_SIZE * 5) {
        if let Some(session) = metadata(&path, &id, updated_at)
            && scope.match_cwd(&session.cwd).is_some()
            && seen.insert(id.clone())
        {
            sessions.push(session);
        }
        last = Some((updated_at, id));
        if sessions.len() == PAGE_SIZE {
            break;
        }
    }
    let next = last
        .filter(|_| candidates.peek().is_some())
        .map(|key| serde_json::to_string(&key))
        .transpose()
        .map_err(|_| READ_FAILED)?;
    Ok((sessions, next))
}

fn session_file_id(path: &Path) -> Option<&str> {
    let id = path.file_stem()?.to_str()?;
    (path.extension()?.to_str()? == "jsonl" && uuid::Uuid::parse_str(id).is_ok()).then_some(id)
}

pub(super) fn find(profile: &Path, id: &str, cwd: &Path) -> Result<PathBuf, String> {
    uuid::Uuid::parse_str(id).map_err(|_| SESSION_UNAVAILABLE)?;
    let cwd = cwd.canonicalize().map_err(|_| SESSION_UNAVAILABLE)?;
    for dir in project_dirs(profile)? {
        let path = dir.join(format!("{id}.jsonl"));
        if path.symlink_metadata().is_ok_and(|info| info.is_file())
            && let Some(session) = metadata(&path, id, 0)
            && session.cwd.canonicalize().as_ref().ok() == Some(&cwd)
        {
            return Ok(path);
        }
    }
    Err(SESSION_UNAVAILABLE.into())
}

struct Entry {
    id: String,
    parent: Option<String>,
    item: Option<NativePreviewItem>,
    message: bool,
}

pub(super) fn read(path: &Path, id: &str) -> Result<Vec<NativePreviewItem>, String> {
    let file = File::open(path).map_err(|_| READ_FAILED)?;
    if file.metadata().map_err(|_| READ_FAILED)?.len() > MAX_TRANSCRIPT_BYTES {
        return Err(
            "preview_too_large::The Claude Code transcript exceeds the preview size limit.".into(),
        );
    }
    let mut lines = BufReader::new(file.take(MAX_TRANSCRIPT_BYTES));
    let mut entries = Vec::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        let size = (&mut lines)
            .take(MAX_LINE_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| READ_FAILED)?;
        if size == 0 {
            break;
        }
        if size as u64 > MAX_LINE_BYTES {
            if !line.ends_with(b"\n") {
                lines.skip_until(b'\n').map_err(|_| READ_FAILED)?;
            }
            continue;
        }
        let Ok(entry) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if !is_session_entry(&entry, id) {
            continue;
        }
        let Some(id) = entry["uuid"].as_str() else {
            continue;
        };
        let role = match entry["type"].as_str() {
            Some("user") => Some("user"),
            Some("assistant") => Some("assistant"),
            _ => None,
        };
        entries.push(Entry {
            id: id.to_owned(),
            parent: entry["parentUuid"].as_str().map(str::to_owned),
            item: role.and_then(|role| {
                if entry["isMeta"].as_bool() == Some(true) {
                    return None;
                }
                let mut images = entry["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "image")
                    .take(images::MAX_IMAGES)
                    .map(images::claude_image)
                    .collect::<Vec<_>>();
                let mut text = message_text(&entry, role).unwrap_or_default();
                if role == "user"
                    && images.is_empty()
                    && let Some(path) = text
                        .trim()
                        .strip_prefix("[Image: source: ")
                        .and_then(|source| source.strip_suffix(']'))
                        .filter(|source| {
                            source.len() <= 4096 && !source.chars().any(char::is_control)
                        })
                {
                    images.push(Some(path.to_owned()));
                    text.clear();
                }
                (!text.is_empty() || !images.is_empty()).then(|| NativePreviewItem {
                    id: id.to_owned(),
                    role,
                    text,
                    images,
                })
            }),
            message: role.is_some(),
        });
    }
    // Claude appends alternate branches after rewinds. The most recent message's
    // parent chain is the conversation currently visible in Claude Code.
    if entries.iter().all(|entry| entry.parent.is_none()) {
        return Ok(entries.into_iter().filter_map(|entry| entry.item).collect());
    }
    let mut cursor = entries.iter().rposition(|entry| entry.message);
    let mut parents = entries
        .iter()
        .enumerate()
        .map(|(index, entry)| (entry.id.clone(), index))
        .collect::<HashMap<_, _>>();
    let mut items = Vec::new();
    while let Some(index) = cursor {
        let entry = &mut entries[index];
        parents.remove(&entry.id);
        cursor = entry
            .parent
            .as_ref()
            .and_then(|id| parents.get(id).copied());
        items.extend(entry.item.take());
    }
    items.reverse();
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn keeps_images_in_input_and_output_messages_without_text() {
        let mut transcript = tempfile::NamedTempFile::new().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        for role in ["user", "assistant"] {
            writeln!(transcript, "{}", json!({"type":role,"sessionId":id,"uuid":role,
                "message":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":images::TEST_PNG}}]}
            })).unwrap();
        }
        let items = read(transcript.path(), &id).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!((items[0].role, items[1].role), ("user", "assistant"));
        assert!(
            items
                .iter()
                .all(|item| item.text.is_empty() && item.images[0].is_some())
        );
    }

    #[test]
    fn discovers_verified_project_transcripts_and_reads_the_active_message_chain() {
        let fixture = tempfile::tempdir().unwrap();
        let profile = fixture.path().join("profile");
        let project = fixture.path().join("repo");
        let child = project.join("frontend");
        let adjacent = fixture.path().join("repo-copy");
        for path in [&child, &adjacent] {
            fs::create_dir_all(path).unwrap();
        }
        let scope = crate::commands::local_agent_sessions::project_scope(&project).unwrap();
        let directory = profile
            .join("projects")
            .join(project_prefix(&child.canonicalize().unwrap()));
        fs::create_dir_all(&directory).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let entries = [
            json!({"type":"user","sessionId":id,"uuid":"question","parentUuid":null,"cwd":child,
                "timestamp":"2026-10-10T00:00:00Z","message":{"content":"Check this project"}}),
            json!({"type":"assistant","sessionId":id,"uuid":"discarded","parentUuid":"question",
                "message":{"content":[{"type":"text","text":"Old branch"}]}}),
            json!({"type":"assistant","sessionId":id,"uuid":"current","parentUuid":"question",
                "message":{"content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"## Current report"}]}}),
            json!({"type":"custom-title","sessionId":id,"customTitle":"Review this project"}),
        ];
        let transcript = directory.join(format!("{id}.jsonl"));
        fs::write(
            &transcript,
            entries
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let outside_id = uuid::Uuid::new_v4().to_string();
        fs::write(directory.join(format!("{outside_id}.jsonl")), json!({
            "type":"user","sessionId":outside_id,"uuid":"outside","cwd":adjacent,"message":{"content":"Other clone"},
        }).to_string()).unwrap();

        let (sessions, next) = discover(&profile, &scope, None).unwrap();
        assert!(next.is_none());
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "Review this project");
        let resolved = find(&profile, &id, &child).unwrap();
        assert_eq!(resolved, transcript);
        assert!(find(&profile, &outside_id, &child).is_err());
        let items = read(&transcript, &id).unwrap();
        assert_eq!(
            items
                .iter()
                .map(|item| item.text.as_str())
                .collect::<Vec<_>>(),
            ["Check this project", "## Current report"]
        );
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        writeln!(
            file,
            "\n{}",
            json!({
                "type":"user","sessionId":id,"uuid":"moved","parentUuid":"current","cwd":adjacent,
                "message":{"content":"Moved to another project"},
            })
        )
        .unwrap();
        assert!(find(&profile, &id, &child).is_err());
    }
}
