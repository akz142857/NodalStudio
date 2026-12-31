//! A merge badge or a cached task is never sufficient proof for deleting a branch.
use super::{
    CacheFetchMode, GitHubClient, GitHubState, Value, Zeroizing, normalize_host,
    validate_repo_segment,
};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergedPull {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub account_id: Option<String>,
    pub number: u64,
    pub head_sha: String,
    pub head_ref: String,
    pub base_ref: String,
}

impl MergedPull {
    fn verify(&self, data: &Value) -> Option<String> {
        let full_name = format!("{}/{}", self.owner, self.repo);
        let matches_repo = |key: &str| {
            data.pointer(key)
                .and_then(Value::as_str)
                .is_some_and(|s| s.eq_ignore_ascii_case(&full_name))
        };
        let field = |key| data.pointer(key).and_then(Value::as_str);
        let merge = field("/merge_commit_sha")?;
        if data["merged"] != true
            || data["state"] != "closed"
            || data["number"].as_u64()? != self.number
            || self.head_ref.eq_ignore_ascii_case(&self.base_ref)
            || field("/base/repo/default_branch")?.eq_ignore_ascii_case(&self.head_ref)
            || !matches_repo("/base/repo/full_name")
            || !matches_repo("/head/repo/full_name")
            || data.pointer("/base/repo/id")?.as_u64()?
                != data.pointer("/head/repo/id")?.as_u64()?
            || field("/base/ref")? != self.base_ref
            || field("/head/ref")? != self.head_ref
            || field("/head/sha")? != self.head_sha
            || ![merge, &self.head_sha]
                .iter()
                .all(|sha| sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return None;
        }
        Some(merge.to_owned())
    }
}

impl GitHubClient<'_> {
    pub(crate) async fn verify_merged_pull(
        &self,
        state: &GitHubState,
        account: &str,
        token: &Zeroizing<String>,
        target: &MergedPull,
    ) -> Result<String, String> {
        let host = normalize_host(&target.host)?;
        let owner = validate_repo_segment(&target.owner, "owner")?;
        let repo = validate_repo_segment(&target.repo, "repository")?;
        let path = format!("/repos/{owner}/{repo}/pulls/{}", target.number);
        let url = self.build_api_url(&host, &path, &[])?;
        let response = self
            .get_json_cached(
                state,
                account,
                token,
                &host,
                url,
                CacheFetchMode::ForceRefresh,
            )
            .await?;
        target
            .verify(&response.value)
            .ok_or_else(|| "closeout_unverified".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_merge_repository_and_both_refs() {
        let item = MergedPull {
            host: "github.com".into(),
            owner: "Team".into(),
            repo: "demo".into(),
            account_id: None,
            number: 9,
            head_sha: "a".repeat(40),
            head_ref: "fix".into(),
            base_ref: "main".into(),
        };
        let repo = json!({"id": 1, "full_name": "team/demo", "default_branch": "main"});
        let data = json!({"merged": true, "state":"closed","merge_commit_sha": "b".repeat(40), "number":9,
            "base":{"repo":repo,"ref":"main"}, "head":{"repo":repo,"ref":"fix","sha":item.head_sha}});
        assert_eq!(item.verify(&data), Some("b".repeat(40)));
        for (path, value) in [
            ("/merged", json!(false)),
            ("/head/repo/id", json!(2)),
            ("/base/repo/full_name", json!("team/other")),
            ("/head/sha", json!("c".repeat(40))),
            ("/head/ref", json!("main")),
            ("/base/ref", json!("work")),
            ("/base/repo/default_branch", json!("fix")),
            ("/merge_commit_sha", json!("abc")),
        ] {
            let mut changed = data.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert!(item.verify(&changed).is_none(), "{path}");
        }
    }
}
