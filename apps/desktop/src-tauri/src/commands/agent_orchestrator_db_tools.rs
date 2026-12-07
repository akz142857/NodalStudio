//! Credential-isolated read-only database metadata MCP tools (`nodal_db`).
//!
//! Serves strictly local schema metadata (tables, columns, keys, indexes, constraints,
//! confirmed annotations, domain groups, logical relationships, and confirmed ontology)
//! over an isolated `/mcp-db/{db_context_id}` endpoint with its own random 256-bit Bearer
//! token. Never executes live SQL or exposes row data.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_variables, clippy::unused_async)
)]

#[cfg(any(test, not(feature = "mac-app-store")))]
use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::fmt::Write as _;
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::sync::{Arc, Mutex};

#[cfg(any(test, not(feature = "mac-app-store")))]
use schema_model::{
    DatabaseSnapshot, LogicalRelationship, LogicalRelationshipStatus, ObjectKind, TableDefinition,
};
#[cfg(any(test, not(feature = "mac-app-store")))]
use semantic_model::ontology::ConfirmedDefinition;
#[cfg(any(test, not(feature = "mac-app-store")))]
use semantic_model::{DomainGroup, ObjectAnnotation};
#[cfg(any(test, not(feature = "mac-app-store")))]
use serde_json::{Value, json};
#[cfg(any(test, not(feature = "mac-app-store")))]
use settings_model::AiContextScope;
#[cfg(any(test, not(feature = "mac-app-store")))]
use snapshot_store::ontology::OntologyScope;
#[cfg(any(test, not(feature = "mac-app-store")))]
use uuid::Uuid;

#[cfg(any(test, not(feature = "mac-app-store")))]
use super::agent_skill_cards::wrap_untrusted_db_metadata;
#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::{LocalSnapshotStore, effective_settings};

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) const DB_MCP_SERVER_NAME: &str = "nodal_db";
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) const MAX_TABLES_PER_TURN: usize = 30;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_DB_TOOL_RESPONSE_CHARS: usize = 16_000;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_FIND_TABLES_LIMIT: usize = 20;

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone)]
pub(crate) struct DbMetadataPolicy {
    pub context_scope: AiContextScope,
    pub include_comments: bool,
    pub include_confirmed_semantics: bool,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone)]
pub(crate) struct DbReadOnlyContext {
    pub db_bearer_token: String,
    pub source_id: Uuid,
    pub database_name: String,
    pub allowed_tables: Option<HashSet<String>>,
    pub include_comments: bool,
    pub include_confirmed_semantics: bool,
    pub returned_tables_budget: Arc<Mutex<HashSet<String>>>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn canonical_table_key(schema: &str, name: &str) -> String {
    fn identifier(value: &str) -> String {
        if value.contains(['.', '"']) || value.trim() != value {
            format!("\"{}\"", value.replace('"', "\"\""))
        } else {
            value.to_owned()
        }
    }
    format!("{}.{}", identifier(schema), identifier(name))
}

/// Strip local directory components from a database display name (e.g., `SQLite` file paths)
/// so local filesystem paths never leak into MCP responses or prompts.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn sanitize_logical_database_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "database".to_string();
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        let base = trimmed
            .rsplit(['/', '\\'])
            .find(|seg| !seg.trim().is_empty())
            .unwrap_or("local_sqlite")
            .trim();
        let cleaned = base
            .strip_suffix(".sqlite")
            .or_else(|| base.strip_suffix(".db"))
            .unwrap_or(base);
        if cleaned.is_empty() {
            return "local_sqlite".to_string();
        }
        return cleaned.to_string();
    }
    trimmed.to_string()
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn normalize_table_lookup(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// Validates organization, offline, and project privacy policies for read-only DB metadata MCP.
///
/// Unlike `ensure_remote_ai_allowed`, this intentionally does NOT require an OpenAI-compatible
/// DB API key to be configured on the data source, so local CLI subscription users (Claude Code,
/// Codex, Antigravity, `OpenCode`) can use read-only metadata exploration while still honoring
/// offline mode, organization policy, and project policy.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn ensure_db_metadata_mcp_allowed(
    store: &LocalSnapshotStore,
    source_id: Uuid,
) -> Result<DbMetadataPolicy, String> {
    let effective = effective_settings(store, Some(source_id)).await?;
    let policy = crate::write_guard::active_organization_policy(store).await?;
    if effective.app.privacy.offline_mode {
        return Err(
            "offline_mode::Database metadata MCP is blocked by completely offline mode.".into(),
        );
    }
    if !policy.allow_remote_ai {
        return Err(
            "policy_blocked::Database metadata MCP is disabled by organization policy.".into(),
        );
    }
    if effective
        .project
        .as_ref()
        .is_some_and(|p| !p.allow_remote_ai)
    {
        return Err(
            "policy_blocked::Database metadata MCP is disabled for this database project.".into(),
        );
    }
    if !effective.remote_ai_allowed {
        return Err("policy_blocked::Database metadata MCP is disabled by policy.".into());
    }

    let (context_scope, include_comments, include_confirmed_semantics) =
        if let Some(ref src) = effective.source {
            (
                src.ai.context_scope,
                src.ai.include_comments,
                src.ai.include_confirmed_semantics,
            )
        } else {
            (AiContextScope::CurrentTable, true, true)
        };

    Ok(DbMetadataPolicy {
        context_scope,
        include_comments,
        include_confirmed_semantics,
    })
}

/// Computes the allowed table set (`None` = full schema allowed, `Some(set)` = scoped).
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn compute_allowed_tables(
    snapshot: &DatabaseSnapshot,
    logical_rels: &[LogicalRelationship],
    domains: &[DomainGroup],
    selected_table_keys: &[String],
    scope: AiContextScope,
    allow_full_schema: bool,
) -> Option<HashSet<String>> {
    if allow_full_schema {
        return None;
    }

    let requested: HashSet<&str> = selected_table_keys.iter().map(String::as_str).collect();
    let mut allowed: HashSet<String> = collect_all_tables(snapshot)
        .into_iter()
        .map(|table| canonical_table_key(&table.key.schema, &table.key.name))
        .filter(|key| requested.contains(key.as_str()))
        .collect();

    if allowed.is_empty() {
        return Some(allowed);
    }

    match scope {
        AiContextScope::CurrentTable => Some(allowed),
        AiContextScope::OneHop => {
            let seeds = allowed.clone();
            for schema in &snapshot.schemas {
                for table in &schema.tables {
                    let tkey = canonical_table_key(&table.key.schema, &table.key.name);
                    for fk in &table.foreign_keys {
                        let ref_key =
                            canonical_table_key(&fk.referenced_schema, &fk.referenced_table);
                        if seeds.contains(&tkey) {
                            allowed.insert(ref_key);
                        } else if seeds.contains(&ref_key) {
                            allowed.insert(tkey.clone());
                        }
                    }
                }
            }
            for rel in logical_rels {
                if rel.status != LogicalRelationshipStatus::Active {
                    continue;
                }
                let src = canonical_table_key(&rel.source.schema, &rel.source.table);
                let dst = canonical_table_key(&rel.target.schema, &rel.target.table);
                if seeds.contains(&src) {
                    allowed.insert(dst);
                } else if seeds.contains(&dst) {
                    allowed.insert(src);
                }
            }
            Some(allowed)
        }
        AiContextScope::Domain => {
            let seeds = allowed.clone();
            for group in domains {
                let group_keys: Vec<String> = group
                    .table_keys
                    .iter()
                    .map(|k| canonical_table_key(&k.schema, &k.name))
                    .collect();
                if group_keys.iter().any(|k| seeds.contains(k)) {
                    for k in group_keys {
                        allowed.insert(k);
                    }
                }
            }
            Some(allowed)
        }
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn db_mcp_tool_schemas() -> Value {
    json!([
        {
            "name": "nodal_db_find_tables",
            "description": "Search read-only database schema metadata for tables matching a keyword or domain name. Returns table keys, column counts, comments/confirmed descriptions (when permitted), and domains. Strictly metadata-only (zero row data).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional search keyword matching table name, schema, column names, or descriptions." },
                    "domain": { "type": "string", "description": "Optional domain group filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
                }
            }
        },
        {
            "name": "nodal_db_inspect_table",
            "description": "Inspect full read-only schema metadata for a specific table (`schema.table` or `table`): columns, types, nullability, PK, FKs, indexes, constraints, confirmed annotations, virtual relationships, and confirmed ontology definitions. Strictly metadata-only (zero row data).",
            "inputSchema": {
                "type": "object",
                "required": ["table"],
                "properties": {
                    "table": { "type": "string", "description": "Table name or schema-qualified `schema.table` key." },
                    "includeComments": { "type": "boolean" },
                    "includeSemantics": { "type": "boolean" }
                }
            }
        },
        {
            "name": "nodal_db_find_relationships",
            "description": "Find 1-hop or 2-hop physical foreign keys and confirmed virtual (logical) relationships connected to a table. Strictly metadata-only (zero row data).",
            "inputSchema": {
                "type": "object",
                "required": ["table"],
                "properties": {
                    "table": { "type": "string", "description": "Starting table name or `schema.table` key." },
                    "depth": { "type": "integer", "minimum": 1, "maximum": 2 }
                }
            }
        }
    ])
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn is_table_allowed(ctx: &DbReadOnlyContext, schema: &str, name: &str) -> bool {
    let Some(ref allowed) = ctx.allowed_tables else {
        return true;
    };
    allowed.contains(&canonical_table_key(schema, name))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn try_consume_table_budget(ctx: &DbReadOnlyContext, canonical_key: &str) -> Result<(), String> {
    let mut guard = ctx
        .returned_tables_budget
        .lock()
        .map_err(|_| "internal::Failed to lock DB metadata budget.".to_string())?;
    if guard.contains(canonical_key) {
        return Ok(());
    }
    if guard.len() >= MAX_TABLES_PER_TURN {
        return Err(format!(
            "budget_exceeded::Read-only DB metadata budget limit reached ({MAX_TABLES_PER_TURN} unique tables per turn). Narrow your query."
        ));
    }
    guard.insert(canonical_key.to_owned());
    Ok(())
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn truncate_to_char_budget(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(32);
    let prefix: String = text.chars().take(keep).collect();
    format!("{prefix}\n...(truncated)")
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn collect_all_tables(snapshot: &DatabaseSnapshot) -> Vec<&TableDefinition> {
    let mut out = Vec::new();
    for schema in &snapshot.schemas {
        for table in &schema.tables {
            out.push(table);
        }
    }
    out
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn resolve_allowed_table<'a>(
    snapshot: &'a DatabaseSnapshot,
    ctx: &DbReadOnlyContext,
    raw_name: &str,
) -> Option<&'a TableDefinition> {
    let needle = normalize_table_lookup(raw_name);
    if needle.is_empty() {
        return None;
    }
    let allowed_tables: Vec<&TableDefinition> = collect_all_tables(snapshot)
        .into_iter()
        .filter(|t| is_table_allowed(ctx, &t.key.schema, &t.key.name))
        .collect();
    if let Some(exact) = allowed_tables
        .iter()
        .find(|t| canonical_table_key(&t.key.schema, &t.key.name) == raw_name.trim())
    {
        return Some(*exact);
    }
    let mut qualified_ci = allowed_tables
        .iter()
        .filter(|t| normalize_table_lookup(&canonical_table_key(&t.key.schema, &t.key.name)) == needle);
    if let Some(first_qualified) = qualified_ci.next() {
        if qualified_ci.next().is_none() {
            return Some(*first_qualified);
        }
        return None;
    }
    let mut matches = allowed_tables
        .into_iter()
        .filter(|t| normalize_table_lookup(&t.key.name) == needle);
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn execute_db_mcp_tool(
    store: &LocalSnapshotStore,
    ctx: &DbReadOnlyContext,
    tool_name: &str,
    args: Value,
) -> Result<Value, String> {
    // Re-check policy on every call in case offline_mode or org policy changed mid-session.
    let live_policy = ensure_db_metadata_mcp_allowed(store, ctx.source_id).await?;
    let effective_ctx = DbReadOnlyContext {
        include_comments: ctx.include_comments && live_policy.include_comments,
        include_confirmed_semantics: ctx.include_confirmed_semantics
            && live_policy.include_confirmed_semantics,
        ..ctx.clone()
    };

    let snapshot = store
        .latest_snapshot(effective_ctx.source_id)
        .await
        .map_err(|e| format!("storage_failed::Failed to load schema snapshot: {e}"))?
        .ok_or_else(|| {
            "not_found::No schema snapshot available for attached database.".to_string()
        })?;

    match tool_name {
        "nodal_db_find_tables" => handle_find_tables(store, &effective_ctx, &snapshot, args).await,
        "nodal_db_inspect_table" => {
            handle_inspect_table(store, &effective_ctx, &snapshot, args).await
        }
        "nodal_db_find_relationships" => {
            handle_find_relationships(store, &effective_ctx, &snapshot, args).await
        }
        _ => Err(format!("Unknown read-only DB MCP tool: {tool_name}")),
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_find_tables(
    store: &LocalSnapshotStore,
    ctx: &DbReadOnlyContext,
    snapshot: &DatabaseSnapshot,
    args: Value,
) -> Result<Value, String> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    let domain_filter = args
        .get("domain")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let limit = usize::try_from(args.get("limit").and_then(Value::as_u64).unwrap_or(10))
        .unwrap_or(10)
        .clamp(1, MAX_FIND_TABLES_LIMIT);

    let domains = if ctx.include_confirmed_semantics {
        store
            .list_domain_groups(ctx.source_id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let annotations = if ctx.include_confirmed_semantics {
        store
            .confirmed_annotations(ctx.source_id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let mut table_domains: HashMap<String, Vec<String>> = HashMap::new();
    for group in &domains {
        for key in &group.table_keys {
            let tkey = canonical_table_key(&key.schema, &key.name);
            table_domains
                .entry(tkey)
                .or_default()
                .push(group.name.clone());
        }
    }
    let mut table_ann: HashMap<String, &ObjectAnnotation> = HashMap::new();
    for ann in &annotations {
        if ann.object_key.kind == ObjectKind::Table {
            let tkey = canonical_table_key(&ann.object_key.schema, &ann.object_key.name);
            table_ann.insert(tkey, ann);
        }
    }

    let tokens: Vec<String> = query
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(str::to_ascii_lowercase)
        .filter(|s| !s.is_empty())
        .collect();

    let mut scored: Vec<(i32, &TableDefinition)> = Vec::new();
    for table in collect_all_tables(snapshot) {
        if !is_table_allowed(ctx, &table.key.schema, &table.key.name) {
            continue;
        }
        let full_key = canonical_table_key(&table.key.schema, &table.key.name);
        let norm_key = normalize_table_lookup(&full_key);
        let doms = table_domains.get(&full_key);

        if let Some(df) = domain_filter {
            let df_lower = df.to_ascii_lowercase();
            let in_domain = doms.is_some_and(|list| {
                list.iter()
                    .any(|d| d.to_ascii_lowercase().contains(&df_lower))
            });
            if !in_domain {
                continue;
            }
        }

        let mut rank_score = 0i32;
        if tokens.is_empty() {
            rank_score = 1;
        } else {
            let name_lower = table.key.name.to_ascii_lowercase();
            let schema_lower = table.key.schema.to_ascii_lowercase();
            let comment_lower = if ctx.include_comments {
                table
                    .comment
                    .as_deref()
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let ann_lower = table_ann
                .get(&full_key)
                .and_then(|a| a.description.as_deref())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();

            let normalized_query = normalize_table_lookup(query);
            if !normalized_query.is_empty() && norm_key == normalized_query {
                rank_score += 120;
            }
            for tok in &tokens {
                if name_lower == *tok {
                    rank_score += 100;
                } else if name_lower.contains(tok) {
                    rank_score += 40;
                }
                if schema_lower.contains(tok) {
                    rank_score += 10;
                }
                if !comment_lower.is_empty() && comment_lower.contains(tok) {
                    rank_score += 15;
                }
                if !ann_lower.is_empty() && ann_lower.contains(tok) {
                    rank_score += 20;
                }
                if doms
                    .is_some_and(|list| list.iter().any(|d| d.to_ascii_lowercase().contains(tok)))
                {
                    rank_score += 15;
                }
                if table
                    .columns
                    .iter()
                    .any(|c| c.name.to_ascii_lowercase().contains(tok))
                {
                    rank_score += 12;
                }
            }
        }

        if rank_score > 0 {
            if table_ann.get(&full_key).is_some_and(|a| a.is_core) {
                rank_score += 5;
            }
            scored.push((rank_score, table));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.key.schema.cmp(&b.1.key.schema))
            .then_with(|| a.1.key.name.cmp(&b.1.key.name))
    });

    let mut lines: Vec<String> = Vec::new();
    let mut returned_keys: Vec<String> = Vec::new();
    let mut budget_truncated = false;
    for (_, table) in scored.into_iter().take(limit) {
        let full_key = canonical_table_key(&table.key.schema, &table.key.name);
        if try_consume_table_budget(ctx, &full_key).is_err() {
            budget_truncated = true;
            break;
        }
        let mut extras: Vec<String> = Vec::new();
        if let Some(doms) = table_domains.get(&full_key)
            && !doms.is_empty()
        {
            extras.push(format!("domains=[{}]", doms.join(", ")));
        }
        if ctx.include_comments
            && let Some(ref cmt) = table.comment
            && !cmt.trim().is_empty()
        {
            extras.push(format!("comment={}", cmt.trim()));
        }
        if ctx.include_confirmed_semantics
            && let Some(ann) = table_ann.get(&full_key)
            && let Some(ref desc) = ann.description
            && !desc.trim().is_empty()
        {
            extras.push(format!("confirmedNote={}", desc.trim()));
        }
        let suffix = if extras.is_empty() {
            String::new()
        } else {
            format!(" — {}", extras.join(" | "))
        };
        lines.push(format!(
            "- {full_key} ({} cols, {} FKs){suffix}",
            table.columns.len(),
            table.foreign_keys.len()
        ));
        returned_keys.push(full_key);
    }

    let body = if lines.is_empty() {
        "No matching tables found within authorized schema scope.".to_string()
    } else {
        truncate_to_char_budget(&lines.join("\n"), MAX_DB_TOOL_RESPONSE_CHARS)
    };
    let fenced = wrap_untrusted_db_metadata(&format!("{}:find_tables", ctx.database_name), &body);

    Ok(json!({
        "database": ctx.database_name,
        "count": returned_keys.len(),
        "tables": returned_keys,
        "budgetTruncated": budget_truncated,
        "metadata": fenced,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_inspect_table(
    store: &LocalSnapshotStore,
    ctx: &DbReadOnlyContext,
    snapshot: &DatabaseSnapshot,
    args: Value,
) -> Result<Value, String> {
    let raw_table = args
        .get("table")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "invalid_input::table is required.".to_string())?;

    let table = resolve_allowed_table(snapshot, ctx, raw_table).ok_or_else(|| {
        format!("not_found::Table '{raw_table}' not found in authorized schema scope.")
    })?;
    let full_key = canonical_table_key(&table.key.schema, &table.key.name);
    try_consume_table_budget(ctx, &full_key)?;

    // AI parameters can only narrow, never widen, server-enforced privacy settings.
    let req_comments = args
        .get("includeComments")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let req_semantics = args
        .get("includeSemantics")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let show_comments = ctx.include_comments && req_comments;
    let show_semantics = ctx.include_confirmed_semantics && req_semantics;

    let mut sections: Vec<String> = Vec::new();
    let mut header = format!(
        "Table: {full_key} (database={}, kind={:?})",
        ctx.database_name, table.table_kind
    );
    if show_comments
        && let Some(ref cmt) = table.comment
        && !cmt.trim().is_empty()
    {
        let _ = write!(header, "\nTable Comment: {}", cmt.trim());
    }
    sections.push(header);

    // Confirmed annotations (strictly confirmed_annotations(), never unconfirmed drafts!)
    let confirmed_anns = if show_semantics {
        store
            .confirmed_annotations(ctx.source_id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    if show_semantics
        && let Some(table_ann) = confirmed_anns.iter().find(|a| a.object_key == table.key)
    {
        let mut parts = Vec::new();
        if let Some(ref desc) = table_ann.description {
            parts.push(format!("Description: {desc}"));
        }
        if !table_ann.tags.is_empty() {
            parts.push(format!("Tags: {}", table_ann.tags.join(", ")));
        }
        if let Some(ref owner) = table_ann.owner {
            parts.push(format!("Owner: {owner}"));
        }
        if !parts.is_empty() {
            sections.push(format!("Confirmed Semantics:\n- {}", parts.join("\n- ")));
        }
    }

    // Columns
    let pk_cols: HashSet<&str> = table
        .primary_key
        .as_ref()
        .map(|pk| pk.columns.iter().map(String::as_str).collect())
        .unwrap_or_default();
    let mut col_lines = Vec::with_capacity(table.columns.len());
    for col in &table.columns {
        let mut flags = Vec::new();
        if pk_cols.contains(col.name.as_str()) {
            flags.push("PK".to_string());
        }
        if !col.nullable {
            flags.push("NOT NULL".to_string());
        }
        if let Some(ref def) = col.default_value {
            flags.push(format!("DEFAULT {def}"));
        }
        if show_comments
            && let Some(ref cmt) = col.comment
            && !cmt.trim().is_empty()
        {
            flags.push(format!("comment: {}", cmt.trim()));
        }
        if show_semantics {
            let col_key = table.key.child(ObjectKind::Column, &col.name);
            if let Some(col_ann) = confirmed_anns.iter().find(|a| a.object_key == col_key)
                && let Some(ref desc) = col_ann.description
                && !desc.trim().is_empty()
            {
                flags.push(format!("confirmed: {}", desc.trim()));
            }
        }
        let flag_str = if flags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", flags.join("; "))
        };
        col_lines.push(format!("- {}: {}{flag_str}", col.name, col.formatted_type));
    }
    sections.push(format!(
        "Columns ({}):\n{}",
        col_lines.len(),
        col_lines.join("\n")
    ));

    if let Some(ref pk) = table.primary_key {
        sections.push(format!(
            "Primary Key ({}): ({})",
            pk.name,
            pk.columns.join(", ")
        ));
    }

    let fk_lines: Vec<String> = table
        .foreign_keys
        .iter()
        .filter(|fk| is_table_allowed(ctx, &fk.referenced_schema, &fk.referenced_table))
        .map(|fk| {
            format!(
                "- {}: ({}) -> {}.{}({}) [onDelete={:?}, onUpdate={:?}]",
                fk.name,
                fk.columns.join(", "),
                fk.referenced_schema,
                fk.referenced_table,
                fk.referenced_columns.join(", "),
                fk.on_delete,
                fk.on_update
            )
        })
        .collect();
    if !fk_lines.is_empty() {
        sections.push(format!("Foreign Keys:\n{}", fk_lines.join("\n")));
    }

    if !table.indexes.is_empty() {
        let idx_lines: Vec<String> = table
            .indexes
            .iter()
            .map(|idx| {
                format!(
                    "- {} ({}, unique={}): ({})",
                    idx.name,
                    idx.method,
                    idx.unique,
                    idx.columns.join(", ")
                )
            })
            .collect();
        sections.push(format!("Indexes:\n{}", idx_lines.join("\n")));
    }

    // Active logical relationships touching this table (strictly gated by confirmed semantics & scope)
    if show_semantics {
        let logical_rels = store
            .list_logical_relationships(ctx.source_id)
            .await
            .unwrap_or_default();
        let rel_lines: Vec<String> = logical_rels
            .iter()
            .filter(|r| r.status == LogicalRelationshipStatus::Active)
            .filter(|r| {
                is_table_allowed(ctx, &r.source.schema, &r.source.table)
                    && is_table_allowed(ctx, &r.target.schema, &r.target.table)
            })
            .filter(|r| {
                (r.source.schema == table.key.schema && r.source.table == table.key.name)
                    || (r.target.schema == table.key.schema && r.target.table == table.key.name)
            })
            .map(|r| {
                format!(
                    "- {} ({:?}): {} -> {}",
                    r.name,
                    r.cardinality,
                    r.source.display_key(),
                    r.target.display_key()
                )
            })
            .collect();
        if !rel_lines.is_empty() {
            sections.push(format!(
                "Confirmed Virtual Relationships:\n{}",
                rel_lines.join("\n")
            ));
        }
    }

    // Confirmed ontology definitions referencing this table
    if show_semantics {
        let scope = OntologyScope {
            source_id: ctx.source_id,
            snapshot_id: snapshot.id,
        };
        let ontology: Vec<ConfirmedDefinition> =
            store.list_ontology(&scope).await.unwrap_or_default();
        let matching_ont: Vec<String> = ontology
            .iter()
            .filter(|def| def.evidence.iter().any(|ev| ev.field.table == table.key))
            .map(|def| {
                let bindings: Vec<String> = def
                    .evidence
                    .iter()
                    .filter(|ev| {
                        is_table_allowed(ctx, &ev.field.table.schema, &ev.field.table.name)
                    })
                    .map(|ev| {
                        format!(
                            "{:?}={}.{}.{}",
                            ev.field.role,
                            ev.field.table.schema,
                            ev.field.table.name,
                            ev.field.column
                        )
                    })
                    .collect();
                format!(
                    "- {} (rev {}, tz={:?}): {}",
                    def.definition.name,
                    def.revision,
                    def.definition.time_zone,
                    bindings.join(", ")
                )
            })
            .collect();
        if !matching_ont.is_empty() {
            sections.push(format!("Confirmed Ontology:\n{}", matching_ont.join("\n")));
        }
    }

    let body = truncate_to_char_budget(&sections.join("\n\n"), MAX_DB_TOOL_RESPONSE_CHARS);
    let fenced = wrap_untrusted_db_metadata(&format!("{}:inspect_table", ctx.database_name), &body);

    Ok(json!({
        "database": ctx.database_name,
        "table": full_key,
        "columnCount": table.columns.len(),
        "includeCommentsApplied": show_comments,
        "includeSemanticsApplied": show_semantics,
        "metadata": fenced,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_find_relationships(
    store: &LocalSnapshotStore,
    ctx: &DbReadOnlyContext,
    snapshot: &DatabaseSnapshot,
    args: Value,
) -> Result<Value, String> {
    let raw_table = args
        .get("table")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "invalid_input::table is required.".to_string())?;
    let max_depth = usize::try_from(args.get("depth").and_then(Value::as_u64).unwrap_or(1))
        .unwrap_or(1)
        .clamp(1, 2);

    let root = resolve_allowed_table(snapshot, ctx, raw_table).ok_or_else(|| {
        format!("not_found::Table '{raw_table}' not found in authorized schema scope.")
    })?;
    let root_key = canonical_table_key(&root.key.schema, &root.key.name);
    try_consume_table_budget(ctx, &root_key)?;

    // Build undirected adjacency list of (from_key, to_key, label)
    let mut adj: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for table in collect_all_tables(snapshot) {
        if !is_table_allowed(ctx, &table.key.schema, &table.key.name) {
            continue;
        }
        let from_key = canonical_table_key(&table.key.schema, &table.key.name);
        for fk in &table.foreign_keys {
            if !is_table_allowed(ctx, &fk.referenced_schema, &fk.referenced_table) {
                continue;
            }
            let to_key = canonical_table_key(&fk.referenced_schema, &fk.referenced_table);
            let label = format!(
                "[FK {}] {}({}) -> {}({})",
                fk.name,
                from_key,
                fk.columns.join(", "),
                to_key,
                fk.referenced_columns.join(", ")
            );
            adj.entry(from_key.clone())
                .or_default()
                .push((to_key.clone(), label.clone()));
            adj.entry(to_key)
                .or_default()
                .push((from_key.clone(), label));
        }
    }
    if ctx.include_confirmed_semantics {
        let logical_rels = store
            .list_logical_relationships(ctx.source_id)
            .await
            .unwrap_or_default();
        for rel in &logical_rels {
            if rel.status != LogicalRelationshipStatus::Active
                || !is_table_allowed(ctx, &rel.source.schema, &rel.source.table)
                || !is_table_allowed(ctx, &rel.target.schema, &rel.target.table)
            {
                continue;
            }
            let from_key = canonical_table_key(&rel.source.schema, &rel.source.table);
            let to_key = canonical_table_key(&rel.target.schema, &rel.target.table);
            let label = format!(
                "[Virtual {} ({:?})] {} -> {}",
                rel.name,
                rel.cardinality,
                rel.source.display_key(),
                rel.target.display_key()
            );
            adj.entry(from_key.clone())
                .or_default()
                .push((to_key.clone(), label.clone()));
            adj.entry(to_key)
                .or_default()
                .push((from_key.clone(), label));
        }
    }

    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    visited.insert(root_key.clone());
    queue.push_back((root_key.clone(), 0));

    let mut edges: Vec<String> = Vec::new();
    let mut seen_edges: HashSet<String> = HashSet::new();
    let mut neighbors: Vec<String> = Vec::new();

    while let Some((curr, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        if let Some(list) = adj.get(&curr) {
            for (next_key, edge_label) in list {
                if try_consume_table_budget(ctx, next_key).is_err() {
                    continue;
                }
                if seen_edges.insert(edge_label.clone()) {
                    edges.push(edge_label.clone());
                }
                if visited.insert(next_key.clone()) {
                    neighbors.push(next_key.clone());
                    queue.push_back((next_key.clone(), depth + 1));
                }
            }
        }
    }

    let body = if edges.is_empty() {
        format!(
            "No physical or confirmed virtual relationships found within {max_depth} hop(s) of {root_key}."
        )
    } else {
        truncate_to_char_budget(
            &format!(
                "Relationships within {max_depth} hop(s) of {root_key}:\n{}",
                edges
                    .iter()
                    .map(|e| format!("- {e}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
            MAX_DB_TOOL_RESPONSE_CHARS,
        )
    };
    let fenced =
        wrap_untrusted_db_metadata(&format!("{}:find_relationships", ctx.database_name), &body);

    Ok(json!({
        "database": ctx.database_name,
        "rootTable": root_key,
        "depth": max_depth,
        "neighbors": neighbors,
        "edgeCount": edges.len(),
        "metadata": fenced,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{DatabaseInfo, DatabaseType, SchemaDefinition};

    #[test]
    fn current_table_scope_preserves_exact_identifier_boundaries() {
        let mut schema = SchemaDefinition::empty("public");
        schema.tables.extend([
            TableDefinition::empty("public", "orders"),
            TableDefinition::empty("public", "Orders"),
        ]);
        let snapshot = DatabaseSnapshot::new(
            Uuid::new_v4(),
            DatabaseInfo {
                name: "sample".into(),
                database_type: DatabaseType::PostgreSql,
                version: "16".into(),
            },
            vec![schema],
        );
        let allowed = compute_allowed_tables(
            &snapshot,
            &[],
            &[],
            &["public.orders".into()],
            AiContextScope::CurrentTable,
            false,
        );
        assert_eq!(allowed, Some(HashSet::from(["public.orders".into()])));
        assert_ne!(
            canonical_table_key("reporting.stage", "orders"),
            canonical_table_key("reporting", "stage.orders")
        );
    }
}
