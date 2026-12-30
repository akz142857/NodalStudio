//! Partial staging uses the exact index and worktree byte sequences.
//! The UI selects opaque IDs, never an editable patch or normalized line offset.
use std::{collections::HashSet, ops::Range, path::Path};

use git2::{AttrCheckFlags, AttrValue, DiffOptions, Patch};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{Change, ChangeKind, Comparison, Document, FileVersion, STALE, review_index};
use review_index::UNSUPPORTED;

const MAX_HUNKS: usize = 512;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StageHunk {
    pub(super) id: String,
    old_start: u32,
    new_start: u32,
    removed: String,
    added: String,
    #[serde(skip)]
    old_bytes: Range<usize>,
}

fn line_offsets(text: &str) -> Result<Vec<usize>, String> {
    let mut offsets = vec![0];
    let mut crlf = None;
    for line in text.split_inclusive('\n') {
        if let Some(body) = line.strip_suffix('\n') {
            let is_crlf = body.ends_with('\r');
            if crlf.replace(is_crlf).is_some_and(|old| old != is_crlf) {
                return Err(UNSUPPORTED.into());
            }
        }
        if line.strip_suffix("\r\n").unwrap_or(line).contains('\r') {
            return Err(UNSUPPORTED.into());
        }
        offsets.push(offsets.last().copied().unwrap_or_default() + line.len());
    }
    Ok(offsets)
}

fn line_range(offsets: &[usize], first: u32, count: u32) -> Result<Range<usize>, String> {
    // Unified diff positions an empty side after the preceding line, including line zero.
    let zero = if count == 0 {
        first
    } else {
        first.checked_sub(1).ok_or(UNSUPPORTED)?
    };
    let end = zero.checked_add(count).ok_or(UNSUPPORTED)?;
    Ok(*offsets.get(zero as usize).ok_or(UNSUPPORTED)?
        ..*offsets.get(end as usize).ok_or(UNSUPPORTED)?)
}

fn splice(
    before: &str,
    hunks: &[StageHunk],
    selected: Option<&HashSet<&str>>,
) -> Result<String, String> {
    let mut result = String::with_capacity(before.len());
    let mut cursor = 0;
    for hunk in hunks {
        if selected.is_some_and(|ids| !ids.contains(hunk.id.as_str())) {
            continue;
        }
        result.push_str(
            before
                .get(cursor..hunk.old_bytes.start)
                .ok_or(UNSUPPORTED)?,
        );
        result.push_str(&hunk.added);
        cursor = hunk.old_bytes.end;
    }
    result.push_str(before.get(cursor..).ok_or(UNSUPPORTED)?);
    Ok(result)
}

fn diff(path: &str, evidence: &str, before: &str, after: &str) -> Result<Vec<StageHunk>, String> {
    let old_offsets = line_offsets(before)?;
    let new_offsets = line_offsets(after)?;
    if before.contains('\n')
        && after.contains('\n')
        && before.contains("\r\n") != after.contains("\r\n")
    {
        return Err(UNSUPPORTED.into());
    }
    let changes = Patch::from_buffers(
        before.as_bytes(),
        None,
        after.as_bytes(),
        None,
        Some(DiffOptions::new().context_lines(0).interhunk_lines(0)),
    )
    .map_err(|_| UNSUPPORTED)?;
    if !(1..=MAX_HUNKS).contains(&changes.num_hunks()) {
        return Err(UNSUPPORTED.into());
    }
    let mut hunks = Vec::with_capacity(changes.num_hunks());
    for idx in 0..changes.num_hunks() {
        let (hunk, _) = changes.hunk(idx).map_err(|_| UNSUPPORTED)?;
        let old_bytes = line_range(&old_offsets, hunk.old_start(), hunk.old_lines())?;
        let new_bytes = line_range(&new_offsets, hunk.new_start(), hunk.new_lines())?;
        let mut digest = Sha256::new();
        digest.update(path.as_bytes());
        digest.update([0]);
        digest.update(evidence.as_bytes());
        digest.update(hunk.old_start().to_le_bytes());
        digest.update(hunk.old_lines().to_le_bytes());
        digest.update(hunk.new_start().to_le_bytes());
        digest.update(hunk.new_lines().to_le_bytes());
        let removed = before
            .get(old_bytes.clone())
            .ok_or(UNSUPPORTED)?
            .to_string();
        let added = after.get(new_bytes).ok_or(UNSUPPORTED)?.to_string();
        hunks.push(StageHunk {
            id: format!("{:x}", digest.finalize()),
            old_start: hunk.old_start(),
            new_start: hunk.new_start(),
            removed,
            added,
            old_bytes,
        });
    }
    if splice(before, &hunks, None)? != after {
        return Err(UNSUPPORTED.into());
    }
    Ok(hunks)
}

pub(super) fn preview(
    repo: &git2::Repository,
    change: &Change,
    document: &Document,
) -> Result<Vec<StageHunk>, String> {
    let (Some(FileVersion::Text(before)), FileVersion::Text(after)) =
        (&document.before, &document.after)
    else {
        return Err(UNSUPPORTED.into());
    };
    if !matches!(change.comparison, Some(Comparison::Unstaged))
        || !matches!(change.kind, ChangeKind::Modified)
        || change.previous_path.is_some()
        || document.worktree_mode != change.before.map(|blob| u32::from(blob.mode))
    {
        return Err(UNSUPPORTED.into());
    }
    let path = Path::new(&change.path);
    review_index::require_supported_filters(repo, path)?;
    for attribute in ["ident", "crlf", "eol"] {
        let value = repo
            .get_attr_bytes(path, attribute, AttrCheckFlags::FILE_THEN_INDEX)
            .map_err(|_| UNSUPPORTED)?;
        if !matches!(
            AttrValue::from_bytes(value),
            AttrValue::Unspecified | AttrValue::False
        ) {
            return Err(UNSUPPORTED.into());
        }
    }
    if before.contains('\r') || after.contains('\r') {
        let text = repo
            .get_attr_bytes(path, "text", AttrCheckFlags::FILE_THEN_INDEX)
            .map_err(|_| UNSUPPORTED)?;
        if !matches!(
            AttrValue::from_bytes(text),
            AttrValue::Unspecified | AttrValue::False
        ) || repo
            .config()
            .ok()
            .and_then(|cfg| cfg.get_string("core.autocrlf").ok())
            .is_some_and(|mode| !mode.eq_ignore_ascii_case("false"))
        {
            return Err(UNSUPPORTED.into());
        }
    }
    diff(
        &change.path,
        document.evidence.as_deref().ok_or(STALE)?,
        before,
        after,
    )
}

pub(super) fn stage(
    repo: &git2::Repository,
    change: &Change,
    document: &Document,
    ids: &[String],
) -> Result<git2::Oid, String> {
    let hunks = preview(repo, change, document)?;
    if ids.is_empty() || ids.len() > hunks.len() {
        return Err(STALE.into());
    }
    let selected: HashSet<_> = ids.iter().map(String::as_str).collect();
    if selected.len() != ids.len()
        || hunks
            .iter()
            .filter(|h| selected.contains(h.id.as_str()))
            .count()
            != ids.len()
    {
        return Err(STALE.into());
    }
    let Some(FileVersion::Text(before)) = &document.before else {
        return Err(STALE.into());
    };
    let result = splice(before, &hunks, Some(&selected))?;
    let oid = review_index::blob_for_stage(repo, Path::new(&change.path), &result)?;
    if repo.find_blob(oid).map_err(|_| STALE)?.content() != result.as_bytes() {
        return Err(UNSUPPORTED.into());
    }
    Ok(oid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunk_ranges_preserve_first_last_insert_delete_and_line_endings() {
        for (before, after, first_only) in [
            ("A\nB\nC", "前\nB\n后", "前\nB\nC"),
            ("A\r\nB\r\nC\r\n", "D\r\nB\r\nE\r\n", "D\r\nB\r\nC\r\n"),
            ("keep\nlast\n", "new\nkeep\n", "new\nkeep\nlast\n"),
            ("drop\nkeep\n", "keep\nend", "keep\n"),
            ("A\nB\nC", "a\nB\nC\n", "a\nB\nC"),
        ] {
            let pieces = diff("a", "v1", before, after).unwrap();
            assert_eq!(pieces.len(), 2);
            let selected = HashSet::from([pieces[0].id.as_str()]);
            assert_eq!(
                splice(before, &pieces, Some(&selected)).unwrap(),
                first_only
            );
            assert_eq!(splice(before, &pieces, None).unwrap(), after);
        }
        assert!(diff("a", "v1", "foo\r\nbar\n", "a\nb\n").is_err());
        assert!(diff("a", "v1", "foo\r\n", "a\n").is_err());
    }
}
