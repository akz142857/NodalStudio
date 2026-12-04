CREATE TABLE IF NOT EXISTS semantic_table_vectors (
  scope_key TEXT NOT NULL,
  table_key TEXT NOT NULL,
  model_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  terms_json TEXT NOT NULL,
  concepts_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, table_key)
);
CREATE INDEX IF NOT EXISTS semantic_table_vectors_scope
  ON semantic_table_vectors(scope_key);
