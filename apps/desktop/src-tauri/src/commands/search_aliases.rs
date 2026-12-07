//! Personal, local-only aliases backed by workspace-record edges.
use std::collections::HashSet;

use schema_model::{DataSourceProfile, DatabaseSnapshot, DatabaseType};
use serde::{Deserialize, Serialize};
use snapshot_store::{LocalSnapshotStore, UpsertWorkspaceRecord};
use tauri::State;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::{
    AppState,
    local_adaptation::{alias_scope, sha256},
    safe_store_error,
};

pub(crate) const ENTITY: &str = "search_alias";
const WORKSPACE: &str = "personal";
const MAX_ALIASES: usize = 500;
pub(crate) static ALIAS_WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const MISSING_SOURCE: &str = "The selected data source no longer exists.";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AliasPayload {
    alias: String,
    normalized_alias: String,
    table_key: String,
    enabled: bool,
    source_display_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchAlias {
    record_key: String,
    #[serde(flatten)]
    payload: AliasPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AliasInput {
    source_id: Uuid,
    snapshot_id: Uuid,
    alias: String,
    table_key: String,
    enabled: bool,
    replace_key: Option<String>,
}

async fn source(
    store: &LocalSnapshotStore,
    source_id: Uuid,
) -> Result<(String, DataSourceProfile), String> {
    let profile = store
        .get_data_source(source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or(MISSING_SOURCE)?;
    let scope = alias_scope(&profile).ok_or(MISSING_SOURCE)?;
    if profile.database_type == DatabaseType::Sqlite {
        let fallback = format!("db:sqlite:{source_id}");
        if fallback != scope {
            store
                .rebind_personal_search_aliases(&fallback, &scope)
                .await
                .map_err(safe_store_error)?;
        }
    }
    Ok((scope, profile))
}

pub(crate) fn deletion_scopes(profile: &DataSourceProfile) -> Vec<String> {
    let mut scopes: Vec<_> = alias_scope(profile).into_iter().collect();
    if profile.database_type == DatabaseType::Sqlite {
        let fallback = format!("db:sqlite:{}", profile.id);
        if !scopes.contains(&fallback) {
            scopes.push(fallback);
        }
    }
    scopes
}

async fn list(store: &LocalSnapshotStore, scope: &str) -> Result<Vec<SearchAlias>, String> {
    Ok(store
        .list_personal_search_aliases(scope)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .filter_map(|record| {
            let payload = serde_json::from_str::<AliasPayload>(&record.payload_json).ok()?;
            (alias_key(&payload.normalized_alias, &payload.table_key) == record.record_key)
                .then_some(SearchAlias {
                    record_key: record.record_key,
                    payload,
                })
        })
        .collect())
}

fn alias_key(normalized: &str, table: &str) -> String {
    format!("{}:{}", &sha256(normalized)[..32], &sha256(table)[..32])
}

fn normalize(value: &str) -> Result<(String, String), String> {
    let trimmed = value.trim();
    let folded = trimmed.nfkc().collect::<String>();
    let normalized = folded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if normalized.is_empty()
        || trimmed.chars().count() > 24
        || normalized.chars().count() > 24
        || value
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
    {
        return Err(
            "Enter an alias of 1 to 24 characters without line breaks or control characters."
                .into(),
        );
    }
    Ok((trimmed.into(), normalized))
}

fn alias_payload(
    alias: &str,
    table_key: String,
    enabled: bool,
    display_name: &str,
) -> Result<AliasPayload, String> {
    let (alias, normalized_alias) = normalize(alias)?;
    Ok(AliasPayload {
        alias,
        normalized_alias,
        table_key,
        enabled,
        source_display_name: display_name.into(),
    })
}

fn upsert(scope: &str, key: &str, payload: &AliasPayload) -> Result<UpsertWorkspaceRecord, String> {
    Ok(UpsertWorkspaceRecord {
        id: None,
        entity_type: ENTITY.into(),
        scope_key: scope.into(),
        record_key: key.into(),
        workspace_id: Some(WORKSPACE.into()),
        owner_id: None,
        visibility: Some(WORKSPACE.into()),
        status: None,
        payload_json: serde_json::to_string(payload).map_err(|_| "Unable to encode the alias.")?,
        external_ref_json: None,
    })
}

async fn latest(
    store: &LocalSnapshotStore,
    source_id: Uuid,
    snapshot_id: Uuid,
) -> Result<DatabaseSnapshot, String> {
    store
        .latest_snapshot(source_id)
        .await
        .map_err(safe_store_error)?
        .filter(|snapshot| snapshot.id == snapshot_id)
        .ok_or_else(|| "Open the latest model before managing aliases.".into())
}

fn table_keys(snapshot: &DatabaseSnapshot) -> HashSet<String> {
    snapshot
        .schemas
        .iter()
        .flat_map(|schema| &schema.tables)
        .filter_map(|table| serde_json::to_string(&[&table.key.schema, &table.key.name]).ok())
        .collect()
}

#[tauri::command]
pub(crate) async fn list_search_aliases(
    source_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<SearchAlias>, String> {
    let _lock = crate::acquire_cloud_operation(&state, source_id).await?;
    let _aliases = ALIAS_WRITES.lock().await;
    let (scope, _) = source(&state.store, source_id).await?;
    list(&state.store, &scope).await
}

#[tauri::command]
pub(crate) async fn save_search_alias(
    input: AliasInput,
    state: State<'_, AppState>,
) -> Result<SearchAlias, String> {
    let _lock = crate::acquire_cloud_operation(&state, input.source_id).await?;
    let _aliases = ALIAS_WRITES.lock().await;
    let (scope, profile) = source(&state.store, input.source_id).await?;
    let snapshot = latest(&state.store, input.source_id, input.snapshot_id).await?;
    let records = list(&state.store, &scope).await?;
    let editing = input
        .replace_key
        .as_ref()
        .and_then(|key| records.iter().find(|record| &record.record_key == key));
    if input.replace_key.is_some() && editing.is_none() {
        return Err("The selected alias was removed. Refresh and try again.".into());
    }
    if !table_keys(&snapshot).contains(&input.table_key)
        && editing.is_none_or(|record| record.payload.table_key != input.table_key)
    {
        return Err("The selected table no longer exists.".into());
    }
    let payload = alias_payload(
        &input.alias,
        input.table_key,
        input.enabled,
        &profile.display_name,
    )?;
    let record_key = alias_key(&payload.normalized_alias, &payload.table_key);
    let existing = records.iter().any(|record| record.record_key == record_key);
    if existing && input.replace_key.as_deref() != Some(&record_key) {
        return Err("This table already has that alias.".into());
    }
    if !existing && editing.is_none() && records.len() >= MAX_ALIASES {
        return Err("This database has reached its personal alias limit.".into());
    }
    let replaced = input
        .replace_key
        .as_deref()
        .filter(|old| *old != record_key)
        .map(|old| (scope.as_str(), old));
    state
        .store
        .write_search_aliases(&[upsert(&scope, &record_key, &payload)?], replaced)
        .await
        .map_err(safe_store_error)?;
    Ok(SearchAlias {
        record_key,
        payload,
    })
}

#[tauri::command]
pub(crate) async fn delete_search_alias(
    source_id: Uuid,
    record_key: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let _lock = crate::acquire_cloud_operation(&state, source_id).await?;
    let _aliases = ALIAS_WRITES.lock().await;
    let (scope, _) = source(&state.store, source_id).await?;
    state
        .store
        .write_search_aliases(&[], Some((&scope, &record_key)))
        .await
        .map_err(safe_store_error)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CopyInput {
    from_source_id: Uuid,
    to_source_id: Uuid,
    snapshot_id: Uuid,
    record_keys: Vec<String>,
}

// A MySQL schema is the database name. Preserve the exact table identifier
// when copying into the corresponding schema of another MySQL database.
fn mysql_copy_table_key(key: &str, from_database: &str, to_database: &str) -> Option<String> {
    let [schema, table]: [String; 2] = serde_json::from_str(key).ok()?;
    if schema == from_database {
        serde_json::to_string(&[to_database, table.as_str()]).ok()
    } else {
        Some(key.to_owned())
    }
}

#[tauri::command]
pub(crate) async fn copy_search_aliases(
    input: CopyInput,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    copy_search_aliases_inner(input, &state).await
}

async fn copy_search_aliases_inner(input: CopyInput, state: &AppState) -> Result<usize, String> {
    if input.from_source_id == input.to_source_id || input.record_keys.len() > MAX_ALIASES {
        return Err("Select another database and at most 500 aliases.".into());
    }
    // Sort both locks so simultaneous copies in opposite directions cannot deadlock.
    let first = input.from_source_id.min(input.to_source_id);
    let second = input.from_source_id.max(input.to_source_id);
    let _first = crate::acquire_cloud_operation(state, first).await?;
    let _second = crate::acquire_cloud_operation(state, second).await?;
    let _aliases = ALIAS_WRITES.lock().await;
    let (from, from_profile) = source(&state.store, input.from_source_id).await?;
    let (target, profile) = source(&state.store, input.to_source_id).await?;
    let mysql_copy = from_profile.database_type == DatabaseType::MySql
        && profile.database_type == DatabaseType::MySql;
    if from == target {
        return Ok(0);
    }
    let snapshot = latest(&state.store, input.to_source_id, input.snapshot_id).await?;
    let valid_tables = table_keys(&snapshot);
    let existing = list(&state.store, &target).await?;
    let conflicts: HashSet<_> = existing
        .iter()
        .map(|record| &record.payload.normalized_alias)
        .collect();
    let chosen: HashSet<_> = input.record_keys.iter().collect();
    let mut seen_targets = HashSet::new();
    let mut batch = Vec::new();
    for mut record in list(&state.store, &from).await? {
        if !chosen.contains(&record.record_key)
            || conflicts.contains(&record.payload.normalized_alias)
        {
            continue;
        }
        if mysql_copy {
            let Some(table_key) = mysql_copy_table_key(
                &record.payload.table_key,
                &from_profile.database,
                &profile.database,
            ) else {
                continue;
            };
            record.payload.table_key = table_key;
        }
        if !valid_tables.contains(&record.payload.table_key) {
            continue;
        }
        let target_key = alias_key(&record.payload.normalized_alias, &record.payload.table_key);
        if !seen_targets.insert(target_key.clone()) {
            continue;
        }
        record
            .payload
            .source_display_name
            .clone_from(&profile.display_name);
        batch.push(upsert(&target, &target_key, &record.payload)?);
    }
    if existing.len() + batch.len() > MAX_ALIASES {
        return Err("The target database would exceed its personal alias limit.".into());
    }
    state
        .store
        .write_search_aliases(&batch, None)
        .await
        .map_err(safe_store_error)
}

// The prepared-request boundary also defends against an alias read racing a
// source switch or an edit. No alias text is copied into the request here.
pub(crate) async fn verify_remote_text(
    store: &LocalSnapshotStore,
    profile: &DataSourceProfile,
    question: &str,
    current_question: Option<&str>,
) -> Result<(), String> {
    let fold = |text: &str| {
        text.nfkc()
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    let question = fold(question);
    let current = current_question.map(fold);
    for scope in deletion_scopes(profile) {
        for alias in list(store, &scope).await? {
            let word = &alias.payload.normalized_alias;
            if contains_word(&question, word)
                || current
                    .as_ref()
                    .is_some_and(|text| contains_word(text, word))
            {
                return Err("This request includes a personal alias. Use its table context and prepare a new preview.".into());
            }
        }
    }
    Ok(())
}

fn contains_word(text: &str, word: &str) -> bool {
    let identifier = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
    if word.is_empty() {
        return false;
    }
    if !word.chars().all(|ch| identifier(ch) || ch == ' ') {
        return text.contains(word);
    }
    text.match_indices(word).any(|(start, found)| {
        !text[..start].chars().next_back().is_some_and(identifier)
            && !text[start + found.len()..]
                .chars()
                .next()
                .is_some_and(identifier)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_copy_rebinds_the_owning_database_and_keys_the_new_edge() {
        let original = r#"["shop_dev","creator.goods"]"#;
        let moved = mysql_copy_table_key(original, "shop_dev", "shop_prod").unwrap();
        assert_eq!(moved, r#"["shop_prod","creator.goods"]"#);
        assert_ne!(
            alias_key("业务商品", original),
            alias_key("业务商品", &moved)
        );
        let different_schema = r#"["another_database","creator.goods"]"#;
        assert_eq!(
            mysql_copy_table_key(different_schema, "shop_dev", "shop_prod").as_deref(),
            Some(different_schema)
        );
    }

    #[test]
    fn alias_edges_are_distinct_and_safe_for_portable_entity_identifiers() {
        let (_, word) = normalize(" Ａlias　中文 ").unwrap();
        assert_eq!(word, "alias 中文");
        let a = alias_key(&word, r#"["public","first|table"]"#);
        let b = alias_key(&word, r#"["public","second"]"#);
        assert_ne!(a, b);
        assert!(!a.contains('|'));
        assert!(normalize("a\nb").is_err());
        assert!(normalize(&"中".repeat(25)).is_err());
    }

    #[tokio::test]
    async fn copy_search_aliases_deduplicates_colliding_target_keys_across_mysql_schemas() {
        use schema_model::{
            ConnectionSecurity, DatabaseInfo, SchemaDefinition, SslMode, TableDefinition,
        };
        let now = chrono::Utc::now();
        let make_mysql = |database: &str| DataSourceProfile {
            id: Uuid::new_v4(),
            display_name: database.into(),
            host: "127.0.0.1".into(),
            port: 3306,
            database: database.into(),
            username: "reader".into(),
            database_type: DatabaseType::MySql,
            ssl_mode: SslMode::Disable,
            security: ConnectionSecurity::default(),
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            created_at: now,
            updated_at: now,
        };
        let from_profile = make_mysql("shop_dev");
        let to_profile = make_mysql("shop_prod");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store.save_data_source(&from_profile).await.unwrap();
        store.save_data_source(&to_profile).await.unwrap();

        let snapshot = DatabaseSnapshot::new(
            to_profile.id,
            DatabaseInfo {
                name: "shop_prod".into(),
                database_type: DatabaseType::MySql,
                version: "8.0".into(),
            },
            vec![SchemaDefinition {
                name: "shop_prod".into(),
                tables: vec![TableDefinition::empty("shop_prod", "orders")],
                views: vec![],
                enums: vec![],
                programs: vec![],
                dependencies: vec![],
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let from_scope = alias_scope(&from_profile).unwrap();
        let p1 = alias_payload(
            "orders",
            r#"["shop_dev","orders"]"#.into(),
            true,
            &from_profile.display_name,
        )
        .unwrap();
        let p2 = alias_payload(
            "orders",
            r#"["shop_prod","orders"]"#.into(),
            false,
            &from_profile.display_name,
        )
        .unwrap();
        let k1 = alias_key(&p1.normalized_alias, &p1.table_key);
        let k2 = alias_key(&p2.normalized_alias, &p2.table_key);
        assert_ne!(k1, k2);
        let mut first_record = upsert(&from_scope, &k1, &p1).unwrap();
        first_record.id = Some("00000000-0000-0000-0000-000000000001".into());
        let mut second_record = upsert(&from_scope, &k2, &p2).unwrap();
        second_record.id = Some("00000000-0000-0000-0000-000000000002".into());
        store
            .write_search_aliases(&[first_record, second_record], None)
            .await
            .unwrap();

        let state = AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: std::sync::Arc::new(tokio::sync::Semaphore::new(840)),
            snapshot_captures: std::sync::Arc::default(),
            cloud_operations: std::sync::Arc::default(),
            active_queries: std::sync::Arc::default(),
            write_gates: std::sync::Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        };

        let copied = copy_search_aliases_inner(
            CopyInput {
                from_source_id: from_profile.id,
                to_source_id: to_profile.id,
                snapshot_id: snapshot.id,
                record_keys: vec![k1, k2],
            },
            &state,
        )
        .await
        .unwrap();

        assert_eq!(copied, 1);
        let target_scope = alias_scope(&to_profile).unwrap();
        let stored = list(&state.store, &target_scope).await.unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].payload.table_key, r#"["shop_prod","orders"]"#);
        // First alias must not be overwritten by the duplicate second one.
        assert!(stored[0].payload.enabled);
    }
}
