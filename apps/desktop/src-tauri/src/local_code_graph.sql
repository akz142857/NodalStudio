CREATE TABLE IF NOT EXISTS graph_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  commit_sha TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('tier0_heuristic', 'scip')),
  scip_sha256 TEXT,
  indexed_at_ms INTEGER NOT NULL,
  stats_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS graph_snapshots_repo_indexed
  ON graph_snapshots(repo_key, indexed_at_ms DESC);

CREATE TABLE IF NOT EXISTS symbols (
  snapshot_id TEXT NOT NULL REFERENCES graph_snapshots(snapshot_id) ON DELETE CASCADE,
  symbol_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  language TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, symbol_id)
);
CREATE INDEX IF NOT EXISTS symbols_snapshot_name
  ON symbols(snapshot_id, name);
CREATE INDEX IF NOT EXISTS symbols_snapshot_path
  ON symbols(snapshot_id, rel_path);

CREATE TABLE IF NOT EXISTS symbol_refs (
  snapshot_id TEXT NOT NULL REFERENCES graph_snapshots(snapshot_id) ON DELETE CASCADE,
  from_symbol_id TEXT NOT NULL,
  to_symbol_id TEXT NOT NULL,
  edge_kind TEXT NOT NULL CHECK (edge_kind IN ('calls', 'references', 'imports', 'implements', 'touches_table')),
  rel_path TEXT NOT NULL,
  line INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS symbol_refs_snapshot_to
  ON symbol_refs(snapshot_id, to_symbol_id);
CREATE INDEX IF NOT EXISTS symbol_refs_snapshot_from
  ON symbol_refs(snapshot_id, from_symbol_id);
CREATE INDEX IF NOT EXISTS symbol_refs_snapshot_path
  ON symbol_refs(snapshot_id, rel_path);

CREATE TABLE IF NOT EXISTS table_lineage (
  snapshot_id TEXT NOT NULL REFERENCES graph_snapshots(snapshot_id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  table_key TEXT NOT NULL,
  symbol_id TEXT,
  symbol_name TEXT,
  rel_path TEXT NOT NULL,
  line INTEGER,
  confidence TEXT NOT NULL CHECK (confidence IN ('declared', 'convention', 'inferred')),
  framework TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS table_lineage_snapshot_source_table
  ON table_lineage(snapshot_id, source_key, table_key);
CREATE INDEX IF NOT EXISTS table_lineage_snapshot_path
  ON table_lineage(snapshot_id, rel_path);

-- Hashed canonical project roots (never raw paths) that built snapshots for a repo, so removing
-- a code project can purge its cache even after the folder itself is gone.
CREATE TABLE IF NOT EXISTS repo_roots (
  root_key TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  PRIMARY KEY (root_key, repo_key)
);
CREATE INDEX IF NOT EXISTS repo_roots_repo
  ON repo_roots(repo_key);

-- Older binaries may add more workspace-based SCIP lineage after an upgrade.
-- Migrate each affected snapshot once, leaving SQLite's user_version untouched.
-- Keep the imported symbols and edges for the next scan of the pinned commit.
BEGIN IMMEDIATE;
CREATE TEMP TABLE legacy_scip_lineage AS
SELECT snapshot_id FROM graph_snapshots
WHERE source_kind = 'scip'
  AND COALESCE(CASE WHEN json_valid(stats_json) THEN json_extract(stats_json, '$.lineageVersion') END, 0) = 0;
DELETE FROM table_lineage WHERE snapshot_id IN (SELECT snapshot_id FROM legacy_scip_lineage);
UPDATE graph_snapshots
SET stats_json = json_set(
  json_remove(CASE WHEN json_valid(stats_json) THEN stats_json ELSE '{}' END, '$.sourceDbSnapshots'),
  '$.tableLineageIndexed', 0, '$.lineageVersion', 1
)
WHERE snapshot_id IN (SELECT snapshot_id FROM legacy_scip_lineage);
DROP TABLE temp.legacy_scip_lineage;
COMMIT;
