//! Disposable, per-grant local search cache. No paths, snippets or text.
//! Each checksummed shard is replaced atomically. Ignore missing/invalid cache
//! entries and verify every hit against a fresh, scoped file handle.
use super::{files, search::grams};
use cap_fs_ext::MetadataExt;
use cap_std::fs::{Dir, Metadata};
use ring::digest::{SHA256, digest};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    time::UNIX_EPOCH,
};

// The cache must not become input to its own watcher or a project file.
pub(super) fn folder(base: &std::path::Path, grant: &super::Grant) -> Option<PathBuf> {
    if base.starts_with(&grant.path) {
        return None;
    }
    std::fs::create_dir_all(base).ok()?;
    let mut path = base.canonicalize().ok()?;
    if path.starts_with(&grant.path) || git2::Repository::discover(&path).is_ok() {
        return None;
    }
    for name in ["docs-index-v2".to_owned(), grant.id.to_string()] {
        path.push(name);
        if let Err(err) = std::fs::create_dir(&path)
            && err.kind() != std::io::ErrorKind::AlreadyExists
        {
            return None;
        }
        if !path.symlink_metadata().ok()?.is_dir() || path.join(".git").exists() {
            return None;
        }
    }
    Some(path)
}

const SHARDS: usize = 64;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAGIC: &[u8] = b"NODALDOC02";
type Id = [u8; 16];
fn hash(data: &[u8]) -> Id {
    digest(&SHA256, data).as_ref()[..16]
        .try_into()
        .expect("SHA-256 prefix")
}
fn stamp(m: &Metadata) -> Option<Id> {
    if !m.is_file() || m.nlink() != 1 {
        return None;
    }
    let time = m
        .modified()
        .ok()?
        .into_std()
        .duration_since(UNIX_EPOCH)
        .ok()?;
    #[cfg(unix)]
    let change = {
        use cap_std::fs::MetadataExt as UnixMetadataExt;
        [
            UnixMetadataExt::ctime(m).cast_unsigned(),
            UnixMetadataExt::ctime_nsec(m).cast_unsigned(),
        ]
    };
    #[cfg(not(unix))]
    let change = [0, 0];
    Some(fingerprint([
        m.dev(),
        m.ino(),
        m.len(),
        time.as_secs(),
        u64::from(time.subsec_nanos()),
        change[0],
        change[1],
    ]))
}
fn fingerprint(values: [u64; 7]) -> Id {
    let mut fields = [0; 56];
    for (field, value) in fields.chunks_exact_mut(8).zip(values) {
        field.copy_from_slice(&value.to_le_bytes());
    }
    hash(&fields)
}

#[derive(Clone)]
pub(super) struct Signature {
    modified: Id,
    // Sparse keys, or 512 words of dense bitmap if at least 512 keys are set.
    words: Vec<u16>,
}
impl Signature {
    pub(super) fn each(&self, mut add: impl FnMut(usize)) {
        if self.words.len() < 512 {
            for &key in &self.words {
                add(usize::from(key));
            }
        } else {
            for (i, &word) in self.words.iter().enumerate() {
                let mut bits = word;
                while bits != 0 {
                    add(i * 16 + bits.trailing_zeros() as usize);
                    bits &= bits - 1;
                }
            }
        }
    }
    fn build(modified: Id, text: &str) -> Self {
        let mut seen = [0u16; 512];
        let mut sparse = Vec::with_capacity(text.len().min(512));
        for key in grams::<8192>(text) {
            let mask = 1u16 << (key % 16);
            let block = &mut seen[key / 16];
            if *block & mask == 0 && sparse.len() < 512 {
                sparse.push(u16::try_from(key).expect("13-bit key"));
            }
            *block |= mask;
        }
        let words = if sparse.len() == 512 {
            seen.to_vec()
        } else {
            sparse
        };
        Self { modified, words }
    }
}

#[derive(Default)]
struct Shard {
    rows: HashMap<Id, Signature>,
    dirty: bool,
}
impl Shard {
    fn load(data: &[u8]) -> Option<Self> {
        let (bytes, sum) = data.split_at_checked(data.len().checked_sub(32)?)?;
        if digest(&SHA256, bytes).as_ref() != sum {
            return None;
        }
        let mut input = bytes.strip_prefix(MAGIC)?;
        let mut rows = HashMap::new();
        while !input.is_empty() {
            if rows.len() >= 4096 {
                return None;
            }
            let header = input.get(..34)?;
            let id = header[..16].try_into().ok()?;
            let modified = header[16..32].try_into().ok()?;
            let len = usize::from(u16::from_le_bytes([header[32], header[33]]));
            if len > 512 {
                return None;
            }
            let (raw, tail) = input[34..].split_at_checked(len * 2)?;
            let words: Vec<_> = raw
                .chunks_exact(2)
                .map(|x| u16::from_le_bytes([x[0], x[1]]))
                .collect();
            if len < 512 && words.iter().any(|v| *v >= 8192) {
                return None;
            }
            rows.insert(id, Signature { modified, words });
            input = tail;
        }
        Some(Self { rows, dirty: false })
    }
    fn encode(&self) -> Vec<u8> {
        let mut data = MAGIC.to_vec();
        for (id, sig) in &self.rows {
            if data.len() + 34 + sig.words.len() * 2 + 32 > MAX_BYTES {
                break;
            }
            data.extend(id);
            data.extend(sig.modified);
            data.extend(
                u16::try_from(sig.words.len())
                    .expect("bounded signature")
                    .to_le_bytes(),
            );
            for word in &sig.words {
                data.extend(word.to_le_bytes());
            }
        }
        data.extend(digest(&SHA256, &data).as_ref());
        data
    }
}

pub(super) struct Cache {
    root: Option<PathBuf>,
    shards: [Shard; SHARDS],
}
pub(super) struct Item {
    pub(super) key: Id,
    pub(super) signature: Option<Signature>,
    pub(super) reused: bool,
}
impl Cache {
    pub(super) fn open(root: Option<PathBuf>) -> Self {
        let mut shards = std::array::from_fn(|_| Shard::default());
        if let Some(folder) = &root {
            std::thread::scope(|scope| {
                for (group, batch) in shards.chunks_mut(16).enumerate() {
                    scope.spawn(move || {
                        for (i, shard) in batch.iter_mut().enumerate() {
                            let path = folder.join(format!("{}.bin", group * 16 + i));
                            *shard = Self::load_shard(&path).unwrap_or_default();
                        }
                    });
                }
            });
        }
        Self { root, shards }
    }
    fn load_shard(path: &std::path::Path) -> Option<Shard> {
        if !path.symlink_metadata().ok()?.is_file() {
            return None;
        }
        let file = std::fs::File::open(path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
            return None;
        }
        let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).ok()? + 1);
        file.take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        Shard::load(&bytes)
    }

    pub(super) fn verified(&self, dir: &Dir, path: &str) -> Option<&Signature> {
        self.verified_key(dir, path, hash(path.as_bytes()))
    }
    fn verified_key(&self, dir: &Dir, path: &str, key: Id) -> Option<&Signature> {
        let sig = self.shards[usize::from(key[0]) % SHARDS].rows.get(&key)?;
        // The inventory already validated these basenames. Never skip the
        // no-follow walk of parent components for a nested path.
        #[cfg(target_os = "macos")]
        if !path.contains('/') {
            use rustix::fs::{AtFlags, FileType, statat};
            let m = statat(dir, path, AtFlags::SYMLINK_NOFOLLOW).ok()?;
            if FileType::from_raw_mode(m.st_mode) != FileType::RegularFile || m.st_nlink != 1 {
                return None;
            }
            let current = fingerprint([
                u64::try_from(m.st_dev).ok()?,
                m.st_ino,
                u64::try_from(m.st_size).ok()?,
                u64::try_from(m.st_mtime).ok()?,
                u64::try_from(m.st_mtime_nsec).ok()?,
                m.st_ctime.cast_unsigned(),
                m.st_ctime_nsec.cast_unsigned(),
            ]);
            return (current == sig.modified).then_some(sig);
        }
        let meta = if path.contains('/') {
            files::search_metadata(dir, path).ok()?
        } else {
            dir.symlink_metadata(path).ok()?
        };
        (stamp(&meta)? == sig.modified).then_some(sig)
    }
    pub(super) fn lookup(&self, dir: &Dir, path: &str, force: bool) -> Result<Item, String> {
        let key = hash(path.as_bytes());
        if !force && let Some(old) = self.verified_key(dir, path, key) {
            return Ok(Item {
                key,
                signature: Some(old.clone()),
                reused: true,
            });
        }
        let (text, meta) = files::search_document(dir, path)?;
        let folded = text
            .strip_prefix('\u{feff}')
            .unwrap_or(&text)
            .to_lowercase();
        let signature = if folded.len() <= 65536 {
            stamp(&meta).map(|time| Signature::build(time, &folded))
        } else {
            None
        };
        Ok(Item {
            key,
            signature,
            reused: false,
        })
    }
    pub(super) fn record(&mut self, item: Item) {
        if self.root.is_none() || item.reused {
            return;
        }
        let shard = &mut self.shards[usize::from(item.key[0]) % SHARDS];
        if let Some(signature) = item.signature {
            if shard.rows.len() < 4096 || shard.rows.contains_key(&item.key) {
                shard.rows.insert(item.key, signature);
                shard.dirty = true;
            }
        } else if shard.rows.remove(&item.key).is_some() {
            shard.dirty = true;
        }
    }
    pub(super) fn cached(&self, path: &str) -> Option<&Signature> {
        let key = hash(path.as_bytes());
        self.shards[usize::from(key[0]) % SHARDS].rows.get(&key)
    }
    pub(super) fn empty(&self) -> bool {
        self.shards.iter().all(|s| s.rows.is_empty())
    }
    pub(super) fn retain(&mut self, paths: &[String]) {
        let live: std::collections::HashSet<_> = paths.iter().map(|p| hash(p.as_bytes())).collect();
        for shard in &mut self.shards {
            let prior = shard.rows.len();
            shard.rows.retain(|id, _| live.contains(id));
            shard.dirty |= prior != shard.rows.len();
        }
    }
    pub(super) fn flush(&mut self, stopped: impl Fn() -> bool) {
        let Some(root) = &self.root else {
            return;
        };
        if std::fs::create_dir_all(root).is_err() {
            return;
        }
        for (i, shard) in self.shards.iter_mut().enumerate() {
            if stopped() {
                return;
            }
            if !shard.dirty {
                continue;
            }
            let Ok(mut temp) = tempfile::NamedTempFile::new_in(root) else {
                return;
            };
            if temp.write_all(&shard.encode()).is_err() || stopped() {
                return;
            }
            if temp.persist(root.join(format!("{i}.bin"))).is_err() {
                return;
            }
            shard.dirty = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disk_cache_reuses_only_validated_unchanged_files_and_recovers_from_corruption() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("fixture");
        std::fs::create_dir(&root).unwrap();
        let dir = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
        let data = tmp.path().join("cache");
        let path = "private-name.md";
        dir.write(path, "confidential-document-body").unwrap();
        let mut cache = Cache::open(Some(data.clone()));
        let first = cache.lookup(&dir, path, false).unwrap();
        assert!(!first.reused);
        let shard_path = data.join(format!("{}.bin", usize::from(first.key[0]) % SHARDS));
        cache.record(first);
        cache.flush(|| false);
        let encoded = std::fs::read(&shard_path).unwrap();
        for plain in [path, "confidential-document-body"] {
            assert!(!encoded.windows(plain.len()).any(|w| w == plain.as_bytes()));
        }
        let cache = Cache::open(Some(data.clone()));
        assert!(cache.lookup(&dir, path, false).unwrap().reused);
        assert!(!cache.lookup(&dir, path, true).unwrap().reused);
        std::fs::write(&shard_path, &encoded[..encoded.len() - 1]).unwrap();
        let invalid = Cache::open(Some(data.clone()));
        assert!(!invalid.lookup(&dir, path, false).unwrap().reused);
        dir.write(path, "modified while app was closed").unwrap();
        assert!(!cache.lookup(&dir, path, false).unwrap().reused);
        dir.remove_file(path).unwrap();
        assert!(cache.lookup(&dir, path, false).is_err());
    }
    #[test]
    fn dense_and_sparse_signatures_preserve_all_required_keys() {
        use std::fmt::Write as _;
        let mut long = String::new();
        for i in 0..5000 {
            write!(&mut long, "{i:04x}").unwrap();
        }
        for text in ["资料小结", &long] {
            let sig = Signature::build([0; 16], text);
            assert_eq!(sig.words.len() == 512, text.len() > 500);
            let mut shard = Shard::default();
            shard.rows.insert([4; 16], sig);
            let saved = Shard::load(&shard.encode()).unwrap();
            let mut keys = std::collections::HashSet::new();
            saved.rows[&[4; 16]].each(|key| {
                keys.insert(key);
            });
            assert_eq!(keys, grams::<8192>(text).collect());
        }
    }
}
