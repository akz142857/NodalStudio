//! Cross-layer query engine: callers, blast radius, and context census.
//!
//! Enforces strict `allowed_tables ∩ snapshot` filtering across every query path
//! (including Symbol and `GitDiff` blast-radius targets) so zero unauthorized or
//! ghost tables can ever leak.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use schema_model::{
    DatabaseSnapshot, LogicalRelationship, LogicalRelationshipStatus, TableDefinition,
};
use serde::{Deserialize, Serialize};

use crate::code_view::table_links::is_safe_mcp_relative_path;

use super::{
    EdgeKind, GraphEdgeRecord, GraphFreshness, GraphSnapshotRecord, GraphSymbolRecord, GraphTier,
    SourceKind, TableLineageRecord, canonical_table_key, canonical_table_key_from_json,
    overlay::{WorkspaceCensusScan, WorktreeOverlay},
};

pub(crate) const MAX_CALLERS_DEPTH: u8 = 3;
pub(crate) const MAX_CALLERS_LIMIT: usize = 50;
pub(crate) const MAX_BLAST_DEPTH: u8 = 3;
pub(crate) const MAX_BLAST_NODES: usize = 60;
pub(crate) const MAX_BLAST_EDGES: usize = 120;

const fn default_callers_depth() -> u8 {
    2
}

const fn default_callers_limit() -> usize {
    25
}

const fn default_blast_depth() -> u8 {
    2
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallersQuery {
    pub symbol: String,
    #[serde(default)]
    pub rel_path: Option<String>,
    #[serde(default = "default_callers_depth")]
    pub depth: u8,
    #[serde(default = "default_callers_limit")]
    pub limit: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodeSymbolSummary {
    pub symbol_id: String,
    pub name: String,
    pub kind: String,
    pub rel_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub language: String,
    pub from_overlay: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodeCallerItem {
    pub symbol: CodeSymbolSummary,
    pub edge_kind: String,
    pub call_site_path: String,
    pub call_site_line: u32,
    pub depth: u8,
    pub via_symbol_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodeCallersResult {
    pub tier: GraphTier,
    pub freshness: GraphFreshness,
    pub matched_symbols: Vec<CodeSymbolSummary>,
    pub callers: Vec<CodeCallerItem>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum BlastRadiusTarget {
    Table {
        table_key: String,
    },
    Column {
        table_key: String,
        column: String,
    },
    Symbol {
        symbol: String,
        #[serde(default)]
        rel_path: Option<String>,
    },
    GitDiff,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlastRadiusQuery {
    pub target: BlastRadiusTarget,
    #[serde(default = "default_blast_depth")]
    pub max_depth: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BlastNodeKind {
    Table,
    Column,
    Symbol,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlastRadiusNode {
    pub id: String,
    pub kind: BlastNodeKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub table_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub depth: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlastRadiusEdge {
    pub from: String,
    pub to: String,
    pub edge_kind: String,
    pub confidence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CrossLayerBlastRadiusResult {
    pub tier: GraphTier,
    pub freshness: GraphFreshness,
    pub target_summary: String,
    pub nodes: Vec<BlastRadiusNode>,
    pub edges: Vec<BlastRadiusEdge>,
    pub impacted_tables: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LanguageCount {
    pub language: String,
    pub files: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContextCensusResult {
    pub tier: GraphTier,
    pub freshness: GraphFreshness,
    pub languages: Vec<LanguageCount>,
    pub scannable_files: usize,
    pub skipped_files: usize,
    pub scip_indexed_files: usize,
    pub scip_coverage_percent: f64,
    pub symbol_count: usize,
    pub edge_count: usize,
    pub linked_table_count: usize,
    pub tier0_linked_table_count: usize,
    pub scip_linked_table_count: usize,
    pub dirty_file_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScipImportReceipt {
    pub snapshot_id: String,
    pub repo_key: String,
    pub commit_sha: Option<String>,
    pub scip_sha256: String,
    pub documents_indexed: usize,
    pub documents_dropped: usize,
    pub symbols_indexed: usize,
    pub symbols_dropped: usize,
    pub edges_indexed: usize,
    pub table_lineage_indexed: usize,
    pub indexed_at_ms: i64,
}

/// Merged in-memory graph view: `(base minus suppressed) ∪ overlay`.
pub(crate) struct MergedGraphView {
    pub symbols: HashMap<String, CodeSymbolSummary>,
    pub incoming_edges: HashMap<String, Vec<GraphEdgeRecord>>,
    pub outgoing_edges: HashMap<String, Vec<GraphEdgeRecord>>,
    pub lineage: Vec<TableLineageRecord>,
}

impl MergedGraphView {
    pub(crate) fn merge(
        base_symbols: &[GraphSymbolRecord],
        base_edges: &[GraphEdgeRecord],
        base_lineage: &[TableLineageRecord],
        overlay: &WorktreeOverlay,
    ) -> Self {
        let mut symbols: HashMap<String, CodeSymbolSummary> = HashMap::new();
        let mut suppressed_base_symbols: Vec<&GraphSymbolRecord> = Vec::new();
        for sym in base_symbols {
            if !is_safe_mcp_relative_path(&sym.rel_path) {
                continue;
            }
            if overlay.suppressed_paths.contains(&sym.rel_path) {
                suppressed_base_symbols.push(sym);
                continue;
            }
            symbols.insert(
                sym.symbol_id.clone(),
                CodeSymbolSummary {
                    symbol_id: sym.symbol_id.clone(),
                    name: sym.name.clone(),
                    kind: sym.kind.clone(),
                    rel_path: sym.rel_path.clone(),
                    start_line: sym.start_line,
                    end_line: sym.end_line,
                    language: sym.language.clone(),
                    from_overlay: false,
                },
            );
        }

        for sym in &overlay.symbols {
            if !is_safe_mcp_relative_path(&sym.rel_path) {
                continue;
            }
            symbols.insert(
                sym.symbol_id.clone(),
                CodeSymbolSummary {
                    symbol_id: sym.symbol_id.clone(),
                    name: sym.name.clone(),
                    kind: sym.kind.clone(),
                    rel_path: sym.rel_path.clone(),
                    start_line: sym.start_line,
                    end_line: sym.end_line,
                    language: sym.language.clone(),
                    from_overlay: true,
                },
            );
        }

        let suppressed_id_remap =
            build_suppressed_symbol_remap(&suppressed_base_symbols, &overlay.symbols);

        let mut incoming_edges: HashMap<String, Vec<GraphEdgeRecord>> = HashMap::new();
        let mut outgoing_edges: HashMap<String, Vec<GraphEdgeRecord>> = HashMap::new();
        let mut edge_dedup: HashSet<(String, String, EdgeKind, String, u32)> = HashSet::new();

        for edge in base_edges {
            if !overlay.suppressed_paths.contains(&edge.rel_path) {
                insert_remapped_base_edge(
                    edge,
                    &suppressed_id_remap,
                    &symbols,
                    &mut edge_dedup,
                    &mut incoming_edges,
                    &mut outgoing_edges,
                );
            }
        }
        for edge in &overlay.edges {
            insert_merged_edge(
                edge,
                &symbols,
                &mut edge_dedup,
                &mut incoming_edges,
                &mut outgoing_edges,
            );
        }

        let mut lineage = Vec::new();
        for row in base_lineage {
            if overlay.suppressed_paths.contains(&row.rel_path)
                || !is_safe_mcp_relative_path(&row.rel_path)
            {
                continue;
            }
            lineage.push(row.clone());
        }
        for row in &overlay.table_lineage {
            if is_safe_mcp_relative_path(&row.rel_path) {
                lineage.push(row.clone());
            }
        }

        Self {
            symbols,
            incoming_edges,
            outgoing_edges,
            lineage,
        }
    }

    pub(crate) fn resolve_symbols(
        &self,
        symbol_query: &str,
        rel_path: Option<&str>,
    ) -> Vec<CodeSymbolSummary> {
        let needle = symbol_query.trim();
        if needle.is_empty() {
            return Vec::new();
        }
        let path_filter = rel_path.map(str::trim).filter(|p| !p.is_empty());

        if let Some(exact_id) = self.symbols.get(needle) {
            if path_filter.is_none_or(|p| exact_id.rel_path == p) {
                return vec![exact_id.clone()];
            }
            return Vec::new();
        }

        let mut exact_name: Vec<CodeSymbolSummary> = self
            .symbols
            .values()
            .filter(|sym| sym.name == needle && path_filter.is_none_or(|p| sym.rel_path == p))
            .cloned()
            .collect();
        if exact_name.is_empty() {
            let needle_lower = needle.to_ascii_lowercase();
            exact_name = self
                .symbols
                .values()
                .filter(|sym| {
                    sym.name.to_ascii_lowercase() == needle_lower
                        && path_filter.is_none_or(|p| sym.rel_path == p)
                })
                .cloned()
                .collect();
        }
        exact_name.sort_by(|a, b| {
            a.rel_path
                .cmp(&b.rel_path)
                .then_with(|| a.start_line.cmp(&b.start_line))
                .then_with(|| a.symbol_id.cmp(&b.symbol_id))
        });
        exact_name
    }
}

type EdgeDedupKey = (String, String, EdgeKind, String, u32);

/// Remap suppressed base `symbol_id` -> matching live overlay `symbol_id` for modified
/// files so edges from unmodified callers remain connected across line-shifting edits,
/// while truly deleted files/symbols stay tombstoned.
fn build_suppressed_symbol_remap(
    suppressed_base_symbols: &[&GraphSymbolRecord],
    overlay_symbols: &[GraphSymbolRecord],
) -> HashMap<String, String> {
    let mut overlay_by_path_name_kind: HashMap<(&str, &str, &str), Vec<&GraphSymbolRecord>> =
        HashMap::new();
    let mut overlay_by_path_name: HashMap<(&str, &str), Vec<&GraphSymbolRecord>> = HashMap::new();
    for sym in overlay_symbols {
        if !is_safe_mcp_relative_path(&sym.rel_path) {
            continue;
        }
        overlay_by_path_name_kind
            .entry((sym.rel_path.as_str(), sym.name.as_str(), sym.kind.as_str()))
            .or_default()
            .push(sym);
        overlay_by_path_name
            .entry((sym.rel_path.as_str(), sym.name.as_str()))
            .or_default()
            .push(sym);
    }

    let mut remap: HashMap<String, String> = HashMap::new();
    for base_sym in suppressed_base_symbols {
        let matched = overlay_by_path_name_kind
            .get(&(
                base_sym.rel_path.as_str(),
                base_sym.name.as_str(),
                base_sym.kind.as_str(),
            ))
            .and_then(|candidates| {
                if candidates.len() == 1 {
                    Some(candidates[0])
                } else {
                    candidates.iter().copied().min_by_key(|c| {
                        (
                            c.start_line.abs_diff(base_sym.start_line),
                            c.symbol_id.as_str(),
                        )
                    })
                }
            })
            .or_else(|| {
                overlay_by_path_name
                    .get(&(base_sym.rel_path.as_str(), base_sym.name.as_str()))
                    .filter(|candidates| candidates.len() == 1)
                    .map(|candidates| candidates[0])
            });
        if let Some(live_sym) = matched {
            remap.insert(base_sym.symbol_id.clone(), live_sym.symbol_id.clone());
        }
    }
    remap
}

fn insert_remapped_base_edge(
    edge: &GraphEdgeRecord,
    suppressed_id_remap: &HashMap<String, String>,
    symbols: &HashMap<String, CodeSymbolSummary>,
    dedup: &mut HashSet<EdgeDedupKey>,
    incoming: &mut HashMap<String, Vec<GraphEdgeRecord>>,
    outgoing: &mut HashMap<String, Vec<GraphEdgeRecord>>,
) {
    let remapped_from = suppressed_id_remap
        .get(&edge.from_symbol_id)
        .unwrap_or(&edge.from_symbol_id);
    let remapped_to = suppressed_id_remap
        .get(&edge.to_symbol_id)
        .unwrap_or(&edge.to_symbol_id);
    if remapped_from == remapped_to {
        return;
    }
    if remapped_from == &edge.from_symbol_id && remapped_to == &edge.to_symbol_id {
        insert_merged_edge(edge, symbols, dedup, incoming, outgoing);
    } else {
        let remapped = GraphEdgeRecord {
            from_symbol_id: remapped_from.clone(),
            to_symbol_id: remapped_to.clone(),
            edge_kind: edge.edge_kind,
            rel_path: edge.rel_path.clone(),
            line: edge.line,
        };
        insert_merged_edge(&remapped, symbols, dedup, incoming, outgoing);
    }
}

fn insert_merged_edge(
    edge: &GraphEdgeRecord,
    symbols: &HashMap<String, CodeSymbolSummary>,
    dedup: &mut HashSet<EdgeDedupKey>,
    incoming: &mut HashMap<String, Vec<GraphEdgeRecord>>,
    outgoing: &mut HashMap<String, Vec<GraphEdgeRecord>>,
) {
    if !is_safe_mcp_relative_path(&edge.rel_path)
        || !symbols.contains_key(&edge.from_symbol_id)
        || !symbols.contains_key(&edge.to_symbol_id)
    {
        return;
    }
    let key = (
        edge.from_symbol_id.clone(),
        edge.to_symbol_id.clone(),
        edge.edge_kind,
        edge.rel_path.clone(),
        edge.line,
    );
    if dedup.insert(key) {
        incoming
            .entry(edge.to_symbol_id.clone())
            .or_default()
            .push(edge.clone());
        outgoing
            .entry(edge.from_symbol_id.clone())
            .or_default()
            .push(edge.clone());
    }
}

pub(crate) fn run_callers_query(
    view: &MergedGraphView,
    freshness: GraphFreshness,
    query: &CallersQuery,
) -> CodeCallersResult {
    let tier = freshness.tier;
    let max_depth = query.depth.clamp(1, MAX_CALLERS_DEPTH);
    let limit = query.limit.clamp(1, MAX_CALLERS_LIMIT);
    let matched = view.resolve_symbols(&query.symbol, query.rel_path.as_deref());
    if matched.is_empty() {
        return CodeCallersResult {
            tier,
            freshness,
            matched_symbols: Vec::new(),
            callers: Vec::new(),
            truncated: false,
        };
    }

    let mut visited: HashSet<String> = matched.iter().map(|s| s.symbol_id.clone()).collect();
    let mut queue: VecDeque<(String, u8)> =
        matched.iter().map(|s| (s.symbol_id.clone(), 0)).collect();
    let mut callers: Vec<CodeCallerItem> = Vec::new();
    let mut truncated = false;

    while let Some((current_id, current_depth)) = queue.pop_front() {
        if current_depth >= max_depth {
            continue;
        }
        let next_depth = current_depth + 1;
        let Some(incoming) = view.incoming_edges.get(&current_id) else {
            continue;
        };
        let mut sorted_incoming = incoming.clone();
        sorted_incoming.sort_by(|a, b| {
            a.rel_path
                .cmp(&b.rel_path)
                .then_with(|| a.line.cmp(&b.line))
                .then_with(|| a.from_symbol_id.cmp(&b.from_symbol_id))
        });
        for edge in sorted_incoming {
            if !visited.insert(edge.from_symbol_id.clone()) {
                continue;
            }
            let Some(caller_sym) = view.symbols.get(&edge.from_symbol_id) else {
                continue;
            };
            if callers.len() >= limit {
                truncated = true;
                break;
            }
            callers.push(CodeCallerItem {
                symbol: caller_sym.clone(),
                edge_kind: edge.edge_kind.as_str().to_owned(),
                call_site_path: edge.rel_path,
                call_site_line: edge.line,
                depth: next_depth,
                via_symbol_id: current_id.clone(),
            });
            queue.push_back((edge.from_symbol_id, next_depth));
        }
        if truncated {
            break;
        }
    }

    callers.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.call_site_path.cmp(&b.call_site_path))
            .then_with(|| a.call_site_line.cmp(&b.call_site_line))
            .then_with(|| a.symbol.symbol_id.cmp(&b.symbol.symbol_id))
    });

    CodeCallersResult {
        tier,
        freshness,
        matched_symbols: matched,
        callers,
        truncated,
    }
}

struct BlastBuilder {
    nodes: BTreeMap<String, BlastRadiusNode>,
    edges: Vec<BlastRadiusEdge>,
    edge_dedup: HashSet<(String, String, String)>,
    impacted_tables: BTreeSet<String>,
    truncated: bool,
}

impl BlastBuilder {
    fn new() -> Self {
        Self {
            nodes: BTreeMap::new(),
            edges: Vec::new(),
            edge_dedup: HashSet::new(),
            impacted_tables: BTreeSet::new(),
            truncated: false,
        }
    }

    fn add_node(&mut self, node: BlastRadiusNode) -> bool {
        if self.nodes.contains_key(&node.id) {
            return true;
        }
        if self.nodes.len() >= MAX_BLAST_NODES {
            self.truncated = true;
            return false;
        }
        if node.kind == BlastNodeKind::Table
            && let Some(ref tk) = node.table_key
        {
            self.impacted_tables.insert(tk.clone());
        }
        self.nodes.insert(node.id.clone(), node);
        true
    }

    fn add_edge(&mut self, edge: BlastRadiusEdge) {
        if !self.nodes.contains_key(&edge.from) || !self.nodes.contains_key(&edge.to) {
            return;
        }
        if self.edges.len() >= MAX_BLAST_EDGES {
            self.truncated = true;
            return;
        }
        let key = (edge.from.clone(), edge.to.clone(), edge.edge_kind.clone());
        if self.edge_dedup.insert(key) {
            self.edges.push(edge);
        }
    }

    fn add_table_node(&mut self, canonical_table: &str, depth: u8) -> bool {
        self.add_node(BlastRadiusNode {
            id: format!("table:{canonical_table}"),
            kind: BlastNodeKind::Table,
            label: canonical_table.to_owned(),
            rel_path: None,
            line: None,
            table_key: Some(canonical_table.to_owned()),
            language: None,
            depth,
        })
    }

    fn add_symbol_node(&mut self, sym: &CodeSymbolSummary, depth: u8) -> bool {
        self.add_node(BlastRadiusNode {
            id: format!("symbol:{}", sym.symbol_id),
            kind: BlastNodeKind::Symbol,
            label: sym.name.clone(),
            rel_path: Some(sym.rel_path.clone()),
            line: Some(sym.start_line),
            table_key: None,
            language: Some(sym.language.clone()),
            depth,
        })
    }

    fn add_file_node(&mut self, rel_path: &str, depth: u8) -> bool {
        self.add_node(BlastRadiusNode {
            id: format!("file:{rel_path}"),
            kind: BlastNodeKind::File,
            label: rel_path.to_owned(),
            rel_path: Some(rel_path.to_owned()),
            line: None,
            table_key: None,
            language: None,
            depth,
        })
    }
}

type DbNeighborEntry = (String, &'static str, &'static str, Option<String>);

struct PermittedDbGraph<'a> {
    tables: HashMap<String, &'a TableDefinition>,
    /// Adjacent permitted tables: `table -> Vec<(neighbor, edge_kind, confidence, label)>`
    neighbors: HashMap<String, Vec<DbNeighborEntry>>,
}

impl<'a> PermittedDbGraph<'a> {
    fn build(
        snapshot: Option<&'a DatabaseSnapshot>,
        logical_rels: &[LogicalRelationship],
        include_confirmed_semantics: bool,
        allowed_tables: Option<&HashSet<String>>,
    ) -> Self {
        let mut tables = HashMap::new();
        if let Some(snap) = snapshot {
            for schema in &snap.schemas {
                for table in &schema.tables {
                    let key = canonical_table_key(&table.key.schema, &table.key.name);
                    if allowed_tables.is_none_or(|allowed| allowed.contains(&key)) {
                        tables.insert(key, table);
                    }
                }
            }
        }

        let mut neighbors: HashMap<String, Vec<DbNeighborEntry>> = HashMap::new();

        for (src_key, table) in &tables {
            for fk in &table.foreign_keys {
                let target_key = canonical_table_key(&fk.referenced_schema, &fk.referenced_table);
                if !tables.contains_key(&target_key) || &target_key == src_key {
                    continue;
                }
                let label = (!fk.name.is_empty()).then(|| fk.name.clone());
                neighbors.entry(src_key.clone()).or_default().push((
                    target_key.clone(),
                    "foreign_key",
                    "physical",
                    label.clone(),
                ));
                neighbors.entry(target_key).or_default().push((
                    src_key.clone(),
                    "foreign_key",
                    "physical",
                    label,
                ));
            }
        }

        if include_confirmed_semantics {
            for rel in logical_rels {
                if rel.status != LogicalRelationshipStatus::Active {
                    continue;
                }
                let src_key = canonical_table_key(&rel.source.schema, &rel.source.table);
                let dst_key = canonical_table_key(&rel.target.schema, &rel.target.table);
                if !tables.contains_key(&src_key)
                    || !tables.contains_key(&dst_key)
                    || src_key == dst_key
                {
                    continue;
                }
                let label = (!rel.name.is_empty()).then(|| rel.name.clone());
                neighbors.entry(src_key.clone()).or_default().push((
                    dst_key.clone(),
                    "logical_relationship",
                    "confirmed",
                    label.clone(),
                ));
                neighbors.entry(dst_key).or_default().push((
                    src_key,
                    "logical_relationship",
                    "confirmed",
                    label,
                ));
            }
        }

        for list in neighbors.values_mut() {
            list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)));
            list.dedup();
        }

        Self { tables, neighbors }
    }

    fn resolve_target_table(&self, raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if self.tables.contains_key(trimmed) {
            return Some(trimmed.to_owned());
        }
        if let Some(from_json) = canonical_table_key_from_json(trimmed)
            && self.tables.contains_key(&from_json)
        {
            return Some(from_json);
        }
        let lower = trimmed.to_ascii_lowercase();
        let exact_ci: Vec<&String> = self
            .tables
            .keys()
            .filter(|k| k.to_ascii_lowercase() == lower)
            .collect();
        if exact_ci.len() == 1 {
            return Some(exact_ci[0].clone());
        }
        let bare: Vec<&String> = self
            .tables
            .iter()
            .filter(|(_, t)| t.key.name.eq_ignore_ascii_case(trimmed))
            .map(|(k, _)| k)
            .collect();
        if bare.len() == 1 {
            return Some(bare[0].clone());
        }
        None
    }

    fn is_permitted(&self, canonical_table: &str) -> bool {
        self.tables.contains_key(canonical_table)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_blast_radius_query(
    view: &MergedGraphView,
    overlay: &WorktreeOverlay,
    freshness: GraphFreshness,
    snapshot: Option<&DatabaseSnapshot>,
    logical_rels: &[LogicalRelationship],
    include_confirmed_semantics: bool,
    allowed_tables: Option<&HashSet<String>>,
    query: &BlastRadiusQuery,
) -> Result<CrossLayerBlastRadiusResult, String> {
    let max_depth = query.max_depth.clamp(1, MAX_BLAST_DEPTH);
    let db_graph = PermittedDbGraph::build(
        snapshot,
        logical_rels,
        include_confirmed_semantics,
        allowed_tables,
    );
    let mut builder = BlastBuilder::new();
    let tier = freshness.tier;
    let base_edge_confidence = if tier == GraphTier::Tier1Scip {
        "scip"
    } else {
        "inferred"
    };

    let target_summary = match &query.target {
        BlastRadiusTarget::Table { table_key } => {
            let resolved = db_graph.resolve_target_table(table_key).ok_or_else(|| {
                "Target table is not present in the authorized snapshot scope.".to_owned()
            })?;
            expand_from_table(
                &resolved,
                None,
                max_depth,
                base_edge_confidence,
                &db_graph,
                view,
                &mut builder,
            );
            format!("table:{resolved}")
        }
        BlastRadiusTarget::Column { table_key, column } => {
            let resolved = db_graph.resolve_target_table(table_key).ok_or_else(|| {
                "Target table is not present in the authorized snapshot scope.".to_owned()
            })?;
            let col_name = column.trim();
            let table_def = db_graph
                .tables
                .get(&resolved)
                .ok_or_else(|| "Target table is unavailable.".to_owned())?;
            if !table_def
                .columns
                .iter()
                .any(|c| c.name.eq_ignore_ascii_case(col_name))
            {
                return Err("Target column is not present on the authorized table.".to_owned());
            }
            expand_from_table(
                &resolved,
                Some(col_name),
                max_depth,
                base_edge_confidence,
                &db_graph,
                view,
                &mut builder,
            );
            format!("column:{resolved}.{col_name}")
        }
        BlastRadiusTarget::Symbol { symbol, rel_path } => {
            let matched = view.resolve_symbols(symbol, rel_path.as_deref());
            expand_from_symbols(
                &matched,
                max_depth,
                base_edge_confidence,
                &db_graph,
                view,
                &mut builder,
            );
            format!("symbol:{}", symbol.trim())
        }
        BlastRadiusTarget::GitDiff => {
            expand_from_git_diff(
                overlay,
                max_depth,
                base_edge_confidence,
                &db_graph,
                view,
                &mut builder,
            );
            format!("git_diff:{} files", overlay.dirty_paths.len())
        }
    };

    let nodes: Vec<BlastRadiusNode> = builder.nodes.into_values().collect();
    let impacted_tables: Vec<String> = builder
        .impacted_tables
        .into_iter()
        .filter(|tk| db_graph.is_permitted(tk))
        .collect();

    Ok(CrossLayerBlastRadiusResult {
        tier,
        freshness,
        target_summary,
        nodes,
        edges: builder.edges,
        impacted_tables,
        truncated: builder.truncated,
    })
}

fn expand_from_table(
    root_table: &str,
    column: Option<&str>,
    max_depth: u8,
    base_edge_confidence: &'static str,
    db_graph: &PermittedDbGraph<'_>,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
) {
    builder.add_table_node(root_table, 0);
    if let Some(col) = column {
        let col_id = format!("column:{root_table}.{col}");
        builder.add_node(BlastRadiusNode {
            id: col_id.clone(),
            kind: BlastNodeKind::Column,
            label: format!("{root_table}.{col}"),
            rel_path: None,
            line: None,
            table_key: Some(root_table.to_owned()),
            language: None,
            depth: 0,
        });
        builder.add_edge(BlastRadiusEdge {
            from: col_id,
            to: format!("table:{root_table}"),
            edge_kind: "has_column".to_owned(),
            confidence: "physical".to_owned(),
            label: None,
        });
    }

    // 1. Expand DB layer (physical FKs + confirmed logical relationships) within authorized scope.
    let mut visited_tables = HashSet::from([root_table.to_owned()]);
    let mut table_queue = VecDeque::from([(root_table.to_owned(), 0_u8)]);
    while let Some((cur_table, cur_depth)) = table_queue.pop_front() {
        if cur_depth >= max_depth {
            continue;
        }
        if let Some(adj) = db_graph.neighbors.get(&cur_table) {
            for (next_table, edge_kind, confidence, label) in adj {
                if !db_graph.is_permitted(next_table) {
                    continue;
                }
                if builder.add_table_node(next_table, cur_depth + 1) {
                    builder.add_edge(BlastRadiusEdge {
                        from: format!("table:{cur_table}"),
                        to: format!("table:{next_table}"),
                        edge_kind: (*edge_kind).to_owned(),
                        confidence: (*confidence).to_owned(),
                        label: label.clone(),
                    });
                    if visited_tables.insert(next_table.clone()) {
                        table_queue.push_back((next_table.clone(), cur_depth + 1));
                    }
                }
            }
        }
    }

    // 2. Attach code lineage for every impacted permitted table, then reverse-BFS callers.
    let impacted_snapshot: Vec<String> = builder.impacted_tables.iter().cloned().collect();
    let mut seed_symbols: Vec<(String, u8)> = Vec::new();
    for row in &view.lineage {
        if !db_graph.is_permitted(&row.table_key) || !impacted_snapshot.contains(&row.table_key) {
            continue;
        }
        let table_node_id = format!("table:{}", row.table_key);
        let base_depth = builder.nodes.get(&table_node_id).map_or(0, |n| n.depth);
        let next_depth = base_depth.saturating_add(1).min(max_depth);
        if let Some(ref sym_id) = row.symbol_id
            && let Some(sym) = view.symbols.get(sym_id)
        {
            if builder.add_symbol_node(sym, next_depth) {
                builder.add_edge(BlastRadiusEdge {
                    from: format!("symbol:{sym_id}"),
                    to: table_node_id,
                    edge_kind: "touches_table".to_owned(),
                    confidence: row.confidence.clone(),
                    label: Some(row.framework.clone()),
                });
                seed_symbols.push((sym_id.clone(), next_depth));
            }
        } else if builder.add_file_node(&row.rel_path, next_depth) {
            builder.add_edge(BlastRadiusEdge {
                from: format!("file:{}", row.rel_path),
                to: table_node_id,
                edge_kind: "touches_table".to_owned(),
                confidence: row.confidence.clone(),
                label: Some(row.framework.clone()),
            });
        }
    }

    expand_reverse_callers(seed_symbols, max_depth, base_edge_confidence, view, builder);
}

fn expand_from_symbols(
    matched: &[CodeSymbolSummary],
    max_depth: u8,
    base_edge_confidence: &'static str,
    db_graph: &PermittedDbGraph<'_>,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
) {
    let mut touched_paths: HashSet<String> = HashSet::new();
    let mut touched_sym_ids: HashSet<String> = HashSet::new();
    let mut reverse_seeds: Vec<(String, u8)> = Vec::new();
    let mut forward_queue: VecDeque<(String, u8)> = VecDeque::new();

    for sym in matched {
        if builder.add_symbol_node(sym, 0) {
            touched_paths.insert(sym.rel_path.clone());
            touched_sym_ids.insert(sym.symbol_id.clone());
            reverse_seeds.push((sym.symbol_id.clone(), 0));
            forward_queue.push_back((sym.symbol_id.clone(), 0));
        }
    }

    // Forward callees/references (1..=max_depth) so we discover downstream DB table touches.
    expand_forward_callees(
        forward_queue,
        max_depth,
        base_edge_confidence,
        view,
        builder,
        &mut touched_sym_ids,
        &mut touched_paths,
    );

    // Reverse callers
    expand_reverse_callers(
        reverse_seeds,
        max_depth,
        base_edge_confidence,
        view,
        builder,
    );

    // Discover strictly permitted tables touched by any discovered symbol/file.
    attach_permitted_tables_for_code(&touched_sym_ids, &touched_paths, db_graph, view, builder);
}

fn expand_from_git_diff(
    overlay: &WorktreeOverlay,
    max_depth: u8,
    base_edge_confidence: &'static str,
    db_graph: &PermittedDbGraph<'_>,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
) {
    let mut touched_paths: HashSet<String> = HashSet::new();
    let mut touched_sym_ids: HashSet<String> = HashSet::new();
    let mut reverse_seeds: Vec<(String, u8)> = Vec::new();
    let mut forward_queue: VecDeque<(String, u8)> = VecDeque::new();

    for rel_path in &overlay.dirty_paths {
        if !is_safe_mcp_relative_path(rel_path) {
            continue;
        }
        touched_paths.insert(rel_path.clone());
        let _ = builder.add_file_node(rel_path, 0);
    }

    for sym in &overlay.symbols {
        if !is_safe_mcp_relative_path(&sym.rel_path) {
            continue;
        }
        if let Some(summary) = view.symbols.get(&sym.symbol_id)
            && builder.add_symbol_node(summary, 0)
        {
            touched_sym_ids.insert(sym.symbol_id.clone());
            reverse_seeds.push((sym.symbol_id.clone(), 0));
            forward_queue.push_back((sym.symbol_id.clone(), 0));
        }
    }

    // Bounded forward traversal (depth 1..=2) over callees so dirty handlers calling unmodified
    // repository methods surface downstream permitted tables.
    expand_forward_callees(
        forward_queue,
        max_depth.min(2),
        base_edge_confidence,
        view,
        builder,
        &mut touched_sym_ids,
        &mut touched_paths,
    );

    expand_reverse_callers(
        reverse_seeds,
        max_depth,
        base_edge_confidence,
        view,
        builder,
    );
    attach_permitted_tables_for_code(&touched_sym_ids, &touched_paths, db_graph, view, builder);
}

fn expand_forward_callees(
    mut forward_queue: VecDeque<(String, u8)>,
    max_depth: u8,
    base_edge_confidence: &'static str,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
    touched_sym_ids: &mut HashSet<String>,
    touched_paths: &mut HashSet<String>,
) {
    let mut visited_fwd: HashSet<String> = forward_queue.iter().map(|(id, _)| id.clone()).collect();
    while let Some((cur_id, cur_depth)) = forward_queue.pop_front() {
        if cur_depth >= max_depth {
            continue;
        }
        let edge_confidence = if view.symbols.get(&cur_id).is_some_and(|s| s.from_overlay) {
            "inferred"
        } else {
            base_edge_confidence
        };
        if let Some(edges) = view.outgoing_edges.get(&cur_id) {
            for edge in edges {
                let Some(target_sym) = view.symbols.get(&edge.to_symbol_id) else {
                    continue;
                };
                if builder.add_symbol_node(target_sym, cur_depth + 1) {
                    builder.add_edge(BlastRadiusEdge {
                        from: format!("symbol:{cur_id}"),
                        to: format!("symbol:{}", edge.to_symbol_id),
                        edge_kind: edge.edge_kind.as_str().to_owned(),
                        confidence: edge_confidence.to_owned(),
                        label: None,
                    });
                    touched_paths.insert(target_sym.rel_path.clone());
                    touched_sym_ids.insert(target_sym.symbol_id.clone());
                    if visited_fwd.insert(edge.to_symbol_id.clone()) {
                        forward_queue.push_back((edge.to_symbol_id.clone(), cur_depth + 1));
                    }
                }
            }
        }
    }
}

fn expand_reverse_callers(
    seeds: Vec<(String, u8)>,
    max_depth: u8,
    base_edge_confidence: &'static str,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
) {
    let mut visited: HashSet<String> = seeds.iter().map(|(id, _)| id.clone()).collect();
    let mut queue: VecDeque<(String, u8)> = seeds.into_iter().collect();

    while let Some((cur_id, cur_depth)) = queue.pop_front() {
        if cur_depth >= max_depth {
            continue;
        }
        let Some(incoming) = view.incoming_edges.get(&cur_id) else {
            continue;
        };
        for edge in incoming {
            let Some(caller) = view.symbols.get(&edge.from_symbol_id) else {
                continue;
            };
            if builder.add_symbol_node(caller, cur_depth + 1) {
                builder.add_edge(BlastRadiusEdge {
                    from: format!("symbol:{}", edge.from_symbol_id),
                    to: format!("symbol:{cur_id}"),
                    edge_kind: edge.edge_kind.as_str().to_owned(),
                    confidence: if caller.from_overlay {
                        "inferred"
                    } else {
                        base_edge_confidence
                    }
                    .to_owned(),
                    label: None,
                });
                if visited.insert(edge.from_symbol_id.clone()) {
                    queue.push_back((edge.from_symbol_id.clone(), cur_depth + 1));
                }
            }
        }
    }
}

fn attach_permitted_tables_for_code(
    touched_sym_ids: &HashSet<String>,
    touched_paths: &HashSet<String>,
    db_graph: &PermittedDbGraph<'_>,
    view: &MergedGraphView,
    builder: &mut BlastBuilder,
) {
    let mut discovered_tables: Vec<String> = Vec::new();
    for row in &view.lineage {
        if !db_graph.is_permitted(&row.table_key) {
            continue;
        }
        let matches_sym = row
            .symbol_id
            .as_ref()
            .is_some_and(|id| touched_sym_ids.contains(id));
        let matches_path = touched_paths.contains(&row.rel_path);
        if !matches_sym && !matches_path {
            continue;
        }
        if builder.add_table_node(&row.table_key, 1) {
            discovered_tables.push(row.table_key.clone());
            let from_node = if let Some(ref sym_id) = row.symbol_id
                && builder.nodes.contains_key(&format!("symbol:{sym_id}"))
            {
                format!("symbol:{sym_id}")
            } else {
                let _ = builder.add_file_node(&row.rel_path, 0);
                format!("file:{}", row.rel_path)
            };
            builder.add_edge(BlastRadiusEdge {
                from: from_node,
                to: format!("table:{}", row.table_key),
                edge_kind: "touches_table".to_owned(),
                confidence: row.confidence.clone(),
                label: Some(row.framework.clone()),
            });
        }
    }

    // 1-hop DB neighbor expansion for every discovered permitted table.
    for table in discovered_tables {
        if let Some(adj) = db_graph.neighbors.get(&table) {
            for (next_table, edge_kind, confidence, label) in adj {
                if !db_graph.is_permitted(next_table) {
                    continue;
                }
                if builder.add_table_node(next_table, 2) {
                    builder.add_edge(BlastRadiusEdge {
                        from: format!("table:{table}"),
                        to: format!("table:{next_table}"),
                        edge_kind: (*edge_kind).to_owned(),
                        confidence: (*confidence).to_owned(),
                        label: label.clone(),
                    });
                }
            }
        }
    }
}

#[allow(clippy::cast_precision_loss)]
pub(crate) fn assemble_census_result(
    base_snapshot: Option<&GraphSnapshotRecord>,
    scip_indexed_files: usize,
    view: &MergedGraphView,
    workspace_scan: &WorkspaceCensusScan,
    freshness: GraphFreshness,
    snapshot: Option<&DatabaseSnapshot>,
    allowed_tables: Option<&HashSet<String>>,
) -> ContextCensusResult {
    let mut languages: Vec<LanguageCount> = workspace_scan
        .languages
        .iter()
        .map(|(language, &files)| LanguageCount {
            language: language.clone(),
            files,
        })
        .collect();
    languages.sort_by(|a, b| {
        b.files
            .cmp(&a.files)
            .then_with(|| a.language.cmp(&b.language))
    });

    let permitted_tables: HashSet<String> = snapshot
        .map(|snap| {
            snap.schemas
                .iter()
                .flat_map(|s| s.tables.iter())
                .map(|t| canonical_table_key(&t.key.schema, &t.key.name))
                .filter(|key| allowed_tables.is_none_or(|allowed| allowed.contains(key)))
                .collect()
        })
        .unwrap_or_default();

    let mut all_linked: HashSet<String> = HashSet::new();
    let mut scip_linked: HashSet<String> = HashSet::new();
    let mut tier0_linked: HashSet<String> = HashSet::new();
    let is_scip_base = base_snapshot.is_some_and(|s| s.source_kind == SourceKind::Scip);

    for row in &view.lineage {
        if !permitted_tables.contains(&row.table_key) {
            continue;
        }
        all_linked.insert(row.table_key.clone());
        let linked_to_scip_sym = is_scip_base
            && row
                .symbol_id
                .as_ref()
                .and_then(|id| view.symbols.get(id))
                .is_some_and(|sym| !sym.from_overlay);
        if linked_to_scip_sym {
            scip_linked.insert(row.table_key.clone());
        } else {
            tier0_linked.insert(row.table_key.clone());
        }
    }

    let scip_coverage_percent = if is_scip_base && workspace_scan.scannable_files > 0 {
        let covered = scip_indexed_files.min(workspace_scan.scannable_files) as f64;
        let total = workspace_scan.scannable_files as f64;
        ((covered / total) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let edge_count: usize = view.outgoing_edges.values().map(Vec::len).sum();
    let dirty_file_count = freshness.dirty_file_count;
    let tier = freshness.tier;

    ContextCensusResult {
        tier,
        freshness,
        languages,
        scannable_files: workspace_scan.scannable_files,
        skipped_files: workspace_scan.skipped_files,
        scip_indexed_files: if is_scip_base { scip_indexed_files } else { 0 },
        scip_coverage_percent,
        symbol_count: view.symbols.len(),
        edge_count,
        linked_table_count: all_linked.len(),
        tier0_linked_table_count: tier0_linked.len(),
        scip_linked_table_count: scip_linked.len(),
        dirty_file_count,
    }
}
