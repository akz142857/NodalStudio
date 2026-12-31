use chrono::Utc;
use schema_model::*;
use snapshot_store::{LocalSnapshotStore, change_review::*};
use uuid::Uuid;
fn fixture(source: Uuid, changed: bool) -> DatabaseSnapshot {
    let mut table = TableDefinition::empty("app", "payments");
    table.columns.push(ColumnDefinition {
        name: "order_id".into(),
        ordinal_position: 1,
        formatted_type: "bigint".into(),
        type_schema: "pg_catalog".into(),
        type_name: "int8".into(),
        nullable: changed,
        default_value: None,
        identity: None,
        generated: false,
        comment: None,
    });
    let mut snapshot = DatabaseSnapshot::new(
        source,
        DatabaseInfo {
            name: "review_fixture".into(),
            database_type: DatabaseType::PostgreSql,
            version: "17".into(),
        },
        vec![SchemaDefinition {
            name: "app".into(),
            tables: vec![table],
            views: vec![],
            enums: vec![],
            programs: vec![],
            dependencies: vec![],
            sequences: Vec::new(),
            custom_types: Vec::new(),
            extensions: Vec::new(),
        }],
    );
    snapshot.canonicalize().unwrap();
    snapshot
}
fn request(
    w: &ReviewWorkspace,
    action: &str,
    item: Option<&ReviewItem>,
    text: &str,
) -> ReviewRequest {
    ReviewRequest {
        source_id: w.source_id,
        revision: w.revision.clone(),
        prepared_at: Utc::now().to_rfc3339(),
        operation_id: Uuid::new_v4(),
        action: action.into(),
        item_key: item.map(|i| i.key.clone()),
        item_keys: vec![],
        text: Some(text.into()),
    }
}
async fn action(
    store: &LocalSnapshotStore,
    w: &ReviewWorkspace,
    verb: &str,
    item: Option<&ReviewItem>,
    text: &str,
) -> ReviewWorkspace {
    store
        .apply_change_review(&request(w, verb, item, text))
        .await
        .unwrap()
}
fn main() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(run());
}
async fn run() {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let source = Uuid::new_v4();
    for val in ["0", "1", "2"] {
        let mut s = fixture(source, false);
        s.schemas[0].tables[0].columns[0].default_value = Some(val.into());
        s.canonicalize().unwrap();
        store.save_captured_snapshot(&s).await.unwrap();
        let w = store.change_review(source).await.unwrap();
        println!(
            "default={val}, target={}, round={:?}, review_items={:?}",
            w.target, w.round_id, w.items
        );
        match val {
            "0" => {
                action(&store, &w, "start", None, "").await;
            }
            "1" => {
                action(&store, &w, "seen", Some(&w.items[0]), "").await;
            }
            _ => {
                let w = match store
                    .apply_change_review(&request(&w, "complete", None, ""))
                    .await
                {
                    Ok(result) => result,
                    Err(err) => {
                        println!("Completion rejected: {err}");
                        continue;
                    }
                };
                println!(
                    "Completed={}; baseline={:?} target={}",
                    w.completed, w.baseline, w.target
                );
            }
        }
    }
    let a = fixture(source, false);
    let mut b = fixture(source, false);
    b.schemas[0].sequences.push(SequenceDefinition {
        key: ObjectKey::new(ObjectKind::Sequence, "app", "newseq"),
        data_type: "bigint".into(),
        start_value: 1,
        min_value: 1,
        max_value: i64::MAX,
        increment_by: 1,
        cycle: false,
        cache_size: 1,
        owned_by: None,
        owner: None,
        comment: None,
    });
    b.canonicalize().unwrap();
    println!(
        "adding sequence: fingerprint changed={}, diff={:?}",
        a.fingerprint != b.fingerprint,
        schema_diff::diff_snapshots(&a, &b).operations
    );
    let mut c = fixture(source, false);
    c.schemas[0].extensions.push(ExtensionDefinition {
        key: ObjectKey::new(ObjectKind::Extension, "app", "extension"),
        version: "1".into(),
        relocatable: true,
        installed_schema: None,
        comment: None,
    });
    c.canonicalize().unwrap();
    println!(
        "adding extension: fingerprint changed={}, diff={:?}",
        a.fingerprint != c.fingerprint,
        schema_diff::diff_snapshots(&a, &c).operations
    );
    let mut d = fixture(source, false);
    d.schemas[0].custom_types.push(CustomTypeDefinition {
        key: ObjectKey::new(ObjectKind::CustomType, "app", "price"),
        type_kind: "domain".into(),
        definition: Some("CREATE DOMAIN app.price AS integer CHECK (value > 0)".into()),
        owner: None,
        comment: None,
    });
    d.canonicalize().unwrap();
    println!(
        "adding domain: fingerprint changed={}, diff={:?}",
        a.fingerprint != d.fingerprint,
        schema_diff::diff_snapshots(&a, &d).operations
    );
}
