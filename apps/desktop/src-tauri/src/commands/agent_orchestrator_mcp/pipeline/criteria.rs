//! P3-01: Frozen per-criterion acceptance rules, stable IDs, canonical digests,
//! and strict method-to-evidence matching.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::delivery_evidence::StoredAcceptanceCriterion;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CriterionMethod {
    CodeReview,
    AutomatedTest,
    RuntimeInteraction,
    PerformanceSample,
    HumanExperience,
}

impl CriterionMethod {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::CodeReview => "code_review",
            Self::AutomatedTest => "automated_test",
            Self::RuntimeInteraction => "runtime_interaction",
            Self::PerformanceSample => "performance_sample",
            Self::HumanExperience => "human_experience",
        }
    }

    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "automated_test" => Self::AutomatedTest,
            "runtime_interaction" => Self::RuntimeInteraction,
            "performance_sample" => Self::PerformanceSample,
            "human_experience" => Self::HumanExperience,
            _ => Self::CodeReview,
        }
    }

    pub(crate) fn rank(self) -> u8 {
        match self {
            Self::CodeReview => 1,
            Self::AutomatedTest => 2,
            Self::RuntimeInteraction => 3,
            Self::PerformanceSample => 4,
            Self::HumanExperience => 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CriterionOwner {
    Reviewer,
    TestRunner,
    BrowserRunner,
    User,
    External,
}

impl CriterionOwner {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Reviewer => "reviewer",
            Self::TestRunner => "test_runner",
            Self::BrowserRunner => "browser_runner",
            Self::User => "user",
            Self::External => "external",
        }
    }

    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "test_runner" => Self::TestRunner,
            "browser_runner" => Self::BrowserRunner,
            "user" => Self::User,
            "external" => Self::External,
            _ => Self::Reviewer,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ApplicableBuild {
    Any,
    Candidate,
    RealDevice,
}

impl ApplicableBuild {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Any => "any",
            Self::Candidate => "candidate",
            Self::RealDevice => "real_device",
        }
    }

    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "candidate" => Self::Candidate,
            "real_device" => Self::RealDevice,
            _ => Self::Any,
        }
    }
}

/// Immutable per-item acceptance rule frozen when a plan is approved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FrozenCriterionRule {
    pub criterion_id: String,
    pub display_order: usize,
    pub statement: String,
    pub method: CriterionMethod,
    pub required_evidence_types: Vec<String>,
    pub owner: CriterionOwner,
    pub applicable_build: ApplicableBuild,
    pub requires_independent_reviewer: bool,
    pub definition_digest: String,
}

impl FrozenCriterionRule {
    pub(crate) fn compute_digest(&self) -> String {
        let canonical = serde_json::json!({
            "criterionId": self.criterion_id,
            "statement": self.statement,
            "method": self.method.as_str(),
            "requiredEvidenceTypes": self.required_evidence_types,
            "owner": self.owner.as_str(),
            "applicableBuild": self.applicable_build.as_str(),
            "requiresIndependentReviewer": self.requires_independent_reviewer,
        });
        let mut hasher = Sha256::new();
        hasher.update(canonical.to_string().as_bytes());
        format!("{:x}", hasher.finalize())
    }

    pub(crate) fn to_stored(
        &self,
        repo_key: &str,
        task_id: &str,
        task_revision: i64,
        plan_id: &str,
        plan_version: i64,
        frozen_at_ms: i64,
    ) -> StoredAcceptanceCriterion {
        StoredAcceptanceCriterion {
            repo_key: repo_key.to_owned(),
            task_id: task_id.to_owned(),
            task_revision,
            plan_id: plan_id.to_owned(),
            plan_version,
            criterion_id: self.criterion_id.clone(),
            display_order: i64::try_from(self.display_order).unwrap_or(0),
            statement: self.statement.clone(),
            method: self.method.as_str().to_owned(),
            required_evidence_types_json: serde_json::to_string(&self.required_evidence_types)
                .unwrap_or_else(|_| "[]".to_owned()),
            owner: self.owner.as_str().to_owned(),
            applicable_build: self.applicable_build.as_str().to_owned(),
            requires_independent_reviewer: self.requires_independent_reviewer,
            definition_digest: self.definition_digest.clone(),
            frozen_at_ms,
        }
    }

    pub(crate) fn from_stored(row: &StoredAcceptanceCriterion) -> Self {
        let required_evidence_types =
            serde_json::from_str::<Vec<String>>(&row.required_evidence_types_json)
                .unwrap_or_default();
        Self {
            criterion_id: row.criterion_id.clone(),
            display_order: usize::try_from(row.display_order).unwrap_or(0),
            statement: row.statement.clone(),
            method: CriterionMethod::parse(&row.method),
            required_evidence_types,
            owner: CriterionOwner::parse(&row.owner),
            applicable_build: ApplicableBuild::parse(&row.applicable_build),
            requires_independent_reviewer: row.requires_independent_reviewer,
            definition_digest: row.definition_digest.clone(),
        }
    }
}

/// Extracts an explicit stable ID prefix such as `[AC-01]`, `AC-01:`, or `[REQ-3]`.
fn extract_explicit_id(line: &str) -> Option<(String, &str)> {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some((id, tail)) = rest.split_once(']')
    {
        let clean = id.trim();
        if is_valid_criterion_id(clean) {
            return Some((clean.to_ascii_uppercase(), tail.trim()));
        }
    }
    if let Some((head, tail)) = trimmed.split_once([':', '：', '—']) {
        let clean = head.trim();
        if is_valid_criterion_id(clean) && clean.contains('-') {
            return Some((clean.to_ascii_uppercase(), tail.trim()));
        }
    }
    None
}

fn is_valid_criterion_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

#[allow(clippy::too_many_lines)]
fn infer_method_owner_and_build(
    statement: &str,
) -> (CriterionMethod, CriterionOwner, ApplicableBuild) {
    let lower = statement.to_ascii_lowercase();

    let applicable_build = if [
        "真机",
        "实机",
        "real device",
        "real_device",
        "physical device",
        "on-device",
        "iphone",
        "ipad",
        "ios device",
        "android device",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        ApplicableBuild::RealDevice
    } else if ["candidate", "候选构建", "集成构建", "milestone"]
        .iter()
        .any(|kw| lower.contains(kw))
    {
        ApplicableBuild::Candidate
    } else {
        ApplicableBuild::Any
    };

    // Explicit method annotations take precedence.
    for (marker, method, owner) in [
        (
            "method=human_experience",
            CriterionMethod::HumanExperience,
            CriterionOwner::User,
        ),
        (
            "method=performance_sample",
            CriterionMethod::PerformanceSample,
            CriterionOwner::TestRunner,
        ),
        (
            "method=runtime_interaction",
            CriterionMethod::RuntimeInteraction,
            CriterionOwner::BrowserRunner,
        ),
        (
            "method=automated_test",
            CriterionMethod::AutomatedTest,
            CriterionOwner::TestRunner,
        ),
        (
            "method=code_review",
            CriterionMethod::CodeReview,
            CriterionOwner::Reviewer,
        ),
    ] {
        if lower.contains(marker) {
            return (method, owner, applicable_build);
        }
    }

    if [
        "手感",
        "体验",
        "主观",
        "试玩",
        "人工体验",
        "人工验收",
        "人工试玩",
        "human experience",
        "human_experience",
        "playtest",
        "manual experience",
        "ux feel",
        "user experience",
        "subjective",
        "interactive feel",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return (
            CriterionMethod::HumanExperience,
            CriterionOwner::User,
            if applicable_build == ApplicableBuild::Any {
                ApplicableBuild::Candidate
            } else {
                applicable_build
            },
        );
    }

    if [
        "fps",
        "帧率",
        "latency",
        "延迟",
        "benchmark",
        "性能",
        "performance_sample",
        "performance sample",
        "p95",
        "p99",
        "throughput",
        "内存占用",
        "memory usage",
        "frame time",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return (
            CriterionMethod::PerformanceSample,
            CriterionOwner::TestRunner,
            applicable_build,
        );
    }

    if [
        "playwright",
        "browser",
        "浏览器",
        "e2e",
        "screenshot",
        "截图",
        "trace.zip",
        "runtime_interaction",
        "runtime interaction",
        "viewport",
        "320px",
        "320 px",
        "点击",
        "交互",
        "弹窗",
        "渲染",
        "dom",
        "canvas",
        "keyboard",
        "按键",
        "webgl",
        "ui flow",
        "页面",
        "真机运行",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return (
            CriterionMethod::RuntimeInteraction,
            CriterionOwner::BrowserRunner,
            applicable_build,
        );
    }

    if [
        "unittest",
        "pytest",
        "cargo test",
        "vitest",
        "jest",
        "node --test",
        "tap",
        "automated_test",
        "automated test",
        "单元测试",
        "单测",
        "集成测试",
        "回归测试",
        "测试通过",
        "运行测试",
        "exit 0",
        "退出码",
        "xctest",
        "unity test",
        "typecheck",
        "clippy",
        "build",
        "编译",
        "cli",
        "test",
        "测试",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return (
            CriterionMethod::AutomatedTest,
            CriterionOwner::TestRunner,
            applicable_build,
        );
    }

    (
        CriterionMethod::CodeReview,
        CriterionOwner::Reviewer,
        applicable_build,
    )
}

/// Parses free-text acceptance criteria into frozen, stably identified rules with canonical digests.
pub(crate) fn parse_acceptance_criteria_rules(raw_criteria: &[String]) -> Vec<FrozenCriterionRule> {
    let mut used_ids = BTreeSet::new();
    let mut rules = Vec::new();
    for raw in raw_criteria {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let display_order = rules.len() + 1;
        let (base_id, statement) = match extract_explicit_id(trimmed) {
            Some((id, rest)) if !rest.is_empty() => (id, rest.to_owned()),
            Some((id, _)) => (id, trimmed.to_owned()),
            None => (format!("AC-{display_order:02}"), trimmed.to_owned()),
        };
        let mut criterion_id = base_id.clone();
        let mut suffix = 2usize;
        while !used_ids.insert(criterion_id.clone()) {
            criterion_id = format!("{base_id}-{suffix}");
            suffix += 1;
        }
        let (method, owner, applicable_build) = infer_method_owner_and_build(&statement);
        let required_evidence_types = vec![method.as_str().to_owned()];
        let requires_independent_reviewer = !matches!(method, CriterionMethod::HumanExperience);
        let mut rule = FrozenCriterionRule {
            criterion_id,
            display_order,
            statement,
            method,
            required_evidence_types,
            owner,
            applicable_build,
            requires_independent_reviewer,
            definition_digest: String::new(),
        };
        rule.definition_digest = rule.compute_digest();
        rules.push(rule);
    }
    rules
}

/// Validates that a candidate rule set does not drop, alter, or downgrade any frozen rule.
pub(crate) fn validate_criteria_not_downgraded(
    frozen: &[FrozenCriterionRule],
    candidate: &[FrozenCriterionRule],
) -> Result<(), String> {
    let by_id: BTreeMap<&str, &FrozenCriterionRule> = candidate
        .iter()
        .map(|rule| (rule.criterion_id.as_str(), rule))
        .collect();
    for expected in frozen {
        let Some(actual) = by_id.get(expected.criterion_id.as_str()) else {
            return Err(format!(
                "criterion_missing::Frozen acceptance criterion '{}' is missing from the submitted verification set.",
                expected.criterion_id
            ));
        };
        if actual.method.rank() < expected.method.rank() {
            return Err(format!(
                "criterion_downgraded::Acceptance criterion '{}' cannot be downgraded from '{}' to '{}'.",
                expected.criterion_id,
                expected.method.as_str(),
                actual.method.as_str()
            ));
        }
        if expected.applicable_build == ApplicableBuild::RealDevice
            && actual.applicable_build != ApplicableBuild::RealDevice
        {
            return Err(format!(
                "criterion_downgraded::Real-device criterion '{}' cannot be relaxed to '{}'.",
                expected.criterion_id,
                actual.applicable_build.as_str()
            ));
        }
        if actual.definition_digest != expected.definition_digest {
            return Err(format!(
                "criterion_digest_mismatch::Acceptance criterion '{}' definition digest does not match the approved frozen rule.",
                expected.criterion_id
            ));
        }
    }
    Ok(())
}

/// Checks whether a native evidence record is legally permitted to satisfy a frozen criterion rule.
pub(crate) fn evidence_satisfies_rule(
    rule: &FrozenCriterionRule,
    evidence_type: &str,
    origin_role: &str,
    is_simulator: bool,
) -> Result<(), String> {
    if origin_role == "implementer" && rule.requires_independent_reviewer {
        return Err(format!(
            "implementer_self_report::Implementer self-report cannot verify '{}'. Independent verification is required.",
            rule.criterion_id
        ));
    }
    if evidence_type == "external_claim" || origin_role == "external" {
        return Err(format!(
            "external_unverified::Imported external report cannot automatically verify '{}'.",
            rule.criterion_id
        ));
    }
    if rule.applicable_build == ApplicableBuild::RealDevice && is_simulator {
        return Err(format!(
            "simulator_not_real_device::Simulator evidence cannot satisfy real-device criterion '{}'.",
            rule.criterion_id
        ));
    }
    if evidence_type == "file_read" {
        if rule.method == CriterionMethod::CodeReview
            && rule.applicable_build != ApplicableBuild::RealDevice
        {
            return Ok(());
        }
        return Err(format!(
            "method_mismatch::Single file read cannot satisfy '{}' criterion '{}' (requires '{}').",
            rule.method.as_str(),
            rule.criterion_id,
            rule.required_evidence_types.join(", ")
        ));
    }
    if rule
        .required_evidence_types
        .iter()
        .any(|req| req == evidence_type)
    {
        return Ok(());
    }
    Err(format!(
        "method_mismatch::Evidence type '{evidence_type}' does not satisfy criterion '{}' (requires '{}').",
        rule.criterion_id,
        rule.required_evidence_types.join(", ")
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedProofClaim {
    pub criterion_id: String,
    pub definition_digest: String,
    pub display_order: usize,
    pub kind: &'static str, // "EVIDENCE" | "FAILED"
    pub text: String,
    pub cited_evidence_ids: Vec<String>,
    pub cited_artifact_ids: Vec<String>,
}

/// Extracts `ev_*` and `art_*` tokens explicitly cited in reviewer/model proof text
/// so the backend can validate every cited ID against `SQLite` and reject forged references.
pub(crate) fn extract_cited_ids(text: &str) -> (Vec<String>, Vec<String>) {
    let mut evidence_ids = BTreeSet::new();
    let mut artifact_ids = BTreeSet::new();
    for raw_token in text.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))) {
        if raw_token.starts_with("ev_") && raw_token.len() >= 6 {
            evidence_ids.insert(raw_token.to_owned());
        } else if raw_token.starts_with("art_") && raw_token.len() >= 7 {
            artifact_ids.insert(raw_token.to_owned());
        }
    }
    (
        evidence_ids.into_iter().collect(),
        artifact_ids.into_iter().collect(),
    )
}

/// Strict token-boundary matcher verifying that an executed test case / spec title
/// explicitly references a frozen criterion ID (e.g. `AC-UI` matches `AC-UI opens delivery evidence`
/// and `test_ac_ui_opens`, while NEVER matching `AC-UI2` or `AC-1` matching `AC-10`).
pub(crate) fn case_matches_criterion_id(case_name: &str, criterion_id: &str) -> bool {
    let needle = criterion_id.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return false;
    }
    let hay_bytes: Vec<char> = case_name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c == '_' { '-' } else { c })
        .collect();
    let needle_chars: Vec<char> = needle
        .chars()
        .map(|c| if c == '_' { '-' } else { c })
        .collect();
    if needle_chars.len() > hay_bytes.len() {
        return false;
    }
    for start in 0..=hay_bytes.len() - needle_chars.len() {
        if hay_bytes[start..start + needle_chars.len()] != needle_chars[..] {
            continue;
        }
        let before_ok = start == 0 || !hay_bytes[start - 1].is_ascii_alphanumeric();
        let after_idx = start + needle_chars.len();
        let after_ok =
            after_idx == hay_bytes.len() || !hay_bytes[after_idx].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// Parses `EVIDENCE <AC-01|number>:` and `FAILED <AC-01|number>:` lines against frozen rules.
///
/// Both stable criterion IDs (`EVIDENCE AC-01: ...`) and legacy numbered prompts
/// (`EVIDENCE 1: ...`) are mapped strictly through the frozen rule table — never via raw array indexing.
pub(crate) fn parse_structured_proof_claims(
    raw: &str,
    rules: &[FrozenCriterionRule],
) -> Vec<ParsedProofClaim> {
    let by_id: BTreeMap<String, &FrozenCriterionRule> = rules
        .iter()
        .map(|rule| (rule.criterion_id.to_ascii_uppercase(), rule))
        .collect();
    let by_order: BTreeMap<usize, &FrozenCriterionRule> = rules
        .iter()
        .map(|rule| (rule.display_order, rule))
        .collect();

    let mut claims = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim().trim_start_matches(['*', '`', '-', ' ']);
        let (kind, rest) = if let Some(after) = trimmed.strip_prefix("EVIDENCE ") {
            ("EVIDENCE", after)
        } else if let Some(after) = trimmed.strip_prefix("FAILED ") {
            ("FAILED", after)
        } else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(sep_idx) = rest.find([':', '：', '—']) else {
            continue;
        };
        let key_part = rest[..sep_idx].trim().trim_matches(['*', '`', '[', ']']);
        let body = rest[sep_idx..]
            .trim_start_matches([':', '：', '—', ' ', '*', '`'])
            .trim();
        if body.chars().count() < 8 {
            continue;
        }
        let rule = if let Some(found) = by_id.get(&key_part.to_ascii_uppercase()) {
            *found
        } else if let Ok(order) = key_part.parse::<usize>()
            && let Some(found) = by_order.get(&order)
        {
            *found
        } else {
            continue;
        };
        let (cited_evidence_ids, cited_artifact_ids) = extract_cited_ids(body);
        claims.push(ParsedProofClaim {
            criterion_id: rule.criterion_id.clone(),
            definition_digest: rule.definition_digest.clone(),
            display_order: rule.display_order,
            kind,
            text: body.to_owned(),
            cited_evidence_ids,
            cited_artifact_ids,
        });
    }
    claims
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freezes_stable_ids_methods_and_rejects_downgrade_or_single_file_read() {
        let rules = parse_acceptance_criteria_rules(&[
            "[AC-01] Code follows repository error conventions — code review".into(),
            "[AC-02] Cargo unit tests pass with exit 0 — automated test".into(),
            "[AC-03] Playwright checkout button click renders dialog and screenshot".into(),
            "[AC-04] iOS real device frame rate stays >= 60 fps".into(),
            "[AC-05] Playtest combat feel and controls — manual experience".into(),
        ]);
        assert_eq!(rules.len(), 5);
        assert_eq!(rules[0].method, CriterionMethod::CodeReview);
        assert_eq!(rules[1].method, CriterionMethod::AutomatedTest);
        assert_eq!(rules[2].method, CriterionMethod::RuntimeInteraction);
        assert_eq!(rules[3].method, CriterionMethod::PerformanceSample);
        assert_eq!(rules[3].applicable_build, ApplicableBuild::RealDevice);
        assert_eq!(rules[4].method, CriterionMethod::HumanExperience);

        // Single file read only satisfies code_review; rejected for automated_test, runtime, perf, real_device, human.
        assert!(evidence_satisfies_rule(&rules[0], "file_read", "reviewer", false).is_ok());
        assert!(evidence_satisfies_rule(&rules[0], "file_read", "implementer", false).is_err());
        assert!(evidence_satisfies_rule(&rules[1], "file_read", "reviewer", false).is_err());
        assert!(evidence_satisfies_rule(&rules[2], "file_read", "reviewer", false).is_err());
        assert!(evidence_satisfies_rule(&rules[3], "file_read", "reviewer", false).is_err());
        assert!(
            evidence_satisfies_rule(&rules[3], "performance_sample", "test_runner", true).is_err()
        );
        assert!(
            evidence_satisfies_rule(&rules[3], "performance_sample", "test_runner", false).is_ok()
        );
        assert!(evidence_satisfies_rule(&rules[4], "file_read", "reviewer", false).is_err());
        assert!(evidence_satisfies_rule(&rules[4], "human_experience", "user", false).is_ok());
        assert!(evidence_satisfies_rule(&rules[1], "external_claim", "external", false).is_err());

        // Downgrading AC-02 to code_review is rejected.
        let mut downgraded = rules.clone();
        downgraded[1].method = CriterionMethod::CodeReview;
        downgraded[1].required_evidence_types = vec!["code_review".into()];
        downgraded[1].definition_digest = downgraded[1].compute_digest();
        assert!(validate_criteria_not_downgraded(&rules, &downgraded).is_err());

        // Strict token boundary matching for AC-to-case mapping.
        assert!(case_matches_criterion_id(
            "[chromium] delivery.spec.ts > AC-UI opens delivery evidence",
            "AC-UI"
        ));
        assert!(case_matches_criterion_id("tests::test_ac_01_adds", "AC-01"));
        assert!(!case_matches_criterion_id(
            "tests::test_ac_010_adds",
            "AC-01"
        ));
        assert!(!case_matches_criterion_id("AC-UI2 opens modal", "AC-UI"));
        assert!(!case_matches_criterion_id("unrelated_smoke_test", "AC-01"));
    }
}
