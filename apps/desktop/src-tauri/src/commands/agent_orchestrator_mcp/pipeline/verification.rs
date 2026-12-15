//! Evidence for a single approved submission. A sampled failure is never a pass.
use super::{Execution, PipelineTestCommand, Value, WorkspaceFingerprint, json};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Default, Serialize, Deserialize, Debug, PartialEq, Eq)]
struct Report {
    cases: BTreeSet<String>,
    failures: BTreeMap<String, String>,
}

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
    pub(in super::super) async fn sample(
        &self,
        text: &str,
        code: Option<i32>,
        fp: &WorkspaceFingerprint,
        baseline: bool,
    ) -> Value {
        let Some(command) = self.test_command.clone() else {
            return Value::Null;
        };
        let root = self.submission.worktree_path.clone();
        let mut evidence = json!({"classification":"incomplete","command":digest(json!(command).to_string()),
            "identity":digest(&self.submission.worktree_identity),"head":fp.head_commit,"runId":self.run_id,
            "phase":if baseline {"baseline"}else{"project"},"fingerprint":fp.fingerprint,"exitCode":code});
        let node = Path::new(&command.program)
            .file_stem()
            .is_some_and(|s| s == "node")
            && command.args.iter().any(|s| s == "--test")
            && command.args.iter().any(|s| s == "--test-reporter=tap");
        let report = if node {
            parse_node_tap(text, code)
        } else {
            parse(text, code, &root)
        };
        let Some(report) = report else {
            if environment_error(text) {
                evidence["classification"] = json!("environment");
                if code.is_some_and(|code| code != 0)
                    && !text.contains("[Earlier output truncated]")
                    && let Some(diagnostic) = missing_dependency(text)
                {
                    evidence["missingDependency"] = json!(true);
                    evidence["diagnostic"] = json!(diagnostic);
                }
            }
            return evidence;
        };
        let Ok(Some(env)) =
            tokio::task::spawn_blocking(move || environment(Path::new(&root), &command)).await
        else {
            return evidence;
        };
        evidence["environment"] = json!(env);
        evidence["count"] = json!(report.cases.len());
        evidence["failed"] = json!(report.failures.len());
        evidence["report"] = json!(report);
        if baseline {
            evidence["classification"] = json!(if report.failures.is_empty() {
                "passed"
            } else {
                "baseline_failure"
            });
            evidence["clean"] = json!(fp.dirty_files.is_empty());
            return evidence;
        }
        self.compare(evidence, text, fp, &report).await
    }

    async fn compare(
        &self,
        mut evidence: Value,
        text: &str,
        fp: &WorkspaceFingerprint,
        report: &Report,
    ) -> Value {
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

fn has_proof(raw: &str, number: usize) -> bool {
    numbered_result(raw, "EVIDENCE", number)
}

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
    pub(in super::super) async fn evaluation(
        &self,
        mode: super::StepExecutionMode,
        raw: &str,
        observed: bool,
        exit: Option<i32>,
        fp: &WorkspaceFingerprint,
    ) -> (Value, bool) {
        let Ok(config) =
            serde_json::from_str::<super::ExecutionConfig>(&self.submission.execution_json)
        else {
            return (Value::Null, true);
        };
        if self.test_command.is_some() && config.policy.as_ref().is_some_and(|p| p.rollout != "off")
        {
            let mut evidence = self.sample(raw, exit, fp, false).await;
            evidence["enforced"] = json!(config.strict());
            let blocked = config.strict()
                && !matches!(
                    evidence["classification"].as_str(),
                    Some("passed" | "existing" | "regression" | "mixed")
                );
            return (evidence, blocked);
        }
        if mode == super::StepExecutionMode::ReadOnly && config.strict() {
            let covered: Vec<_> = config
                .criteria
                .iter()
                .enumerate()
                .filter_map(|(index, _)| has_proof(raw, index + 1).then_some(index + 1))
                .collect();
            let rejected: Vec<_> = (1..=config.criteria.len())
                .filter(|&index| numbered_result(raw, "FAILED", index))
                .collect();
            let missing = !observed
                || !rejected.is_empty()
                || covered.len() != config.criteria.len()
                || covered.is_empty();
            return (
                json!({"classification":if missing{"missing_evidence"}else{"reviewed"},"covered":covered,"rejected":rejected,"observed":observed}),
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
