use super::{Repository, Uuid, Value, Workspace, files, json};
use cap_std::fs::Dir;

fn scan(dir: &Dir, term: &str, by_name: bool, cancelled: impl Fn() -> bool) -> Value {
    let mut pending = vec![String::new()];
    let query = term.to_lowercase();
    let mut hits = vec![];
    let mut partial = false;
    let mut seen = 0;
    'scan: while let Some(path) = pending.pop() {
        if cancelled() {
            return Value::Null;
        }
        let Ok(entries) = files::list(dir, &path) else {
            partial = true;
            continue;
        };
        for entry in entries {
            if cancelled() {
                return Value::Null;
            }
            seen += 1;
            if seen > 25000 || hits.len() >= 250 {
                partial = true;
                break 'scan;
            }
            if entry.folder {
                pending.push(entry.path);
                continue;
            }
            if by_name {
                if entry.path.to_lowercase().contains(&query) {
                    hits.push(json!({"path":entry.path}));
                }
            } else if files::is_text(&entry.path) {
                let Ok(doc) = files::read(dir, &entry.path) else {
                    partial = true;
                    continue;
                };
                for (index, line) in doc.text.lines().enumerate() {
                    let lower = line.to_lowercase();
                    if let Some(at) = lower.find(&query) {
                        let start = lower[..at].chars().count().saturating_sub(40);
                        hits.push(json!({"path":entry.path,"line":index+1,"snippet":line.chars().skip(start).take(130).collect::<String>()}));
                        if hits.len() >= 250 {
                            partial = true;
                            break 'scan;
                        }
                    }
                }
            }
        }
    }
    json!({"hits":hits,"partial":partial})
}
#[tauri::command]
pub(crate) async fn docs_search(
    state: tauri::State<'_, Workspace>,
    id: Uuid,
    request: Uuid,
    term: Option<String>,
    by_name: bool,
) -> Result<Value, String> {
    let (grant, active) = {
        let slot = state.current.lock().map_err(|_| "access")?;
        let session = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        let mut active = session.search.lock().map_err(|_| "access")?;
        if term.is_none() {
            if *active == Some(request) {
                *active = None;
            }
            return Ok(Value::Null);
        }
        *active = Some(request);
        (session.grant.clone(), session.search.clone())
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (repo, _) =
            Repository::open_directory(&grant.path, Some(&grant.identity)).map_err(|_| "access")?;
        Ok(scan(&repo.dir, &term.unwrap_or_default(), by_name, || {
            active.lock().map_or(true, |v| *v != Some(request))
        }))
    })
    .await
    .map_err(|_| "access")?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_thousand_markdown_files() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        for index in 0..1000 {
            dir.write(
                format!("note-{index}.md"),
                format!("# 产品笔记 {index}\nOverview\n退款规则 {index}"),
            )
            .unwrap();
        }
        let start = std::time::Instant::now();
        let result = scan(&dir, "退款规则 998", false, || false);
        eprintln!("Docs scan 1000 files {:?}", start.elapsed());
        assert_eq!(result["hits"][0]["path"], "note-998.md");
        assert_eq!(result["hits"][0]["line"], 3);
        assert_eq!(result["partial"], false);
        assert_eq!(scan(&dir, "overview", false, || false)["partial"], true);
    }

    #[test]
    fn search_chinese_and_cancel() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir(".git").unwrap();
        dir.write(".git/private.md", "退款").unwrap();
        dir.write("test.md", "a\n申请退款").unwrap();
        let result = scan(&dir, "退款", false, || false);
        assert_eq!(result["hits"].as_array().unwrap().len(), 1);
        assert_eq!(result["hits"][0]["line"], 2);
        assert!(scan(&dir, "test", true, || true).is_null());
    }
}
