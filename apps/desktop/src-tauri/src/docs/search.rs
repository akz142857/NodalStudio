//! Per-grant, in-memory trigram filters. A filter hit is never a result: verify the
//! literal against the scoped file before returning any text to the renderer.
use super::cache::{Cache, Item, Signature};
use super::snapshot::{PAGE, Snapshot};
use super::{Repository, Uuid, Value, Workspace, files, json};
use cap_std::fs::Dir;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
const LIMIT: usize = 250;
const MAX_CHANGES: usize = 512;
// Catalog::collect enforces MAX_ENTRIES before inserting a path.
const _: () = assert!(files::MAX_ENTRIES < u32::MAX as usize);
fn doc_id(index: usize) -> u32 {
    u32::try_from(index).expect("bounded document id")
}

pub(super) fn grams<const BITS: usize>(text: &str) -> impl Iterator<Item = usize> + '_ {
    text.as_bytes().windows(3).map(|w| {
        let n = u32::from_le_bytes([w[0], w[1], w[2], 0]);
        (n.wrapping_mul(2_654_435_761) >> (32 - BITS.ilog2())) as usize
    })
}
// Transposed bit signatures. Each block covers 64 consecutive document IDs:
// one u64 AND tests a trigram for all 64. Memory depends on document count,
// not vocabulary size. Exact verification handles hash collisions.
#[derive(Default)]
struct Filter<const BITS: usize> {
    blocks: Vec<Vec<u64>>,
    fallback: Vec<u32>,
}
impl<const BITS: usize> Filter<BITS> {
    fn add(&mut self, id: u32, text: &str) {
        if text.len() > 65536 {
            self.fallback.push(id);
            return;
        }
        let block = id as usize / 64;
        if self.blocks.len() <= block {
            self.blocks.resize_with(block + 1, || vec![0; BITS]);
        }
        let bits = &mut self.blocks[block];
        let bit = 1u64 << (id % 64);
        for key in grams::<BITS>(text) {
            bits[key] |= bit;
        }
    }
    fn candidates(&self, term: &str, end: usize, changed: &HashSet<u32>) -> Vec<u32> {
        let keys: Vec<_> = grams::<BITS>(term).take(64).collect();
        if keys.is_empty() {
            return (0..doc_id(end)).collect();
        }
        let mut ids = Vec::new();
        for (i, block) in self.blocks.iter().enumerate() {
            let mut mask = u64::MAX;
            for &key in &keys {
                mask &= block[key];
                if mask == 0 {
                    break;
                }
            }
            while mask != 0 {
                ids.push(doc_id(i * 64) + mask.trailing_zeros());
                mask &= mask - 1;
            }
        }
        if !changed.is_empty() || !self.fallback.is_empty() {
            ids.extend(&self.fallback);
            ids.extend(changed.iter().filter(|id| (**id as usize) < end));
            ids.sort_unstable();
            ids.dedup();
        }
        ids
    }
}

impl Filter<8192> {
    fn replace(&mut self, id: u32, old: bool, signature: Option<&Signature>) {
        let block = id as usize / 64;
        let mask = 1u64 << (id % 64);
        if self.blocks.len() <= block {
            self.blocks.resize_with(block + 1, || vec![0; 8192]);
        }
        let words = &mut self.blocks[block];
        if old {
            for bits in words.iter_mut() {
                *bits &= !mask;
            }
            self.fallback.retain(|v| *v != id);
        }
        if let Some(sig) = signature {
            sig.each(|key| words[key] |= mask);
        } else {
            self.fallback.push(id);
        }
    }
}

#[derive(Default)]
struct Catalog {
    paths: Arc<Vec<String>>,
    names: Filter<1024>,
    contents: Filter<8192>,
    indexed: usize,
    changed: HashSet<u32>,
    partial: bool,
    unreadable: bool,
}
impl Catalog {
    fn collect(dir: &Dir, cancelled: &impl Fn() -> bool) -> Option<Self> {
        let mut catalog = Self::default();
        let mut pending = vec![String::new()];
        let mut bytes = 0;
        let mut seen = 0;
        'walk: while let Some(path) = pending.pop() {
            if cancelled() {
                return None;
            }
            let Ok(entries) = files::list_cancellable(dir, &path, cancelled) else {
                // A cancelled final directory must not publish an empty catalog.
                // There may be no next iteration to observe the cancellation.
                if cancelled() {
                    return None;
                }
                catalog.partial = true;
                continue;
            };
            for entry in entries {
                if cancelled() {
                    return None;
                }
                seen += 1;
                bytes += entry.path.len();
                if seen > files::MAX_ENTRIES || bytes > files::MAX_PATH_BYTES {
                    catalog.partial = true;
                    break 'walk;
                }
                if entry.folder {
                    pending.push(entry.path);
                } else {
                    catalog
                        .names
                        .add(doc_id(catalog.paths.len()), &entry.path.to_lowercase());
                    Arc::make_mut(&mut catalog.paths).push(entry.path);
                }
            }
        }
        (!cancelled()).then_some(catalog)
    }
    // Existing edited files bypass the filter. New/removed paths require discovery.
    fn update(&mut self, dir: &Dir, mut delta: HashSet<String>) -> bool {
        if delta.is_empty() {
            return true;
        }
        for (id, path) in self.paths.iter().enumerate() {
            if !delta.remove(path) {
                continue;
            }
            if !files::is_text(path)
                || !files::search_metadata(dir, path).is_ok_and(|m| m.is_file())
            {
                return false;
            }
            self.changed.insert(doc_id(id));
            if self.changed.len() > MAX_CHANGES {
                return false;
            }
            if delta.is_empty() {
                return true;
            }
        }
        false
    }
    fn candidates(&self, query: &str, background: bool, pending: bool) -> Vec<u32> {
        let mut ids = self.contents.candidates(query, self.indexed, &self.changed);
        if pending {
            // Do not repeatedly read a large prefix on every progress update
            // for very short queries. Completion still checks every candidate.
            ids.truncate(256);
            // Prefer a few likely matches from the unindexed tail. A matching
            // filename never counts as a body hit: these files are read below.
            if let Some(token) = query.split_whitespace().rev().find(|s| s.len() >= 3) {
                let likely_paths = self
                    .names
                    .candidates(token, self.paths.len(), &self.changed)
                    .into_iter()
                    .filter(|&id| {
                        id as usize >= self.indexed
                            && self.paths[id as usize].to_lowercase().contains(token)
                    })
                    .take(16);
                for id in likely_paths {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
        } else if !background {
            ids.extend(doc_id(self.indexed)..doc_id(self.paths.len()));
        }
        ids.retain(|id| files::is_text(&self.paths[*id as usize]));
        ids
    }
    fn query(
        &mut self,
        dir: &Dir,
        term: &str,
        by_name: bool,
        exact: bool,
        background: bool,
        cancelled: &impl Fn() -> bool,
    ) -> Value {
        let query = term.to_lowercase();
        let mut hits = vec![];
        let mut partial = self.partial;
        if by_name {
            for id in self
                .names
                .candidates(&query, self.paths.len(), &self.changed)
            {
                if cancelled() {
                    return Value::Null;
                }
                if hits.len() >= LIMIT {
                    partial = true;
                    break;
                }
                let path = &self.paths[id as usize];
                let name = path.to_lowercase();
                let matched = if exact {
                    let name = if query.contains('/') {
                        name.as_str()
                    } else {
                        name.rsplit('/').next().unwrap_or(&name)
                    };
                    name == query
                        || name.strip_suffix(".md") == Some(&query)
                        || name.strip_suffix(".markdown") == Some(&query)
                } else {
                    name.contains(&query)
                };
                if matched {
                    hits.push(json!({"path":path}));
                }
            }
            return json!({"hits":hits,"partial":partial});
        }
        let pending = background && self.indexed < self.paths.len();
        let ids = self.candidates(&query, background, pending);
        let paths = &self.paths;
        let visit = |id: u32, text: Result<String, String>| {
            if cancelled() {
                return false;
            }
            let new = !background && id as usize >= self.indexed;
            let Ok(raw) = text else {
                if new {
                    self.contents.fallback.push(id);
                    self.indexed = id as usize + 1;
                }
                self.unreadable = true;
                return true;
            };
            let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
            let folded = text.to_lowercase();
            if new {
                self.contents.add(id, &folded);
                self.indexed = id as usize + 1;
            }
            if !folded.contains(&query) {
                return true;
            }
            let path = &paths[id as usize];
            for (number, (line, lower)) in text.lines().zip(folded.lines()).enumerate() {
                if number % 128 == 0 && cancelled() {
                    return false;
                }
                if let Some(at) = lower.find(&query) {
                    let first = lower[..at].chars().count().saturating_sub(40);
                    hits.push(json!({"path":path,"line":number+1,"snippet":line.chars().skip(first).take(130).collect::<String>()}));
                    if hits.len() >= LIMIT {
                        partial = true;
                        return false;
                    }
                }
            }
            true
        };
        read_ordered(
            &ids,
            |id| files::search_text(dir, &paths[id as usize]),
            visit,
        );
        if cancelled() {
            return Value::Null;
        }
        if pending && hits.len() < LIMIT {
            return json!({"hits":hits,"partial":true,"indexing":[self.indexed,self.paths.len()]});
        }
        if !background && !partial {
            self.indexed = self.paths.len();
        }
        json!({"hits":hits,"partial":partial||self.unreadable})
    }
}

fn read_ordered<T: Send>(
    ids: &[u32],
    read: impl Fn(u32) -> Result<T, String> + Sync,
    mut visit: impl FnMut(u32, Result<T, String>) -> bool,
) {
    // Producers read ahead at most two files each. A single consumer commits
    // signatures in ascending ID order. Dropping the receivers stops all producers.
    if ids.len() < 64 {
        for &id in ids {
            if !visit(id, read(id)) {
                break;
            }
        }
    } else {
        std::thread::scope(|scope| {
            const LANES: usize = 4;
            let streams: Vec<_> = (0..LANES)
                .map(|lane| {
                    let (tx, rx) = std::sync::mpsc::sync_channel(1);
                    let read = &read;
                    let stripe = ids.iter().skip(lane).step_by(LANES);
                    scope.spawn(move || {
                        for id in stripe {
                            if tx.send(read(*id)).is_err() {
                                break;
                            }
                        }
                    });
                    rx
                })
                .collect();
            for (i, id) in ids.iter().enumerate() {
                let doc = streams[i % LANES]
                    .recv()
                    .unwrap_or_else(|_| Err("access".into()));
                if !visit(*id, doc) {
                    break;
                }
            }
        });
    }
}

#[derive(Default)]
pub(super) struct Index {
    catalog: Mutex<Option<Catalog>>,
    completed: std::sync::Condvar,
    pub(super) pages: OnceLock<Snapshot>,
    ready: AtomicBool,
    stopped: AtomicBool,
    running: AtomicBool,
    worker: OnceLock<std::thread::Thread>,
    epoch: AtomicU64,
    changes: Mutex<Option<HashSet<String>>>,
    requests: Mutex<HashMap<Uuid, Arc<AtomicBool>>>,
}
struct Running<'a>(&'a AtomicBool);
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
impl Index {
    pub(super) fn start(self: &Arc<Self>, dir: Dir, cache_path: Option<std::path::PathBuf>) {
        let this = self.clone();
        let _ = std::thread::Builder::new()
            .name("docs-index".into())
            .spawn(move || {
                let _ = this.worker.set(std::thread::current());
                this.running.store(true, Ordering::Release);
                let _guard = Running(&this.running);
                this.build(&dir, cache_path);
            });
    }
    fn read_batch(
        dir: &Dir,
        paths: &[String],
        ids: &[u32],
        start: usize,
        cache: &Cache,
        stopped: impl Fn() -> bool + Sync + Send + Copy,
    ) -> Vec<(u32, Result<Item, String>)> {
        let lanes = std::thread::available_parallelism().map_or(4, |cpus| cpus.get().clamp(2, 8));
        std::thread::scope(|scope| {
            let load = |&id: &u32| {
                (
                    id,
                    cache.lookup(dir, &paths[id as usize], (id as usize) < start),
                )
            };
            if ids.len() < 64 {
                return ids.iter().map(load).collect::<Vec<_>>();
            }
            let handles: Vec<_> = ids
                .chunks(ids.len().div_ceil(lanes))
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .take_while(|_| !stopped())
                            .map(load)
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .flat_map(|job| job.join().expect("docs index worker"))
                .collect()
        })
    }
    // Independent of catalog.lock(): enumeration or full reconciliation may
    // already be in progress. Never turn a cached miss into a definitive answer.
    fn preview(
        &self,
        dir: &Dir,
        term: &str,
        by_name: bool,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Option<Value> {
        if self.ready.load(Ordering::Acquire) || cancelled() {
            return None;
        }
        let pages = self.pages.get()?;
        let paths = pages.candidates(&term.to_lowercase(), by_name, cancelled);
        let mut candidates = Catalog::default();
        for path in paths {
            if cancelled() {
                return None;
            }
            if by_name {
                if !files::search_metadata(dir, &path)
                    .is_ok_and(|m| m.is_file() && cap_fs_ext::MetadataExt::nlink(&m) == 1)
                {
                    continue;
                }
                candidates
                    .names
                    .add(doc_id(candidates.paths.len()), &path.to_lowercase());
            } else if !files::is_text(&path) {
                continue;
            }
            Arc::make_mut(&mut candidates.paths).push(path);
        }
        if candidates.paths.is_empty() {
            return None;
        }
        let mut result = candidates.query(dir, term, by_name, false, false, cancelled);
        if result["hits"].as_array()?.is_empty() {
            return None;
        }
        result["partial"] = json!(true);
        result["restoring"] = json!(true);
        Some(result)
    }

    // Build disjoint, 64-aligned ranges without serializing per-file
    // allocations or holding the catalog lock across metadata reads.
    fn restore(&self, dir: &Dir, cache: &Cache) {
        if cache.empty() {
            return;
        }
        let epoch = self.epoch.load(Ordering::Acquire);
        let Some(paths) = self.catalog.lock().ok().and_then(|slot| {
            slot.as_ref()
                .filter(|c| c.indexed == 0 && !c.partial && c.paths.len() >= PAGE)
                .map(|c| c.paths.clone())
        }) else {
            return;
        };
        let stale =
            || self.stopped.load(Ordering::Acquire) || self.epoch.load(Ordering::Acquire) != epoch;
        let lanes = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8));
        let size = paths.len().div_ceil(lanes).next_multiple_of(64);
        let ranges = std::thread::scope(|scope| {
            let jobs: Vec<_> = paths
                .chunks(size)
                .enumerate()
                .map(|(i, chunk)| {
                    scope.spawn(move || {
                        let mut filter = Filter::<8192>::default();
                        let mut changed = Vec::new();
                        for (j, path) in chunk.iter().enumerate() {
                            if stale() {
                                return None;
                            }
                            if !files::is_text(path) {
                                continue;
                            }
                            if let Some(sig) = cache.verified(dir, path) {
                                filter.replace(doc_id(j), false, Some(sig));
                            } else {
                                changed.push(doc_id(i * size + j));
                                if changed.len() > MAX_CHANGES {
                                    return None;
                                }
                            }
                        }
                        filter
                            .blocks
                            .resize_with(chunk.len().div_ceil(64), || vec![0; 8192]);
                        Some((filter.blocks, changed))
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| job.join().expect("docs restart worker"))
                .collect::<Option<Vec<_>>>()
        });
        let Some(ranges) = ranges else { return };
        let mut blocks = Vec::new();
        let mut missing = HashSet::new();
        for (batch, delta) in ranges {
            blocks.extend(batch);
            missing.extend(delta);
        }
        let Ok(mut slot) = self.catalog.lock() else {
            return;
        };
        let Some(c) = slot.as_mut() else { return };
        if stale()
            || !Arc::ptr_eq(&c.paths, &paths)
            || c.indexed != 0
            || c.changed.len() + missing.len() > MAX_CHANGES
        {
            return;
        }
        // Every unverified ID bypasses the filter until re-indexed. Queries
        // check these files directly, including new names absent from disk cache.
        c.contents.blocks = blocks;
        c.changed.extend(missing);
        c.indexed = paths.len();
        self.ready.store(true, Ordering::Release);
        self.completed.notify_all();
    }

    fn build(&self, dir: &Dir, cache_path: Option<std::path::PathBuf>) {
        let stopped = || self.stopped.load(Ordering::Acquire);
        let mut cache = std::thread::scope(|scope| {
            let loading = scope.spawn(move || Cache::open(cache_path));
            if let Ok(mut slot) = self.catalog.lock() {
                let _ = self.prepare(dir, &mut slot, &stopped);
            }
            loading.join().expect("docs cache reader")
        });
        self.restore(dir, &cache);
        let mut last_flush = std::time::Instant::now();
        let mut prior = std::sync::Weak::new();
        let mut dirty = HashSet::new();
        while !stopped() {
            let (paths, start, end, mut ids, epoch, partial) = {
                let Ok(mut slot) = self.catalog.lock() else {
                    return;
                };
                let epoch = self.epoch.load(Ordering::Acquire);
                let Ok(()) = self.prepare(dir, &mut slot, &stopped) else {
                    return;
                };
                let Some(c) = slot.as_ref() else {
                    return;
                };
                let end = (c.indexed + PAGE).min(c.paths.len());
                let ids: Vec<u32> = c
                    .changed
                    .iter()
                    .filter(|id| (**id as usize) < c.indexed)
                    .copied()
                    .collect();
                (c.paths.clone(), c.indexed, end, ids, epoch, c.partial)
            };
            if start == end && ids.is_empty() {
                self.ready.store(true, Ordering::Release);
                let changed = !std::sync::Weak::ptr_eq(&prior, &Arc::downgrade(&paths));
                if changed && !partial && !cache.empty() {
                    cache.retain(&paths);
                }
                if let Some(pages) = self.pages.get() {
                    pages.reconcile(&paths, &cache, &mut dirty, changed, stopped);
                }
                prior = Arc::downgrade(&paths);
                cache.flush(stopped);
                if !stopped() {
                    std::thread::park();
                }
                continue;
            }
            ids.extend(
                (doc_id(start)..doc_id(end)).filter(|&id| files::is_text(&paths[id as usize])),
            );
            // File I/O and signature construction never hold the foreground search lock.
            let items = Self::read_batch(dir, &paths, &ids, start, &cache, stopped);
            if stopped() {
                return;
            }
            {
                let Ok(mut slot) = self.catalog.lock() else {
                    return;
                };
                let Some(c) = slot.as_mut() else {
                    continue;
                };
                if !Arc::ptr_eq(&paths, &c.paths) || epoch != self.epoch.load(Ordering::Acquire) {
                    continue;
                }
                for (id, item) in items {
                    let old = (id as usize) < start;
                    c.changed.remove(&id);
                    let reused = item.as_ref().is_ok_and(|item| item.reused);
                    if !reused {
                        dirty.insert(id as usize / PAGE);
                    }
                    c.contents.replace(
                        id,
                        old,
                        item.as_ref().ok().and_then(|item| item.signature.as_ref()),
                    );
                    if let Ok(item) = item {
                        cache.record(item);
                    } else {
                        c.unreadable = true;
                    }
                }
                c.indexed = end;
                if end == c.paths.len() {
                    self.completed.notify_all();
                }
            }
            // Checkpoint large folders even if the app closes before the first pass ends.
            if last_flush.elapsed().as_secs() >= 10 {
                cache.flush(stopped);
                last_flush = std::time::Instant::now();
            }
        }
    }

    pub(super) fn invalidate(&self, path: Option<&str>) {
        self.epoch.fetch_add(1, Ordering::Release);
        if let Ok(mut pending) = self.changes.lock() {
            if let (Some(set), Some(path)) = (pending.as_mut(), path)
                && set.len() < MAX_CHANGES
                && path.len() <= 2048
            {
                set.insert(path.to_owned());
            } else {
                *pending = None;
            }
        }
        if let Some(worker) = self.worker.get() {
            worker.unpark();
        }
    }
    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.completed.notify_all();
        if let Some(worker) = self.worker.get() {
            worker.unpark();
        }
        if let Ok(jobs) = self.requests.lock() {
            for flag in jobs.values() {
                flag.store(true, Ordering::Release);
            }
        }
    }
    fn prepare(
        &self,
        dir: &Dir,
        catalog: &mut Option<Catalog>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<(), String> {
        let delta = self
            .changes
            .lock()
            .map_err(|_| "access")?
            .replace(HashSet::new());
        let reuse = match (&mut *catalog, delta) {
            (Some(c), Some(paths)) if !c.partial || self.running.load(Ordering::Acquire) => {
                c.update(dir, paths)
            }
            _ => false,
        };
        if !reuse {
            self.ready.store(false, Ordering::Release);
            *catalog = None;
            *catalog = Catalog::collect(dir, cancelled);
        }
        Ok(())
    }
    // Progress is throttled. The final response must not wait for the next tick.
    fn wait_for_progress(&self, cancelled: impl Fn() -> bool) {
        if let Ok(slot) = self.catalog.lock() {
            let _wait = self.completed.wait_timeout_while(
                slot,
                std::time::Duration::from_millis(96),
                |state| !cancelled() && state.as_ref().is_some_and(|c| c.indexed < c.paths.len()),
            );
        }
    }
    fn run(
        &self,
        dir: &Dir,
        term: &str,
        by_name: bool,
        exact: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<Value, String> {
        let mut catalog = self.catalog.lock().map_err(|_| "access")?;
        if cancelled() {
            return Ok(Value::Null);
        }
        self.prepare(dir, &mut catalog, &cancelled)?;
        Ok(catalog.as_mut().map_or(Value::Null, |c| {
            c.query(
                dir,
                term,
                by_name,
                exact,
                self.running.load(Ordering::Acquire),
                &cancelled,
            )
        }))
    }
}
#[tauri::command]
pub(crate) async fn docs_search(
    state: tauri::State<'_, Workspace>,
    id: Uuid,
    request: Uuid,
    term: Option<String>,
    by_name: bool,
    exact: Option<bool>,
    progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    let flag = Arc::new(AtomicBool::new(false));
    let (grant, index, generation, revision, watching) = {
        let slot = state.current.lock().map_err(|_| "access")?;
        let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        let mut jobs = s.search.requests.lock().map_err(|_| "access")?;
        if term.is_none() {
            if let Some(active) = jobs.get(&request) {
                active.store(true, Ordering::Release);
            }
            return Ok(Value::Null);
        }
        if jobs.len() >= 16
            || jobs.contains_key(&request)
            || term.as_ref().is_some_and(|q| q.len() > 2048)
        {
            return Err("queryLimit".into());
        }
        jobs.insert(request, flag.clone());
        (
            s.grant.clone(),
            s.search.clone(),
            s.revision.load(Ordering::Acquire),
            s.revision.clone(),
            s.watcher.is_some(),
        )
    };
    tauri::async_runtime::spawn_blocking(move || {
        let output = (|| {
            let (repo, _) = Repository::open_directory(&grant.path, Some(&grant.identity))
                .map_err(|_| "access")?;
            if !watching {
                index.invalidate(None);
            }
            let invalidated = || revision.load(Ordering::Acquire) != generation;
            let term = term.unwrap_or_default();
            let cancelled = || flag.load(Ordering::Acquire) || invalidated();
            let mut previewed = false;
            if !exact.unwrap_or(false)
                && let Some(early) = index.preview(&repo.dir, &term, by_name, &cancelled)
                && !cancelled()
            {
                Repository::open_directory(&grant.path, Some(&grant.identity))
                    .map_err(|_| "access")?;
                progress.send(early).map_err(|_| "cancel")?;
                previewed = true;
            }
            loop {
                let result =
                    index.run(&repo.dir, &term, by_name, exact.unwrap_or(false), || {
                        flag.load(Ordering::Acquire) || invalidated()
                    })?;
                if flag.load(Ordering::Acquire) {
                    return Ok(Value::Null);
                }
                if invalidated() {
                    return Err("searchChanged".to_owned());
                }
                Repository::open_directory(&grant.path, Some(&grant.identity))
                    .map_err(|_| "access")?;
                if result.get("indexing").is_none() {
                    return Ok(result);
                }
                if !previewed
                    || result["hits"]
                        .as_array()
                        .is_some_and(|hits| !hits.is_empty())
                {
                    progress.send(result).map_err(|_| "cancel")?;
                    previewed = false;
                }
                index.wait_for_progress(cancelled);
            }
        })();
        index
            .requests
            .lock()
            .map_err(|_| "access")?
            .remove(&request);
        output
    })
    .await
    .map_err(|_| "access")?
}
#[cfg(test)]
mod tests {
    use super::*;
    fn open(path: &std::path::Path) -> Dir {
        Dir::open_ambient_dir(path, cap_std::ambient_authority()).unwrap()
    }
    fn query(idx: &Index, dir: &Dir, term: &str, name: bool) -> Value {
        idx.run(dir, term, name, false, || false).unwrap()
    }
    #[test]
    fn matches_literal_reference_for_every_substring_including_fallbacks() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        let texts = [
            "Alpha文档",
            "银行 退款",
            "退款🎁",
            "Résumé",
            "Καλημέρα",
            "中文 A",
            "ABCabc",
            "iİI",
        ];
        let idx = Index::default();
        for (id, text) in texts.iter().enumerate() {
            dir.write(format!("{id}.md"), text).unwrap();
        }
        for text in texts {
            let starts: Vec<_> = text
                .char_indices()
                .map(|v| v.0)
                .chain([text.len()])
                .collect();
            for (i, from) in starts.iter().enumerate() {
                for to in &starts[i + 1..] {
                    let term = &text[*from..*to];
                    let hits = query(&idx, &dir, term, false);
                    let expected: Vec<_> = texts
                        .iter()
                        .enumerate()
                        .filter(|(_, s)| s.to_lowercase().contains(&term.to_lowercase()))
                        .map(|(id, _)| format!("{id}.md"))
                        .collect();
                    let actual: Vec<_> = hits["hits"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|h| h["path"].as_str().unwrap())
                        .collect();
                    assert_eq!(actual, expected, "{term}");
                }
            }
        }
        let mut filter = Filter::<2>::default();
        filter.add(0, &"x".repeat(65537));
        for id in [63, 64, 65, 127, 128] {
            filter.add(id, "target");
        }
        let changed = HashSet::from([4, 64, 129]);
        assert_eq!(
            filter.candidates("target", 129, &changed),
            [0, 4, 63, 64, 65, 127, 128]
        );
    }
    #[test]
    fn cancelling_during_directory_listing_never_caches_an_incomplete_catalog() {
        use std::cell::Cell;
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.write("first.md", "alpha").unwrap();
        dir.write("last.md", "omega").unwrap();
        // Cancel at each poll, including the last entry in the last folder.
        for at in 1..=12 {
            let index = Index::default();
            let count = Cell::new(0);
            index
                .run(&dir, "first", true, false, || {
                    count.set(count.get() + 1);
                    count.get() >= at
                })
                .unwrap();
            let result = query(&index, &dir, "last", true);
            assert_eq!(result["partial"], false, "cancel at {at}");
            assert_eq!(
                result["hits"],
                json!([{"path":"last.md"}]),
                "cancel at {at}"
            );
        }
    }

    #[test]
    fn invalidates_updates_and_resumes_after_cancellation() {
        use std::cell::Cell;
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        let index = Index::default();
        dir.create_dir(".git").unwrap();
        dir.write(".git/private.md", "hidden").unwrap();
        dir.create_dir(".notes").unwrap();
        dir.write(".notes/private.md", "hidden").unwrap();
        dir.write(".private.md", "hidden").unwrap();
        for id in 0..300 {
            dir.write(format!("note-{id:03}.md"), "退款").unwrap();
        }
        assert_eq!(query(&index, &dir, "note", true)["partial"], true);
        let count = Cell::new(0);
        assert!(
            index
                .run(&dir, "absent", false, false, || {
                    count.set(count.get() + 1);
                    count.get() > 60
                })
                .unwrap()
                .is_null()
        );
        assert_eq!(
            query(&index, &dir, "退款", false)["hits"]
                .as_array()
                .unwrap()
                .len(),
            LIMIT
        );
        assert_eq!(query(&index, &dir, "hidden", false)["hits"], json!([]));
        assert_eq!(query(&index, &dir, "private", true)["hits"], json!([]));
        dir.write("note-299.md", "updated").unwrap();
        index.invalidate(Some("note-299.md"));
        assert_eq!(
            query(&index, &dir, "updated", false)["hits"][0]["path"],
            "note-299.md"
        );
        dir.remove_file("note-299.md").unwrap();
        index.invalidate(Some("note-299.md"));
        assert_eq!(query(&index, &dir, "note-299", true)["hits"], json!([]));
        dir.write("note.md", "new").unwrap();
        index.invalidate(Some("note.md"));
        assert_eq!(
            index.run(&dir, "note", true, true, || false).unwrap()["hits"],
            json!([{"path":"note.md"}])
        );
    }
    #[test]
    #[ignore = "set DOCS_BENCH_ROOT to the generated corpus"]
    fn measure_docs() {
        let root = std::env::var("DOCS_BENCH_ROOT").unwrap();
        let dir = open(std::path::Path::new(&root));
        let index = Index::default();
        for name in [true, false] {
            let start = std::time::Instant::now();
            let result = query(&index, &dir, "资料-00002", name);
            let cold = start.elapsed();
            assert_eq!(result["hits"].as_array().unwrap().len(), 1);
            assert_eq!(result["partial"], false);
            let mut samples = vec![];
            for number in [1, 2139, 8766, 9433, 3889] {
                let needle = format!("资料-{number:05}");
                let start = std::time::Instant::now();
                let result = query(&index, &dir, &needle, name);
                samples.push(start.elapsed().as_micros());
                assert_eq!(result["hits"].as_array().unwrap().len(), 1);
                assert_eq!(result["partial"], false);
                assert!(
                    result["hits"][0]["path"]
                        .as_str()
                        .unwrap()
                        .ends_with(&format!("{needle}.md"))
                );
            }
            samples.sort_unstable();
            eprintln!("Docs name={name} cold={cold:?} warm μs={samples:?}");
        }
        let mut tree = super::super::tree::Tree::default();
        for offset in [0, 50000, 99999] {
            let start = std::time::Instant::now();
            let result = tree
                .page(
                    &dir,
                    0,
                    super::super::tree::Page {
                        offset,
                        ..Default::default()
                    },
                    &[],
                    "资料-99999.md",
                    files::ListOptions::default(),
                )
                .unwrap();
            eprintln!(
                "Tree offset={offset} took {:?}, total={}",
                start.elapsed(),
                result["total"]
            );
            if result["total"] == 100_000 {
                assert_eq!(result["position"], 99_999);
                assert_eq!(result["entries"][0]["path"], format!("资料-{offset:05}.md"));
            }
        }
    }

    #[test]
    fn foreground_results_are_verified_and_provisional_until_the_pass_finishes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = open(tmp.path());
        dir.write("nope-45678.md", "unrelated").unwrap();
        dir.write("target-45678.md", "order 45678").unwrap();
        let mut c = Catalog::collect(&dir, &|| false).unwrap();
        let early = c.query(&dir, "order 45678", false, false, true, &|| false);
        assert_eq!(early["indexing"], json!([0, 2]));
        assert_eq!(early["hits"].as_array().unwrap().len(), 1);
        assert_eq!(early["hits"][0]["path"], "target-45678.md");
        assert_eq!(c.indexed, 0);
        // A stale cache bit cannot leak prior contents or terminate discovery.
        c.contents.add(0, "prior");
        let empty = c.query(&dir, "prior", false, false, true, &|| false);
        assert_eq!(empty["hits"], json!([]));
        assert_eq!(empty["partial"], true);
    }
    #[test]
    fn background_job_warms_updates_reopens_and_stops() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("folder");
        let cache = tmp.path().join("cache");
        std::fs::create_dir(&folder).unwrap();
        let dir = open(&folder);
        dir.write("one.md", "before").unwrap();
        dir.write("two.md", "another").unwrap();
        let wait = |condition: &dyn Fn() -> bool| {
            let start = std::time::Instant::now();
            while !condition() {
                assert!(start.elapsed().as_secs() < 10, "index worker timed out");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        };
        let start = || {
            let index = Arc::new(Index::default());
            index.start(dir.try_clone().unwrap(), Some(cache.clone()));
            wait(&|| {
                index
                    .catalog
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|c| c.indexed == 2)
            });
            index
        };
        let index = start();
        assert_eq!(
            query(&index, &dir, "before", false)["hits"][0]["path"],
            "one.md"
        );
        dir.write("one.md", "after editing").unwrap();
        index.invalidate(Some("one.md"));
        wait(&|| {
            Cache::open(Some(cache.clone()))
                .lookup(&dir, "one.md", false)
                .is_ok_and(|v| v.reused)
        });
        assert_eq!(
            query(&index, &dir, "after", false)["hits"][0]["path"],
            "one.md"
        );
        assert_eq!(query(&index, &dir, "before", false)["hits"], json!([]));
        index.stop();
        wait(&|| !index.running.load(Ordering::Acquire));
        dir.write("two.md", "edited while closed").unwrap();
        let reopened = start();
        assert_eq!(
            query(&reopened, &dir, "while closed", false)["hits"][0]["path"],
            "two.md"
        );
        assert_eq!(
            query(&reopened, &dir, "after", false)["hits"][0]["path"],
            "one.md"
        );
        dir.remove_file("one.md").unwrap();
        reopened.invalidate(Some("one.md"));
        wait(&|| {
            reopened
                .catalog
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|c| c.paths.len() == 1 && c.indexed == 1)
        });
        assert_eq!(query(&reopened, &dir, "after", false)["hits"], json!([]));
        reopened.stop();
        wait(&|| !reopened.running.load(Ordering::Acquire));
    }
    #[test]
    fn restart_hits_bypass_catalog_but_never_bypass_live_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("cache");
        std::fs::create_dir(&root).unwrap();
        let dir = open(tmp.path());
        let path = "private-name.md";
        dir.write(path, "line one\nprivate-keyword").unwrap();
        let mut cache = Cache::open(Some(root.clone()));
        cache.record(cache.lookup(&dir, path, false).unwrap());
        let grant = Uuid::new_v4();
        let pages = Snapshot::open(&root, grant, tmp.path()).unwrap();
        let paths = vec![path.to_owned()];
        pages.save(0, &paths, &cache).unwrap();
        let file = root.join("resume-v1-0.bin");
        let bytes = std::fs::read(&file).unwrap();
        for word in [path, "private-keyword"] {
            assert!(!bytes.windows(word.len()).any(|w| w == word.as_bytes()));
        }
        let wrong = Snapshot::open(&root, Uuid::new_v4(), tmp.path()).unwrap();
        assert!(wrong.candidates("private", true, &|| false).is_empty());
        let index = Index::default();
        assert!(
            index
                .pages
                .set(Snapshot::open(&root, grant, tmp.path()).unwrap())
                .is_ok()
        );
        let _busy = index.catalog.lock().unwrap();
        let preview = |word: &str, name: bool| index.preview(&dir, word, name, &|| false);
        let early = preview("KEYWORD", false).unwrap();
        assert_eq!(
            early["hits"][0],
            json!({"path":path,"line":2,"snippet":"private-keyword"})
        );
        assert_eq!(early["partial"], true);
        assert_eq!(early["restoring"], true);
        assert_eq!(preview("name", true).unwrap()["hits"][0]["path"], path);
        assert!(index.preview(&dir, "name", true, &|| true).is_none());
        std::fs::write(&file, &bytes[..bytes.len() - 1]).unwrap();
        assert!(preview("name", true).is_none());
        pages.reconcile(&paths, &cache, &mut HashSet::new(), true, || false);
        assert!(preview("name", true).is_some());
        dir.write(path, "replaced offline").unwrap();
        assert!(preview("keyword", false).is_none());
        dir.remove_file(path).unwrap();
        assert!(preview("name", true).is_none());
        assert!(preview("keyword", false).is_none());
    }

    #[test]
    fn restart_pages_handle_boundaries_reordering_and_shrinking() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::open(None);
        let pages = Snapshot::open(tmp.path(), Uuid::new_v4(), tmp.path()).unwrap();
        let mut paths: Vec<String> = (0..=PAGE).map(|i| format!("资料-{i:05}.md")).collect();
        let check =
            |paths: &[String]| pages.reconcile(paths, &cache, &mut HashSet::new(), true, || false);
        check(&paths);
        for id in [0, 63, 64, PAGE - 1, PAGE] {
            assert_eq!(
                pages.candidates(&paths[id], true, &|| false),
                [paths[id].clone()]
            );
        }
        paths.remove(0);
        check(&paths);
        assert!(!tmp.path().join("resume-v1-1.bin").exists());
        // Repeated trigrams also suggest e.g. 00001. Only the removed path must disappear.
        assert!(
            !pages
                .candidates("资料-00000", true, &|| false)
                .iter()
                .any(|p| p == "资料-00000.md")
        );
        assert!(
            pages
                .candidates("资料-02048", true, &|| false)
                .iter()
                .any(|p| p == "资料-02048.md")
        );
    }

    #[test]
    #[ignore = "set DOCS_BENCH_ROOT, DOCS_BENCH_CACHE and DOCS_BENCH_STORE for a generated fixture"]
    fn measure_restart() {
        use std::{path::PathBuf, time::Instant};
        let env = |key| PathBuf::from(std::env::var_os(key).unwrap());
        let dir = open(&env("DOCS_BENCH_ROOT"));
        let root = env("DOCS_BENCH_CACHE");
        let grant = Uuid::parse_str(root.file_name().unwrap().to_str().unwrap()).unwrap();
        let index = Index::default();
        let start = Instant::now();
        let pages = Snapshot::open(&root, grant, &env("DOCS_BENCH_STORE")).unwrap();
        assert!(index.pages.set(pages).is_ok());
        eprintln!("Open restart key {:?}", start.elapsed());
        for word in ["order 97861", "e2edelta"] {
            let start = Instant::now();
            let hit = index.preview(&dir, word, false, &|| false).unwrap();
            eprintln!("Verified preview {word} {:?}", start.elapsed());
            assert_eq!(hit["hits"][0]["path"], "资料-97861.md");
        }
        let start = Instant::now();
        let cache = Cache::open(Some(root));
        eprintln!("Load shards {:?}", start.elapsed());
        assert!(!cache.empty());
        let start = Instant::now();
        let catalog = Catalog::collect(&dir, &|| false).unwrap();
        eprintln!("Discover names {:?}", start.elapsed());
        assert_eq!(catalog.paths.len(), 100_000);
    }
    #[test]
    fn verified_restart_covers_offline_deltas_before_reindex_and_preserves_order() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("docs");
        std::fs::create_dir(&folder).unwrap();
        let dir = open(&folder);
        let root = tmp.path().join("index");
        let mut cache = Cache::open(Some(root.clone()));
        for n in 0..=PAGE {
            let path = format!("note-{n:04}.md");
            dir.write(&path, format!("original-{n:04}")).unwrap();
            cache.record(cache.lookup(&dir, &path, false).unwrap());
        }
        cache.flush(|| false);
        drop(cache);
        dir.remove_file("note-0001.md").unwrap();
        dir.write("新增.md", "new offline").unwrap();
        dir.write("note-2048.md", "new offline").unwrap();
        dir.create_dir("sub").unwrap();
        dir.write("sub/inside.md", "new offline").unwrap();
        let cache = Cache::open(Some(root));
        let index = Index::default();
        index.running.store(true, Ordering::Release);
        let prepare = || {
            index.invalidate(None);
            index
                .prepare(&dir, &mut index.catalog.lock().unwrap(), &|| false)
                .unwrap();
        };
        prepare();
        index.restore(&dir, &cache);
        {
            let guard = index.catalog.lock().unwrap();
            let c = guard.as_ref().unwrap();
            assert_eq!(c.paths.len(), PAGE + 2);
            assert_eq!(c.indexed, c.paths.len());
            assert_eq!(c.changed.len(), 3);
        }
        // No worker is running: the first foreground answer itself must
        // include the three uncached files and reject the stale text.
        let literal = |term: &str| {
            let result = query(&index, &dir, term, false);
            assert!(result.get("indexing").is_none());
            assert_eq!(result["partial"], false);
            result["hits"]
                .as_array()
                .unwrap()
                .iter()
                .map(|hit| hit["path"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            literal("new offline"),
            ["note-2048.md", "新增.md", "sub/inside.md"]
        );
        for word in ["original-2048", "original-0001", "absent"] {
            assert!(literal(word).is_empty());
        }
        for n in [0, 63, 64, 65, 256, 512, 1024, 2047] {
            assert_eq!(
                literal(&format!("original-{n:04}")),
                [format!("note-{n:04}.md")]
            );
        }
        // Large deltas must leave the ordinary background scan in charge.
        for n in 2..=MAX_CHANGES + 2 {
            dir.write(format!("note-{n:04}.md"), "changed").unwrap();
        }
        prepare();
        index.restore(&dir, &cache);
        assert!(!index.ready.load(Ordering::Acquire));
        assert!(
            query(&index, &dir, "absent", false)
                .get("indexing")
                .is_some()
        );
    }
}
