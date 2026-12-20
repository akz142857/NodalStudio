//! Device-only receipts. Never infer an execution grant from a workspace record.
use crate::{LocalSnapshotStore, SnapshotStoreError as Error, pipeline_store::PipelinePlan};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

type Tx<'a> = Transaction<'a, Sqlite>;
type Result<T> = std::result::Result<T, Error>;

const PERMITS_VIEW_MARKER: &str = "worktree_identity";
const INTENT_COLUMN_MIGRATIONS: [(&str, &str); 6] = [
    (
        "request_id",
        "ALTER TABLE local_lead_intents ADD COLUMN request_id TEXT",
    ),
    (
        "level",
        "ALTER TABLE local_lead_intents ADD COLUMN level TEXT",
    ),
    (
        "policy_revision",
        "ALTER TABLE local_lead_intents ADD COLUMN policy_revision INTEGER",
    ),
    (
        "files_json",
        "ALTER TABLE local_lead_intents ADD COLUMN files_json TEXT",
    ),
    (
        "requirement_digest",
        "ALTER TABLE local_lead_intents ADD COLUMN requirement_digest TEXT",
    ),
    (
        "previous_proposal",
        "ALTER TABLE local_lead_intents ADD COLUMN previous_proposal TEXT",
    ),
];

#[allow(clippy::too_many_lines)]
pub(crate) async fn ensure_tables_in(tx: &mut Tx<'_>) -> Result<()> {
    sqlx::raw_sql("CREATE TABLE IF NOT EXISTS local_lead_views (
        ticket TEXT PRIMARY KEY, repo TEXT NOT NULL, proposal TEXT NOT NULL,
        proof TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS local_lead_requests (
        repo TEXT NOT NULL, topic TEXT NOT NULL, proposal TEXT NOT NULL, revision INTEGER NOT NULL,
        task_id TEXT NOT NULL, task_revision INTEGER NOT NULL, ticket TEXT UNIQUE NOT NULL,
        proof TEXT NOT NULL, snapshot TEXT NOT NULL, task TEXT NOT NULL,
        state TEXT NOT NULL, run TEXT, owner TEXT, plan TEXT, version INTEGER, identity TEXT,
        PRIMARY KEY(repo,proposal), UNIQUE(repo,topic,revision), UNIQUE(repo,task_id,task_revision));
    CREATE UNIQUE INDEX IF NOT EXISTS local_lead_topic ON local_lead_requests(repo,topic)
        WHERE state <> 'replaced';
    CREATE TABLE IF NOT EXISTS local_lead_idempotency (
        repo TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(repo, request_id)
    );
    CREATE TABLE IF NOT EXISTS local_lead_intents (
        id TEXT PRIMARY KEY NOT NULL,
        repo TEXT NOT NULL,
        topic TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        proposal_id TEXT,
        state TEXT NOT NULL CHECK(state IN (
            'drafting', 'awaiting_confirmation', 'confirmed', 'superseded', 'cancelled', 'failed'
        )),
        confirmation_reasons_json TEXT NOT NULL DEFAULT '[]',
        evidence_start_byte INTEGER,
        evidence_end_byte INTEGER,
        collaboration_json TEXT,
        budget INTEGER,
        standalone INTEGER NOT NULL DEFAULT 0,
        request_id TEXT,
        level TEXT,
        policy_revision INTEGER,
        files_json TEXT,
        requirement_digest TEXT,
        previous_proposal TEXT,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_local_lead_intents_topic
        ON local_lead_intents(repo, topic, updated_at DESC);
    CREATE TABLE IF NOT EXISTS local_requirement_snapshots (
        id TEXT PRIMARY KEY NOT NULL,
        repo_key TEXT NOT NULL,
        repository_id TEXT,
        topic TEXT NOT NULL,
        revision INTEGER NOT NULL,
        source_ids_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        UNIQUE(repo_key, topic, revision)
    );
    DROP VIEW IF EXISTS local_lead_permits;
    CREATE VIEW local_lead_permits AS
        SELECT l.repo, l.task_id, l.plan, l.version
        FROM local_lead_requests l
        JOIN workspace_records w
          ON w.scope_key=l.repo AND w.entity_type='agent_task' AND w.record_key=l.task_id
          AND w.workspace_id='personal' AND w.deleted_at IS NULL AND w.status='open'
        JOIN local_pipeline_plans p
          ON p.plan_id=l.plan AND p.plan_version=l.version
          AND p.repo_key=l.repo AND p.task_id=l.task_id
        WHERE l.state='queued'
          AND json_valid(w.payload_json)
          AND json_valid(p.execution_json)
          AND p.worktree_identity=l.identity
          AND COALESCE(json_extract(p.execution_json,'$.turnV2.leadRunId'), json_extract(p.execution_json,'$.turn.leadRunId'))=l.run
          AND json_extract(p.execution_json,'$.taskRevision')=l.task_revision
          AND json_extract(w.payload_json,'$.revision')=l.task_revision
          AND json_extract(w.payload_json,'$.goal')=json_extract(l.task,'$.goal')
          AND json_extract(w.payload_json,'$.acceptanceCriteria')=json_extract(l.task,'$.acceptanceCriteria')
          AND json_extract(w.payload_json,'$.deviceWorktreePath')=json_extract(l.task,'$.deviceWorktreePath')
          AND json_extract(w.payload_json,'$.options.priority') IS json_extract(l.task,'$.options.priority')
          AND json_extract(w.payload_json,'$.options.autonomy') IS json_extract(l.task,'$.options.autonomy')
          AND json_extract(w.payload_json,'$.options.confirmEach') IS json_extract(l.task,'$.options.confirmEach')
          AND json_extract(w.payload_json,'$.options.autonomousRecovery') IS json_extract(l.task,'$.options.autonomousRecovery')
          AND json_extract(w.payload_json,'$.options.onlineDependencies') IS json_extract(l.task,'$.options.onlineDependencies')
          AND json_extract(w.payload_json,'$.options.crossEngineRecovery') IS json_extract(l.task,'$.options.crossEngineRecovery')
          AND json_extract(w.payload_json,'$.options.budget') IS json_extract(l.task,'$.options.budget')
          AND json_extract(w.payload_json,'$.options.collaboration.developer.engine') IS json_extract(l.task,'$.options.collaboration.developer.engine')
          AND json_extract(w.payload_json,'$.options.collaboration.developer.model') IS json_extract(l.task,'$.options.collaboration.developer.model')
          AND json_extract(w.payload_json,'$.options.collaboration.reviewer.engine') IS json_extract(l.task,'$.options.collaboration.reviewer.engine')
          AND json_extract(w.payload_json,'$.options.collaboration.reviewer.model') IS json_extract(l.task,'$.options.collaboration.reviewer.model')
          AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=l.repo),0)
            =json_extract(l.proof,'$.policy');").execute(&mut **tx).await?;
    for (col, alter_sql) in INTENT_COLUMN_MIGRATIONS {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_lead_intents') WHERE name=?)",
        )
        .bind(col)
        .fetch_one(&mut **tx)
        .await?;
        if !exists {
            sqlx::raw_sql(alter_sql).execute(&mut **tx).await?;
        }
    }
    let view_sql: Option<String> = sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type='view' AND name='local_lead_permits'",
    )
    .fetch_optional(&mut **tx)
    .await?;
    if !view_sql
        .as_deref()
        .is_some_and(|sql| sql.contains(PERMITS_VIEW_MARKER))
    {
        return Err(Error::OrchestratorConflict(
            "Failed to verify upgraded local_lead_permits view definition.".into(),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadIntentRecord {
    pub id: String,
    pub repo: String,
    pub topic: String,
    pub turn_id: String,
    pub proposal_id: Option<String>,
    pub state: String,
    pub confirmation_reasons_json: String,
    pub evidence_start_byte: Option<i64>,
    pub evidence_end_byte: Option<i64>,
    pub collaboration_json: Option<String>,
    pub budget: Option<i64>,
    pub standalone: bool,
    pub request_id: Option<String>,
    pub level: Option<String>,
    pub policy_revision: Option<i64>,
    pub files_json: Option<String>,
    pub requirement_digest: Option<String>,
    pub previous_proposal: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RequirementSnapshotRecord {
    pub id: String,
    pub repo_key: String,
    pub repository_id: Option<String>,
    pub topic: String,
    pub revision: i64,
    pub source_ids_json: String,
    pub payload_json: String,
    pub digest: String,
    pub schema_version: i64,
    pub created_at: i64,
}

#[derive(sqlx::FromRow, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LeadRequest {
    pub topic: String,
    pub proposal: String,
    pub revision: i64,
    pub task_id: String,
    pub task_revision: i64,
    pub state: String,
    pub plan: Option<String>,
    pub version: Option<i64>,
    #[serde(skip)]
    pub task: String,
    #[serde(skip)]
    pub proof: String,
    #[serde(skip)]
    pub run: Option<String>,
    #[serde(skip)]
    pub owner: Option<String>,
}

pub struct Confirmation<'a> {
    pub repo: &'a str,
    pub scope: &'a str,
    pub proposal: &'a str,
    pub snapshot: &'a str,
    pub proof: &'a str,
    pub ticket: Option<&'a str>,
    pub request_id: Option<&'a str>,
    pub request_hash: Option<&'a str>,
    pub intent_id: Option<&'a str>,
}

fn changed() -> Error {
    Error::OrchestratorConflict("lead_changed".into())
}
fn require(value: bool) -> Result<()> {
    if value { Ok(()) } else { Err(changed()) }
}

fn task_for(repo: &str, plan: &Value, proof: &Value, old: Option<&LeadRequest>) -> Result<Value> {
    let body = &plan["candidate"];
    let mut checks = Vec::new();
    for check in body["checks"].as_array().ok_or_else(changed)? {
        let field = |key: &str| {
            check[key]
                .as_str()
                .unwrap_or_default()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        checks.push(format!(
            "[{}] {} — {}",
            field("id"),
            field("condition"),
            field("method")
        ));
    }
    require(!checks.is_empty())?;
    let now = Utc::now().to_rfc3339();
    let prior: Value = serde_json::from_str(old.map_or("null", |o| o.task.as_str()))?;
    let id = old.map_or_else(|| format!("lead-{}", Uuid::new_v4()), |o| o.task_id.clone());
    let goal = format!(
        "{}\n\nApproved scope: {}\nApproach: {}\nEvidence: {}\nRisk: {}\nDelivery constraints: {}\nDecisions: {}",
        body["goal"].as_str().ok_or_else(changed)?,
        body["scope"],
        body["approach"],
        body["evidence"],
        body["risk"],
        body["delivery"],
        body["decisions"]
    );
    let goal = if proof["standalone"] == true {
        format!(
            "Standalone site. Only create files in this new empty task worktree. Preserve the original directory and do not import its files.\n\n{goal}"
        )
    } else {
        goal
    };
    let level = &proof["level"];
    let base = plan["baseline"]["head"]
        .as_str()
        .or_else(|| proof["emptyBase"].as_str())
        .ok_or_else(changed)?;
    let mut options = json!({
        "priority": 0,
        "autonomy": level,
        "confirmEach": level == "L1",
        "autonomousRecovery": level == "L4",
        "onlineDependencies": proof["online"],
        "crossEngineRecovery": proof["cross"]
    });
    if let Some(budget) = proof["budget"].as_u64() {
        require(budget <= 4)?;
        options["budget"] = json!(budget);
    }
    if !proof["collaboration"].is_null() {
        require(proof["collaboration"].is_object())?;
        options["collaboration"] = proof["collaboration"].clone();
    }
    Ok(
        json!({"id":id,"repoKey":repo,"title":body["title"],"goal":goal,"acceptanceCriteria":checks.join("\n"),
        "stage":"plan","revision":old.map_or(1,|o|o.task_revision+1),
        "deviceWorktreePath":prior["deviceWorktreePath"],"baseCommit":base,"targetCommit":null,
        "isWorktreeSnapshot":false,"diffFingerprint":null,"contextPaths":[],
        "createdAt":prior["createdAt"].as_str().unwrap_or(&now),"updatedAt":now,
        "options":options}),
    )
}

async fn persist_task(tx: &mut Tx<'_>, task: &Value, insert: bool) -> Result<()> {
    let sql = if insert {
        "INSERT INTO workspace_records(id,entity_type,scope_key,record_key,payload_json,created_at,updated_at)
        VALUES(?1,'agent_task',?2,?3,?4,?5,?5)"
    } else {
        "UPDATE workspace_records SET payload_json=?4,updated_at=?5,version=version+1
        WHERE entity_type='agent_task' AND scope_key=?2 AND record_key=?3 AND workspace_id='personal'
          AND deleted_at IS NULL AND status='open' AND ?1 IS NOT NULL"
    };
    require(
        sqlx::query(sql)
            .bind(Uuid::new_v4().to_string())
            .bind(task["repoKey"].as_str())
            .bind(task["id"].as_str())
            .bind(task.to_string())
            .bind(Utc::now().to_rfc3339())
            .execute(&mut **tx)
            .await?
            .rows_affected()
            == 1,
    )
}

// A chat confirmation must reference the completed turn that requested this
// plan or explicitly reused it. Check again when consuming the ticket.
async fn validate_chat(
    tx: &mut Tx<'_>,
    repo: &str,
    scope: &str,
    topic: &str,
    p: &Value,
    terms: &Value,
) -> Result<()> {
    let standalone = terms["standalone"] == true;
    if terms["chat"].is_null() {
        return require(!standalone);
    }
    let chat = terms["chat"].as_str().ok_or_else(changed)?;
    let payload: Option<String> = sqlx::query_scalar(
        "SELECT payload_json FROM workspace_records WHERE scope_key=? AND record_key=?
         AND entity_type='agent_discussion' AND workspace_id='personal' AND visibility='personal'
         AND deleted_at IS NULL",
    )
    .bind(scope)
    .bind(chat)
    .fetch_optional(&mut **tx)
    .await?;
    let turn: Value = serde_json::from_str(payload.as_deref().ok_or_else(changed)?)?;
    let last_source = p["sources"]
        .as_array()
        .and_then(|s| s.last())
        .and_then(Value::as_str);
    let milestone_linked = if turn["topic"] != topic && !standalone {
        if let Some(turn_topic) = turn["topic"].as_str() {
            crate::milestones::verify_milestone_parent_chat_link_in(
                tx, repo, topic, turn_topic, chat, terms,
            )
            .await?
        } else {
            false
        }
    } else {
        false
    };
    require(
        (turn["topic"] == topic || milestone_linked)
            && turn["status"] == "done"
            && (turn["standalone"] == true) == standalone
            && (milestone_linked
                || if turn["reuses"].is_null() {
                    last_source == Some(chat)
                } else {
                    !standalone && turn["reuses"] == p["id"]
                }),
    )?;
    if standalone {
        require(
            p["baseline"]["head"].is_null()
                && terms["emptyBase"].is_string()
                && turn["originalTopic"] == topic
                && terms["previous"].is_null()
                && terms["online"] == false
                && terms["cross"] == false,
        )?;
    }
    Ok(())
}

async fn replaceable_task(
    tx: &mut Tx<'_>,
    repo: &str,
    topic: &str,
    rev: i64,
    previous: &Value,
) -> Result<Option<LeadRequest>> {
    let old = sqlx::query_as::<_, LeadRequest>(
        "SELECT * FROM local_lead_requests WHERE repo=? AND topic=? AND state!='replaced'",
    )
    .bind(repo)
    .bind(topic)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(o) = &old {
        require(
            o.state == "frozen"
                && o.revision < rev
                && previous.as_str() == Some(o.proposal.as_str()),
        )?;
        let busy:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM local_pipeline_runs r
                JOIN local_pipeline_plans q USING(plan_id,plan_version) WHERE q.repo_key=? AND q.task_id=?
                AND (r.state IN ('claimed','running') OR (r.state='interrupted' AND r.recovered_at_ms IS NULL)))")
                .bind(repo).bind(&o.task_id).fetch_one(&mut **tx).await?;
        require(!busy)?;
        let current: Option<String> = sqlx::query_scalar(
                "SELECT payload_json FROM workspace_records WHERE entity_type='agent_task'
                 AND workspace_id='personal' AND scope_key=? AND record_key=? AND deleted_at IS NULL AND status='open'")
                .bind(repo).bind(&o.task_id).fetch_optional(&mut **tx).await?;
        let actual: Value = serde_json::from_str(current.as_deref().ok_or_else(changed)?)?;
        let original: Value = serde_json::from_str(&o.task)?;
        require(
            [
                "revision",
                "goal",
                "acceptanceCriteria",
                "deviceWorktreePath",
                "options",
            ]
            .iter()
            .all(|key| actual[key] == original[key]),
        )?;
    } else {
        require(previous.is_null())?;
    }
    Ok(old)
}

struct IntentCheck<'a> {
    repo: &'a str,
    topic: &'a str,
    proposal: &'a str,
    chat_turn_id: &'a str,
    intent_id: Option<&'a str>,
    request_id: Option<&'a str>,
    terms: &'a Value,
}

async fn verify_active_intent(tx: &mut Tx<'_>, check: &IntentCheck<'_>) -> Result<Option<String>> {
    let revoked: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM local_lead_intents
         WHERE repo=? AND topic=? AND turn_id=? AND state IN ('cancelled', 'superseded'))",
    )
    .bind(check.repo)
    .bind(check.topic)
    .bind(check.chat_turn_id)
    .fetch_one(&mut **tx)
    .await?;
    require(!revoked)?;

    let requires_intent = check.intent_id.is_some()
        || check.terms["intentId"].is_string()
        || check.terms["desktopConfirmed"] == true;
    if !requires_intent {
        return Ok(None);
    }

    let active_id = check
        .intent_id
        .or_else(|| check.terms["intentId"].as_str())
        .ok_or_else(changed)?;
    let row: LeadIntentRecord =
        sqlx::query_as("SELECT * FROM local_lead_intents WHERE repo=? AND id=?")
            .bind(check.repo)
            .bind(active_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(changed)?;

    let stored_collab: Option<Value> = row
        .collaboration_json
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?;
    let term_collab = check.terms.get("collaboration").filter(|v| !v.is_null());
    let span_start = check.terms["evidenceSpan"]["startByte"].as_i64();
    let span_end = check.terms["evidenceSpan"]["endByte"].as_i64();

    require(
        row.state == "awaiting_confirmation"
            && row.topic == check.topic
            && row.turn_id == check.chat_turn_id
            && row.proposal_id.as_deref() == Some(check.proposal)
            && row.standalone == (check.terms["standalone"] == true)
            && row.budget == check.terms["budget"].as_i64()
            && stored_collab.as_ref() == term_collab
            && row.evidence_start_byte.is_some()
            && row.evidence_end_byte.is_some()
            && row.evidence_start_byte == span_start
            && row.evidence_end_byte == span_end
            && row.previous_proposal.as_deref() == check.terms["previous"].as_str(),
    )?;
    if row.request_id.is_some() || check.request_id.is_some() {
        require(row.request_id.as_deref() == check.request_id)?;
    }
    if let Some(level) = row.level.as_deref() {
        require(check.terms["level"].as_str() == Some(level))?;
    }
    if let Some(policy_rev) = row.policy_revision {
        require(check.terms["policy"].as_i64() == Some(policy_rev))?;
    }
    if row.requirement_digest.is_some() || check.terms["requirementDigest"].is_string() {
        require(row.requirement_digest.as_deref() == check.terms["requirementDigest"].as_str())?;
    }
    Ok(Some(row.id))
}

impl LocalSnapshotStore {
    /// # Errors
    /// Returns a storage error when the receipts cannot be read.
    pub async fn lead_requests(&self, repo: &str) -> Result<Vec<LeadRequest>> {
        Ok(
            sqlx::query_as("SELECT * FROM local_lead_requests WHERE repo=? AND state!='replaced'")
                .bind(repo)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    /// Register the displayed terms or atomically consume their ticket and reserve the task.
    /// # Errors
    /// Rejects stale evidence, concurrent edits and changed terms.
    #[allow(clippy::too_many_lines)]
    pub async fn authorize_lead(&self, input: Confirmation<'_>) -> Result<String> {
        let Confirmation {
            repo,
            scope,
            proposal,
            snapshot,
            proof,
            ticket,
            request_id,
            request_hash,
            intent_id,
        } = input;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let p: Value = serde_json::from_str(snapshot)?;
        let terms: Value = serde_json::from_str(proof)?;
        let topic = p["topic"].as_str().ok_or_else(changed)?;
        let rev = p["revision"].as_i64().ok_or_else(changed)?;
        if ticket.is_some()
            && let (Some(req_id), Some(req_hash)) = (request_id, request_hash)
            && let Some((saved_hash, saved_response)) = sqlx::query_as::<_, (String, String)>(
                "SELECT request_hash, response_json FROM local_lead_idempotency WHERE repo=? AND request_id=?",
            )
            .bind(repo)
            .bind(req_id)
            .fetch_optional(&mut *tx)
            .await?
        {
            if saved_hash != req_hash {
                return Err(Error::OrchestratorConflict(
                    "idempotency_conflict::Request ID already used with different terms.".into(),
                ));
            }
            let cached: Value = serde_json::from_str(&saved_response)?;
            let task_id = cached["taskId"].as_str().ok_or_else(changed)?.to_owned();
            tx.commit().await?;
            return Ok(task_id);
        }
        if let Some(ticket)=ticket && let Some(task)=sqlx::query_scalar::<_,String>(
            "SELECT task_id FROM local_lead_requests WHERE repo=? AND proposal=? AND ticket=? AND proof=?")
            .bind(repo).bind(proposal).bind(ticket).bind(proof).fetch_optional(&mut *tx).await? {
            return Ok(task);
        }
        let milestone_parent_topic =
            crate::milestones::verified_milestone_parent_topic_in(&mut tx, repo, topic, &terms)
                .await?;
        let source_topic = milestone_parent_topic.as_deref().unwrap_or(topic);
        let is_milestone_child = milestone_parent_topic.is_some();
        // Only the exact live user turn requesting unchanged execution may
        // follow a reviewed snapshot. Any other message invalidates it.
        let valid:bool=sqlx::query_scalar("SELECT EXISTS(
            SELECT 1 FROM workspace_records w WHERE entity_type='agent_proposal' AND scope_key=?1
            AND workspace_id='personal' AND visibility='personal' AND deleted_at IS NULL AND record_key=?2 AND payload_json=?3
            AND NOT EXISTS (SELECT 1 FROM workspace_records n WHERE n.entity_type='agent_proposal'
              AND n.scope_key=?1 AND n.workspace_id='personal' AND n.deleted_at IS NULL AND n.record_key<>?2
              AND json_extract(n.payload_json,'$.topic')=?4 AND json_extract(n.payload_json,'$.revision')>=?5)
            AND (?10 OR (SELECT count(*) FROM workspace_records d WHERE d.scope_key=?1 AND d.entity_type='agent_discussion'
              AND d.workspace_id='personal' AND d.deleted_at IS NULL AND json_extract(d.payload_json,'$.topic')=?9
              AND json_extract(d.payload_json,'$.status')<>'stopped'
              AND NOT (json_extract(d.payload_json,'$.turnKind') IS 'progress_query'
                AND json_extract(d.payload_json,'$.status') IS 'done'
                AND json_extract(d.payload_json,'$.reuses') IS NULL)
              AND NOT (d.record_key IS ?8 AND json_extract(d.payload_json,'$.reuses') IS ?2
                AND json_extract(d.payload_json,'$.status') IS 'done'))=json_array_length(?3,'$.sources'))
            AND NOT EXISTS(SELECT 1 FROM json_each(?3,'$.sources') s WHERE NOT EXISTS (
              SELECT 1 FROM workspace_records d WHERE d.scope_key=?1 AND d.entity_type='agent_discussion'
              AND d.workspace_id='personal' AND d.deleted_at IS NULL AND d.record_key=s.value
              AND json_extract(d.payload_json,'$.topic')=?9 AND json_extract(d.payload_json,'$.status')<>'stopped'))
            AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=?6),0)=?7)")
            .bind(scope).bind(proposal).bind(snapshot).bind(topic).bind(rev).bind(repo).bind(terms["policy"].as_i64()).bind(terms["chat"].as_str()).bind(source_topic).bind(is_milestone_child)
            .fetch_one(&mut *tx).await?;
        require(valid && p["id"] == proposal && p["status"] == "passed")?;
        validate_chat(&mut tx, repo, scope, topic, &p, &terms).await?;
        let verified_intent_id = if let Some(chat_turn_id) = terms["chat"].as_str() {
            verify_active_intent(
                &mut tx,
                &IntentCheck {
                    repo,
                    topic: source_topic,
                    proposal,
                    chat_turn_id,
                    intent_id,
                    request_id,
                    terms: &terms,
                },
            )
            .await?
        } else {
            None
        };
        let old = replaceable_task(&mut tx, repo, topic, rev, &terms["previous"]).await?;
        let now = Utc::now().timestamp();
        let Some(ticket) = ticket else {
            let id = Uuid::new_v4().to_string();
            sqlx::query("DELETE FROM local_lead_views WHERE expires<=?")
                .bind(now)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO local_lead_views VALUES(?,?,?,?,?)")
                .bind(&id)
                .bind(repo)
                .bind(proposal)
                .bind(proof)
                .bind(now + 600)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Ok(id);
        };
        require(sqlx::query("DELETE FROM local_lead_views WHERE ticket=? AND repo=? AND proposal=? AND proof=? AND expires>?")
            .bind(ticket).bind(repo).bind(proposal).bind(proof).bind(now).execute(&mut *tx).await?.rows_affected()==1)?;
        let task = task_for(repo, &p, &terms, old.as_ref())?;
        if let Some(o) = &old {
            sqlx::query("UPDATE local_pipeline_runs SET state='cancelled',decision_id=NULL,updated_at_ms=?
                WHERE (plan_id,plan_version) IN (SELECT plan_id,plan_version FROM local_pipeline_plans WHERE repo_key=? AND task_id=?)
                AND state IN ('queued','awaiting_approval')").bind(now*1000).bind(repo).bind(&o.task_id).execute(&mut *tx).await?;
            sqlx::query(
                "UPDATE local_lead_requests SET state='replaced' WHERE repo=? AND proposal=?",
            )
            .bind(repo)
            .bind(&o.proposal)
            .execute(&mut *tx)
            .await?;
        }
        persist_task(&mut tx, &task, old.is_none()).await?;
        let task_id = task["id"].as_str().ok_or_else(changed)?.to_owned();
        sqlx::query("INSERT INTO local_lead_requests(repo,topic,proposal,revision,task_id,task_revision,ticket,proof,snapshot,task,state)
            VALUES(?,?,?,?,?,?,?,?,?,?,'pending')").bind(repo).bind(topic).bind(proposal).bind(rev).bind(&task_id)
            .bind(task["revision"].as_i64()).bind(ticket).bind(proof).bind(snapshot).bind(task.to_string()).execute(&mut *tx).await?;
        let now_ms = Utc::now().timestamp_millis();
        let predecessor_task_id = old.as_ref().map(|o| o.task_id.as_str());
        let milestone_id_opt = terms["milestoneId"].as_str();
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            repo,
            Some(&task_id),
            None,
            Some(source_topic),
            milestone_id_opt,
            predecessor_task_id,
            now_ms,
        )
        .await?;
        let auth_summary = json!({
            "taskId": task_id,
            "proposalId": proposal,
            "topic": source_topic,
            "milestoneId": milestone_id_opt,
            "replacedTaskId": predecessor_task_id,
        })
        .to_string();
        let auth_digest = crate::lead_follow_up::sha256_hex(&format!(
            "lead_authorized|{repo}|{proposal}|{task_id}|{rev}"
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "lead_request",
                object_id: &task_id,
                revision: rev,
                trigger_kind: "lead_authorized",
                priority: crate::lead_follow_up::OutboxPriority::Routine,
                evidence_digest: &auth_digest,
                scope_json: "{}",
                summary_json: &auth_summary,
                root_requirement_id: Some(&root_id),
                milestone_id: milestone_id_opt,
                topic: Some(source_topic),
                task_id: Some(&task_id),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        if let Some(active_id) = verified_intent_id.as_deref() {
            require(
                sqlx::query(
                    "UPDATE local_lead_intents SET state='confirmed', proposal_id=?1, updated_at=?2
                     WHERE repo=?3 AND id=?4 AND state='awaiting_confirmation'",
                )
                .bind(proposal)
                .bind(now)
                .bind(repo)
                .bind(active_id)
                .execute(&mut *tx)
                .await?
                .rows_affected()
                    == 1,
            )?;
        } else if let Some(chat_turn_id) = terms["chat"].as_str() {
            sqlx::query(
                "UPDATE local_lead_intents SET state='confirmed', proposal_id=?1, updated_at=?2
                 WHERE repo=?3 AND topic=?4 AND turn_id=?5 AND state IN ('drafting', 'awaiting_confirmation')",
            )
            .bind(proposal)
            .bind(now)
            .bind(repo)
            .bind(topic)
            .bind(chat_turn_id)
            .execute(&mut *tx)
            .await?;
        }
        if let (Some(req_id), Some(req_hash)) = (request_id, request_hash) {
            let response_json = json!({ "taskId": task_id }).to_string();
            sqlx::query(
                "INSERT INTO local_lead_idempotency(repo, request_id, request_hash, response_json, created_at)
                 VALUES(?, ?, ?, ?, ?)",
            )
            .bind(repo)
            .bind(req_id)
            .bind(req_hash)
            .bind(&response_json)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(task_id)
    }

    /// # Errors
    /// A single renderer owns each planning attempt. Only explicit retries take over after a restart.
    pub async fn claim_lead(
        &self,
        repo: &str,
        id: &str,
        owner: &str,
        retry: bool,
    ) -> Result<LeadRequest> {
        let run = Uuid::new_v4().to_string();
        let sql = format!(
            "UPDATE local_lead_requests SET state='planning',run=?1,owner=?2
             WHERE repo=?3 AND proposal=?4 AND (state='pending' OR (?5 AND (state='blocked' OR (state IN ('planning','waiting') AND owner<>?2))))
               AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=?3),0)=json_extract(proof,'$.policy')
               AND {}
             RETURNING *",
            crate::milestones::MILESTONE_LEAD_READY_GATE_SQL
        );
        sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(run)
            .bind(owner)
            .bind(repo)
            .bind(id)
            .bind(retry)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(changed)
    }

    /// # Errors
    /// Rejects a retired lease or a changed task binding.
    pub async fn bind_lead(
        &self,
        repo: &str,
        request: &LeadRequest,
        path: &str,
        identity: &str,
    ) -> Result<Value> {
        self.bind_lead_with_base(repo, request, path, identity, None)
            .await
    }

    /// Binds a claimed Lead request to its materialized managed worktree and optionally
    /// updates `baseCommit` to the verified synthetic baseline commit OID (for milestone
    /// downstream tasks inheriting upstream artifacts).
    ///
    /// # Errors
    /// Rejects a retired lease or a changed task binding.
    pub async fn bind_lead_with_base(
        &self,
        repo: &str,
        request: &LeadRequest,
        path: &str,
        identity: &str,
        base_commit_override: Option<&str>,
    ) -> Result<Value> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut task: Value = serde_json::from_str(&request.task)?;
        let old = &task["deviceWorktreePath"];
        require(old.is_null() || old == path)?;
        task["deviceWorktreePath"] = json!(path);
        if let Some(base) = base_commit_override
            && !base.trim().is_empty()
        {
            task["baseCommit"] = json!(base.trim());
        }
        require(sqlx::query("UPDATE local_lead_requests SET task=?,identity=?
            WHERE repo=? AND proposal=? AND state='planning' AND run=? AND (identity IS NULL OR identity=?)
            AND EXISTS (SELECT 1 FROM workspace_records w WHERE w.entity_type='agent_task'
              AND w.scope_key=repo AND w.record_key=task_id AND w.workspace_id='personal' AND w.payload_json=task)")
            .bind(task.to_string()).bind(identity).bind(repo).bind(&request.proposal).bind(&request.run)
            .bind(identity).execute(&mut *tx).await?.rows_affected()==1)?;
        persist_task(&mut tx, &task, false).await?;
        tx.commit().await?;
        Ok(task)
    }

    /// # Errors
    /// A successful submission already transitioned to queued in the enqueue transaction.
    pub async fn finish_lead(&self, repo: &str, id: &str, run: &str, waiting: bool) -> Result<()> {
        sqlx::query("UPDATE local_lead_requests SET state=? WHERE repo=? AND proposal=? AND run=? AND state='planning'")
            .bind(if waiting {"waiting"}else{"blocked"}).bind(repo).bind(id).bind(run).execute(&self.pool).await?;
        Ok(())
    }

    /// # Errors
    /// Freezing serializes with enqueue, claim and process start. Running processes drain.
    pub async fn freeze_lead(&self, repo: &str, id: &str) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let task: String = sqlx::query_scalar(
            "UPDATE local_lead_requests SET state='frozen'
            WHERE repo=? AND proposal=? AND state<>'replaced' RETURNING task_id",
        )
        .bind(repo)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(changed)?;
        sqlx::query("UPDATE local_pipeline_plans SET paused=1 WHERE repo_key=? AND task_id=?")
            .bind(repo)
            .bind(&task)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE local_pipeline_runs SET state='queued',lease_token=NULL,lease_until_ms=NULL
             WHERE state='claimed' AND (plan_id,plan_version) IN
             (SELECT plan_id,plan_version FROM local_pipeline_plans WHERE repo_key=? AND task_id=?)")
            .bind(repo).bind(&task).execute(&mut *tx).await?;
        let now_ms = Utc::now().timestamp_millis();
        crate::milestones::invalidate_milestone_downstream_in(
            &mut tx,
            repo,
            &task,
            "upstream_task_frozen",
            now_ms,
        )
        .await?;
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            repo,
            Some(&task),
            None,
            None,
            None,
            None,
            now_ms,
        )
        .await?;
        let freeze_summary = json!({ "proposalId": id, "taskId": task }).to_string();
        let freeze_digest =
            crate::lead_follow_up::sha256_hex(&format!("lead_frozen|{repo}|{id}|{task}|{now_ms}"));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: &task,
                revision: now_ms,
                trigger_kind: "task_frozen",
                priority: crate::lead_follow_up::OutboxPriority::Critical,
                evidence_digest: &freeze_digest,
                scope_json: "{}",
                summary_json: &freeze_summary,
                root_requirement_id: Some(&root_id),
                milestone_id: None,
                topic: None,
                task_id: Some(&task),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }
    /// Checks a durable request ID idempotency entry.
    /// Returns `Ok(Some(response_json))` if the exact same `(repo, request_id, request_hash)` already succeeded,
    /// `Err(OrchestratorConflict)` if the same `request_id` was submitted with a different payload hash,
    /// or `Ok(None)` if this request ID has not been committed yet.
    ///
    /// # Errors
    /// Rejects reused request IDs with mismatched payloads or storage failures.
    pub async fn lookup_lead_idempotency(
        &self,
        repo: &str,
        request_id: &str,
        request_hash: &str,
    ) -> Result<Option<String>> {
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT request_hash, response_json FROM local_lead_idempotency WHERE repo=? AND request_id=?",
        )
        .bind(repo)
        .bind(request_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((saved_hash, saved_response)) = existing else {
            return Ok(None);
        };
        if saved_hash != request_hash {
            return Err(Error::OrchestratorConflict(
                "idempotency_conflict::Request ID already used with different terms.".into(),
            ));
        }
        Ok(Some(saved_response))
    }

    /// Records a committed idempotent Lead action response.
    ///
    /// # Errors
    /// Rejects conflicting writes for the same `(repo, request_id)`.
    pub async fn record_lead_idempotency(
        &self,
        repo: &str,
        request_id: &str,
        request_hash: &str,
        response_json: &str,
    ) -> Result<String> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some((saved_hash, saved_response)) = sqlx::query_as::<_, (String, String)>(
            "SELECT request_hash, response_json FROM local_lead_idempotency WHERE repo=? AND request_id=?",
        )
        .bind(repo)
        .bind(request_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            if saved_hash != request_hash {
                return Err(Error::OrchestratorConflict(
                    "idempotency_conflict::Request ID already used with different terms.".into(),
                ));
            }
            tx.commit().await?;
            return Ok(saved_response);
        }
        sqlx::query(
            "INSERT INTO local_lead_idempotency(repo, request_id, request_hash, response_json, created_at)
             VALUES(?, ?, ?, ?, ?)",
        )
        .bind(repo)
        .bind(request_id)
        .bind(request_hash)
        .bind(response_json)
        .bind(Utc::now().timestamp())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(response_json.to_owned())
    }

    /// Saves or advances a native Lead execution intent record.
    ///
    /// # Errors
    /// Returns a storage error if persistence fails.
    pub async fn upsert_lead_intent(&self, intent: &LeadIntentRecord) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if matches!(intent.state.as_str(), "drafting" | "awaiting_confirmation") {
            sqlx::query(
                "UPDATE local_lead_intents SET state='superseded', updated_at=?1
                 WHERE repo=?2 AND topic=?3 AND id<>?4
                   AND state IN ('drafting', 'awaiting_confirmation')",
            )
            .bind(intent.updated_at)
            .bind(&intent.repo)
            .bind(&intent.topic)
            .bind(&intent.id)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO local_lead_intents(
                id, repo, topic, turn_id, proposal_id, state, confirmation_reasons_json,
                evidence_start_byte, evidence_end_byte, collaboration_json, budget, standalone,
                request_id, level, policy_revision, files_json, requirement_digest, previous_proposal,
                updated_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
             ON CONFLICT(id) DO UPDATE SET
                proposal_id=excluded.proposal_id,
                state=excluded.state,
                confirmation_reasons_json=excluded.confirmation_reasons_json,
                evidence_start_byte=excluded.evidence_start_byte,
                evidence_end_byte=excluded.evidence_end_byte,
                collaboration_json=excluded.collaboration_json,
                budget=excluded.budget,
                standalone=excluded.standalone,
                request_id=excluded.request_id,
                level=excluded.level,
                policy_revision=excluded.policy_revision,
                files_json=excluded.files_json,
                requirement_digest=excluded.requirement_digest,
                previous_proposal=excluded.previous_proposal,
                updated_at=excluded.updated_at",
        )
        .bind(&intent.id)
        .bind(&intent.repo)
        .bind(&intent.topic)
        .bind(&intent.turn_id)
        .bind(&intent.proposal_id)
        .bind(&intent.state)
        .bind(&intent.confirmation_reasons_json)
        .bind(intent.evidence_start_byte)
        .bind(intent.evidence_end_byte)
        .bind(&intent.collaboration_json)
        .bind(intent.budget)
        .bind(intent.standalone)
        .bind(&intent.request_id)
        .bind(&intent.level)
        .bind(intent.policy_revision)
        .bind(&intent.files_json)
        .bind(&intent.requirement_digest)
        .bind(&intent.previous_proposal)
        .bind(intent.updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Lists active native Lead execution intents for a repository.
    ///
    /// # Errors
    /// Returns a storage error when intents cannot be queried.
    pub async fn list_active_lead_intents(&self, repo: &str) -> Result<Vec<LeadIntentRecord>> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_lead_intents
             WHERE repo=? AND state IN ('drafting', 'awaiting_confirmation')
             ORDER BY updated_at DESC",
        )
        .bind(repo)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Cancels active Lead intents for a topic and revokes any pending tickets for them.
    ///
    /// # Errors
    /// Returns a storage error when cancellation cannot be persisted.
    pub async fn cancel_lead_intent_and_tickets(
        &self,
        repo: &str,
        topic: &str,
        proposal_id: Option<&str>,
        intent_id: Option<&str>,
    ) -> Result<u64> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp();
        let cancelled: Vec<(String, Option<String>)> = if let Some(id) = intent_id {
            sqlx::query_as(
                "UPDATE local_lead_intents SET state='cancelled', updated_at=?1
                 WHERE repo=?2 AND topic=?3 AND id=?4 AND state IN ('drafting', 'awaiting_confirmation')
                 RETURNING turn_id, proposal_id",
            )
            .bind(now)
            .bind(repo)
            .bind(topic)
            .bind(id)
            .fetch_all(&mut *tx)
            .await?
        } else {
            sqlx::query_as(
                "UPDATE local_lead_intents SET state='cancelled', updated_at=?1
                 WHERE repo=?2 AND topic=?3 AND state IN ('drafting', 'awaiting_confirmation')
                 RETURNING turn_id, proposal_id",
            )
            .bind(now)
            .bind(repo)
            .bind(topic)
            .fetch_all(&mut *tx)
            .await?
        };
        let mut revoked = u64::try_from(cancelled.len()).unwrap_or(0);
        if let Some(pid) = proposal_id {
            revoked += sqlx::query("DELETE FROM local_lead_views WHERE repo=? AND proposal=?")
                .bind(repo)
                .bind(pid)
                .execute(&mut *tx)
                .await?
                .rows_affected();
        }
        for (turn_id, maybe_proposal) in &cancelled {
            if let Some(pid) = maybe_proposal {
                revoked += sqlx::query("DELETE FROM local_lead_views WHERE repo=? AND proposal=?")
                    .bind(repo)
                    .bind(pid)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
            }
            revoked += sqlx::query(
                "DELETE FROM local_lead_views WHERE repo=? AND json_extract(proof,'$.chat')=?",
            )
            .bind(repo)
            .bind(turn_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if revoked > 0 {
            let now_ms = Utc::now().timestamp_millis();
            let cancel_summary = json!({
                "topic": topic,
                "proposalId": proposal_id,
                "intentId": intent_id,
                "revoked": revoked,
            })
            .to_string();
            let cancel_digest = crate::lead_follow_up::sha256_hex(&format!(
                "lead_cancelled|{repo}|{topic}|{revoked}|{now_ms}"
            ));
            crate::lead_follow_up::emit_outbox_event_in(
                &mut tx,
                &crate::lead_follow_up::NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "lead_request",
                    object_id: topic,
                    revision: now_ms,
                    trigger_kind: "lead_cancelled",
                    priority: crate::lead_follow_up::OutboxPriority::Critical,
                    evidence_digest: &cancel_digest,
                    scope_json: "{}",
                    summary_json: &cancel_summary,
                    root_requirement_id: None,
                    milestone_id: None,
                    topic: Some(topic),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: now_ms,
                },
            )
            .await?;
        }
        tx.commit().await?;
        Ok(revoked)
    }

    /// Saves an immutable local requirement snapshot revision for a topic.
    ///
    /// # Errors
    /// Returns a conflict if the revision already exists with a different digest.
    pub async fn save_requirement_snapshot(
        &self,
        snapshot: &RequirementSnapshotRecord,
    ) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT digest FROM local_requirement_snapshots WHERE repo_key=? AND topic=? AND revision=?",
        )
        .bind(&snapshot.repo_key)
        .bind(&snapshot.topic)
        .bind(snapshot.revision)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(saved_digest) = existing {
            if saved_digest != snapshot.digest {
                return Err(Error::OrchestratorConflict(
                    "requirement_snapshot_conflict::Requirement snapshot revision already exists with different content.".into(),
                ));
            }
            tx.commit().await?;
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO local_requirement_snapshots(
                id, repo_key, repository_id, topic, revision, source_ids_json,
                payload_json, digest, schema_version, created_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        )
        .bind(&snapshot.id)
        .bind(&snapshot.repo_key)
        .bind(&snapshot.repository_id)
        .bind(&snapshot.topic)
        .bind(snapshot.revision)
        .bind(&snapshot.source_ids_json)
        .bind(&snapshot.payload_json)
        .bind(&snapshot.digest)
        .bind(snapshot.schema_version)
        .bind(snapshot.created_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Loads the latest requirement snapshot for a repository topic.
    ///
    /// # Errors
    /// Returns a storage error when the snapshot cannot be read.
    pub async fn latest_requirement_snapshot(
        &self,
        repo_key: &str,
        topic: &str,
    ) -> Result<Option<RequirementSnapshotRecord>> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_requirement_snapshots
             WHERE repo_key=? AND topic=?
             ORDER BY revision DESC LIMIT 1",
        )
        .bind(repo_key)
        .bind(topic)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Loads a specific immutable requirement snapshot revision for a repository topic.
    ///
    /// # Errors
    /// Returns a storage error when the snapshot cannot be read.
    pub async fn requirement_snapshot_by_revision(
        &self,
        repo_key: &str,
        topic: &str,
        revision: i64,
    ) -> Result<Option<RequirementSnapshotRecord>> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_requirement_snapshots
             WHERE repo_key=? AND topic=? AND revision=?",
        )
        .bind(repo_key)
        .bind(topic)
        .bind(revision)
        .fetch_optional(&self.pool)
        .await?)
    }
}

pub(crate) async fn bind_submission(tx: &mut Tx<'_>, plan: &PipelinePlan) -> Result<()> {
    if !plan.task_id.starts_with("lead-") {
        return Ok(());
    }
    let l: LeadRequest = sqlx::query_as(
        "SELECT * FROM local_lead_requests WHERE repo=? AND task_id=? AND state!='replaced'",
    )
    .bind(&plan.repo_key)
    .bind(&plan.task_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(changed)?;
    let cfg: Value = serde_json::from_str(&plan.execution_json)?;
    let task: Value = serde_json::from_str(&l.task)?;
    let proof: Value = serde_json::from_str(&l.proof)?;
    let options = &task["options"];
    let criteria = task["acceptanceCriteria"]
        .as_str()
        .ok_or_else(changed)?
        .lines()
        .collect::<Vec<_>>();
    require(
        matches!(l.state.as_str(), "planning" | "waiting")
            && l.run.is_some()
            && cfg["turnV2"]["leadRunId"] == json!(l.run)
            && cfg["taskRevision"] == l.task_revision
            && cfg["turnV2"]["autonomyLevel"] == proof["level"]
            && cfg["policy"]["revision"] == proof["policy"]
            && cfg["projectPath"] == proof["root"]
            && cfg["taskGoal"] == task["goal"]
            && cfg["criteria"] == json!(criteria)
            && task["deviceWorktreePath"] == plan.worktree_path
            && [
                "priority",
                "confirmEach",
                "autonomousRecovery",
                "onlineDependencies",
                "crossEngineRecovery",
            ]
            .iter()
            .all(|k| cfg["options"][k] == options[k])
            && cfg["options"]["budget"] == options["budget"]
            && proof["budget"] == options["budget"]
            && cfg["options"]["collaboration"] == options["collaboration"]
            && proof["collaboration"] == options["collaboration"],
    )?;
    require(
        sqlx::query(
            "UPDATE local_lead_requests SET state='queued',plan=?,version=?
        WHERE repo=? AND proposal=? AND identity=?",
        )
        .bind(&plan.plan_id)
        .bind(plan.plan_version)
        .bind(&plan.repo_key)
        .bind(&l.proposal)
        .bind(&plan.worktree_identity)
        .execute(&mut **tx)
        .await?
        .rows_affected()
            == 1,
    )?;
    require(
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_lead_permits WHERE repo=? AND task_id=?)",
        )
        .bind(&plan.repo_key)
        .bind(&plan.task_id)
        .fetch_one(&mut **tx)
        .await?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline_store::{
        PipelineClaimLimits, PipelineOutcome, PipelineRunState, PipelineStep,
    };

    async fn record(store: &LocalSnapshotStore, kind: &str, id: &str, data: &str) {
        sqlx::query("INSERT INTO workspace_records(id,entity_type,scope_key,record_key,payload_json,created_at,updated_at)
            VALUES(?1,?2,'scope',?1,?3,'now','now')").bind(id).bind(kind).bind(data).execute(&store.pool).await.unwrap();
    }
    fn draft(id: &str, version: u64) -> String {
        json!({"id":id,"topic":"home","status":"passed","revision":version,"sources":["turn"],
            "baseline":{"head":"abc"},"candidate":{"title":"Home","goal":"Keep login","checks":[
                {"id":"AC-02","condition":"Login visible","method":"Keyboard\ntest"},
                {"id":"AC-01","condition":"Login visible","method":"Mobile"}]}})
        .to_string()
    }
    fn input<'a>(
        id: &'a str,
        snapshot: &'a str,
        proof: &'a str,
        ticket: Option<&'a str>,
    ) -> Confirmation<'a> {
        Confirmation {
            repo: "repo",
            scope: "scope",
            proposal: id,
            snapshot,
            proof,
            ticket,
            request_id: None,
            request_hash: None,
            intent_id: None,
        }
    }
    const FIRST: &str = r#"{"level":"L4","policy":0,"root":"root","online":false,"cross":false}"#;
    async fn fixture() -> (LocalSnapshotStore, String, String) {
        prepare(LocalSnapshotStore::open("sqlite::memory:").await.unwrap()).await
    }

    async fn prepare(store: LocalSnapshotStore) -> (LocalSnapshotStore, String, String) {
        record(
            &store,
            "agent_discussion",
            "turn",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        let p = draft("p", 1);
        record(&store, "agent_proposal", "p", &p).await;
        let ticket = store
            .authorize_lead(input("p", &p, FIRST, None))
            .await
            .unwrap();
        (store, p, ticket)
    }

    #[tokio::test]
    async fn reuse_is_bound_to_exactly_one_live_turn() {
        let (store, p, _) = fixture().await;
        record(
            &store,
            "agent_discussion",
            "new",
            r#"{"topic":"home","status":"done","reuses":"p"}"#,
        )
        .await;
        assert!(
            store
                .authorize_lead(input("p", &p, FIRST, None))
                .await
                .is_err()
        );
        let proof = FIRST.replace('{', r#"{"chat":"new","#);
        let ticket = store
            .authorize_lead(input("p", &p, &proof, None))
            .await
            .unwrap();
        record(
            &store,
            "agent_discussion",
            "edit",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        assert!(
            store
                .authorize_lead(input("p", &p, &proof, Some(&ticket)))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn standalone_needs_an_explicit_selection_on_the_exact_last_turn() {
        let (store, _, _) = fixture().await;
        let mut p: Value = serde_json::from_str(&draft("site", 2)).unwrap();
        p["baseline"]["head"] = Value::Null;
        let p = p.to_string();
        record(&store, "agent_proposal", "site", &p).await;
        let proof = FIRST.replace(
            '{',
            r#"{"chat":"turn","standalone":true,"emptyBase":"abc1234","#,
        );
        assert!(
            store
                .authorize_lead(input("site", &p, &proof, None))
                .await
                .is_err()
        );
        sqlx::query("UPDATE workspace_records SET payload_json=json_set(payload_json,'$.standalone',json('true'),'$.originalTopic','home') WHERE record_key='turn'")
            .execute(&store.pool).await.unwrap();
        let ticket = store
            .authorize_lead(input("site", &p, &proof, None))
            .await
            .unwrap();
        assert!(
            store
                .authorize_lead(input(
                    "site",
                    &p,
                    &proof.replace("turn", "other"),
                    Some(&ticket)
                ))
                .await
                .is_err()
        );
        sqlx::query("UPDATE workspace_records SET payload_json=json_remove(payload_json,'$.standalone') WHERE record_key='turn'")
            .execute(&store.pool).await.unwrap();
        assert!(
            store
                .authorize_lead(input("site", &p, &proof, Some(&ticket)))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn chat_requires_the_last_completed_source_or_a_live_reuse() {
        let (store, _, _) = fixture().await;
        record(
            &store,
            "agent_discussion",
            "last",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        let mut p: Value = serde_json::from_str(&draft("second", 2)).unwrap();
        p["sources"] = json!(["turn", "last"]);
        let p = p.to_string();
        record(&store, "agent_proposal", "second", &p).await;
        let proof = FIRST.replace('{', r#"{"chat":"last","#);
        for invalid in ["missing", "turn"] {
            assert!(
                store
                    .authorize_lead(input("second", &p, &proof.replace("last", invalid), None))
                    .await
                    .is_err()
            );
        }
        let ticket = store
            .authorize_lead(input("second", &p, &proof, None))
            .await
            .unwrap();
        sqlx::query("UPDATE workspace_records SET payload_json=json_set(payload_json,'$.status','failed') WHERE record_key='last'")
            .execute(&store.pool).await.unwrap();
        assert!(
            store
                .authorize_lead(input("second", &p, &proof, Some(&ticket)))
                .await
                .is_err()
        );
        assert!(store.lead_requests("repo").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn chat_ticket_binds_empty_base_and_request() {
        let (store, _, _) = fixture().await;
        let p = draft("chat", 2);
        let mut snapshot: Value = serde_json::from_str(&p).unwrap();
        snapshot["baseline"]["head"] = Value::Null;
        let p = snapshot.to_string();
        record(&store, "agent_proposal", "chat", &p).await;
        let proof = FIRST.replace('{', r#"{"chat":"turn","emptyBase":"abc1234","#);
        let ticket = store
            .authorize_lead(input("chat", &p, &proof, None))
            .await
            .unwrap();
        for changed in [
            proof.replace("turn", "other"),
            proof.replace("abc1234", "def5678"),
        ] {
            assert!(
                store
                    .authorize_lead(input("chat", &p, &changed, Some(&ticket)))
                    .await
                    .is_err()
            );
        }
        store
            .authorize_lead(input("chat", &p, &proof, Some(&ticket)))
            .await
            .unwrap();
        let rows = store.lead_requests("repo").await.unwrap();
        let task: Value = serde_json::from_str(&rows[0].task).unwrap();
        assert_eq!(task["baseCommit"], "abc1234");
    }

    #[tokio::test]
    async fn stale_display_and_changed_permissions_never_create_a_task() {
        let (store, p, ticket) = fixture().await;
        assert!(
            store
                .authorize_lead(input("p", &p, FIRST, Some("forged")))
                .await
                .is_err()
        );
        assert!(
            store
                .authorize_lead(input(
                    "p",
                    &p,
                    &FIRST.replace("false", "true"),
                    Some(&ticket)
                ))
                .await
                .is_err()
        );
        record(&store, "agent_proposal", "v2", &draft("v2", 2)).await;
        assert!(
            store
                .authorize_lead(input("p", &p, FIRST, Some(&ticket)))
                .await
                .is_err()
        );
        assert!(store.lead_requests("repo").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn freeze_during_planning_does_not_overwrite_a_concurrent_task_edit() {
        let (store, p, ticket) = fixture().await;
        let task = store
            .authorize_lead(input("p", &p, FIRST, Some(&ticket)))
            .await
            .unwrap();
        let r = store.claim_lead("repo", "p", "owner", false).await.unwrap();
        store.freeze_lead("repo", "p").await.unwrap();
        assert!(
            store
                .bind_lead("repo", &r, "tree", "identity")
                .await
                .is_err()
        );
        let next = draft("next", 2);
        record(&store, "agent_proposal", "next", &next).await;
        let proof = FIRST.replace('{', r#"{"previous":"p","#);
        let view = store
            .authorize_lead(input("next", &next, &proof, None))
            .await
            .unwrap();
        sqlx::query(
            "UPDATE workspace_records SET payload_json=json_set(payload_json,'$.goal','changed')
            WHERE entity_type='agent_task' AND record_key=?",
        )
        .bind(&task)
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(
            store
                .authorize_lead(input("next", &next, &proof, Some(&view)))
                .await
                .is_err()
        );
        assert_eq!(
            store.lead_requests("repo").await.unwrap()[0].state,
            "frozen"
        );
        assert!(
            store
                .agent_task_payload("repo", &task, false)
                .await
                .unwrap()
                .unwrap()
                .contains("changed")
        );
    }

    async fn bind_and_enqueue(
        store: &LocalSnapshotStore,
        r: &LeadRequest,
        task: &str,
    ) -> PipelinePlan {
        let data = store.bind_lead("repo", r, "path", "tree").await.unwrap();
        let criteria = data["acceptanceCriteria"]
            .as_str()
            .unwrap()
            .lines()
            .collect::<Vec<_>>();
        assert_eq!(
            criteria,
            [
                "[AC-02] Login visible — Keyboard test",
                "[AC-01] Login visible — Mobile"
            ]
        );
        let approved = json!({"taskId":task,"version":1,"approved":true,"approvedVersion":1});
        store
            .upsert_orchestrator_plan(
                "plan",
                "repo",
                "path",
                "in_progress",
                &approved.to_string(),
                "now",
                "now",
            )
            .await
            .unwrap();
        let mut plan = PipelinePlan {
            plan_id: "plan".into(),
            plan_version: 1,
            repo_key: "repo".into(),
            task_id: task.to_owned(),
            worktree_path: "path".into(),
            worktree_identity: "tree".into(),
            execution_json: "{}".into(),
            paused: false,
        };
        let steps = [PipelineStep {
            id: "build".into(),
            engine: "codex".into(),
            writes: true,
            dependencies: vec![],
            state: PipelineRunState::Queued,
        }];
        assert!(store.enqueue_pipeline(&plan, &steps).await.is_err());
        plan.execution_json=json!({"taskRevision":1,"taskGoal":data["goal"],"projectPath":"root","policy":{"revision":0},
            "turnV2":{"leadRunId":r.run,"autonomyLevel":"L4"},"options":data["options"],"criteria":criteria}).to_string();
        assert!(store.enqueue_pipeline(&plan, &steps).await.unwrap());
        assert!(!store.enqueue_pipeline(&plan, &steps).await.unwrap());
        plan
    }

    #[tokio::test]
    async fn concurrent_confirmations_survive_reopen_at_each_dispatch_boundary() {
        for round in 0..20 {
            let path = std::env::temp_dir().join(format!("nodal-lead-{}.sqlite", Uuid::new_v4()));
            let (store, p, ticket) =
                prepare(LocalSnapshotStore::open_path(&path).await.unwrap()).await;
            let other = LocalSnapshotStore::open_path(&path).await.unwrap();
            let confirm = || input("p", &p, FIRST, Some(&ticket));
            let (a, b) = tokio::join!(
                store.authorize_lead(confirm()),
                other.authorize_lead(confirm())
            );
            let task = a.unwrap();
            assert_eq!(task, b.unwrap());
            other.close().await;

            // Reopen after confirmation, planning claim, checkout binding or queue submission.
            let boundary = round % 4;
            let mut submitted = None;
            if boundary > 0 {
                let r = store.claim_lead("repo", "p", "first", false).await.unwrap();
                if boundary == 2 {
                    store.bind_lead("repo", &r, "path", "tree").await.unwrap();
                } else if boundary == 3 {
                    submitted = Some(bind_and_enqueue(&store, &r, &task).await);
                }
            }
            store.close().await;
            let reopened = LocalSnapshotStore::open_path(&path).await.unwrap();
            assert_eq!(reopened.authorize_lead(confirm()).await.unwrap(), task);
            let requests = reopened.lead_requests("repo").await.unwrap();
            assert_eq!(requests.len(), 1);
            assert_eq!(requests[0].task_id, task);
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM workspace_records WHERE entity_type='agent_task'",
            )
            .fetch_one(&reopened.pool)
            .await
            .unwrap();
            assert_eq!(count, 1);
            if boundary != 0 {
                assert!(
                    reopened
                        .claim_lead("repo", "p", "second", false)
                        .await
                        .is_err()
                );
            }
            let plan = if let Some(plan) = submitted {
                assert!(
                    reopened
                        .claim_lead("repo", "p", "second", true)
                        .await
                        .is_err()
                );
                plan
            } else {
                let r = reopened
                    .claim_lead("repo", "p", "second", boundary != 0)
                    .await
                    .unwrap();
                if boundary == 2 {
                    assert!(
                        reopened
                            .bind_lead("repo", &r, "other", "tree")
                            .await
                            .is_err()
                    );
                }
                bind_and_enqueue(&reopened, &r, &task).await
            };
            assert_eq!(
                reopened
                    .pipeline_submission_runs(&plan)
                    .await
                    .unwrap()
                    .len(),
                1
            );
            reopened.close().await;
            std::fs::remove_file(path).unwrap();
        }
    }

    const CRASH_LIMIT: PipelineClaimLimits = PipelineClaimLimits {
        project: 2,
        engine: 2,
        lease_ms: 60000,
    };
    async fn exit_worker(path: &str) -> ! {
        let boundary = std::env::var("NODAL_CRASH_STEP").unwrap();
        assert!(!std::path::Path::new(path).exists());
        let (store, p, ticket) = prepare(
            LocalSnapshotStore::open_path(std::path::Path::new(path))
                .await
                .unwrap(),
        )
        .await;
        let task = store
            .authorize_lead(input("p", &p, FIRST, Some(&ticket)))
            .await
            .unwrap();
        let row = store
            .claim_lead("repo", "p", "window", false)
            .await
            .unwrap();
        bind_and_enqueue(&store, &row, &task).await;
        let run = store
            .claim_pipeline_run("codex", CRASH_LIMIT)
            .await
            .unwrap()
            .unwrap();
        let lease = run.lease_token.as_ref().unwrap();
        if boundary != "claimed" {
            assert!(
                store
                    .start_pipeline_run(&run.id, lease, "{}", 1)
                    .await
                    .unwrap()
            );
        }
        if boundary == "completed" {
            assert!(
                store
                    .finish_pipeline_run(&run.id, lease, PipelineOutcome::Completed, "{}")
                    .await
                    .unwrap()
            );
        }
        std::process::exit(73);
    }
    // Stop a real child without Drop or pool.close(), then inspect the durable
    // queue from a new process. No specialist or user repository is involved.
    #[tokio::test]
    async fn process_exit_at_worker_boundaries() {
        if let Ok(path) = std::env::var("NODAL_CRASH_FIXTURE_DB") {
            exit_worker(&path).await;
        }
        for step in ["claimed", "running", "completed"] {
            for _ in 0..5 {
                let path = std::env::temp_dir().join(format!("lead-crash-{}.db", Uuid::new_v4()));
                let child = std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "lead_requests::tests::process_exit_at_worker_boundaries",
                        "--nocapture",
                    ])
                    .env("NODAL_CRASH_FIXTURE_DB", &path)
                    .env("NODAL_CRASH_STEP", step)
                    .output()
                    .unwrap();
                assert_eq!(child.status.code(), Some(73), "{child:?}");
                let store = LocalSnapshotStore::open_path(&path).await.unwrap();
                assert!(
                    store
                        .claim_pipeline_run("codex", CRASH_LIMIT)
                        .await
                        .unwrap()
                        .is_none()
                );
                let (id, lease): (String, Option<String>) =
                    sqlx::query_as("SELECT id,lease_token FROM local_pipeline_runs")
                        .fetch_one(&store.pool)
                        .await
                        .unwrap();
                sqlx::query("UPDATE local_pipeline_runs SET lease_until_ms=0 WHERE state IN ('claimed','running')").execute(&store.pool).await.unwrap();
                store.interrupt_expired_pipeline_runs().await.unwrap();
                assert_eq!(store.interrupt_expired_pipeline_runs().await.unwrap(), 0);
                let next = store
                    .claim_pipeline_run("codex", CRASH_LIMIT)
                    .await
                    .unwrap();
                if let Some(lease) = lease {
                    assert!(
                        !store
                            .start_pipeline_run(&id, &lease, "{}", 1)
                            .await
                            .unwrap()
                    );
                    assert!(
                        !store
                            .finish_pipeline_run(&id, &lease, PipelineOutcome::Completed, "{}")
                            .await
                            .unwrap()
                    );
                }
                if step == "claimed" {
                    let retry = next.unwrap();
                    assert_eq!(retry.id, id);
                    assert_eq!(retry.attempt, 1);
                    assert!(
                        store
                            .start_pipeline_run(&id, retry.lease_token.as_ref().unwrap(), "{}", 1)
                            .await
                            .unwrap()
                    );
                } else {
                    assert!(next.is_none());
                    let state: String = sqlx::query_scalar("SELECT state FROM local_pipeline_runs")
                        .fetch_one(&store.pool)
                        .await
                        .unwrap();
                    assert_eq!(
                        state,
                        if step == "running" {
                            "interrupted"
                        } else {
                            "completed"
                        }
                    );
                }
                let starts: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM local_pipeline_events WHERE kind='started'",
                )
                .fetch_one(&store.pool)
                .await
                .unwrap();
                assert_eq!(starts, 1);
                store.close().await;
                std::fs::remove_file(path).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn frozen_writer_blocks_scope_change_until_checkout_reconciliation() {
        let (store, p, ticket) = fixture().await;
        let task = store
            .authorize_lead(input("p", &p, FIRST, Some(&ticket)))
            .await
            .unwrap();
        let row = store.claim_lead("repo", "p", "first", false).await.unwrap();
        bind_and_enqueue(&store, &row, &task).await;
        let run = store
            .claim_pipeline_run("codex", CRASH_LIMIT)
            .await
            .unwrap()
            .unwrap();
        let lease = run.lease_token.unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, &lease, "{}", 16)
                .await
                .unwrap()
        );
        store.freeze_lead("repo", "p").await.unwrap();
        let next = draft("next", 2);
        record(&store, "agent_proposal", "next", &next).await;
        let proof = FIRST.replace('{', r#"{"previous":"p","#);
        let view = || store.authorize_lead(input("next", &next, &proof, None));
        assert!(view().await.is_err());
        sqlx::query("UPDATE local_pipeline_runs SET lease_until_ms=0 WHERE id=?")
            .bind(&run.id)
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(store.interrupt_expired_pipeline_runs().await.unwrap(), 1);
        assert!(view().await.is_err());
        assert!(
            !store
                .recover_pipeline_run("other", &run.id, false)
                .await
                .unwrap()
        );
        assert!(
            store
                .recover_pipeline_run("repo", &run.id, false)
                .await
                .unwrap()
        );
        let ticket = view().await.unwrap();
        assert_eq!(
            store
                .authorize_lead(input("next", &next, &proof, Some(&ticket)))
                .await
                .unwrap(),
            task
        );
        assert!(
            !store
                .finish_pipeline_run(&run.id, &lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_pipeline_run("codex", CRASH_LIMIT)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn replay_freeze_and_replace_serialize_with_actual_queue() {
        let (store, p, ticket) = fixture().await;
        let confirm = || store.authorize_lead(input("p", &p, FIRST, Some(&ticket)));
        let task = confirm().await.unwrap();
        assert_eq!(task, confirm().await.unwrap());
        let first = store
            .claim_lead("repo", "p", "owner1", false)
            .await
            .unwrap();
        assert!(store.claim_lead("repo", "p", "owner1", true).await.is_err());
        let r = store.claim_lead("repo", "p", "owner2", true).await.unwrap();
        assert!(
            store
                .bind_lead("repo", &first, "path", "tree")
                .await
                .is_err()
        );
        bind_and_enqueue(&store, &r, &task).await;
        let limits = PipelineClaimLimits {
            project: 2,
            engine: 2,
            lease_ms: 30000,
        };
        let run = store
            .claim_pipeline_run("codex", limits)
            .await
            .unwrap()
            .unwrap();
        store.freeze_lead("repo", "p").await.unwrap();
        assert!(
            !store
                .set_pipeline_paused("repo", "plan", 1, false)
                .await
                .unwrap()
        );
        assert!(
            !store
                .start_pipeline_run(&run.id, run.lease_token.as_ref().unwrap(), "{}", 16)
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_pipeline_run("codex", limits)
                .await
                .unwrap()
                .is_none()
        );
        let next = draft("next", 2);
        record(&store, "agent_proposal", "next", &next).await;
        let proof = FIRST.replace('{', r#"{"previous":"p","#);
        let view = store
            .authorize_lead(input("next", &next, &proof, None))
            .await
            .unwrap();
        let same = store
            .authorize_lead(input("next", &next, &proof, Some(&view)))
            .await
            .unwrap();
        assert_eq!(same, task);
        assert_eq!(confirm().await.unwrap(), task);
        assert!(store.claim_lead("repo", "p", "owner1", true).await.is_err());
        assert_eq!(
            store
                .claim_lead("repo", "next", "owner2", false)
                .await
                .unwrap()
                .task_revision,
            2
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn collaboration_and_budget_bind_across_task_and_execution_and_reject_tampering() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        record(
            &store,
            "agent_discussion",
            "turn",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        let p = draft("p-collab", 1);
        record(&store, "agent_proposal", "p-collab", &p).await;
        let proof = json!({
            "level": "L4",
            "policy": 0,
            "root": "root",
            "online": false,
            "cross": false,
            "budget": 3,
            "collaboration": {
                "developer": { "engine": "antigravity", "model": "gemini-pro" },
                "reviewer": { "engine": "codex", "model": "gpt-5.4" }
            }
        })
        .to_string();
        let ticket = store
            .authorize_lead(input("p-collab", &p, &proof, None))
            .await
            .unwrap();
        let task_id = store
            .authorize_lead(input("p-collab", &p, &proof, Some(&ticket)))
            .await
            .unwrap();
        let row = store
            .claim_lead("repo", "p-collab", "owner1", false)
            .await
            .unwrap();
        let data = store.bind_lead("repo", &row, "path", "tree").await.unwrap();
        assert_eq!(data["options"]["budget"], 3);
        assert_eq!(
            data["options"]["collaboration"]["developer"]["engine"],
            "antigravity"
        );
        assert_eq!(
            data["options"]["collaboration"]["reviewer"]["engine"],
            "codex"
        );
        let criteria = data["acceptanceCriteria"]
            .as_str()
            .unwrap()
            .lines()
            .collect::<Vec<_>>();
        let approved = json!({"taskId":task_id,"version":1,"approved":true,"approvedVersion":1});
        store
            .upsert_orchestrator_plan(
                "plan-collab",
                "repo",
                "path",
                "in_progress",
                &approved.to_string(),
                "now",
                "now",
            )
            .await
            .unwrap();
        let steps = [PipelineStep {
            id: "build".into(),
            engine: "antigravity".into(),
            writes: true,
            dependencies: vec![],
            state: PipelineRunState::Queued,
        }];
        let mut tampered_options = data["options"].clone();
        tampered_options["collaboration"]["reviewer"]["engine"] = json!("claude_code");
        let tampered_plan = PipelinePlan {
            plan_id: "plan-collab".into(),
            plan_version: 1,
            repo_key: "repo".into(),
            task_id: task_id.clone(),
            worktree_path: "path".into(),
            worktree_identity: "tree".into(),
            execution_json: json!({
                "taskRevision": 1,
                "taskGoal": data["goal"],
                "projectPath": "root",
                "policy": { "revision": 0 },
                "turnV2": { "leadRunId": row.run, "autonomyLevel": "L4" },
                "options": tampered_options,
                "criteria": criteria
            })
            .to_string(),
            paused: false,
        };
        assert!(
            store
                .enqueue_pipeline(&tampered_plan, &steps)
                .await
                .is_err()
        );

        let valid_plan = PipelinePlan {
            execution_json: json!({
                "taskRevision": 1,
                "taskGoal": data["goal"],
                "projectPath": "root",
                "policy": { "revision": 0 },
                "turnV2": { "leadRunId": row.run, "autonomyLevel": "L4" },
                "options": data["options"],
                "criteria": criteria
            })
            .to_string(),
            ..tampered_plan
        };
        assert!(store.enqueue_pipeline(&valid_plan, &steps).await.unwrap());

        // Reordering JSON keys in workspace_records (as canonicalize_json does) must keep local_lead_permits valid.
        let mut reordered_task: Value = serde_json::from_str(
            &store
                .agent_task_payload("repo", &task_id, false)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        let mut opts_map = serde_json::Map::new();
        for (k, v) in reordered_task["options"].as_object().unwrap().iter().rev() {
            opts_map.insert(k.clone(), v.clone());
        }
        reordered_task["options"] = Value::Object(opts_map);
        sqlx::query(
            "UPDATE workspace_records SET payload_json=? WHERE entity_type='agent_task' AND record_key=?",
        )
        .bind(reordered_task.to_string())
        .bind(&task_id)
        .execute(&store.pool)
        .await
        .unwrap();
        let permitted: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_lead_permits WHERE repo='repo' AND task_id=?)",
        )
        .bind(&task_id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(permitted);

        // Changing budget in workspace_records must immediately revoke local_lead_permits.
        reordered_task["options"]["budget"] = json!(4);
        sqlx::query(
            "UPDATE workspace_records SET payload_json=? WHERE entity_type='agent_task' AND record_key=?",
        )
        .bind(reordered_task.to_string())
        .bind(&task_id)
        .execute(&store.pool)
        .await
        .unwrap();
        let permitted_after_tamper: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_lead_permits WHERE repo='repo' AND task_id=?)",
        )
        .bind(&task_id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(!permitted_after_tamper);
    }

    #[tokio::test]
    async fn progress_query_turns_do_not_invalidate_passed_proposal() {
        let (store, p, _) = fixture().await;
        for i in 1..=3 {
            record(
                &store,
                "agent_discussion",
                &format!("q{i}"),
                r#"{"topic":"home","status":"done","turnKind":"progress_query"}"#,
            )
            .await;
        }
        let ticket = store
            .authorize_lead(input("p", &p, FIRST, None))
            .await
            .unwrap();
        assert!(!ticket.is_empty());

        // A substantive requirement change turn (without progress_query) still invalidates.
        record(
            &store,
            "agent_discussion",
            "change",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        assert!(
            store
                .authorize_lead(input("p", &p, FIRST, Some(&ticket)))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn idempotency_returns_original_response_and_rejects_mismatched_hash() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        assert!(
            store
                .lookup_lead_idempotency("repo", "req-1", "hash-a")
                .await
                .unwrap()
                .is_none()
        );
        let saved = store
            .record_lead_idempotency("repo", "req-1", "hash-a", r#"{"taskId":"lead-1"}"#)
            .await
            .unwrap();
        assert_eq!(saved, r#"{"taskId":"lead-1"}"#);
        assert_eq!(
            store
                .lookup_lead_idempotency("repo", "req-1", "hash-a")
                .await
                .unwrap()
                .as_deref(),
            Some(r#"{"taskId":"lead-1"}"#)
        );
        assert!(
            store
                .lookup_lead_idempotency("repo", "req-1", "hash-b")
                .await
                .is_err()
        );
        assert!(
            store
                .record_lead_idempotency("repo", "req-1", "hash-b", r#"{"taskId":"lead-2"}"#)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn normal_turns_with_missing_or_explicit_null_turn_kind_authorize_cleanly() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        record(
            &store,
            "agent_discussion",
            "t1",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        record(
            &store,
            "agent_discussion",
            "t2",
            r#"{"topic":"home","status":"done","turnKind":null}"#,
        )
        .await;
        let p = json!({
            "id": "p-null",
            "topic": "home",
            "status": "passed",
            "revision": 1,
            "sources": ["t1", "t2"],
            "baseline": { "head": "abc" },
            "candidate": {
                "title": "Home",
                "goal": "Keep login",
                "checks": [{ "id": "AC-01", "condition": "Login visible", "method": "Test" }]
            }
        })
        .to_string();
        record(&store, "agent_proposal", "p-null", &p).await;
        let ticket = store
            .authorize_lead(input("p-null", &p, FIRST, None))
            .await
            .unwrap();
        let task_id = store
            .authorize_lead(input("p-null", &p, FIRST, Some(&ticket)))
            .await
            .unwrap();
        assert!(task_id.starts_with("lead-"));
    }

    #[tokio::test]
    async fn atomic_idempotency_rejects_conflicting_payload_with_zero_side_effects() {
        let (store, p1, ticket1) = fixture().await;
        record(
            &store,
            "agent_discussion",
            "turn2",
            r#"{"topic":"other","status":"done"}"#,
        )
        .await;
        let p2 = json!({
            "id": "p2",
            "topic": "other",
            "status": "passed",
            "revision": 1,
            "sources": ["turn2"],
            "baseline": { "head": "abc" },
            "candidate": {
                "title": "Other",
                "goal": "Other goal",
                "checks": [{ "id": "AC-01", "condition": "Other check", "method": "Test" }]
            }
        })
        .to_string();
        record(&store, "agent_proposal", "p2", &p2).await;
        let ticket2 = store
            .authorize_lead(input("p2", &p2, FIRST, None))
            .await
            .unwrap();

        let c1 = Confirmation {
            request_id: Some("shared-req"),
            request_hash: Some("hash-topic-home"),
            ..input("p", &p1, FIRST, Some(&ticket1))
        };
        let c2 = Confirmation {
            request_id: Some("shared-req"),
            request_hash: Some("hash-topic-other"),
            ..input("p2", &p2, FIRST, Some(&ticket2))
        };
        let (r1, r2) = tokio::join!(store.authorize_lead(c1), store.authorize_lead(c2));
        // Exactly one succeeds and the conflicting one fails with zero side effects.
        assert_ne!(r1.is_ok(), r2.is_ok());
        let rows = store.lead_requests("repo").await.unwrap();
        assert_eq!(rows.len(), 1);
        let winner_task = r1.as_ref().or(r2.as_ref()).unwrap().clone();
        let winner_hash = if r1.is_ok() {
            "hash-topic-home"
        } else {
            "hash-topic-other"
        };
        let (winner_id, winner_p, winner_ticket) = if r1.is_ok() {
            ("p", p1.as_str(), ticket1.as_str())
        } else {
            ("p2", p2.as_str(), ticket2.as_str())
        };
        // Retry with the same request_id + same request_hash returns the exact same task_id.
        let replayed = store
            .authorize_lead(Confirmation {
                request_id: Some("shared-req"),
                request_hash: Some(winner_hash),
                ..input(winner_id, winner_p, FIRST, Some(winner_ticket))
            })
            .await
            .unwrap();
        assert_eq!(replayed, winner_task);
    }

    #[tokio::test]
    async fn cancel_intent_revokes_pending_ticket_and_prevents_replay() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        record(
            &store,
            "agent_discussion",
            "chat-turn",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        let p = json!({
            "id": "p-cancel",
            "topic": "home",
            "status": "passed",
            "revision": 1,
            "sources": ["chat-turn"],
            "baseline": { "head": "abc" },
            "candidate": {
                "title": "Home",
                "goal": "Keep login",
                "checks": [{ "id": "AC-01", "condition": "Visible", "method": "Test" }]
            }
        })
        .to_string();
        record(&store, "agent_proposal", "p-cancel", &p).await;
        let proof = json!({
            "level": "L4",
            "policy": 0,
            "root": "root",
            "online": false,
            "cross": false,
            "chat": "chat-turn"
        })
        .to_string();
        store
            .upsert_lead_intent(&LeadIntentRecord {
                id: "intent-1".into(),
                repo: "repo".into(),
                topic: "home".into(),
                turn_id: "chat-turn".into(),
                proposal_id: Some("p-cancel".into()),
                state: "awaiting_confirmation".into(),
                confirmation_reasons_json: "[\"discussion_to_execution\"]".into(),
                evidence_start_byte: Some(0),
                evidence_end_byte: Some(6),
                collaboration_json: None,
                budget: None,
                standalone: false,
                request_id: None,
                level: None,
                policy_revision: None,
                files_json: None,
                requirement_digest: None,
                previous_proposal: None,
                updated_at: 100,
            })
            .await
            .unwrap();
        let ticket = store
            .authorize_lead(input("p-cancel", &p, &proof, None))
            .await
            .unwrap();
        let revoked = store
            .cancel_lead_intent_and_tickets("repo", "home", Some("p-cancel"), Some("intent-1"))
            .await
            .unwrap();
        assert!(revoked >= 2);
        // Redeeming the revoked ticket or issuing a new ticket for the cancelled turn must fail.
        assert!(
            store
                .authorize_lead(input("p-cancel", &p, &proof, Some(&ticket)))
                .await
                .is_err()
        );
        assert!(
            store
                .authorize_lead(input("p-cancel", &p, &proof, None))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn active_intent_verification_rejects_omitted_or_tampered_terms_and_serializes_dual_window()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        record(
            &store,
            "agent_discussion",
            "chat-turn",
            r#"{"topic":"home","status":"done"}"#,
        )
        .await;
        let p = json!({
            "id": "p-intent",
            "topic": "home",
            "status": "passed",
            "revision": 1,
            "sources": ["chat-turn"],
            "baseline": { "head": "abc" },
            "candidate": {
                "title": "Home",
                "goal": "Keep login",
                "checks": [{ "id": "AC-01", "condition": "Visible", "method": "Test" }]
            }
        })
        .to_string();
        record(&store, "agent_proposal", "p-intent", &p).await;

        let collab = json!({
            "developer": { "engine": "antigravity", "model": null },
            "reviewer": { "engine": "codex", "model": null }
        });
        let req_digest = "a".repeat(64);
        let base_proof = json!({
            "level": "L3",
            "policy": 0,
            "root": "root",
            "online": false,
            "cross": false,
            "chat": "chat-turn",
            "desktopConfirmed": true,
            "intentId": "intent-strict",
            "collaboration": collab,
            "budget": 2,
            "requirementDigest": req_digest,
            "evidenceSpan": { "startByte": 0, "endByte": 12 }
        });

        // 1. Omitted intent row MUST fail when desktopConfirmed is true.
        let omitted_proof = json!({
            "level": "L3",
            "policy": 0,
            "root": "root",
            "online": false,
            "cross": false,
            "chat": "chat-turn",
            "desktopConfirmed": true,
            "evidenceSpan": { "startByte": 0, "endByte": 12 }
        })
        .to_string();
        assert!(
            store
                .authorize_lead(Confirmation {
                    request_id: Some("req-strict"),
                    request_hash: Some("hash-1"),
                    intent_id: None,
                    ..input("p-intent", &p, &omitted_proof, None)
                })
                .await
                .is_err()
        );

        // 2. Persist active awaiting_confirmation intent.
        store
            .upsert_lead_intent(&LeadIntentRecord {
                id: "intent-strict".into(),
                repo: "repo".into(),
                topic: "home".into(),
                turn_id: "chat-turn".into(),
                proposal_id: Some("p-intent".into()),
                state: "awaiting_confirmation".into(),
                confirmation_reasons_json: "[\"discussion_to_execution\"]".into(),
                evidence_start_byte: Some(0),
                evidence_end_byte: Some(12),
                collaboration_json: Some(collab.to_string()),
                budget: Some(2),
                standalone: false,
                request_id: Some("req-strict".into()),
                level: Some("L3".into()),
                policy_revision: Some(0),
                files_json: None,
                requirement_digest: Some(req_digest.clone()),
                previous_proposal: None,
                updated_at: 200,
            })
            .await
            .unwrap();

        // 3. Tampering collaboration, budget, evidenceSpan, requestId, level, or requirementDigest MUST fail.
        let mut tampered_collab = base_proof.clone();
        tampered_collab["collaboration"]["developer"]["engine"] = json!("claude_code");
        let mut tampered_budget = base_proof.clone();
        tampered_budget["budget"] = json!(4);
        let mut tampered_span = base_proof.clone();
        tampered_span["evidenceSpan"]["endByte"] = json!(10);
        let mut tampered_level = base_proof.clone();
        tampered_level["level"] = json!("L4");
        let mut tampered_req_digest = base_proof.clone();
        tampered_req_digest["requirementDigest"] = json!("b".repeat(64));

        for tampered in [
            tampered_collab,
            tampered_budget,
            tampered_span,
            tampered_level,
            tampered_req_digest,
        ] {
            let s = tampered.to_string();
            assert!(
                store
                    .authorize_lead(Confirmation {
                        request_id: Some("req-strict"),
                        request_hash: Some("hash-tampered"),
                        intent_id: Some("intent-strict"),
                        ..input("p-intent", &p, &s, None)
                    })
                    .await
                    .is_err()
            );
        }
        // Wrong request_id also fails.
        let valid_proof = base_proof.to_string();
        assert!(
            store
                .authorize_lead(Confirmation {
                    request_id: Some("req-other"),
                    request_hash: Some("hash-1"),
                    intent_id: Some("intent-strict"),
                    ..input("p-intent", &p, &valid_proof, None)
                })
                .await
                .is_err()
        );

        // 4. Exact matching terms issue ticket and serialize dual-window confirm vs cancel cleanly.
        let ticket = store
            .authorize_lead(Confirmation {
                request_id: Some("req-strict"),
                request_hash: Some("hash-1"),
                intent_id: Some("intent-strict"),
                ..input("p-intent", &p, &valid_proof, None)
            })
            .await
            .unwrap();

        let (confirm_res, cancel_res) = tokio::join!(
            store.authorize_lead(Confirmation {
                request_id: Some("req-strict"),
                request_hash: Some("hash-1"),
                intent_id: Some("intent-strict"),
                ..input("p-intent", &p, &valid_proof, Some(&ticket))
            }),
            store.cancel_lead_intent_and_tickets(
                "repo",
                "home",
                Some("p-intent"),
                Some("intent-strict"),
            )
        );
        assert!(cancel_res.is_ok());
        if let Ok(task_id) = confirm_res {
            // Confirm won: exactly one task exists, intent is confirmed, and replaying with same request_id returns same task_id.
            assert_eq!(store.lead_requests("repo").await.unwrap().len(), 1);
            assert!(
                store
                    .list_active_lead_intents("repo")
                    .await
                    .unwrap()
                    .is_empty()
            );
            let replay = store
                .authorize_lead(Confirmation {
                    request_id: Some("req-strict"),
                    request_hash: Some("hash-1"),
                    intent_id: Some("intent-strict"),
                    ..input("p-intent", &p, &valid_proof, Some(&ticket))
                })
                .await
                .unwrap();
            assert_eq!(replay, task_id);
        } else {
            // Cancel won: zero tasks exist, and retrying confirm fails.
            assert!(store.lead_requests("repo").await.unwrap().is_empty());
            assert!(
                store
                    .authorize_lead(Confirmation {
                        request_id: Some("req-strict"),
                        request_hash: Some("hash-1"),
                        intent_id: Some("intent-strict"),
                        ..input("p-intent", &p, &valid_proof, Some(&ticket))
                    })
                    .await
                    .is_err()
            );
        }
    }

    fn sample_intent(
        id: &str,
        topic: &str,
        turn_id: &str,
        proposal_id: &str,
        req_id: &str,
        req_digest: &str,
    ) -> LeadIntentRecord {
        LeadIntentRecord {
            id: id.into(),
            repo: "repo".into(),
            topic: topic.into(),
            turn_id: turn_id.into(),
            proposal_id: Some(proposal_id.into()),
            state: "awaiting_confirmation".into(),
            confirmation_reasons_json: r#"["discussion_to_execution"]"#.into(),
            evidence_start_byte: Some(0),
            evidence_end_byte: Some(8),
            collaboration_json: None,
            budget: Some(2),
            standalone: false,
            request_id: Some(req_id.into()),
            level: Some("L3".into()),
            policy_revision: Some(0),
            files_json: Some(r#"["src/app.ts"]"#.into()),
            requirement_digest: Some(req_digest.into()),
            previous_proposal: None,
            updated_at: 200,
        }
    }

    #[tokio::test]
    async fn dual_connections_serialize_intent_idempotency_conflicts_and_survive_restart() {
        let db_path =
            std::env::temp_dir().join(format!("nodal-lead-dual-{}.sqlite", Uuid::new_v4()));
        let primary = LocalSnapshotStore::open_path(&db_path).await.unwrap();
        let secondary = LocalSnapshotStore::open_path(&db_path).await.unwrap();

        record(
            &primary,
            "agent_discussion",
            "chat-dual",
            r#"{"topic":"dual","status":"done"}"#,
        )
        .await;
        let proposal = json!({
            "id": "p-dual", "topic": "dual", "status": "passed", "revision": 1,
            "sources": ["chat-dual"], "baseline": { "head": "abc" },
            "candidate": { "title": "Dual", "goal": "Keep login",
                "checks": [{ "id": "AC-01", "condition": "Visible", "method": "Test" }] }
        })
        .to_string();
        record(&primary, "agent_proposal", "p-dual", &proposal).await;

        let req_digest = "c".repeat(64);
        primary
            .upsert_lead_intent(&sample_intent(
                "intent-dual",
                "dual",
                "chat-dual",
                "p-dual",
                "req-dual",
                &req_digest,
            ))
            .await
            .unwrap();

        // Simulate restart before confirmation: reopened store sees awaiting_confirmation (never auto-confirmed).
        let reopened = LocalSnapshotStore::open_path(&db_path).await.unwrap();
        let restored = reopened.list_active_lead_intents("repo").await.unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].state, "awaiting_confirmation");
        assert_eq!(restored[0].request_id.as_deref(), Some("req-dual"));
        assert!(reopened.lead_requests("repo").await.unwrap().is_empty());

        let proof = json!({
            "level": "L3", "policy": 0, "root": "root", "online": false, "cross": false,
            "chat": "chat-dual", "desktopConfirmed": true, "intentId": "intent-dual",
            "budget": 2, "requirementDigest": req_digest, "evidenceSpan": { "startByte": 0, "endByte": 8 }
        })
        .to_string();
        let ticket = primary
            .authorize_lead(Confirmation {
                request_id: Some("req-dual"),
                request_hash: Some("hash-ok"),
                intent_id: Some("intent-dual"),
                ..input("p-dual", &proposal, &proof, None)
            })
            .await
            .unwrap();

        // Concurrent redemption on two independent SQLite connections with same request_id + hash:
        // both succeed with the exact same task_id and create only one task.
        let (first, second) = tokio::join!(
            primary.authorize_lead(Confirmation {
                request_id: Some("req-dual"),
                request_hash: Some("hash-ok"),
                intent_id: Some("intent-dual"),
                ..input("p-dual", &proposal, &proof, Some(&ticket))
            }),
            secondary.authorize_lead(Confirmation {
                request_id: Some("req-dual"),
                request_hash: Some("hash-ok"),
                intent_id: Some("intent-dual"),
                ..input("p-dual", &proposal, &proof, Some(&ticket))
            })
        );
        let task_id = first.unwrap();
        assert_eq!(second.unwrap(), task_id);
        assert_eq!(reopened.lead_requests("repo").await.unwrap().len(), 1);
        assert!(
            reopened
                .list_active_lead_intents("repo")
                .await
                .unwrap()
                .is_empty()
        );

        // Conflicting payload with the same request_id on the second connection MUST fail with zero side effects.
        let conflict = secondary
            .authorize_lead(Confirmation {
                request_id: Some("req-dual"),
                request_hash: Some("hash-different"),
                intent_id: Some("intent-dual"),
                ..input("p-dual", &proposal, &proof, Some(&ticket))
            })
            .await;
        assert!(matches!(conflict, Err(Error::OrchestratorConflict(_))));
        assert_eq!(reopened.lead_requests("repo").await.unwrap().len(), 1);

        primary.close().await;
        secondary.close().await;
        reopened.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let mut file = db_path.as_os_str().to_os_string();
            file.push(suffix);
            let _ = std::fs::remove_file(file);
        }
    }
}
