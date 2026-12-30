use std::{collections::HashSet, ops::ControlFlow};

use schema_model::{DatabaseSnapshot, DatabaseType, TableDefinition};
use sqlparser::{
    ast::{
        Expr, Ident, JoinConstraint, JoinOperator, Query, Select, SelectItem, SetExpr, Statement,
        TableFactor, Visit, Visitor,
    },
    dialect::{Dialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect},
    parser::Parser,
};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::AppState;

use super::{Kind, LocalAdaptation, Observation, Scope};

const MAX_SQL_BYTES: usize = 256 * 1024;
const MAX_SIGNALS: usize = 160;

fn should_skip_sql(sql: &str) -> bool {
    sql.len() > MAX_SQL_BYTES || sql.contains("/*!") || sql.contains("/*M!")
}

pub(crate) fn capture(
    app: &AppHandle,
    source_id: Uuid,
    snapshot_id: Uuid,
    sql: String,
    generation: u64,
) {
    if should_skip_sql(&sql) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let adaptation = app.state::<LocalAdaptation>();
        let Ok(_permit) = adaptation.parsers.try_acquire() else {
            return;
        };
        if adaptation.generation() != Some(generation) {
            return;
        }
        let store = &app.state::<AppState>().store;
        let Ok(Some(snapshot)) = store.latest_snapshot(source_id).await else {
            return;
        };
        if snapshot.id != snapshot_id {
            return;
        }
        let signals = tokio::task::spawn_blocking(move || extract(&sql, &snapshot))
            .await
            .unwrap_or_default();
        if signals.is_empty() {
            return;
        }
        if matches!(
            adaptation.record(store, signals, generation).await,
            Ok(true)
        ) {
            let _ = app.emit("local-adaptation-updated", source_id);
        }
    });
}

struct Relation<'a> {
    qualifier: String,
    table: &'a TableDefinition,
    table_key: String,
    aliased: bool,
    renamed_columns: bool,
}

struct Resolver<'a> {
    snapshot: &'a DatabaseSnapshot,
    signals: Vec<Observation>,
    seen: HashSet<(Kind, Option<String>, String)>,
    review: bool,
    partial: bool,
}

fn extract(sql: &str, snapshot: &DatabaseSnapshot) -> Vec<Observation> {
    if should_skip_sql(sql) {
        return Vec::new();
    }
    let dialect: &dyn Dialect = match snapshot.database.database_type {
        DatabaseType::PostgreSql => &PostgreSqlDialect {},
        DatabaseType::MySql => &MySqlDialect {},
        DatabaseType::Sqlite => &SQLiteDialect {},
    };
    let Ok(statements) = Parser::parse_sql(dialect, sql) else {
        return Vec::new();
    };
    resolve(&statements, snapshot, false).0
}

/// Stateless binding for Code review. This never reads or updates learned usage.
pub(crate) fn reference_bindings(
    statements: &[Statement],
    snapshot: &DatabaseSnapshot,
) -> (Vec<Observation>, bool) {
    resolve(statements, snapshot, true)
}

fn resolve(
    statements: &[Statement],
    snapshot: &DatabaseSnapshot,
    review: bool,
) -> (Vec<Observation>, bool) {
    let mut resolver = Resolver {
        snapshot,
        signals: Vec::new(),
        seen: HashSet::new(),
        review,
        partial: false,
    };
    for statement in statements {
        if let Statement::Query(query) = statement {
            resolver.query(query, &HashSet::new());
        } else {
            resolver.partial = true;
        }
    }
    (resolver.signals, resolver.partial)
}

impl<'a> Resolver<'a> {
    fn shadow_key(&self, name: &str) -> String {
        match self.snapshot.database.database_type {
            DatabaseType::MySql | DatabaseType::Sqlite => name.to_ascii_lowercase(),
            DatabaseType::PostgreSql => name.to_owned(),
        }
    }

    fn query(&mut self, query: &Query, inherited: &HashSet<String>) {
        self.partial |=
            query.with.is_some() || query.order_by.is_some() || !query.pipe_operators.is_empty();
        let mut shadowed = inherited.clone();
        if let Some(with) = &query.with {
            for cte in &with.cte_tables {
                let name = self.identifier(&cte.alias.name);
                shadowed.insert(self.shadow_key(&name));
            }
        }
        self.set(&query.body, &shadowed);
    }

    fn set(&mut self, set: &SetExpr, shadowed: &HashSet<String>) {
        match set {
            SetExpr::Select(select) => self.select(select, shadowed),
            SetExpr::Query(query) => self.query(query, shadowed),
            SetExpr::SetOperation { left, right, .. } => {
                self.set(left, shadowed);
                self.set(right, shadowed);
            }
            _ => self.partial = true,
        }
    }

    fn identifier(&self, identifier: &Ident) -> String {
        match self.snapshot.database.database_type {
            DatabaseType::PostgreSql if identifier.quote_style.is_none() => {
                identifier.value.to_ascii_lowercase()
            }
            DatabaseType::Sqlite => identifier.value.to_ascii_lowercase(),
            _ => identifier.value.clone(),
        }
    }

    fn same(&self, actual: &str, requested: &str) -> bool {
        if self.snapshot.database.database_type == DatabaseType::Sqlite {
            actual.eq_ignore_ascii_case(requested)
        } else {
            actual == requested
        }
    }

    fn relation(&self, factor: &TableFactor, shadowed: &HashSet<String>) -> Option<Relation<'a>> {
        let TableFactor::Table {
            name,
            alias,
            args: None,
            ..
        } = factor
        else {
            return None;
        };
        let names = name
            .0
            .iter()
            .map(|part| part.as_ident().map(|id| self.identifier(id)))
            .collect::<Option<Vec<_>>>()?;
        let (schema, name) = match names.as_slice() {
            [name] if !shadowed.contains(&self.shadow_key(name)) => (None, name),
            [schema, name] => (Some(schema), name),
            _ => return None,
        };
        // Views share the relation namespace. They are not verification
        // targets, but can shadow an otherwise unique table on the search path.
        if self.review
            && self.snapshot.schemas.iter().any(|candidate| {
                schema.is_none_or(|schema| self.same(&candidate.name, schema))
                    && candidate
                        .views
                        .iter()
                        .any(|view| self.same(&view.key.name, name))
            })
        {
            return None;
        }
        let mut matches = self
            .snapshot
            .schemas
            .iter()
            .filter(|candidate| schema.is_none_or(|schema| self.same(&candidate.name, schema)))
            .flat_map(|schema| &schema.tables)
            .filter(|table| self.same(&table.key.name, name));
        let table = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(Relation {
            qualifier: alias
                .as_ref()
                .map_or_else(|| name.clone(), |alias| self.identifier(&alias.name)),
            table,
            table_key: serde_json::to_string(&[&table.key.schema, &table.key.name]).ok()?,
            aliased: alias.is_some(),
            renamed_columns: alias
                .as_ref()
                .is_some_and(|alias| !alias.columns.is_empty()),
        })
    }

    fn select(&mut self, select: &Select, shadowed: &HashSet<String>) {
        let mut relations = Vec::new();
        let mut joins = Vec::new();
        for source in &select.from {
            let start = relations.len();
            relations.push(self.relation(&source.relation, shadowed));
            for join in &source.joins {
                let next = self.relation(&join.relation, shadowed);
                if !self.review
                    && let Some(next) = &next
                {
                    for previous in relations[start..].iter().flatten() {
                        if previous.table_key != next.table_key {
                            let (a, b) = if previous.table_key < next.table_key {
                                (&previous.table_key, &next.table_key)
                            } else {
                                (&next.table_key, &previous.table_key)
                            };
                            self.record(Kind::Cooccurrence, Some(a.clone()), b.clone());
                        }
                    }
                }
                let constraint = match &join.join_operator {
                    JoinOperator::Join(c)
                    | JoinOperator::Inner(c)
                    | JoinOperator::Left(c)
                    | JoinOperator::LeftOuter(c)
                    | JoinOperator::Right(c)
                    | JoinOperator::RightOuter(c)
                    | JoinOperator::FullOuter(c)
                    | JoinOperator::CrossJoin(c)
                    | JoinOperator::StraightJoin(c) => Some(c),
                    _ => None,
                };
                if let Some(JoinConstraint::On(expression)) = constraint {
                    joins.push(expression);
                } else if !matches!(constraint, Some(JoinConstraint::None)) {
                    self.partial = true;
                }
                relations.push(next);
            }
        }
        for relation in relations.iter().flatten() {
            self.record(Kind::Table, None, relation.table_key.clone());
        }
        // An unresolved relation (including a CTE or a derived table) could
        // shadow a qualifier. Do not guess its columns from another table.
        if self.review
            && relations
                .iter()
                .any(|r| r.as_ref().is_none_or(|r| r.renamed_columns))
        {
            self.partial = true;
            return;
        }
        if self.review {
            self.partial |= select.projection.iter().any(|item| {
                !matches!(
                    item,
                    SelectItem::UnnamedExpr(_) | SelectItem::ExprWithAlias { .. }
                )
            }) || matches!(select.distinct, Some(sqlparser::ast::Distinct::On(_)))
                || select.into.is_some()
                || !select.named_window.is_empty()
                || select.qualify.is_some()
                || select.prewhere.is_some();
        }
        let projection = select.projection.iter().filter_map(|item| match item {
            SelectItem::UnnamedExpr(expr) | SelectItem::ExprWithAlias { expr, .. } => Some(expr),
            _ => None,
        });
        let group = match &select.group_by {
            sqlparser::ast::GroupByExpr::Expressions(items, _) => items.as_slice(),
            sqlparser::ast::GroupByExpr::All(_) => &[],
        };
        // GROUP BY and HAVING may resolve to output aliases depending on dialect.
        let skip_aliases = self.review
            && select
                .projection
                .iter()
                .any(|item| matches!(item, SelectItem::ExprWithAlias { .. }));
        self.partial |= skip_aliases && (select.having.is_some() || !group.is_empty());
        let mut visitor = ColumnVisitor {
            resolver: self,
            relations: &relations,
            nested_queries: 0,
        };
        for expression in projection
            .chain(joins)
            .chain(&select.selection)
            .chain(select.having.iter().filter(|_| !skip_aliases))
            .chain(group.iter().filter(|_| !skip_aliases))
        {
            let _ = expression.visit(&mut visitor);
        }
    }

    fn record(&mut self, kind: Kind, group: Option<String>, key: String) {
        self.partial |= self.signals.len() >= MAX_SIGNALS;
        if self.signals.len() < MAX_SIGNALS && self.seen.insert((kind, group.clone(), key.clone()))
        {
            self.signals.push(Observation {
                scope: Scope::Database {
                    source_id: self.snapshot.source_id,
                },
                kind,
                group,
                key,
            });
        }
    }
}

struct ColumnVisitor<'a, 'b, 'c> {
    resolver: &'b mut Resolver<'a>,
    relations: &'c [Option<Relation<'a>>],
    nested_queries: usize,
}

impl<'a> Visitor for ColumnVisitor<'a, '_, '_> {
    type Break = ();

    fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.resolver.partial = true;
        self.nested_queries += 1;
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.nested_queries -= 1;
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        if self.nested_queries != 0 {
            return ControlFlow::Continue(());
        }
        let names = match expr {
            Expr::Identifier(name) => std::slice::from_ref(name),
            Expr::CompoundIdentifier(names) => names,
            _ => return ControlFlow::Continue(()),
        };
        let Some((column, prefix)) = names.split_last() else {
            return ControlFlow::Continue(());
        };
        if prefix.is_empty()
            && self
                .relations
                .iter()
                .any(|rel| rel.as_ref().is_none_or(|rel| rel.renamed_columns))
        {
            return ControlFlow::Continue(());
        }
        let mut eligible = self.relations.iter().flatten().filter(|rel| {
            let ident = |value: &str, name: &Ident| {
                self.resolver.same(value, &self.resolver.identifier(name))
            };
            match prefix {
                [] => true,
                [table] => ident(&rel.qualifier, table),
                [schema, table] => {
                    !rel.aliased
                        && ident(&rel.table.key.schema, schema)
                        && ident(&rel.table.key.name, table)
                }
                _ => false,
            }
        });
        let name = self.resolver.identifier(column);
        let column_matches = |rel: &Relation<'a>| -> Option<&'a schema_model::ColumnDefinition> {
            rel.table.columns.iter().find(|col| {
                !rel.renamed_columns
                    && (self.resolver.same(&col.name, &name)
                        || (self.resolver.snapshot.database.database_type == DatabaseType::MySql
                            && col.name.eq_ignore_ascii_case(&name)))
            })
        };
        let found = if prefix.is_empty() {
            let mut matches = eligible.filter_map(|rel| column_matches(rel).map(|col| (rel, col)));
            matches.next().filter(|_| matches.next().is_none())
        } else {
            eligible
                .next()
                .filter(|_| eligible.next().is_none())
                .and_then(|rel| column_matches(rel).map(|col| (rel, col)))
        };
        if let Some((relation, col)) = found {
            self.resolver.record(
                Kind::SqlColumn,
                Some(relation.table_key.clone()),
                col.name.clone(),
            );
        } else {
            self.resolver.partial = true;
        }
        ControlFlow::Continue(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{ColumnDefinition, DatabaseInfo, SchemaDefinition};

    fn table(schema: &str, name: &str, columns: &[&str]) -> TableDefinition {
        let mut table = TableDefinition::empty(schema, name);
        table.columns = columns
            .iter()
            .map(|name| ColumnDefinition {
                name: (*name).into(),
                ordinal_position: 1,
                formatted_type: "text".into(),
                type_schema: "pg_catalog".into(),
                type_name: "text".into(),
                nullable: true,
                default_value: None,
                identity: None,
                generated: false,
                comment: None,
            })
            .collect();
        table
    }

    fn snapshot() -> DatabaseSnapshot {
        DatabaseSnapshot::new(
            Uuid::new_v4(),
            DatabaseInfo {
                name: "fixture".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![
                    table("public", "orders", &["id", "customer_id", "Detail"]),
                    table("public", "customers", &["id"]),
                    table("public", "audit", &["id"]),
                ],
                views: vec![],
                enums: vec![],
                programs: vec![],
                dependencies: vec![],
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        )
    }

    #[test]
    fn resolves_actual_relationships_and_excludes_literals_ambiguous_columns_and_cross_statement_pairs()
     {
        let items = extract(
            r#"SELECT id, o."Detail" FROM public.orders AS o JOIN customers c ON o.customer_id = c.id WHERE o."Detail" = 'row-only';
               SELECT id FROM audit;"#,
            &snapshot(),
        );
        let pairs: Vec<_> = items
            .iter()
            .filter(|signal| signal.kind == Kind::Cooccurrence)
            .collect();
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].group.as_deref(), Some(r#"["public","customers"]"#));
        assert_eq!(pairs[0].key, r#"["public","orders"]"#);
        assert!(items.iter().any(|signal| signal.key == "Detail"));
        assert!(!items.iter().any(|signal| signal.key == "row-only"
            || (signal.key == "id" && signal.group.as_deref() == Some(r#"["public","orders"]"#))));
    }

    #[test]
    fn ignores_cte_shadows_derived_columns_and_invalid_sql() {
        let items = extract(
            "WITH orders AS (SELECT id FROM audit) SELECT orders.id, d.id, c.id FROM orders
             JOIN (SELECT id FROM audit) d ON d.id = orders.id JOIN customers c ON c.id = d.id",
            &snapshot(),
        );
        assert_eq!(items.len(), 2);
        assert!(
            items
                .iter()
                .any(|signal| signal.kind == Kind::Table
                    && signal.key == r#"["public","customers"]"#)
        );
        assert!(
            items
                .iter()
                .any(|signal| signal.kind == Kind::SqlColumn && signal.key == "id")
        );
        assert!(extract("SELECT (( FROM orders", &snapshot()).is_empty());
    }

    #[test]
    fn mysql_and_sqlite_shadow_ctes_case_insensitively_while_postgres_preserves_quotes() {
        let mut mysql = snapshot();
        mysql.database.database_type = DatabaseType::MySql;
        let items = extract(
            "WITH Orders AS (SELECT id FROM audit) SELECT orders.id FROM orders",
            &mysql,
        );
        assert!(items.is_empty());
        let backtick_items = extract(
            "WITH `Orders` AS (SELECT id FROM audit) SELECT orders.id FROM orders",
            &mysql,
        );
        assert!(backtick_items.is_empty());

        let mut sqlite = snapshot();
        sqlite.database.database_type = DatabaseType::Sqlite;
        let sqlite_items = extract(
            r#"WITH "Orders" AS (SELECT id FROM audit) SELECT orders.id FROM orders"#,
            &sqlite,
        );
        assert!(sqlite_items.is_empty());

        // PostgreSQL: quoted "Orders" CTE does NOT shadow unquoted lowercase orders table.
        let pg = snapshot();
        let pg_items = extract(
            r#"WITH "Orders" AS (SELECT id FROM audit) SELECT orders.id FROM orders"#,
            &pg,
        );
        assert!(
            pg_items
                .iter()
                .any(|signal| signal.kind == Kind::Table && signal.key == r#"["public","orders"]"#)
        );
        // Unquoted CTE folds to lowercase and shadows lowercase orders.
        let pg_unquoted = extract(
            "WITH Orders AS (SELECT id FROM audit) SELECT orders.id FROM orders",
            &pg,
        );
        assert!(pg_unquoted.is_empty());
    }

    #[test]
    fn precheck_skips_oversized_and_conditional_comment_sql() {
        assert!(should_skip_sql(&"a".repeat(MAX_SQL_BYTES + 1)));
        assert!(!should_skip_sql(&"a".repeat(MAX_SQL_BYTES)));
        assert!(should_skip_sql("SELECT /*!50001 1 */ FROM orders"));
        assert!(should_skip_sql("SELECT /*M!100301 1 */ FROM orders"));
        assert!(!should_skip_sql("SELECT id FROM orders"));
    }
}
