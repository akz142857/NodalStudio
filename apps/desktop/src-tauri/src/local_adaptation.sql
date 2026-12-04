CREATE TABLE IF NOT EXISTS adapt_frecency (
  scope_key TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  score REAL NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  last_used_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, entity_kind, entity_key)
);
CREATE INDEX IF NOT EXISTS adapt_frecency_age ON adapt_frecency(last_used_ms);

CREATE TABLE IF NOT EXISTS adapt_table_cooccurrence (
  scope_key TEXT NOT NULL,
  table_a TEXT NOT NULL,
  table_b TEXT NOT NULL,
  score REAL NOT NULL,
  last_used_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, table_a, table_b),
  CHECK (table_a < table_b)
);
CREATE INDEX IF NOT EXISTS adapt_table_cooccurrence_age ON adapt_table_cooccurrence(last_used_ms);

CREATE TABLE IF NOT EXISTS adapt_column_affinity (
  scope_key TEXT NOT NULL,
  table_key TEXT NOT NULL,
  column_name TEXT NOT NULL,
  usage_kind TEXT NOT NULL,
  score REAL NOT NULL,
  last_used_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, table_key, column_name, usage_kind)
);
CREATE INDEX IF NOT EXISTS adapt_column_affinity_age ON adapt_column_affinity(last_used_ms);

CREATE TABLE IF NOT EXISTS adapt_alias_disambig (
  scope_key TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  table_key TEXT NOT NULL,
  score REAL NOT NULL,
  last_used_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, normalized_alias, table_key)
);
CREATE INDEX IF NOT EXISTS adapt_alias_disambig_age ON adapt_alias_disambig(last_used_ms);
