//! Project-scoped, device-local agent conversation index.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use snapshot_store::{
    LocalSnapshotStore, SnapshotStoreError,
    local_agent_sessions::{LocalAgentSession, LocalAgentSessionState, SessionUpdate},
};
use tauri::{AppHandle, Manager, State};

use crate::{
    AppState,
    code_view::review::{ReviewState, local_folder_key, open_agent_checkout},
    file_access::normalize_path,
    safe_store_error,
};

pub(crate) struct SessionWorktree {
    pub path: PathBuf,
    pub branch: Option<String>,
    pub identity: String,
    created_at_seconds: Option<i64>,
    birth_times_known: bool,
}

impl SessionWorktree {
    fn new(
        path: PathBuf,
        branch: Option<String>,
        admin_dir: Option<&Path>,
    ) -> Result<Self, String> {
        fn birth(path: &Path) -> Option<std::time::Duration> {
            path.metadata()
                .ok()?
                .created()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
        }
        let root_key = local_folder_key(&path)?;
        let root_birth = birth(&path);
        let admin_key = admin_dir.map(local_folder_key).transpose()?;
        let admin_birth = admin_dir.and_then(birth);
        let identity = format!(
            "{}:{}:{}:{}",
            root_key,
            admin_key.as_deref().unwrap_or("folder"),
            root_birth.map_or(0, |time| time.as_nanos()),
            admin_birth.map_or(0, |time| time.as_nanos())
        );
        let created_at_seconds = root_birth
            .max(admin_birth)
            .and_then(|time| i64::try_from(time.as_secs()).ok());
        let birth_times_known =
            root_birth.is_some() && (admin_dir.is_none() || admin_birth.is_some());
        Ok(Self {
            path,
            branch,
            identity,
            created_at_seconds,
            birth_times_known,
        })
    }

    pub(crate) fn compare_native_age(
        &self,
        provider_created_ms: Option<i64>,
    ) -> Option<std::cmp::Ordering> {
        Some(
            provider_created_ms?
                .div_euclid(1000)
                .cmp(&self.created_at_seconds?),
        )
    }
}

pub(crate) struct ProjectScope {
    pub repository_id: String,
    pub worktrees: Vec<SessionWorktree>,
}

impl ProjectScope {
    fn execution_cwd<'a>(&self, row: &'a LocalAgentSession) -> Result<&'a str, String> {
        if row.source == "history" {
            return Err("Historical run has no verified continuation.".into());
        }
        let cwd = row
            .cwd
            .as_deref()
            .ok_or("Original conversation directory is unavailable.")?;
        let tree = self
            .match_cwd(Path::new(cwd))
            .ok_or("Original conversation directory is unavailable.")?;
        if row.worktree_id.as_deref() != Some(tree.identity.as_str())
            || row.worktree_path.as_deref().map(Path::new) != Some(tree.path.as_path())
        {
            return Err("The original checkout could not be verified. Open a new conversation in the current worktree.".into());
        }
        Ok(cwd)
    }

    async fn find_task_session(
        &self,
        store: &LocalSnapshotStore,
        task_id: &str,
        role_id: &str,
        worktree_path: &Path,
        for_delegation: bool,
    ) -> Result<Option<LocalAgentSession>, SnapshotStoreError> {
        let path = normalize_path(worktree_path);
        let sessions = store
            .task_local_agent_sessions(
                &self.repository_id,
                task_id,
                role_id,
                &path.to_string_lossy(),
                for_delegation,
            )
            .await?;
        let mut current = sessions.into_iter().filter(|session| {
            session.profile == engine_profile(&session.engine)
                && self.execution_cwd(session).is_ok()
        });
        let first = current.next();
        Ok(if current.next().is_some() {
            None
        } else {
            first
        })
    }

    pub fn match_cwd(&self, path: &Path) -> Option<&SessionWorktree> {
        if !path.is_absolute() || !path.is_dir() {
            return None;
        }
        let path = path.canonicalize().ok()?;
        let tree = self
            .worktrees
            .iter()
            .filter(|tree| path.starts_with(&tree.path))
            .max_by_key(|tree| tree.path.components().count())?;
        // A nested clone, submodule or a directory with a broken Git marker is a different scope.
        if path
            .ancestors()
            .take_while(|p| *p != tree.path)
            .any(|p| p.join(".git").symlink_metadata().is_ok())
        {
            return None;
        }
        Some(tree)
    }
}

fn repository_anchor(path: &Path) -> Result<(PathBuf, Option<git2::Repository>), String> {
    let root = path
        .canonicalize()
        .map_err(|_| "Project directory is unavailable.")?;
    if !root.is_dir() {
        return Err("Project directory is unavailable.".into());
    }
    match root.join(".git").symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((root, None)),
        Err(_) => return Err("Git directory is unavailable.".into()),
        Ok(_) => {}
    }
    let repo =
        open_agent_checkout(&root).map_err(|_| "Cannot identify the project's Git directory.")?;
    let common = repo
        .commondir()
        .canonicalize()
        .map_err(|_| "Git common directory is unavailable.")?;
    Ok((common, Some(repo)))
}

// Keep launch validation independent of the number of linked worktrees.
#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn same_project_checkout(project: &Path, checkout: &Path) -> Result<bool, String> {
    let (anchor, repository) = repository_anchor(project)?;
    let (other_anchor, other_repository) = repository_anchor(checkout)?;
    Ok(anchor == other_anchor && repository.is_some() == other_repository.is_some())
}

// The launcher holds the worktree activity gate. Recheck only the bound checkout.
#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn recheck_execution_checkout(
    row: &LocalAgentSession,
    cwd: &Path,
) -> Result<(), String> {
    let root = Path::new(
        row.worktree_path
            .as_deref()
            .ok_or("Original conversation checkout is unavailable.")?,
    )
    .canonicalize()
    .map_err(|_| "Original conversation checkout is unavailable.")?;
    let (anchor, repo) = repository_anchor(&root)?;
    let admin = repo
        .as_ref()
        .map(|repo| repo.path().canonicalize())
        .transpose()
        .map_err(|_| "Original conversation Git directory is unavailable.")?;
    let scope = ProjectScope {
        repository_id: local_folder_key(&anchor)?,
        worktrees: vec![SessionWorktree::new(root, None, admin.as_deref())?],
    };
    let original_cwd = scope.execution_cwd(row)?;
    if scope.repository_id != row.repository_id
        || cwd.canonicalize().ok().as_deref() != Some(Path::new(original_cwd))
    {
        return Err(
            "session_mismatch::The launch target is no longer the original checkout.".into(),
        );
    }
    Ok(())
}

pub(crate) fn project_scope(path: &Path) -> Result<ProjectScope, String> {
    let (common, repo) = repository_anchor(path)?;
    let repository_id = local_folder_key(&common)?;
    let Some(repo) = repo else {
        return Ok(ProjectScope {
            repository_id,
            worktrees: vec![SessionWorktree::new(common, None, None)?],
        });
    };
    let mut trees = Vec::new();
    let mut push = |r: &git2::Repository| {
        if r.commondir().canonicalize().ok().as_ref() != Some(&common) {
            return;
        }
        let Some(path) = r.workdir().and_then(|p| p.canonicalize().ok()) else {
            return;
        };
        if trees.iter().any(|t: &SessionWorktree| t.path == path) {
            return;
        }
        let branch = r
            .head()
            .ok()
            .filter(git2::Reference::is_branch)
            .and_then(|h| h.shorthand().ok().map(str::to_owned));
        if let Ok(admin) = r.path().canonicalize()
            && let Ok(tree) = SessionWorktree::new(path, branch, Some(&admin))
        {
            trees.push(tree);
        }
    };
    push(&repo);
    if repo.is_worktree()
        && let Ok(primary) = git2::Repository::open(&common)
        && let Some(root) = primary.workdir()
        && let Ok(verified) = open_agent_checkout(root)
    {
        push(&verified);
    }
    if let Ok(names) = repo.worktrees() {
        for name in names.iter().filter_map(|n| n.ok().flatten()) {
            if let Ok(tree) = repo.find_worktree(name)
                && tree.validate().is_ok()
                && let Ok(linked) = open_agent_checkout(tree.path())
            {
                push(&linked);
            }
        }
    }
    Ok(ProjectScope {
        repository_id,
        worktrees: trees,
    })
}

pub(crate) fn engine_profile(engine: &str) -> String {
    let home = std::env::home_dir().unwrap_or_default();
    let path = match engine {
        "codex" => std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map_or_else(|| home.join(".codex"), PathBuf::from),
        "claude_code" => std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map_or_else(|| home.join(".claude"), PathBuf::from),
        "opencode" => std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map_or_else(|| home.join(".local/share"), PathBuf::from)
            .join("opencode"),
        "antigravity" => home.join(".gemini").join("antigravity"),
        _ => return "nodal".into(),
    };
    let absolute = std::path::absolute(&path).unwrap_or(path);
    normalize_path(&absolute).to_string_lossy().into_owned()
}

pub(super) fn authorized_root(
    app: &AppHandle,
    review: &ReviewState,
    project_root: &str,
) -> Result<PathBuf, String> {
    if cfg!(feature = "mac-app-store") {
        return Err("Native agent integration is unavailable in this distribution.".into());
    }
    if !Path::new(project_root).is_absolute() {
        return Err("Open a project in Code first.".into());
    }
    review
        .authorized_project_root(app, Some(project_root))
        .ok_or_else(|| "Open this project in Code first.".into())
}

fn scope_for(
    app: &AppHandle,
    review: &ReviewState,
    project_root: &str,
) -> Result<ProjectScope, String> {
    project_scope(&authorized_root(app, review, project_root)?)
}

// Read-only cache queries do not need to enumerate all Git worktrees and branches.
pub(super) fn repository_for(
    app: &AppHandle,
    review: &ReviewState,
    project_root: &str,
) -> Result<String, String> {
    let root = authorized_root(app, review, project_root)?;
    let (anchor, _) = repository_anchor(&root)?;
    local_folder_key(&anchor)
}

fn validate_legacy_project(
    app: &AppHandle,
    review: &ReviewState,
    project_root: &str,
    repo_key: &str,
) -> Result<ProjectScope, String> {
    let scope = scope_for(app, review, project_root)?;
    if !review.matches_agent_project(app, &normalize_path(Path::new(project_root)), repo_key) {
        return Err("The Code project changed. Reopen its sessions.".into());
    }
    Ok(scope)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalAgentSessionInput {
    provider_created_at: Option<i64>,
    repo_key: Option<String>,
    local_session_id: Option<String>,
    engine: String,
    profile: Option<String>,
    provider_session_id: Option<String>,
    source: String,
    title: String,
    cwd: String,
    worktree_path: String,
    role_id: Option<String>,
    task_id: Option<String>,
    compare_run_id: Option<String>,
    run_id: Option<String>,
    updated_at: i64,
}

const ENGINES: &[&str] = &[
    "codex",
    "claude_code",
    "antigravity",
    "opencode",
    "model_api",
];

#[tauri::command]
pub(crate) fn get_legacy_session_engines() -> Vec<String> {
    std::env::var("NODAL_AGENT_LEGACY_ENGINES")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| ENGINES.contains(s) && *s != "model_api")
        .map(str::to_owned)
        .collect()
}

pub(crate) async fn validate_execution(
    app: &AppHandle,
    project_root: &str,
    session_id: &str,
) -> Result<LocalAgentSession, String> {
    let review = app.state::<ReviewState>();
    let state = app.state::<AppState>();
    let scope = scope_for(app, &review, project_root)?;
    let row = state
        .store
        .local_agent_session(&scope.repository_id, session_id)
        .await
        .map_err(safe_store_error)?
        .ok_or("This conversation does not belong to the selected project.")?;
    if row.profile != engine_profile(&row.engine) {
        return Err("The active CLI profile has changed.".into());
    }
    let cwd = scope.execution_cwd(&row)?;
    if review.authorized_project_root(app, Some(cwd)).as_deref() != Some(Path::new(cwd)) {
        return Err("Open this conversation's original worktree in Code to authorize it.".into());
    }
    super::agent_cli_driver::ensure_remote_ai_allowed(&state.store, None).await?;
    #[cfg(not(feature = "mac-app-store"))]
    if row.source == "native" {
        super::native_session_reader::validate_binding(&scope, &row).await?;
    }
    Ok(row)
}

#[tauri::command]
pub(crate) async fn validate_local_session_execution(
    app: AppHandle,
    project_root: String,
    local_session_id: String,
) -> Result<LocalAgentSession, String> {
    validate_execution(&app, &project_root, &local_session_id).await
}

impl LocalAgentSessionInput {
    fn into_update(self, scope: &ProjectScope) -> Result<SessionUpdate, String> {
        let tree = scope
            .match_cwd(Path::new(&self.cwd))
            .ok_or("Original session directory is outside this project or unavailable.")?;
        let external = matches!(
            (self.source.as_str(), self.engine.as_str()),
            ("codex", "codex") | ("native", "claude_code" | "antigravity")
        );
        if tree.path != normalize_path(Path::new(&self.worktree_path))
            || !ENGINES.contains(&self.engine.as_str())
            || (self.source != "nodal" && !external)
            || (external
                && self
                    .provider_session_id
                    .as_ref()
                    .is_none_or(|id| id.trim().is_empty()))
        {
            return Err("Invalid native session scope or source.".into());
        }
        let profile = engine_profile(&self.engine);
        if self.profile.as_ref().is_some_and(|p| *p != profile) {
            return Err("The active CLI profile has changed.".into());
        }
        let age = tree.compare_native_age(self.provider_created_at);
        let predates_checkout = external && age == Some(std::cmp::Ordering::Less);
        if predates_checkout && self.run_id.is_some() {
            return Err("The native session predates the current checkout.".into());
        }
        let row = LocalAgentSession {
            local_session_id: self.local_session_id.unwrap_or_default(),
            repository_id: scope.repository_id.clone(),
            engine: self.engine,
            profile,
            provider_session_id: self.provider_session_id,
            source: if predates_checkout {
                "history".into()
            } else {
                self.source
            },
            title: self.title.chars().take(320).collect(),
            cwd: Some(
                normalize_path(Path::new(&self.cwd))
                    .to_string_lossy()
                    .into_owned(),
            ),
            worktree_path: Some(tree.path.to_string_lossy().into_owned()),
            worktree_id: (!predates_checkout).then(|| tree.identity.clone()),
            branch: tree.branch.clone(),
            role_id: self.role_id,
            task_id: self.task_id,
            compare_run_id: self.compare_run_id,
            updated_at: self.updated_at,
            pipeline_read_only: false,
            state: LocalAgentSessionState::Active,
        };
        Ok(SessionUpdate {
            session: row,
            run_id: self.run_id,
            run_scope_key: self.repo_key,
            verified_native_age: tree.birth_times_known && age == Some(std::cmp::Ordering::Greater),
        })
    }
}

#[tauri::command]
pub(crate) async fn save_local_agent_sessions(
    project_root: String,
    inputs: Vec<LocalAgentSessionInput>,
    workspace_reset_generation: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<Vec<LocalAgentSession>, String> {
    if inputs.len() > 50 {
        return Err("Save up to 50 sessions per page.".into());
    }
    if inputs.iter().any(|input| input.source == "native") {
        return Err("External conversations must be discovered by their native reader.".into());
    }
    let scope = scope_for(&app, &review, &project_root)?;
    for key in inputs.iter().filter_map(|input| input.repo_key.as_deref()) {
        if !review.matches_agent_project(&app, &normalize_path(Path::new(&project_root)), key) {
            return Err("The Code project changed. Reopen its sessions.".into());
        }
    }
    let updates = inputs
        .into_iter()
        .map(|input| input.into_update(&scope))
        .collect::<Result<Vec<_>, _>>()?;
    state
        .store
        .save_webview_agent_sessions(updates, workspace_reset_generation.as_deref())
        .await
        .map_err(safe_store_error)
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn codex_discovery_update(
    scope: &ProjectScope,
    session: &super::native_codex_reader::CodexSessionSummary,
    updated_at: i64,
) -> Result<SessionUpdate, String> {
    let target = &session.target;
    LocalAgentSessionInput {
        engine: "codex".into(),
        profile: Some(target.profile.clone()),
        provider_created_at: session.provider_created_at,
        provider_session_id: Some(target.provider_session_id.clone()),
        source: "codex".into(),
        title: session.title.clone(),
        cwd: target.cwd.clone(),
        worktree_path: target.worktree_path.clone(),
        updated_at,
        repo_key: None,
        local_session_id: None,
        role_id: None,
        task_id: None,
        compare_run_id: None,
        run_id: None,
    }
    .into_update(scope)
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn external_discovery_update(
    scope: &ProjectScope,
    engine: &str,
    profile: &str,
    session: super::native_session_reader::ExternalSession,
) -> Result<SessionUpdate, String> {
    let tree = scope
        .match_cwd(&session.cwd)
        .ok_or("The native conversation is outside the selected project.")?;
    LocalAgentSessionInput {
        engine: engine.into(),
        profile: Some(profile.into()),
        provider_created_at: session.created_at,
        provider_session_id: Some(session.id),
        source: "native".into(),
        title: session.title,
        cwd: session.cwd.to_string_lossy().into_owned(),
        worktree_path: tree.path.to_string_lossy().into_owned(),
        updated_at: session.updated_at,
        repo_key: None,
        local_session_id: None,
        role_id: None,
        task_id: None,
        compare_run_id: None,
        run_id: None,
    }
    .into_update(scope)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionListFilter {
    #[serde(rename = "taskId")]
    task: Option<String>,
    #[serde(rename = "compareRunId")]
    comparison: Option<String>,
    #[serde(rename = "roleId")]
    role: Option<String>,
    #[serde(default)]
    archived: bool,
}

#[tauri::command]
pub(crate) async fn list_local_agent_sessions(
    project_root: String,
    worktree_path: Option<String>,
    filter: Option<SessionListFilter>,
    offset: i64,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<Vec<LocalAgentSession>, String> {
    let repository_id = repository_for(&app, &review, &project_root)?;
    if let Some(SessionListFilter {
        comparison: Some(comparison),
        role: Some(role),
        ..
    }) = &filter
    {
        return state
            .store
            .compare_candidate_sessions(&repository_id, comparison, role)
            .await
            .map_err(safe_store_error);
    }
    if let Some(task) = filter.as_ref().and_then(|filter| filter.task.as_deref()) {
        return state
            .store
            .list_task_local_sessions(&repository_id, task, offset)
            .await
            .map_err(safe_store_error);
    }
    let tree = worktree_path.map(|s| normalize_path(Path::new(&s)).to_string_lossy().into_owned());
    if filter.as_ref().is_some_and(|filter| filter.archived) {
        return state
            .store
            .list_local_agent_sessions_in_state(
                &repository_id,
                tree.as_deref(),
                offset,
                LocalAgentSessionState::Archived,
            )
            .await
            .map_err(safe_store_error);
    }
    if let Some(role) = filter.and_then(|filter| filter.role) {
        return state
            .store
            .list_role_local_sessions(&repository_id, &role, tree.as_deref(), offset)
            .await
            .map_err(safe_store_error);
    }
    state
        .store
        .list_local_agent_sessions(&repository_id, tree.as_deref(), offset)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn set_local_agent_session_state(
    project_root: String,
    local_session_id: String,
    session_state: LocalAgentSessionState,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let repository_id = repository_for(&app, &review, &project_root)?;
    #[cfg(not(feature = "mac-app-store"))]
    let (row, _local_writer, _provider_writer) = {
        let row = state
            .store
            .manageable_local_agent_session(&repository_id, &local_session_id)
            .await
            .map_err(safe_store_error)?;
        let Some(row) = row else {
            return state
                .store
                .set_local_agent_session_state(&repository_id, &local_session_id, session_state)
                .await
                .map_err(safe_store_error);
        };
        let tool = super::agent_tools::AgentNativeToolKind::from_id(&row.engine);
        let local_writer = tool
            .map(|kind| {
                super::agent_cli_driver::SessionWriter::acquire_local(kind, &local_session_id)
            })
            .transpose()?;
        let provider_writer = tool
            .zip(row.provider_session_id.as_deref())
            .map(|(kind, provider_id)| {
                super::agent_cli_driver::SessionWriter::acquire_for_profile(
                    kind,
                    &row.profile,
                    provider_id,
                )
            })
            .transpose()?;
        (row, local_writer, provider_writer)
    };
    #[cfg(not(feature = "mac-app-store"))]
    if session_state != LocalAgentSessionState::Deleted
        && row.engine == "codex"
        && row.source != "history"
        && let (Some(provider_session_id), Some(cwd), Some(worktree_path)) =
            (row.provider_session_id, row.cwd, row.worktree_path)
    {
        let _sync = super::native_codex_reader::ARCHIVE_SYNC.lock().await;
        let target = super::native_codex_reader::CodexSessionTarget {
            provider_session_id,
            profile: row.profile,
            cwd,
            worktree_path,
        };
        let archived = session_state == LocalAgentSessionState::Archived;
        super::native_codex_reader::set_archived(
            &app,
            &review,
            &state,
            &project_root,
            &target,
            archived,
        )
        .await?;
        return state
            .store
            .set_codex_archive_state(&repository_id, &local_session_id, archived)
            .await
            .map_err(safe_store_error);
    }
    state
        .store
        .set_local_agent_session_state(&repository_id, &local_session_id, session_state)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn find_task_local_session(
    project_root: String,
    task_id: String,
    role_id: String,
    worktree_path: String,
    for_delegation: Option<bool>,
    app: AppHandle,
    review: State<'_, ReviewState>,
) -> Result<Option<LocalAgentSession>, String> {
    let state = app.state::<AppState>();
    scope_for(&app, &review, &project_root)?
        .find_task_session(
            &state.store,
            &task_id,
            &role_id,
            Path::new(&worktree_path),
            for_delegation.unwrap_or(false),
        )
        .await
        .map_err(safe_store_error)
}

async fn cursor_scope(
    app: &AppHandle,
    review: &ReviewState,
    state: &AppState,
    root: &str,
    session: Option<&str>,
    expected_profile: Option<&str>,
) -> Result<(String, String), String> {
    let repository = repository_for(app, review, root)?;
    let profile = if let Some(id) = session {
        let row = state
            .store
            .manageable_local_agent_session(&repository, id)
            .await
            .map_err(safe_store_error)?
            .filter(|row| {
                super::agent_tools::AgentNativeToolKind::from_id(&row.engine)
                    .is_some_and(super::agent_tools::AgentNativeToolKind::supports_history)
                    && row.profile == engine_profile(&row.engine)
                    && row.provider_session_id.is_some()
            })
            .ok_or("This page bookmark belongs to another conversation or profile.")?;
        row.profile
    } else {
        engine_profile("codex")
    };
    if expected_profile.is_some_and(|p| p != profile) {
        return Err("The active CLI profile has changed.".into());
    }
    Ok((repository, profile))
}

#[tauri::command]
pub(crate) async fn read_local_session_cursor(
    project_root: String,
    local_session_id: Option<String>,
    profile: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let (repo, profile) = cursor_scope(
        &app,
        &review,
        &state,
        &project_root,
        local_session_id.as_deref(),
        profile.as_deref(),
    )
    .await?;
    state
        .store
        .local_agent_cursor(&repo, &profile, local_session_id.as_deref().unwrap_or(""))
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn save_local_session_cursor(
    project_root: String,
    local_session_id: Option<String>,
    profile: Option<String>,
    cursor: Option<String>,
    workspace_reset_generation: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if cursor
        .as_ref()
        .is_some_and(|v| v.is_empty() || v.len() > 4096)
    {
        return Err("Invalid page bookmark.".into());
    }
    let (repo, profile) = cursor_scope(
        &app,
        &review,
        &state,
        &project_root,
        local_session_id.as_deref(),
        profile.as_deref(),
    )
    .await?;
    state
        .store
        .save_webview_agent_cursor(
            &repo,
            &profile,
            local_session_id.as_deref().unwrap_or(""),
            cursor.as_deref(),
            workspace_reset_generation.as_deref(),
        )
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn list_local_session_run_links(
    project_root: String,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<BTreeMap<String, String>, String> {
    let repository_id = repository_for(&app, &review, &project_root)?;
    state
        .store
        .local_session_run_links(&repository_id)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn list_linked_comparisons(
    project_root: String,
    repo_key: String,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let repository = repository_for(&app, &review, &project_root)?;
    state
        .store
        .linked_comparison_payloads(&repository, &repo_key)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn list_local_session_runs(
    project_root: String,
    local_session_id: String,
    offset: i64,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let repository_id = repository_for(&app, &review, &project_root)?;
    state
        .store
        .local_session_run_payloads(&repository_id, &local_session_id, offset)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn snapshot_legacy_agent_sessions(
    raw_json: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if cfg!(feature = "mac-app-store") {
        return Ok(());
    }
    state
        .store
        .snapshot_agent_legacy_map(&raw_json)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn claim_legacy_agent_sessions(
    project_root: String,
    repo_key: String,
    role_ids: Vec<String>,
    worktree_paths: Vec<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let scope = validate_legacy_project(&app, &review, &project_root, &repo_key)?;
    let mut candidates = Vec::new();
    for path in worktree_paths {
        let Some(tree) = scope.match_cwd(Path::new(&path)) else {
            continue;
        };
        // Old keys used the unmodified cwd, which may contain aliases, drive letters and colons.
        for role in &role_ids {
            for engine in ENGINES.iter().copied().filter(|e| *e != "model_api") {
                let key = format!("{repo_key}:{path}:{role}:{engine}");
                let row = LocalAgentSession {
                    local_session_id: String::new(),
                    repository_id: scope.repository_id.clone(),
                    engine: engine.into(),
                    profile: engine_profile(engine),
                    provider_session_id: None,
                    source: "legacy".into(),
                    title: role.clone(),
                    cwd: Some(
                        normalize_path(Path::new(&path))
                            .to_string_lossy()
                            .into_owned(),
                    ),
                    worktree_path: Some(tree.path.to_string_lossy().into_owned()),
                    // The old mapping names a path; it does not attest to the checkout's lifetime.
                    worktree_id: None,
                    branch: tree.branch.clone(),
                    role_id: Some(role.clone()),
                    task_id: None,
                    compare_run_id: None,
                    updated_at: 0,
                    pipeline_read_only: false,
                    state: LocalAgentSessionState::Active,
                };
                candidates.push((key, row));
            }
        }
    }
    state
        .store
        .claim_legacy_agent_sessions(candidates)
        .await
        .map_err(safe_store_error)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoricalRun {
    id: String,
    engine: String,
    profile: Option<String>,
    provider_session_id: Option<String>,
    role_id: String,
    task_id: Option<String>,
    title: String,
    worktree_path: Option<String>,
    updated_at: i64,
}

#[tauri::command]
pub(crate) async fn migrate_local_agent_runs(
    project_root: String,
    repo_key: String,
    runs: Vec<HistoricalRun>,
    workspace_reset_generation: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let scope = validate_legacy_project(&app, &review, &project_root, &repo_key)?;
    let mut updates = Vec::new();
    for run in runs {
        if !ENGINES.contains(&run.engine.as_str()) {
            continue;
        }
        let mut path = run
            .worktree_path
            .as_deref()
            .filter(|path| Path::new(path).is_absolute())
            .map(|p| normalize_path(Path::new(p)));
        let mut branch = None;
        let mut conflicting_path = false;
        if let Some(dir) = path.as_ref()
            && dir.exists()
        {
            if let Some(tree) = scope.match_cwd(dir) {
                branch.clone_from(&tree.branch);
                path = Some(tree.path.clone());
            } else {
                conflicting_path = true;
                path = None;
            }
        }
        let worktree_path = path.map(|p| p.to_string_lossy().into_owned());
        let current_profile = engine_profile(&run.engine);
        // Earlier records without a profile cannot prove which native account owned a thread ID.
        let provider_session_id =
            if !conflicting_path && run.profile.as_ref() == Some(&current_profile) {
                run.provider_session_id
            } else {
                None
            };
        updates.push(SessionUpdate {
            session: LocalAgentSession {
                local_session_id: String::new(),
                repository_id: scope.repository_id.clone(),
                engine: run.engine,
                profile: current_profile,
                provider_session_id,
                source: "history".into(),
                title: run.title.chars().take(320).collect(),
                cwd: worktree_path.clone(),
                worktree_path,
                worktree_id: None,
                branch,
                role_id: Some(run.role_id),
                task_id: run.task_id,
                compare_run_id: None,
                updated_at: run.updated_at,
                pipeline_read_only: false,
                state: LocalAgentSessionState::Active,
            },
            run_id: Some(run.id),
            run_scope_key: Some(repo_key.clone()),
            verified_native_age: false,
        });
    }
    state
        .store
        .migrate_webview_agent_runs(updates, workspace_reset_generation.as_deref())
        .await
        .map_err(safe_store_error)
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;

    fn init_repository(path: &Path) -> git2::Repository {
        let repo = git2::Repository::init(path).unwrap();
        let tree = repo.index().unwrap().write_tree().unwrap();
        let who = git2::Signature::now("Test", "test@example.invalid").unwrap();
        repo.commit(
            Some("HEAD"),
            &who,
            &who,
            "base",
            &repo.find_tree(tree).unwrap(),
            &[],
        )
        .unwrap();
        repo
    }

    #[tokio::test]
    async fn same_path_recreated_checkout_stays_readonly_after_native_refresh_and_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        let linked = tmp.path().join("worktree");
        let repo = init_repository(&main);
        let worktree = repo.worktree("task", &linked, None).unwrap();
        let input = |created: Option<i64>| {
            serde_json::from_value::<LocalAgentSessionInput>(serde_json::json!({
            "engine":"codex","providerSessionId":"fixture-thread","source":"codex","title":"Fixture",
            "cwd":linked,"worktreePath":linked,"updatedAt":1,"providerCreatedAt":created,
            "taskId":"task","roleId":"reviewer"
        })).unwrap()
        };
        let db_path = tmp.path().join("index.sqlite");
        let db = snapshot_store::LocalSnapshotStore::open_path(&db_path)
            .await
            .unwrap();
        let original = project_scope(&main).unwrap();
        let first = db
            .save_local_agent_sessions(vec![input(None).into_update(&original).unwrap()])
            .await
            .unwrap()
            .remove(0);
        assert!(original.execution_cwd(&first).is_ok());
        assert!(recheck_execution_checkout(&first, &linked).is_ok());
        assert_eq!(
            original
                .find_task_session(&db, "task", "reviewer", &linked, false)
                .await
                .unwrap()
                .unwrap()
                .local_session_id,
            first.local_session_id
        );
        worktree
            .prune(Some(
                git2::WorktreePruneOptions::new()
                    .valid(true)
                    .working_tree(true),
            ))
            .unwrap();
        assert!(!linked.exists());
        if let Ok(mut branch) = repo.find_branch("task", git2::BranchType::Local) {
            branch.delete().unwrap();
        }
        repo.worktree("task", &linked, None).unwrap();
        let replacement = project_scope(&main).unwrap();
        assert_eq!(original.repository_id, replacement.repository_id);
        assert!(replacement.execution_cwd(&first).is_err());
        assert!(recheck_execution_checkout(&first, &linked).is_err());
        assert!(
            replacement
                .find_task_session(&db, "task", "reviewer", &linked, false)
                .await
                .unwrap()
                .is_none()
        );
        for _ in 0..2 {
            let observed = db
                .save_local_agent_sessions(vec![input(None).into_update(&replacement).unwrap()])
                .await
                .unwrap()
                .remove(0);
            assert_eq!(observed.local_session_id, first.local_session_id);
            assert_eq!(observed.worktree_id, first.worktree_id);
            assert_eq!(observed.source, "history");
            assert!(replacement.execution_cwd(&observed).is_err());
        }
        if let Some(start) = replacement.match_cwd(&linked).unwrap().created_at_seconds {
            assert_eq!(
                input(Some(start * 1000))
                    .into_update(&replacement)
                    .unwrap()
                    .session
                    .source,
                "codex"
            );
            assert_eq!(
                input(Some((start - 1) * 1000))
                    .into_update(&replacement)
                    .unwrap()
                    .session
                    .source,
                "history"
            );
        }
        db.close().await;
        let db = snapshot_store::LocalSnapshotStore::open_path(db_path)
            .await
            .unwrap();
        let saved = db
            .local_agent_session(&replacement.repository_id, &first.local_session_id)
            .await
            .unwrap()
            .unwrap();
        assert!(replacement.execution_cwd(&saved).is_err());
        db.close().await;
    }

    #[test]
    fn session_scope_is_shared_by_real_worktrees_and_excludes_independent_clones() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        let linked = tmp.path().join("outside");
        let repo = init_repository(&main);
        repo.worktree("task", &linked, None).unwrap();
        let nested = linked.join("apps/frontend");
        std::fs::create_dir_all(&nested).unwrap();
        let clone = linked.join("apps/independent");
        git2::Repository::clone(main.to_str().unwrap(), &clone).unwrap();
        let primary_scope = project_scope(&main).unwrap();
        let linked_scope = project_scope(&linked).unwrap();
        let clone_scope = project_scope(&clone).unwrap();
        assert_eq!(primary_scope.repository_id, linked_scope.repository_id);
        assert_ne!(primary_scope.repository_id, clone_scope.repository_id);
        assert_eq!(
            primary_scope.match_cwd(&nested).unwrap().path,
            linked.canonicalize().unwrap()
        );
        assert_eq!(
            linked_scope.match_cwd(&main).unwrap().path,
            main.canonicalize().unwrap()
        );
        assert!(primary_scope.match_cwd(&clone).is_none());
        std::fs::remove_dir(&nested).unwrap();
        assert!(primary_scope.match_cwd(&nested).is_none());
    }
}
