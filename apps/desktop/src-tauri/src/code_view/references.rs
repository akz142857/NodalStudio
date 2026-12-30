//! File-level references in the supplied review texts. Never reads a file from
//! the working tree: the old side can be deleted or already committed.
pub(crate) mod range;

use std::{cell::OnceCell, sync::Arc};

use schema_model::DatabaseSnapshot;
use serde::{Deserialize, Serialize};
use snapshot_store::LocalSnapshotStore;
use tauri::State;
use tokio::sync::Semaphore;
use uuid::Uuid;

use super::{
    review::{Project, ReviewState, STALE, UNAVAILABLE},
    table_links::{DetailedTableLookup, is_safe_mcp_relative_path, parse_reference_sql},
};
use crate::{
    AppState,
    local_adaptation::{Kind, sql_usage::reference_bindings},
};

const MAX_BYTES: usize = 256 * 1024;
const MAX_TABLES: usize = 32;
const MAX_COLUMNS_PER_TABLE: usize = 64;
const MAX_IDENTIFIER_BYTES: usize = 1024;
static PARSERS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InspectCodeReferencesInput {
    project_id: Uuid,
    source_id: Uuid,
    snapshot_id: Uuid,
    path: String,
    before: Option<String>,
    after: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct CodeReferences {
    before: FileReferences,
    after: FileReferences,
}

#[derive(Debug, Default, Serialize)]
struct FileReferences {
    tables: Vec<TableReference>,
    partial: bool,
}

#[derive(Debug, Serialize)]
struct TableReference {
    schema: String,
    table: String,
    columns: Vec<String>,
    candidate: bool,
}

impl FileReferences {
    fn add_key(&mut self, key: &str, column: Option<String>, candidate: bool) {
        if let Ok([schema, table]) = serde_json::from_str::<[String; 2]>(key) {
            self.add(schema, table, column, candidate);
        } else {
            self.partial = true;
        }
    }

    fn add(&mut self, schema: String, table: String, column: Option<String>, candidate: bool) {
        if schema.len() > MAX_IDENTIFIER_BYTES || table.len() > MAX_IDENTIFIER_BYTES {
            self.partial = true;
            return;
        }
        let index = self
            .tables
            .iter()
            .position(|t| t.schema == schema && t.table == table);
        let reference = if let Some(i) = index {
            &mut self.tables[i]
        } else {
            if self.tables.len() == MAX_TABLES {
                self.partial = true;
                return;
            }
            self.tables.push_mut(TableReference {
                schema,
                table,
                candidate,
                columns: Vec::new(),
            })
        };
        reference.candidate &= candidate;
        if let Some(name) = column
            && !reference.columns.contains(&name)
        {
            if reference.columns.len() < MAX_COLUMNS_PER_TABLE && name.len() <= MAX_IDENTIFIER_BYTES
            {
                reference.columns.push(name);
            } else {
                self.partial = true;
            }
        }
    }
}

fn inspect_sql(
    text: &str,
    snapshot: &DatabaseSnapshot,
    lookup: &OnceCell<DetailedTableLookup>,
) -> FileReferences {
    let mut result = FileReferences::default();
    let Some((statements, cutoff)) = parse_reference_sql(text, snapshot.database.database_type)
    else {
        result.partial = true;
        return result;
    };
    let (bindings, partial) = reference_bindings(&statements, snapshot);
    result.partial = partial || cutoff;
    for binding in bindings {
        match (binding.kind, binding.group) {
            (Kind::Table, _) => result.add_key(&binding.key, None, false),
            (Kind::SqlColumn, Some(key)) => result.add_key(&key, Some(binding.key), false),
            _ => {}
        }
    }
    if partial {
        // The table visitor understands more statements (e.g. DML and CTEs)
        // than the column resolver. Never attach fields using these hints.
        for key in lookup
            .get_or_init(|| DetailedTableLookup::for_review(snapshot))
            .statement_tables(&statements)
        {
            result.add(key.schema, key.name, None, true);
        }
    }
    result
}

fn inspect_texts(
    input: &InspectCodeReferencesInput,
    snapshot: &DatabaseSnapshot,
) -> CodeReferences {
    // A simple SELECT needs no project graph or candidate index.
    let lookup = OnceCell::new();
    let candidates = || lookup.get_or_init(|| DetailedTableLookup::for_review(snapshot));
    let inspect = |text: Option<&str>| {
        let mut result = FileReferences::default();
        let Some(text) = text else { return result };
        if text.len() > MAX_BYTES || text.contains('\0') {
            result.partial = true;
            return result;
        }
        if !input.path.to_ascii_lowercase().ends_with(".sql") {
            result.partial = true;
            for link in candidates().scan_file(&input.path, text) {
                result.add_key(&link.table_key, None, true);
            }
            return result;
        }
        inspect_sql(text, snapshot, &lookup)
    };
    CodeReferences {
        before: inspect(input.before.as_deref()),
        after: inspect(input.after.as_deref()),
    }
}

async fn inspect_with_store(
    input: InspectCodeReferencesInput,
    store: &LocalSnapshotStore,
    review: &ReviewState,
) -> Result<CodeReferences, String> {
    if input.path.len() > 4096 || !is_safe_mcp_relative_path(&input.path) {
        return Err(UNAVAILABLE.into());
    }
    inspect_authorized(
        input.project_id,
        input.source_id,
        input.snapshot_id,
        store,
        review,
        move |_, snapshot| Ok(inspect_texts(&input, snapshot)),
    )
    .await
}

async fn inspect_authorized<T: Send + 'static>(
    project_id: Uuid,
    source_id: Uuid,
    snapshot_id: Uuid,
    store: &LocalSnapshotStore,
    review: &ReviewState,
    inspect: impl FnOnce(&Project, &DatabaseSnapshot) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let project = review.project(project_id)?;
    let permit = PARSERS.try_acquire().map_err(|_| UNAVAILABLE.to_owned())?;
    let snapshot = store
        .get_snapshot(snapshot_id)
        .await
        .map_err(|_| UNAVAILABLE.to_owned())?
        .filter(|snapshot| snapshot.source_id == source_id && snapshot.id == snapshot_id)
        .ok_or(STALE)?;
    let authorized = Arc::clone(&project);
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        inspect(&authorized, &snapshot)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?;
    if !Arc::ptr_eq(&project, &review.project(project_id)?) {
        return Err(STALE.into());
    }
    result
}

#[tauri::command]
pub(crate) async fn inspect_code_references(
    input: InspectCodeReferencesInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
) -> Result<CodeReferences, String> {
    inspect_with_store(input, &state.store, &review).await
}

#[cfg(test)]
mod tests {
    use std::fmt::Write;

    use schema_model::{
        ColumnDefinition, DatabaseInfo, DatabaseType, SchemaDefinition, TableDefinition,
    };

    use super::*;

    fn column(name: &str) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            ordinal_position: 1,
            formatted_type: "text".into(),
            type_schema: "pg_catalog".into(),
            type_name: "text".into(),
            nullable: false,
            default_value: None,
            identity: None,
            generated: false,
            comment: None,
        }
    }

    fn table(schema: &str, name: &str, columns: &[&str]) -> TableDefinition {
        let mut table = TableDefinition::empty(schema, name);
        table.columns = columns.iter().map(|name| column(name)).collect();
        table
    }

    pub(super) fn snapshot() -> DatabaseSnapshot {
        let mut public = SchemaDefinition::empty("public");
        public.tables = vec![
            table("public", "orders", &["id", "account_id", "Price", "paid"]),
            table("public", "accounts", &["id", "name"]),
            table("public", "audit", &["id"]),
        ];
        let mut archive = SchemaDefinition::empty("v.1");
        archive.tables = vec![
            table("v.1", "audit", &["id"]),
            table("v.1", "orders.old", &["id", "total.net", "paid\"by"]),
        ];
        DatabaseSnapshot::new(
            Uuid::new_v4(),
            DatabaseInfo {
                name: "test".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![public, archive],
        )
    }

    fn input(snapshot: &DatabaseSnapshot, text: &str) -> InspectCodeReferencesInput {
        InspectCodeReferencesInput {
            project_id: Uuid::new_v4(),
            source_id: snapshot.source_id,
            snapshot_id: snapshot.id,
            path: "src/payments.sql".into(),
            before: None,
            after: Some(text.into()),
        }
    }

    #[test]
    fn resolves_each_side_without_returning_source_or_values() {
        let db = snapshot();
        let mut request = input(
            &db,
            r#"SELECT o."Price", a.name, o."Price", 'FROM public.audit' FROM public.orders o
               JOIN accounts a ON o.account_id = a.id WHERE o.paid = 'secret' -- SELECT id FROM audit"#,
        );
        request.before =
            Some(r#"SELECT x."total.net", x."paid""by" FROM "v.1"."orders.old" AS x"#.into());
        let refs = inspect_texts(&request, &db);
        assert_eq!(
            serde_json::to_value(refs).unwrap(),
            serde_json::json!({
                "before": {"partial": false, "tables": [
                    {"schema": "v.1", "table": "orders.old", "columns": ["total.net","paid\"by"], "candidate": false}
                ]},
                "after": {"partial": false, "tables": [
                    {"schema": "public", "table": "orders", "columns": ["Price", "account_id","paid"], "candidate": false},
                    {"schema": "public", "table": "accounts", "columns": ["name", "id"], "candidate": false}
                ]}
            })
        );
    }

    #[test]
    fn never_guesses_from_case_collisions_default_schema_dynamic_sql_or_bad_syntax() {
        let db = snapshot();
        for text in [
            "SELECT id FROM audit",
            "SELECT id FROM \"Orders\"",
            "SELECT id FROM elsewhere.public.orders",
            "SELECT * FROM ${schema}.orders",
            "SELECT id FROM orders WHERE (",
            "/*! SELECT id FROM orders */",
            "SELECT id FROM orders\0",
        ] {
            let result = inspect_texts(&input(&db, text), &db);
            assert!(
                result.after.partial && result.after.tables.is_empty(),
                "{text}: {result:?}"
            );
            assert!(!result.before.partial && result.before.tables.is_empty());
        }
        let qualified = inspect_texts(&input(&db, "SELECT id FROM public.audit"), &db);
        assert_eq!(qualified.after.tables[0].schema, "public");
        assert_eq!(qualified.after.tables[0].columns, ["id"]);
    }

    #[test]
    fn omits_ambiguous_and_shadowed_columns_and_keeps_only_real_tables() {
        let db = snapshot();
        for text in [
            "SELECT id FROM orders CROSS JOIN accounts",
            "SELECT price FROM orders",
            "SELECT * FROM orders",
            "SELECT id FROM orders x CROSS JOIN accounts x",
            "SELECT o.price FROM orders AS o",
            "SELECT id FROM orders AS o(renamed)",
            "UPDATE orders SET paid = TRUE",
        ] {
            let side = inspect_texts(&input(&db, text), &db).after;
            assert!(side.partial && !side.tables.is_empty(), "{text}: {side:?}");
            assert!(side.tables.iter().all(|table| table.columns.is_empty()));
        }
        let side = inspect_texts(
            &input(
                &db,
                "WITH orders AS (SELECT id FROM accounts) SELECT id FROM orders",
            ),
            &db,
        )
        .after;
        assert!(side.partial);
        assert_eq!(side.tables.len(), 1);
        assert_eq!(side.tables[0].table, "accounts");
        assert!(side.tables[0].candidate && side.tables[0].columns.is_empty());
    }

    #[test]
    fn honors_database_identifier_rules() {
        let mut db = snapshot();
        for (engine, query) in [
            (DatabaseType::Sqlite, "SELECT [PRICE] FROM ORDERS"),
            (DatabaseType::MySql, "SELECT `PRICE` FROM `orders`"),
            (DatabaseType::PostgreSql, "SELECT \"Price\" FROM ORDERS"),
        ] {
            db.database.database_type = engine;
            let side = inspect_texts(&input(&db, query), &db).after;
            assert!(!side.partial, "{engine:?}");
            assert_eq!(side.tables[0].columns, ["Price"]);
        }
    }

    #[test]
    fn a_view_can_shadow_a_table_for_both_fields_and_candidates() {
        let mut db = snapshot();
        db.schemas[0].views.push(schema_model::ViewDefinition {
            key: schema_model::ObjectKey::new(schema_model::ObjectKind::View, "public", "users"),
            definition: "SELECT id FROM accounts".into(),
            materialized: false,
            indexes: vec![],
            comment: None,
            view_meta: None,
        });
        let mut archive = SchemaDefinition::empty("archive");
        archive.tables.push(table("archive", "users", &["id"]));
        db.schemas.push(archive);
        for text in [
            "SELECT id FROM users",
            "SELECT id FROM public.users",
            "DELETE FROM users",
        ] {
            let side = inspect_texts(&input(&db, text), &db).after;
            assert!(side.partial && side.tables.is_empty(), "{text}: {side:?}");
        }
        let mut request = input(&db, r#"db.query("SELECT id FROM users");"#);
        request.path = "run.ts".into();
        assert!(inspect_texts(&request, &db).after.tables.is_empty());
        let explicit = inspect_texts(&input(&db, "SELECT id FROM archive.users"), &db).after;
        assert!(!explicit.partial && explicit.tables.len() == 1);
        assert_eq!(explicit.tables[0].schema, "archive");
        assert_eq!(explicit.tables[0].columns, ["id"]);
    }

    #[test]
    fn stops_at_changes_to_relation_scope_including_candidate_fallback() {
        let db = snapshot();
        for setup in [
            "CREATE TEMP TABLE orders (id INT)",
            "SET search_path TO archive",
            "SELECT pg_catalog.set_config('search_path', 'archive', false)",
            "SELECT id INTO TEMP TABLE orders FROM accounts",
        ] {
            let text = format!("{setup}; SELECT id FROM orders; DELETE FROM orders");
            let side = inspect_texts(&input(&db, &text), &db).after;
            assert!(side.partial && side.tables.is_empty(), "{setup}: {side:?}");
        }
        let text = "SELECT id FROM accounts; SET search_path TO archive; SELECT id FROM orders";
        let side = inspect_texts(&input(&db, text), &db).after;
        assert!(side.partial && side.tables.len() == 1);
        assert_eq!(side.tables[0].table, "accounts");
        assert_eq!(side.tables[0].columns, ["id"]);
        let mut request = input(
            &db,
            r#"db.query("CREATE TEMP TABLE orders (id INT); SELECT id FROM orders");"#,
        );
        request.path = "run.ts".into();
        assert!(inspect_texts(&request, &db).after.tables.is_empty());
    }

    #[test]
    fn from_functions_can_change_the_search_path_for_later_statements() {
        let db = snapshot();
        for from in ["pg_catalog.set_config", "LATERAL set_config"] {
            let text = format!(
                "SELECT id FROM accounts; SELECT * FROM {from}('search_path','archive',false); \
                 SELECT id FROM orders; DELETE FROM orders"
            );
            let side = inspect_texts(&input(&db, &text), &db).after;
            assert!(side.partial && side.tables.len() == 1, "{from}: {side:?}");
            assert_eq!(side.tables[0].table, "accounts");
            assert_eq!(side.tables[0].columns, ["id"]);
        }
    }

    #[test]
    fn marks_unbound_distinct_expressions_and_ignores_mysql_delete_aliases() {
        let mut db = snapshot();
        let side =
            inspect_texts(&input(&db, "SELECT DISTINCT ON (paid) id FROM orders"), &db).after;
        assert!(side.partial);
        assert_eq!(side.tables[0].columns, ["id"]);
        db.database.database_type = DatabaseType::MySql;
        for text in [
            "DELETE orders FROM accounts AS orders",
            "DELETE FROM orders USING accounts AS orders",
        ] {
            let side = inspect_texts(&input(&db, text), &db).after;
            assert!(side.partial && side.tables.len() == 1, "{text}: {side:?}");
            assert_eq!(side.tables[0].table, "accounts");
            assert!(side.tables[0].candidate);
        }
    }

    #[test]
    fn aliases_and_literals_do_not_introduce_references() {
        let db = snapshot();
        let side = inspect_texts(
            &input(
                &db,
                r#"SELECT o."Price" AS paid FROM orders o GROUP BY paid"#,
            ),
            &db,
        )
        .after;
        assert!(side.partial);
        assert_eq!(side.tables[0].columns, ["Price"]);
        let side = inspect_texts(
            &input(
                &db,
                "/* SELECT id FROM accounts */ SELECT 'SELECT id FROM orders'",
            ),
            &db,
        )
        .after;
        assert!(!side.partial && side.tables.is_empty());
    }

    #[test]
    fn embedded_sql_and_orm_are_only_hints() {
        let db = snapshot();
        for (path, text) in [
            (
                "src/orders.ts",
                r#"db.query("SELECT id FROM orders"); // SELECT id FROM accounts"#,
            ),
            (
                "src/orders.py",
                "class Order(Base):\n    __tablename__ = 'orders'",
            ),
            (
                "src/orders.rs",
                "#[table_name = \"orders\"]\npub struct Order {}",
            ),
        ] {
            let mut request = input(&db, text);
            request.path = path.into();
            let side = inspect_texts(&request, &db).after;
            assert!(side.partial && side.tables.len() == 1, "{path}: {side:?}");
            assert_eq!(side.tables[0].table, "orders");
            assert!(side.tables[0].candidate && side.tables[0].columns.is_empty());
        }
        let mut request = input(&db, r#"db.query("SELECT id FROM audit");"#);
        request.path = "orders.ts".into();
        let side = inspect_texts(&request, &db).after;
        assert!(side.partial && side.tables.is_empty());
    }

    #[test]
    fn limits_bytes_complexity_tables_and_columns_per_side() {
        let mut db = snapshot();
        let mut request = input(&db, "SELECT id FROM orders");
        request.before = Some("x".repeat(MAX_BYTES + 1));
        let refs = inspect_texts(&request, &db);
        assert!(refs.before.partial && refs.before.tables.is_empty());
        assert!(!refs.after.partial && refs.after.tables.len() == 1);
        let long = format!("SELECT {}1 FROM orders", "1+".repeat(600));
        let side = inspect_texts(&input(&db, &long), &db).after;
        assert!(side.partial && side.tables.is_empty());
        let names = (0..=MAX_COLUMNS_PER_TABLE)
            .map(|i| format!("col{i}"))
            .collect::<Vec<_>>();
        db.schemas[0].tables[0].columns = names.iter().map(|name| column(name)).collect();
        let wide = format!("SELECT {} FROM orders", names.join(", "));
        let side = inspect_texts(&input(&db, &wide), &db).after;
        assert!(side.partial);
        assert_eq!(side.tables[0].columns.len(), MAX_COLUMNS_PER_TABLE);
        let mut many = String::new();
        for index in 0..=MAX_TABLES {
            let name = format!("tbl_{index}");
            db.schemas[0].tables.push(table("public", &name, &["id"]));
            write!(&mut many, "SELECT id FROM {name};").unwrap();
        }
        let side = inspect_texts(&input(&db, &many), &db).after;
        assert!(side.partial);
        assert_eq!(side.tables.len(), MAX_TABLES);
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn only_the_active_project_and_matching_stored_snapshot_are_allowed() {
        let root = tempfile::tempdir().unwrap();
        let review = ReviewState::default();
        let project = review.activate_for_test(root.path().into()).unwrap();
        let mut db = snapshot();
        db.canonicalize().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store.save_captured_snapshot(&db).await.unwrap();
        let make = || {
            let mut request = input(&db, "SELECT id FROM orders");
            request.project_id = project;
            request
        };
        // There is no file at the supplied path. The evidence is the reviewed text.
        let valid = inspect_with_store(make(), &store, &review).await.unwrap();
        assert_eq!(valid.after.tables[0].columns, ["id"]);
        let mut source = make();
        source.source_id = Uuid::new_v4();
        let mut snapshot = make();
        snapshot.snapshot_id = Uuid::new_v4();
        let mut traversal = make();
        traversal.path = "../secrets.sql".into();
        let mut sensitive = make();
        sensitive.path = "credentials/orders.sql".into();
        for invalid in [
            source,
            snapshot,
            traversal,
            sensitive,
            input(&db, "SELECT 1"),
        ] {
            assert!(inspect_with_store(invalid, &store, &review).await.is_err());
        }
        let _busy = PARSERS.try_acquire_many(2).unwrap();
        assert_eq!(
            inspect_with_store(make(), &store, &review)
                .await
                .unwrap_err(),
            UNAVAILABLE
        );
    }
}
