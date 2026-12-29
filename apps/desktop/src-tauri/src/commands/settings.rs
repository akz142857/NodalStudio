//! App, data-source and organization settings commands.

#[allow(clippy::wildcard_imports)]
use crate::*;

#[tauri::command]
pub(crate) async fn get_settings(
    input: SettingsInput,
    state: State<'_, AppState>,
) -> Result<EffectiveSettings, String> {
    effective_settings(&state.store, input.source_id).await
}

pub(crate) async fn effective_settings(
    store: &LocalSnapshotStore,
    source_id: Option<Uuid>,
) -> Result<EffectiveSettings, String> {
    let app = store.get_app_settings().await.map_err(safe_store_error)?;
    let source = if let Some(source_id) = source_id {
        Some(
            store
                .get_data_source_settings(source_id)
                .await
                .map_err(safe_store_error)?,
        )
    } else {
        None
    };
    let project = if let Some(project_id) = source
        .as_ref()
        .map(|settings| settings.cloud.project_id.trim())
        .filter(|project_id| !project_id.is_empty())
    {
        store
            .get_project_settings(project_id)
            .await
            .map_err(safe_store_error)?
    } else {
        None
    };
    let policy = crate::write_guard::active_organization_policy(store).await?;
    Ok(apply_settings_layers(app, source, project, &policy))
}

#[tauri::command]
pub(crate) async fn update_app_settings(
    app: tauri::AppHandle,
    settings: AppSettings,
    state: State<'_, AppState>,
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<EffectiveSettings, String> {
    update_app_settings_inner(
        Some(app),
        settings,
        &state,
        &adaptation,
        &semantic_index,
        &external_mcp,
        true,
    )
    .await
}

async fn update_app_settings_inner(
    app: Option<tauri::AppHandle>,
    mut settings: AppSettings,
    state: &AppState,
    adaptation: &local_adaptation::LocalAdaptation,
    semantic_index: &local_semantic_index::LocalSemanticIndex,
    external_mcp: &commands::external_mcp::ExternalMcpState,
    preserve_external_mcp: bool,
) -> Result<EffectiveSettings, String> {
    if preserve_external_mcp {
        let existing = state
            .store
            .get_app_settings()
            .await
            .map_err(safe_store_error)?;
        settings.external_mcp = existing.external_mcp;
    }
    #[cfg(feature = "mac-app-store")]
    {
        settings.external_mcp.enabled = false;
    }
    settings
        .validate()
        .map_err(|error| format!("Invalid settings: {error}"))?;
    state
        .store
        .save_app_settings(&settings)
        .await
        .map_err(safe_store_error)?;
    let policy = crate::write_guard::active_organization_policy(&state.store).await?;
    let effective = apply_policy(settings, None, &policy);
    adaptation
        .set_enabled(effective.app.privacy.local_adaptation)
        .await;
    semantic_index
        .set_enabled(effective.app.privacy.local_semantic_search)
        .await;
    state.notify_offline(effective.app.privacy.offline_mode);
    let _ = external_mcp.sync_with_settings(&state.store).await;
    if effective.app.privacy.local_semantic_search
        && !effective.app.privacy.offline_mode
        && let Some(app) = app
    {
        local_semantic_pack::trigger_background_download(app);
    }
    Ok(effective)
}

#[tauri::command]
pub(crate) async fn update_data_source_settings(
    mut settings: DataSourceSettings,
    state: State<'_, AppState>,
) -> Result<EffectiveSettings, String> {
    settings
        .validate()
        .map_err(|error| format!("Invalid settings: {error}"))?;
    let _operation = acquire_cloud_operation(&state, settings.source_id).await?;
    let current = state
        .store
        .get_data_source_settings(settings.source_id)
        .await
        .map_err(safe_store_error)?;
    cloud_sync::rebase_settings(&mut settings.cloud, &current.cloud);
    state
        .store
        .save_data_source_settings(&settings)
        .await
        .map_err(safe_store_error)?;
    let app = state
        .store
        .get_app_settings()
        .await
        .map_err(safe_store_error)?;
    let policy = crate::write_guard::active_organization_policy(&state.store).await?;
    Ok(apply_policy(app, Some(settings), &policy))
}

#[tauri::command]
pub(crate) async fn reset_app_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<EffectiveSettings, String> {
    update_app_settings_inner(
        Some(app),
        AppSettings::default(),
        &state,
        &adaptation,
        &semantic_index,
        &external_mcp,
        false,
    )
    .await
}

#[tauri::command]
pub(crate) async fn reset_data_source_settings(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<EffectiveSettings, String> {
    update_data_source_settings(DataSourceSettings::defaults_for(input.source_id), state).await
}

#[tauri::command]
pub(crate) async fn update_organization_policy(
    policy: OrganizationPolicy,
    state: State<'_, AppState>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<EffectiveSettings, String> {
    state
        .store
        .save_organization_policy(&policy)
        .await
        .map_err(safe_store_error)?;
    let app = state
        .store
        .get_app_settings()
        .await
        .map_err(safe_store_error)?;
    let active_policy = crate::write_guard::active_organization_policy(&state.store).await?;
    if active_policy.force_database_read_only {
        state.global_read_only.set_locked(true);
    }
    let effective = apply_policy(app, None, &active_policy);
    state.notify_offline(effective.app.privacy.offline_mode);
    let _ = external_mcp.sync_with_settings(&state.store).await;
    Ok(effective)
}

#[tauri::command]
pub(crate) async fn refresh_organization_policy(
    input: SourceInput,
    state: State<'_, AppState>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<EffectiveSettings, String> {
    let effective = effective_settings(&state.store, Some(input.source_id)).await?;
    if effective.app.privacy.offline_mode {
        return Err("Organization policy refresh is blocked by completely offline mode.".into());
    }
    let cloud = effective
        .source
        .as_ref()
        .map(|source| &source.cloud)
        .ok_or_else(|| "Cloud settings are unavailable for this data source.".to_owned())?;
    if cloud.endpoint.trim().is_empty() || cloud.team_id.trim().is_empty() {
        return Err("Configure a Cloud endpoint and Team ID before refreshing policy.".into());
    }
    let mut endpoint = reqwest::Url::parse(cloud.endpoint.trim())
        .map_err(|_| "Cloud API URL is invalid.".to_owned())?;
    let local_development = matches!(endpoint.host_str(), Some("localhost" | "127.0.0.1"));
    if endpoint.scheme() != "https" && !local_development {
        return Err("Cloud policy refresh requires HTTPS outside local development.".into());
    }
    if !endpoint.path().ends_with('/') {
        endpoint.set_path(&format!("{}/", endpoint.path()));
    }
    let team_id = Uuid::parse_str(cloud.team_id.trim())
        .map_err(|_| "Team ID must be a valid UUID.".to_owned())?;
    let endpoint = endpoint
        .join(&format!("v1/teams/{team_id}/policy"))
        .map_err(|_| "Cloud API URL cannot form a policy endpoint.".to_owned())?;
    let access_token = keyring::Entry::new(CLOUD_KEYRING_SERVICE, &input.source_id.to_string())
        .map_err(|_| "Unable to access the operating system keychain.".to_owned())?
        .get_password()
        .map_err(|_| "Configure the Cloud token before refreshing policy.".to_owned())?;
    state
        .store
        .record_external_access("cloud", "attempted")
        .await
        .map_err(safe_store_error)?;
    let policy = cloud_http_client()?
        .get(endpoint)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| "Cloud policy endpoint is unreachable.".to_owned())?
        .error_for_status()
        .map_err(|_| "Cloud rejected the organization policy request.".to_owned())?
        .json::<OrganizationPolicy>()
        .await
        .map_err(|_| "Cloud returned an invalid organization policy.".to_owned())?;
    state
        .store
        .save_organization_policy(&policy)
        .await
        .map_err(safe_store_error)?;
    let active_policy = crate::write_guard::active_organization_policy(&state.store).await?;
    if active_policy.force_database_read_only {
        state.global_read_only.set_locked(true);
    }
    let effective = effective_settings(&state.store, Some(input.source_id)).await?;
    state.notify_offline(effective.app.privacy.offline_mode);
    let _ = external_mcp.sync_with_settings(&state.store).await;
    Ok(effective)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{local_adaptation::LocalAdaptation, local_semantic_index::LocalSemanticIndex};

    fn state_with_store(store: LocalSnapshotStore) -> AppState {
        AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(840)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        }
    }

    #[tokio::test]
    async fn update_app_settings_preserves_persisted_external_mcp_config() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

        let mut persisted = AppSettings::default();
        persisted.external_mcp.enabled = true;
        persisted.external_mcp.port = 19_999;
        store.save_app_settings(&persisted).await.unwrap();

        let state = state_with_store(store);
        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let external_mcp = commands::external_mcp::ExternalMcpState::default();

        // General settings save sends stale/default external_mcp values while toggling another field.
        let mut incoming = AppSettings::default();
        incoming.external_mcp.enabled = false;
        incoming.external_mcp.port = 22_222;
        incoming.privacy.local_adaptation = false;

        let effective = update_app_settings_inner(
            None,
            incoming,
            &state,
            &adaptation,
            &semantic_index,
            &external_mcp,
            true,
        )
        .await
        .unwrap();

        let expected_enabled = !cfg!(feature = "mac-app-store");
        assert_eq!(effective.app.external_mcp.enabled, expected_enabled);
        assert_eq!(effective.app.external_mcp.port, 19_999);
        assert!(!effective.app.privacy.local_adaptation);

        let stored = state.store.get_app_settings().await.unwrap();
        assert_eq!(stored.external_mcp.enabled, expected_enabled);
        assert_eq!(stored.external_mcp.port, 19_999);

        // Reset path (preserve_external_mcp = false) resets external_mcp back to defaults.
        let reset_effective = update_app_settings_inner(
            None,
            AppSettings::default(),
            &state,
            &adaptation,
            &semantic_index,
            &external_mcp,
            false,
        )
        .await
        .unwrap();
        assert!(!reset_effective.app.external_mcp.enabled);
        assert_eq!(
            reset_effective.app.external_mcp.port,
            settings_model::DEFAULT_EXTERNAL_MCP_PORT
        );

        external_mcp.shutdown_on_exit();
    }
}
