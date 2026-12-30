use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use cap_std::fs::Dir;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::sinks::Lossy;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder};
use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::files::{open_nested_directory, open_regular_file_nofollow};
use super::review::{Project, ReviewState, UNAVAILABLE};
use crate::text_file::MAX_TEXT;

const MAX_MATCHES: usize = 2_000;
const MAX_MATCHES_PER_FILE: usize = 200;
const MAX_SEARCH_BYTES: usize = 256 * 1024 * 1024;
const PREVIEW_CONTEXT: usize = 70;
const STREAM_BATCH_INTERVAL: Duration = Duration::from_millis(35);
const STREAM_BATCH_FILES: usize = 16;
const SEARCH_CANCELLED: &str = "codeReviewSearchCancelled";

#[derive(Default)]
pub(super) struct SearchSession {
    latest: Mutex<CancellationToken>,
    scan_lock: tokio::sync::Mutex<()>,
}

impl SearchSession {
    pub(super) fn cancel(&self) {
        if let Ok(active) = self.latest.lock() {
            active.cancel();
        }
    }

    fn start(&self) -> Result<CancellationToken, String> {
        let mut active = self.latest.lock().map_err(|_| UNAVAILABLE)?;
        active.cancel();
        *active = CancellationToken::new();
        Ok(active.clone())
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContentSearchOptions {
    #[serde(default)]
    pub(crate) case_sensitive: bool,
    #[serde(default)]
    pub(crate) whole_word: bool,
    #[serde(default)]
    pub(crate) regex: bool,
    #[serde(default)]
    pub(crate) include: String,
    #[serde(default)]
    pub(crate) exclude: String,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContentSearchResult {
    files: Vec<MatchingFile>,
    limited: bool,
    skipped: SearchSkipped,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ContentSearchStreamEvent {
    Batch {
        files: Vec<MatchingFile>,
        #[serde(rename = "totalMatches")]
        total_matches: usize,
    },
    Done {
        limited: bool,
        skipped: SearchSkipped,
        #[serde(rename = "totalMatches")]
        total_matches: usize,
        #[serde(rename = "totalFiles")]
        total_files: usize,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MatchingFile {
    path: String,
    matches: Vec<MatchingLine>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MatchingLine {
    line: usize,
    character: usize,
    before: String,
    matched: String,
    after: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    ranges: Vec<[usize; 2]>,
}

fn build_matcher(query: &str, options: &ContentSearchOptions) -> Result<RegexMatcher, String> {
    if query.trim().is_empty() || query.len() > 512 || query.contains(['\n', '\r', '\0']) {
        return Err(UNAVAILABLE.into());
    }
    let mut builder = RegexMatcherBuilder::new();
    builder
        .case_insensitive(!options.case_sensitive)
        .word(options.whole_word)
        .fixed_strings(!options.regex);
    builder.build(query).map_err(|_| {
        if options.regex {
            "codeReviewInvalidRegex".to_owned()
        } else {
            UNAVAILABLE.to_owned()
        }
    })
}

fn split_glob_patterns(raw: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut brace_depth = 0usize;
    for (idx, ch) in raw.char_indices() {
        match ch {
            '{' => brace_depth += 1,
            '}' => brace_depth = brace_depth.saturating_sub(1),
            ',' | ';' if brace_depth == 0 => {
                let piece = raw[start..idx].trim();
                if !piece.is_empty() {
                    parts.push(piece);
                }
                start = idx + ch.len_utf8();
            }
            _ => {}
        }
    }
    let tail = raw[start..].trim();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn build_glob_set(raw: &str) -> Result<Option<GlobSet>, String> {
    let patterns = split_glob_patterns(raw);
    if patterns.is_empty() {
        return Ok(None);
    }
    let mut builder = GlobSetBuilder::new();
    let mut added = false;
    for pat in patterns {
        let normalized = pat.replace('\\', "/");
        let trimmed = normalized.trim_start_matches("./").trim_start_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        let has_glob = trimmed.contains(['*', '?', '[', '{']);
        let candidates: Vec<String> = if trimmed.ends_with('/') {
            let base = trimmed.trim_end_matches('/');
            if base.is_empty() {
                continue;
            }
            vec![format!("{base}/**"), format!("**/{base}/**")]
        } else if !trimmed.contains('/') {
            if has_glob {
                vec![trimmed.to_owned(), format!("**/{trimmed}")]
            } else {
                vec![
                    format!("*{trimmed}*"),
                    format!("**/*{trimmed}*"),
                    format!("{trimmed}/**"),
                    format!("**/{trimmed}/**"),
                ]
            }
        } else if has_glob {
            vec![trimmed.to_owned(), format!("**/{trimmed}")]
        } else {
            vec![
                trimmed.to_owned(),
                format!("{trimmed}/**"),
                format!("**/{trimmed}"),
                format!("**/{trimmed}/**"),
            ]
        };
        for candidate in candidates {
            let glob = GlobBuilder::new(&candidate)
                .literal_separator(true)
                .build()
                .map_err(|_| "codeReviewInvalidGlob".to_owned())?;
            builder.add(glob);
            added = true;
        }
    }
    if !added {
        return Ok(None);
    }
    builder
        .build()
        .map(Some)
        .map_err(|_| "codeReviewInvalidGlob".to_owned())
}

fn build_matching_line(
    line_zero_based: usize,
    raw_line: &str,
    matcher: &RegexMatcher,
) -> Option<MatchingLine> {
    let without_bom = if line_zero_based == 0 {
        raw_line.strip_prefix('\u{feff}').unwrap_or(raw_line)
    } else {
        raw_line
    };
    let text = without_bom.trim_end_matches(['\r', '\n']);
    let mut spans = Vec::new();
    let _ = matcher.find_iter(text.as_bytes(), |matched| {
        if matched.start() < matched.end() {
            spans.push((matched.start(), matched.end()));
        }
        spans.len() < 32
    });
    let &(first_start, first_end) = spans.first()?;
    let before_full = &text[..first_start];
    let matched_str = &text[first_start..first_end];
    let after_full = &text[first_end..];

    let window_start = before_full
        .char_indices()
        .rev()
        .nth(PREVIEW_CONTEXT - 1)
        .map_or(0, |(index, _)| index);
    let after_clip = after_full
        .char_indices()
        .nth(PREVIEW_CONTEXT)
        .map_or(after_full.len(), |(index, _)| index);
    let window_end = first_end + after_clip;

    let has_prefix_ellipsis = window_start > 0;
    let has_suffix_ellipsis = after_clip < after_full.len();

    let before = if has_prefix_ellipsis {
        format!("…{}", &before_full[window_start..])
    } else {
        before_full.to_owned()
    };
    let after = if has_suffix_ellipsis {
        format!("{}…", &after_full[..after_clip])
    } else {
        after_full.to_owned()
    };

    let leading_trim_bytes = if has_prefix_ellipsis {
        0
    } else {
        let trimmed = before_full.trim_start();
        before_full.len() - trimmed.len()
    };
    let slice_start = window_start + leading_trim_bytes;
    let window_slice = &text[slice_start..window_end];
    let mut preview = String::with_capacity(window_slice.len() + 6);
    let prefix_chars = usize::from(has_prefix_ellipsis);
    if has_prefix_ellipsis {
        preview.push('…');
    }
    preview.push_str(window_slice);
    if has_suffix_ellipsis {
        preview.push('…');
    }

    let mut ranges = Vec::with_capacity(spans.len());
    for (s, e) in spans {
        if e <= slice_start || s >= window_end {
            continue;
        }
        let clamped_s = s.max(slice_start) - slice_start;
        let clamped_e = e.min(window_end) - slice_start;
        if clamped_s < clamped_e
            && window_slice.is_char_boundary(clamped_s)
            && window_slice.is_char_boundary(clamped_e)
        {
            let char_s = prefix_chars + window_slice[..clamped_s].chars().count();
            let char_e = char_s + window_slice[clamped_s..clamped_e].chars().count();
            ranges.push([char_s, char_e]);
        }
    }

    Some(MatchingLine {
        line: line_zero_based,
        character: before_full.encode_utf16().count(),
        before,
        matched: matched_str.to_owned(),
        after,
        preview: Some(preview),
        ranges,
    })
}

fn search_single_reader(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    reader: impl Read,
    budget: usize,
    cancellation: &CancellationToken,
) -> Option<(Vec<MatchingLine>, bool)> {
    let mut hits = Vec::new();
    let mut hit_cap = false;
    let search_res = searcher.search_reader(
        matcher,
        reader,
        Lossy(|line_number, line| {
            if cancellation.is_cancelled() {
                return Ok(false);
            }
            let zero_based = usize::try_from(line_number.saturating_sub(1)).unwrap_or(0);
            if let Some(item) = build_matching_line(zero_based, line, matcher) {
                if hits.len() >= budget {
                    hit_cap = true;
                    return Ok(false);
                }
                hits.push(item);
            }
            Ok(true)
        }),
    );
    match search_res {
        Ok(()) => Some((hits, hit_cap)),
        Err(_) => None,
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchSkipped {
    too_large: usize,
    unreadable: usize,
}

struct WorkerContext<'a> {
    root_dir: &'a Dir,
    paths: &'a [String],
    matcher: &'a RegexMatcher,
    cancellation: &'a CancellationToken,
    limited: &'a AtomicBool,
    total_matches: &'a AtomicUsize,
    total_bytes: &'a AtomicUsize,
    too_large: AtomicUsize,
    unreadable: AtomicUsize,
    next_index: &'a AtomicUsize,
}

pub(super) fn open_search_file(
    root_dir: &Dir,
    dir_cache: &mut HashMap<String, Option<Dir>>,
    relative: &str,
    limit: u64,
) -> Result<(cap_std::fs::File, u64), std::io::Error> {
    let path = Path::new(relative);
    let file_name = path
        .file_name()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))?;
    let parent_key = path
        .parent()
        .and_then(Path::to_str)
        .unwrap_or("")
        .to_owned();
    let folder = if parent_key.is_empty() {
        Some(root_dir)
    } else {
        if dir_cache.len() >= 256 && !dir_cache.contains_key(&parent_key) {
            dir_cache.clear();
        }
        dir_cache
            .entry(parent_key)
            .or_insert_with(|| open_nested_directory(root_dir, path.parent()?).ok())
            .as_ref()
    };
    let Some(folder) = folder else {
        return Err(std::io::ErrorKind::NotFound.into());
    };
    open_regular_file_nofollow(folder, Path::new(file_name), limit)
        .map(|(file, meta)| (file, meta.len()))
}

fn run_search_worker(ctx: &WorkerContext<'_>, tx: &std::sync::mpsc::Sender<MatchingFile>) {
    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .bom_sniffing(false)
        .line_number(true)
        .build();
    let mut dir_cache: HashMap<String, Option<Dir>> = HashMap::new();

    loop {
        if ctx.cancellation.is_cancelled() {
            break;
        }
        if ctx.total_matches.load(Ordering::Relaxed) >= MAX_MATCHES {
            ctx.limited.store(true, Ordering::Relaxed);
            break;
        }
        let idx = ctx.next_index.fetch_add(1, Ordering::Relaxed);
        let Some(rel_path) = ctx.paths.get(idx) else {
            break;
        };
        let (file, raw_len) =
            match open_search_file(ctx.root_dir, &mut dir_cache, rel_path, MAX_TEXT) {
                Ok(opened) => opened,
                Err(error) if error.kind() == std::io::ErrorKind::FileTooLarge => {
                    ctx.too_large.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                Err(_) => {
                    ctx.unreadable.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
            };
        let file_len = usize::try_from(raw_len).unwrap_or(usize::MAX);
        let prev_bytes = ctx.total_bytes.fetch_add(file_len, Ordering::Relaxed);
        if prev_bytes.saturating_add(file_len) > MAX_SEARCH_BYTES {
            ctx.limited.store(true, Ordering::Relaxed);
            break;
        }
        let current_matches = ctx.total_matches.load(Ordering::Relaxed);
        let remaining = MAX_MATCHES.saturating_sub(current_matches);
        if remaining == 0 {
            ctx.limited.store(true, Ordering::Relaxed);
            break;
        }
        let budget = remaining.min(MAX_MATCHES_PER_FILE);
        let Some((mut hits, hit_cap)) = search_single_reader(
            &mut searcher,
            ctx.matcher,
            file.take(raw_len),
            budget,
            ctx.cancellation,
        ) else {
            ctx.unreadable.fetch_add(1, Ordering::Relaxed);
            continue;
        };
        if hit_cap {
            ctx.limited.store(true, Ordering::Relaxed);
        }
        if hits.is_empty() {
            continue;
        }
        let prev_total = ctx.total_matches.fetch_add(hits.len(), Ordering::Relaxed);
        if prev_total >= MAX_MATCHES {
            ctx.limited.store(true, Ordering::Relaxed);
            break;
        }
        let allowed = MAX_MATCHES - prev_total;
        if hits.len() > allowed {
            hits.truncate(allowed);
            ctx.limited.store(true, Ordering::Relaxed);
        }
        if tx
            .send(MatchingFile {
                path: rel_path.clone(),
                matches: hits,
            })
            .is_err()
        {
            break;
        }
    }
}

fn run_parallel_search(
    project: &Project,
    matcher: &RegexMatcher,
    include: Option<&GlobSet>,
    exclude: Option<&GlobSet>,
    cancellation: &CancellationToken,
    mut on_file: impl FnMut(MatchingFile, usize) + Send,
) -> Result<(bool, usize, usize, SearchSkipped), String> {
    if cancellation.is_cancelled() {
        return Err(SEARCH_CANCELLED.into());
    }
    let directory = project.directory()?;
    let snapshot = project.file_index.snapshot();
    if cancellation.is_cancelled() {
        return Err(SEARCH_CANCELLED.into());
    }
    let paths: Vec<String> = snapshot
        .paths
        .into_iter()
        .filter(|path| {
            if let Some(inc) = include
                && !inc.is_match(path)
            {
                return false;
            }
            if let Some(exc) = exclude
                && exc.is_match(path)
            {
                return false;
            }
            true
        })
        .collect();

    let limited = AtomicBool::new(snapshot.limited);
    let total_matches = AtomicUsize::new(0);
    let total_bytes = AtomicUsize::new(0);
    let next_index = AtomicUsize::new(0);
    let ctx = WorkerContext {
        root_dir: &directory.dir,
        paths: &paths,
        matcher,
        cancellation,
        limited: &limited,
        total_matches: &total_matches,
        total_bytes: &total_bytes,
        too_large: AtomicUsize::new(0),
        unreadable: AtomicUsize::new(0),
        next_index: &next_index,
    };

    let workers = std::thread::available_parallelism()
        .map_or(4, |n| n.get().clamp(2, 8))
        .min(paths.len().max(1));

    let (tx, rx) = std::sync::mpsc::channel::<MatchingFile>();
    let mut total_files = 0usize;
    let mut delivered_matches = 0usize;

    std::thread::scope(|scope| {
        for _ in 0..workers {
            let tx = tx.clone();
            let ctx_ref = &ctx;
            scope.spawn(move || run_search_worker(ctx_ref, &tx));
        }
        drop(tx);

        for file in rx {
            if cancellation.is_cancelled() {
                break;
            }
            total_files += 1;
            delivered_matches += file.matches.len();
            on_file(file, delivered_matches);
        }
    });

    if cancellation.is_cancelled() {
        return Err(SEARCH_CANCELLED.into());
    }
    let skipped = SearchSkipped {
        too_large: ctx.too_large.load(Ordering::Relaxed),
        unreadable: ctx.unreadable.load(Ordering::Relaxed),
    };
    Ok((
        limited.load(Ordering::Relaxed) || skipped.too_large > 0 || skipped.unreadable > 0,
        delivered_matches,
        total_files,
        skipped,
    ))
}

#[tauri::command]
pub(crate) async fn search_code_review_content(
    project_id: Uuid,
    query: String,
    options: Option<ContentSearchOptions>,
    state: State<'_, ReviewState>,
) -> Result<ContentSearchResult, String> {
    let options = options.unwrap_or_default();
    let matcher = build_matcher(&query, &options)?;
    let include = build_glob_set(&options.include)?;
    let exclude = build_glob_set(&options.exclude)?;
    let project = state.project(project_id)?;
    let cancellation = project.search.start()?;
    let _guard = project.search.scan_lock.lock().await;
    if cancellation.is_cancelled() {
        return Err(SEARCH_CANCELLED.into());
    }
    let scan_project = project.clone();
    tokio::task::spawn_blocking(move || {
        let mut files = Vec::new();
        let (limited, _, _, skipped) = run_parallel_search(
            &scan_project,
            &matcher,
            include.as_ref(),
            exclude.as_ref(),
            &cancellation,
            |file, _| files.push(file),
        )?;
        files.sort_by(|left, right| left.path.cmp(&right.path));
        Ok(ContentSearchResult {
            files,
            limited,
            skipped,
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn stream_code_review_search(
    project_id: Uuid,
    query: String,
    options: Option<ContentSearchOptions>,
    on_event: Channel<ContentSearchStreamEvent>,
    state: State<'_, ReviewState>,
) -> Result<(), String> {
    let options = options.unwrap_or_default();
    let matcher = build_matcher(&query, &options)?;
    let include = build_glob_set(&options.include)?;
    let exclude = build_glob_set(&options.exclude)?;
    let project = state.project(project_id)?;
    let cancellation = project.search.start()?;
    let _guard = project.search.scan_lock.lock().await;
    if cancellation.is_cancelled() {
        return Err(SEARCH_CANCELLED.into());
    }
    let scan_project = project.clone();
    tokio::task::spawn_blocking(move || {
        let mut buffered = Vec::new();
        let mut last_flush = Instant::now();
        let (limited, total_matches, total_files, skipped) = run_parallel_search(
            &scan_project,
            &matcher,
            include.as_ref(),
            exclude.as_ref(),
            &cancellation,
            |file, delivered_matches| {
                buffered.push(file);
                if buffered.len() >= STREAM_BATCH_FILES
                    || last_flush.elapsed() >= STREAM_BATCH_INTERVAL
                {
                    let batch = std::mem::take(&mut buffered);
                    last_flush = Instant::now();
                    let _ = on_event.send(ContentSearchStreamEvent::Batch {
                        files: batch,
                        total_matches: delivered_matches,
                    });
                }
            },
        )?;
        if !buffered.is_empty() {
            let _ = on_event.send(ContentSearchStreamEvent::Batch {
                files: buffered,
                total_matches,
            });
        }
        let _ = on_event.send(ContentSearchStreamEvent::Done {
            limited,
            skipped,
            total_matches,
            total_files,
        });
        Ok(())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn matches_literal_text_and_multiple_ranges_with_utf16_columns() {
        let matcher = build_matcher("load.état(", &ContentSearchOptions::default()).unwrap();
        let hit = build_matching_line(0, "\u{feff}😀 LOAD.ÉTAT(1) and load.état(2)\r\n", &matcher)
            .unwrap();
        assert_eq!((hit.line, hit.character), (0, 3));
        assert_eq!(hit.matched, "LOAD.ÉTAT(");
        assert_eq!(hit.ranges.len(), 2);
        let preview = hit.preview.as_deref().unwrap();
        let chars: Vec<char> = preview.chars().collect();
        let first: String = chars[hit.ranges[0][0]..hit.ranges[0][1]].iter().collect();
        let second: String = chars[hit.ranges[1][0]..hit.ranges[1][1]].iter().collect();
        assert_eq!(first, "LOAD.ÉTAT(");
        assert_eq!(second, "load.état(");
    }

    #[test]
    fn supports_brace_globs_and_literal_path_separators() {
        let set = build_glob_set("*.{ts,tsx}, /src/*.rs").unwrap().unwrap();
        assert!(set.is_match("app.ts"));
        assert!(set.is_match("nested/Component.tsx"));
        assert!(set.is_match("src/main.rs"));
        assert!(!set.is_match("src/nested/deep.rs"));
        assert!(!set.is_match("readme.md"));
    }

    #[test]
    fn searches_parallel_with_case_whole_word_regex_and_globs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let _repo = git2::Repository::init(root).unwrap();
        fs::write(root.join(".gitignore"), "cache/\n").unwrap();
        fs::create_dir_all(root.join("cache")).unwrap();
        fs::write(root.join("cache/ignored.ts"), "READ ignored").unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/guide.md"), "READ README read\n").unwrap();
        fs::write(root.join("app.ts"), "const readValue = READ;\n").unwrap();
        fs::write(root.join("binary.bin"), b"\0READ binary").unwrap();

        let project = Project::open(root.to_owned()).unwrap();
        let opts = ContentSearchOptions {
            case_sensitive: true,
            whole_word: true,
            regex: false,
            include: "*.md".to_owned(),
            exclude: String::new(),
        };
        let matcher = build_matcher("READ", &opts).unwrap();
        let include = build_glob_set(&opts.include).unwrap();
        let mut files = Vec::new();
        let (limited, total_matches, _, _) = run_parallel_search(
            &project,
            &matcher,
            include.as_ref(),
            None,
            &CancellationToken::new(),
            |file, _| files.push(file),
        )
        .unwrap();
        assert!(!limited);
        assert_eq!(total_matches, 1);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "docs/guide.md");
        assert_eq!(files[0].matches[0].ranges.len(), 1);

        let rx_opts = ContentSearchOptions {
            case_sensitive: false,
            whole_word: false,
            regex: true,
            include: String::new(),
            exclude: "docs/".to_owned(),
        };
        let rx_matcher = build_matcher(r"read\w+", &rx_opts).unwrap();
        let exclude = build_glob_set(&rx_opts.exclude).unwrap();
        let mut rx_files = Vec::new();
        let (_, _, _, _) = run_parallel_search(
            &project,
            &rx_matcher,
            None,
            exclude.as_ref(),
            &CancellationToken::new(),
            |file, _| rx_files.push(file),
        )
        .unwrap();
        assert_eq!(rx_files.len(), 1);
        assert_eq!(rx_files[0].path, "app.ts");
    }

    #[test]
    fn searches_large_sources_but_reports_files_over_the_read_limit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut text = "x\n".repeat(usize::try_from(MAX_TEXT / 2 - 4).unwrap());
        text.push_str("needle!\n");
        fs::write(root.join("large.ts"), &text).unwrap();
        text.push('x');
        fs::write(root.join("over.ts"), &text).unwrap();
        let project = Project::open(root.to_owned()).unwrap();
        let matcher = build_matcher("needle", &ContentSearchOptions::default()).unwrap();
        let (limited, hits, files, skipped) = run_parallel_search(
            &project,
            &matcher,
            None,
            None,
            &CancellationToken::new(),
            |file, _| assert_eq!(file.path, "large.ts"),
        )
        .unwrap();
        assert!(limited);
        assert_eq!(
            (hits, files, skipped.too_large, skipped.unreadable),
            (1, 1, 1, 0)
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_files_during_search() {
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "needle_secret").unwrap();
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("inside.txt"), "needle_inside").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            temp.path().join("link.txt"),
        )
        .unwrap();

        let project = Project::open(temp.path().to_owned()).unwrap();
        let matcher = build_matcher("needle", &ContentSearchOptions::default()).unwrap();
        let mut files = Vec::new();
        let (_, _, _, _) = run_parallel_search(
            &project,
            &matcher,
            None,
            None,
            &CancellationToken::new(),
            |file, _| files.push(file),
        )
        .unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "inside.txt");
    }

    #[test]
    fn rejects_invalid_regex_with_specific_error_code() {
        let err = build_matcher(
            "[unclosed",
            &ContentSearchOptions {
                regex: true,
                ..ContentSearchOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(err, "codeReviewInvalidRegex");
    }

    #[test]
    fn cancels_superseded_searches_with_cancelled_code() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("script.js"), "foobar\n".repeat(10)).unwrap();
        let project = Project::open(temp.path().to_owned()).unwrap();
        let previous = project.search.start().unwrap();
        let current = project.search.start().unwrap();
        let matcher = build_matcher("foobar", &ContentSearchOptions::default()).unwrap();
        assert_eq!(
            run_parallel_search(&project, &matcher, None, None, &previous, |_, _| {}).unwrap_err(),
            SEARCH_CANCELLED
        );
        let mut found = Vec::new();
        let (limited, _, _, _) =
            run_parallel_search(&project, &matcher, None, None, &current, |f, _| {
                found.push(f);
            })
            .unwrap();
        assert!(!limited);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].matches.len(), 10);
    }
}
