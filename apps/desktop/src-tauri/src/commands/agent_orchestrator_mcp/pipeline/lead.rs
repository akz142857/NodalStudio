//! The desktop UI is the only caller. Deliberately absent from the MCP tool registry.
use super::collaboration::Collaboration;
use super::{
    AppHandle, AppState, Deserialize, HashSet, LocalSnapshotStore, Manager, McpInner,
    OrchestratorContext, Path, ReviewState, Serialize, State, Uuid, Value, checkout_identity,
    compute_workspace_fingerprint, emit_change, ensure_remote_ai_allowed, json, normalize_path,
    safe_store_error, verify_project,
};
use crate::code_view::github_git::{
    CreateManagedWorktreeInput, code_review_create_managed_worktree,
    create_managed_worktree_for_registered_project,
};
use crate::code_view::review::register_registered_project_task_checkout;
use chrono::Utc;
use regex::Regex;
use sha2::{Digest, Sha256};
use snapshot_store::lead_requests::{
    Confirmation, LeadIntentRecord, LeadRequest, RequirementSnapshotRecord,
};
use std::sync::LazyLock;
use sync_engine::sanitize::canonical_json_string;

static OWNER: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());
const STALE: &str = "lead_changed";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EvidenceSpan {
    pub(crate) start_byte: usize,
    pub(crate) end_byte: usize,
}

static EXPLICIT_READ_ONLY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:只讨论|仅讨论|先讨论|只分析|仅分析|只看(?:一下)?(?:不改|不动|不执行)?|只读(?:分析|模式|检查)?|先不执行|不要执行|别执行|不执行|先不修改|先不改|先不开发|不要开发|不要开始开发|别开始开发|先不实现|不要实现|先不实施|不要实施|暂不执行|暂不开发|暂不修改|先别动手|不要动手|\bdiscussion\s+only\b|\banaly(?:ze|sis)\s+only\b|\bread[- ]?only\b|\bdo\s+not\s+(?:execute|implement|write|run|start)\b|\bdon['’]t\s+(?:execute|implement|write|run|start)\b|\bno\s+(?:code\s+)?(?:changes|edits|execution|writes)\b|\bwithout\s+implement(?:ing|ation)\b)").expect("valid read-only regex")
});

static SCOPED_NO_MODIFY_ZH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:不要|别|不)(?:修改|改)([^\s，,。；;！!、]*)").expect("valid scoped zh regex")
});

static GLOBAL_MODIFY_TARGET_ZH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:代码|文件|仓库|项目|任何|现有|源码|东西|一切|业务代码)")
        .expect("valid global zh target regex")
});

static SCOPED_NO_MODIFY_EN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:do\s+not|don['’]t)\s+(?:modify|edit|change)(?:\s+(?:(?:any|all|the|existing)\s+)?([a-z0-9_./-]+))?").expect("valid scoped en regex")
});

fn has_global_read_only_directive(instruction: &str) -> bool {
    if EXPLICIT_READ_ONLY_RE.is_match(instruction) {
        return true;
    }
    for cap in SCOPED_NO_MODIFY_ZH_RE.captures_iter(instruction) {
        let target = cap.get(1).map_or("", |m| m.as_str()).trim();
        if target.is_empty() || GLOBAL_MODIFY_TARGET_ZH_RE.is_match(target) {
            return true;
        }
    }
    for cap in SCOPED_NO_MODIFY_EN_RE.captures_iter(instruction) {
        let target = cap.get(1).map_or("", |m| m.as_str()).trim();
        if target.is_empty()
            || matches!(
                target.to_ascii_lowercase().as_str(),
                "anything"
                    | "any"
                    | "all"
                    | "existing"
                    | "code"
                    | "files"
                    | "repo"
                    | "repository"
                    | "project"
                    | "workspace"
                    | "source"
            )
        {
            return true;
        }
    }
    false
}

static EXPLICIT_DOCS_SAVE_ONLY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:只(?:把|将)?(?:方案|计划|文档)?保存到\s*docs|仅保存到\s*docs|只写(?:入)?\s*docs|只保存方案(?:文档)?(?:，|,|\s)*(?:不执行|不开发|不实施)?|\bonly\s+save\s+(?:the\s+)?(?:plan|proposal)\s+to\s+docs\b|\bsave\s+(?:to\s+)?docs\s+only\b)").expect("valid docs-only regex")
});

static PROGRESS_QUERY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:现在|目前|当前|这个任务|任务|方案)?(?:进展|进度)(?:如何|怎么样|到哪(?:一步)?了)?|状态(?:如何|怎么样)|做到哪(?:里|一步)?了|为什么(?:(?:失败|报错|卡住|退回|阻塞)了?|(?:还|一直)?(?:在等(?:待)?|没(?:有)?(?:开始|完成|执行|通过|动)|停着))|怎么(?:失败|报错|卡住|退回)了?|卡在哪(?:里|一步)?了?|有没有(?:完成|通过|报错)|(?:what(?:'s| is)\s+the\s+)?(?:progress|status)\b|how\s+is\s+(?:it|the\s+task)\s+going\b|why\s+(?:did\s+(?:it|the\s+task|the\s+check|the\s+review)\s+fail|is\s+(?:it|the\s+task)\s+(?:still\s+)?(?:waiting|stuck|pending)|hasn['’]t\s+(?:it|the\s+task)\s+(?:started|finished))\b|where\s+is\s+it\s+stuck\b)[？?\s。！!]*$").expect("valid progress-query regex")
});

static EXAMPLE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:例如|比如|示例|举个例子|举例|样例|参考(?:示例|例子|模板)?|for\s+example|e\.g\.|example|sample)\s*[:：，,\s]").expect("valid example-line regex")
});

static INLINE_EXAMPLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[，,。；;\s])((?:例如|比如|示例|举个例子|举例|for\s+example|e\.g\.|example)\s*[:：，,\s].*)$").expect("valid inline-example regex")
});

static FORWARDED_START_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:---+\s*(?:forwarded|转发|引用内容|参考任务书|原始消息)|<forwarded\b|<untrusted_)",
    )
    .expect("valid forwarded regex")
});

static ATTACHMENT_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\[(?:attachment|附件)\s*[:：]").expect("valid attachment regex")
});

const INLINE_QUOTE_PAIRS: &[(char, char)] = &[
    ('「', '」'),
    ('『', '』'),
    ('“', '”'),
    ('‘', '’'),
    ('《', '》'),
    ('"', '"'),
];

fn find_closing_quote(line: &str, start: usize, open: char, close: char) -> Option<usize> {
    let mut search = start;
    if open == close {
        while let Some(cur) = line[search..].chars().next() {
            let len = cur.len_utf8();
            if cur == '\\' && search + len < line.len() {
                let next_len = line[search + len..]
                    .chars()
                    .next()
                    .map_or(0, char::len_utf8);
                search += len + next_len;
                continue;
            }
            if cur == close {
                return Some(search + len);
            }
            search += len;
        }
        return None;
    }
    let mut depth = 1usize;
    while let Some(cur) = line[search..].chars().next() {
        let len = cur.len_utf8();
        if cur == open {
            depth += 1;
        } else if cur == close {
            depth -= 1;
            if depth == 0 {
                return Some(search + len);
            }
        }
        search += len;
    }
    None
}

fn split_inline_instruction_ranges(base: usize, line: &str, out: &mut Vec<(usize, usize)>) {
    let bytes = line.as_bytes();
    let mut cursor = 0usize;
    let mut plain_start = 0usize;

    let push_refined = |start: usize, end: usize, dest: &mut Vec<(usize, usize)>| {
        if end <= start {
            return;
        }
        let slice = &line[start..end];
        if let Some(cap) = INLINE_EXAMPLE_RE.captures(slice).and_then(|c| c.get(1)) {
            let cut = start + cap.start();
            if cut > start {
                dest.push((base + start, base + cut));
            }
        } else {
            dest.push((base + start, base + end));
        }
    };

    while let Some(ch) = line[cursor..].chars().next() {
        let ch_len = ch.len_utf8();

        if ch == '`' {
            let mut tick_len = 1usize;
            while cursor + tick_len < bytes.len() && bytes[cursor + tick_len] == b'`' {
                tick_len += 1;
            }
            let delim = "`".repeat(tick_len);
            if let Some(rel_close) = line[cursor + tick_len..].find(&delim) {
                if cursor > plain_start {
                    push_refined(plain_start, cursor, out);
                }
                cursor = cursor + tick_len + rel_close + tick_len;
                plain_start = cursor;
                continue;
            }
        }

        let mut matched_quote = false;
        for &(open, close) in INLINE_QUOTE_PAIRS {
            if ch != open {
                continue;
            }
            if open == '"'
                && cursor > 0
                && line[..cursor]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_alphanumeric)
            {
                continue;
            }
            if let Some(end_idx) = find_closing_quote(line, cursor + ch_len, open, close)
                && end_idx > cursor + ch_len
            {
                if cursor > plain_start {
                    push_refined(plain_start, cursor, out);
                }
                cursor = end_idx;
                plain_start = end_idx;
                matched_quote = true;
                break;
            }
        }
        if matched_quote {
            continue;
        }
        cursor += ch_len;
    }

    if plain_start < line.len() {
        push_refined(plain_start, line.len(), out);
    }
}

fn extract_instruction_ranges(prompt: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut offset = 0usize;
    let mut in_fence: Option<&'static str> = None;
    let mut in_forwarded = false;
    let mut forwarded_end_tag: Option<String> = None;

    for raw_line in prompt.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let trimmed = line.trim_start();

        if let Some(fence) = in_fence {
            if trimmed.starts_with(fence) && trimmed[fence.len()..].trim().is_empty() {
                in_fence = None;
            }
            offset += raw_line.len();
            continue;
        }

        if in_forwarded {
            if forwarded_end_tag
                .as_deref()
                .is_some_and(|tag| trimmed.contains(tag))
            {
                in_forwarded = false;
                forwarded_end_tag = None;
            } else if forwarded_end_tag.is_none() && trimmed == "---" {
                in_forwarded = false;
            }
            offset += raw_line.len();
            continue;
        }

        if trimmed.starts_with("```") {
            in_fence = Some("```");
            offset += raw_line.len();
            continue;
        }
        if trimmed.starts_with("~~~") {
            in_fence = Some("~~~");
            offset += raw_line.len();
            continue;
        }

        if FORWARDED_START_RE.is_match(trimmed) {
            in_forwarded = true;
            if let Some(rest) = trimmed.strip_prefix('<') {
                let tag: String = rest
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                    .collect();
                if !tag.is_empty() {
                    let close = format!("</{tag}>");
                    if trimmed.contains(&close) {
                        in_forwarded = false;
                    } else {
                        forwarded_end_tag = Some(close);
                    }
                }
            }
            offset += raw_line.len();
            continue;
        }

        if trimmed.starts_with('>')
            || ATTACHMENT_LINE_RE.is_match(trimmed)
            || EXAMPLE_LINE_RE.is_match(trimmed)
        {
            offset += raw_line.len();
            continue;
        }

        split_inline_instruction_ranges(offset, line, &mut ranges);
        offset += raw_line.len();
    }

    ranges
}

fn instruction_text_from_ranges(prompt: &str, ranges: &[(usize, usize)]) -> String {
    let mut joined = String::new();
    for &(start, end) in ranges {
        if let Some(slice) = prompt.get(start..end) {
            if !joined.is_empty() {
                joined.push(' ');
            }
            joined.push_str(slice);
        }
    }
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_valid_progress_query(prompt: &str) -> bool {
    let ranges = extract_instruction_ranges(prompt);
    let instruction = instruction_text_from_ranges(prompt, &ranges);
    !instruction.is_empty() && PROGRESS_QUERY_RE.is_match(&instruction)
}

fn validate_chat_prompt_and_evidence(prompt: &str, span: &EvidenceSpan) -> Result<(), String> {
    let ranges = extract_instruction_ranges(prompt);
    let instruction = instruction_text_from_ranges(prompt, &ranges);
    if instruction.is_empty()
        || has_global_read_only_directive(&instruction)
        || EXPLICIT_DOCS_SAVE_ONLY_RE.is_match(&instruction)
        || PROGRESS_QUERY_RE.is_match(&instruction)
    {
        return Err("read_only_blocked".into());
    }
    if span.start_byte >= span.end_byte
        || span.end_byte > prompt.len()
        || !prompt.is_char_boundary(span.start_byte)
        || !prompt.is_char_boundary(span.end_byte)
    {
        return Err("invalid_evidence".into());
    }
    let inside_instruction = ranges
        .iter()
        .any(|&(start, end)| span.start_byte >= start && span.end_byte <= end);
    if !inside_instruction {
        return Err("invalid_evidence".into());
    }
    Ok(())
}

fn validate_chat_authorization(
    prompt: &str,
    span: Option<&EvidenceSpan>,
    preview: bool,
    desktop_confirmed: Option<bool>,
    previous: Option<&str>,
    standalone: bool,
) -> Result<(), String> {
    if previous.is_some() && standalone {
        return Err(STALE.into());
    }
    if !preview && desktop_confirmed != Some(true) {
        return Err(STALE.into());
    }
    let span = span.ok_or("invalid_evidence")?;
    validate_chat_prompt_and_evidence(prompt, span)
}

// Match the canonical field order of the Zod schema used for M2 receipts.
#[derive(Deserialize, Serialize)]
struct Baseline {
    head: Option<String>,
    fingerprint: String,
}
#[derive(Deserialize, Serialize)]
struct Candidate {
    title: String,
    goal: String,
    scope: String,
    approach: String,
    evidence: String,
    checks: Vec<Check>,
    risk: String,
    delivery: String,
    decisions: String,
    focus: String,
}
#[derive(Deserialize, Serialize)]
struct Check {
    id: String,
    condition: String,
    method: String,
}

fn sha(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[allow(clippy::too_many_lines)]
fn validate(
    p: &Value,
    display: Option<&str>,
    digest: &str,
    document: Option<&str>,
    requirement_digest: Option<&str>,
) -> Result<Option<String>, String> {
    let baseline: Baseline =
        serde_json::from_value(p["baseline"].clone()).map_err(|_| "baseline")?;
    let body: Candidate = serde_json::from_value(p["candidate"].clone()).map_err(|_| STALE)?;
    let revision = p["revision"].as_u64().ok_or(STALE)?;
    let topic = p["topic"].as_str().ok_or(STALE)?;
    let sources = p["sources"].as_array().ok_or(STALE)?;
    let path = format!("Nodal-Plans/{topic}/v{revision:03}.md");
    let d = &p["document"];
    // Chat confirms the stored snapshot directly. A linked Docs copy, if present,
    // is still part of that snapshot and must pass all the same disk checks.
    if let Some(id) = display
        && (document.is_none()
            || p["display"]["id"] != id
            || p["display"]["digest"] != digest
            || p["display"]["document"] != json!(document))
    {
        return Err(STALE.into());
    }
    match document {
        Some(hash) if d["draft"] == false && d["path"] == path && d["digest"] == hash => (),
        None if d.is_null() => (),
        _ => return Err(STALE.into()),
    }
    // Unresolved blocking requirement gaps must prevent proposal approval.
    if p["blockingGaps"]
        .as_array()
        .is_some_and(|gaps| !gaps.is_empty())
    {
        return Err(STALE.into());
    }
    let stored_req_digest = p["requirementDigest"].as_str();
    let schema_version = p["schemaVersion"].as_u64();
    let digest_matches = if let Some(req_d) = stored_req_digest {
        if !is_sha256_hex(req_d) || requirement_digest.is_some_and(|arg| arg != req_d) {
            return Err(STALE.into());
        }
        let bytes = serde_json::to_vec(&(topic, revision, sources, &baseline, &body, req_d))
            .map_err(|_| STALE)?;
        let canonical =
            canonical_json_string(&json!([topic, revision, sources, &baseline, &body, req_d]));
        sha(&bytes) == digest || sha(canonical.as_bytes()) == digest
    } else {
        // Prevent stripping requirementDigest on v2+ proposals or injecting an unbound digest.
        if requirement_digest.is_some() || schema_version.is_some_and(|v| v >= 2) {
            return Err(STALE.into());
        }
        let bytes =
            serde_json::to_vec(&(topic, revision, sources, &baseline, &body)).map_err(|_| STALE)?;
        let canonical = canonical_json_string(&json!([topic, revision, sources, &baseline, &body]));
        sha(&bytes) == digest || sha(canonical.as_bytes()) == digest
    };
    let r = &p["review"];
    let mut ids = HashSet::new();
    if revision == 0
        || Uuid::parse_str(topic).is_err()
        || sources.is_empty()
        || sources
            .iter()
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>()
            .len()
            != sources.len()
        || p["status"] != "passed"
        || p["digest"] != digest
        || !digest_matches
        || r["request"] != p["reviewRequest"]
        || p["request"] == r["request"]
        || r["request"].as_str().is_none()
        || r["digest"] != digest
        || r["verdict"] != "pass"
        || r["evidence"].as_str().is_none_or(|s| s.trim().is_empty())
        || r["issues"] != json!([])
        || !(1..=30).contains(&body.checks.len())
        || body.checks.iter().any(|c| {
            !ids.insert(c.id.as_str())
                || !c.id.starts_with("AC-")
                || !(5..=7).contains(&c.id.len())
                || !c.id[3..].bytes().all(|b| b.is_ascii_digit())
                || c.condition.trim().is_empty()
                || c.method.trim().is_empty()
        })
    {
        return Err(STALE.into());
    }
    let requires_checked_criteria = stored_req_digest.is_some()
        || schema_version.is_some_and(|v| v >= 2)
        || !r["checkedCriteria"].is_null();
    if requires_checked_criteria {
        let checked = r["checkedCriteria"].as_array().ok_or(STALE)?;
        let mut seen = HashSet::new();
        for item in checked {
            let cid = item["id"].as_str().ok_or(STALE)?;
            let status = item["status"].as_str().ok_or(STALE)?;
            if status != "pass" || !ids.contains(cid) || !seen.insert(cid) {
                return Err(STALE.into());
            }
        }
        if seen.len() != ids.len() {
            return Err(STALE.into());
        }
    }
    Ok(document.map(|_| path))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeadIntentInput {
    pub(crate) id: String,
    pub(crate) topic: String,
    pub(crate) turn_id: String,
    #[serde(default)]
    pub(crate) proposal_id: Option<String>,
    pub(crate) state: String,
    #[serde(default)]
    pub(crate) confirmation_reasons: Vec<String>,
    #[serde(default)]
    pub(crate) evidence_span: Option<EvidenceSpan>,
    #[serde(default)]
    pub(crate) collaboration: Option<Collaboration>,
    #[serde(default)]
    pub(crate) budget: Option<u8>,
    #[serde(default)]
    pub(crate) standalone: bool,
    #[serde(default)]
    pub(crate) request_id: Option<String>,
    #[serde(default)]
    pub(crate) level: Option<String>,
    #[serde(default)]
    pub(crate) policy_revision: Option<i64>,
    #[serde(default)]
    pub(crate) files: Option<Vec<String>>,
    #[serde(default)]
    pub(crate) requirement_digest: Option<String>,
    #[serde(default)]
    pub(crate) previous_proposal: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RequirementSnapshotInput {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) repository_id: Option<String>,
    pub(crate) topic: String,
    pub(crate) revision: i64,
    pub(crate) source_ids: Vec<String>,
    pub(crate) payload: Value,
    pub(crate) digest: String,
    #[serde(default = "default_snapshot_schema_version")]
    pub(crate) schema_version: i64,
}

const fn default_snapshot_schema_version() -> i64 {
    1
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Action {
    Review {
        display: Option<String>,
        chat: Option<String>,
        #[serde(default)]
        standalone: bool,
        #[serde(default)]
        preview: bool,
        digest: String,
        document: Option<String>,
        ticket: Option<String>,
        level: String,
        policy: i64,
        cross: bool,
        online: bool,
        previous: Option<String>,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
        #[serde(default, rename = "intentId")]
        intent_id: Option<String>,
        #[serde(default)]
        collaboration: Option<Collaboration>,
        #[serde(default)]
        budget: Option<u8>,
        #[serde(default, rename = "evidenceSpan")]
        evidence_span: Option<EvidenceSpan>,
        #[serde(default, rename = "requirementDigest")]
        requirement_digest: Option<String>,
        #[serde(default, rename = "requirementSnapshot")]
        requirement_snapshot: Option<RequirementSnapshotInput>,
        #[serde(default, rename = "desktopConfirmed")]
        desktop_confirmed: Option<bool>,
    },
    SaveRequirementSnapshot {
        snapshot: RequirementSnapshotInput,
    },
    SaveIntent {
        intent: LeadIntentInput,
    },
    ListIntents,
    CancelIntent {
        topic: String,
        #[serde(default, rename = "proposalId")]
        proposal_id: Option<String>,
        #[serde(default, rename = "intentId")]
        intent_id: Option<String>,
    },
    Start {
        project: String,
        retry: bool,
    },
    Finish {
        run: String,
        waiting: bool,
    },
    Freeze,
}

pub(super) async fn requests(
    store: &LocalSnapshotStore,
    repo: &str,
) -> Result<Vec<LeadRequest>, String> {
    let mut rows = store.lead_requests(repo).await.map_err(safe_store_error)?;
    if rows.is_empty() {
        return Ok(rows);
    }
    let policy = store
        .pipeline_policy(repo)
        .await
        .map_err(safe_store_error)?;
    for row in &mut rows {
        let proof: Value = serde_json::from_str(&row.proof).map_err(|_| STALE)?;
        if row.state != "frozen" && proof["policy"] != policy.revision {
            row.state = "settings".into();
        } else if matches!(row.state.as_str(), "planning" | "waiting")
            && row.owner.as_ref() != Some(&*OWNER)
        {
            row.state = "blocked".into();
        } else if row.state == "pending"
            && !store
                .are_milestone_task_dependencies_satisfied(repo, &row.task_id)
                .await
                .map_err(safe_store_error)?
        {
            row.state = "waiting".into();
        }
    }
    Ok(rows)
}

// A new project can run in a managed worktree without touching the user's
// HEAD or index. Both halves of the ticket must resolve the same empty tree.
fn empty_base(root: &str) -> Result<String, String> {
    let repo = git2::Repository::open(root).map_err(|_| "baseline")?;
    if repo.is_bare()
        || repo.is_worktree()
        || !repo.index().map_err(|_| "baseline")?.is_empty()
        || !matches!(repo.head(), Err(e) if e.code() == git2::ErrorCode::UnbornBranch)
        || !repo
            .find_reference("HEAD")
            .map_err(|_| "baseline")?
            .symbolic_target()
            .map_err(|_| "baseline")?
            .is_some_and(|name| name.starts_with("refs/heads/"))
    {
        return Err("baseline".into());
    }
    let tree = repo
        .treebuilder(None)
        .and_then(|b| b.write())
        .and_then(|id| repo.find_tree(id))
        .map_err(|_| "baseline")?;
    let author = git2::Signature::new("Nodal Studio", "nodal@localhost", &git2::Time::new(0, 0))
        .map_err(|_| "baseline")?;
    // libgit2's is_empty also requires HEAD to match its own default branch,
    // which may differ from system Git. Check actual refs instead. Previously
    // isolated Lead worktrees at this exact empty base may coexist.
    let message = "Empty task baseline";
    let buffer = repo
        .commit_create_buffer(&author, &author, message, &tree, &[])
        .map_err(|_| "baseline")?;
    let expected =
        git2::Oid::hash_object(git2::ObjectType::Commit, &buffer).map_err(|_| "baseline")?;
    for reference in repo.references().map_err(|_| "baseline")? {
        let reference = reference.map_err(|_| "baseline")?;
        let name = reference
            .name()
            .ok()
            .and_then(|r| r.strip_prefix("refs/heads/nodal/"))
            .ok_or("baseline")?;
        if reference.target() != Some(expected)
            || name
                .strip_prefix("lead-")
                .is_none_or(|id| Uuid::parse_str(id).is_err())
            || repo
                .find_worktree(name)
                .and_then(|tree| tree.validate())
                .is_err()
        {
            return Err("baseline".into());
        }
    }
    let id = repo
        .odb()
        .and_then(|odb| odb.write(git2::ObjectType::Commit, &buffer))
        .map_err(|_| "baseline")?;
    let short = std::process::Command::new("git")
        .args(["rev-parse", "--short", &id.to_string()])
        .current_dir(root)
        .output()
        .map_err(|_| "baseline")?;
    let hash = String::from_utf8_lossy(&short.stdout).trim().to_owned();
    if !short.status.success() || hash.is_empty() || !id.to_string().starts_with(&hash) {
        return Err("baseline".into());
    }
    Ok(hash)
}

fn plan_file(path: &str) -> bool {
    let Some((topic, file)) = path
        .strip_prefix("docs/")
        .unwrap_or(path)
        .strip_prefix("Nodal-Plans/")
        .and_then(|p| p.split_once('/'))
    else {
        return false;
    };
    Uuid::parse_str(topic).is_ok()
        && file
            .strip_prefix("draft-")
            .unwrap_or(file)
            .strip_prefix('v')
            .and_then(|v| v.strip_suffix(".md"))
            .is_some_and(|n| n.len() >= 3 && n.bytes().all(|b| b.is_ascii_digit()))
}

// Only a one-turn opt-in can leave nonempty untracked files in an unborn
// repo. The index and references are still checked by empty_base.
fn isolated_input(root: &Path, path: &str, unborn: bool, standalone: bool) -> bool {
    let Ok(meta) = root.join(path).symlink_metadata() else {
        return false;
    };
    meta.is_file() && (plan_file(path) || (unborn && (standalone || meta.len() == 0)))
}

fn checked_files(
    app: &AppHandle,
    root: &str,
    p: &Value,
    path: Option<&str>,
    prior: Option<&str>,
    standalone: bool,
) -> Result<(Value, Option<String>), String> {
    let base = if let Some(path) = path {
        let d = &p["document"];
        let (absolute, text, version) =
            crate::docs::lead_document(app, d["folder"].as_str().ok_or("access")?, path)?;
        if d["version"] != version || d["digest"] != sha(&text) {
            return Err("conflict".into());
        }
        super::super::proposal_baseline(root, &absolute)
    } else {
        super::super::fingerprint::compute_workspace_fingerprint_sync(root)
    };
    if base.issue.is_some()
        || (standalone && base.head_commit.is_some())
        || (base.head_commit.is_none() && prior.is_some())
        || base.fingerprint == "unavailable"
        || p["baseline"]["head"] != json!(base.head_commit)
        || p["baseline"]["fingerprint"] != base.fingerprint
    {
        return Err("baseline".into());
    }
    // A new managed checkout starts at HEAD. Do not silently lose uncommitted source changes.
    if base
        .dirty_files
        .iter()
        .any(|f| !isolated_input(Path::new(root), f, base.head_commit.is_none(), standalone))
    {
        return Err("dirty".into());
    }
    if let Some(tree) = prior {
        let fp = super::super::fingerprint::compute_workspace_fingerprint_sync(tree);
        if fp.issue.is_some()
            || fp.head_commit != base.head_commit
            || fp.fingerprint == "unavailable"
        {
            return Err("baseline".into());
        }
        return Ok((
            json!({"fingerprint":fp.fingerprint,"files":fp.dirty_files}),
            None,
        ));
    }
    Ok((
        Value::Null,
        base.head_commit
            .is_none()
            .then(|| empty_base(root))
            .transpose()?,
    ))
}

#[tauri::command]
#[allow(clippy::too_many_lines)] // Keep the authorization checks and ticket issuance together.
pub(crate) async fn lead_execution(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    proposal: String,
    action: Action,
) -> Result<Value, String> {
    let active_root = verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let repo = &repo_key;
    let id = &proposal;
    let result = match action {
        Action::Freeze => {
            store
                .freeze_lead(repo, id)
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::Finish { run, waiting } => {
            store
                .finish_lead(repo, id, &run, waiting)
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::Start { project, retry } => {
            ensure_remote_ai_allowed(store, None).await?;
            let row = store
                .claim_lead(repo, id, &OWNER, retry)
                .await
                .map_err(|_| STALE)?;
            match prepare(&app, store, &project_path, repo, &project, &row).await {
                Ok(task) => json!({"task":task,"run":row.run}),
                Err(err) => {
                    store
                        .finish_lead(repo, id, row.run.as_deref().ok_or(STALE)?, false)
                        .await
                        .map_err(safe_store_error)?;
                    emit_change(&app, repo);
                    return Err(err);
                }
            }
        }
        Action::SaveRequirementSnapshot { snapshot } => {
            if Uuid::parse_str(&snapshot.topic).is_err()
                || snapshot.revision <= 0
                || snapshot.source_ids.is_empty()
                || !is_sha256_hex(&snapshot.digest)
            {
                return Err(STALE.into());
            }
            let canonical_payload = canonical_json_string(&snapshot.payload);
            if sha(canonical_payload.as_bytes()) != snapshot.digest {
                return Err(STALE.into());
            }
            store
                .save_requirement_snapshot(&RequirementSnapshotRecord {
                    id: snapshot.id,
                    repo_key: repo.clone(),
                    repository_id: snapshot.repository_id,
                    topic: snapshot.topic,
                    revision: snapshot.revision,
                    source_ids_json: serde_json::to_string(&snapshot.source_ids)
                        .map_err(|_| STALE)?,
                    payload_json: canonical_payload,
                    digest: snapshot.digest,
                    schema_version: snapshot.schema_version,
                    created_at: Utc::now().timestamp(),
                })
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::SaveIntent { intent } => {
            if !matches!(
                intent.state.as_str(),
                "drafting" | "awaiting_confirmation" | "cancelled" | "failed"
            ) {
                return Err(STALE.into());
            }
            if let Some(collab) = &intent.collaboration {
                collab.validate_assignment_only()?;
            }
            if intent.budget.is_some_and(|b| b > 4) {
                return Err(STALE.into());
            }
            if let Some(level) = intent.level.as_deref()
                && !matches!(level, "L1" | "L2" | "L3" | "L4")
            {
                return Err(STALE.into());
            }
            if let Some(req_d) = intent.requirement_digest.as_deref()
                && !is_sha256_hex(req_d)
            {
                return Err(STALE.into());
            }
            let record = LeadIntentRecord {
                id: intent.id,
                repo: repo.clone(),
                topic: intent.topic,
                turn_id: intent.turn_id,
                proposal_id: intent.proposal_id,
                state: intent.state,
                confirmation_reasons_json: serde_json::to_string(&intent.confirmation_reasons)
                    .map_err(|_| STALE)?,
                evidence_start_byte: intent
                    .evidence_span
                    .as_ref()
                    .and_then(|s| i64::try_from(s.start_byte).ok()),
                evidence_end_byte: intent
                    .evidence_span
                    .as_ref()
                    .and_then(|s| i64::try_from(s.end_byte).ok()),
                collaboration_json: intent
                    .collaboration
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|_| STALE)?,
                budget: intent.budget.map(i64::from),
                standalone: intent.standalone,
                request_id: intent.request_id,
                level: intent.level,
                policy_revision: intent.policy_revision,
                files_json: intent
                    .files
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|_| STALE)?,
                requirement_digest: intent.requirement_digest,
                previous_proposal: intent.previous_proposal,
                updated_at: Utc::now().timestamp(),
            };
            store
                .upsert_lead_intent(&record)
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::ListIntents => {
            let intents = store
                .list_active_lead_intents(repo)
                .await
                .map_err(safe_store_error)?;
            serde_json::to_value(intents).map_err(|_| STALE)?
        }
        Action::CancelIntent {
            topic,
            proposal_id,
            intent_id,
        } => {
            let revoked = store
                .cancel_lead_intent_and_tickets(
                    repo,
                    &topic,
                    proposal_id.as_deref(),
                    intent_id.as_deref(),
                )
                .await
                .map_err(safe_store_error)?;
            json!({ "revoked": revoked })
        }
        Action::Review {
            display,
            chat,
            standalone,
            preview,
            digest,
            document,
            ticket,
            level,
            policy,
            cross,
            online,
            previous,
            request_id,
            intent_id,
            collaboration,
            budget,
            evidence_span,
            requirement_digest,
            requirement_snapshot,
            desktop_confirmed,
        } => {
            ensure_remote_ai_allowed(store, None).await?;
            if let Some(collab) = &collaboration {
                collab.validate_assignment_only()?;
            }
            if budget.is_some_and(|b| b > 4) {
                return Err(STALE.into());
            }
            let current = store
                .pipeline_policy(repo)
                .await
                .map_err(safe_store_error)?;
            if !matches!(level.as_str(), "L1" | "L2" | "L3" | "L4")
                || ((level != "L4" || current.rollout != "auto") && (cross || online))
                || current.revision != policy
                || current.autonomy.is_some_and(|ceiling| level > ceiling)
            {
                return Err(STALE.into());
            }
            let scope = json!([repo, project_path]).to_string();
            let row = store
                .list_workspace_records(Some("agent_proposal"), Some(&scope), false)
                .await
                .map_err(safe_store_error)?
                .into_iter()
                .find(|r| r.workspace_id == "personal" && r.record_key == proposal)
                .ok_or(STALE)?;
            let p: Value = serde_json::from_str(&row.payload_json).map_err(|_| STALE)?;
            // Only a fresh desktop chat command (with explicit desktop confirmation and
            // validated UTF-8 evidence span) or the proposal confirmation card can authorize execution.
            match (&chat, &display) {
                (Some(id), None) if Uuid::parse_str(id).is_ok() && !cross && !online => {
                    if previous.is_some() && standalone {
                        return Err(STALE.into());
                    }
                    if !preview
                        && (desktop_confirmed != Some(true)
                            || intent_id
                                .as_deref()
                                .is_none_or(|intent| intent.trim().is_empty()))
                    {
                        return Err(STALE.into());
                    }
                }
                (None, Some(_)) if !standalone => (),
                _ => return Err(STALE.into()),
            }
            if !app
                .state::<ReviewState>()
                .is_active_lead_project(&app, &active_root, repo)
            {
                return Err(STALE.into());
            }
            let path = validate(
                &p,
                display.as_deref(),
                &digest,
                document.as_deref(),
                requirement_digest.as_deref(),
            )?;
            let discussion_records = store
                .list_workspace_records(Some("agent_discussion"), Some(&scope), false)
                .await
                .map_err(safe_store_error)?;
            let mut chat_prompt_hash: Option<String> = None;
            if let Some(chat_id) = &chat {
                let turn_row = discussion_records
                    .iter()
                    .find(|r| r.workspace_id == "personal" && r.record_key == *chat_id)
                    .ok_or(STALE)?;
                let turn_val: Value =
                    serde_json::from_str(&turn_row.payload_json).map_err(|_| STALE)?;
                if turn_val["status"] != "done" || turn_val["topic"] != p["topic"] {
                    return Err(STALE.into());
                }
                let prompt_text = turn_val["prompt"].as_str().ok_or(STALE)?;
                validate_chat_authorization(
                    prompt_text,
                    evidence_span.as_ref(),
                    preview,
                    desktop_confirmed,
                    previous.as_deref(),
                    standalone,
                )?;
                chat_prompt_hash = Some(sha(prompt_text.as_bytes()));
            }
            // Verify any turns labeled `progress_query` in this topic genuinely match
            // read-only progress query rules so tampered records cannot skip invalidation.
            for record in &discussion_records {
                if record.workspace_id != "personal" || record.record_key == "navigation" {
                    continue;
                }
                if let Ok(turn_val) = serde_json::from_str::<Value>(&record.payload_json)
                    && turn_val["topic"] == p["topic"]
                    && turn_val["turnKind"] == "progress_query"
                    && turn_val["prompt"]
                        .as_str()
                        .is_none_or(|text| !is_valid_progress_query(text))
                {
                    return Err(STALE.into());
                }
            }
            let p_topic = p["topic"].as_str().ok_or(STALE)?.to_owned();
            let p_revision = p["revision"].as_i64().ok_or(STALE)?;
            let p_sources: Vec<String> = p["sources"]
                .as_array()
                .ok_or(STALE)?
                .iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
                .ok_or(STALE)?;
            let stored_req_digest: Option<String> =
                p["requirementDigest"].as_str().map(str::to_owned);
            let effective_req_digest: Option<String> = requirement_digest
                .clone()
                .or_else(|| stored_req_digest.clone());
            if let Some(snap) = &requirement_snapshot {
                let canonical_payload = canonical_json_string(&snap.payload);
                let computed = sha(canonical_payload.as_bytes());
                if computed != snap.digest
                    || snap.topic != p_topic
                    || snap.revision != p_revision
                    || snap.source_ids != p_sources
                    || effective_req_digest.as_deref() != Some(snap.digest.as_str())
                {
                    return Err(STALE.into());
                }
                store
                    .save_requirement_snapshot(&RequirementSnapshotRecord {
                        id: snap.id.clone(),
                        repo_key: repo.clone(),
                        repository_id: snap.repository_id.clone(),
                        topic: snap.topic.clone(),
                        revision: snap.revision,
                        source_ids_json: serde_json::to_string(&snap.source_ids)
                            .map_err(|_| STALE)?,
                        payload_json: canonical_payload,
                        digest: snap.digest.clone(),
                        schema_version: snap.schema_version,
                        created_at: Utc::now().timestamp(),
                    })
                    .await
                    .map_err(safe_store_error)?;
            } else if let Some(req_d) = effective_req_digest.as_deref() {
                let saved = store
                    .requirement_snapshot_by_revision(repo, &p_topic, p_revision)
                    .await
                    .map_err(safe_store_error)?
                    .ok_or(STALE)?;
                let saved_sources: Vec<String> =
                    serde_json::from_str(&saved.source_ids_json).map_err(|_| STALE)?;
                if saved.digest != req_d || saved_sources != p_sources {
                    return Err(STALE.into());
                }
            }
            let prior = store
                .lead_requests(repo)
                .await
                .map_err(safe_store_error)?
                .into_iter()
                .find(|r| r.topic == p["topic"]);
            if standalone && prior.is_some() {
                return Err(STALE.into());
            }
            if chat.is_some()
                && previous.is_some()
                && !prior
                    .as_ref()
                    .is_some_and(|r| Some(&r.proposal) == previous.as_ref() && r.state == "frozen")
            {
                return Err(STALE.into());
            }
            let tree = prior
                .as_ref()
                .and_then(|old| serde_json::from_str::<Value>(&old.task).ok())
                .and_then(|t| t["deviceWorktreePath"].as_str().map(str::to_owned));
            if let Some(t) = &tree {
                checkout_identity(&app, &project_path, repo, Path::new(t)).await?;
            }
            let root = project_path.clone();
            let handle = app.clone();
            let (checkout, empty_base) = tokio::task::spawn_blocking(move || {
                checked_files(
                    &handle,
                    &root,
                    &p,
                    path.as_deref(),
                    tree.as_deref(),
                    standalone,
                )
            })
            .await
            .map_err(|_| STALE)??;
            if preview {
                // Preview validates terms, evidence, and baseline WITHOUT issuing a ticket.
                return Ok(json!({"ticket": Value::Null, "files": checkout["files"]}));
            }
            let mut proof_val = json!({
                "root": project_path,
                "window": window.label(),
                "display": display,
                "digest": digest,
                "document": document,
                "level": level,
                "policy": policy,
                "cross": cross,
                "online": online,
                "previous": previous,
                "snapshot": sha(&row.payload_json),
                "checkout": checkout,
                "chat": chat,
                "standalone": standalone,
                "emptyBase": empty_base,
            });
            if let Some(obj) = proof_val.as_object_mut() {
                if let Some(collab) = &collaboration {
                    obj.insert("collaboration".into(), json!(collab));
                }
                if let Some(b) = budget {
                    obj.insert("budget".into(), json!(b));
                }
                if let Some(req_digest) = effective_req_digest.as_deref() {
                    obj.insert("requirementDigest".into(), json!(req_digest));
                }
                if let Some(span) = &evidence_span {
                    obj.insert("evidenceSpan".into(), json!(span));
                }
                if let Some(prompt_hash) = &chat_prompt_hash {
                    obj.insert("promptHash".into(), json!(prompt_hash));
                }
                if let Some(confirmed) = desktop_confirmed {
                    obj.insert("desktopConfirmed".into(), json!(confirmed));
                }
                if let Some(active_intent) = intent_id.as_deref() {
                    obj.insert("intentId".into(), json!(active_intent));
                }
            }
            let proof = proof_val.to_string();
            let idempotency_hash = sha(&proof);
            if !app
                .state::<ReviewState>()
                .is_active_lead_project(&app, &active_root, repo)
            {
                return Err(STALE.into());
            }
            let key = store
                .authorize_lead(Confirmation {
                    repo,
                    scope: &scope,
                    proposal: id,
                    snapshot: &row.payload_json,
                    proof: &proof,
                    ticket: ticket.as_deref(),
                    request_id: request_id.as_deref(),
                    request_hash: Some(&idempotency_hash),
                    intent_id: intent_id.as_deref(),
                })
                .await
                .map_err(|err| {
                    let msg = err.to_string();
                    if msg.contains("idempotency_conflict") {
                        "idempotency_conflict".to_owned()
                    } else {
                        STALE.to_owned()
                    }
                })?;
            if ticket.is_none() {
                return Ok(json!({"ticket":key,"files":checkout["files"]}));
            }
            json!({"taskId": key})
        }
    };
    emit_change(&app, repo);
    Ok(result)
}

async fn prepare_milestone_worktree(
    app: &AppHandle,
    store: &LocalSnapshotStore,
    normalized_root: &Path,
    repo: &str,
    row: &LeadRequest,
    binding: (
        &snapshot_store::milestones::MilestoneRecord,
        &snapshot_store::milestones::MilestoneTaskRecord,
    ),
    expected_head: &str,
) -> Result<(String, String, Option<String>), String> {
    let (milestone, ms_task) = binding;
    let upstream = super::milestones::verify_upstream_artifacts_live(
        store,
        repo,
        &milestone.id,
        &ms_task.task_key,
    )
    .await?;
    if upstream.is_empty() {
        let name = &row.task_id;
        let input = CreateManagedWorktreeInput {
            worktree_name: name.clone(),
            branch_name: (milestone.commit_policy == "allow_commit")
                .then(|| format!("nodal/{name}")),
            detached: milestone.commit_policy != "allow_commit",
            base_ref: Some(expected_head.to_owned()),
            target_sha: (milestone.commit_policy != "allow_commit")
                .then(|| expected_head.to_owned()),
        };
        let path = create_managed_worktree_for_registered_project(
            app.clone(),
            normalized_root.to_path_buf(),
            repo.to_owned(),
            input,
        )
        .await?
        .path;
        return Ok((path, expected_head.to_owned(), None));
    }

    let bundles: Vec<super::handoff_git::HandoffBundle> = upstream
        .into_iter()
        .map(|art| {
            let manifest: super::handoff_git::HandoffManifest =
                serde_json::from_str(&art.manifest_json).map_err(|_| "baseline".to_owned())?;
            let dedup_sources: Vec<String> =
                serde_json::from_str(&art.dedup_sources_json).unwrap_or_default();
            Ok(super::handoff_git::HandoffBundle {
                artifact_id: art.id,
                task_key: art.task_key,
                manifest,
                dedup_sources,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let root_for_git = normalized_root.to_path_buf();
    let base_for_git = expected_head.to_owned();
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    let wt_name = format!("ms-{}-{suffix}", row.task_id);
    let label = format!("{}/{}", milestone.version_label, ms_task.task_key);
    let materialized = tokio::task::spawn_blocking(move || {
        let primary_repo = git2::Repository::open_ext(
            &root_for_git,
            git2::RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        )
        .map_err(|_| "baseline".to_owned())?;
        match super::handoff_git::merge_handoff_bundles(&primary_repo, &base_for_git, &bundles)? {
            super::handoff_git::HandoffMergeOutcome::Conflict { reason, .. } => Err(reason),
            super::handoff_git::HandoffMergeOutcome::Merged { entries, .. } => {
                super::handoff_git::materialize_synthetic_baseline_worktree(
                    &root_for_git,
                    &base_for_git,
                    &entries,
                    &wt_name,
                    &label,
                )
            }
        }
    })
    .await
    .map_err(|_| "baseline".to_owned())??;
    register_registered_project_task_checkout(
        app.clone(),
        normalized_root.to_path_buf(),
        repo.to_owned(),
        std::path::PathBuf::from(&materialized.worktree_path),
    )
    .await?;
    store
        .set_milestone_task_synthetic_base(
            repo,
            &milestone.id,
            &ms_task.task_key,
            &materialized.synthetic_commit_oid,
        )
        .await
        .map_err(safe_store_error)?;
    let synth = materialized.synthetic_commit_oid;
    Ok((materialized.worktree_path, synth.clone(), Some(synth)))
}

async fn prepare(
    app: &AppHandle,
    store: &LocalSnapshotStore,
    root: &str,
    repo: &str,
    project: &str,
    row: &LeadRequest,
) -> Result<Value, String> {
    let task: Value = serde_json::from_str(&row.task).map_err(|_| STALE)?;
    let proof: Value = serde_json::from_str(&row.proof).map_err(|_| STALE)?;
    let normalized_root = normalize_path(Path::new(root));
    let milestone_binding = store
        .get_milestone_task_by_task_id(repo, &row.task_id)
        .await
        .map_err(safe_store_error)?;
    let authorized_milestone_bg = milestone_binding
        .as_ref()
        .is_some_and(|(m, _)| m.authorized_revision.is_some() && !m.cancelled && !m.frozen);
    let project_ok = if authorized_milestone_bg {
        app.state::<ReviewState>()
            .matches_agent_project(app, &normalized_root, repo)
    } else {
        app.state::<ReviewState>()
            .is_active_lead_project(app, &normalized_root, repo)
    };
    if proof["root"] != root || !project_ok {
        return Err(STALE.into());
    }
    let mut expected_head = task["baseCommit"].as_str().ok_or("baseline")?.to_owned();
    let mut synthetic_base_override: Option<String> = None;
    let path = if let Some(path) = task["deviceWorktreePath"].as_str() {
        path.to_owned()
    } else if let Some((milestone, ms_task)) = &milestone_binding
        && authorized_milestone_bg
    {
        let (wt_path, next_head, synth) = prepare_milestone_worktree(
            app,
            store,
            &normalized_root,
            repo,
            row,
            (milestone, ms_task),
            &expected_head,
        )
        .await?;
        expected_head = next_head;
        synthetic_base_override = synth;
        wt_path
    } else {
        let name = &row.task_id;
        let input = CreateManagedWorktreeInput {
            worktree_name: name.clone(),
            branch_name: Some(format!("nodal/{name}")),
            detached: false,
            base_ref: Some(expected_head.clone()),
            target_sha: None,
        };
        code_review_create_managed_worktree(
            app.clone(),
            project.to_owned(),
            input,
            Some(true),
            app.state(),
        )
        .await?
        .path
    };
    let identity = checkout_identity(app, root, repo, Path::new(&path)).await?;
    let actual = compute_workspace_fingerprint(&path).await;
    // P2 milestones lock and verify the exact 40-char HEAD OID via git2 (covering initial start,
    // retries, and inherited synthetic commits); P0 normal tasks keep the existing short-HEAD check.
    let head_matches = if milestone_binding.is_some() {
        let wt_path_buf = std::path::PathBuf::from(&path);
        tokio::task::spawn_blocking(move || super::handoff_git::read_full_head_commit(&wt_path_buf))
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|full_head| full_head == expected_head)
    } else {
        actual.head_commit.as_deref() == Some(expected_head.as_str())
    };
    if !head_matches
        || actual.issue.is_some()
        || actual.fingerprint == "unavailable"
        || if proof["checkout"].is_null() {
            !actual.dirty_files.is_empty()
        } else {
            proof["checkout"]["fingerprint"] != actual.fingerprint
        }
    {
        return Err("baseline".into());
    }
    store
        .bind_lead_with_base(
            repo,
            row,
            &path,
            &identity,
            synthetic_base_override.as_deref(),
        )
        .await
        .map_err(safe_store_error)
}

pub(in crate::commands::agent_orchestrator_mcp) async fn planning_checks(
    state: &McpInner,
    ctx: &OrchestratorContext,
    checks: Vec<String>,
) -> Result<Vec<String>, String> {
    let Some(id) = ctx
        .config
        .task_id
        .as_ref()
        .filter(|id| id.starts_with("lead-"))
    else {
        return Ok(checks);
    };
    let store = state.store.read().await.clone().ok_or(STALE)?;
    let row = store
        .lead_requests(&ctx.config.repo_key)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .find(|r| &r.task_id == id)
        .ok_or(STALE)?;
    if row.state != "planning"
        || row.run.is_none()
        || row.run != ctx.config.lead_run_id
        || ctx.config.background_task_revision != u64::try_from(row.task_revision).ok()
        || ctx.config.background_project_path.is_none()
    {
        return Err(STALE.into());
    }
    let task: Value = serde_json::from_str(&row.task).map_err(|_| STALE)?;
    if task["deviceWorktreePath"] != ctx.worktree_path
        || task["options"]["autonomy"] != json!(ctx.config.autonomy_level)
    {
        return Err(STALE.into());
    }
    // The model chooses steps. The ordered mandatory requirements belong to the user.
    Ok(task["acceptanceCriteria"]
        .as_str()
        .ok_or(STALE)?
        .lines()
        .map(str::to_owned)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_requires_the_reviewed_js_snapshot_and_correct_display() {
        let topic = "e5f2f615-9db4-40db-aed2-3c4b4b147f9b";
        // Same UTF-8 bytes and field order as JSON.stringify in lead-proposal.ts.
        let wire = r#"["e5f2f615-9db4-40db-aed2-3c4b4b147f9b",1,["turn"],{"head":"abc","fingerprint":"fp"},{"title":"首页","goal":"Login","scope":"Home","approach":"CSS","evidence":"File","checks":[{"id":"AC-01","condition":"Login","method":"Test"}],"risk":"none","delivery":"HTML","decisions":"yes","focus":"UX"}]"#;
        let data: Value = serde_json::from_str(wire).unwrap();
        let hash = sha(wire);
        let mut p = json!({"topic":topic,"revision":1,"sources":data[2],"baseline":data[3],"candidate":data[4],
            "digest":hash,"request":"author","reviewRequest":"reviewer","status":"passed",
            "review":{"request":"reviewer","verdict":"pass","issues":[],"evidence":"checked","digest":hash},
            "display":{"id":"display","digest":hash,"document":"doc"},
            "document":{"draft":false,"digest":"doc","path":format!("Nodal-Plans/{topic}/v001.md")}});
        assert!(validate(&p, Some("display"), &hash, Some("doc"), None).is_ok());
        assert!(validate(&p, Some("old"), &hash, Some("doc"), None).is_err());
        assert!(validate(&p, Some("display"), &hash, Some("other"), None).is_err());
        assert!(validate(&p, None, &hash, None, None).is_err());
        assert!(validate(&p, None, &hash, Some("doc"), None).is_ok());
        p.as_object_mut().unwrap().remove("document");
        assert!(validate(&p, None, &hash, None, None).unwrap().is_none());
        assert!(validate(&p, Some("display"), &hash, None, None).is_err());
        p["candidate"]["checks"][0]["method"] = json!("changed");
        assert!(validate(&p, None, &hash, None, None).is_err());
    }

    #[test]
    fn empty_task_has_a_reusable_base_without_committing_project_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        let repo = git2::Repository::init(&root).unwrap();
        repo.set_head("refs/heads/custom-initial-branch").unwrap();
        let path = root.to_str().unwrap();
        let base = empty_base(path).unwrap();
        assert_eq!(empty_base(path).unwrap(), base);
        assert!(repo.head().is_err());
        let name = format!("lead-{}", Uuid::new_v4());
        let tree = crate::code_view::github_git::create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: name.clone(),
                branch_name: Some(format!("nodal/{name}")),
                detached: false,
                base_ref: Some(base.clone()),
                target_sha: None,
            },
        )
        .unwrap();
        assert_eq!(
            super::super::super::fingerprint::compute_workspace_fingerprint_sync(&tree.path)
                .head_commit,
            Some(base.clone())
        );
        assert!(repo.head().is_err());
        assert_eq!(empty_base(path).unwrap(), base);
        repo.reference(
            "refs/heads/other",
            repo.revparse_single(&base).unwrap().id(),
            false,
            "test",
        )
        .unwrap();
        assert!(empty_base(path).is_err());
    }

    #[test]
    fn only_empty_placeholders_and_generated_documents_can_stay_behind() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("placeholder"), "").unwrap();
        assert!(isolated_input(root, "placeholder", true, false));
        assert!(!isolated_input(root, "placeholder", false, false));
        std::fs::write(root.join("placeholder"), "edited").unwrap();
        assert!(!isolated_input(root, "placeholder", true, false));
        assert!(isolated_input(root, "placeholder", true, true));
        assert!(!isolated_input(root, "placeholder", false, true));
        assert!(!isolated_input(root, ".", true, true));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("placeholder", root.join("link")).unwrap();
            assert!(!isolated_input(root, "link", true, true));
        }
        assert!(plan_file(&format!(
            "docs/Nodal-Plans/{}/draft-v001.md",
            Uuid::new_v4()
        )));
        assert!(!plan_file("docs/Nodal-Plans/user/notes.md"));
        assert!(!isolated_input(root, "missing", true, true));
    }

    #[test]
    fn staged_files_block_empty_task_baselines() {
        let temp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(temp.path()).unwrap();
        std::fs::write(temp.path().join("user.txt"), "pending").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("user.txt")).unwrap();
        index.write().unwrap();
        assert!(empty_base(temp.path().to_str().unwrap()).is_err());
        assert!(repo.head().is_err());
    }

    fn span_for(prompt: &str, needle: &str) -> EvidenceSpan {
        let start_byte = prompt.find(needle).unwrap();
        EvidenceSpan {
            start_byte,
            end_byte: start_byte + needle.len(),
        }
    }

    #[test]
    fn evidence_span_validates_utf8_boundaries_and_desktop_confirmation() {
        // CJK + emoji UTF-8 byte boundary verification
        let prompt = "🚀 请立即实现 CSV 导出功能";
        let valid_span = span_for(prompt, "请立即实现");
        assert!(validate_chat_prompt_and_evidence(prompt, &valid_span).is_ok());

        // Omitting evidence_span or desktop_confirmed on non-preview MUST be rejected
        assert!(validate_chat_authorization(prompt, None, false, Some(true), None, false).is_err());
        assert!(
            validate_chat_authorization(prompt, Some(&valid_span), false, None, None, false)
                .is_err()
        );
        assert!(
            validate_chat_authorization(prompt, Some(&valid_span), false, Some(false), None, false)
                .is_err()
        );
        // Preview is allowed without desktop_confirmed, provided evidence_span is valid
        assert!(
            validate_chat_authorization(prompt, Some(&valid_span), true, None, None, false).is_ok()
        );
        // Non-preview succeeds only with both valid span and desktop_confirmed == Some(true)
        assert!(
            validate_chat_authorization(prompt, Some(&valid_span), false, Some(true), None, false)
                .is_ok()
        );

        // Mid-emoji byte offset and out-of-bounds offset must fail
        assert!(
            validate_chat_prompt_and_evidence(
                prompt,
                &EvidenceSpan {
                    start_byte: 1,
                    end_byte: valid_span.end_byte,
                }
            )
            .is_err()
        );
        assert!(
            validate_chat_prompt_and_evidence(
                prompt,
                &EvidenceSpan {
                    start_byte: valid_span.start_byte,
                    end_byte: prompt.len() + 1,
                }
            )
            .is_err()
        );
    }

    #[test]
    fn evidence_span_rejects_quoted_fenced_and_readonly_prompts_but_allows_scoped_exclusions() {
        // Quoted Chinese inline instructions must be rejected as evidence
        let quoted = "同事说「开始实现并提交」，你觉得这个方案合理吗？";
        assert!(validate_chat_prompt_and_evidence(quoted, &span_for(quoted, "开始实现")).is_err());

        // Markdown blockquote & fenced code block must be rejected
        let fenced = "帮我分析下面日志：\n> 立即开始实现\n```\nexecute_reviewed\n```\n给个建议";
        assert!(
            validate_chat_prompt_and_evidence(fenced, &span_for(fenced, "立即开始实现")).is_err()
        );

        // Explicit global read-only and docs-save-only prompts must be rejected
        let ro_prompt = "先只分析不要修改代码，给我方案";
        assert!(
            validate_chat_prompt_and_evidence(ro_prompt, &span_for(ro_prompt, ro_prompt)).is_err()
        );
        let docs_prompt = "只保存到 docs，不要执行";
        assert!(
            validate_chat_prompt_and_evidence(docs_prompt, &span_for(docs_prompt, docs_prompt))
                .is_err()
        );

        // Local scoped exclusion with an explicit implementation command MUST NOT be misclassified as global read-only
        let scoped = "实现新的导出功能，不要修改登录页";
        assert!(
            validate_chat_prompt_and_evidence(scoped, &span_for(scoped, "实现新的导出功能"))
                .is_ok()
        );

        // English global read-only ("do not modify any files yet") MUST be blocked,
        // while scoped English exclusions ("do not modify login.ts") MUST NOT be blocked.
        let en_ro = "Analyze the architecture and do not modify any files yet";
        assert!(validate_chat_prompt_and_evidence(en_ro, &span_for(en_ro, en_ro)).is_err());
        let en_scoped = "Implement CSV export, do not modify login.ts";
        assert!(
            validate_chat_prompt_and_evidence(
                en_scoped,
                &span_for(en_scoped, "Implement CSV export")
            )
            .is_ok()
        );

        // Progress queries must match read-only query detector
        assert!(is_valid_progress_query("现在进展如何？"));
        assert!(is_valid_progress_query("为什么失败了？"));
        assert!(is_valid_progress_query("为什么还在等？"));
        assert!(is_valid_progress_query("why is it still waiting?"));
        assert!(!is_valid_progress_query(
            "为什么还在等，顺便把首页登录页也改了"
        ));
        assert!(!is_valid_progress_query("顺便把首页登录页也改了"));
    }

    #[test]
    fn validate_accepts_canonical_json_digest_for_cross_language_parity() {
        let topic = "e5f2f615-9db4-40db-aed2-3c4b4b147f9b";
        let data = json!([
            topic,
            1,
            ["turn"],
            {"head": "abc", "fingerprint": "fp"},
            {
                "title": "首页",
                "goal": "Login",
                "scope": "Home",
                "approach": "CSS",
                "evidence": "File",
                "checks": [{"id": "AC-01", "condition": "Login", "method": "Test"}],
                "risk": "none",
                "delivery": "HTML",
                "decisions": "yes",
                "focus": "UX"
            }
        ]);
        let canonical = canonical_json_string(&data);
        let hash = sha(canonical.as_bytes());
        let p = json!({
            "topic": topic,
            "revision": 1,
            "sources": data[2],
            "baseline": data[3],
            "candidate": data[4],
            "digest": hash,
            "request": "author",
            "reviewRequest": "reviewer",
            "status": "passed",
            "review": {"request": "reviewer", "verdict": "pass", "issues": [], "evidence": "checked", "digest": hash}
        });
        assert!(validate(&p, None, &hash, None, None).is_ok());
    }

    #[test]
    fn validate_binds_requirement_digest_checked_criteria_and_blocking_gaps() {
        let topic = "e5f2f615-9db4-40db-aed2-3c4b4b147f9b";
        let req_digest = "a".repeat(64);
        let data = json!([
            topic,
            1,
            ["turn"],
            {"head": "abc", "fingerprint": "fp"},
            {
                "title": "Export",
                "goal": "CSV export",
                "scope": "Only exporter",
                "approach": "Escape commas",
                "evidence": "exporter.ts",
                "checks": [{"id": "AC-01", "condition": "Quoted commas", "method": "Unit test"}],
                "risk": "Low",
                "delivery": "No commit",
                "decisions": "Keep API",
                "focus": "Quoting"
            },
            req_digest
        ]);
        let hash = sha(canonical_json_string(&data).as_bytes());
        let base_plan = json!({
            "schemaVersion": 2,
            "topic": topic,
            "revision": 1,
            "sources": data[2],
            "baseline": data[3],
            "candidate": data[4],
            "requirementDigest": req_digest,
            "digest": hash,
            "request": "author",
            "reviewRequest": "reviewer",
            "status": "passed",
            "review": {
                "request": "reviewer",
                "verdict": "pass",
                "issues": [],
                "evidence": "checked",
                "digest": hash,
                "checkedCriteria": [{ "id": "AC-01", "status": "pass" }]
            }
        });
        assert!(validate(&base_plan, None, &hash, None, Some(&req_digest)).is_ok());
        // Mismatched caller requirement_digest is rejected.
        assert!(validate(&base_plan, None, &hash, None, Some(&"b".repeat(64))).is_err());

        // Stripping requirementDigest on schemaVersion 2 cannot downgrade to legacy 5-tuple hash.
        let legacy_data = json!([topic, 1, data[2], data[3], data[4]]);
        let legacy_hash = sha(canonical_json_string(&legacy_data).as_bytes());
        let mut stripped = base_plan.clone();
        stripped
            .as_object_mut()
            .unwrap()
            .remove("requirementDigest");
        stripped["digest"] = json!(legacy_hash);
        stripped["review"]["digest"] = json!(legacy_hash);
        assert!(validate(&stripped, None, &legacy_hash, None, None).is_err());

        // Missing checkedCriteria on a requirement-bound proposal is rejected.
        let mut missing_checked = base_plan.clone();
        missing_checked["review"]
            .as_object_mut()
            .unwrap()
            .remove("checkedCriteria");
        assert!(validate(&missing_checked, None, &hash, None, Some(&req_digest)).is_err());

        // Extra unknown criterion ID in checkedCriteria is rejected.
        let mut extra_checked = base_plan.clone();
        extra_checked["review"]["checkedCriteria"] = json!([
            { "id": "AC-01", "status": "pass" },
            { "id": "AC-99", "status": "pass" }
        ]);
        assert!(validate(&extra_checked, None, &hash, None, Some(&req_digest)).is_err());

        // Blocking requirement gaps prevent approval even if review passed.
        let mut with_gaps = base_plan;
        with_gaps["blockingGaps"] = json!(["cross_engine_withheld"]);
        assert!(validate(&with_gaps, None, &hash, None, Some(&req_digest)).is_err());
    }
}
