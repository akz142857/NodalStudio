//! Bounded, sorted directory snapshots. A window can cross any number of open folders.
use super::{Value, files, json};
use crate::code_view::files::compare_file_names;
use cap_std::fs::Dir;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;

const PAGE: usize = 128;
const SELECTION_PAGE: usize = 4096;
const MAX_EXPANDED: usize = 256;
const MAX_COMPACT_DEPTH: usize = 16;

#[derive(Clone, Copy, Default)]
pub(super) struct Page {
    pub offset: usize,
    pub selection_end: Option<usize>,
    pub unwatched: bool,
}

#[derive(Default)]
pub(super) struct Tree {
    revision: u64,
    options: files::ListOptions,
    dirs: HashMap<String, Arc<Vec<files::Entry>>>,
    entries: usize,
    bytes: usize,
}

struct Window<'a> {
    offset: usize,
    limit: usize,
    paths_only: bool,
    fingerprint: Option<DefaultHasher>,
    rows: Vec<Value>,
    total: usize,
    focus: &'a str,
    position: Option<usize>,
    expanded: HashSet<&'a str>,
    children: HashMap<&'a str, Vec<&'a str>>,
}

impl Window<'_> {
    // Each segment is a half-open interval. Skip all rows outside the viewport.
    fn append(&mut self, segment: &[files::Entry]) {
        if let Some(hasher) = &mut self.fingerprint {
            for entry in segment {
                entry.path.hash(hasher);
                entry.folder.hash(hasher);
            }
        }
        let start = self.offset.saturating_sub(self.total).min(segment.len());
        let take = (self.limit - self.rows.len()).min(segment.len() - start);
        for entry in &segment[start..start + take] {
            self.rows.push(if self.paths_only {
                Value::String(entry.path.clone())
            } else {
                json!(entry)
            });
        }
        self.total += segment.len();
    }
}

impl Tree {
    pub(super) fn page(
        &mut self,
        dir: &Dir,
        revision: u64,
        page: Page,
        expanded: &[String],
        focus: &str,
        options: files::ListOptions,
    ) -> Result<Value, String> {
        let Page {
            offset,
            selection_end,
            unwatched,
        } = page;
        if expanded.len() > MAX_EXPANDED
            || offset > files::MAX_ENTRIES
            || selection_end.is_some_and(|end| end <= offset || end > files::MAX_ENTRIES)
        {
            return Err("treeLimit".into());
        }
        if unwatched || revision != self.revision || options != self.options {
            *self = Self {
                revision,
                options,
                ..Default::default()
            };
        }
        let mut window = Window {
            offset,
            limit: selection_end.map_or(PAGE, |end| SELECTION_PAGE.min(end - offset)),
            paths_only: selection_end.is_some(),
            // Without a watcher even a rename can change row identities while
            // preserving the revision counter and total. Compare the ordered view.
            fingerprint: unwatched.then(DefaultHasher::new),
            focus,
            position: None,
            rows: vec![],
            total: 0,
            expanded: HashSet::new(),
            children: HashMap::new(),
        };
        for path in expanded {
            files::valid(path)?;
            window.expanded.insert(path.as_str());
            window
                .children
                .entry(path.rsplit_once('/').map_or("", |v| v.0))
                .or_default()
                .push(path);
        }
        self.walk(dir, "", 0, &mut window)?;
        let mut result = json!({
            "total":window.total, "entries":[], "position":window.position,
            "revision":revision, "snapshot":window.fingerprint.map(|h| h.finish().to_string()),
        });
        let field = if window.paths_only {
            "paths"
        } else {
            "entries"
        };
        result[field] = Value::Array(window.rows);
        Ok(result)
    }

    fn load_dir(&mut self, dir: &Dir, path: &str) -> Result<Arc<Vec<files::Entry>>, String> {
        if let Some(found) = self.dirs.get(path) {
            return Ok(found.clone());
        }
        let entries = Arc::new(files::list_with_options(dir, path, self.options, &|| {
            false
        })?);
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
        Ok(entries)
    }

    fn compact_entry(&mut self, dir: &Dir, entry: &files::Entry) -> Result<files::Entry, String> {
        if !self.options.compact_folders || !entry.folder {
            return Ok(entry.clone());
        }
        let mut current = entry.path.clone();
        let first_leaf = entry
            .path
            .rsplit_once('/')
            .map_or(entry.path.as_str(), |(_, n)| n);
        let mut segments = vec![first_leaf.to_owned()];
        for _ in 0..MAX_COMPACT_DEPTH {
            let children = self.load_dir(dir, &current)?;
            let [only] = children.as_slice() else {
                break;
            };
            if !only.folder {
                break;
            }
            let leaf = only
                .path
                .rsplit_once('/')
                .map_or(only.path.as_str(), |(_, n)| n);
            segments.push(leaf.to_owned());
            current.clone_from(&only.path);
        }
        if segments.len() <= 1 {
            return Ok(entry.clone());
        }
        let mut compacted = entry.clone();
        compacted.path = current;
        compacted.compact_segments = Some(segments);
        Ok(compacted)
    }

    fn walk(
        &mut self,
        dir: &Dir,
        path: &str,
        depth: usize,
        window: &mut Window<'_>,
    ) -> Result<(), String> {
        let entries = self.load_dir(dir, path)?;
        if window.total + entries.len() > files::MAX_ENTRIES {
            return Err("large".into());
        }

        if self.options.compact_folders {
            let focus = window.focus;
            for entry in entries.iter() {
                let mut display = self.compact_entry(dir, entry)?;
                display.depth = Some(depth);
                let matches_focus = !focus.is_empty()
                    && (display.path == focus
                        || (display.compact_segments.is_some()
                            && focus.starts_with(&entry.path)
                            && (focus == entry.path
                                || (focus.as_bytes().get(entry.path.len()) == Some(&b'/')
                                    && display.path.starts_with(focus)
                                    && display.path.as_bytes().get(focus.len()) == Some(&b'/')))));
                if matches_focus {
                    window.position = Some(window.total);
                }
                window.append(std::slice::from_ref(&display));
                if display.folder && window.expanded.contains(display.path.as_str()) {
                    self.walk(dir, &display.path, depth + 1, window)?;
                }
            }
            if window.total > files::MAX_ENTRIES {
                return Err("large".into());
            }
            return Ok(());
        }

        // Non-compact fast path: preserve O(log N) binary search for Name order
        // and slice appends so 200k-entry directories stay bounded and instant.
        let use_binary = self.options.sort_order == files::SortOrder::Name;
        let locate = |name: &str, file: bool| {
            if use_binary {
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
            } else {
                entries
                    .iter()
                    .position(|entry| entry.folder != file && entry.path == name)
            }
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
                self.walk(dir, &entries[i].path, depth + 1, window)?;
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

    fn default_opts() -> files::ListOptions {
        files::ListOptions {
            show_hidden: true,
            compact_folders: false,
            sort_order: files::SortOrder::Name,
        }
    }

    #[test]
    fn toggles_hidden_files_and_expands_nested_docs_without_exposing_internal_paths() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.write("visible.md", "public").unwrap();
        dir.write(".hidden.md", "private").unwrap();
        dir.create_dir_all(".notes/.archive").unwrap();
        dir.write(".notes/.archive/intro.md", "nested").unwrap();
        dir.write(".notes/.nodal-doc-tmp.md", "temporary").unwrap();
        dir.create_dir_all(".notes/.GiT").unwrap();
        dir.write(".notes/.GiT/config.md", "git").unwrap();
        dir.create_dir_all(".NODAL-doc-copy-tmp").unwrap();
        dir.write(".NODAL-doc-copy-tmp/item.md", "temporary")
            .unwrap();
        let mut tree = Tree::default();
        let expanded = [".notes".to_owned(), ".notes/.archive".to_owned()];
        let focus = ".notes/.archive/intro.md";
        for show_hidden in [false, true, false] {
            let options = files::ListOptions {
                show_hidden,
                ..default_opts()
            };
            let page = tree
                .page(&dir, 1, Page::default(), &expanded, focus, options)
                .unwrap();
            let paths: Vec<_> = page["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["path"].as_str().unwrap())
                .collect();
            if show_hidden {
                assert_eq!(
                    paths,
                    [
                        ".notes",
                        ".notes/.archive",
                        focus,
                        ".hidden.md",
                        "visible.md"
                    ]
                );
                assert_eq!(page["position"], 2);
                assert_eq!(files::read(&dir, ".hidden.md").unwrap().text, "private");
                let document = files::read(&dir, focus).unwrap();
                assert_eq!(document.text, "nested");
                files::save(&dir, focus, "edited", Some(&document.version)).unwrap();
                assert_eq!(files::read(&dir, focus).unwrap().text, "edited");
            } else {
                assert_eq!(paths, ["visible.md"]);
                assert!(page["position"].is_null());
            }
        }
        for forbidden in [
            ".notes/.nodal-doc-tmp.md",
            ".NODAL-doc-copy-tmp/item.md",
            ".notes/.GiT/config.md",
            ".notes/../visible.md",
            ".notes/./intro.md",
            ".notes/NUL.txt",
        ] {
            assert!(files::read(&dir, forbidden).is_err());
            assert!(files::preview_text(&dir, forbidden).is_err());
            assert!(files::save(&dir, forbidden, "new", None).is_err());
            assert!(
                tree.page(
                    &dir,
                    1,
                    Page::default(),
                    &[forbidden.to_owned()],
                    "",
                    default_opts()
                )
                .is_err()
            );
        }
    }

    #[test]
    fn selection_paths_match_the_full_order_and_detect_same_size_unwatched_renames() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir_all(".notes/nested").unwrap();
        let mut expected = vec![".notes/nested".to_owned()];
        for name in (0..148).map(|index| format!(".notes/nested/note{index}.md")) {
            dir.write(&name, "text").unwrap();
            expected.push(name);
        }
        dir.write("last.txt", "").unwrap();
        expected.push("last.txt".to_owned());
        let options = files::ListOptions {
            show_hidden: true,
            compact_folders: true,
            sort_order: files::SortOrder::Type,
        };
        let mut tree = Tree::default();
        let expanded = [".notes/nested".to_owned()];
        let mut select = |offset, selection_end| {
            tree.page(
                &dir,
                7,
                Page {
                    offset,
                    selection_end,
                    unwatched: true,
                },
                &expanded,
                "",
                options,
            )
            .unwrap()
        };
        let first = select(0, None);
        assert_eq!(first["entries"].as_array().unwrap().len(), PAGE);
        let all = select(0, Some(150));
        assert_eq!(all["revision"], 7);
        assert_eq!(all["snapshot"], first["snapshot"]);
        assert_eq!(all["total"], 150);
        assert_eq!(all["entries"], json!([]));
        assert_eq!(all["paths"], json!(expected));
        assert_eq!(select(12, Some(149))["paths"], json!(expected[12..149]));
        dir.rename("last.txt", &dir, "renamed.txt").unwrap();
        let changed = select(0, Some(150));
        assert_eq!(changed["total"], first["total"]);
        assert_ne!(changed["snapshot"], first["snapshot"]);
    }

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
            let value = tree
                .page(&dir, 1, Page::default(), &expanded, name, default_opts())
                .unwrap();
            assert_eq!(value["position"], index);
        }
        for offset in 0..=expected.len() {
            let value = tree
                .page(
                    &dir,
                    1,
                    Page {
                        offset,
                        ..Page::default()
                    },
                    &expanded,
                    "A/inner/139.md",
                    default_opts(),
                )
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
        assert!(
            tree.page(
                &dir,
                1,
                Page::default(),
                &["../no".into()],
                "",
                default_opts()
            )
            .is_err()
        );
        dir.write("new.md", "").unwrap();
        assert_eq!(
            tree.page(&dir, 2, Page::default(), &[], "", default_opts())
                .unwrap()["total"],
            4
        );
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
            .page(
                &dir,
                1,
                Page::default(),
                &expanded,
                "migration/V10__lock.sql",
                default_opts(),
            )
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

    #[test]
    fn compacts_single_child_folders_filters_hidden_and_sorts_by_type() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir_all("guides/2026/q4").unwrap();
        dir.write("guides/2026/q4/spec.md", "hi").unwrap();
        dir.write("guides/2026/q4/diagram.png", "png").unwrap();
        dir.write(".hidden.md", "secret").unwrap();
        let mut tree = Tree::default();
        let opts = files::ListOptions {
            show_hidden: false,
            compact_folders: true,
            sort_order: files::SortOrder::Type,
        };
        let expanded = vec!["guides/2026/q4".to_string()];
        let page = tree
            .page(
                &dir,
                1,
                Page::default(),
                &expanded,
                "guides/2026/q4/spec.md",
                opts,
            )
            .unwrap();
        let entries = page["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["path"], "guides/2026/q4");
        assert_eq!(
            entries[0]["compactSegments"],
            json!(["guides", "2026", "q4"])
        );
        assert_eq!(entries[0]["depth"], 0);
        assert_eq!(entries[1]["path"], "guides/2026/q4/spec.md");
        assert_eq!(entries[1]["depth"], 1);
        assert_eq!(entries[2]["path"], "guides/2026/q4/diagram.png");
        assert_eq!(page["position"], 1);
    }
}
