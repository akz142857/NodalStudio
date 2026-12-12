use serde::{Deserialize, Serialize};

use super::{
    CacheFetchMode, CachedFetchResult, DateTime, ERR_NETWORK, ERR_VALIDATION, GitHubClient,
    GitHubState, Utc, Value, Zeroizing, github_err, normalize_host, valid_head_sha,
    validate_repo_segment,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagingInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub sha: String,
    pub branch: String,
    pub workflow: String,
    pub artifacts: Vec<String>,
    pub account_id: Option<String>,
    #[serde(default)]
    pub background: bool,
    #[serde(default)]
    pub cache_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagingStatus {
    sha: String,
    fetched_at: String,
    run: Option<WorkflowRun>,
    artifacts: Vec<Artifact>,
}

#[derive(Clone, Deserialize, Serialize)]
struct WorkflowRun {
    id: u64,
    status: String,
    conclusion: Option<String>,
    #[serde(skip_serializing)]
    run_number: u64,
    #[serde(skip_serializing)]
    run_attempt: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct Artifact {
    name: String,
    expires_at: DateTime<Utc>,
    #[serde(skip_serializing)]
    created_at: DateTime<Utc>,
    #[serde(skip_serializing)]
    expired: bool,
}

fn array<'a>(response: &'a CachedFetchResult, key: &str) -> Result<&'a [Value], String> {
    response
        .value
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| github_err(ERR_NETWORK, "GitHub returned an invalid Actions response."))
}

fn workflow_run(values: &[Value], input: &PackagingInput, repo: &str) -> Option<WorkflowRun> {
    values
        .iter()
        .filter(|value| {
            value["head_sha"].as_str() == Some(&input.sha)
                && value["head_branch"].as_str() == Some(&input.branch)
                && value
                    .pointer("/head_repository/full_name")
                    .and_then(Value::as_str)
                    .is_some_and(|head| head.eq_ignore_ascii_case(repo))
        })
        .filter_map(|value| WorkflowRun::deserialize(value).ok())
        .max_by_key(|run| run.run_number)
}

fn available_artifact(
    value: &Value,
    names: &[String],
    since: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Option<Artifact> {
    let artifact = Artifact::deserialize(value).ok()?;
    (!artifact.expired
        && artifact.expires_at > now
        && since.is_none_or(|since| artifact.created_at >= since)
        && names.contains(&artifact.name))
    .then_some(artifact)
}

impl GitHubClient<'_> {
    pub(in crate::github) async fn get_packaging_status(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        input: &PackagingInput,
    ) -> Result<PackagingStatus, String> {
        let host = normalize_host(&input.host)?;
        let owner = validate_repo_segment(&input.owner, "owner")?;
        let repo = validate_repo_segment(&input.repo, "repository")?;
        let workflow = validate_repo_segment(&input.workflow, "workflow")?;
        let Some(sha) = valid_head_sha(Some(&input.sha)).filter(|sha| matches!(sha.len(), 40 | 64))
        else {
            return Err(github_err(
                ERR_VALIDATION,
                "A full merge commit SHA is required.",
            ));
        };
        let repository = format!("{owner}/{repo}");
        let path = format!("/repos/{repository}/actions");
        let mode = if input.cache_only {
            CacheFetchMode::CacheOnly
        } else {
            CacheFetchMode::ForceRefresh
        };
        let fetch = async |suffix: &str, query: &[(&str, String)]| {
            let url = self.build_api_url(&host, &format!("{path}/{suffix}"), query)?;
            self.get_json_cached(state, account_id, token, &host, url, mode)
                .await
        };
        let response = fetch(
            &format!("workflows/{workflow}/runs"),
            &[
                ("head_sha", sha.to_owned()),
                ("branch", input.branch.clone()),
                ("per_page", "100".into()),
            ],
        )
        .await?;
        let run = workflow_run(array(&response, "workflow_runs")?, input, &repository);
        let mut result = PackagingStatus {
            sha: sha.to_owned(),
            fetched_at: response.fetched_at,
            run,
            artifacts: Vec::new(),
        };
        let Some(run) = result.run.as_ref().filter(|run| {
            run.status == "completed" && run.conclusion.as_deref() == Some("success")
        }) else {
            return Ok(result);
        };

        // The artifact endpoint spans all attempts. Use the latest attempt's
        // start time so leftover artifacts from an older run cannot pass.
        let since = if run.run_attempt > 1 {
            let attempt = fetch(
                &format!("runs/{}/attempts/{}", run.id, run.run_attempt),
                &[],
            )
            .await?;
            Some(
                attempt.value["run_started_at"]
                    .as_str()
                    .and_then(|value| value.parse::<DateTime<Utc>>().ok())
                    .ok_or_else(|| {
                        github_err(
                            ERR_NETWORK,
                            "GitHub omitted the workflow attempt start time.",
                        )
                    })?,
            )
        } else {
            None
        };
        let artifact_path = format!("runs/{}/artifacts", run.id);
        let mut page = 1;
        let now = Utc::now();
        loop {
            let response = fetch(
                &artifact_path,
                &[("page", page.to_string()), ("per_page", "100".into())],
            )
            .await?;
            for artifact in array(&response, "artifacts")?
                .iter()
                .filter_map(|value| available_artifact(value, &input.artifacts, since, now))
            {
                if !result
                    .artifacts
                    .iter()
                    .any(|existing| existing.name == artifact.name)
                {
                    result.artifacts.push(artifact);
                }
            }
            result.fetched_at = response.fetched_at;
            if result.artifacts.len() == input.artifacts.len() {
                break;
            }
            let Some(next) = response.next_page.filter(|next| *next > page) else {
                break;
            };
            page = next;
        }
        Ok(result)
    }
}
