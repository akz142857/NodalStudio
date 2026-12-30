//! Local storage usage, cleanup and data-source management commands.

use std::collections::HashSet;

use snapshot_store::credential_cleanup::CredentialKind;

#[allow(clippy::wildcard_imports)]
use crate::*;

#[tauri::command]
pub(crate) async fn get_storage_usage(state: State<'_, AppState>) -> Result<StorageUsage, String> {
    state.store.storage_usage().await.map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn clear_layouts(
    input: SettingsInput,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state
        .store
        .clear_layouts(input.source_id)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn clear_regenerable_cache(
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    code_graph: State<'_, local_code_graph::LocalCodeGraph>,
    github: State<'_, github::GitHubState>,
) -> Result<u64, String> {
    #[cfg(any(test, not(feature = "mac-app-store")))]
    crate::code_view::table_links::clear_code_table_links_cache();
    let adaptation_cleared = adaptation
        .clear()
        .await
        .map_err(|_| "Unable to clear local usage.".to_owned())?;
    let semantic_cleared = semantic_index
        .clear()
        .await
        .map_err(|_| "Unable to clear local semantic index.".to_owned())?;
    code_graph
        .clear()
        .await
        .map_err(|_| "Unable to clear local code graph cache.".to_owned())?;
    let github_cleared = github
        .clear_all_http_cache()
        .await
        .map_err(|_| "Unable to clear local GitHub cache.".to_owned())?;
    Ok(adaptation_cleared + semantic_cleared + github_cleared)
}

#[tauri::command]
pub(crate) async fn delete_source_data(
    input: DeleteSourceDataInput,
    state: State<'_, AppState>,
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    code_graph: State<'_, local_code_graph::LocalCodeGraph>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<u64, String> {
    delete_source_data_inner(
        input,
        &state,
        &adaptation,
        &semantic_index,
        &code_graph,
        &external_mcp,
    )
    .await
}

#[allow(clippy::too_many_lines)]
async fn delete_source_data_inner(
    input: DeleteSourceDataInput,
    state: &AppState,
    adaptation: &local_adaptation::LocalAdaptation,
    semantic_index: &local_semantic_index::LocalSemanticIndex,
    code_graph: &local_code_graph::LocalCodeGraph,
    external_mcp: &commands::external_mcp::ExternalMcpState,
) -> Result<u64, String> {
    if !input.selection.connection && !input.selection.history && !input.selection.semantics {
        return Err("Select at least one local data category to delete.".into());
    }
    let _operation = acquire_cloud_operation(state, input.source_id).await?;
    let _aliases = super::search_aliases::ALIAS_WRITES.lock().await;
    let _adaptation = adaptation.lock().await;
    let _semantic = semantic_index.lock().await;
    let all_sources = state
        .store
        .list_data_sources()
        .await
        .map_err(safe_store_error)?;
    let profile = all_sources
        .iter()
        .find(|source| source.id == input.source_id)
        .cloned();
    let sqlite_source = profile
        .as_ref()
        .is_some_and(|p| p.database_type == DatabaseType::Sqlite);
    let mut alias_scopes = Vec::new();
    let mut l1_scope = None;
    let mut l1_server_database = None;
    let mut semantic_scope = None;
    if let Some(profile) = &profile {
        let surviving: Vec<&DataSourceProfile> = all_sources
            .iter()
            .filter(|source| source.id != input.source_id)
            .collect();
        let surviving_by_id: HashMap<Uuid, &DataSourceProfile> = surviving
            .iter()
            .map(|source| (source.id, *source))
            .collect();

        let mut retained_alias_scopes = HashSet::new();
        let mut retained_l1_scopes = HashSet::new();
        let mut retained_server_databases = HashSet::new();
        for other in &surviving {
            retained_alias_scopes.extend(super::search_aliases::deletion_scopes(other));
            if other.is_server_connection() {
                if let Some(scope) = local_adaptation::server_scope(other) {
                    retained_l1_scopes.insert(scope);
                }
            } else {
                if let Some(scope) = local_adaptation::database_scope(other).await {
                    retained_l1_scopes.insert(scope);
                }
                if !other.database.is_empty() {
                    if let Some(server) = local_adaptation::server_scope(other) {
                        retained_server_databases.insert((server, other.database.clone()));
                    }
                    if let Some(parent_id) = other.server_source_id
                        && let Some(other_parent) = surviving_by_id.get(&parent_id)
                        && let Some(server) = local_adaptation::server_scope(other_parent)
                    {
                        retained_server_databases.insert((server, other.database.clone()));
                    }
                }
            }
        }

        if !profile.is_server_connection() {
            semantic_scope = local_adaptation::database_scope(profile)
                .await
                .filter(|scope| !retained_l1_scopes.contains(scope));
        }

        if input.selection.connection {
            alias_scopes = super::search_aliases::deletion_scopes(profile)
                .into_iter()
                .filter(|scope| !retained_alias_scopes.contains(scope))
                .collect();

            let target_scope = if profile.is_server_connection() {
                local_adaptation::server_scope(profile)
            } else {
                local_adaptation::database_scope(profile).await
            };
            l1_scope = target_scope.filter(|scope| !retained_l1_scopes.contains(scope));

            let parent = profile
                .server_source_id
                .and_then(|id| surviving_by_id.get(&id).copied());
            l1_server_database = parent
                .and_then(local_adaptation::server_scope)
                .filter(|_| !profile.database.is_empty())
                .map(|server| (server, profile.database.clone()))
                .filter(|pair| !retained_server_databases.contains(pair));
        }
    }

    let external_mcp_profile_ids: Vec<Uuid> = if input.selection.connection {
        state
            .store
            .list_external_mcp_profiles_for_source(input.source_id)
            .await
            .map_err(safe_store_error)?
            .into_iter()
            .map(|profile| profile.id)
            .collect()
    } else {
        Vec::new()
    };

    let affected = state
        .store
        .delete_source_data_with_aliases(
            input.source_id,
            input.selection.connection,
            input.selection.history,
            input.selection.semantics,
            &alias_scopes,
        )
        .await
        .map_err(safe_store_error)?;

    let mut cleanup_err: Option<String> = None;

    if !external_mcp_profile_ids.is_empty()
        && let Err(err) = external_mcp
            .purge_profiles_after_delete(&external_mcp_profile_ids)
            .await
        && cleanup_err.is_none()
    {
        cleanup_err = Some(err);
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    crate::code_view::table_links::clear_code_table_links_cache();

    if input.selection.connection || input.selection.history {
        let source_key = local_code_graph::compute_source_key(input.source_id);
        if let Err(err) = code_graph.clear_source_lineage(&source_key).await
            && cleanup_err.is_none()
        {
            cleanup_err = Some(format!("Unable to clear local code graph lineage: {err}"));
        }
    }

    let cleared =
        if input.selection.connection && (l1_scope.is_some() || l1_server_database.is_some()) {
            adaptation
                .clear_source_scopes(
                    l1_scope.as_deref(),
                    l1_server_database
                        .as_ref()
                        .map(|(server, db)| (server.as_str(), db.as_str())),
                )
                .await
                .unwrap_or_default()
        } else {
            0
        };

    let semantic_cleared = if let Some(scope) = semantic_scope.as_deref() {
        semantic_index
            .clear_scope_locked(scope)
            .await
            .unwrap_or_default()
    } else {
        0
    };

    if input.selection.connection
        && let Some(profile) = &profile
        && let Err(err) = sqlite_source::revoke_unused_grants(state, profile).await
        && cleanup_err.is_none()
    {
        cleanup_err = Some(err);
    }
    if input.remove_database_credential && !sqlite_source {
        if let Err(err) = delete_secret(KEYRING_SERVICE, input.source_id)
            && cleanup_err.is_none()
        {
            cleanup_err = Some(err);
        }
        if let Err(err) = delete_secret(connection_credentials::SSH_SERVICE, input.source_id)
            && cleanup_err.is_none()
        {
            cleanup_err = Some(err);
        }
    }
    if let Some(err) = cleanup_err {
        return Err(err);
    }
    Ok(affected + cleared + semantic_cleared)
}

#[tauri::command]
pub(crate) async fn preview_source_data_deletion(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<SourceDataImpact, String> {
    state
        .store
        .source_data_impact(input.source_id)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn generate_event_trigger_script(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let profile = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The data source no longer exists.".to_owned())?;
    if profile.database_type != DatabaseType::PostgreSql {
        return Err("Event Trigger enhancement is currently available for PostgreSQL only.".into());
    }
    Ok(EventTriggerPlan {
        schema: "public".into(),
        channel: format!("nodalstudio_{}", input.source_id.simple()),
        enabled: true,
    }
    .review_sql())
}

#[tauri::command]
pub(crate) async fn rename_data_source(
    input: RenameSourceInput,
    state: State<'_, AppState>,
) -> Result<DataSourceProfile, String> {
    if input.display_name.trim().is_empty() {
        return Err("A data source name is required.".into());
    }
    let mut profile = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The data source no longer exists.".to_owned())?;
    profile.display_name = input.display_name.trim().to_owned();
    profile.updated_at = Utc::now();
    state
        .store
        .save_data_source(&profile)
        .await
        .map_err(safe_store_error)?;
    Ok(profile)
}

#[tauri::command]
pub(crate) async fn duplicate_data_source(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<DataSourceProfile, String> {
    let original = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The data source no longer exists.".to_owned())?;
    let now = Utc::now();
    let id = Uuid::new_v4();
    let copy = DataSourceProfile {
        server_source_id: None,
        sqlite: original.sqlite,
        connection_sync: original
            .connection_sync
            .filter(|identity| identity.pending)
            .map(|identity| schema_model::ConnectionSyncIdentity {
                origin_id: id,
                ..identity
            }),
        environment: original.environment,
        read_only_lock: original.read_only_lock,
        id,
        display_name: format!("{} copy", original.display_name),
        host: original.host,
        port: original.port,
        database: original.database,
        username: original.username,
        database_type: original.database_type,
        ssl_mode: original.ssl_mode,
        security: original.security,
        created_at: now,
        updated_at: now,
    };
    state
        .store
        .save_data_source(&copy)
        .await
        .map_err(safe_store_error)?;
    let mut source_settings = state
        .store
        .get_data_source_settings(input.source_id)
        .await
        .map_err(safe_store_error)?;
    source_settings.source_id = copy.id;
    source_settings.ai.credential_configured = false;
    source_settings.cloud.credential_configured = false;
    source_settings.cloud.enabled = false;
    source_settings.cloud.project_id.clear();
    source_settings.cloud.base_version = 0;
    source_settings.cloud.last_success_at = None;
    state
        .store
        .save_data_source_settings(&source_settings)
        .await
        .map_err(safe_store_error)?;
    Ok(copy)
}

/// Returned only after the main store has committed. Cleanup failures must not
/// prevent the UI from discarding the old workspace.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct FactoryResetReceipt {
    affected: u64,
    pending_mcp_cleanup: bool,
    pending_credential_cleanup: bool,
    pending_github_cleanup: bool,
    cache_cleanup_failed: bool,
    workspace_reset_generation: Option<String>,
}

const CREDENTIAL_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn retry_pending_credential_deletions(
    store: &LocalSnapshotStore,
) -> Result<(), String> {
    retry_credentials_with(store, delete_secret).await
}

async fn retry_credentials_with(
    store: &LocalSnapshotStore,
    delete: impl Fn(&'static str, Uuid) -> Result<(), String> + Clone + Send + 'static,
) -> Result<(), String> {
    let pending = store
        .pending_credential_deletions()
        .await
        .map_err(safe_store_error)?;
    let mut first_error = None;
    for (id, kind) in pending {
        // Another drain may have completed since enumeration. Serialize the
        // recheck through the keychain call and acknowledgement.
        let guard = tokio::time::timeout(
            CREDENTIAL_TIMEOUT,
            connection_credentials::CREDENTIAL_WRITES.write(),
        )
        .await
        .map_err(|_| "Credential cleanup is still in progress.".to_owned())?;
        match store.credential_deletion_pending(id, kind).await {
            Ok(false) => continue,
            Err(err) => {
                first_error.get_or_insert_with(|| safe_store_error(err));
                continue;
            }
            Ok(true) => {}
        }
        let service = match kind {
            CredentialKind::Database => KEYRING_SERVICE,
            CredentialKind::Ssh => connection_credentials::SSH_SERVICE,
            CredentialKind::Ai => AI_KEYRING_SERVICE,
            CredentialKind::Cloud => CLOUD_KEYRING_SERVICE,
            CredentialKind::CloudRefresh => CLOUD_REFRESH_KEYRING_SERVICE,
            CredentialKind::Folder => connection_sync::folder::KEYRING_SERVICE,
        };
        let remove = delete.clone();
        // A blocking OS call may outlive a timeout. Keep the guard with the
        // worker until it actually returns, so a delayed delete cannot race
        // a replacement credential. Missing accounts count as success.
        let task = tokio::task::spawn_blocking(move || (guard, remove(service, id)));
        let (_guard, result) = tokio::time::timeout(CREDENTIAL_TIMEOUT, task)
            .await
            .map_err(|_| "Credential cleanup timed out.".to_owned())?
            .map_err(|_| "Credential cleanup was interrupted.".to_owned())?;
        let result = match result {
            Ok(()) => store
                .acknowledge_credential_deletion(id, kind)
                .await
                .map_err(safe_store_error),
            Err(err) => Err(err),
        };
        if let Err(err) = result {
            first_error.get_or_insert(err);
        }
    }
    first_error.map_or(Ok(()), Err)
}

async fn commit_factory_reset(
    state: &AppState,
    orchestrator: &super::agent_orchestrator_mcp::AgentOrchestratorState,
    external_mcp: &commands::external_mcp::ExternalMcpState,
    folder_slots: &[Uuid],
) -> Result<FactoryResetReceipt, String> {
    let _credentials = tokio::time::timeout(
        CREDENTIAL_TIMEOUT,
        connection_credentials::CREDENTIAL_WRITES.write(),
    )
    .await
    .map_err(|_| "Wait for credential operations to finish before resetting.".to_owned())?;
    let _mcp_guard = external_mcp.stop_for_factory_reset().await;
    let affected = match orchestrator
        .reset_local_data(&state.store, folder_slots)
        .await
    {
        Ok(affected) => affected,
        Err(error) => {
            let restored = external_mcp.sync_with_settings_locked(&state.store).await;
            let message = safe_store_error(error);
            if !restored.is_ok_and(|status| status.last_error.is_none()) {
                return Err(format!(
                    "{message} External MCP could not resume. Check its settings."
                ));
            }
            return Err(message);
        }
    };
    state.global_read_only.set_locked(true);
    state.notify_offline(AppSettings::default().privacy.offline_mode);
    Ok(FactoryResetReceipt {
        affected,
        workspace_reset_generation: state
            .store
            .workspace_reset_generation()
            .await
            .unwrap_or_default(),
        ..FactoryResetReceipt::default()
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn factory_reset(
    app: tauri::AppHandle,
    input: FactoryResetInput,
    state: State<'_, AppState>,
    connection_folder: State<'_, connection_sync::folder::FolderRuntime>,
    review: State<'_, code_view::review::ReviewState>,
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    code_graph: State<'_, local_code_graph::LocalCodeGraph>,
    github: State<'_, github::GitHubState>,
    orchestrator: State<'_, super::agent_orchestrator_mcp::AgentOrchestratorState>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<FactoryResetReceipt, String> {
    if input.confirmation != "DELETE LOCAL DATA" {
        return Err("Factory reset requires the exact confirmation phrase.".into());
    }
    let folder_guard =
        connection_sync::folder::prepare_factory_reset(&connection_folder, &state.store).await?;
    let _aliases = super::search_aliases::ALIAS_WRITES.lock().await;
    let github_guard = github.lock_for_factory_reset().await;
    let mut receipt =
        commit_factory_reset(&state, &orchestrator, &external_mcp, folder_guard.slots()).await?;
    // The authoritative wipe has committed. No subsequent cleanup failure
    // should cause the UI to retain the previous workspace.
    if !folder_guard.finish().await {
        receipt.cache_cleanup_failed = true;
    }
    match github_guard.finish(&state.store).await {
        Ok(cleared) => receipt.affected += cleared,
        Err(_) => receipt.pending_github_cleanup = true,
    }
    code_view::review::reset_local_data(&app, &review).await;
    #[cfg(target_os = "macos")]
    code_view::extensions::remove_all_storage(&app).await;
    super::agent_cli_driver::clear_idle_agents();
    finish_factory_reset(
        &state,
        &adaptation,
        &semantic_index,
        &code_graph,
        &external_mcp,
        retry_pending_credential_deletions(&state.store),
        &mut receipt,
    )
    .await;
    Ok(receipt)
}

async fn finish_factory_reset(
    state: &AppState,
    adaptation: &local_adaptation::LocalAdaptation,
    semantic_index: &local_semantic_index::LocalSemanticIndex,
    code_graph: &local_code_graph::LocalCodeGraph,
    external_mcp: &commands::external_mcp::ExternalMcpState,
    credential_cleanup: impl Future<Output = Result<(), String>>,
    receipt: &mut FactoryResetReceipt,
) {
    let default_privacy = AppSettings::default().privacy;
    #[cfg(any(test, not(feature = "mac-app-store")))]
    crate::code_view::table_links::clear_code_table_links_cache();
    let graph_reset = code_graph.factory_reset().await;
    let cleared = adaptation.clear().await;
    let semantic_cleared = semantic_index.factory_reset().await;
    adaptation
        .set_enabled(default_privacy.local_adaptation)
        .await;
    semantic_index
        .set_enabled(default_privacy.local_semantic_search)
        .await;
    receipt.pending_mcp_cleanup = external_mcp
        .retry_pending_token_deletions(&state.store)
        .await
        .is_err();
    receipt.pending_credential_cleanup = credential_cleanup.await.is_err();
    receipt.cache_cleanup_failed |=
        graph_reset.is_err() || cleared.is_err() || semantic_cleared.is_err();
    receipt.affected += cleared.unwrap_or_default() + semantic_cleared.unwrap_or_default();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        local_adaptation::{Kind, LocalAdaptation, Observation, Scope, SignalRequest},
        local_semantic_index::{LocalSemanticIndex, SemanticSearchInput, SemanticSyncInput},
    };
    use schema_model::{
        ConnectionSecurity, DatabaseInfo, SchemaDefinition, SslMode, TableDefinition,
    };
    use snapshot_store::UpsertWorkspaceRecord;

    fn pg_profile(
        database: &str,
        username: &str,
        server_source_id: Option<Uuid>,
    ) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            id: Uuid::new_v4(),
            display_name: format!("{username}@{database}"),
            host: "db.internal".into(),
            port: 5432,
            database: database.into(),
            username: username.into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Require,
            security: ConnectionSecurity::default(),
            sqlite: None,
            connection_sync: None,
            server_source_id,
            environment: None,
            read_only_lock: false,
            created_at: now,
            updated_at: now,
        }
    }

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

    fn delete_connection_input(source_id: Uuid) -> DeleteSourceDataInput {
        DeleteSourceDataInput {
            source_id,
            selection: DeleteSourceSelection {
                connection: true,
                history: false,
                semantics: false,
            },
            remove_database_credential: false,
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn delete_source_data_preserves_shared_l1_and_l2_scopes_until_last_connection_removed() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let server = pg_profile("", "admin", None);
        let reader = pg_profile("shop", "reader", Some(server.id));
        let writer = pg_profile("shop", "writer", Some(server.id));
        store.save_data_source(&server).await.unwrap();
        store.save_data_source(&reader).await.unwrap();
        store.save_data_source(&writer).await.unwrap();

        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let generation = adaptation.generation().unwrap();
        assert!(
            adaptation
                .record(
                    &store,
                    vec![
                        Observation {
                            scope: Scope::Database {
                                source_id: reader.id,
                            },
                            kind: Kind::Table,
                            group: None,
                            key: r#"["public","orders"]"#.into(),
                        },
                        Observation {
                            scope: Scope::Server {
                                source_id: server.id,
                            },
                            kind: Kind::Database,
                            group: None,
                            key: "shop".into(),
                        },
                    ],
                    generation,
                )
                .await
                .unwrap()
        );

        let mut reader_snapshot = DatabaseSnapshot::new(
            reader.id,
            DatabaseInfo {
                name: "shop".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![TableDefinition::empty("public", "payout_record")],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        reader_snapshot.canonicalize().unwrap();
        store
            .save_captured_snapshot(&reader_snapshot)
            .await
            .unwrap();
        let mut writer_snapshot = reader_snapshot.clone();
        writer_snapshot.id = Uuid::new_v4();
        writer_snapshot.source_id = writer.id;
        store
            .save_captured_snapshot(&writer_snapshot)
            .await
            .unwrap();
        semantic_index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: reader.id,
                    snapshot_id: reader_snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(semantic_index.status().await.indexed_tables, 1);

        let shared_alias_scope = local_adaptation::alias_scope(&reader).unwrap();
        assert_eq!(
            Some(shared_alias_scope.as_str()),
            local_adaptation::alias_scope(&writer).as_deref()
        );
        store
            .write_search_aliases(
                &[UpsertWorkspaceRecord {
                    id: None,
                    entity_type: super::super::search_aliases::ENTITY.into(),
                    scope_key: shared_alias_scope.clone(),
                    record_key: "alias-key-1".into(),
                    workspace_id: Some("personal".into()),
                    owner_id: None,
                    visibility: Some("personal".into()),
                    status: None,
                    payload_json: "{}".into(),
                    external_ref_json: None,
                }],
                None,
            )
            .await
            .unwrap();

        let state = state_with_store(store);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        let external_mcp = commands::external_mcp::ExternalMcpState::default();

        // Delete the first account; surviving writer shares both DB scope and (server, "shop").
        delete_source_data_inner(
            delete_connection_input(reader.id),
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await
        .unwrap();

        let db_signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Database {
                        source_id: writer.id,
                    },
                    kind: Kind::Table,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(db_signals.len(), 1);

        // Shared semantic scope must also be preserved for the surviving writer connection.
        assert_eq!(semantic_index.status().await.indexed_tables, 1);
        let surviving_hits = semantic_index
            .search_for_recall(
                &state.store,
                SemanticSearchInput {
                    source_id: writer.id,
                    snapshot_id: writer_snapshot.id,
                    query: "提现".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(surviving_hits.len(), 1);

        let server_signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Server {
                        source_id: server.id,
                    },
                    kind: Kind::Database,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(server_signals.len(), 1);
        assert_eq!(server_signals[0].key, "shop");

        assert_eq!(
            state
                .store
                .list_personal_search_aliases(&shared_alias_scope)
                .await
                .unwrap()
                .len(),
            1
        );

        // Delete the last connection referencing that DB; now L1 DB scope, (server, "shop"), L2 aliases, and L3 semantic scope must be cleaned.
        delete_source_data_inner(
            delete_connection_input(writer.id),
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await
        .unwrap();
        assert_eq!(semantic_index.status().await.indexed_tables, 0);

        assert!(
            state
                .store
                .list_personal_search_aliases(&shared_alias_scope)
                .await
                .unwrap()
                .is_empty()
        );
        let server_signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Server {
                        source_id: server.id,
                    },
                    kind: Kind::Database,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert!(server_signals.is_empty());

        // Re-save a connection with the same DB identity to verify L1 DB scope was actually wiped.
        let recreated = pg_profile("shop", "new_user", Some(server.id));
        state.store.save_data_source(&recreated).await.unwrap();
        let db_signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Database {
                        source_id: recreated.id,
                    },
                    kind: Kind::Table,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert!(db_signals.is_empty());
    }

    #[tokio::test]
    async fn delete_source_data_preserves_l1_cache_when_main_store_deletion_fails() {
        use sqlx::Connection;

        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("store.sqlite3");
        let store_url = format!("sqlite://{}?mode=rwc", store_path.display());
        let store = LocalSnapshotStore::open(&store_url).await.unwrap();
        let source = pg_profile("orders_db", "reader", None);
        store.save_data_source(&source).await.unwrap();

        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let generation = adaptation.generation().unwrap();
        assert!(
            adaptation
                .record(
                    &store,
                    vec![Observation {
                        scope: Scope::Database {
                            source_id: source.id,
                        },
                        kind: Kind::Table,
                        group: None,
                        key: r#"["public","orders"]"#.into(),
                    }],
                    generation,
                )
                .await
                .unwrap()
        );
        let mut snapshot = DatabaseSnapshot::new(
            source.id,
            DatabaseInfo {
                name: "orders_db".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![TableDefinition::empty("public", "payout_record")],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snapshot.canonicalize().unwrap();
        store.save_captured_snapshot(&snapshot).await.unwrap();
        semantic_index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: source.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();

        let mut conn = sqlx::SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new().filename(&store_path),
        )
        .await
        .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_data_source_delete BEFORE DELETE ON data_sources
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        conn.close().await.unwrap();

        let state = state_with_store(store);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        let result = delete_source_data_inner(
            delete_connection_input(source.id),
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await;
        assert!(result.is_err());

        // Main store failed, so neither L1 adaptation nor L3 semantic cache was prematurely cleared.
        assert_eq!(semantic_index.status().await.indexed_tables, 1);
        let signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Database {
                        source_id: source.id,
                    },
                    kind: Kind::Table,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0].key, r#"["public","orders"]"#);
    }

    #[tokio::test]
    async fn factory_reset_rollback_preserves_sources_and_resumes_external_mcp() {
        use sqlx::Connection;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reset.sqlite3");
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        let source = pg_profile("shop", "reader", None);
        store.save_data_source(&source).await.unwrap();
        let mut app = store.get_app_settings().await.unwrap();
        app.external_mcp.enabled = true;
        app.external_mcp.port = 0;
        app.privacy.offline_mode = false;
        store.save_app_settings(&app).await.unwrap();
        let mcp = commands::external_mcp::ExternalMcpState::default();
        let orchestrator = commands::agent_orchestrator_mcp::AgentOrchestratorState::default();
        let state = state_with_store(store);
        let mut conn = sqlx::SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new().filename(&path),
        )
        .await
        .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_reset BEFORE DELETE ON data_sources
                     BEGIN SELECT RAISE(ABORT, 'reset failed'); END",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        conn.close().await.unwrap();

        for paused in [false, true] {
            state.store.set_external_mcp_paused(paused).await.unwrap();
            let before = mcp.sync_with_settings(&state.store).await.unwrap();
            assert_eq!(before.running, !paused);
            assert!(
                commit_factory_reset(&state, &orchestrator, &mcp, &[Uuid::new_v4()])
                    .await
                    .is_err()
            );
            let restored = mcp.get_status(&state.store).await.unwrap();
            assert_eq!(restored.running, !paused);
            assert_eq!(restored.paused, paused);
            assert!(restored.last_error.is_none());
            assert!(!state.global_read_only.is_locked());
            assert_eq!(
                state.store.list_data_sources().await.unwrap(),
                std::slice::from_ref(&source)
            );
            assert!(
                state
                    .store
                    .pending_credential_deletions()
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert!(
                state
                    .store
                    .workspace_reset_generation()
                    .await
                    .unwrap()
                    .is_none()
            );
            retry_credentials_with(&state.store, |_, _| panic!("nothing was committed"))
                .await
                .unwrap();
        }
        mcp.shutdown_on_exit();
    }

    #[tokio::test]
    async fn factory_reset_credential_retry_blocks_offline_restore_until_cleanup() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = pg_profile("shop", "reader", None);
        store.save_data_source(&source).await.unwrap();
        let backup = PortableBackup {
            format_version: 1,
            exported_at: Utc::now().to_rfc3339(),
            source_id: source.id,
            source_profile: Some(source.clone()),
            source_settings: DataSourceSettings::defaults_for(source.id),
            snapshots: vec![],
            change_sets: vec![],
            annotations: vec![],
            domain_groups: vec![],
            saved_views: vec![],
            layouts: vec![],
            provenance: vec![],
            lineage: vec![],
            logical_relationships: vec![],
            ignored_relationship_inferences: vec![],
        };
        store.factory_reset().await.unwrap();
        assert!(
            connection_credentials::guard_source_credentials(&store, source.id)
                .await
                .is_err()
        );
        // An in-flight save must finish before cleanup starts.
        let writing = connection_credentials::CREDENTIAL_WRITES.read().await;
        let retry = retry_credentials_with(&store, |service, _| {
            if service == AI_KEYRING_SERVICE {
                return Err("simulated locked keychain".into());
            }
            Ok(())
        });
        tokio::pin!(retry);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut retry)
                .await
                .is_err()
        );
        assert!(store.save_data_source(&source).await.is_err());
        drop(writing);
        assert!(retry.await.is_err());
        let error = store.import_portable_model(&backup).await.unwrap_err();
        assert!(safe_store_error(error).contains("[credential-cleanup-pending]"));
        assert!(store.get_data_source(source.id).await.unwrap().is_none());
        assert!(store.list_data_source_settings().await.unwrap().is_empty());
        assert_eq!(
            store.pending_credential_deletions().await.unwrap(),
            [(source.id, CredentialKind::Ai)]
        );
        retry_credentials_with(&store, move |service, id| {
            assert_eq!((service, id), (AI_KEYRING_SERVICE, source.id));
            Ok(())
        })
        .await
        .unwrap();
        store.import_portable_model(&backup).await.unwrap();
        let restored = store.get_data_source(source.id).await.unwrap().unwrap();
        assert!(restored.host.is_empty());
        retry_credentials_with(&store, |_, _| panic!("must not delete a new credential"))
            .await
            .unwrap();
        assert!(
            store
                .pending_credential_deletions()
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn factory_reset_finishes_after_mcp_keychain_failure() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = pg_profile("shop", "reader", None);
        store.save_data_source(&source).await.unwrap();
        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), false);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        let created = external_mcp
            .save_profile_inner(
                &store,
                commands::external_mcp::SaveExternalMcpProfileInput {
                    id: None,
                    name: "Shop".into(),
                    source_id: source.id,
                    project_id: None,
                    context_scope: settings_model::AiContextScope::OneHop,
                    allow_full_schema: true,
                    selected_table_keys: Vec::new(),
                    include_comments: true,
                    include_confirmed_semantics: true,
                    allow_local_adaptation: false,
                    enabled: true,
                },
            )
            .await
            .unwrap();
        external_mcp.set_fail_delete_for_test(created.profile.id);
        adaptation
            .record(
                &store,
                vec![Observation {
                    scope: Scope::Database {
                        source_id: source.id,
                    },
                    kind: Kind::Table,
                    group: None,
                    key: r#"["public","orders"]"#.into(),
                }],
                adaptation.generation().unwrap(),
            )
            .await
            .unwrap();
        let cache_file = dir.path().join("local-adaptation.sqlite3");
        assert!(cache_file.exists());
        adaptation.set_enabled(false).await;
        let state = state_with_store(store);
        assert!(!state.global_read_only.is_locked());
        let orchestrator = commands::agent_orchestrator_mcp::AgentOrchestratorState::default();
        let mut receipt = commit_factory_reset(&state, &orchestrator, &external_mcp, &[])
            .await
            .unwrap();
        let affected = receipt.affected;
        let attempts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&attempts);
        let cleanup = retry_credentials_with(&state.store, move |service, id| {
            assert_eq!(id, source.id);
            recorded.lock().unwrap().push(service);
            if service == connection_credentials::SSH_SERVICE {
                return Err("simulated second deletion failure".to_owned());
            }
            Ok(())
        });
        finish_factory_reset(
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
            cleanup,
            &mut receipt,
        )
        .await;
        assert!(receipt.pending_mcp_cleanup);
        assert!(receipt.pending_credential_cleanup);
        assert!(receipt.workspace_reset_generation.is_some());
        assert_eq!(
            *attempts.lock().unwrap(),
            [
                KEYRING_SERVICE,
                connection_credentials::SSH_SERVICE,
                AI_KEYRING_SERVICE,
                CLOUD_KEYRING_SERVICE,
                CLOUD_REFRESH_KEYRING_SERVICE,
            ]
        );
        assert_eq!(
            state.store.pending_credential_deletions().await.unwrap(),
            [(source.id, CredentialKind::Ssh)]
        );
        retry_credentials_with(&state.store, move |service, id| {
            assert_eq!(
                (service, id),
                (connection_credentials::SSH_SERVICE, source.id)
            );
            Ok(())
        })
        .await
        .unwrap();
        retry_credentials_with(&state.store, |_, _| panic!("already cleaned up"))
            .await
            .unwrap();
        assert!(!receipt.cache_cleanup_failed);
        assert!(receipt.affected > affected);
        assert!(state.store.list_data_sources().await.unwrap().is_empty());
        assert_eq!(
            state
                .store
                .pending_external_mcp_token_deletions()
                .await
                .unwrap(),
            [created.profile.id]
        );
        assert!(state.global_read_only.is_locked());
        assert!(!cache_file.exists());
        assert!(code_graph.generation() > 0);
        let defaults = AppSettings::default().privacy;
        assert_eq!(adaptation.is_enabled(), defaults.local_adaptation);
        assert_eq!(
            semantic_index.generation().is_some(),
            defaults.local_semantic_search
        );
    }

    #[tokio::test]
    async fn delete_source_data_evicts_external_mcp_tokens_and_cleans_backend() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = pg_profile("shop", "reader", None);
        store.save_data_source(&source).await.unwrap();

        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        let created = external_mcp
            .save_profile_inner(
                &store,
                commands::external_mcp::SaveExternalMcpProfileInput {
                    id: None,
                    name: "Shop MCP".into(),
                    source_id: source.id,
                    project_id: None,
                    context_scope: settings_model::AiContextScope::OneHop,
                    allow_full_schema: true,
                    selected_table_keys: Vec::new(),
                    include_comments: true,
                    include_confirmed_semantics: true,
                    allow_local_adaptation: false,
                    enabled: true,
                },
            )
            .await
            .unwrap();
        assert!(
            external_mcp
                .has_stored_or_cached_token(created.profile.id)
                .await
        );

        let state = state_with_store(store);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        delete_source_data_inner(
            delete_connection_input(source.id),
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await
        .unwrap();

        assert!(
            !external_mcp
                .has_stored_or_cached_token(created.profile.id)
                .await
        );
        assert!(
            state
                .store
                .list_external_mcp_profiles_for_source(source.id)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn delete_source_data_runs_all_post_sqlite_cleanups_even_when_external_mcp_purge_fails() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = pg_profile("shop_fail_purge", "reader", None);
        store.save_data_source(&source).await.unwrap();

        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let generation = adaptation.generation().unwrap();
        assert!(
            adaptation
                .record(
                    &store,
                    vec![Observation {
                        scope: Scope::Database {
                            source_id: source.id,
                        },
                        kind: Kind::Table,
                        group: None,
                        key: r#"["public","orders"]"#.into(),
                    }],
                    generation,
                )
                .await
                .unwrap()
        );
        let mut snapshot = DatabaseSnapshot::new(
            source.id,
            DatabaseInfo {
                name: "shop_fail_purge".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![TableDefinition::empty("public", "payout_record")],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snapshot.canonicalize().unwrap();
        store.save_captured_snapshot(&snapshot).await.unwrap();
        semantic_index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: source.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(semantic_index.status().await.indexed_tables, 1);

        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        let p1 = external_mcp
            .save_profile_inner(
                &store,
                commands::external_mcp::SaveExternalMcpProfileInput {
                    id: None,
                    name: "MCP 1".into(),
                    source_id: source.id,
                    project_id: None,
                    context_scope: settings_model::AiContextScope::OneHop,
                    allow_full_schema: true,
                    selected_table_keys: Vec::new(),
                    include_comments: true,
                    include_confirmed_semantics: true,
                    allow_local_adaptation: false,
                    enabled: true,
                },
            )
            .await
            .unwrap();
        let p2 = external_mcp
            .save_profile_inner(
                &store,
                commands::external_mcp::SaveExternalMcpProfileInput {
                    id: None,
                    name: "MCP 2".into(),
                    source_id: source.id,
                    project_id: None,
                    context_scope: settings_model::AiContextScope::OneHop,
                    allow_full_schema: true,
                    selected_table_keys: Vec::new(),
                    include_comments: true,
                    include_confirmed_semantics: true,
                    allow_local_adaptation: false,
                    enabled: true,
                },
            )
            .await
            .unwrap();
        external_mcp.set_fail_delete_for_test(p1.profile.id);

        let state = state_with_store(store);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        let repo_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(repo_dir.path().join("src")).unwrap();
        std::fs::write(
            repo_dir.path().join("src/payout.ts"),
            "export function fetchPayout() { return 'SELECT * FROM payout_record'; }\n",
        )
        .unwrap();
        let target =
            local_code_graph::CodeGraphProjectTarget::open(Uuid::new_v4(), repo_dir.path())
                .unwrap();
        let census_before = code_graph
            .query_census(&target, Some(&snapshot), None, Some(source.id))
            .await
            .unwrap();
        assert!(census_before.linked_table_count >= 1);

        let res = delete_source_data_inner(
            delete_connection_input(source.id),
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await;
        assert!(
            res.is_err(),
            "error from keychain purge should still surface"
        );

        // All subsequent cleanups MUST still have executed!
        assert!(!external_mcp.has_stored_or_cached_token(p2.profile.id).await);
        assert_eq!(semantic_index.status().await.indexed_tables, 0);
        // Verify code_graph table_lineage for deleted source_id was wiped despite earlier purge error!
        let lineage_rows: i64 = {
            let pool =
                sqlx::SqlitePool::connect(&format!("sqlite://{}", code_graph.db_path().display()))
                    .await
                    .unwrap();
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM table_lineage WHERE source_key = ?")
                    .bind(local_code_graph::compute_source_key(source.id))
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            pool.close().await;
            count
        };
        assert_eq!(lineage_rows, 0);

        let recreated = pg_profile("shop_fail_purge", "new_user", None);
        state.store.save_data_source(&recreated).await.unwrap();
        let db_signals = adaptation
            .signals(
                &state.store,
                SignalRequest {
                    scope: Scope::Database {
                        source_id: recreated.id,
                    },
                    kind: Kind::Table,
                    group: None,
                },
            )
            .await
            .unwrap();
        assert!(db_signals.is_empty());
    }

    #[tokio::test]
    async fn delete_source_history_only_clears_code_graph_table_lineage() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = pg_profile("history_lineage_db", "reader", None);
        store.save_data_source(&source).await.unwrap();

        let mut snapshot = DatabaseSnapshot::new(
            source.id,
            DatabaseInfo {
                name: "history_lineage_db".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![TableDefinition::empty("public", "payout_record")],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snapshot.canonicalize().unwrap();
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let adaptation = LocalAdaptation::new(dir.path(), true);
        let semantic_index = LocalSemanticIndex::new(dir.path(), true);
        let code_graph = local_code_graph::LocalCodeGraph::new(dir.path());
        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        let state = state_with_store(store);

        let repo_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(repo_dir.path().join("src")).unwrap();
        std::fs::write(
            repo_dir.path().join("src/payout.ts"),
            "export function fetchPayout() { return 'SELECT * FROM payout_record'; }\n",
        )
        .unwrap();
        let target =
            local_code_graph::CodeGraphProjectTarget::open(Uuid::new_v4(), repo_dir.path())
                .unwrap();
        let census_before = code_graph
            .query_census(&target, Some(&snapshot), None, Some(source.id))
            .await
            .unwrap();
        assert!(census_before.linked_table_count >= 1);

        // Delete ONLY history (connection: false, history: true)
        delete_source_data_inner(
            DeleteSourceDataInput {
                source_id: source.id,
                selection: DeleteSourceSelection {
                    connection: false,
                    history: true,
                    semantics: false,
                },
                remove_database_credential: false,
            },
            &state,
            &adaptation,
            &semantic_index,
            &code_graph,
            &external_mcp,
        )
        .await
        .unwrap();

        let lineage_rows: i64 = {
            let pool =
                sqlx::SqlitePool::connect(&format!("sqlite://{}", code_graph.db_path().display()))
                    .await
                    .unwrap();
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM table_lineage WHERE source_key = ?")
                    .bind(local_code_graph::compute_source_key(source.id))
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            pool.close().await;
            count
        };
        assert_eq!(
            lineage_rows, 0,
            "deleting history must wipe cached table_lineage rows for that source"
        );
    }
}
