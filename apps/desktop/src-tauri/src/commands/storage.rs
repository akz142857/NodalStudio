//! Local storage usage, cleanup and data-source management commands.

use std::collections::HashSet;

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
) -> Result<u64, String> {
    if input.confirmation != "DELETE LOCAL DATA" {
        return Err("Factory reset requires the exact confirmation phrase.".into());
    }
    let _connection_sync =
        connection_sync::folder::prepare_factory_reset(&connection_folder, &state.store).await?;
    let _aliases = super::search_aliases::ALIAS_WRITES.lock().await;
    let external_mcp_profile_ids: Vec<Uuid> = state
        .store
        .list_external_mcp_profiles()
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .map(|profile| profile.id)
        .collect();
    // Stop serving now; Keychain tokens are deleted only after the store wipe succeeds.
    external_mcp.stop_for_factory_reset().await;
    let profiles = state
        .store
        .list_data_sources()
        .await
        .map_err(safe_store_error)?;
    for profile in &profiles {
        delete_secret(KEYRING_SERVICE, profile.id)?;
        delete_secret(connection_credentials::SSH_SERVICE, profile.id)?;
        delete_secret(AI_KEYRING_SERVICE, profile.id)?;
        delete_secret(CLOUD_KEYRING_SERVICE, profile.id)?;
        delete_secret(CLOUD_REFRESH_KEYRING_SERVICE, profile.id)?;
    }
    let github_cleared = github.purge_all_for_reset().await?;
    #[cfg(any(test, not(feature = "mac-app-store")))]
    crate::code_view::table_links::clear_code_table_links_cache();
    let _ = code_graph.factory_reset().await;
    code_view::review::reset_local_data(&app, &review).await;
    #[cfg(target_os = "macos")]
    code_view::extensions::remove_all_storage(&app).await;
    super::agent_cli_driver::clear_idle_agents();
    let affected = orchestrator
        .reset_local_data(&state.store)
        .await
        .map_err(safe_store_error)?;
    external_mcp
        .purge_tokens_after_factory_reset(&external_mcp_profile_ids)
        .await?;
    #[cfg(any(test, not(feature = "mac-app-store")))]
    crate::code_view::table_links::clear_code_table_links_cache();
    let _ = code_graph.factory_reset().await;
    let cleared = adaptation.clear().await.unwrap_or_default();
    let semantic_cleared = semantic_index.factory_reset().await.unwrap_or_default();
    let default_privacy = AppSettings::default().privacy;
    adaptation
        .set_enabled(default_privacy.local_adaptation)
        .await;
    semantic_index
        .set_enabled(default_privacy.local_semantic_search)
        .await;
    state.global_read_only.set_locked(true);
    state.notify_offline(false);
    Ok(affected + cleared + semantic_cleared + github_cleared)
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
            .search(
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
