//! On-demand failure metadata. Avoid caching raw job output or annotations.
use serde::{Deserialize, Serialize};

use super::{
    ERR_NETWORK, ERR_VALIDATION, GITHUB_ACCEPT_JSON, GITHUB_API_VERSION, GitHubClient, Url, Value,
    Zeroizing, github_err, map_github_http_error, map_reqwest_error, normalize_host,
    read_bounded_text, valid_head_sha, validate_repo_segment,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticInput {
    pub host: String,
    owner: String,
    repo: String,
    number: u64,
    head_sha: String,
    run_id: String,
    pub account_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticReport {
    steps: Vec<String>,
    annotations: Vec<Annotation>,
    partial: bool,
}

#[derive(Serialize)]
struct Annotation {
    path: String,
    line: u64,
    category: &'static str,
}

// Only return a classification, never interpolate arbitrary tool output into
// logs, an agent request or persisted history.
fn diagnostic_category(row: &Value) -> &'static str {
    let text = row["message"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect::<String>()
        .to_ascii_lowercase();
    for (pattern, label) in [
        ("timed out", "timeout"),
        ("timeout", "timeout"),
        ("assert", "assertion"),
        ("not found", "missing"),
        ("cannot find", "missing"),
        ("type error", "type"),
        ("not assignable", "type"),
        ("syntax", "syntax"),
        ("lint", "lint"),
        ("exit code", "exit"),
        ("failed to compile", "compile"),
    ] {
        if text.contains(pattern) {
            return label;
        }
    }
    "failure"
}

fn parse_annotation(row: &Value) -> Option<Annotation> {
    if row["annotation_level"] != "failure" {
        return None;
    }
    let path = row["path"].as_str()?;
    let line = row["start_line"].as_u64()?;
    if path.len() > 512
        || path.contains(['\\', ':', '?', '#'])
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|v| matches!(v, "" | "." | ".." | ".git"))
        || !(1..=10_000_000).contains(&line)
    {
        return None;
    }
    Some(Annotation {
        path: path.into(),
        line,
        category: diagnostic_category(row),
    })
}

fn job_id(run: &Value, host: &str, prefix: &str) -> Option<u64> {
    ["details_url", "html_url"].iter().find_map(|key| {
        let url = Url::parse(run[*key].as_str()?).ok()?;
        if url.scheme() != "https" || !url.host_str()?.eq_ignore_ascii_case(host) {
            return None;
        }
        let lower = url.path().to_ascii_lowercase();
        let path =
            lower.strip_prefix(&format!("/{}/actions/runs/", prefix.to_ascii_lowercase()))?;
        let (workflow, id) = path.split_once("/job/")?;
        workflow.parse::<u64>().ok()?;
        id.parse().ok()
    })
}

fn failed_steps(job: &Value, sha: &str, id: u64, check: u64) -> Option<Vec<String>> {
    if job["id"] != id
        || job["head_sha"] != sha
        || !job["check_run_url"]
            .as_str()?
            .ends_with(&format!("/check-runs/{check}"))
    {
        return None;
    }
    Some(
        job["steps"]
            .as_array()?
            .iter()
            .filter(|s| {
                matches!(
                    s["conclusion"].as_str(),
                    Some("failure" | "timed_out" | "cancelled")
                )
            })
            .filter_map(|s| {
                let name = s["name"].as_str()?;
                let lower = name.to_ascii_lowercase();
                if [
                    "token",
                    "password",
                    "secret",
                    "bearer",
                    "://",
                    "=",
                    "key:",
                    "ghp_",
                    "github_pat_",
                ]
                .iter()
                .any(|v| lower.contains(v))
                {
                    return Some(format!("#{}", s["number"].as_u64()?));
                }
                Some(name.chars().filter(|c| !c.is_control()).take(100).collect())
            })
            .take(16)
            .collect(),
    )
}

impl GitHubClient<'_> {
    async fn diagnostic_get(
        &self,
        host: &str,
        path: &str,
        token: &Zeroizing<String>,
    ) -> Result<Value, String> {
        let url = self.build_api_url(host, path, &[("per_page", "30".to_owned())])?;
        let response = self
            .http
            .get(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, host));
        }
        serde_json::from_str(&body).map_err(|_| github_err(ERR_NETWORK, "Invalid check response."))
    }

    pub(crate) async fn diagnose_check(
        &self,
        input: &DiagnosticInput,
        token: &Zeroizing<String>,
    ) -> Result<DiagnosticReport, String> {
        let host = normalize_host(&input.host)?;
        let owner = validate_repo_segment(&input.owner, "owner")?;
        let repo = validate_repo_segment(&input.repo, "repository")?;
        let invalid = || github_err(ERR_VALIDATION, "Check changed. Refresh the pull request.");
        let id = input.run_id.parse::<u64>().map_err(|_| invalid())?;
        if id == 0
            || input.number == 0
            || input.head_sha.len() != 40
            || valid_head_sha(Some(&input.head_sha)).is_none()
        {
            return Err(invalid());
        }
        let prefix = format!("{owner}/{repo}");
        let pr_path = format!("/repos/{prefix}/pulls/{}", input.number);
        let path = format!("/repos/{prefix}/check-runs/{id}");
        let (pr, run) = tokio::try_join!(
            self.diagnostic_get(&host, &pr_path, token),
            self.diagnostic_get(&host, &path, token)
        )?;
        if pr["number"] != input.number
            || pr["head"]["sha"] != input.head_sha
            || run["head_sha"] != input.head_sha
            || run["id"] != id
            || !matches!(
                run["conclusion"].as_str(),
                Some(
                    "failure"
                        | "error"
                        | "timed_out"
                        | "startup_failure"
                        | "stale"
                        | "action_required"
                )
            )
        {
            return Err(invalid());
        }
        let mut report = DiagnosticReport {
            steps: Vec::new(),
            annotations: Vec::new(),
            partial: false,
        };
        if let Some(job) = job_id(&run, &host, &prefix) {
            let job_path = format!("/repos/{prefix}/actions/jobs/{job}");
            match self
                .diagnostic_get(&host, &job_path, token)
                .await
                .ok()
                .and_then(|v| failed_steps(&v, &input.head_sha, job, id))
            {
                Some(steps) => report.steps = steps,
                None => report.partial = true,
            }
        }
        let count = run["output"]["annotations_count"].as_u64();
        if count != Some(0) {
            if let Ok(Value::Array(rows)) = self
                .diagnostic_get(&host, &format!("{path}/annotations"), token)
                .await
            {
                report.partial |= count != Some(rows.len() as u64) || rows.len() > 30;
                for row in rows
                    .iter()
                    .take(30)
                    .filter(|r| r["annotation_level"] == "failure")
                {
                    if let Some(note) = parse_annotation(row) {
                        report.annotations.push(note);
                    } else {
                        report.partial = true;
                    }
                }
            } else {
                report.partial = true;
            }
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn reads_only_the_expected_job_and_marks_partial_annotations() {
        const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let base = super::super::tests::spawn_mock_server(std::sync::Arc::new(|method, path, _| {
            assert_eq!(method, "GET");
            let value = match path.split('?').next().unwrap() {
                "/repos/org/shop/pulls/9" => json!({"number":9,"head":{"sha":HEAD}}),
                "/repos/org/shop/check-runs/8" => json!({"id":8,"head_sha":HEAD,"conclusion":"failure",
                    "output":{"annotations_count":45},"details_url":"https://github.com/org/shop/actions/runs/2/job/11"}),
                "/repos/org/shop/check-runs/8/annotations" => json!([{"path":"a.ts","annotation_level":"failure","start_line":9,"message":"type error with raw details"}]),
                "/repos/org/shop/actions/jobs/11" => json!({"id":11,"head_sha":HEAD,"check_run_url":"https://api.github.com/repos/org/shop/check-runs/8",
                    "steps":[{"number":1,"name":"test","conclusion":"failure"}]}),
                _ => return (404,vec![],"{}".into()),
            };
            (200,vec![],value.to_string())
        })).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        let mut input = DiagnosticInput {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "shop".into(),
            account_id: None,
            number: 9,
            head_sha: HEAD.into(),
            run_id: "8".into(),
        };
        let report = client.diagnose_check(&input, &token).await.unwrap();
        assert!(report.partial);
        assert_eq!(report.annotations[0].category, "type");
        assert_eq!(report.steps, vec!["test"]);
        input.head_sha = "b".repeat(40);
        assert!(client.diagnose_check(&input, &token).await.is_err());
    }

    #[test]
    fn redacts_output_and_validates_job_and_file_identity() {
        let mut note = json!({"path":"src/a.ts","start_line":5,"annotation_level":"failure","message":"Assertion failed: private data"});
        let parsed = parse_annotation(&note).unwrap();
        assert_eq!(parsed.category, "assertion");
        assert!(!serde_json::to_string(&parsed).unwrap().contains("private"));
        for path in ["../x.ts", "/file", "a?access=x", "a\\b"] {
            note["path"] = json!(path);
            assert!(parse_annotation(&note).is_none());
        }
        let job = json!({"id":7,"head_sha":"abc","check_run_url":"https://api.github.com/repos/a/b/check-runs/9","steps":[
            {"name":"test","conclusion":"failure"},{"name":"pass","conclusion":"success"},
            {"name":"Deploy token=private","number":3,"conclusion":"failure"}]});
        assert_eq!(failed_steps(&job, "abc", 7, 9).unwrap(), vec!["test", "#3"]);
        assert!(failed_steps(&job, "def", 7, 9).is_none());
        assert!(failed_steps(&job, "abc", 7, 10).is_none());
        let run = json!({"details_url":"https://github.com/a/b/actions/runs/42/job/7?x=y"});
        assert_eq!(job_id(&run, "github.com", "A/B"), Some(7));
        assert!(job_id(&run, "github.com", "a/c").is_none());
    }
}
