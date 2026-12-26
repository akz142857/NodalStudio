//! Tauri IPC commands for the local cross-layer code graph & SCIP engine.
//!
//! Unconditionally available in both Community and Mac App Store builds.
//! Enforces strict project-ID authorization (`ReviewState::resolve_code_graph_target_by_id`)
//! and picker/bookmark + `cap_std` `O_NOFOLLOW` path authorization on SCIP imports.

use std::{
    io::{ErrorKind, Read as _},
    path::Path,
};

use schema_model::{DatabaseSnapshot, LogicalRelationship};
use serde::Deserialize;
use snapshot_store::LocalSnapshotStore;
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::{
    AppState,
    code_view::{
        files::{Repository, open_nested_directory, open_regular_file_nofollow},
        review::ReviewState,
        table_links::is_safe_mcp_relative_path,
    },
    local_code_graph::{
        CodeGraphProjectTarget, LocalCodeGraph,
        query::{
            BlastRadiusQuery, BlastRadiusTarget, CallersQuery, CodeCallersResult,
            ContextCensusResult, CrossLayerBlastRadiusResult, MAX_BLAST_DEPTH, MAX_CALLERS_DEPTH,
            MAX_CALLERS_LIMIT, ScipImportReceipt,
        },
        scip::MAX_SCIP_FILE_BYTES,
    },
};

const AUTO_DISCOVER_SCIP_PATHS: [(&str, &str); 3] = [
    ("", "index.scip"),
    (".scip", "index.scip"),
    (".nodalstudio", "index.scip"),
];

const MAX_SYMBOL_QUERY_CHARS: usize = 256;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InspectCodeGraphBlastRadiusInput {
    pub project_id: Uuid,
    #[serde(default)]
    pub source_id: Option<Uuid>,
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
    pub target_kind: String, // "table" | "column" | "symbol" | "git_diff"
    #[serde(default)]
    pub table_key: Option<String>,
    #[serde(default)]
    pub column: Option<String>,
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub rel_path: Option<String>,
    #[serde(default)]
    pub max_depth: Option<u8>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InspectCodeGraphCallersInput {
    pub project_id: Uuid,
    pub symbol: String,
    #[serde(default)]
    pub rel_path: Option<String>,
    #[serde(default)]
    pub depth: Option<u8>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_field_names)]
pub(crate) struct GetCodeGraphCensusInput {
    pub project_id: Uuid,
    #[serde(default)]
    pub source_id: Option<Uuid>,
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportCodeGraphScipInput {
    pub project_id: Uuid,
    #[serde(default)]
    pub scip_path: Option<String>,
    #[serde(default)]
    pub source_id: Option<Uuid>,
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
}

async fn resolve_target_for_command(
    app: &AppHandle,
    review: &ReviewState,
    project_id: Uuid,
) -> Result<CodeGraphProjectTarget, String> {
    let app_clone = app.clone();
    // `ReviewState` cannot cross `'static` directly unless accessed via `AppHandle::state`.
    let _ = review;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager as _;
        let state = app_clone.state::<ReviewState>();
        state.resolve_code_graph_target_by_id(&app_clone, project_id)
    })
    .await
    .map_err(|_| "internal::Unable to resolve authorized code project.".to_owned())?
    .ok_or_else(|| "not_found::Authorized code project is unavailable.".to_owned())
}

async fn resolve_optional_snapshot(
    store: &LocalSnapshotStore,
    source_id: Option<Uuid>,
    snapshot_id: Option<Uuid>,
) -> Result<(Option<DatabaseSnapshot>, Option<Uuid>), String> {
    match (source_id, snapshot_id) {
        (Some(src_id), Some(snap_id)) => {
            let snap = store
                .get_snapshot(snap_id)
                .await
                .map_err(|_| "storage_failed::Unable to load database snapshot.".to_owned())?
                .ok_or_else(|| "not_found::Database snapshot not found.".to_owned())?;
            if snap.source_id != src_id {
                return Err(
                    "not_found::Database snapshot does not belong to the requested data source."
                        .to_owned(),
                );
            }
            Ok((Some(snap), Some(src_id)))
        }
        (Some(src_id), None) => {
            let snap = store.latest_snapshot(src_id).await.map_err(|_| {
                "storage_failed::Unable to load latest database snapshot.".to_owned()
            })?;
            Ok((snap, Some(src_id)))
        }
        (None, Some(snap_id)) => {
            let snap = store
                .get_snapshot(snap_id)
                .await
                .map_err(|_| "storage_failed::Unable to load database snapshot.".to_owned())?
                .ok_or_else(|| "not_found::Database snapshot not found.".to_owned())?;
            let derived_source = snap.source_id;
            Ok((Some(snap), Some(derived_source)))
        }
        (None, None) => Ok((None, None)),
    }
}

async fn load_logical_relationships_for(
    store: &LocalSnapshotStore,
    source_id: Option<Uuid>,
) -> Vec<LogicalRelationship> {
    match source_id {
        Some(src_id) => store
            .list_logical_relationships(src_id)
            .await
            .unwrap_or_default(),
        None => Vec::new(),
    }
}

fn validate_optional_rel_path(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if !is_safe_mcp_relative_path(trimmed) {
        return Err("invalid_argument::Invalid or disallowed project-relative path.".to_owned());
    }
    Ok(Some(trimmed.to_owned()))
}

fn read_project_relative_scip_bytes(target: &CodeGraphProjectTarget) -> Result<Vec<u8>, String> {
    let (repo, _) =
        Repository::open_directory(&target.canonical_root, Some(&target.root_identity))?;
    let max_u64 = u64::try_from(MAX_SCIP_FILE_BYTES).unwrap_or(u64::MAX);

    for (parent_rel, file_name) in AUTO_DISCOVER_SCIP_PATHS {
        let parent_dir = if parent_rel.is_empty() {
            repo.dir
                .try_clone()
                .map_err(|_| "Unable to inspect project root directory.".to_owned())?
        } else {
            match open_nested_directory(&repo.dir, Path::new(parent_rel)) {
                Ok(dir) => dir,
                Err(err) if err.kind() == ErrorKind::NotFound => continue,
                Err(_) => {
                    return Err(
                        "SCIP index directory cannot be opened safely (symlinks are rejected)."
                            .to_owned(),
                    );
                }
            }
        };

        match open_regular_file_nofollow(&parent_dir, Path::new(file_name), max_u64) {
            Ok((file, meta)) => {
                let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
                file.take(max_u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "Unable to read SCIP index file.".to_owned())?;
                if bytes.len() > MAX_SCIP_FILE_BYTES {
                    return Err(format!(
                        "SCIP index exceeds maximum supported size ({MAX_SCIP_FILE_BYTES} bytes)."
                    ));
                }
                return Ok(bytes);
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) if err.kind() == ErrorKind::FileTooLarge => {
                return Err(format!(
                    "SCIP index exceeds maximum supported size ({MAX_SCIP_FILE_BYTES} bytes)."
                ));
            }
            Err(_) => {
                return Err("SCIP index path must be a regular non-symlink file.".to_owned());
            }
        }
    }

    Err("not_found::No index.scip found in project root.".to_owned())
}

async fn inspect_code_graph_blast_radius_inner(
    target: &CodeGraphProjectTarget,
    input: &InspectCodeGraphBlastRadiusInput,
    store: &LocalSnapshotStore,
    code_graph: &LocalCodeGraph,
) -> Result<CrossLayerBlastRadiusResult, String> {
    let (snapshot, effective_source_id) =
        resolve_optional_snapshot(store, input.source_id, input.snapshot_id).await?;
    let logical_rels = load_logical_relationships_for(store, effective_source_id).await;
    let max_depth = input.max_depth.unwrap_or(2).clamp(1, MAX_BLAST_DEPTH);

    let blast_target = match input.target_kind.trim() {
        "table" => {
            let table_key = input
                .table_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "invalid_argument::tableKey is required when targetKind is 'table'.".to_owned()
                })?;
            BlastRadiusTarget::Table {
                table_key: table_key.to_owned(),
            }
        }
        "column" => {
            let table_key = input
                .table_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "invalid_argument::tableKey is required when targetKind is 'column'.".to_owned()
                })?;
            let column = input
                .column
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "invalid_argument::column is required when targetKind is 'column'.".to_owned()
                })?;
            BlastRadiusTarget::Column {
                table_key: table_key.to_owned(),
                column: column.to_owned(),
            }
        }
        "symbol" => {
            let symbol = input
                .symbol
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= MAX_SYMBOL_QUERY_CHARS)
                .ok_or_else(|| {
                    "invalid_argument::symbol (1..=256 chars) is required when targetKind is 'symbol'."
                        .to_owned()
                })?;
            let rel_path = validate_optional_rel_path(input.rel_path.as_deref())?;
            BlastRadiusTarget::Symbol {
                symbol: symbol.to_owned(),
                rel_path,
            }
        }
        "git_diff" => BlastRadiusTarget::GitDiff,
        _ => {
            return Err(
                "invalid_argument::targetKind must be one of: table, column, symbol, git_diff."
                    .to_owned(),
            );
        }
    };

    code_graph
        .query_blast_radius(
            target,
            snapshot.as_ref(),
            &logical_rels,
            true,
            None,
            effective_source_id,
            BlastRadiusQuery {
                target: blast_target,
                max_depth,
            },
        )
        .await
}

async fn inspect_code_graph_callers_inner(
    target: &CodeGraphProjectTarget,
    input: &InspectCodeGraphCallersInput,
    code_graph: &LocalCodeGraph,
) -> Result<CodeCallersResult, String> {
    let symbol = input.symbol.trim();
    if symbol.is_empty() || symbol.chars().count() > MAX_SYMBOL_QUERY_CHARS {
        return Err(
            "invalid_argument::symbol must be a non-empty string (1..=256 chars).".to_owned(),
        );
    }
    let rel_path = validate_optional_rel_path(input.rel_path.as_deref())?;
    let depth = input.depth.unwrap_or(2).clamp(1, MAX_CALLERS_DEPTH);
    let limit = input.limit.unwrap_or(25).clamp(1, MAX_CALLERS_LIMIT);

    code_graph
        .query_callers(
            target,
            CallersQuery {
                symbol: symbol.to_owned(),
                rel_path,
                depth,
                limit,
            },
        )
        .await
}

async fn get_code_graph_census_inner(
    target: &CodeGraphProjectTarget,
    input: &GetCodeGraphCensusInput,
    store: &LocalSnapshotStore,
    code_graph: &LocalCodeGraph,
) -> Result<ContextCensusResult, String> {
    let (snapshot, effective_source_id) =
        resolve_optional_snapshot(store, input.source_id, input.snapshot_id).await?;
    code_graph
        .query_census(target, snapshot.as_ref(), None, effective_source_id)
        .await
}

async fn import_code_graph_scip_inner(
    target: &CodeGraphProjectTarget,
    input: &ImportCodeGraphScipInput,
    store: &LocalSnapshotStore,
    code_graph: &LocalCodeGraph,
) -> Result<ScipImportReceipt, String> {
    let (snapshot, effective_source_id) =
        resolve_optional_snapshot(store, input.source_id, input.snapshot_id).await?;

    if let Some(raw) = input.scip_path.as_deref() {
        let trimmed = raw.trim();
        let path = Path::new(trimmed);
        if trimmed.is_empty()
            || !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("scip"))
        {
            return Err(
                "invalid_argument::SCIP index file must have a .scip extension.".to_owned(),
            );
        }
        // Validate against session picker allowlist + MAS security-scoped bookmark and hold the
        // access guard alive across the entire import.
        let _access = crate::file_access::code_graph_scip_access(path)?;
        return code_graph
            .import_scip_file(target, path, snapshot.as_ref(), effective_source_id)
            .await;
    }

    let target_owned = target.clone();
    let bytes =
        tokio::task::spawn_blocking(move || read_project_relative_scip_bytes(&target_owned))
            .await
            .map_err(|_| "Unable to inspect project SCIP index.".to_owned())??;

    code_graph
        .import_scip_bytes(target, &bytes, snapshot.as_ref(), effective_source_id)
        .await
}

#[tauri::command]
pub(crate) async fn inspect_code_graph_blast_radius(
    app: AppHandle,
    input: InspectCodeGraphBlastRadiusInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
    code_graph: State<'_, LocalCodeGraph>,
) -> Result<CrossLayerBlastRadiusResult, String> {
    let target = resolve_target_for_command(&app, &review, input.project_id).await?;
    inspect_code_graph_blast_radius_inner(&target, &input, &state.store, &code_graph).await
}

#[tauri::command]
pub(crate) async fn inspect_code_graph_callers(
    app: AppHandle,
    input: InspectCodeGraphCallersInput,
    review: State<'_, ReviewState>,
    code_graph: State<'_, LocalCodeGraph>,
) -> Result<CodeCallersResult, String> {
    let target = resolve_target_for_command(&app, &review, input.project_id).await?;
    inspect_code_graph_callers_inner(&target, &input, &code_graph).await
}

#[tauri::command]
pub(crate) async fn get_code_graph_census(
    app: AppHandle,
    input: GetCodeGraphCensusInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
    code_graph: State<'_, LocalCodeGraph>,
) -> Result<ContextCensusResult, String> {
    let target = resolve_target_for_command(&app, &review, input.project_id).await?;
    get_code_graph_census_inner(&target, &input, &state.store, &code_graph).await
}

#[tauri::command]
pub(crate) async fn import_code_graph_scip(
    app: AppHandle,
    input: ImportCodeGraphScipInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
    code_graph: State<'_, LocalCodeGraph>,
) -> Result<ScipImportReceipt, String> {
    let target = resolve_target_for_command(&app, &review, input.project_id).await?;
    import_code_graph_scip_inner(&target, &input, &state.store, &code_graph).await
}

#[tauri::command]
pub(crate) async fn pick_code_graph_scip_file(app: AppHandle) -> Result<Option<String>, String> {
    crate::file_access::pick_workspace_path(app, crate::file_access::SelectionKind::CodeGraphScip)
        .await
}

#[cfg(test)]
mod tests {
    use std::fs;

    use schema_model::{
        ColumnDefinition, DatabaseInfo, DatabaseSnapshot, DatabaseType, SchemaDefinition,
        TableDefinition,
    };

    use super::*;
    use crate::local_code_graph::GraphTier;

    fn pb_varint(out: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut byte = u8::try_from(val & 0x7f).unwrap();
            val >>= 7;
            if val != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if val == 0 {
                break;
            }
        }
    }

    fn pb_tag(out: &mut Vec<u8>, field: u32, wire: u8) {
        pb_varint(out, (u64::from(field) << 3) | u64::from(wire));
    }

    fn pb_len(out: &mut Vec<u8>, field: u32, data: &[u8]) {
        pb_tag(out, field, 2);
        pb_varint(out, data.len() as u64);
        out.extend_from_slice(data);
    }

    fn pb_str(out: &mut Vec<u8>, field: u32, s: &str) {
        pb_len(out, field, s.as_bytes());
    }

    fn pb_u64(out: &mut Vec<u8>, field: u32, val: u64) {
        pb_tag(out, field, 0);
        pb_varint(out, val);
    }

    fn make_minimal_scip_bytes() -> Vec<u8> {
        let mut sym = Vec::new();
        pb_str(
            &mut sym,
            1,
            "scip-ts npm app 1.0 src/`orders.ts`/createOrder().",
        );
        pb_u64(&mut sym, 5, 17); // Function
        pb_str(&mut sym, 6, "createOrder");

        let mut occ = Vec::new();
        let mut range = Vec::new();
        pb_varint(&mut range, 0);
        pb_varint(&mut range, 0);
        pb_varint(&mut range, 10);
        pb_len(&mut occ, 1, &range);
        pb_str(
            &mut occ,
            2,
            "scip-ts npm app 1.0 src/`orders.ts`/createOrder().",
        );
        pb_u64(&mut occ, 3, 1); // DEFINITION

        let mut doc = Vec::new();
        pb_str(&mut doc, 1, "src/orders.ts");
        pb_len(&mut doc, 2, &occ);
        pb_len(&mut doc, 3, &sym);
        pb_str(&mut doc, 4, "typescript");

        let mut index = Vec::new();
        pb_len(&mut index, 2, &doc);
        index
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn import_code_graph_scip_rejects_unpicked_paths_and_accepts_repo_relative_index() {
        let workspace = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        fs::create_dir_all(workspace.path().join("src")).unwrap();
        fs::write(
            workspace.path().join("src/orders.ts"),
            "export function createOrder() { return 'SELECT * FROM orders'; }\n",
        )
        .unwrap();

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let code_graph = LocalCodeGraph::new(cache.path());
        let project_id = Uuid::new_v4();
        let target = CodeGraphProjectTarget::open(project_id, workspace.path()).unwrap();

        // 1. Unpicked arbitrary path outside/inside workspace is strictly rejected!
        let unpicked_scip = cache.path().join("arbitrary.scip");
        fs::write(&unpicked_scip, make_minimal_scip_bytes()).unwrap();
        let err = import_code_graph_scip_inner(
            &target,
            &ImportCodeGraphScipInput {
                project_id,
                scip_path: Some(unpicked_scip.to_string_lossy().into_owned()),
                source_id: None,
                snapshot_id: None,
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("system picker"),
            "expected system picker rejection, got: {err}"
        );

        // 2. Non-.scip extension is rejected before file access.
        let non_scip = cache.path().join("secrets.txt");
        fs::write(&non_scip, "secret").unwrap();
        let ext_err = import_code_graph_scip_inner(
            &target,
            &ImportCodeGraphScipInput {
                project_id,
                scip_path: Some(non_scip.to_string_lossy().into_owned()),
                source_id: None,
                snapshot_id: None,
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap_err();
        assert!(ext_err.contains(".scip"));

        // 3. Auto-discovery returns exact not_found error when no index.scip exists.
        let missing_err = import_code_graph_scip_inner(
            &target,
            &ImportCodeGraphScipInput {
                project_id,
                scip_path: None,
                source_id: None,
                snapshot_id: None,
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap_err();
        assert_eq!(
            missing_err,
            "not_found::No index.scip found in project root."
        );

        // 4. Symlink at project-relative index.scip is rejected (cap_std O_NOFOLLOW).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&unpicked_scip, workspace.path().join("index.scip"))
                .unwrap();
            let sym_err = import_code_graph_scip_inner(
                &target,
                &ImportCodeGraphScipInput {
                    project_id,
                    scip_path: None,
                    source_id: None,
                    snapshot_id: None,
                },
                &store,
                &code_graph,
            )
            .await
            .unwrap_err();
            assert!(
                sym_err.contains("non-symlink"),
                "expected symlink rejection, got: {sym_err}"
            );
            fs::remove_file(workspace.path().join("index.scip")).unwrap();
        }

        // 5. Regular repo-relative `.scip/index.scip` is accepted via cap_std!
        fs::create_dir_all(workspace.path().join(".scip")).unwrap();
        fs::write(
            workspace.path().join(".scip/index.scip"),
            make_minimal_scip_bytes(),
        )
        .unwrap();

        let source_id = Uuid::new_v4();
        let mut orders = TableDefinition::empty("public", "orders");
        orders.columns.push(ColumnDefinition {
            name: "id".into(),
            ordinal_position: 1,
            formatted_type: "bigint".into(),
            type_schema: "pg_catalog".into(),
            type_name: "int8".into(),
            nullable: false,
            default_value: None,
            identity: None,
            generated: false,
            comment: None,
        });
        let mut snap = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "shop".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![orders],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snap.canonicalize().unwrap();
        store.save_snapshot(&snap).await.unwrap();

        let receipt = import_code_graph_scip_inner(
            &target,
            &ImportCodeGraphScipInput {
                project_id,
                scip_path: None,
                source_id: Some(source_id),
                snapshot_id: Some(snap.id),
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap();
        assert_eq!(receipt.documents_indexed, 1);
        assert_eq!(receipt.symbols_indexed, 1);

        // Verify census & callers work after import.
        let census = get_code_graph_census_inner(
            &target,
            &GetCodeGraphCensusInput {
                project_id,
                source_id: Some(source_id),
                snapshot_id: Some(snap.id),
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap();
        assert_eq!(census.tier, GraphTier::Tier1Scip);
        assert_eq!(census.symbol_count, 1);

        let callers = inspect_code_graph_callers_inner(
            &target,
            &InspectCodeGraphCallersInput {
                project_id,
                symbol: "createOrder".into(),
                rel_path: Some("src/orders.ts".into()),
                depth: Some(2),
                limit: Some(10),
            },
            &code_graph,
        )
        .await
        .unwrap();
        assert_eq!(callers.matched_symbols.len(), 1);
        assert_eq!(callers.matched_symbols[0].name, "createOrder");

        // Verify blast radius rejects cross-source snapshot IDOR.
        let idor_err = inspect_code_graph_blast_radius_inner(
            &target,
            &InspectCodeGraphBlastRadiusInput {
                project_id,
                source_id: Some(Uuid::new_v4()),
                snapshot_id: Some(snap.id),
                target_kind: "table".into(),
                table_key: Some("public.orders".into()),
                column: None,
                symbol: None,
                rel_path: None,
                max_depth: Some(2),
            },
            &store,
            &code_graph,
        )
        .await
        .unwrap_err();
        assert!(idor_err.starts_with("not_found::"));
    }
}
