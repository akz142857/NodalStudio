//! Device-only receipts. Never infer an execution grant from a workspace record.
use crate::{LocalSnapshotStore, SnapshotStoreError as Error, pipeline_store::PipelinePlan};
use chrono::Utc;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

type Tx<'a> = Transaction<'a, Sqlite>;
type Result<T> = std::result::Result<T, Error>;

pub(crate) async fn ensure_tables(pool: &SqlitePool) -> Result<()> {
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
    CREATE VIEW IF NOT EXISTS local_lead_permits AS
        SELECT l.repo, l.task_id, l.plan, l.version
        FROM local_lead_requests l JOIN workspace_records w
          ON w.scope_key=l.repo AND w.entity_type='agent_task' AND w.record_key=l.task_id
          AND w.workspace_id='personal' AND w.deleted_at IS NULL AND w.status='open'
        WHERE l.state='queued' AND json_valid(w.payload_json)
          AND json_extract(w.payload_json,'$.revision')=l.task_revision
          AND json_extract(w.payload_json,'$.goal')=json_extract(l.task,'$.goal')
          AND json_extract(w.payload_json,'$.acceptanceCriteria')=json_extract(l.task,'$.acceptanceCriteria')
          AND json_extract(w.payload_json,'$.deviceWorktreePath')=json_extract(l.task,'$.deviceWorktreePath')
          AND json_extract(w.payload_json,'$.options')=json_extract(l.task,'$.options')
          AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=l.repo),0)
            =json_extract(l.proof,'$.policy');").execute(pool).await?;
    Ok(())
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
    Ok(
        json!({"id":id,"repoKey":repo,"title":body["title"],"goal":goal,"acceptanceCriteria":checks.join("\n"),
        "stage":"plan","revision":old.map_or(1,|o|o.task_revision+1),
        "deviceWorktreePath":prior["deviceWorktreePath"],"baseCommit":base,"targetCommit":null,
        "isWorktreeSnapshot":false,"diffFingerprint":null,"contextPaths":[],
        "createdAt":prior["createdAt"].as_str().unwrap_or(&now),"updatedAt":now,
        "options":{"priority":0,"autonomy":level,"confirmEach":level=="L1",
          "autonomousRecovery":level=="L4","onlineDependencies":proof["online"],"crossEngineRecovery":proof["cross"]}}),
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
    require(
        turn["topic"] == topic
            && turn["status"] == "done"
            && (turn["standalone"] == true) == standalone
            && (if turn["reuses"].is_null() {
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
    pub async fn authorize_lead(&self, input: Confirmation<'_>) -> Result<String> {
        let Confirmation {
            repo,
            scope,
            proposal,
            snapshot,
            proof,
            ticket,
        } = input;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let p: Value = serde_json::from_str(snapshot)?;
        let terms: Value = serde_json::from_str(proof)?;
        let topic = p["topic"].as_str().ok_or_else(changed)?;
        let rev = p["revision"].as_i64().ok_or_else(changed)?;
        if let Some(ticket)=ticket && let Some(task)=sqlx::query_scalar::<_,String>(
            "SELECT task_id FROM local_lead_requests WHERE repo=? AND proposal=? AND ticket=? AND proof=?")
            .bind(repo).bind(proposal).bind(ticket).bind(proof).fetch_optional(&mut *tx).await? {
            return Ok(task);
        }
        // Only the exact live user turn requesting unchanged execution may
        // follow a reviewed snapshot. Any other message invalidates it.
        let valid:bool=sqlx::query_scalar("SELECT EXISTS(
            SELECT 1 FROM workspace_records w WHERE entity_type='agent_proposal' AND scope_key=?1
            AND workspace_id='personal' AND visibility='personal' AND deleted_at IS NULL AND record_key=?2 AND payload_json=?3
            AND NOT EXISTS (SELECT 1 FROM workspace_records n WHERE n.entity_type='agent_proposal'
              AND n.scope_key=?1 AND n.workspace_id='personal' AND n.deleted_at IS NULL AND n.record_key<>?2
              AND json_extract(n.payload_json,'$.topic')=?4 AND json_extract(n.payload_json,'$.revision')>=?5)
            AND (SELECT count(*) FROM workspace_records d WHERE d.scope_key=?1 AND d.entity_type='agent_discussion'
              AND d.workspace_id='personal' AND d.deleted_at IS NULL AND json_extract(d.payload_json,'$.topic')=?4
              AND json_extract(d.payload_json,'$.status')<>'stopped'
              AND NOT (d.record_key IS ?8 AND json_extract(d.payload_json,'$.reuses') IS ?2
                AND json_extract(d.payload_json,'$.status')='done'))=json_array_length(?3,'$.sources')
            AND NOT EXISTS(SELECT 1 FROM json_each(?3,'$.sources') s WHERE NOT EXISTS (
              SELECT 1 FROM workspace_records d WHERE d.scope_key=?1 AND d.entity_type='agent_discussion'
              AND d.workspace_id='personal' AND d.deleted_at IS NULL AND d.record_key=s.value
              AND json_extract(d.payload_json,'$.topic')=?4 AND json_extract(d.payload_json,'$.status')<>'stopped'))
            AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=?6),0)=?7)")
            .bind(scope).bind(proposal).bind(snapshot).bind(topic).bind(rev).bind(repo).bind(terms["policy"].as_i64()).bind(terms["chat"].as_str())
            .fetch_one(&mut *tx).await?;
        require(valid && p["id"] == proposal && p["status"] == "passed")?;
        validate_chat(&mut tx, scope, topic, &p, &terms).await?;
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
        sqlx::query("INSERT INTO local_lead_requests(repo,topic,proposal,revision,task_id,task_revision,ticket,proof,snapshot,task,state)
            VALUES(?,?,?,?,?,?,?,?,?,?,'pending')").bind(repo).bind(topic).bind(proposal).bind(rev).bind(task["id"].as_str())
            .bind(task["revision"].as_i64()).bind(ticket).bind(proof).bind(snapshot).bind(task.to_string()).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(task["id"].as_str().ok_or_else(changed)?.to_owned())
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
        sqlx::query_as("UPDATE local_lead_requests SET state='planning',run=?1,owner=?2
            WHERE repo=?3 AND proposal=?4 AND (state='pending' OR (?5 AND (state='blocked' OR (state IN ('planning','waiting') AND owner<>?2))))
            AND COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=?3),0)=json_extract(proof,'$.policy')
            RETURNING *").bind(run).bind(owner).bind(repo).bind(id).bind(retry)
            .fetch_optional(&self.pool).await?.ok_or_else(changed)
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
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut task: Value = serde_json::from_str(&request.task)?;
        let old = &task["deviceWorktreePath"];
        require(old.is_null() || old == path)?;
        task["deviceWorktreePath"] = json!(path);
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
            .bind(repo).bind(task).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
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
            && cfg["options"]["budget"].is_null()
            && cfg["options"]["collaboration"].is_null(),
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
}
