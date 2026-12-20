//! Evidence for a single approved submission. A sampled failure is never a pass.
use super::{
    Execution, PipelineTestCommand, Value, WorkspaceFingerprint,
    adapters::{self, ParsedStatus, ParsedTestReport},
    criteria::{self, FrozenCriterionRule},
    json,
};
use crate::commands::agent_cli_driver::{
    NativeToolOutcome, pipeline_test::ControlledTestReportCapture,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::delivery_evidence::StoredVerificationEvidence;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Default, Serialize, Deserialize, Debug, PartialEq, Eq)]
struct Report {
    cases: BTreeSet<String>,
    failures: BTreeMap<String, String>,
}

#[cfg(test)]
fn parse(text: &str, code: Option<i32>, root: &str) -> Option<Report> {
    let mut report = Report::default();
    if text.contains("[Earlier output truncated]") || text.len() > 50_000 {
        return None;
    }
    let body = text.trim();
    if body.starts_with('{') {
        let data: Value = serde_json::from_str(body).ok()?;
        if data["schema"] != "nodal.tests.v1" || data["complete"] != true {
            return None;
        }
        for case in data["cases"].as_array()? {
            let id = case["id"].as_str()?.trim();
            if id.is_empty() || !report.cases.insert(digest(id)) {
                return None;
            }
            match case["status"].as_str()? {
                "passed" => {}
                "failed" => {
                    let mut signature = Vec::new();
                    for field in ["location", "exception", "assertion"] {
                        let value = case[field].as_str()?.trim();
                        if value.is_empty() {
                            return None;
                        }
                        signature.push(value.replace(root, "."));
                    }
                    report
                        .failures
                        .insert(digest(id), digest(json!(signature).to_string()));
                }
                _ => return None,
            }
        }
    } else {
        report = parse_unittest(body, root)?;
    }
    if report.cases.is_empty() || code != Some(i32::from(!report.failures.is_empty())) {
        return None;
    }
    Some(report)
}

// Strict subset of Node's flat TAP reporter. A partial stream, skipped case,
// suite, diagnostic or ambiguous failure isn't evidence of a clean baseline.
#[cfg(test)]
fn parse_node_tap(text: &str, code: Option<i32>) -> Option<Report> {
    if code != Some(0) || text.len() > 50_000 || text.contains("[Earlier output truncated]") {
        return None;
    }
    let mut lines = text.trim().lines().peekable();
    if lines.next()? != "TAP version 13" {
        return None;
    }
    let mut report = Report::default();
    let duration = |line: &str, prefix: &str| {
        line.strip_prefix(prefix)
            .and_then(|s| s.parse::<f64>().ok())
            .is_some_and(|s| s.is_finite() && s >= 0.0)
    };
    while let Some(name) = lines.peek()?.strip_prefix("# Subtest: ") {
        let n = report.cases.len() + 1;
        lines.next();
        if name.trim().is_empty()
            || name.contains('#')
            || !report.cases.insert(digest(name))
            || lines.next()? != format!("ok {n} - {name}")
            || lines.next()? != "  ---"
            || !duration(lines.next()?, "  duration_ms: ")
            || lines.next()? != "  type: 'test'"
            || lines.next()? != "  ..."
        {
            return None;
        }
    }
    let count = report.cases.len();
    if count == 0
        || lines.next()? != format!("1..{count}")
        || lines.next()? != format!("# tests {count}")
        || lines.next()? != "# suites 0"
        || lines.next()? != format!("# pass {count}")
    {
        return None;
    }
    for summary in ["# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"] {
        if lines.next()? != summary {
            return None;
        }
    }
    (duration(lines.next()?, "# duration_ms ") && lines.next().is_none()).then_some(report)
}

#[test]
fn node_tap_requires_exact_complete_success() {
    let text = "TAP version 13\n# Subtest: reset\nok 1 - reset\n  ---\n  duration_ms: 2.467\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5";
    assert_eq!(parse_node_tap(text, Some(0)).unwrap().cases.len(), 1);
    assert!(parse_node_tap(text, Some(1)).is_none());
    for (from, to) in [
        ("ok 1", "not ok 1"),
        ("# pass 1", "# pass 0"),
        ("ok 1", "ok 2"),
        ("1..1", "1..2"),
        ("skipped 0", "skipped 1"),
        ("# todo 0", ""),
        ("2.467", "NaN"),
        ("# duration_ms 5", ""),
    ] {
        assert!(parse_node_tap(&text.replace(from, to), Some(0)).is_none());
    }
}

#[cfg(test)]
fn parse_unittest(body: &str, root: &str) -> Option<Report> {
    let mut report = Report::default();
    let mut expected = BTreeMap::new();
    let (mut failures, mut errors) = (0, 0);
    let mut count = None;
    let mut pending = None;
    let mut trace = String::new();
    let environment_issue = environment_error(body);
    for line in body.lines() {
        if let Some((id, status)) = line.split_once(" ... ") {
            if !id.ends_with(')') || !id.contains(" (") || !report.cases.insert(digest(id)) {
                return None;
            }
            match status {
                "ok" => continue,
                "FAIL" => failures += 1,
                "ERROR" if !environment_issue && !id.contains("unittest.loader._FailedTest") => {
                    errors += 1;
                }
                _ => return None,
            }
            expected.insert(id, status);
        } else if line.starts_with("FAIL: ") || line.starts_with("ERROR: ") {
            let (kind, id) = line.split_once(": ")?;
            if pending.is_some() || expected.remove(id)? != kind {
                return None;
            }
            pending = Some((id, kind));
            trace.clear();
        } else if let Some(n) = line.strip_prefix("Ran ") {
            if count.is_some()
                || pending.is_some()
                || !(n.contains(" tests in ") || n.contains(" test in "))
            {
                return None;
            }
            count = Some(n.split_whitespace().next()?.parse::<usize>().ok()?);
        } else if let Some((id, kind)) = pending {
            if line.trim_start().starts_with("File ") {
                trace.push_str(&line.replace(root, "."));
            } else if !trace.is_empty()
                && !line.is_empty()
                && !line.starts_with(char::is_whitespace)
            {
                // A bare exception (e.g. NotImplementedError) has no colon or message.
                let exception = line.split(':').next()?;
                if kind == "ERROR" {
                    if !exception.ends_with("Error")
                        || !exception
                            .chars()
                            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.'))
                    {
                        return None;
                    }
                    trace.push_str("ERROR:");
                } else if exception != "AssertionError" {
                    return None;
                }
                trace.push_str(line);
                report.failures.insert(digest(id), digest(&trace));
                pending = None;
            }
        }
    }
    let summary = match (failures, errors) {
        (0, 0) => "OK".to_owned(),
        (n, 0) => format!("FAILED (failures={n})"),
        (0, n) => format!("FAILED (errors={n})"),
        (f, e) => format!("FAILED (failures={f}, errors={e})"),
    };
    if pending.is_some()
        || !expected.is_empty()
        || count != Some(report.cases.len())
        || body.lines().last() != Some(&summary)
    {
        return None;
    }
    Some(report)
}

#[cfg(test)]
fn missing_dependency(text: &str) -> Option<String> {
    let line = text.lines().find(|line| {
        [
            "ModuleNotFoundError: No module named",
            "Cannot find module",
            "Cannot find package",
            "ERR_MODULE_NOT_FOUND",
            "command not found",
        ]
        .iter()
        .any(|s| line.contains(s))
    })?;
    Some(super::delivery::tail(line).chars().take(240).collect())
}

#[cfg(test)]
fn environment_error(text: &str) -> bool {
    missing_dependency(text).is_some()
        || [
            "ModuleNotFoundError",
            "command not found",
            "No such file or directory",
            "ImportError",
            "FileNotFoundError",
            "PermissionError",
        ]
        .iter()
        .any(|marker| text.contains(marker))
}

fn environment(root: &Path, command: &PipelineTestCommand) -> Option<String> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(command).ok()?);
    hash.update(std::env::consts::OS);
    hash.update(std::env::consts::ARCH);
    let program = Path::new(&command.program);
    let executable = if program.components().count() > 1 {
        root.join(program)
    } else {
        crate::commands::agent_tools::find_binary_on_system(&command.program)?
    };
    let resolved = executable.canonicalize().ok()?;
    let meta = resolved.metadata().ok()?;
    hash.update(resolved.as_os_str().as_encoded_bytes());
    hash.update(format!("{:?}:{}", meta.modified().ok()?, meta.len()));
    for key in [
        "PATH",
        "VIRTUAL_ENV",
        "PYTHONPATH",
        "NODE_PATH",
        "LANG",
        "TZ",
    ] {
        hash.update(format!("{key}={:?}", std::env::var_os(key)));
    }
    for name in [
        "Cargo.lock",
        "go.sum",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "uv.lock",
        "poetry.lock",
        "requirements.txt",
        "pyproject.toml",
        ".python-version",
        "package.json",
    ] {
        let path = root.join(name);
        if !path.try_exists().ok()? {
            continue;
        }
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > 8_388_608 {
            return None;
        }
        hash.update(name);
        hash.update(digest(std::fs::read(path).ok()?));
    }
    Some(format!("{:x}", hash.finalize()))
}

fn python_suite(cmd: &PipelineTestCommand) -> bool {
    Path::new(&cmd.program)
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|name| name.starts_with("python"))
        && cmd.args.windows(2).any(|pair| pair == ["-m", "unittest"])
}

fn skip_rust_comment_or_literal(bytes: &[u8], mut i: usize) -> Result<usize, String> {
    let n = bytes.len();
    if i + 1 < n && bytes[i] == b'/' && bytes[i + 1] == b'/' {
        i += 2;
        while i < n && bytes[i] != b'\n' {
            i += 1;
        }
        return Ok(i);
    }
    if i + 1 < n && bytes[i] == b'/' && bytes[i + 1] == b'*' {
        i += 2;
        let mut depth = 1usize;
        while i + 1 < n && depth > 0 {
            if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                depth += 1;
                i += 2;
            } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                depth -= 1;
                i += 2;
            } else {
                i += 1;
            }
        }
        return if depth == 0 {
            Ok(i)
        } else {
            Err("unterminated_block_comment".into())
        };
    }
    // Raw strings: r"...", r#"..."#, br"...", br#"..."#
    let raw_start = if bytes[i] == b'b' && i + 1 < n && bytes[i + 1] == b'r' {
        Some(i + 2)
    } else if bytes[i] == b'r' {
        Some(i + 1)
    } else {
        None
    };
    if let Some(mut j) = raw_start {
        let mut hashes = 0usize;
        while j < n && bytes[j] == b'#' {
            hashes += 1;
            j += 1;
        }
        if j < n && bytes[j] == b'"' {
            j += 1;
            while j < n {
                if bytes[j] == b'"' {
                    let mut matched = 0usize;
                    while matched < hashes && j + 1 + matched < n && bytes[j + 1 + matched] == b'#'
                    {
                        matched += 1;
                    }
                    if matched == hashes {
                        return Ok(j + 1 + hashes);
                    }
                }
                j += 1;
            }
            return Err("unterminated_raw_string".into());
        }
    }
    // Standard or byte string literals: "..." / b"..."
    let str_start = if bytes[i] == b'b' && i + 1 < n && bytes[i + 1] == b'"' {
        Some(i + 2)
    } else if bytes[i] == b'"' {
        Some(i + 1)
    } else {
        None
    };
    if let Some(mut j) = str_start {
        while j < n {
            if bytes[j] == b'\\' {
                j += 2;
                continue;
            }
            if bytes[j] == b'"' {
                return Ok(j + 1);
            }
            j += 1;
        }
        return Err("unterminated_string".into());
    }
    // Character or byte-char literals (avoid confusing with Rust lifetimes `'a` / `'static`).
    let char_start = if bytes[i] == b'b' && i + 1 < n && bytes[i + 1] == b'\'' {
        Some(i + 2)
    } else if bytes[i] == b'\'' {
        Some(i + 1)
    } else {
        None
    };
    if let Some(j) = char_start {
        if j < n && bytes[j] == b'\\' {
            let mut k = j + 2;
            while k < n && k <= j + 12 && bytes[k] != b'\'' && bytes[k] != b'\n' {
                k += 1;
            }
            if k < n && bytes[k] == b'\'' {
                return Ok(k + 1);
            }
        } else if j + 1 < n && bytes[j + 1] == b'\'' {
            return Ok(j + 2);
        }
    }
    Ok(i)
}

fn is_rust_test_attribute(attr_body: &str) -> bool {
    let compact: String = attr_body.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == "cfg(test)" || compact == "test" {
        return true;
    }
    let head = compact.split('(').next().unwrap_or("");
    head.ends_with("::test") || head.ends_with("::rstest")
}

fn normalize_rust_snippet(src: &str) -> String {
    src.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Extracts normalized inline Rust `#[cfg(test)]` / `#[test]` / `#[*::test]` blocks from a `.rs`
/// source file so Cargo test verification catches assertion deletions or test weakening inside
/// production source files (e.g. `src/lib.rs`) while allowing normal business-code edits.
#[allow(clippy::too_many_lines)]
fn extract_rust_inline_test_regions(src: &str) -> Result<Vec<String>, String> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut regions = Vec::new();
    let mut i = 0usize;
    let mut brace_depth = 0i32;

    while i < n {
        let next = skip_rust_comment_or_literal(bytes, i)?;
        if next != i {
            i = next;
            continue;
        }
        if bytes[i] == b'{' {
            brace_depth += 1;
            i += 1;
            continue;
        }
        if bytes[i] == b'}' {
            brace_depth -= 1;
            if brace_depth < 0 {
                return Err("unbalanced_braces::Unexpected closing brace in Rust source.".into());
            }
            i += 1;
            continue;
        }
        if bytes[i] == b'#' && i + 1 < n && bytes[i + 1] == b'[' {
            let attr_start = i;
            i += 2;
            let mut bracket_depth = 1i32;
            while i < n && bracket_depth > 0 {
                let skipped = skip_rust_comment_or_literal(bytes, i)?;
                if skipped != i {
                    i = skipped;
                    continue;
                }
                if bytes[i] == b'[' {
                    bracket_depth += 1;
                } else if bytes[i] == b']' {
                    bracket_depth -= 1;
                }
                i += 1;
            }
            if bracket_depth != 0 {
                return Err("unbalanced_attribute::Unterminated Rust attribute.".into());
            }
            let attr_inner = &src[attr_start + 2..i - 1];
            if !is_rust_test_attribute(attr_inner) {
                continue;
            }
            // Advance across any stacked attributes and the item header until `{ ... }` or `;`.
            let mut item_done = false;
            while i < n {
                let skipped = skip_rust_comment_or_literal(bytes, i)?;
                if skipped != i {
                    i = skipped;
                    continue;
                }
                if bytes[i] == b';' {
                    i += 1;
                    regions.push(normalize_rust_snippet(&src[attr_start..i]));
                    item_done = true;
                    break;
                }
                if bytes[i] == b'{' {
                    let mut local_depth = 1i32;
                    i += 1;
                    while i < n && local_depth > 0 {
                        let inner_skip = skip_rust_comment_or_literal(bytes, i)?;
                        if inner_skip != i {
                            i = inner_skip;
                            continue;
                        }
                        if bytes[i] == b'{' {
                            local_depth += 1;
                        } else if bytes[i] == b'}' {
                            local_depth -= 1;
                        }
                        i += 1;
                    }
                    if local_depth != 0 {
                        return Err(
                            "unbalanced_test_block::Unterminated inline Rust test block.".into(),
                        );
                    }
                    regions.push(normalize_rust_snippet(&src[attr_start..i]));
                    item_done = true;
                    break;
                }
                i += 1;
            }
            if !item_done {
                return Err(
                    "unterminated_test_item::Inline Rust test attribute has no body.".into(),
                );
            }
            continue;
        }
        i += 1;
    }

    if brace_depth != 0 {
        return Err("unbalanced_braces::Unclosed brace in Rust source.".into());
    }
    Ok(regions)
}

fn check_dirty_rust_inline_tests(
    root: &Path,
    head_commit: Option<&str>,
    dirty_files: &[String],
) -> Result<(), String> {
    let rs_files: Vec<&String> = dirty_files
        .iter()
        .filter(|path| {
            Path::new(path)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("rs"))
        })
        .collect();
    if rs_files.is_empty() {
        return Ok(());
    }
    let head_prefix = head_commit.ok_or_else(|| {
        "inline_test_uncomparable::Cannot compare inline Rust tests without a baseline HEAD commit."
            .to_owned()
    })?;
    let repo = super::open_agent_checkout(root).map_err(|_| {
        "inline_test_uncomparable::Unable to open Git repository to verify inline Rust tests."
            .to_owned()
    })?;
    let commit = repo
        .find_object_by_prefix(head_prefix, Some(git2::ObjectType::Commit))
        .and_then(|obj| obj.peel_to_commit())
        .map_err(|_| {
            "inline_test_uncomparable::Unable to resolve baseline commit for inline Rust test check."
                .to_owned()
        })?;
    let tree = commit.tree().map_err(|_| {
        "inline_test_uncomparable::Unable to read baseline tree for inline Rust test check."
            .to_owned()
    })?;

    for rel in rs_files {
        let Ok(entry) = tree.get_path(Path::new(rel)) else {
            continue;
        };
        let blob = entry
            .to_object(&repo)
            .and_then(|obj| obj.peel_to_blob())
            .map_err(|_| {
                format!("inline_test_uncomparable::Unable to read baseline Rust source '{rel}'.")
            })?;
        let base_src = std::str::from_utf8(blob.content()).map_err(|_| {
            format!("inline_test_uncomparable::Baseline Rust source '{rel}' is not valid UTF-8.")
        })?;
        let base_regions = extract_rust_inline_test_regions(base_src).map_err(|err| {
            format!(
                "inline_test_uncomparable::Unable to parse baseline Rust tests in '{rel}': {err}"
            )
        })?;
        if base_regions.is_empty() {
            continue;
        }
        let live_path = root.join(rel);
        let live_src = std::fs::read_to_string(&live_path).map_err(|err| {
            format!(
                "inline_test_tampered::Modified Rust source '{rel}' with baseline inline tests is missing or unreadable: {err}"
            )
        })?;
        let live_regions = extract_rust_inline_test_regions(&live_src).map_err(|err| {
            format!("inline_test_uncomparable::Unable to parse live Rust tests in '{rel}': {err}")
        })?;
        if live_regions != base_regions {
            return Err(format!(
                "inline_test_tampered::Inline Rust #[cfg(test)] / #[test] block changed in '{rel}' relative to baseline HEAD; test weakening or assertion deletion cannot auto-pass."
            ));
        }
    }
    Ok(())
}

fn test_change(path: &str, python: bool) -> bool {
    if python
        && matches!(
            path.rsplit('.').next(),
            Some("html" | "css" | "js" | "svg" | "md")
        )
    {
        return false;
    }
    let lower = path.to_lowercase();
    lower.split('/').any(|part| {
        part.starts_with("test")
            || part.contains("_test")
            || part.contains(".test.")
            || part.contains(".spec.")
            || part == "conftest.py"
    })
}

fn classify(base: &Report, now: &Report, isolated: bool) -> &'static str {
    if !now.cases.is_superset(&base.cases) {
        return "incomplete";
    }
    if now.failures.is_empty() {
        return "passed";
    }
    let added = now
        .failures
        .iter()
        .filter(|(id, sig)| base.failures.get(*id) != Some(*sig))
        .count();
    if added > 0 {
        return if added == now.failures.len() {
            "regression"
        } else {
            "mixed"
        };
    }
    if isolated { "existing" } else { "uncertain" }
}

impl Execution {
    #[cfg(test)]
    pub(in super::super) async fn sample(
        &self,
        text: &str,
        code: Option<i32>,
        fp: &WorkspaceFingerprint,
        baseline: bool,
    ) -> Value {
        self.sample_controlled(text, code, fp, baseline, None).await
    }

    pub(in super::super) async fn sample_controlled(
        &self,
        text: &str,
        code: Option<i32>,
        fp: &WorkspaceFingerprint,
        baseline: bool,
        capture: Option<&ControlledTestReportCapture>,
    ) -> Value {
        self.sample_controlled_into_vault(
            text,
            code,
            fp,
            baseline,
            capture,
            &adapters::default_vault_root(),
        )
        .await
    }

    #[allow(clippy::too_many_lines)]
    pub(in super::super) async fn sample_controlled_into_vault(
        &self,
        text: &str,
        code: Option<i32>,
        fp: &WorkspaceFingerprint,
        baseline: bool,
        capture: Option<&ControlledTestReportCapture>,
        vault_root: &Path,
    ) -> Value {
        let Some(command) = self.test_command.clone() else {
            return Value::Null;
        };
        let root = self.submission.worktree_path.clone();
        let mut evidence = json!({
            "classification": "incomplete",
            "command": digest(json!(command).to_string()),
            "identity": digest(&self.submission.worktree_identity),
            "head": fp.head_commit,
            "runId": self.run_id,
            "phase": if baseline { "baseline" } else { "project" },
            "fingerprint": fp.fingerprint,
            "exitCode": code
        });

        let (effective_text, report_source_path, report_truncated) = match capture {
            Some(cap) => match cap.read_effective_report() {
                Ok((body, path, trunc)) => (body, Some(path), trunc),
                Err(err) => {
                    evidence["diagnostic"] = json!(err);
                    return evidence;
                }
            },
            None => (text.to_owned(), None, false),
        };

        let parsed = adapters::parse_test_report(
            Some(&command),
            &effective_text,
            code,
            &root,
            report_truncated,
        );
        evidence["adapter"] = json!(parsed.adapter.as_str());
        evidence["reportDigest"] = json!(parsed.report_digest);
        evidence["skipped"] = json!(parsed.skipped_count);
        evidence["retried"] = json!(parsed.retried_count);
        if parsed.is_simulator {
            evidence["isSimulator"] = json!(true);
        }
        if let Some(ref device) = parsed.target_device {
            evidence["targetDevice"] = json!(device);
        }

        // Replay protection: structured reports carrying runId or headCommit must match this run.
        if let Some(ref reported_run_id) = parsed.report_run_id
            && reported_run_id != &self.run_id
        {
            evidence["classification"] = json!("incomplete");
            evidence["replayRejected"] = json!(true);
            evidence["diagnostic"] = json!(format!(
                "Replayed report rejected: report runId '{reported_run_id}' does not match active run '{}'.",
                self.run_id
            ));
            return evidence;
        }
        if let Some(ref reported_head) = parsed.report_head_commit
            && fp.head_commit.as_deref() != Some(reported_head.as_str())
        {
            evidence["classification"] = json!("incomplete");
            evidence["replayRejected"] = json!(true);
            evidence["diagnostic"] = json!(format!(
                "Replayed report rejected: report headCommit '{reported_head}' does not match checkout HEAD '{:?}'.",
                fp.head_commit
            ));
            return evidence;
        }

        // Ingest controlled report file and Playwright/nodal attachments into the project vault.
        // Never silently swallow report or attachment ingestion failures: a missing, corrupt, or
        // unpersisted controlled artifact MUST prevent `passed`.
        let mut artifact_ids = Vec::new();
        let mut report_artifact_id: Option<String> = None;
        let mut ingested_attachments: Vec<(Option<String>, String, String)> = Vec::new();
        let mut attachment_errors: Vec<String> = Vec::new();
        let mut allowed_roots = vec![PathBuf::from(&root)];
        if let Some(cap) = capture {
            allowed_roots.push(cap.run_dir.clone());
        }
        if let Some(ref report_path) = report_source_path {
            match adapters::ingest_controlled_artifact(
                &self.store,
                vault_root,
                &self.submission.repo_key,
                Some(&self.submission.plan_id),
                Some(self.submission.plan_version),
                Some(&self.submission.task_id),
                "test_report",
                report_path,
                &allowed_roots,
            )
            .await
            {
                Ok(stored) => {
                    report_artifact_id = Some(stored.id.clone());
                    artifact_ids.push(stored.id);
                }
                Err(err) => {
                    evidence["classification"] = json!("incomplete");
                    evidence["diagnostic"] =
                        json!(format!("controlled_report_ingest_failed::{err}"));
                    return evidence;
                }
            }
        }
        for att in &parsed.attachments {
            let candidate = Path::new(&att.source_path);
            let resolved = if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                Path::new(&root).join(candidate)
            };
            match adapters::ingest_controlled_artifact(
                &self.store,
                vault_root,
                &self.submission.repo_key,
                Some(&self.submission.plan_id),
                Some(self.submission.plan_version),
                Some(&self.submission.task_id),
                &att.kind,
                &resolved,
                &allowed_roots,
            )
            .await
            {
                Ok(stored) => {
                    ingested_attachments.push((
                        att.case_id.clone(),
                        att.kind.clone(),
                        stored.id.clone(),
                    ));
                    artifact_ids.push(stored.id);
                }
                Err(err) => {
                    attachment_errors.push(format!("{} ({}): {err}", att.source_path, att.kind));
                }
            }
        }
        if !artifact_ids.is_empty() {
            evidence["artifactIds"] = json!(artifact_ids);
        }
        if parsed.status == ParsedStatus::Passed && !attachment_errors.is_empty() {
            evidence["classification"] = json!("incomplete");
            evidence["diagnostic"] = json!(format!(
                "artifact_ingest_failed::{}",
                attachment_errors.join("; ")
            ));
            let _ = self
                .record_test_evidence(
                    &parsed,
                    "failed",
                    baseline,
                    fp,
                    &artifact_ids,
                    report_artifact_id.as_deref(),
                    &ingested_attachments,
                )
                .await;
            return evidence;
        }
        if parsed.adapter == adapters::TestAdapterKind::Playwright
            && parsed.status == ParsedStatus::Passed
        {
            let has_valid_case_artifact = ingested_attachments.iter().any(|(cid, kind, _)| {
                matches!(kind.as_str(), "screenshot" | "trace")
                    && cid
                        .as_deref()
                        .is_some_and(|c| parsed.passed_case_names.iter().any(|p| p == c))
            });
            if !has_valid_case_artifact {
                evidence["classification"] = json!("incomplete");
                evidence["diagnostic"] = json!(
                    "playwright_missing_reviewable_artifact::Playwright runtime verification requires at least one valid case-linked screenshot or trace artifact."
                );
                let _ = self
                    .record_test_evidence(
                        &parsed,
                        "failed",
                        baseline,
                        fp,
                        &artifact_ids,
                        report_artifact_id.as_deref(),
                        &ingested_attachments,
                    )
                    .await;
                return evidence;
            }
        }

        match parsed.status {
            ParsedStatus::EnvironmentUnavailable => {
                evidence["classification"] = json!("environment");
                if parsed.missing_dependency
                    && code.is_some_and(|c| c != 0)
                    && !effective_text.contains("[Earlier output truncated]")
                    && let Some(diag) = parsed.diagnostic.as_ref()
                {
                    evidence["missingDependency"] = json!(true);
                    evidence["diagnostic"] = json!(diag);
                } else if let Some(diag) = parsed.diagnostic.as_ref() {
                    evidence["diagnostic"] = json!(diag);
                }
                let _ = self
                    .record_test_evidence(
                        &parsed,
                        "unavailable",
                        baseline,
                        fp,
                        &artifact_ids,
                        report_artifact_id.as_deref(),
                        &ingested_attachments,
                    )
                    .await;
                return evidence;
            }
            ParsedStatus::CompileFailed => {
                evidence["classification"] = json!("compile_failed");
                if let Some(diag) = parsed.diagnostic.as_ref() {
                    evidence["diagnostic"] = json!(diag);
                }
                let _ = self
                    .record_test_evidence(
                        &parsed,
                        "failed",
                        baseline,
                        fp,
                        &artifact_ids,
                        report_artifact_id.as_deref(),
                        &ingested_attachments,
                    )
                    .await;
                return evidence;
            }
            ParsedStatus::Skipped => {
                evidence["classification"] = json!("skipped");
                if let Some(diag) = parsed.diagnostic.as_ref() {
                    evidence["diagnostic"] = json!(diag);
                }
                let _ = self
                    .record_test_evidence(
                        &parsed,
                        "skipped",
                        baseline,
                        fp,
                        &artifact_ids,
                        report_artifact_id.as_deref(),
                        &ingested_attachments,
                    )
                    .await;
                return evidence;
            }
            ParsedStatus::ExitCodeConflict => {
                evidence["classification"] = json!("incomplete");
                if let Some(diag) = parsed.diagnostic.as_ref() {
                    evidence["diagnostic"] = json!(diag);
                }
                return evidence;
            }
            ParsedStatus::Incomplete => {
                if let Some(diag) = parsed.diagnostic.as_ref() {
                    evidence["diagnostic"] = json!(diag);
                }
                return evidence;
            }
            ParsedStatus::Passed | ParsedStatus::Failed => {}
        }

        let report = Report {
            cases: parsed.cases.clone(),
            failures: parsed.failures.clone(),
        };
        let root_for_env = root.clone();
        let Ok(Some(env)) =
            tokio::task::spawn_blocking(move || environment(Path::new(&root_for_env), &command))
                .await
        else {
            return evidence;
        };
        evidence["environment"] = json!(env);
        evidence["count"] = json!(report.cases.len());
        evidence["failed"] = json!(report.failures.len());
        evidence["report"] = json!(report);
        if baseline {
            let status_label = if report.failures.is_empty() {
                "passed"
            } else {
                "baseline_failure"
            };
            evidence["classification"] = json!(status_label);
            evidence["clean"] = json!(fp.dirty_files.is_empty());
            match self
                .record_test_evidence(
                    &parsed,
                    if report.failures.is_empty() {
                        "passed"
                    } else {
                        "failed"
                    },
                    true,
                    fp,
                    &artifact_ids,
                    report_artifact_id.as_deref(),
                    &ingested_attachments,
                )
                .await
            {
                Ok(id) => {
                    evidence["evidenceId"] = json!(id);
                }
                Err(err) => {
                    evidence["classification"] = json!("incomplete");
                    evidence["diagnostic"] = json!(err);
                }
            }
            return evidence;
        }
        let compared = self.compare(evidence, &effective_text, fp, &report).await;
        let ev_status = match compared["classification"].as_str() {
            Some("passed") => "passed",
            Some("environment") => "unavailable",
            _ => "failed",
        };
        let mut final_ev = compared;
        match self
            .record_test_evidence(
                &parsed,
                ev_status,
                false,
                fp,
                &artifact_ids,
                report_artifact_id.as_deref(),
                &ingested_attachments,
            )
            .await
        {
            Ok(id) => {
                final_ev["evidenceId"] = json!(id);
            }
            Err(err) => {
                final_ev["classification"] = json!("incomplete");
                final_ev["diagnostic"] = json!(err);
            }
        }
        final_ev
    }

    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    async fn record_test_evidence(
        &self,
        parsed: &ParsedTestReport,
        status: &str,
        baseline: bool,
        fp: &WorkspaceFingerprint,
        artifact_ids: &[String],
        report_artifact_id: Option<&str>,
        ingested_attachments: &[(Option<String>, String, String)],
    ) -> Result<String, String> {
        let now = Utc::now().timestamp_millis();
        let suite_id = format!("ev_{}", Uuid::new_v4().simple());
        let evidence_type = parsed.adapter.evidence_type();
        let source_kind = if matches!(parsed.adapter, adapters::TestAdapterKind::Playwright) {
            "native_browser_runner"
        } else {
            "native_test_runner"
        };
        let summary = format!(
            "{} ({}): {} cases, {} failed, {} skipped",
            parsed.adapter.as_str(),
            if baseline { "baseline" } else { "project" },
            parsed.cases.len(),
            parsed.failures.len(),
            parsed.skipped_count
        );
        let detail = json!({
            "phase": if baseline { "baseline" } else { "project" },
            "diagnostic": parsed.diagnostic,
            "isSimulator": parsed.is_simulator,
            "targetDevice": parsed.target_device,
            "skippedCount": parsed.skipped_count,
            "retriedCount": parsed.retried_count,
        });
        let row = StoredVerificationEvidence {
            id: suite_id.clone(),
            repo_key: self.submission.repo_key.clone(),
            task_id: self.submission.task_id.clone(),
            task_revision: i64::try_from(self.task_revision).unwrap_or(0),
            plan_id: Some(self.submission.plan_id.clone()),
            plan_version: Some(self.submission.plan_version),
            step_id: Some(
                if baseline {
                    super::BASELINE_ID
                } else {
                    super::TEST_STEP_ID
                }
                .to_owned(),
            ),
            run_id: Some(self.run_id.clone()),
            criterion_id: None,
            criterion_digest: None,
            evidence_type: evidence_type.to_owned(),
            source_kind: source_kind.to_owned(),
            adapter: Some(parsed.adapter.as_str().to_owned()),
            status: status.to_owned(),
            origin_role: "test_runner".to_owned(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(parsed.report_digest.clone()),
            case_ids_json: serde_json::to_string(&parsed.case_names)
                .unwrap_or_else(|_| "[]".to_owned()),
            artifact_ids_json: serde_json::to_string(artifact_ids)
                .unwrap_or_else(|_| "[]".to_owned()),
            summary,
            detail_json: detail.to_string(),
            created_at_ms: now,
        };
        self.store
            .append_verification_evidence(&row)
            .await
            .map_err(|err| format!("evidence_persist_failed::{err}"))?;

        // Record per-criterion evidence strictly bound to frozen (criterion_id, definition_digest)
        // and specific executed test cases. Suite-level runs NEVER pass unmapped criteria.
        if !baseline {
            let stored_rules = self
                .store
                .list_acceptance_criteria_for_plan(
                    &self.submission.repo_key,
                    &self.submission.plan_id,
                    self.submission.plan_version,
                )
                .await
                .map_err(|err| format!("criteria_load_failed::{err}"))?;
            let frozen: Vec<FrozenCriterionRule> = stored_rules
                .iter()
                .map(FrozenCriterionRule::from_stored)
                .collect();
            let mut mapped_rule_ids: BTreeSet<String> = BTreeSet::new();

            let collect_case_artifacts =
                |cases: &[String], criterion_id: &str| -> (Vec<String>, bool) {
                    let mut ids = Vec::new();
                    let mut has_case_reviewable = false;
                    if let Some(rep_id) = report_artifact_id {
                        ids.push(rep_id.to_owned());
                    }
                    for (att_case, att_kind, art_id) in ingested_attachments {
                        let matches = match att_case.as_deref() {
                            Some(cid) => {
                                cases.iter().any(|c| c == cid)
                                    || criteria::case_matches_criterion_id(cid, criterion_id)
                            }
                            None => false,
                        };
                        if matches {
                            if matches!(att_kind.as_str(), "screenshot" | "trace") {
                                has_case_reviewable = true;
                            }
                            if !ids.contains(art_id) {
                                ids.push(art_id.clone());
                            }
                        }
                    }
                    (ids, has_case_reviewable)
                };

            // 1. Explicit criterion outcomes (e.g. nodal.tests.v1) with verified executed case IDs.
            for outcome in &parsed.criterion_outcomes {
                let Some(rule) = frozen
                    .iter()
                    .find(|r| r.criterion_id.eq_ignore_ascii_case(&outcome.criterion_id))
                else {
                    continue;
                };
                let all_cases_exist = !outcome.case_ids.is_empty()
                    && outcome.case_ids.iter().all(|cid| {
                        parsed.case_names.iter().any(|n| n == cid)
                            || parsed.skipped_case_names.iter().any(|n| n == cid)
                    });
                let any_failed = outcome
                    .case_ids
                    .iter()
                    .any(|cid| parsed.failed_case_names.iter().any(|n| n == cid));
                let any_skipped = outcome
                    .case_ids
                    .iter()
                    .any(|cid| parsed.skipped_case_names.iter().any(|n| n == cid));
                let item_status = if !all_cases_exist || any_failed {
                    "failed"
                } else if any_skipped || outcome.status == "skipped" {
                    "skipped"
                } else if status == "passed" && outcome.status == "passed" {
                    "passed"
                } else if status == "unavailable" {
                    "unavailable"
                } else {
                    "failed"
                };
                let (item_artifacts, has_reviewable) =
                    collect_case_artifacts(&outcome.case_ids, &rule.criterion_id);
                let pw_missing_art =
                    matches!(parsed.adapter, adapters::TestAdapterKind::Playwright)
                        && item_status == "passed"
                        && !has_reviewable;
                let final_item_status = if pw_missing_art {
                    "failed"
                } else {
                    item_status
                };
                let item = StoredVerificationEvidence {
                    id: format!("ev_{}", Uuid::new_v4().simple()),
                    criterion_id: Some(rule.criterion_id.clone()),
                    criterion_digest: Some(rule.definition_digest.clone()),
                    status: final_item_status.to_owned(),
                    case_ids_json: serde_json::to_string(&outcome.case_ids)
                        .unwrap_or_else(|_| "[]".to_owned()),
                    artifact_ids_json: serde_json::to_string(&item_artifacts)
                        .unwrap_or_else(|_| "[]".to_owned()),
                    summary: if pw_missing_art {
                        format!(
                            "Criterion '{}' lacks a case-linked Playwright screenshot or trace artifact.",
                            rule.criterion_id
                        )
                    } else if !all_cases_exist {
                        format!(
                            "Criterion '{}' declared unverified or empty caseIds.",
                            rule.criterion_id
                        )
                    } else if outcome.summary.is_empty() {
                        row.summary.clone()
                    } else {
                        outcome.summary.clone()
                    },
                    ..row.clone()
                };
                self.store
                    .append_verification_evidence(&item)
                    .await
                    .map_err(|err| format!("evidence_persist_failed::{err}"))?;
                mapped_rule_ids.insert(rule.criterion_id.to_ascii_uppercase());
            }

            // 2. Deterministic case-title/name mapping for native runners (Cargo, Playwright,
            // Node TAP, Python unittest, XCTest, Unity, Perf): a test case satisfies a frozen
            // criterion ONLY when its executed case name explicitly contains the AC ID token.
            for rule in &frozen {
                if mapped_rule_ids.contains(&rule.criterion_id.to_ascii_uppercase()) {
                    continue;
                }
                if !rule
                    .required_evidence_types
                    .iter()
                    .any(|req| req == evidence_type)
                {
                    continue;
                }
                if status == "unavailable" {
                    let (item_artifacts, _) = collect_case_artifacts(&[], &rule.criterion_id);
                    let item = StoredVerificationEvidence {
                        id: format!("ev_{}", Uuid::new_v4().simple()),
                        criterion_id: Some(rule.criterion_id.clone()),
                        criterion_digest: Some(rule.definition_digest.clone()),
                        status: "unavailable".to_owned(),
                        case_ids_json: "[]".to_owned(),
                        artifact_ids_json: serde_json::to_string(&item_artifacts)
                            .unwrap_or_else(|_| "[]".to_owned()),
                        summary: parsed.diagnostic.clone().unwrap_or_else(|| {
                            format!(
                                "{} runtime unavailable for '{}'.",
                                parsed.adapter.as_str(),
                                rule.criterion_id
                            )
                        }),
                        ..row.clone()
                    };
                    self.store
                        .append_verification_evidence(&item)
                        .await
                        .map_err(|err| format!("evidence_persist_failed::{err}"))?;
                    continue;
                }

                let matched_passed: Vec<String> = parsed
                    .passed_case_names
                    .iter()
                    .filter(|name| criteria::case_matches_criterion_id(name, &rule.criterion_id))
                    .cloned()
                    .collect();
                let matched_failed: Vec<String> = parsed
                    .failed_case_names
                    .iter()
                    .filter(|name| criteria::case_matches_criterion_id(name, &rule.criterion_id))
                    .cloned()
                    .collect();
                let matched_skipped: Vec<String> = parsed
                    .skipped_case_names
                    .iter()
                    .filter(|name| criteria::case_matches_criterion_id(name, &rule.criterion_id))
                    .cloned()
                    .collect();

                let mut matched_cases = Vec::new();
                for name in matched_failed
                    .iter()
                    .chain(matched_skipped.iter())
                    .chain(matched_passed.iter())
                {
                    if !matched_cases.contains(name) {
                        matched_cases.push(name.clone());
                    }
                }
                if matched_cases.is_empty() {
                    continue;
                }

                let item_status = if !matched_failed.is_empty() {
                    "failed"
                } else if !matched_skipped.is_empty() {
                    "skipped"
                } else if !matched_passed.is_empty() && status == "passed" {
                    "passed"
                } else {
                    "failed"
                };
                let (item_artifacts, has_reviewable) =
                    collect_case_artifacts(&matched_cases, &rule.criterion_id);
                let pw_missing_art =
                    matches!(parsed.adapter, adapters::TestAdapterKind::Playwright)
                        && item_status == "passed"
                        && !has_reviewable;
                let final_item_status = if pw_missing_art {
                    "failed"
                } else {
                    item_status
                };
                let item = StoredVerificationEvidence {
                    id: format!("ev_{}", Uuid::new_v4().simple()),
                    criterion_id: Some(rule.criterion_id.clone()),
                    criterion_digest: Some(rule.definition_digest.clone()),
                    status: final_item_status.to_owned(),
                    case_ids_json: serde_json::to_string(&matched_cases)
                        .unwrap_or_else(|_| "[]".to_owned()),
                    artifact_ids_json: serde_json::to_string(&item_artifacts)
                        .unwrap_or_else(|_| "[]".to_owned()),
                    summary: if pw_missing_art {
                        format!(
                            "Criterion '{}' lacks a case-linked Playwright screenshot or trace artifact.",
                            rule.criterion_id
                        )
                    } else {
                        format!(
                            "{} mapped {} case(s) for {}: {}",
                            parsed.adapter.as_str(),
                            matched_cases.len(),
                            rule.criterion_id,
                            final_item_status
                        )
                    },
                    ..row.clone()
                };
                self.store
                    .append_verification_evidence(&item)
                    .await
                    .map_err(|err| format!("evidence_persist_failed::{err}"))?;
            }
        }
        Ok(suite_id)
    }

    #[allow(clippy::too_many_lines)]
    async fn compare(
        &self,
        mut evidence: Value,
        text: &str,
        fp: &WorkspaceFingerprint,
        report: &Report,
    ) -> Value {
        if let Err(diag) = check_dirty_rust_inline_tests(
            Path::new(&self.submission.worktree_path),
            fp.head_commit.as_deref(),
            &fp.dirty_files,
        ) {
            evidence["classification"] = json!("incomplete");
            evidence["diagnostic"] = json!(diag);
            return evidence;
        }
        let Ok(runs) = self.store.pipeline_submission_runs(&self.submission).await else {
            return evidence;
        };
        let Some(old) = runs
            .iter()
            .filter(|r| {
                r.step_id == super::BASELINE_ID && r.state == super::PipelineRunState::Completed
            })
            .max_by_key(|r| r.attempt)
            .and_then(|r| serde_json::from_str::<Value>(r.result_json.as_ref()?).ok())
        else {
            if report.failures.is_empty() && !report.cases.is_empty() {
                evidence["classification"] = json!("passed");
            }
            return evidence;
        };
        let orig = &old["verification"];
        evidence["baselineRunId"] = orig["runId"].clone();
        evidence["baselineFailed"] = orig["failed"].clone();
        let python = self.test_command.as_ref().is_some_and(python_suite);
        if ["head", "environment", "identity", "command"]
            .iter()
            .any(|key| orig[*key].is_null() || orig[*key] != evidence[*key])
            || fp.dirty_files.iter().any(|path| test_change(path, python))
        {
            return evidence;
        }
        let Ok(base) = serde_json::from_value::<Report>(orig["report"].clone()) else {
            return evidence;
        };
        // Limit automatic isolation to static front-end files outside a root Python suite.
        let isolated = orig["clean"] == true
            && !fp.dirty_files.is_empty()
            && python
            && fp.dirty_files.iter().all(|file| {
                (file.contains('/') || file == "README.md")
                    && matches!(
                        file.rsplit('.').next(),
                        Some("html" | "css" | "js" | "svg" | "md")
                    )
            });
        let related = super::task_binding(&self.store, &self.submission, false)
            .await
            .map_or(true, |task| {
                let scope = format!("{} {} {}", task.title, task.goal, task.acceptance_criteria)
                    .to_lowercase();
                text.lines()
                    .filter_map(|line| line.strip_prefix("FAIL: "))
                    .any(|line| {
                        line.to_lowercase()
                            .split(|c: char| !c.is_alphanumeric())
                            .any(|part| {
                                part.len() >= 4
                                    && !matches!(part, "test" | "fail")
                                    && scope.contains(part)
                            })
                    })
            });
        let mut class = classify(&base, report, isolated && !related);
        if report != &base && orig["fingerprint"] == evidence["fingerprint"] {
            class = "unstable";
        }
        if let Some(prev) = runs
            .iter()
            .filter(|r| r.step_id == super::TEST_STEP_ID && r.id != self.run_id)
            .max_by_key(|r| r.attempt)
            .and_then(|r| serde_json::from_str::<Value>(r.result_json.as_ref()?).ok())
        {
            let prev = &prev["verification"];
            if let Ok(last) = serde_json::from_value::<Report>(prev["report"].clone()) {
                if prev["fingerprint"] == evidence["fingerprint"] && &last != report {
                    class = "unstable";
                }
                if !report.cases.is_superset(&last.cases) {
                    class = "incomplete";
                }
                evidence["progress"] = json!(
                    report.failures.len() < last.failures.len()
                        && report
                            .failures
                            .iter()
                            .all(|(k, v)| last.failures.get(k) == Some(v))
                );
            }
        }
        evidence["classification"] = json!(class);
        evidence
    }
}

#[cfg(test)]
fn has_proof(raw: &str, number: usize) -> bool {
    numbered_result(raw, "EVIDENCE", number)
}

#[cfg(test)]
fn numbered_result(raw: &str, label: &str, number: usize) -> bool {
    let prefix = format!("{label} {number}");
    raw.lines().any(|line| {
        line.trim()
            .trim_start_matches(['*', '`', '-', ' '])
            .strip_prefix(&prefix)
            .map(|rest| rest.trim_start_matches(['*', '`', ' ']))
            .and_then(|rest| rest.strip_prefix([':', '：', '—']))
            .is_some_and(|proof| proof.trim().chars().count() >= 8)
    })
}

impl Execution {
    #[cfg(all(test, unix))]
    pub(in super::super) async fn evaluation(
        &self,
        mode: super::StepExecutionMode,
        raw: &str,
        observed: bool,
        exit: Option<i32>,
        fp: &WorkspaceFingerprint,
    ) -> (Value, bool) {
        self.evaluation_with_context(mode, raw, observed, &[], exit, fp, None, "reviewer", None)
            .await
    }

    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    pub(in super::super) async fn evaluation_with_context(
        &self,
        mode: super::StepExecutionMode,
        raw: &str,
        observed: bool,
        tool_outcomes: &[NativeToolOutcome],
        exit: Option<i32>,
        fp: &WorkspaceFingerprint,
        capture: Option<&ControlledTestReportCapture>,
        origin_role: &str,
        step_id: Option<&str>,
    ) -> (Value, bool) {
        let Ok(config) =
            serde_json::from_str::<super::ExecutionConfig>(&self.submission.execution_json)
        else {
            return (Value::Null, true);
        };
        if self.test_command.is_some() && config.policy.as_ref().is_some_and(|p| p.rollout != "off")
        {
            let mut evidence = self.sample_controlled(raw, exit, fp, false, capture).await;
            evidence["enforced"] = json!(config.strict());
            let blocked = config.strict()
                && !matches!(
                    evidence["classification"].as_str(),
                    Some("passed" | "existing" | "regression" | "mixed")
                );
            return (evidence, blocked);
        }
        if mode == super::StepExecutionMode::ReadOnly && config.strict() {
            let stored_rules = self
                .store
                .list_acceptance_criteria_for_plan(
                    &self.submission.repo_key,
                    &self.submission.plan_id,
                    self.submission.plan_version,
                )
                .await
                .unwrap_or_default();
            let rules: Vec<FrozenCriterionRule> = if !stored_rules.is_empty() {
                stored_rules
                    .iter()
                    .map(FrozenCriterionRule::from_stored)
                    .collect()
            } else if !config.criterion_rules.is_empty() {
                config.criterion_rules.clone()
            } else {
                criteria::parse_acceptance_criteria_rules(&config.criteria)
            };

            let claims = criteria::parse_structured_proof_claims(raw, &rules);
            let completed_outcomes: Vec<&NativeToolOutcome> = tool_outcomes
                .iter()
                .filter(|t| t.phase == "completed" && t.exit_code.is_none_or(|c| c == 0))
                .collect();
            let completed_file_reads = completed_outcomes
                .iter()
                .filter(|t| t.category == "file_read")
                .count();
            let completed_categories: BTreeSet<&str> = completed_outcomes
                .iter()
                .map(|t| t.category.as_str())
                .collect();

            // Load existing native evidence and latest step runs for strict version/attempt binding.
            let existing_evidence = self
                .store
                .list_verification_evidence_for_plan(
                    &self.submission.repo_key,
                    &self.submission.plan_id,
                    Some(self.submission.plan_version),
                )
                .await
                .unwrap_or_default();
            let latest_step_runs: BTreeMap<String, String> = self
                .store
                .pipeline_submission_runs(&self.submission)
                .await
                .unwrap_or_default()
                .into_iter()
                .fold(BTreeMap::<String, (i64, String)>::new(), |mut acc, run| {
                    let replace = acc
                        .get(&run.step_id)
                        .is_none_or(|(att, _)| run.attempt >= *att);
                    if replace {
                        acc.insert(run.step_id, (run.attempt, run.id));
                    }
                    acc
                })
                .into_iter()
                .map(|(k, (_, id))| (k, id))
                .collect();
            let expected_task_rev = i64::try_from(self.task_revision).unwrap_or(-1);

            let mut covered_orders = Vec::new();
            let mut covered_ids = Vec::new();
            let mut awaiting_human_ids = Vec::new();
            let mut rejected_orders = Vec::new();
            let mut rejected_ids = Vec::new();
            let mut invalid_references = Vec::new();
            let mut method_mismatches = Vec::new();
            let mut issued_evidence_ids = Vec::new();
            let mut minted_code_reviews = 0usize;
            let now = Utc::now().timestamp_millis();

            for rule in &rules {
                let matching_claims: Vec<_> = claims
                    .iter()
                    .filter(|c| c.criterion_id == rule.criterion_id)
                    .collect();

                if matching_claims.iter().any(|c| c.kind == "FAILED") {
                    rejected_orders.push(rule.display_order);
                    rejected_ids.push(rule.criterion_id.clone());
                    continue;
                }

                let is_pure_human = !rule.required_evidence_types.is_empty()
                    && rule
                        .required_evidence_types
                        .iter()
                        .all(|t| t == "human_experience");
                let Some(proof) = matching_claims.iter().find(|c| c.kind == "EVIDENCE") else {
                    if is_pure_human {
                        // User-owned human_experience criteria are verified AFTER engineering passes;
                        // omitting an AI claim for them must not deadlock the engineering review step.
                        awaiting_human_ids.push(rule.criterion_id.clone());
                    }
                    continue;
                };

                // Validate every explicitly cited evidence/artifact ID against SQLite.
                let mut ref_invalid = false;
                for cited_ev in &proof.cited_evidence_ids {
                    match self
                        .store
                        .get_verification_evidence(&self.submission.repo_key, cited_ev)
                        .await
                    {
                        Ok(Some(found))
                            if found.task_id == self.submission.task_id
                                && found.task_revision == expected_task_rev
                                && found.plan_id.as_deref()
                                    == Some(self.submission.plan_id.as_str())
                                && found.plan_version == Some(self.submission.plan_version)
                                && found.fingerprint.as_deref()
                                    == Some(fp.fingerprint.as_str())
                                && (fp.head_commit.is_none()
                                    || found.head_commit == fp.head_commit) => {}
                        Ok(Some(_)) => {
                            ref_invalid = true;
                            invalid_references.push(format!(
                                "{}: cited evidence '{}' belongs to a stale revision, plan, or workspace fingerprint.",
                                rule.criterion_id, cited_ev
                            ));
                        }
                        _ => {
                            ref_invalid = true;
                            invalid_references.push(format!(
                                "{}: cited evidence '{}' does not exist in this project.",
                                rule.criterion_id, cited_ev
                            ));
                        }
                    }
                }
                for cited_art in &proof.cited_artifact_ids {
                    let controlled = self
                        .store
                        .get_controlled_artifact(&self.submission.repo_key, cited_art)
                        .await
                        .ok()
                        .flatten();
                    let specialist = self
                        .store
                        .get_orchestrator_artifact(cited_art)
                        .await
                        .ok()
                        .flatten()
                        .filter(|a| a.repo_key == self.submission.repo_key);
                    if controlled.is_none() && specialist.is_none() {
                        ref_invalid = true;
                        invalid_references.push(format!(
                            "{}: cited artifact '{}' does not exist in this project.",
                            rule.criterion_id, cited_art
                        ));
                    }
                }
                if ref_invalid {
                    continue;
                }

                // Evaluate the intersection of ALL required_evidence_types for this frozen rule.
                // A read-only reviewer step may ONLY mint 'code_review' evidence (from genuine
                // file_read tool outcomes, never satisfying multiple criteria from a single read),
                // and NEVER re-signs automated_test/runtime_interaction/performance_sample/human_experience.
                let has_engineering_req = rule
                    .required_evidence_types
                    .iter()
                    .any(|req| req != "human_experience");
                let mut rule_satisfied = !rule.required_evidence_types.is_empty();
                let mut should_mint_code_review = false;

                for req_type in &rule.required_evidence_types {
                    if req_type == "human_experience" && has_engineering_req {
                        // Hybrid criterion: reviewer verifies engineering requirements now while
                        // human_experience remains pending for the user (prevents deadlock).
                        if !awaiting_human_ids.contains(&rule.criterion_id) {
                            awaiting_human_ids.push(rule.criterion_id.clone());
                        }
                        continue;
                    }
                    if req_type == "code_review" {
                        if let Err(err) = criteria::evidence_satisfies_rule(
                            rule,
                            "code_review",
                            origin_role,
                            false,
                        ) {
                            method_mismatches.push(err);
                            rule_satisfied = false;
                            continue;
                        }
                        if rule.applicable_build == criteria::ApplicableBuild::RealDevice {
                            method_mismatches.push(format!(
                                "method_mismatch::{}: code_review cannot satisfy a real-device criterion.",
                                rule.criterion_id
                            ));
                            rule_satisfied = false;
                            continue;
                        }
                        if !tool_outcomes.is_empty() {
                            if completed_file_reads == 0 {
                                method_mismatches.push(format!(
                                    "missing_file_read::{}: code_review requires at least one completed file_read tool event.",
                                    rule.criterion_id
                                ));
                                rule_satisfied = false;
                                continue;
                            }
                            if completed_file_reads == 1
                                && completed_outcomes.len() == 1
                                && minted_code_reviews >= 1
                            {
                                method_mismatches.push(format!(
                                    "single_read_multi_claim::{}: a single file_read event cannot satisfy multiple acceptance criteria.",
                                    rule.criterion_id
                                ));
                                rule_satisfied = false;
                                continue;
                            }
                            should_mint_code_review = true;
                        } else if observed && rules.len() == 1 && minted_code_reviews == 0 {
                            should_mint_code_review = true;
                        } else {
                            method_mismatches.push(format!(
                                "missing_native_tool_events::{}: native file_read evidence is required for code_review.",
                                rule.criterion_id
                            ));
                            rule_satisfied = false;
                        }
                    } else {
                        let has_matching_native = existing_evidence.iter().any(|ev| {
                            if ev.status != "passed" || ev.evidence_type != *req_type {
                                return false;
                            }
                            if ev.task_id != self.submission.task_id
                                || ev.task_revision != expected_task_rev
                                || ev.plan_id.as_deref() != Some(self.submission.plan_id.as_str())
                                || ev.plan_version != Some(self.submission.plan_version)
                            {
                                return false;
                            }
                            if ev
                                .criterion_id
                                .as_deref()
                                .is_none_or(|cid| !cid.eq_ignore_ascii_case(&rule.criterion_id))
                                || ev.criterion_digest.as_deref()
                                    != Some(rule.definition_digest.as_str())
                            {
                                return false;
                            }
                            if ev.fingerprint.as_deref() != Some(fp.fingerprint.as_str()) {
                                return false;
                            }
                            if fp.head_commit.is_some() && ev.head_commit != fp.head_commit {
                                return false;
                            }
                            if let Some(ref sid) = ev.step_id
                                && let Some(latest_id) = latest_step_runs.get(sid)
                                && ev.run_id.as_deref() != Some(latest_id.as_str())
                            {
                                return false;
                            }
                            if matches!(
                                req_type.as_str(),
                                "automated_test" | "runtime_interaction" | "performance_sample"
                            ) {
                                let cases: Vec<String> =
                                    serde_json::from_str(&ev.case_ids_json).unwrap_or_default();
                                if cases.is_empty() {
                                    return false;
                                }
                            }
                            let is_sim = serde_json::from_str::<Value>(&ev.detail_json)
                                .ok()
                                .and_then(|v| v["isSimulator"].as_bool())
                                .unwrap_or(false);
                            criteria::evidence_satisfies_rule(
                                rule,
                                &ev.evidence_type,
                                &ev.origin_role,
                                is_sim,
                            )
                            .is_ok()
                        });
                        if !has_matching_native {
                            method_mismatches.push(format!(
                                "method_mismatch::{}: requires '{}' native evidence bound to criterion digest and executed cases (reviewer text or file_read cannot re-sign it).",
                                rule.criterion_id, req_type
                            ));
                            rule_satisfied = false;
                        }
                    }
                }

                if should_mint_code_review {
                    let ev_id = format!("ev_{}", Uuid::new_v4().simple());
                    let row = StoredVerificationEvidence {
                        id: ev_id.clone(),
                        repo_key: self.submission.repo_key.clone(),
                        task_id: self.submission.task_id.clone(),
                        task_revision: expected_task_rev,
                        plan_id: Some(self.submission.plan_id.clone()),
                        plan_version: Some(self.submission.plan_version),
                        step_id: step_id.map(str::to_owned),
                        run_id: Some(self.run_id.clone()),
                        criterion_id: Some(rule.criterion_id.clone()),
                        criterion_digest: Some(rule.definition_digest.clone()),
                        evidence_type: "code_review".to_owned(),
                        source_kind: "native_cli_tool".to_owned(),
                        adapter: None,
                        status: "passed".to_owned(),
                        origin_role: origin_role.to_owned(),
                        build_id: Some(fp.fingerprint.clone()),
                        head_commit: fp.head_commit.clone(),
                        fingerprint: Some(fp.fingerprint.clone()),
                        report_digest: Some(digest(&proof.text)),
                        case_ids_json: "[]".to_owned(),
                        artifact_ids_json: serde_json::to_string(&proof.cited_artifact_ids)
                            .unwrap_or_else(|_| "[]".to_owned()),
                        summary: proof.text.chars().take(240).collect(),
                        detail_json: json!({
                            "observedCategories": completed_categories.iter().copied().collect::<Vec<_>>(),
                            "citedEvidenceIds": proof.cited_evidence_ids,
                            "fileReadCount": completed_file_reads,
                        })
                        .to_string(),
                        created_at_ms: now,
                    };
                    if self.store.append_verification_evidence(&row).await.is_ok() {
                        issued_evidence_ids.push(ev_id);
                        minted_code_reviews += 1;
                    }
                }

                if rule_satisfied {
                    covered_orders.push(rule.display_order);
                    covered_ids.push(rule.criterion_id.clone());
                }
            }

            let engineering_rule_count = rules
                .iter()
                .filter(|r| {
                    r.required_evidence_types.is_empty()
                        || r.required_evidence_types
                            .iter()
                            .any(|t| t != "human_experience")
                })
                .count();
            let missing = !observed
                || !rejected_ids.is_empty()
                || !invalid_references.is_empty()
                || !method_mismatches.is_empty()
                || covered_ids.len() < engineering_rule_count
                || (engineering_rule_count > 0 && covered_ids.is_empty());
            return (
                json!({
                    "classification": if missing { "missing_evidence" } else { "reviewed" },
                    "covered": covered_orders,
                    "coveredIds": covered_ids,
                    "awaitingHumanIds": awaiting_human_ids,
                    "rejected": rejected_orders,
                    "rejectedIds": rejected_ids,
                    "invalidReferences": invalid_references,
                    "methodMismatches": method_mismatches,
                    "issuedEvidenceIds": issued_evidence_ids,
                    "observed": observed,
                }),
                missing,
            );
        }
        (Value::Null, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbered_proofs_respect_markdown_and_exact_indices() {
        assert!(has_proof("**EVIDENCE 1** — checked 320 px", 1));
        assert!(has_proof("EVIDENCE 2: 0.1 + 0.2 returned 0.3", 2));
        assert!(numbered_result(
            "FAILED 2: expected 30, got 15",
            "FAILED",
            2
        ));
        assert!(!numbered_result("FAILED 20: wrong index", "FAILED", 2));
        assert!(!has_proof("EVIDENCE 10: checked 320 px", 1));
        assert!(!has_proof("EVIDENCE 2: OK", 2));
    }

    fn report(a: &str, b: &str) -> Report {
        let mut cases = vec![];
        for (id, val) in [("cart", a), ("game", b)] {
            if val == "omit" {
                continue;
            }
            cases.push(json!({"id":id,"location":"test.py:7","exception":"AssertionError","assertion":val,"status":if val.is_empty(){"passed"}else{"failed"}}));
        }
        parse(
            &json!({"schema":"nodal.tests.v1","complete":true,"cases":cases}).to_string(),
            Some(i32::from([a, b].iter().any(|s| !matches!(*s, "" | "omit")))),
            "/tmp/repo",
        )
        .unwrap()
    }

    #[test]
    fn no_credit_for_lost_tests_changed_assertions_or_unknown_formats() {
        let base = report("3 != 330", "");
        assert_eq!(classify(&base, &report("", "FAIL"), true), "regression");
        assert_eq!(classify(&base, &report("4 != 330", ""), true), "regression");
        assert_eq!(classify(&base, &report("3 != 330", "FAIL"), true), "mixed");
        assert_eq!(classify(&base, &report("omit", ""), true), "incomplete");
        assert_eq!(classify(&base, &base, false), "uncertain");
        assert_eq!(classify(&base, &base, true), "existing");
        assert_eq!(classify(&base, &report("", ""), false), "passed");
        for text in [
            "OK",
            "Ran 0 tests in 0s\nOK",
            "test_a (a.A) ... skipped\nRan 1 test in 1s\nOK",
            "[Earlier output truncated]\ntest_a (a.A) ... ok\nRan 1 test in 0s\nOK",
            "{}",
        ] {
            assert!(parse(text, Some(0), "/repo").is_none());
        }
        assert!(test_change("tests/test_cart.py", true));
        assert!(!test_change("game/test_input_regression.js", true));
    }

    #[cfg(unix)]
    #[test]
    fn real_cart_demo_distinguishes_independent_changes_and_fixes() {
        use std::{fs, process::Command};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(
            root.join("cart.py"),
            "def total(prices): return len(prices)\n",
        )
        .unwrap();
        fs::write(root.join("test_cart.py"),"import unittest\nfrom cart import total\nclass TestCart(unittest.TestCase):\n def test_total(self): self.assertEqual(total([125,200,5]),330)\n def test_empty(self): self.assertEqual(total([]),0)\n").unwrap();
        let run = || {
            let out = Command::new("python3")
                .current_dir(root)
                .args(["-B", "-m", "unittest", "-v"])
                .output()
                .unwrap();
            parse(
                &String::from_utf8(out.stderr).unwrap(),
                out.status.code(),
                root.to_str().unwrap(),
            )
            .unwrap()
        };
        let base = run();
        assert_eq!(base.failures.len(), 1);
        fs::write(
            root.join("cart.py"),
            "def total(prices): raise NotImplementedError\n",
        )
        .unwrap();
        let stub = run();
        assert_eq!(stub.failures.len(), 2);
        fs::write(
            root.join("cart.py"),
            "def total(prices):\n if not prices: raise ValueError('empty')\n return len(prices)\n",
        )
        .unwrap();
        let mixed = run();
        assert_eq!(mixed.failures.len(), 2);
        assert_eq!(classify(&base, &mixed, true), "mixed");
        fs::write(
            root.join("cart.py"),
            "def total(prices): return len(prices)\n",
        )
        .unwrap();
        fs::create_dir(root.join("game")).unwrap();
        fs::write(root.join("game/index.html"), "demo").unwrap();
        assert_eq!(classify(&base, &run(), true), "existing");
        fs::write(
            root.join("cart.py"),
            "def total(prices): return sum(prices)\n",
        )
        .unwrap();
        let fixed = run();
        assert_eq!(classify(&stub, &fixed, false), "passed");
        assert_eq!(classify(&fixed, &stub, false), "regression");
        assert_eq!(classify(&base, &fixed, false), "passed");
        assert_eq!(classify(&fixed, &base, false), "regression");
        let cmd = PipelineTestCommand {
            program: "python3".into(),
            args: vec![],
        };
        let env = environment(root, &cmd).unwrap();
        fs::write(root.join("requirements.txt"), "library==2").unwrap();
        assert_ne!(env, environment(root, &cmd).unwrap());
    }

    #[test]
    fn unittest_error_requires_matching_case_trace_summary_and_exit_code() {
        let raw = "test_a (test_app.Tests) ... ERROR\nERROR: test_a (test_app.Tests)\nTraceback (most recent call last):\n  File \"test_app.py\", line 3\nNotImplementedError\nRan 1 test in 0.01s\nFAILED (errors=1)";
        let base = parse(raw, Some(1), "/repo").unwrap();
        assert_eq!(base.failures.len(), 1);
        assert!(parse(raw, Some(0), "/repo").is_none());
        for broken in [
            raw.replace("ERROR: test_a", "FAIL: test_a"),
            raw.replace("ERROR: test_a", "ERROR: test_b"),
            raw.replace("File ", "Missing "),
            raw.replace("NotImplementedError", ""),
            raw.replace("errors=1", "failures=1"),
            raw.replace("Ran 1 test", "Ran 2 tests"),
            raw.replace("NotImplementedError", "ModuleNotFoundError: missing"),
            raw.replace("NotImplementedError", "ImportError: cannot import name"),
            raw.replace("test_app.Tests", "unittest.loader._FailedTest"),
        ] {
            assert!(parse(&broken, Some(1), "/repo").is_none(), "{broken}");
        }
    }
    #[cfg(unix)]
    async fn queued_baseline(path: &str) -> Execution {
        use super::super::{
            BASELINE_ID, LocalSnapshotStore, PipelineClaimLimits, PipelinePlan, PipelineRunState,
            PipelineStep,
        };
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

        let now = chrono::Utc::now().to_rfc3339();
        store
            .upsert_orchestrator_plan(
                "p",
                "repo",
                path,
                "in_progress",
                &json!({"taskId":"task","approvedVersion":1,"approved":true,"version":1})
                    .to_string(),
                &now,
                &now,
            )
            .await
            .unwrap();
        let command = PipelineTestCommand {
            program: "python3".into(),
            args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
        };
        let plan=PipelinePlan{repo_key:"repo".into(),plan_id:"p".into(),plan_version:1,task_id:"task".into(),worktree_path:path.into(),
            worktree_identity:"tree".into(),paused:false,execution_json:json!({
              "projectPath":path,"taskRevision":1,"planningContextId":"c","leadTool":"codex","criteria":["Verify controls"],
              "testCommand":command,"policy":{"rollout":"verify","autonomy":"L4","revision":0},
              "turnV2":{"repoKey":"repo","leadSessionId":"s","leadRoleId":"lead","leadLabel":"Lead","autonomyLevel":"L4"},
              "allowDynamicDbTools":false,"allowFullSchemaDbMcp":false,"selectedDbTableKeys":[]
            }).to_string()};
        store.upsert_workspace_record(&serde_json::from_value(json!({
            "entityType":"agent_task","scopeKey":"repo","recordKey":"task","status":"open",
            "payloadJson":json!({"deviceWorktreePath":path,"revision":1,"goal":"Game controls"}).to_string()
        })).unwrap()).await.unwrap();
        let step = PipelineStep {
            id: BASELINE_ID.into(),
            state: PipelineRunState::Queued,
            engine: "local_test".into(),
            writes: true,
            dependencies: vec![],
        };
        store.enqueue_pipeline(&plan, &[step]).await.unwrap();
        let run = store
            .claim_pipeline_run(
                "local_test",
                PipelineClaimLimits {
                    project: 1,
                    engine: 1,
                    lease_ms: 30_000,
                },
            )
            .await
            .unwrap()
            .unwrap();
        let lease = run.lease_token.unwrap();
        store
            .start_pipeline_run(&run.id, &lease, "{}", 16)
            .await
            .unwrap();
        Execution {
            fallback: None,
            recovery_revision: None,
            store,
            submission: plan,
            project_path: path.into(),
            task_revision: 1,
            collaboration: None,
            run_id: run.id,
            plan_step: None,
            lease,
            cancel: tokio_util::sync::CancellationToken::new(),
            test_command: Some(command),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_complete_dependency_diagnostics_can_trigger_repair() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().canonicalize().unwrap();
        let execution = queued_baseline(path.to_str().unwrap()).await;
        let fp = WorkspaceFingerprint {
            head_commit: Some("abc".into()),
            fingerprint: "before".into(),
            dirty_files: vec![],
            issue: None,
        };
        let missing = "ModuleNotFoundError: No module named 'requests'";
        let sample = execution.sample(missing, Some(1), &fp, true).await;
        assert_eq!(sample["classification"], "environment");
        assert_eq!(sample["missingDependency"], true);
        assert_eq!(sample["diagnostic"], missing);
        for (text, code) in [
            ("PermissionError: denied", Some(1)),
            (
                "[Earlier output truncated]\nModuleNotFoundError: No module named 'a'",
                Some(1),
            ),
            (missing, None),
            (missing, Some(0)),
        ] {
            let sample = execution.sample(text, code, &fp, false).await;
            assert!(sample["missingDependency"].is_null());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn baseline_evidence_survives_the_queue_without_releasing_delivery() {
        use super::super::PipelineOutcome;
        let root = tempfile::tempdir().unwrap();
        // Production submissions use checkout_identity with the canonical worktree path.
        let path = root.path().canonicalize().unwrap();
        let mut execution = queued_baseline(path.to_str().unwrap()).await;
        super::super::task_binding(&execution.store, &execution.submission, false)
            .await
            .unwrap();
        let mut fp = WorkspaceFingerprint {
            head_commit: Some("abc".into()),
            fingerprint: "before".into(),
            dirty_files: vec![],
            issue: None,
        };
        let raw = "test_total (test_cart.TestCart) ... FAIL\nFAIL: test_total (test_cart.TestCart)\n  File \"test_cart.py\", line 7\nAssertionError: 3 != 330\nRan 1 test in 0.01s\nFAILED (failures=1)";
        let baseline = execution.sample(raw, Some(1), &fp, true).await;
        assert_eq!(baseline["classification"], "baseline_failure");
        execution
            .store
            .finish_pipeline_run(
                &execution.run_id,
                &execution.lease,
                PipelineOutcome::Completed,
                &json!({"verification":baseline}).to_string(),
            )
            .await
            .unwrap();
        execution.run_id = "post".into();
        fp.fingerprint = "after".into();
        fp.dirty_files = vec![
            "README.md".into(),
            "game/main.js".into(),
            "game/test_input.js".into(),
        ];
        let (check, blocked) = execution
            .evaluation(
                super::super::StepExecutionMode::Verify,
                raw,
                false,
                Some(1),
                &fp,
            )
            .await;
        assert_eq!(check["classification"], "existing");
        assert!(!blocked);
        assert_eq!(check["exitCode"], 1);
        fp.dirty_files.push("test_cart.py".into());
        let (_, blocked) = execution
            .evaluation(
                super::super::StepExecutionMode::Verify,
                raw,
                false,
                Some(1),
                &fp,
            )
            .await;
        assert!(blocked);
        execution.test_command = None;
        for (observed, missing) in [(true, false), (false, true)] {
            let (_, blocked) = execution
                .evaluation(
                    super::super::StepExecutionMode::ReadOnly,
                    "EVIDENCE 1: tested both keys",
                    observed,
                    Some(0),
                    &fp,
                )
                .await;
            assert_eq!(blocked, missing);
        }
    }
}
