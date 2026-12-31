//! Fixed GraphQL operations for PR review. No caller-supplied queries or URLs.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::{
    ERR_NETWORK, ERR_VALIDATION, GitHubClient, github_err, map_github_http_error,
    map_reqwest_error, normalize_host, read_bounded_text, validate_repo_segment,
};
use crate::github::types::GitHubAccountSummary;

const SNAPSHOT: &str = include_str!("review.graphql");
const REPLY: &str = "mutation Reply($id: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) {
      comment { id }
    }
}";
const RESOLVE: &str = "mutation Resolve($id: ID!) {
    resolveReviewThread(input: {threadId: $id}) { thread { id isResolved } }
}";
const REVIEW: &str = "mutation Review($id: ID!, $commit: GitObjectID!, $body: String!) {
    addPullRequestReview(input: {pullRequestId: $id, commitOID: $commit, body: $body, event: COMMENT}) {
      pullRequestReview { id state }
    }
}";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewTarget {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub account_id: Option<String>,
    number: i32,
    base_sha: String,
    head_sha: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAction {
    version: String,
    kind: ActionKind,
    thread_id: Option<String>,
    body: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ActionKind {
    Reply,
    Resolve,
    Review,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSnapshot {
    account_id: String,
    viewer: String,
    version: String,
    pull: Pull,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection<T> {
    total_count: usize,
    nodes: Vec<T>,
}

#[derive(Serialize, Deserialize)]
struct Author {
    login: String,
}

#[derive(Serialize, Deserialize)]
struct Commit {
    oid: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Comment {
    id: String,
    author: Option<Author>,
    body: String,
    url: String,
    updated_at: String,
    original_commit: Option<Commit>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
struct Thread {
    id: String,
    path: String,
    line: Option<u32>,
    diff_side: String,
    original_line: Option<u32>,
    is_resolved: bool,
    is_outdated: bool,
    viewer_can_reply: bool,
    viewer_can_resolve: bool,
    comments: Connection<Comment>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Protection {
    requires_status_checks: bool,
    required_status_check_contexts: Option<Vec<String>>,
    requires_approving_reviews: bool,
    required_approving_review_count: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaseRef {
    branch_protection_rule: Option<Protection>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    name: String,
    is_required: bool,
    status: Option<String>,
    conclusion: Option<String>,
    state: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Rollup {
    contexts: Connection<Check>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pull {
    id: String,
    number: i32,
    head_sha: String,
    base_sha: String,
    updated_at: String,
    state: String,
    is_draft: bool,
    locked: bool,
    mergeable: String,
    merge_state_status: String,
    review_decision: Option<String>,
    base_ref: Option<BaseRef>,
    status_check_rollup: Option<Rollup>,
    review_threads: Connection<Thread>,
}

fn stale() -> String {
    github_err(
        ERR_VALIDATION,
        "Review target, discussion or permissions changed. Refresh the PR.",
    )
}

fn unavailable() -> String {
    github_err(
        ERR_NETWORK,
        "Could not verify the GitHub review. Check repository access and GraphQL support.",
    )
}

fn uncertain() -> String {
    github_err(
        "comment_unconfirmed",
        "Check the PR on GitHub before retrying this action.",
    )
}

fn valid_oid(oid: &str) -> bool {
    oid.len() == 40 && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

impl ReviewTarget {
    fn variables(&self) -> Result<Value, String> {
        if self.number <= 0 || !valid_oid(&self.head_sha) || !valid_oid(&self.base_sha) {
            return Err(stale());
        }
        Ok(json!({
            "owner": validate_repo_segment(&self.owner, "owner")?,
            "repo": validate_repo_segment(&self.repo, "repository")?,
            "number": self.number,
        }))
    }

    fn parse(
        &self,
        data: &Value,
        account: &GitHubAccountSummary,
    ) -> Result<ReviewSnapshot, String> {
        let repository = &data["repository"];
        let expected = format!("{}/{}", self.owner, self.repo);
        if !repository["nameWithOwner"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(&expected))
            || !data["viewer"]["login"]
                .as_str()
                .is_some_and(|login| login.eq_ignore_ascii_case(&account.login))
        {
            return Err(stale());
        }
        let pull = Pull::deserialize(&repository["pullRequest"]).map_err(|_| unavailable())?;
        if pull.number != self.number
            || pull.base_sha != self.base_sha
            || pull.head_sha != self.head_sha
            || pull.id.is_empty()
            || pull
                .review_threads
                .nodes
                .iter()
                .any(|t| t.id.is_empty() || t.comments.nodes.is_empty())
        {
            return Err(stale());
        }
        // Bind confirmation to all visible feedback and rights, without persisting comment text.
        let version = serde_json::to_vec(&(
            &account.id,
            &pull.id,
            &pull.updated_at,
            &pull.head_sha,
            &pull.base_sha,
            &pull.review_threads,
        ))
        .map_err(|_| unavailable())?;
        Ok(ReviewSnapshot {
            account_id: account.id.clone(),
            viewer: account.login.clone(),
            version: hex::encode(Sha256::digest(version)),
            pull,
        })
    }
}

impl ReviewAction {
    fn mutation(
        &self,
        target: &ReviewTarget,
        snapshot: &ReviewSnapshot,
    ) -> Result<(&'static str, Value), String> {
        let pull = &snapshot.pull;
        if target.account_id.as_deref() != Some(snapshot.account_id.as_str())
            || pull.number != target.number
            || pull.head_sha != target.head_sha
            || pull.base_sha != target.base_sha
            || self.version != snapshot.version
            || pull.locked
            || pull.state != "OPEN"
        {
            return Err(stale());
        }
        let thread = || {
            pull.review_threads
                .nodes
                .iter()
                .find(|thread| {
                    Some(&thread.id) == self.thread_id.as_ref()
                        && !thread.is_resolved
                        && thread.comments.nodes.len() == thread.comments.total_count
                })
                .ok_or_else(stale)
        };
        let text = || {
            self.body
                .as_deref()
                .filter(|body| {
                    !body.trim().is_empty() && body.len() <= 32_000 && !body.contains('\0')
                })
                .ok_or_else(stale)
        };
        match self.kind {
            ActionKind::Review if self.thread_id.is_none() => Ok((
                REVIEW,
                json!({
                    "id": pull.id, "commit": pull.head_sha, "body": text()?,
                }),
            )),
            ActionKind::Reply if thread()?.viewer_can_reply => {
                Ok((REPLY, json!({"id": thread()?.id, "body": text()?})))
            }
            ActionKind::Resolve if thread()?.viewer_can_resolve && self.body.is_none() => {
                Ok((RESOLVE, json!({"id": thread()?.id})))
            }
            _ => Err(stale()),
        }
    }

    fn confirms(&self, data: &Value) -> bool {
        match self.kind {
            ActionKind::Reply => data["addPullRequestReviewThreadReply"]["comment"]["id"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            ActionKind::Review => {
                let review = &data["addPullRequestReview"]["pullRequestReview"];
                review["id"].as_str().is_some_and(|s| !s.is_empty())
                    && review["state"] == "COMMENTED"
            }
            ActionKind::Resolve => {
                let thread = &data["resolveReviewThread"]["thread"];
                thread["isResolved"] == true && thread["id"].as_str() == self.thread_id.as_deref()
            }
        }
    }
}

impl GitHubClient<'_> {
    async fn graphql(
        &self,
        host: &str,
        query: &'static str,
        variables: Value,
        token: &Zeroizing<String>,
    ) -> Result<Value, String> {
        let clean_host = normalize_host(host)?;
        let base = self.api_base(&clean_host);
        let base = base
            .strip_suffix("/api/v3")
            .map_or_else(|| base.clone(), |root| format!("{root}/api"));
        let response = self
            .http
            .post(format!("{base}/graphql"))
            .bearer_auth(token.as_str())
            .json(&json!({"query":query, "variables":variables}))
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
        }
        let mut result = serde_json::from_str::<Value>(&body).map_err(|_| unavailable())?;
        // Never forward raw GraphQL errors or accept partial results as complete.
        if !result["errors"].is_null() || !result["data"].is_object() {
            return Err(unavailable());
        }
        Ok(result["data"].take())
    }

    pub(crate) async fn review_snapshot(
        &self,
        target: &ReviewTarget,
        account: &GitHubAccountSummary,
        token: &Zeroizing<String>,
    ) -> Result<ReviewSnapshot, String> {
        let data = self
            .graphql(&target.host, SNAPSHOT, target.variables()?, token)
            .await?;
        target.parse(&data, account)
    }

    pub(crate) async fn submit_review_action(
        &self,
        target: &ReviewTarget,
        snapshot: &ReviewSnapshot,
        action: &ReviewAction,
        token: &Zeroizing<String>,
    ) -> Result<(), String> {
        let (query, variables) = action.mutation(target, snapshot)?;
        let data = self
            .graphql(&target.host, query, variables, token)
            .await
            .map_err(|_| uncertain())?;
        if action.confirms(&data) {
            Ok(())
        } else {
            Err(uncertain())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use super::*;
    use crate::github::{client::tests::spawn_mock_server, types::GitHubAccountSource};

    fn fixture() -> (ReviewTarget, GitHubAccountSummary, Value) {
        let target = ReviewTarget {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            number: 12,
            head_sha: "a".repeat(40),
            base_sha: "b".repeat(40),
            account_id: Some("account".into()),
        };
        let account = GitHubAccountSummary {
            id: "account".into(),
            login: "reader".into(),
            host: "github.com".into(),
            source: GitHubAccountSource::Pat,
            scopes: vec![],
            avatar_url: None,
            updated_at: String::new(),
        };
        let data = json!({
            "viewer":{"login":"reader"},
            "repository":{"nameWithOwner":"org/app","pullRequest":{
                "number":12,"id":"pr","headSha":target.head_sha,"baseSha":target.base_sha,"updatedAt":"now",
                "state":"OPEN","locked":false,"isDraft":false,"mergeStateStatus":"BLOCKED","mergeable":"UNKNOWN",
                "reviewDecision":"REVIEW_REQUIRED",
                "statusCheckRollup":{"contexts":{"totalCount":1,"nodes":[{"name":"test","isRequired":true,"state":"PENDING"}]}},
                "reviewThreads":{"totalCount":1,"nodes":[{
                    "id":"thread","path":"a.rs","line":3,"diffSide":"RIGHT","originalLine":2,
                    "isResolved":false,"isOutdated":false,"viewerCanReply":true,"viewerCanResolve":true,
                    "comments":{"totalCount":1,"nodes":[{"id":"comment","updatedAt":"now","url":"https://github.com/org/app/pull/12","body":"fix","author":null}]}
                }]}
            }}
        });
        (target, account, data)
    }

    #[test]
    fn binds_preview_to_repository_viewer_head_and_exact_thread() {
        let (target, account, data) = fixture();
        let snapshot = target.parse(&data, &account).unwrap();
        let mut action = ReviewAction {
            version: snapshot.version.clone(),
            kind: ActionKind::Reply,
            thread_id: Some("thread".into()),
            body: Some("done".into()),
        };
        let (query, args) = action.mutation(&target, &snapshot).unwrap();
        assert_eq!(query, REPLY);
        assert_eq!(args["id"], "thread");
        assert_eq!(args["body"], "done");
        for path in [
            "/viewer/login",
            "/repository/nameWithOwner",
            "/repository/pullRequest/headSha",
            "/repository/pullRequest/baseSha",
        ] {
            let mut next = data.clone();
            *next.pointer_mut(path).unwrap() = json!("other");
            assert!(target.parse(&next, &account).is_err());
        }
        let mut changed = data.clone();
        changed["repository"]["pullRequest"]["reviewThreads"]["nodes"][0]["comments"]["nodes"][0]
            ["body"] = json!("edited");
        assert!(
            action
                .mutation(&target, &target.parse(&changed, &account).unwrap())
                .is_err()
        );
        action.thread_id = Some("foreign".into());
        assert!(action.mutation(&target, &snapshot).is_err());
        action.thread_id = None;
        action.kind = ActionKind::Review;
        let (query, args) = action.mutation(&target, &snapshot).unwrap();
        assert_eq!(query, REVIEW);
        assert_eq!(args["commit"], target.head_sha);
        action.body = Some(" ".into());
        assert!(action.mutation(&target, &snapshot).is_err());
    }

    #[test]
    fn resolution_requires_a_complete_resolvable_thread_and_matching_receipt() {
        let (target, account, data) = fixture();
        let mut snapshot = target.parse(&data, &account).unwrap();
        let action = ReviewAction {
            version: snapshot.version.clone(),
            kind: ActionKind::Resolve,
            thread_id: Some("thread".into()),
            body: None,
        };
        assert_eq!(action.mutation(&target, &snapshot).unwrap().0, RESOLVE);
        assert!(
            !action.confirms(
                &json!({"resolveReviewThread":{"thread":{"id":"other","isResolved":true}}})
            )
        );
        assert!(action.confirms(
            &json!({"resolveReviewThread":{"thread":{"id":"thread","isResolved":true}}})
        ));
        snapshot.pull.review_threads.nodes[0].viewer_can_resolve = false;
        assert!(action.mutation(&target, &snapshot).is_err());
        snapshot.pull.review_threads.nodes[0].viewer_can_resolve = true;
        snapshot.pull.review_threads.nodes[0].comments.total_count = 2;
        assert!(action.mutation(&target, &snapshot).is_err());
        snapshot.pull.review_threads.nodes[0].comments.total_count = 1;
        snapshot.pull.review_threads.nodes[0].is_resolved = true;
        assert!(action.mutation(&target, &snapshot).is_err());
    }

    #[tokio::test]
    async fn partial_graphql_and_lost_receipts_never_confirm_or_retry() {
        let (target, account, data) = fixture();
        let requests = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&requests);
        let base = spawn_mock_server(Arc::new(move |method, path, request| {
            assert_eq!(method, "POST");
            assert_eq!(path, "/graphql");
            let result = match count.fetch_add(1, Ordering::SeqCst) {
                0 => json!({"data":data,"errors":[{"message":"partial"}]}),
                1 => json!({"data":data}),
                _ => {
                    assert!(request.contains("mutation Reply"));
                    json!({"data":null})
                }
            };
            (200, vec![], result.to_string())
        }))
        .await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new(String::from("fixture"));
        assert!(
            client
                .review_snapshot(&target, &account, &token)
                .await
                .is_err()
        );
        let snapshot = client
            .review_snapshot(&target, &account, &token)
            .await
            .unwrap();
        let action = ReviewAction {
            version: snapshot.version.clone(),
            kind: ActionKind::Reply,
            thread_id: Some("thread".into()),
            body: Some("done".into()),
        };
        let result = client
            .submit_review_action(&target, &snapshot, &action, &token)
            .await;
        assert!(result.unwrap_err().starts_with("comment_unconfirmed::"));
        assert_eq!(requests.load(Ordering::SeqCst), 3);
    }
}
