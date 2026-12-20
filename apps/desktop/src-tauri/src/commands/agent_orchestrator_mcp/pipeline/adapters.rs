//! P3-02: Real test & runtime verification adapters (`nodal.tests.v1`, `python_unittest`,
//! `node_tap` including non-zero failures, `cargo_test`, `playwright`, plus honest extension
//! validators for `xctest`, `unity_test_framework`, and `performance_sample`) and the
//! project-scoped controlled verification artifact vault.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write as _,
    path::{Component, Path, PathBuf},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot_store::{
    LocalSnapshotStore, delivery_evidence::StoredControlledArtifact,
    pipeline_store::PipelineTestCommand,
};
use uuid::Uuid;

pub(crate) const MAX_CONTROLLED_ARTIFACT_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_CONTROLLED_REPORT_BYTES: usize = 16 * 1024 * 1024;

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TestAdapterKind {
    NodalTestsV1,
    PythonUnittest,
    NodeTap,
    CargoTest,
    Playwright,
    XcTest,
    UnityTestFramework,
    PerformanceSample,
}

impl TestAdapterKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NodalTestsV1 => "nodal.tests.v1",
            Self::PythonUnittest => "python_unittest",
            Self::NodeTap => "node_tap",
            Self::CargoTest => "cargo_test",
            Self::Playwright => "playwright",
            Self::XcTest => "xctest",
            Self::UnityTestFramework => "unity_test_framework",
            Self::PerformanceSample => "performance_sample",
        }
    }

    pub(crate) fn evidence_type(self) -> &'static str {
        match self {
            Self::Playwright => "runtime_interaction",
            Self::PerformanceSample => "performance_sample",
            Self::NodalTestsV1
            | Self::PythonUnittest
            | Self::NodeTap
            | Self::CargoTest
            | Self::XcTest
            | Self::UnityTestFramework => "automated_test",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ParsedStatus {
    Passed,
    Failed,
    Skipped,
    CompileFailed,
    EnvironmentUnavailable,
    Incomplete,
    ExitCodeConflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ParsedAttachment {
    pub kind: String,
    pub source_path: String,
    pub mime_type: String,
    pub case_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ParsedCriterionOutcome {
    pub criterion_id: String,
    pub status: String,
    pub case_ids: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ParsedTestReport {
    pub adapter: TestAdapterKind,
    pub status: ParsedStatus,
    pub cases: BTreeSet<String>,
    pub case_names: Vec<String>,
    pub passed_case_names: Vec<String>,
    pub failed_case_names: Vec<String>,
    pub skipped_case_names: Vec<String>,
    pub failures: BTreeMap<String, String>,
    pub skipped_count: usize,
    pub retried_count: usize,
    pub diagnostic: Option<String>,
    pub missing_dependency: bool,
    pub is_simulator: bool,
    pub target_device: Option<String>,
    pub report_run_id: Option<String>,
    pub report_head_commit: Option<String>,
    pub criterion_outcomes: Vec<ParsedCriterionOutcome>,
    pub attachments: Vec<ParsedAttachment>,
    pub report_digest: String,
}

impl ParsedTestReport {
    fn with_binding(mut self, data: &Value) -> Self {
        for (field, slot) in [
            ("runId", &mut self.report_run_id),
            ("headCommit", &mut self.report_head_commit),
        ] {
            if let Some(value) = data.get(field) {
                if let Some(id) = value.as_str().filter(|id| !id.trim().is_empty()) {
                    *slot = Some(id.to_owned());
                } else {
                    self.status = ParsedStatus::Incomplete;
                    self.diagnostic = Some(format!("Invalid test report {field}."));
                }
            }
        }
        self
    }

    /// Report producers may omit identity fields, but supplied identifiers must
    /// describe this run and the exact checkout that produced the evidence.
    pub(super) fn validate_binding(&self, run_id: &str, head: Option<&str>) -> Result<(), String> {
        if self.report_run_id.as_deref().is_some_and(|id| id != run_id) {
            return Err("Replayed report rejected: runId does not match the active run.".into());
        }
        if self
            .report_head_commit
            .as_deref()
            .is_some_and(|oid| Some(oid) != head)
        {
            return Err(
                "Replayed report rejected: headCommit does not match checkout HEAD.".into(),
            );
        }
        Ok(())
    }

    fn empty(adapter: TestAdapterKind, status: ParsedStatus, text: &str) -> Self {
        Self {
            adapter,
            status,
            cases: BTreeSet::new(),
            case_names: Vec::new(),
            passed_case_names: Vec::new(),
            failed_case_names: Vec::new(),
            skipped_case_names: Vec::new(),
            failures: BTreeMap::new(),
            skipped_count: 0,
            retried_count: 0,
            diagnostic: None,
            missing_dependency: false,
            is_simulator: false,
            target_device: None,
            report_run_id: None,
            report_head_commit: None,
            criterion_outcomes: Vec::new(),
            attachments: Vec::new(),
            report_digest: digest(text),
        }
    }
}

pub(crate) fn missing_dependency_diagnostic(text: &str) -> Option<String> {
    let line = text.lines().find(|line| {
        [
            "ModuleNotFoundError: No module named",
            "Cannot find module",
            "Cannot find package",
            "ERR_MODULE_NOT_FOUND",
            "command not found",
            "Executable doesn't exist",
            "Please run the following command to download new browsers",
        ]
        .iter()
        .any(|s| line.contains(s))
    })?;
    Some(super::delivery::tail(line).chars().take(240).collect())
}

pub(crate) fn is_environment_error(text: &str) -> bool {
    missing_dependency_diagnostic(text).is_some()
        || [
            "ModuleNotFoundError",
            "command not found",
            "No such file or directory",
            "ImportError",
            "FileNotFoundError",
            "PermissionError",
            "browserType.launch",
            "playwright: not found",
            "Failed to launch browser",
            "ENOENT",
            "not installed",
        ]
        .iter()
        .any(|marker| text.contains(marker))
}

pub(crate) fn detect_adapter_for_command(command: &PipelineTestCommand) -> Option<TestAdapterKind> {
    let stem = Path::new(&command.program)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if stem == "cargo" && command.args.iter().any(|a| a == "test") {
        return Some(TestAdapterKind::CargoTest);
    }
    if stem == "node"
        && command.args.iter().any(|a| a == "--test")
        && command.args.iter().any(|a| a == "--test-reporter=tap")
    {
        return Some(TestAdapterKind::NodeTap);
    }
    if stem.starts_with("python") && command.args.windows(2).any(|w| w == ["-m", "unittest"]) {
        return Some(TestAdapterKind::PythonUnittest);
    }
    if stem == "playwright"
        || command.args.iter().any(|a| {
            let lower = a.to_ascii_lowercase();
            lower == "playwright"
                || lower.ends_with("/playwright")
                || lower.ends_with("\\playwright")
                || lower.contains("playwright/cli.js")
                || lower.contains("playwright\\cli.js")
        })
    {
        return Some(TestAdapterKind::Playwright);
    }
    if stem == "xcodebuild"
        && command
            .args
            .iter()
            .any(|a| a == "test" || a == "test-without-building")
    {
        return Some(TestAdapterKind::XcTest);
    }
    if stem.contains("unity")
        && command
            .args
            .iter()
            .any(|a| a.eq_ignore_ascii_case("-runTests"))
    {
        return Some(TestAdapterKind::UnityTestFramework);
    }
    None
}

/// Parses a complete controlled test report (from controlled report file or complete output).
/// Never treats truncated logs, zero executed cases, skipped-only runs, or exit-code conflicts as pass.
pub(crate) fn parse_test_report(
    command: Option<&PipelineTestCommand>,
    text: &str,
    code: Option<i32>,
    root: &str,
    truncated: bool,
) -> ParsedTestReport {
    if truncated
        || text.len() > MAX_CONTROLLED_REPORT_BYTES
        || text.contains("[Earlier output truncated]")
    {
        let adapter = command
            .and_then(detect_adapter_for_command)
            .unwrap_or(TestAdapterKind::NodalTestsV1);
        let mut out = ParsedTestReport::empty(adapter, ParsedStatus::Incomplete, text);
        out.diagnostic =
            Some("Report output was truncated or exceeded controlled size limit.".into());
        return out;
    }

    let trimmed = text.trim();
    if trimmed.starts_with('{')
        && let Ok(data) = serde_json::from_str::<Value>(trimmed)
    {
        let report = if data["schema"] == "nodal.tests.v1" {
            Some(parse_nodal_tests_v1(&data, text, code, root))
        } else if data["schema"] == "nodal.perf.v1" {
            Some(parse_performance_sample(&data, text, code))
        } else if data["schema"] == "unity.tests.v1" || data.get("testRun").is_some() {
            Some(parse_unity_json(&data, text, code))
        } else if (data.get("suites").is_some()
            && (data.get("stats").is_some()
                || data.get("config").is_some()
                || data.get("errors").is_some()))
            || (data.get("schema").is_none()
                && data
                    .get("errors")
                    .and_then(Value::as_array)
                    .is_some_and(|e| !e.is_empty()))
        {
            Some(parse_playwright_json(&data, text, code, root))
        } else {
            None
        };
        if let Some(report) = report {
            return report.with_binding(&data);
        }
    }

    if let Some(kind) = command.and_then(detect_adapter_for_command) {
        return match kind {
            TestAdapterKind::NodeTap => parse_node_tap_report(trimmed, code, root),
            TestAdapterKind::PythonUnittest => parse_python_unittest_report(trimmed, code, root),
            TestAdapterKind::CargoTest => parse_cargo_test_report(trimmed, code, root),
            TestAdapterKind::Playwright => parse_playwright_text_or_json(trimmed, code, root),
            TestAdapterKind::XcTest => parse_xctest_report(trimmed, code),
            TestAdapterKind::UnityTestFramework => {
                let mut out = ParsedTestReport::empty(
                    TestAdapterKind::UnityTestFramework,
                    ParsedStatus::Incomplete,
                    text,
                );
                out.diagnostic = Some(
                    "Unity Test Framework requires a complete structured JSON/XML report.".into(),
                );
                out
            }
            TestAdapterKind::NodalTestsV1 | TestAdapterKind::PerformanceSample => {
                ParsedTestReport::empty(kind, ParsedStatus::Incomplete, text)
            }
        };
    }

    // Auto-detect from output shape when command hint is absent (e.g. wrapper scripts).
    if trimmed.starts_with("TAP version 13") {
        return parse_node_tap_report(trimmed, code, root);
    }
    if trimmed.contains("test result:")
        || trimmed.contains("error[E")
        || trimmed.contains("could not compile")
    {
        return parse_cargo_test_report(trimmed, code, root);
    }
    if trimmed.contains("Test Case '") && trimmed.contains("Executed ") {
        return parse_xctest_report(trimmed, code);
    }
    let unittest = parse_python_unittest_report(trimmed, code, root);
    if !matches!(unittest.status, ParsedStatus::Incomplete) || unittest.missing_dependency {
        return unittest;
    }

    let mut fallback = ParsedTestReport::empty(
        TestAdapterKind::NodalTestsV1,
        ParsedStatus::Incomplete,
        text,
    );
    if is_environment_error(trimmed) {
        fallback.status = ParsedStatus::EnvironmentUnavailable;
        if code.is_some_and(|c| c != 0)
            && let Some(diag) = missing_dependency_diagnostic(trimmed)
        {
            fallback.missing_dependency = true;
            fallback.diagnostic = Some(diag);
        }
    }
    fallback
}

#[allow(clippy::too_many_lines)]
pub(crate) fn parse_nodal_tests_v1(
    data: &Value,
    raw_text: &str,
    code: Option<i32>,
    root: &str,
) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(
        TestAdapterKind::NodalTestsV1,
        ParsedStatus::Incomplete,
        raw_text,
    );
    if data["schema"] != "nodal.tests.v1" || data["complete"] != true {
        out.diagnostic = Some("nodal.tests.v1 report is incomplete.".into());
        return out;
    }
    if let Some(env_kind) = data["environment"]["kind"].as_str() {
        out.target_device = Some(env_kind.to_owned());
        out.is_simulator = env_kind.eq_ignore_ascii_case("simulator");
    }
    let Some(cases) = data["cases"].as_array() else {
        out.diagnostic = Some("nodal.tests.v1 report has no cases array.".into());
        return out;
    };
    for case in cases {
        let Some(id) = case["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            out.diagnostic = Some("nodal.tests.v1 contains a case with an empty id.".into());
            return out;
        };
        if !out.cases.insert(digest(id)) {
            out.diagnostic = Some(format!("nodal.tests.v1 contains duplicate case id '{id}'."));
            return out;
        }
        if out.case_names.len() < 200 {
            out.case_names.push(id.to_owned());
        }
        if case["retried"].as_bool().unwrap_or(false) {
            out.retried_count += 1;
        }
        match case["status"].as_str() {
            Some("passed") => {
                if out.passed_case_names.len() < 200 {
                    out.passed_case_names.push(id.to_owned());
                }
            }
            Some("skipped") => {
                out.skipped_count += 1;
                if out.skipped_case_names.len() < 200 {
                    out.skipped_case_names.push(id.to_owned());
                }
            }
            Some("failed") => {
                if out.failed_case_names.len() < 200 {
                    out.failed_case_names.push(id.to_owned());
                }
                let mut signature = Vec::new();
                for field in ["location", "exception", "assertion"] {
                    let Some(value) = case[field]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        out.diagnostic = Some(format!(
                            "nodal.tests.v1 failed case '{id}' is missing required field '{field}'."
                        ));
                        return out;
                    };
                    signature.push(value.replace(root, "."));
                }
                out.failures
                    .insert(digest(id), digest(json!(signature).to_string()));
            }
            _ => {
                out.diagnostic = Some(format!("nodal.tests.v1 case '{id}' has unknown status."));
                return out;
            }
        }
    }

    if let Some(criteria) = data["criteria"].as_array() {
        for item in criteria {
            let Some(cid) = item["criterionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let status = item["status"]
                .as_str()
                .unwrap_or("failed")
                .trim()
                .to_ascii_lowercase();
            let case_ids = item["caseIds"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let summary = item["summary"].as_str().unwrap_or("").trim().to_owned();
            out.criterion_outcomes.push(ParsedCriterionOutcome {
                criterion_id: cid.to_ascii_uppercase(),
                status,
                case_ids,
                summary,
            });
        }
    }

    if let Some(attachments) = data["attachments"].as_array() {
        for att in attachments {
            let (Some(kind), Some(path)) = (
                att["kind"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                att["path"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            ) else {
                continue;
            };
            let mime = att["mimeType"]
                .as_str()
                .unwrap_or("application/octet-stream")
                .to_owned();
            out.attachments.push(ParsedAttachment {
                kind: kind.to_owned(),
                source_path: path.to_owned(),
                mime_type: mime,
                case_id: att["caseId"].as_str().map(str::to_owned),
            });
        }
    }

    if out.missing_dependency && !out.failures.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        return out;
    }

    if out.cases.is_empty() {
        out.diagnostic = Some("nodal.tests.v1 reported zero executed test cases.".into());
        return out;
    }
    let expected_code = i32::from(!out.failures.is_empty());
    if code != Some(expected_code) {
        out.status = ParsedStatus::ExitCodeConflict;
        out.diagnostic = Some(format!(
            "Process exit code ({code:?}) conflicts with report failures ({}).",
            out.failures.len()
        ));
        return out;
    }
    if out.skipped_count > 0 && out.failures.is_empty() {
        out.status = ParsedStatus::Skipped;
        out.diagnostic = Some(format!(
            "{} test case(s) were skipped; skipped tests cannot count as a complete pass.",
            out.skipped_count
        ));
        return out;
    }
    out.status = if out.failures.is_empty() {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

/// Strict Node TAP 13 parser supporting BOTH exit-0 passing runs AND non-zero failing runs
/// with YAML diagnostics so Node TAP participates in baseline vs regression classification.
#[allow(clippy::too_many_lines)]
pub(crate) fn parse_node_tap_report(text: &str, code: Option<i32>, root: &str) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(TestAdapterKind::NodeTap, ParsedStatus::Incomplete, text);
    if is_environment_error(text) && !text.starts_with("TAP version 13") {
        out.status = ParsedStatus::EnvironmentUnavailable;
        if code.is_some_and(|c| c != 0)
            && let Some(diag) = missing_dependency_diagnostic(text)
        {
            out.missing_dependency = true;
            out.diagnostic = Some(diag);
        }
        return out;
    }

    let mut lines = text.trim().lines().peekable();
    if lines.next() != Some("TAP version 13") {
        out.diagnostic = Some("Node TAP stream did not start with 'TAP version 13'.".into());
        return out;
    }

    let duration_valid = |line: &str, prefix: &str| {
        line.strip_prefix(prefix)
            .and_then(|s| s.trim().parse::<f64>().ok())
            .is_some_and(|s| s.is_finite() && s >= 0.0)
    };

    let mut pass_count = 0usize;
    let mut fail_count = 0usize;
    let mut skip_count = 0usize;
    while let Some(peek) = lines.peek().copied() {
        if peek.starts_with("1..") {
            break;
        }
        let Some(name) = peek.strip_prefix("# Subtest: ") else {
            out.diagnostic = Some(format!("Unexpected Node TAP line: {peek}"));
            return out;
        };
        lines.next();
        if name.trim().is_empty() || name.contains('#') || !out.cases.insert(digest(name)) {
            out.diagnostic = Some(format!("Invalid or duplicate Node TAP subtest '{name}'."));
            return out;
        }
        if out.case_names.len() < 200 {
            out.case_names.push(name.to_owned());
        }
        let n = out.cases.len();
        let Some(result_line) = lines.next() else {
            out.diagnostic = Some("Truncated Node TAP test result line.".into());
            return out;
        };
        let ok_prefix = format!("ok {n} - {name}");
        let skip_prefix = format!("{ok_prefix} # SKIP");
        let passed = if result_line == ok_prefix {
            pass_count += 1;
            if out.passed_case_names.len() < 200 {
                out.passed_case_names.push(name.to_owned());
            }
            true
        } else if result_line == skip_prefix
            || result_line
                .strip_prefix(&skip_prefix)
                .is_some_and(|rest| rest.starts_with(char::is_whitespace))
        {
            skip_count += 1;
            if out.skipped_case_names.len() < 200 {
                out.skipped_case_names.push(name.to_owned());
            }
            true
        } else if result_line == format!("not ok {n} - {name}") {
            fail_count += 1;
            if out.failed_case_names.len() < 200 {
                out.failed_case_names.push(name.to_owned());
            }
            false
        } else {
            out.diagnostic = Some(format!(
                "Node TAP result line did not match subtest {n}: {result_line}"
            ));
            return out;
        };

        if lines.next() != Some("  ---") {
            out.diagnostic = Some("Missing Node TAP YAML block start.".into());
            return out;
        }
        let mut saw_duration = false;
        let mut saw_end = false;
        let mut diag_lines = Vec::new();
        for yaml_line in lines.by_ref() {
            if yaml_line == "  ..." {
                saw_end = true;
                break;
            }
            if duration_valid(yaml_line, "  duration_ms: ") {
                saw_duration = true;
            } else if !passed {
                let normalized = yaml_line.trim().replace(root, ".");
                if !normalized.starts_with("duration_ms:") && !normalized.starts_with("type:") {
                    diag_lines.push(normalized);
                }
            } else if yaml_line != "  type: 'test'" && !yaml_line.starts_with("  location:") {
                out.diagnostic = Some(format!(
                    "Unexpected YAML field in passing Node TAP case: {yaml_line}"
                ));
                return out;
            }
        }
        if !saw_end || !saw_duration {
            out.diagnostic = Some("Incomplete Node TAP YAML diagnostic block.".into());
            return out;
        }
        if !passed {
            let sig_source = if diag_lines.is_empty() {
                format!("not_ok:{name}")
            } else {
                diag_lines.join("\n")
            };
            out.failures.insert(digest(name), digest(sig_source));
        }
    }

    let count = out.cases.len();
    if count == 0 || lines.next() != Some(format!("1..{count}").as_str()) {
        out.diagnostic = Some("Missing or mismatched Node TAP plan count.".into());
        return out;
    }
    let parse_footer_num = |line: Option<&str>, prefix: &str| -> Option<usize> {
        line?.strip_prefix(prefix)?.trim().parse::<usize>().ok()
    };
    let tests_footer = parse_footer_num(lines.next(), "# tests ");
    let suites_footer = parse_footer_num(lines.next(), "# suites ");
    let pass_footer = parse_footer_num(lines.next(), "# pass ");
    let fail_footer = parse_footer_num(lines.next(), "# fail ");
    let cancelled_footer = parse_footer_num(lines.next(), "# cancelled ");
    let skipped_footer = parse_footer_num(lines.next(), "# skipped ");
    let todo_footer = parse_footer_num(lines.next(), "# todo ");
    let duration_ok = lines
        .next()
        .is_some_and(|line| duration_valid(line, "# duration_ms "));

    if tests_footer != Some(count)
        || suites_footer != Some(0)
        || pass_footer != Some(pass_count)
        || fail_footer != Some(fail_count)
        || skipped_footer != Some(skip_count)
        || cancelled_footer != Some(0)
        || todo_footer != Some(0)
        || !duration_ok
        || lines.next().is_some()
    {
        out.diagnostic =
            Some("Node TAP summary footer did not match observed test results.".into());
        return out;
    }
    out.skipped_count = skip_count;
    if out.skipped_count > 0 {
        out.status = ParsedStatus::Skipped;
        out.diagnostic = Some(format!("Node TAP skipped {} test(s).", out.skipped_count));
        return out;
    }
    let exit_ok = if fail_count == 0 {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        out.diagnostic = Some(format!(
            "Node TAP exit code ({code:?}) conflicts with observed failures ({fail_count})."
        ));
        return out;
    }
    out.status = if fail_count == 0 {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

#[allow(clippy::too_many_lines)]
pub(crate) fn parse_python_unittest_report(
    body: &str,
    code: Option<i32>,
    root: &str,
) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(
        TestAdapterKind::PythonUnittest,
        ParsedStatus::Incomplete,
        body,
    );
    let mut expected = BTreeMap::new();
    let (mut failures, mut errors) = (0usize, 0usize);
    let mut count = None;
    let mut pending = None;
    let mut trace = String::new();
    let environment_issue = is_environment_error(body);

    for line in body.lines() {
        if let Some((id, status)) = line.split_once(" ... ") {
            if !id.ends_with(')') || !id.contains(" (") || !out.cases.insert(digest(id)) {
                return out;
            }
            if out.case_names.len() < 200 {
                out.case_names.push(id.to_owned());
            }
            if status == "ok" {
                if out.passed_case_names.len() < 200 {
                    out.passed_case_names.push(id.to_owned());
                }
                continue;
            }
            if status == "FAIL" {
                failures += 1;
                if out.failed_case_names.len() < 200 {
                    out.failed_case_names.push(id.to_owned());
                }
                expected.insert(id, "FAIL");
            } else if status == "ERROR"
                && !environment_issue
                && !id.contains("unittest.loader._FailedTest")
            {
                errors += 1;
                if out.failed_case_names.len() < 200 {
                    out.failed_case_names.push(id.to_owned());
                }
                expected.insert(id, "ERROR");
            } else if status.starts_with("skipped") {
                out.skipped_count += 1;
                if out.skipped_case_names.len() < 200 {
                    out.skipped_case_names.push(id.to_owned());
                }
            } else {
                if environment_issue {
                    out.status = ParsedStatus::EnvironmentUnavailable;
                    if code.is_some_and(|c| c != 0)
                        && let Some(diag) = missing_dependency_diagnostic(body)
                    {
                        out.missing_dependency = true;
                        out.diagnostic = Some(diag);
                    }
                }
                return out;
            }
        } else if line.starts_with("FAIL: ") || line.starts_with("ERROR: ") {
            let Some((kind, id)) = line.split_once(": ") else {
                return out;
            };
            if pending.is_some() || expected.remove(id) != Some(kind) {
                return out;
            }
            pending = Some((id, kind));
            trace.clear();
        } else if let Some(n) = line.strip_prefix("Ran ") {
            if count.is_some()
                || pending.is_some()
                || !(n.contains(" tests in ") || n.contains(" test in "))
            {
                return out;
            }
            let Some(parsed) = n
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<usize>().ok())
            else {
                return out;
            };
            count = Some(parsed);
        } else if let Some((id, kind)) = pending {
            if line.trim_start().starts_with("File ") {
                trace.push_str(&line.replace(root, "."));
            } else if !trace.is_empty()
                && !line.is_empty()
                && !line.starts_with(char::is_whitespace)
            {
                let Some(exception) = line.split(':').next() else {
                    return out;
                };
                if kind == "ERROR" {
                    if !exception.ends_with("Error")
                        || !exception
                            .chars()
                            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.'))
                    {
                        return out;
                    }
                    trace.push_str("ERROR:");
                } else if exception != "AssertionError" {
                    return out;
                }
                trace.push_str(line);
                out.failures.insert(digest(id), digest(&trace));
                pending = None;
            }
        }
    }

    if environment_issue && out.failures.is_empty() && out.cases.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        if code.is_some_and(|c| c != 0)
            && let Some(diag) = missing_dependency_diagnostic(body)
        {
            out.missing_dependency = true;
            out.diagnostic = Some(diag);
        }
        return out;
    }

    let last_line = body.lines().last().unwrap_or_default();
    if out.skipped_count > 0 && failures == 0 && errors == 0 {
        out.status = ParsedStatus::Skipped;
        out.diagnostic = Some(format!(
            "Python unittest skipped {} case(s); skipped cases do not satisfy full pass.",
            out.skipped_count
        ));
        return out;
    }

    let summary = match (failures, errors) {
        (0, 0) => "OK".to_owned(),
        (n, 0) => format!("FAILED (failures={n})"),
        (0, n) => format!("FAILED (errors={n})"),
        (f, e) => format!("FAILED (failures={f}, errors={e})"),
    };
    if pending.is_some()
        || !expected.is_empty()
        || count != Some(out.cases.len())
        || out.cases.is_empty()
        || last_line != summary
    {
        if environment_issue {
            out.status = ParsedStatus::EnvironmentUnavailable;
            if code.is_some_and(|c| c != 0)
                && let Some(diag) = missing_dependency_diagnostic(body)
            {
                out.missing_dependency = true;
                out.diagnostic = Some(diag);
            }
        }
        return out;
    }

    let expected_code = i32::from(!out.failures.is_empty());
    if code != Some(expected_code) {
        out.status = ParsedStatus::ExitCodeConflict;
        out.diagnostic = Some(format!(
            "Python unittest exit code ({code:?}) conflicts with report summary ({summary})."
        ));
        return out;
    }
    out.status = if out.failures.is_empty() {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

/// Parses `cargo test` output (multiple test binaries supported), distinguishing compile failure,
/// zero executed tests, ignored/skipped cases, exit-code conflict, and per-test failure signatures.
#[allow(clippy::too_many_lines)]
pub(crate) fn parse_cargo_test_report(
    text: &str,
    code: Option<i32>,
    root: &str,
) -> ParsedTestReport {
    let mut out =
        ParsedTestReport::empty(TestAdapterKind::CargoTest, ParsedStatus::Incomplete, text);

    if is_environment_error(text) && !text.contains("test result:") {
        out.status = ParsedStatus::EnvironmentUnavailable;
        out.diagnostic = missing_dependency_diagnostic(text)
            .or_else(|| Some("Cargo toolchain is unavailable in the environment.".into()));
        out.missing_dependency = missing_dependency_diagnostic(text).is_some();
        return out;
    }

    if text.contains("could not compile")
        || text.lines().any(|l| {
            let t = l.trim_start();
            t.starts_with("error[E") || t.starts_with("error: could not compile")
        })
    {
        out.status = ParsedStatus::CompileFailed;
        out.diagnostic = text
            .lines()
            .find(|l| l.trim_start().starts_with("error"))
            .map(|l| l.replace(root, ".").chars().take(240).collect());
        return out;
    }

    let mut summary_passed = 0usize;
    let mut summary_failed = 0usize;
    let mut summary_ignored = 0usize;
    let mut saw_summary = false;
    let mut current_suite = String::from("default");
    let mut current_failure: Option<String> = None;
    let mut failure_traces: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Running ") {
            current_suite = rest.replace(root, ".");
            continue;
        }
        if let Some(after) = trimmed.strip_prefix("---- ")
            && let Some(name) = after.strip_suffix(" stdout ----")
        {
            current_failure = Some(name.trim().to_owned());
            continue;
        }
        if trimmed == "failures:" || trimmed.starts_with("test result:") {
            current_failure = None;
        }
        if let Some(ref failing_name) = current_failure {
            if !trimmed.is_empty() && !trimmed.starts_with("note: run with") {
                failure_traces
                    .entry(failing_name.clone())
                    .or_default()
                    .push(trimmed.replace(root, "."));
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("test ")
            && let Some((name, status)) = rest.rsplit_once(" ... ")
        {
            let case_key = format!("{current_suite}::{name}");
            let status_clean = status.split_whitespace().next().unwrap_or("");
            match status_clean {
                "ok" => {
                    out.cases.insert(digest(&case_key));
                    if out.case_names.len() < 200 {
                        out.case_names.push(name.to_owned());
                    }
                    if out.passed_case_names.len() < 200 {
                        out.passed_case_names.push(name.to_owned());
                    }
                }
                "FAILED" => {
                    out.cases.insert(digest(&case_key));
                    if out.case_names.len() < 200 {
                        out.case_names.push(name.to_owned());
                    }
                    if out.failed_case_names.len() < 200 {
                        out.failed_case_names.push(name.to_owned());
                    }
                    out.failures.insert(digest(&case_key), digest(name));
                }
                "ignored" | "ignored," => {
                    out.skipped_count += 1;
                    if out.skipped_case_names.len() < 200 {
                        out.skipped_case_names.push(name.to_owned());
                    }
                }
                _ => {}
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("test result: ")
            && let Some((_, counts)) = rest.split_once(". ")
        {
            saw_summary = true;
            for part in counts.split(';') {
                let mut tokens = part.split_whitespace();
                let Some(num) = tokens.next().and_then(|n| n.parse::<usize>().ok()) else {
                    continue;
                };
                match tokens.next().unwrap_or("") {
                    "passed" => summary_passed += num,
                    "failed" => summary_failed += num,
                    "ignored" => summary_ignored += num,
                    _ => {}
                }
            }
        }
    }

    // Refine failure signatures with captured panic traces where available.
    for (case_name, lines) in &failure_traces {
        let sig = digest(lines.join("\n"));
        let matching_keys: Vec<String> = out
            .case_names
            .iter()
            .filter(|name| *name == case_name)
            .cloned()
            .collect();
        if !matching_keys.is_empty() {
            let expected = digest(case_name);
            for v in out.failures.values_mut() {
                if *v == expected {
                    v.clone_from(&sig);
                }
            }
        }
    }

    out.skipped_count = out.skipped_count.max(summary_ignored);

    if !saw_summary {
        out.diagnostic =
            Some("Cargo test output did not contain a complete 'test result:' summary.".into());
        return out;
    }
    if summary_passed + summary_failed == 0 {
        out.status = if out.skipped_count > 0 {
            ParsedStatus::Skipped
        } else {
            ParsedStatus::Incomplete
        };
        out.diagnostic = Some("Cargo test executed zero active test cases.".into());
        return out;
    }
    if summary_failed != out.failures.len() && summary_failed > 0 && out.failures.is_empty() {
        // E.g. quiet summary without per-case lines; record deterministic placeholder failure.
        out.failures.insert(
            digest("cargo::summary_failure"),
            digest(format!("failed={summary_failed}")),
        );
    }
    let exit_ok = if summary_failed == 0 {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        out.diagnostic = Some(format!(
            "Cargo exit code ({code:?}) conflicts with test summary ({summary_passed} passed, {summary_failed} failed)."
        ));
        return out;
    }
    out.status = if summary_failed > 0 {
        ParsedStatus::Failed
    } else {
        ParsedStatus::Passed
    };
    out
}

fn parse_playwright_text_or_json(text: &str, code: Option<i32>, root: &str) -> ParsedTestReport {
    if let Some(start) = text.find('{') {
        let parsed_val = serde_json::Deserializer::from_str(&text[start..])
            .into_iter::<Value>()
            .next()
            .and_then(Result::ok)
            .or_else(|| {
                let end = text.rfind('}')?;
                (start < end)
                    .then(|| serde_json::from_str::<Value>(&text[start..=end]).ok())
                    .flatten()
            });
        if let Some(data) = parsed_val
            && (data.get("suites").is_some() || data.get("errors").is_some())
        {
            return parse_playwright_json(&data, text, code, root);
        }
    }
    let mut out =
        ParsedTestReport::empty(TestAdapterKind::Playwright, ParsedStatus::Incomplete, text);
    if is_environment_error(text) {
        out.status = ParsedStatus::EnvironmentUnavailable;
        out.diagnostic = missing_dependency_diagnostic(text)
            .or_else(|| Some("Playwright browser runtime is unavailable.".into()));
        out.missing_dependency = missing_dependency_diagnostic(text).is_some();
    } else {
        out.diagnostic =
            Some("Playwright requires a complete JSON report (--reporter=json).".into());
    }
    out
}

#[allow(clippy::too_many_lines)]
fn walk_playwright_suite(suite: &Value, prefix: &str, root: &str, out: &mut ParsedTestReport) {
    let title = suite["title"].as_str().unwrap_or("").trim();
    let next_prefix = match (prefix.is_empty(), title.is_empty()) {
        (true, true) => String::new(),
        (true, false) => title.to_owned(),
        (false, true) => prefix.to_owned(),
        (false, false) => format!("{prefix} > {title}"),
    };
    if let Some(specs) = suite["specs"].as_array() {
        for spec in specs {
            let spec_title = spec["title"].as_str().unwrap_or("unnamed").trim();
            let full_id = if next_prefix.is_empty() {
                spec_title.to_owned()
            } else {
                format!("{next_prefix} > {spec_title}")
            };
            if let Some(tests) = spec["tests"].as_array() {
                for test in tests {
                    let project = test["projectName"].as_str().unwrap_or("").trim();
                    let case_id = if project.is_empty() {
                        full_id.clone()
                    } else {
                        format!("[{project}] {full_id}")
                    };
                    let status = test["status"].as_str().unwrap_or("unexpected");
                    if let Some(results) = test["results"].as_array() {
                        if results.len() > 1 {
                            out.retried_count += 1;
                        }
                        for result in results {
                            if let Some(attachments) = result["attachments"].as_array() {
                                for att in attachments {
                                    if let Some(path) = att["path"]
                                        .as_str()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                    {
                                        let mime = att["contentType"]
                                            .as_str()
                                            .unwrap_or("application/octet-stream")
                                            .to_owned();
                                        let name =
                                            att["name"].as_str().unwrap_or("").to_ascii_lowercase();
                                        let is_zip = Path::new(path)
                                            .extension()
                                            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
                                        let kind = if name.contains("trace")
                                            || mime.contains("zip")
                                            || is_zip
                                        {
                                            "trace"
                                        } else if name.contains("screenshot")
                                            || mime.starts_with("image/")
                                        {
                                            "screenshot"
                                        } else {
                                            "log"
                                        };
                                        out.attachments.push(ParsedAttachment {
                                            kind: kind.to_owned(),
                                            source_path: path.to_owned(),
                                            mime_type: mime,
                                            case_id: Some(case_id.clone()),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    match status {
                        "expected" | "passed" | "flaky" => {
                            out.cases.insert(digest(&case_id));
                            if out.case_names.len() < 200 {
                                out.case_names.push(case_id.clone());
                            }
                            if out.passed_case_names.len() < 200 {
                                out.passed_case_names.push(case_id);
                            }
                        }
                        "skipped" => {
                            out.skipped_count += 1;
                            if out.skipped_case_names.len() < 200 {
                                out.skipped_case_names.push(case_id);
                            }
                        }
                        _ => {
                            out.cases.insert(digest(&case_id));
                            if out.case_names.len() < 200 {
                                out.case_names.push(case_id.clone());
                            }
                            if out.failed_case_names.len() < 200 {
                                out.failed_case_names.push(case_id.clone());
                            }
                            let err_msg = test["results"]
                                .as_array()
                                .and_then(|arr| arr.last())
                                .and_then(|r| {
                                    r["error"]["message"]
                                        .as_str()
                                        .or_else(|| r["error"]["stack"].as_str())
                                        .or_else(|| {
                                            r["errors"]
                                                .as_array()
                                                .and_then(|errs| errs.first())
                                                .and_then(|e| e["message"].as_str())
                                        })
                                })
                                .unwrap_or("playwright_failure")
                                .replace(root, ".");
                            if is_environment_error(&err_msg) {
                                out.missing_dependency = true;
                                out.diagnostic = Some(err_msg.chars().take(240).collect());
                            }
                            out.failures.insert(digest(&case_id), digest(err_msg));
                        }
                    }
                }
            }
        }
    }
    if let Some(children) = suite["suites"].as_array() {
        for child in children {
            walk_playwright_suite(child, &next_prefix, root, out);
        }
    }
}

/// Parses Playwright `--reporter=json` output, extracting specs, retries, skips, errors,
/// and locatable screenshot/trace attachments.
pub(crate) fn parse_playwright_json(
    data: &Value,
    raw_text: &str,
    code: Option<i32>,
    root: &str,
) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(
        TestAdapterKind::Playwright,
        ParsedStatus::Incomplete,
        raw_text,
    );

    if let Some(errors) = data["errors"].as_array()
        && !errors.is_empty()
    {
        let joined: String = errors
            .iter()
            .filter_map(|e| {
                e["message"]
                    .as_str()
                    .or_else(|| e["stack"].as_str())
                    .or_else(|| e["value"].as_str())
                    .or_else(|| e.as_str())
            })
            .collect::<Vec<_>>()
            .join("\n");
        if is_environment_error(&joined) {
            out.status = ParsedStatus::EnvironmentUnavailable;
            out.diagnostic = Some(joined.chars().take(240).collect());
            out.missing_dependency = true;
            return out;
        }
    }

    if let Some(suites) = data["suites"].as_array() {
        for suite in suites {
            walk_playwright_suite(suite, "", root, &mut out);
        }
    }

    if out.missing_dependency && !out.failures.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        return out;
    }

    if out.cases.is_empty() {
        out.status = if out.skipped_count > 0 {
            ParsedStatus::Skipped
        } else {
            ParsedStatus::Incomplete
        };
        out.diagnostic = Some("Playwright report executed zero specs.".into());
        return out;
    }

    let exit_ok = if out.failures.is_empty() {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        out.diagnostic = Some(format!(
            "Playwright exit code ({code:?}) conflicts with JSON report ({} failures).",
            out.failures.len()
        ));
        return out;
    }

    out.status = if !out.failures.is_empty() {
        ParsedStatus::Failed
    } else if out.skipped_count > 0 {
        out.diagnostic = Some(format!(
            "Playwright skipped {} test(s); skipped tests cannot satisfy full pass.",
            out.skipped_count
        ));
        ParsedStatus::Skipped
    } else {
        ParsedStatus::Passed
    };
    out
}

/// Honest `XCTest` parser: captures simulator vs real-device identity; never fakes real-device pass.
pub(crate) fn parse_xctest_report(text: &str, code: Option<i32>) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(TestAdapterKind::XcTest, ParsedStatus::Incomplete, text);
    let lower = text.to_ascii_lowercase();
    if lower.contains("iphonesimulator") || lower.contains("simulator") {
        out.is_simulator = true;
        out.target_device = Some("simulator".into());
    } else if lower.contains("iphoneos") || lower.contains("real_device") {
        out.is_simulator = false;
        out.target_device = Some("real_device".into());
    }

    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Test Case '")
            && let Some((name, after)) = rest.split_once("' ")
        {
            if after.starts_with("passed") {
                out.cases.insert(digest(name));
                if out.case_names.len() < 200 {
                    out.case_names.push(name.to_owned());
                }
                if out.passed_case_names.len() < 200 {
                    out.passed_case_names.push(name.to_owned());
                }
            } else if after.starts_with("failed") {
                out.cases.insert(digest(name));
                if out.case_names.len() < 200 {
                    out.case_names.push(name.to_owned());
                }
                if out.failed_case_names.len() < 200 {
                    out.failed_case_names.push(name.to_owned());
                }
                out.failures.insert(digest(name), digest(after));
            }
        }
    }

    if out.missing_dependency && !out.failures.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        return out;
    }

    if out.cases.is_empty() {
        out.diagnostic = Some("XCTest output contained zero executed test cases.".into());
        return out;
    }
    let exit_ok = if out.failures.is_empty() {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        return out;
    }
    out.status = if out.failures.is_empty() {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

pub(crate) fn parse_unity_json(
    data: &Value,
    raw_text: &str,
    code: Option<i32>,
) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(
        TestAdapterKind::UnityTestFramework,
        ParsedStatus::Incomplete,
        raw_text,
    );
    if let Some(target) = data["targetDevice"].as_str() {
        out.target_device = Some(target.to_owned());
        out.is_simulator =
            target.to_ascii_lowercase().contains("sim") || target.eq_ignore_ascii_case("editor");
    }
    let Some(cases) = data["cases"].as_array() else {
        out.diagnostic = Some("Unity test report is missing 'cases'.".into());
        return out;
    };
    for case in cases {
        let Some(name) = case["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match case["result"].as_str() {
            Some("Passed") => {
                out.cases.insert(digest(name));
                if out.case_names.len() < 200 {
                    out.case_names.push(name.to_owned());
                }
                if out.passed_case_names.len() < 200 {
                    out.passed_case_names.push(name.to_owned());
                }
            }
            Some("Failed") => {
                out.cases.insert(digest(name));
                if out.case_names.len() < 200 {
                    out.case_names.push(name.to_owned());
                }
                if out.failed_case_names.len() < 200 {
                    out.failed_case_names.push(name.to_owned());
                }
                let msg = case["message"].as_str().unwrap_or("unity_failure");
                out.failures.insert(digest(name), digest(msg));
            }
            Some("Skipped" | "Inconclusive") => {
                out.skipped_count += 1;
                if out.skipped_case_names.len() < 200 {
                    out.skipped_case_names.push(name.to_owned());
                }
            }
            _ => {}
        }
    }
    if out.missing_dependency && !out.failures.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        return out;
    }

    if out.cases.is_empty() {
        out.diagnostic = Some("Unity test report executed zero test cases.".into());
        return out;
    }
    let exit_ok = if out.failures.is_empty() {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        return out;
    }
    out.status = if out.failures.is_empty() {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

pub(crate) fn parse_performance_sample(
    data: &Value,
    raw_text: &str,
    code: Option<i32>,
) -> ParsedTestReport {
    let mut out = ParsedTestReport::empty(
        TestAdapterKind::PerformanceSample,
        ParsedStatus::Incomplete,
        raw_text,
    );
    if data["schema"] != "nodal.perf.v1" || data["complete"] != true {
        out.diagnostic = Some("Performance sample report is incomplete.".into());
        return out;
    }
    if let Some(kind) = data["device"]["kind"].as_str() {
        out.target_device = Some(kind.to_owned());
        out.is_simulator = kind.eq_ignore_ascii_case("simulator");
    }
    let Some(metrics) = data["metrics"].as_array() else {
        out.diagnostic = Some("Performance sample report has no metrics.".into());
        return out;
    };
    for metric in metrics {
        let Some(name) = metric["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        out.cases.insert(digest(name));
        if out.case_names.len() < 200 {
            out.case_names.push(name.to_owned());
        }
        if metric["passed"].as_bool() == Some(true) {
            if out.passed_case_names.len() < 200 {
                out.passed_case_names.push(name.to_owned());
            }
        } else {
            if out.failed_case_names.len() < 200 {
                out.failed_case_names.push(name.to_owned());
            }
            out.failures
                .insert(digest(name), digest(metric.to_string()));
        }
    }
    if out.missing_dependency && !out.failures.is_empty() {
        out.status = ParsedStatus::EnvironmentUnavailable;
        return out;
    }

    if out.cases.is_empty() {
        return out;
    }
    let exit_ok = if out.failures.is_empty() {
        code == Some(0)
    } else {
        code.is_some_and(|c| c != 0)
    };
    if !exit_ok {
        out.status = ParsedStatus::ExitCodeConflict;
        return out;
    }
    out.status = if out.failures.is_empty() {
        ParsedStatus::Passed
    } else {
        ParsedStatus::Failed
    };
    out
}

fn crc32_ieee_update(mut crc: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    crc
}

fn png_chunk_crc(chunk_type: [u8; 4], data: &[u8]) -> u32 {
    let crc = crc32_ieee_update(0xFFFF_FFFF, &chunk_type);
    !crc32_ieee_update(crc, data)
}

#[allow(clippy::too_many_lines)]
fn validate_png_structure(bytes: &[u8]) -> Result<(), String> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if bytes.len() < 33 || !bytes.starts_with(&SIG) {
        return Err("invalid_artifact_png::PNG file is truncated or lacks signature.".into());
    }
    let mut offset = 8usize;
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut saw_iend = false;
    let mut first_idat_checked = false;

    while offset < bytes.len() {
        if saw_iend {
            return Err("invalid_artifact_png::Unexpected trailing data after IEND chunk.".into());
        }
        if bytes.len().saturating_sub(offset) < 12 {
            return Err("invalid_artifact_png::Truncated PNG chunk header.".into());
        }
        let len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type: [u8; 4] = [
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ];
        if !chunk_type.iter().all(u8::is_ascii_alphabetic) {
            return Err("invalid_artifact_png::Invalid PNG chunk type.".into());
        }
        let data_start = offset + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            return Err("invalid_artifact_png::PNG chunk length overflow.".into());
        };
        let Some(crc_end) = data_end.checked_add(4) else {
            return Err("invalid_artifact_png::PNG chunk CRC overflow.".into());
        };
        if crc_end > bytes.len() {
            return Err("invalid_artifact_png::Truncated PNG chunk payload or CRC.".into());
        }
        let data = &bytes[data_start..data_end];
        let stored_crc = u32::from_be_bytes([
            bytes[data_end],
            bytes[data_end + 1],
            bytes[data_end + 2],
            bytes[data_end + 3],
        ]);
        if png_chunk_crc(chunk_type, data) != stored_crc {
            return Err("invalid_artifact_png::PNG chunk CRC-32 mismatch.".into());
        }

        if !saw_ihdr {
            if &chunk_type != b"IHDR" || data.len() != 13 {
                return Err(
                    "invalid_artifact_png::PNG must start with a 13-byte IHDR chunk.".into(),
                );
            }
            let width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
            let height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
            let bit_depth = data[8];
            let color_type = data[9];
            let compression = data[10];
            let filter = data[11];
            let interlace = data[12];
            if width == 0
                || height == 0
                || !matches!(bit_depth, 1 | 2 | 4 | 8 | 16)
                || !matches!(color_type, 0 | 2 | 3 | 4 | 6)
                || compression != 0
                || filter != 0
                || interlace > 1
            {
                return Err("invalid_artifact_png::Invalid PNG IHDR parameters.".into());
            }
            saw_ihdr = true;
        } else if &chunk_type == b"IDAT" {
            if !data.is_empty() {
                if !first_idat_checked {
                    if data.len() < 2 {
                        return Err("invalid_artifact_png::IDAT zlib header is truncated.".into());
                    }
                    let cmf = data[0];
                    let flg = data[1];
                    if (cmf & 0x0F) != 8
                        || !((u16::from(cmf) << 8) | u16::from(flg)).is_multiple_of(31)
                    {
                        return Err(
                            "invalid_artifact_png::IDAT payload lacks a valid zlib header.".into(),
                        );
                    }
                    first_idat_checked = true;
                }
                saw_idat = true;
            }
        } else if &chunk_type == b"IEND" {
            if !data.is_empty() {
                return Err("invalid_artifact_png::IEND chunk must be empty.".into());
            }
            saw_iend = true;
        }
        offset = crc_end;
    }

    if !saw_ihdr || !saw_idat || !saw_iend {
        return Err(
            "invalid_artifact_png::PNG is missing required IHDR, IDAT, or IEND chunks.".into(),
        );
    }
    Ok(())
}

fn validate_jpeg_structure(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 4 || !bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Err("invalid_artifact_jpeg::JPEG lacks valid SOI marker.".into());
    }
    if !bytes.ends_with(&[0xFF, 0xD9]) {
        return Err("invalid_artifact_jpeg::JPEG is truncated or lacks EOI marker.".into());
    }
    Ok(())
}

fn validate_webp_structure(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 20 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("invalid_artifact_webp::WebP header is invalid or truncated.".into());
    }
    let declared = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if declared.saturating_add(8) != bytes.len() {
        return Err("invalid_artifact_webp::WebP RIFF length does not match file size.".into());
    }
    if !matches!(&bytes[12..16], b"VP8 " | b"VP8L" | b"VP8X") {
        return Err("invalid_artifact_webp::WebP lacks a valid VP8/VP8L/VP8X chunk.".into());
    }
    Ok(())
}

fn validate_zip_structure(bytes: &[u8]) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|err| {
        format!("invalid_artifact_zip::Trace artifact is not a valid ZIP archive: {err}")
    })?;
    if archive.is_empty() {
        return Err("invalid_artifact_zip::Trace ZIP archive is empty.".into());
    }
    if archive.len() > 4096 {
        return Err("invalid_artifact_zip::Trace ZIP archive exceeds maximum entry count.".into());
    }
    let mut total_uncompressed = 0u64;
    let max_uncompressed = MAX_CONTROLLED_ARTIFACT_BYTES.saturating_mul(4);
    for idx in 0..archive.len() {
        let mut entry = archive.by_index_raw(idx).map_err(|err| {
            format!("invalid_artifact_zip::Corrupt entry #{idx} in trace ZIP: {err}")
        })?;
        let Some(enclosed) = entry.enclosed_name() else {
            return Err(
                "invalid_artifact_zip::Trace ZIP entry contains unsafe path traversal.".into(),
            );
        };
        if entry.is_symlink()
            || entry.name().is_empty()
            || enclosed
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(
                "invalid_artifact_zip::Trace ZIP contains a symlink or unsafe entry path.".into(),
            );
        }
        total_uncompressed = total_uncompressed.saturating_add(entry.size());
        if entry.compressed_size() > MAX_CONTROLLED_ARTIFACT_BYTES
            || total_uncompressed > max_uncompressed
        {
            return Err("invalid_artifact_zip::Trace ZIP exceeds safe size bounds.".into());
        }
        let copied = std::io::copy(&mut entry, &mut std::io::sink()).map_err(|err| {
            format!("invalid_artifact_zip::Unable to read trace ZIP entry #{idx}: {err}")
        })?;
        if copied != entry.compressed_size() {
            return Err(
                "invalid_artifact_zip::Trace ZIP entry byte length does not match header.".into(),
            );
        }
    }
    Ok(())
}

fn validate_magic_bytes(kind: &str, bytes: &[u8]) -> Result<&'static str, String> {
    match kind {
        "screenshot" => {
            if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
                validate_png_structure(bytes)?;
                Ok("image/png")
            } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
                validate_jpeg_structure(bytes)?;
                Ok("image/jpeg")
            } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
                validate_webp_structure(bytes)?;
                Ok("image/webp")
            } else {
                Err("invalid_artifact_mime::Screenshot file does not match valid PNG/JPEG/WEBP structure.".into())
            }
        }
        "trace" => {
            validate_zip_structure(bytes)?;
            Ok("application/zip")
        }
        "test_report" | "log" | "perf_sample" => {
            if bytes.is_empty() {
                Err("invalid_artifact_empty::Controlled report or log cannot be empty.".into())
            } else if std::str::from_utf8(bytes).is_err() {
                Err("invalid_artifact_utf8::Controlled report or log must be valid UTF-8.".into())
            } else if bytes.trim_ascii_start().starts_with(b"{") {
                Ok("application/json")
            } else {
                Ok("text/plain")
            }
        }
        _ => Err(format!(
            "unsupported_artifact_kind::Unsupported controlled artifact kind '{kind}'."
        )),
    }
}

/// Ensures `vault_root` and every segment of `relative` stay strictly inside `vault_root`
/// without traversing or landing on any symbolic link.
fn resolve_safe_vault_path(vault_root: &Path, relative: &str) -> Result<PathBuf, String> {
    let rel = Path::new(relative);
    if relative.is_empty()
        || relative.contains('\0')
        || rel.is_absolute()
        || rel.components().any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("artifact_invalid_path::Stored controlled artifact path is invalid.".into());
    }
    if let Ok(root_meta) = fs::symlink_metadata(vault_root)
        && (root_meta.file_type().is_symlink() || !root_meta.is_dir())
    {
        return Err(
            "vault_unsafe_root::Controlled artifact vault root is not a safe directory.".into(),
        );
    }
    let mut cursor = vault_root.to_path_buf();
    for comp in rel.components() {
        cursor.push(comp);
        if let Ok(meta) = fs::symlink_metadata(&cursor)
            && meta.file_type().is_symlink()
        {
            return Err("artifact_tampered::Vault path contains a symbolic link.".into());
        }
    }
    Ok(cursor)
}

#[cfg(test)]
pub(crate) fn minimal_valid_png_bytes() -> Vec<u8> {
    let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let write_chunk = |buf: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]| {
        buf.extend_from_slice(&u32::try_from(data.len()).unwrap().to_be_bytes());
        buf.extend_from_slice(kind);
        buf.extend_from_slice(data);
        buf.extend_from_slice(&png_chunk_crc(*kind, data).to_be_bytes());
    };
    // 1x1 RGB 8-bit PNG
    let ihdr = [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0];
    write_chunk(&mut out, b"IHDR", &ihdr);
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(&[0u8, 255, 0, 0]).unwrap();
    let idat = enc.finish().unwrap();
    write_chunk(&mut out, b"IDAT", &idat);
    write_chunk(&mut out, b"IEND", &[]);
    out
}

#[cfg(all(test, unix))]
pub(crate) fn minimal_valid_zip_bytes(entry_name: &str, payload: &[u8]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    writer.start_file(entry_name, options).unwrap();
    writer.write_all(payload).unwrap();
    writer.finish().unwrap().into_inner()
}

/// Validates that `source` is a regular file (never a symlink) strictly inside one of `allowed_roots`.
pub(crate) fn validate_artifact_source_path(
    source: &Path,
    allowed_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    if source.as_os_str().is_empty()
        || source.to_string_lossy().contains('\0')
        || source
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(
            "unsafe_artifact_path::Artifact path contains forbidden traversal segments.".into(),
        );
    }
    let meta = fs::symlink_metadata(source).map_err(|_| {
        "missing_artifact_file::Referenced artifact file does not exist.".to_owned()
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("unsafe_artifact_symlink::Symlinks and non-regular files are rejected for controlled artifacts.".into());
    }
    if meta.len() > MAX_CONTROLLED_ARTIFACT_BYTES {
        return Err(
            "artifact_too_large::Artifact exceeds the 16 MiB controlled evidence limit.".into(),
        );
    }
    let canonical = source
        .canonicalize()
        .map_err(|_| "unsafe_artifact_path::Unable to canonicalize artifact path.".to_owned())?;
    let inside_allowed = allowed_roots.iter().any(|root| {
        root.canonicalize()
            .is_ok_and(|canon_root| canonical.starts_with(&canon_root))
    });
    if !inside_allowed {
        return Err("artifact_outside_boundary::Artifact path is outside the controlled run directory and checkout.".into());
    }
    Ok(canonical)
}

/// Returns the app-level controlled artifact vault root directory.
pub(crate) fn default_vault_root() -> PathBuf {
    std::env::temp_dir().join("nodal-controlled-verification-vault")
}

/// Validates, deduplicates (SHA-256), stores in vault + `SQLite`, and removes evicted vault files.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn ingest_controlled_artifact(
    store: &LocalSnapshotStore,
    vault_root: &Path,
    repo_key: &str,
    plan_id: Option<&str>,
    plan_version: Option<i64>,
    task_id: Option<&str>,
    kind: &str,
    source_path: &Path,
    allowed_roots: &[PathBuf],
) -> Result<StoredControlledArtifact, String> {
    let canonical = validate_artifact_source_path(source_path, allowed_roots)?;
    let bytes = fs::read(&canonical)
        .map_err(|err| format!("artifact_read_failed::Failed to read artifact: {err}"))?;
    let mime_type = validate_magic_bytes(kind, &bytes)?;
    let sha256 = digest(&bytes);
    let byte_size = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
    let ext = canonical
        .extension()
        .and_then(|s| s.to_str())
        .filter(|s| s.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or(match kind {
            "screenshot" => "png",
            "trace" => "zip",
            _ => "log",
        });
    let file_name = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("artifact")
        .to_owned();
    let repo_bucket = &digest(repo_key)[..16];
    let relative_path = format!("{repo_bucket}/{kind}-{sha256}.{ext}");
    let dest_path = resolve_safe_vault_path(vault_root, &relative_path)?;
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            format!("vault_io_failed::Unable to create artifact vault directory: {err}")
        })?;
        let canon_vault = vault_root
            .canonicalize()
            .map_err(|err| format!("vault_io_failed::Unable to canonicalize vault root: {err}"))?;
        let canon_parent = parent.canonicalize().map_err(|err| {
            format!("vault_io_failed::Unable to canonicalize vault bucket: {err}")
        })?;
        if !canon_parent.starts_with(&canon_vault) {
            return Err("vault_outside_boundary::Artifact vault bucket escapes vault root.".into());
        }
    }
    let dest_path = resolve_safe_vault_path(vault_root, &relative_path)?;
    if let Ok(existing_meta) = fs::symlink_metadata(&dest_path) {
        if existing_meta.file_type().is_symlink() || !existing_meta.is_file() {
            return Err(
                "vault_tampered::Existing vault artifact path is a symlink or directory.".into(),
            );
        }
        let existing_bytes = fs::read(&dest_path).map_err(|err| {
            format!("vault_io_failed::Unable to verify existing vault artifact: {err}")
        })?;
        if digest(&existing_bytes) != sha256 {
            return Err(
                "vault_tampered::Existing vault artifact digest mismatch; refusing to reuse."
                    .into(),
            );
        }
    } else {
        let tmp_path = dest_path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
        {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|err| {
                    format!("vault_io_failed::Unable to create artifact temp file: {err}")
                })?;
            file.write_all(&bytes)
                .and_then(|()| file.sync_all())
                .map_err(|err| {
                    format!("vault_io_failed::Unable to write controlled artifact: {err}")
                })?;
        }
        if let Err(err) = fs::rename(&tmp_path, &dest_path) {
            let _ = fs::remove_file(&tmp_path);
            if !dest_path.exists() {
                return Err(format!(
                    "vault_io_failed::Unable to publish controlled artifact: {err}"
                ));
            }
        }
    }

    let now = Utc::now().timestamp_millis();
    let record = StoredControlledArtifact {
        id: format!("art_{}", Uuid::new_v4().simple()),
        repo_key: repo_key.to_owned(),
        plan_id: plan_id.map(str::to_owned),
        plan_version,
        task_id: task_id.map(str::to_owned),
        kind: kind.to_owned(),
        mime_type: mime_type.to_owned(),
        relative_path,
        file_name,
        sha256,
        byte_size,
        created_at_ms: now,
        last_accessed_at_ms: now,
    };
    let (stored, evicted) = store
        .upsert_controlled_artifact(&record)
        .await
        .map_err(|err| format!("vault_store_failed::{err}"))?;
    if let Ok(canon_vault) = vault_root.canonicalize() {
        for rel in evicted {
            if let Ok(candidate) = resolve_safe_vault_path(vault_root, &rel)
                && let Ok(meta) = fs::symlink_metadata(&candidate)
                && !meta.file_type().is_symlink()
                && meta.is_file()
                && candidate
                    .canonicalize()
                    .is_ok_and(|c| c.starts_with(&canon_vault))
            {
                let _ = fs::remove_file(candidate);
            }
        }
    }
    Ok(stored)
}

/// Verifies that a controlled artifact still exists on disk, is not a symlink, stays strictly
/// inside `vault_root`, and matches its SHA-256 digest.
pub(crate) fn verify_controlled_artifact_on_disk(
    vault_root: &Path,
    artifact: &StoredControlledArtifact,
) -> Result<PathBuf, String> {
    read_verified_artifact(vault_root, artifact).map(|(path, _)| path)
}

/// Return the bytes that were actually verified, without reopening the file.
pub(super) fn read_verified_artifact(
    vault_root: &Path,
    artifact: &StoredControlledArtifact,
) -> Result<(PathBuf, Vec<u8>), String> {
    let full = resolve_safe_vault_path(vault_root, &artifact.relative_path)?;
    let meta = fs::symlink_metadata(&full).map_err(|_| {
        format!(
            "artifact_missing_on_disk::Controlled artifact '{}' is missing from disk and requires retest.",
            artifact.id
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "artifact_tampered::Controlled artifact '{}' is not a regular file.",
            artifact.id
        ));
    }
    let canon_vault = vault_root.canonicalize().map_err(|_| {
        "vault_unsafe_root::Controlled artifact vault root is unavailable.".to_owned()
    })?;
    let canon_full = full.canonicalize().map_err(|_| {
        "artifact_invalid_path::Unable to canonicalize controlled artifact.".to_owned()
    })?;
    if !canon_full.starts_with(&canon_vault) {
        return Err(format!(
            "artifact_tampered::Controlled artifact '{}' escapes vault boundary.",
            artifact.id
        ));
    }
    if i64::try_from(meta.len()).unwrap_or(i64::MAX) != artifact.byte_size {
        return Err(format!(
            "artifact_tampered::Controlled artifact '{}' size changed on disk.",
            artifact.id
        ));
    }
    let bytes = fs::read(&canon_full).map_err(|_| {
        format!(
            "artifact_unreadable::Controlled artifact '{}' could not be read from disk.",
            artifact.id
        )
    })?;
    if digest(&bytes) != artifact.sha256 {
        return Err(format!(
            "artifact_digest_mismatch::Controlled artifact '{}' digest changed on disk.",
            artifact.id
        ));
    }
    Ok((canon_full, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_reports_bind_to_the_current_run_and_checkout() {
        let mut data = json!({
            "schema": "nodal.tests.v1", "complete": true,
            "runId": "current", "headCommit": "candidate",
            "cases": [{"id": "check", "status": "passed"}]
        });
        let parse =
            |data: &Value| parse_test_report(None, &data.to_string(), Some(0), "/repo", false);
        let parsed = parse(&data);
        assert_eq!(parsed.status, ParsedStatus::Passed);
        parsed
            .validate_binding("current", Some("candidate"))
            .unwrap();
        assert!(parsed.validate_binding("other", Some("candidate")).is_err());
        assert!(parsed.validate_binding("current", None).is_err());
        assert!(parsed.validate_binding("current", Some("other")).is_err());
        data["headCommit"] = json!(42);
        assert_eq!(parse(&data).status, ParsedStatus::Incomplete);
        data["headCommit"] = json!("candidate");
        data["runId"] = json!("");
        assert_eq!(parse(&data).status, ParsedStatus::Incomplete);
    }

    #[test]
    fn parses_node_tap_non_zero_failure_and_detects_exit_code_conflict() {
        let failing_tap = "\
TAP version 13
# Subtest: adds numbers
ok 1 - adds numbers
  ---
  duration_ms: 1.2
  type: 'test'
  ...
# Subtest: rejects negative
not ok 2 - rejects negative
  ---
  duration_ms: 2.3
  type: 'test'
  failureType: 'testCodeFailure'
  error: 'Expected 3 to equal 4'
  code: 'ERR_ASSERTION'
  ...
1..2
# tests 2
# suites 0
# pass 1
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 8.5";

        let failed = parse_node_tap_report(failing_tap, Some(1), "/repo");
        assert_eq!(failed.status, ParsedStatus::Failed);
        assert_eq!(failed.cases.len(), 2);
        assert_eq!(failed.failures.len(), 1);

        let conflict = parse_node_tap_report(failing_tap, Some(0), "/repo");
        assert_eq!(conflict.status, ParsedStatus::ExitCodeConflict);
    }

    #[test]
    fn cargo_test_parser_distinguishes_compile_fail_zero_tests_pass_and_fail() {
        let pass = "\
running 2 tests
test math::adds ... ok
test math::subs ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s";
        let r_pass = parse_cargo_test_report(pass, Some(0), "/repo");
        assert_eq!(r_pass.status, ParsedStatus::Passed);
        assert_eq!(r_pass.cases.len(), 2);

        let compile_fail =
            "error[E0425]: cannot find value `x` in this scope\nerror: could not compile `demo`";
        let r_compile = parse_cargo_test_report(compile_fail, Some(101), "/repo");
        assert_eq!(r_compile.status, ParsedStatus::CompileFailed);

        let zero = "running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out";
        let r_zero = parse_cargo_test_report(zero, Some(0), "/repo");
        assert_eq!(r_zero.status, ParsedStatus::Incomplete);

        let conflict = parse_cargo_test_report(pass, Some(1), "/repo");
        assert_eq!(conflict.status, ParsedStatus::ExitCodeConflict);
    }

    #[test]
    fn playwright_parser_extracts_attachments_and_detects_missing_browser() {
        let pw_json = serde_json::json!({
            "suites": [{
                "title": "checkout.spec.ts",
                "specs": [{
                    "title": "opens modal and saves screenshot",
                    "tests": [{
                        "projectName": "chromium",
                        "status": "expected",
                        "results": [{
                            "status": "passed",
                            "attachments": [
                                {"name": "screenshot", "contentType": "image/png", "path": "/tmp/pw/shot.png"},
                                {"name": "trace", "contentType": "application/zip", "path": "/tmp/pw/trace.zip"}
                            ]
                        }]
                    }]
                }]
            }],
            "stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}
        });
        let raw = pw_json.to_string();
        let parsed = parse_playwright_json(&pw_json, &raw, Some(0), "/repo");
        assert_eq!(parsed.status, ParsedStatus::Passed);
        assert_eq!(parsed.attachments.len(), 2);
        assert_eq!(parsed.attachments[0].kind, "screenshot");
        assert_eq!(parsed.attachments[1].kind, "trace");

        let browser_missing = "Error: browserType.launch: Executable doesn't exist at /Users/test/Library/Caches/ms-playwright";
        let env_err = parse_playwright_text_or_json(browser_missing, Some(1), "/repo");
        assert_eq!(env_err.status, ParsedStatus::EnvironmentUnavailable);
    }
}
