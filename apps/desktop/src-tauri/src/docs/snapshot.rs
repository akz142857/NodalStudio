//! Disposable, query-ready pages for the interval before directory reconciliation.
//! A page can only suggest paths. Never expose a path, snippet or negative result
//! without consulting the current grant and filesystem.
use super::{Uuid, cache::Cache, files, search::grams};
use cap_fs_ext::MetadataExt;
use cap_std::fs::Dir;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

pub(super) const PAGE: usize = 2048;
const WORDS: usize = PAGE / 64;
const COLUMN: usize = PAGE / 8;
const BODY: usize = 8192;
const NAMES: usize = 1024;
const HEADER: usize = (BODY + NAMES) * 2;
const MAX_BYTES: usize = 7 * 1024 * 1024;
const MAX_CHECKS: usize = 48;

pub(super) struct Snapshot {
    dir: PathBuf,
    grant: Uuid,
    key: aead::LessSafeKey,
}

pub(super) fn read_file(dir: &Dir, name: &str, limit: usize) -> Option<Vec<u8>> {
    let (file, meta) =
        crate::code_view::files::open_regular_file_nofollow(dir, Path::new(name), limit as u64)
            .ok()?;
    if meta.nlink() != 1 {
        return None;
    }
    let mut data = Vec::with_capacity(usize::try_from(meta.len()).ok()? + 1);
    file.take(limit as u64 + 1).read_to_end(&mut data).ok()?;
    (data.len() <= limit).then_some(data)
}

// Keep the random key outside the disposable cache. A copied cache alone must
// not disclose the reversible path table. No OS credential prompts on launch.
fn local_key(store: &Path) -> Option<[u8; 32]> {
    let dir = Dir::open_ambient_dir(store, cap_std::ambient_authority()).ok()?;
    let name = "search-snapshot.key";
    if let Some(bytes) = read_file(&dir, name, 32) {
        return bytes.try_into().ok();
    }
    let mut key = [0; 32];
    SystemRandom::new().fill(&mut key).ok()?;
    let mut tmp = tempfile::NamedTempFile::new_in(store).ok()?;
    tmp.write_all(&key).ok()?;
    tmp.persist_noclobber(store.join(name)).ok()?;
    Some(key)
}

impl Snapshot {
    pub(super) fn open(root: &Path, grant: Uuid, store: &Path) -> Option<Self> {
        let raw = local_key(store)?;
        let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &raw).ok()?);
        Some(Self {
            dir: root.to_owned(),
            grant,
            key,
        })
    }
    fn name(page: usize) -> String {
        format!("resume-v1-{page}.bin")
    }
    fn aad(&self, page: usize) -> aead::Aad<[u8; 24]> {
        let mut aad = [0; 24];
        aad[..16].copy_from_slice(self.grant.as_bytes());
        aad[16..].copy_from_slice(&(page as u64).to_le_bytes());
        aead::Aad::from(aad)
    }
    // Validate the whole path order after discovery. Inserting one name can
    // shift unchanged documents across page boundaries. Repair missing pages,
    // authentication failures and interrupted writes on this pass too.
    pub(super) fn reconcile(
        &self,
        paths: &[String],
        cache: &Cache,
        dirty: &mut HashSet<usize>,
        check_all: bool,
        stopped: impl Fn() -> bool,
    ) {
        let Ok(dir) = Dir::open_ambient_dir(&self.dir, cap_std::ambient_authority()) else {
            return;
        };
        for (page, chunk) in paths.chunks(PAGE).enumerate() {
            if stopped() {
                return;
            }
            if dirty.remove(&page)
                || (check_all
                    && !self
                        .load(&dir, page)
                        .is_some_and(|data| same_paths(&data, chunk)))
            {
                let _ = self.save(page, chunk, cache);
            }
        }
        if check_all {
            for page in paths.len().div_ceil(PAGE)..files::MAX_ENTRIES.div_ceil(PAGE) {
                if stopped() {
                    return;
                }
                let _ = dir.remove_file(Self::name(page));
            }
        }
    }
    pub(super) fn save(&self, page: usize, paths: &[String], cache: &Cache) -> Option<()> {
        let mut data = encode(paths, cache)?;
        let mut nonce = [0; 12];
        SystemRandom::new().fill(&mut nonce).ok()?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                self.aad(page),
                &mut data,
            )
            .ok()?;
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir).ok()?;
        tmp.write_all(&nonce).ok()?;
        tmp.write_all(&data).ok()?;
        tmp.persist(self.dir.join(Self::name(page))).ok()?;
        Some(())
    }
    fn load(&self, dir: &Dir, page: usize) -> Option<Vec<u8>> {
        let mut bytes = read_file(dir, &Self::name(page), MAX_BYTES)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(bytes.get(..12)?).ok()?;
        self.key
            .open_within(nonce, self.aad(page), &mut bytes, 12..)
            .ok()?;
        bytes.truncate(bytes.len().checked_sub(28)?);
        Some(bytes)
    }
    pub(super) fn candidates(
        &self,
        term: &str,
        by_name: bool,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Vec<String> {
        let mut found = Vec::new();
        let Ok(dir) = Dir::open_ambient_dir(&self.dir, cap_std::ambient_authority()) else {
            return found;
        };
        let keys: Vec<_> = if by_name {
            grams::<NAMES>(term).take(64).map(|k| BODY + k).collect()
        } else {
            grams::<BODY>(term).take(64).collect()
        };
        // Read a bounded number of pages concurrently. Keep result order
        // independent of I/O completion and stop early for common terms.
        let next = AtomicUsize::new(0);
        let end = AtomicUsize::new(files::MAX_ENTRIES.div_ceil(PAGE));
        let scan = || {
            let mut batch = Vec::new();
            while !cancelled() {
                let page = next.fetch_add(1, Ordering::Relaxed);
                if page >= end.load(Ordering::Relaxed) {
                    break;
                }
                let Some(data) = self.load(&dir, page) else {
                    end.fetch_min(page, Ordering::Relaxed);
                    break;
                };
                let mut matches = Vec::new();
                let _ = select(&data, &keys, &mut matches);
                if matches.len() == MAX_CHECKS || keys.is_empty() {
                    end.fetch_min(page + 1, Ordering::Relaxed);
                }
                batch.push((page, matches));
            }
            batch
        };
        let mut batches = std::thread::scope(|scope| {
            let workers = [scope.spawn(scan), scope.spawn(scan), scope.spawn(scan)];
            let mut result = scan();
            for worker in workers {
                result.extend(worker.join().expect("docs page reader"));
            }
            result
        });
        batches.sort_unstable_by_key(|(page, _)| *page);
        for (_, paths) in batches {
            for path in paths {
                if found.len() >= MAX_CHECKS {
                    return found;
                }
                if !found.contains(&path) {
                    found.push(path);
                }
            }
        }
        found
    }
}

fn encode(paths: &[String], cache: &Cache) -> Option<Vec<u8>> {
    if paths.len() > PAGE {
        return None;
    }
    let mut header = vec![0u16; BODY + NAMES];
    let mut columns: Vec<[u64; WORDS]> = Vec::new();
    let mut table = Vec::new();
    let mut names = Vec::new();
    for (id, path) in paths.iter().enumerate() {
        let mut set = |key: usize| {
            if header[key] == 0 {
                columns.push([0; WORDS]);
                header[key] = u16::try_from(columns.len()).expect("bounded column count");
            }
            columns[usize::from(header[key]) - 1][id / 64] |= 1u64 << (id % 64);
        };
        if let Some(sig) = cache.cached(path) {
            sig.each(&mut set);
        }
        for key in grams::<NAMES>(&path.to_lowercase()) {
            set(BODY + key);
        }
        names.extend_from_slice(path.as_bytes());
        table.extend_from_slice(&u32::try_from(names.len()).ok()?.to_le_bytes());
    }
    let mut data =
        Vec::with_capacity(HEADER + 4 + table.len() + names.len() + columns.len() * COLUMN + 16);
    for key in header {
        data.extend_from_slice(&key.to_le_bytes());
    }
    data.extend_from_slice(&u16::try_from(columns.len()).ok()?.to_le_bytes());
    data.extend_from_slice(&u16::try_from(paths.len()).ok()?.to_le_bytes());
    for col in columns {
        for word in col {
            data.extend_from_slice(&word.to_le_bytes());
        }
    }
    data.extend_from_slice(&table);
    data.extend_from_slice(&names);
    (data.len() + 28 <= MAX_BYTES).then_some(data)
}

fn same_paths(data: &[u8], paths: &[String]) -> bool {
    let Some(header) = data.get(HEADER..HEADER + 4) else {
        return false;
    };
    let columns = usize::from(u16::from_le_bytes([header[0], header[1]]));
    let count = usize::from(u16::from_le_bytes([header[2], header[3]]));
    let start = HEADER + 4 + columns * COLUMN;
    if count != paths.len() || start + count * 4 > data.len() {
        return false;
    }
    let (ends, names) = data[start..].split_at(count * 4);
    let mut offset = 0;
    for (path, end) in paths.iter().zip(ends.chunks_exact(4)) {
        let next = offset + path.len();
        if names.get(offset..next) != Some(path.as_bytes())
            || u32::try_from(next)
                .expect("bounded path table")
                .to_le_bytes()
                != end
        {
            return false;
        }
        offset = next;
    }
    offset == names.len()
}

// Only intersect the columns needed by this term. Zero denotes a missing column.
fn select(data: &[u8], keys: &[usize], out: &mut Vec<String>) -> Option<()> {
    let small = |i: usize| {
        Some(usize::from(u16::from_le_bytes(
            data.get(i..i + 2)?.try_into().ok()?,
        )))
    };
    let columns = small(HEADER)?;
    let count = small(HEADER + 2)?;
    if count > PAGE || columns > BODY + NAMES {
        return None;
    }
    let mut mask = [u64::MAX; WORDS];
    for &key in keys {
        let index = small(key * 2)?;
        if index == 0 || index > columns {
            return None;
        }
        let pos = HEADER + 4 + (index - 1) * COLUMN;
        for (word, bytes) in mask
            .iter_mut()
            .zip(data.get(pos..pos + COLUMN)?.chunks_exact(8))
        {
            *word &= u64::from_le_bytes(bytes.try_into().ok()?);
        }
        if mask.iter().all(|&v| v == 0) {
            return Some(());
        }
    }
    let table = HEADER + 4 + columns * COLUMN;
    let end = |id: usize| -> Option<usize> {
        let pos = table + id * 4;
        usize::try_from(u32::from_le_bytes(data.get(pos..pos + 4)?.try_into().ok()?)).ok()
    };
    let names = data.get(table + 4 * count..)?;
    for (i, mut word) in mask.into_iter().enumerate() {
        while word != 0 && out.len() < MAX_CHECKS {
            let id = i * 64 + word.trailing_zeros() as usize;
            if id >= count {
                return Some(());
            }
            let start = if id == 0 { 0 } else { end(id - 1)? };
            let path = std::str::from_utf8(names.get(start..end(id)?)?).ok()?;
            if crate::code_view::files::relative_path(path, false).is_ok() {
                out.push(path.to_owned());
            }
            word &= word - 1;
        }
    }
    Some(())
}
