//! Bounded, sorted directory snapshots. A window can cross any number of open folders.
use super::{Value, files, json};
use crate::code_view::files::compare_file_names;
use cap_std::fs::Dir;
use std::collections::HashMap;
use std::sync::Arc;

const PAGE: usize = 128;
const MAX_EXPANDED: usize = 256;
#[derive(Default)]
pub(super) struct Tree {
    revision: u64,
    dirs: HashMap<String, Arc<Vec<files::Entry>>>,
    entries: usize,
    bytes: usize,
}
struct Window<'a> {
    offset: usize,
    rows: Vec<Value>,
    total: usize,
    focus: &'a str,
    position: Option<usize>,
    children: HashMap<&'a str, Vec<&'a str>>,
}

impl Window<'_> {
    // Each segment is a half-open interval. Skip all rows outside the viewport.
    fn append(&mut self, segment: &[files::Entry]) {
        let start = self.offset.saturating_sub(self.total).min(segment.len());
        let take = (PAGE - self.rows.len()).min(segment.len() - start);
        self.rows
            .extend(segment[start..start + take].iter().map(|e| json!(e)));
        self.total += segment.len();
    }
}
impl Tree {
    pub(super) fn page(
        &mut self,
        dir: &Dir,
        revision: u64,
        offset: usize,
        expanded: &[String],
        focus: &str,
    ) -> Result<Value, String> {
        if expanded.len() > MAX_EXPANDED || offset > files::MAX_ENTRIES {
            return Err("treeLimit".into());
        }
        if revision != self.revision {
            *self = Self {
                revision,
                ..Default::default()
            };
        }
        let mut window = Window {
            offset,
            focus,
            position: None,
            rows: vec![],
            total: 0,
            children: HashMap::new(),
        };
        for path in expanded {
            files::valid(path)?;
            window
                .children
                .entry(path.rsplit_once('/').map_or("", |v| v.0))
                .or_default()
                .push(path);
        }
        self.walk(dir, "", &mut window)?;
        Ok(json!({"total":window.total,"entries":window.rows,"position":window.position}))
    }
    fn walk(&mut self, dir: &Dir, path: &str, window: &mut Window<'_>) -> Result<(), String> {
        let entries = if let Some(found) = self.dirs.get(path) {
            found.clone()
        } else {
            let entries = Arc::new(files::list(dir, path)?);
            let bytes: usize = entries.iter().map(|e| e.path.len()).sum();
            if self.entries + entries.len() > files::MAX_ENTRIES
                || self.bytes + bytes > files::MAX_PATH_BYTES
                || self.dirs.len() >= 512
            {
                self.dirs.clear();
                self.entries = 0;
                self.bytes = 0;
            }
            self.entries += entries.len();
            self.bytes += bytes;
            self.dirs.insert(path.to_owned(), entries.clone());
            entries
        };
        if window.total + entries.len() > files::MAX_ENTRIES {
            return Err("large".into());
        }
        // Folder breadcrumbs and file selections both use the same sorted snapshot.
        // Resolve the local index once, then count only expanded siblings before it.
        let locate = |name: &str, file: bool| {
            let target_leaf = name.rsplit_once('/').map_or(name, |(_, leaf)| leaf);
            entries
                .binary_search_by(|entry| {
                    let entry_leaf = entry
                        .path
                        .rsplit_once('/')
                        .map_or(entry.path.as_str(), |(_, leaf)| leaf);
                    (!entry.folder)
                        .cmp(&file)
                        .then_with(|| compare_file_names(entry_leaf, target_leaf))
                })
                .ok()
        };
        let focus = window.focus;
        let local = if !focus.is_empty() && focus.rsplit_once('/').map_or("", |pair| pair.0) == path
        {
            locate(focus, true).or_else(|| locate(focus, false))
        } else {
            None
        };
        let mut start = 0;
        if let Some(children) = window.children.remove(path) {
            let mut positions: Vec<_> = children
                .into_iter()
                .filter_map(|child| locate(child, false))
                .collect();
            positions.sort_unstable();
            positions.dedup();
            for i in positions {
                if let Some(index) = local.filter(|index| (start..=i).contains(index)) {
                    window.position = Some(window.total + index - start);
                }
                window.append(&entries[start..=i]);
                self.walk(dir, &entries[i].path, window)?;
                start = i + 1;
            }
        }
        if let Some(index) = local.filter(|index| *index >= start) {
            window.position = Some(window.total + index - start);
        }
        window.append(&entries[start..]);
        if window.total > files::MAX_ENTRIES {
            return Err("large".into());
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_window_matches_the_preorder_including_repeated_expansion() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir_all("A/inner").unwrap();
        dir.create_dir("a-z").unwrap();
        let mut expected = vec!["A".to_string(), "A/inner".to_string()];
        for i in 0..140 {
            let path = format!("A/inner/{i:03}.md");
            dir.write(&path, "").unwrap();
            expected.push(path);
        }
        expected.push("a-z".to_string());
        dir.write("last.md", "").unwrap();
        expected.push("last.md".to_string());
        let mut tree = Tree::default();
        let expanded = ["A/inner".into(), "A".into(), "A".into()];
        for (index, name) in expected.iter().enumerate() {
            let value = tree.page(&dir, 1, 0, &expanded, name).unwrap();
            assert_eq!(value["position"], index);
        }
        for offset in 0..=expected.len() {
            let value = tree
                .page(&dir, 1, offset, &expanded, "A/inner/139.md")
                .unwrap();
            assert_eq!(value["position"], 141);
            assert_eq!(value["total"], expected.len());
            let actual: Vec<_> = value["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["path"].as_str().unwrap())
                .collect();
            assert_eq!(actual, expected[offset..expected.len().min(offset + PAGE)]);
        }
        assert!(tree.page(&dir, 1, 0, &["../no".into()], "").is_err());
        dir.write("new.md", "").unwrap();
        assert_eq!(tree.page(&dir, 2, 0, &[], "").unwrap()["total"], 4);
    }

    #[test]
    fn sorts_docs_entries_in_vscode_natural_order_and_locates_focus() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir("migration").unwrap();
        for name in [
            "migration/V100__admin.sql",
            "migration/V10__lock.sql",
            "migration/V2__drop.sql",
            "migration/V1__init.sql",
            "migration/V10__create.sql",
        ] {
            dir.write(name, "").unwrap();
        }
        let mut tree = Tree::default();
        let expanded = vec!["migration".to_string()];
        let page = tree
            .page(&dir, 1, 0, &expanded, "migration/V10__lock.sql")
            .unwrap();
        let actual: Vec<_> = page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["path"].as_str().unwrap())
            .collect();
        assert_eq!(
            actual,
            vec![
                "migration",
                "migration/V1__init.sql",
                "migration/V2__drop.sql",
                "migration/V10__create.sql",
                "migration/V10__lock.sql",
                "migration/V100__admin.sql",
            ]
        );
        assert_eq!(page["position"], 4);
    }
}
