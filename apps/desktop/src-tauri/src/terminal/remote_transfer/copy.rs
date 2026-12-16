use std::collections::{HashSet, VecDeque};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, DirBuilder, DirBuilderExt, OpenOptions, OpenOptionsExt};
use futures_util::{StreamExt, stream};
use russh_sftp::client::{RawSftpSession, error::Error as SftpError};
use russh_sftp::protocol::{FileAttributes, FileType, OpenFlags, StatusCode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Child;
use uuid::Uuid;

use super::{ConflictPolicy, Issue, Outcome, Progress, Result, Stop};
use crate::terminal::{remote_files::RemotePathKind, ssh_channel::sftp_command};

const MAX_ENTRIES: usize = 10_000;
const MAX_DEPTH: usize = 64;
const MAX_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const WRITE_BLOCK: usize = 32 * 1024;
const READ_BLOCK: u32 = 128 * 1024;
const IN_FLIGHT: usize = 8;
const STEP_TIMEOUT: Duration = Duration::from_secs(30);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) struct SftpChannel {
    pub(super) client: RawSftpSession,
    _child: Child,
}

pub(super) async fn open_sftp(socket: &Path) -> Result<SftpChannel> {
    let mut child = sftp_command(socket)
        .spawn()
        .map_err(|_| Issue::Connection)?;
    let stdin = child.stdin.take().ok_or(Issue::Connection)?;
    let stdout = child.stdout.take().ok_or(Issue::Connection)?;
    let client = RawSftpSession::new(tokio::io::join(stdout, stdin));
    let version = timed(async {
        client.init().await.map_err(|error| match error {
            SftpError::Timeout => Issue::Timeout,
            _ => Issue::Subsystem,
        })
    })
    .await?;
    if version.version != 3 {
        return Err(Issue::Subsystem);
    }
    Ok(SftpChannel {
        client,
        _child: child,
    })
}

async fn timed<T>(work: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(STEP_TIMEOUT, work)
        .await
        .map_err(|_| Issue::Timeout)?
}

// Result::map_err supplies the error by value.
#[allow(clippy::needless_pass_by_value)]
fn local_error(error: io::Error) -> Issue {
    match error.kind() {
        io::ErrorKind::PermissionDenied => Issue::Permission,
        io::ErrorKind::AlreadyExists => Issue::Exists,
        io::ErrorKind::StorageFull => Issue::NoSpace,
        io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof => Issue::Changed,
        _ => Issue::LocalIo,
    }
}

fn remote_error(error: SftpError) -> Issue {
    match error {
        SftpError::Status(status) if status.status_code == StatusCode::PermissionDenied => {
            Issue::Permission
        }
        SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile => Issue::Changed,
        SftpError::Timeout => Issue::Timeout,
        _ => Issue::RemoteIo,
    }
}

fn missing(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

fn name_component(name: &str) -> Result<&str> {
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains('/')
        || name.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(Issue::InvalidPath);
    }
    Ok(name)
}

pub(super) fn absolute_path(path: &str) -> Result<()> {
    if !path.starts_with('/') || path.len() > 4096 {
        return Err(Issue::InvalidPath);
    }
    if path != "/" {
        for name in path[1..].split('/') {
            name_component(name)?;
        }
    }
    Ok(())
}

pub(super) fn base_name(path: &str) -> Result<&str> {
    name_component(path.rsplit('/').next().unwrap_or_default())
}

fn join(parent: &str, name: &str) -> Result<String> {
    let path = format!("{}/{name}", parent.trim_end_matches('/'));
    if path.len() > 4096 {
        return Err(Issue::InvalidPath);
    }
    Ok(path)
}

fn private_mode(permissions: u32) -> FileAttributes {
    FileAttributes {
        permissions: Some(permissions),
        ..FileAttributes::empty()
    }
}

async fn canonical(client: &RawSftpSession, path: &str) -> Result<()> {
    let resolved = client.realpath(path).await.map_err(remote_error)?;
    if resolved
        .files
        .first()
        .is_none_or(|entry| entry.filename != path)
    {
        return Err(Issue::UnsupportedItem);
    }
    Ok(())
}

async fn available(client: &RawSftpSession, path: &str) -> Result<()> {
    match client.lstat(path).await {
        Ok(_) => Err(Issue::Exists),
        Err(error) if missing(&error) => Ok(()),
        Err(error) => Err(remote_error(error)),
    }
}

struct Transfer<'a> {
    client: &'a RawSftpSession,
    notify: &'a mut (dyn FnMut(Progress) + Send),
    progress: Progress,
    entries_seen: usize,
    last_notification: Instant,
}

impl<'a> Transfer<'a> {
    fn new(client: &'a RawSftpSession, notify: &'a mut (dyn FnMut(Progress) + Send)) -> Self {
        let progress = Progress::default();
        notify(progress.clone());
        Self {
            client,
            notify,
            progress,
            entries_seen: 0,
            last_notification: Instant::now(),
        }
    }

    fn visit(&mut self, depth: usize) -> Result<()> {
        self.entries_seen += 1;
        if depth >= MAX_DEPTH || self.entries_seen > MAX_ENTRIES {
            return Err(Issue::Limit);
        }
        Ok(())
    }

    fn check_size(&self, size: u64) -> Result<()> {
        if size > MAX_BYTES - self.progress.bytes {
            return Err(Issue::Limit);
        }
        Ok(())
    }

    fn advance(&mut self, bytes: u64, items: usize) {
        self.progress.bytes += bytes;
        self.progress.items += items;
        if self.last_notification.elapsed() >= Duration::from_millis(150) {
            self.last_notification = Instant::now();
            (self.notify)(self.progress.clone());
        }
    }

    fn finish(&mut self) {
        (self.notify)(self.progress.clone());
    }

    async fn send_file(&mut self, stop: &Stop, source: &Dir, name: &str, path: &str) -> Result<()> {
        let local = source
            .open_with(
                name,
                OpenOptions::new()
                    .read(true)
                    .follow(FollowSymlinks::No)
                    .custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed()),
            )
            .map_err(local_error)?;
        let original = local.metadata().map_err(local_error)?;
        if !original.is_file() {
            return Err(Issue::UnsupportedItem);
        }
        self.check_size(original.len())?;
        let mut local = tokio::fs::File::from_std(local.into_std());
        let remote = stop
            .run(async {
                self.client
                    .open(
                        path,
                        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                        private_mode(0o600),
                    )
                    .await
                    .map_err(remote_error)
            })
            .await?
            .handle;
        let copied = stop
            .run(self.send_blocks(stop, &mut local, remote.as_ref(), original.len()))
            .await;
        // Close the remote handle even after user cancellation so NFS-backed
        // staging directories can unlink and rmdir cleanly without residue.
        let closed = stop
            .online(timed(async {
                self.client
                    .close(remote)
                    .await
                    .map_err(remote_error)
                    .map(|_| ())
            }))
            .await;
        copied?;
        closed?;
        let current = local.metadata().await.map_err(local_error)?;
        if current.len() != original.len()
            || current.modified().ok()
                != original
                    .modified()
                    .ok()
                    .map(cap_std::time::SystemTime::into_std)
        {
            return Err(Issue::Changed);
        }
        Ok(())
    }

    async fn send_blocks(
        &mut self,
        stop: &Stop,
        local: &mut tokio::fs::File,
        remote: &[u8],
        size: u64,
    ) -> Result<()> {
        let mut bytes = vec![0; WRITE_BLOCK];
        let mut pending = VecDeque::with_capacity(IN_FLIGHT);
        let mut offset = 0;
        while offset < size || !pending.is_empty() {
            stop.wait_if_paused().await?;
            while offset < size && pending.len() < IN_FLIGHT {
                let count = usize::try_from((size - offset).min(WRITE_BLOCK as u64))
                    .map_err(|_| Issue::Limit)?;
                timed(async {
                    local
                        .read_exact(&mut bytes[..count])
                        .await
                        .map_err(local_error)
                })
                .await?;
                let write = self
                    .client
                    .write_nowait(remote, offset, &bytes[..count])
                    .map_err(remote_error)?;
                pending.push_back((write, count));
                offset += count as u64;
            }
            if let Some((write, count)) = pending.pop_front() {
                timed(async { write.await.map_err(remote_error) }).await?;
                self.advance(count as u64, 0);
            }
        }
        let attrs = self.client.fstat(remote).await.map_err(remote_error)?.attrs;
        if attrs.size != Some(size) {
            return Err(Issue::Changed);
        }
        Ok(())
    }

    async fn upload_entry(
        &mut self,
        stop: &Stop,
        source: &Dir,
        name: &str,
        path: &str,
        depth: usize,
        stage: &mut RemoteStage,
    ) -> Result<()> {
        self.visit(depth)?;
        let meta = source.symlink_metadata(name).map_err(local_error)?;
        if meta.is_dir() {
            let source = source.open_dir_nofollow(name).map_err(local_error)?;
            stage
                .entries
                .push((path.to_owned(), RemotePathKind::Directory));
            stop.run(async {
                self.client
                    .mkdir(path, private_mode(0o700))
                    .await
                    .map_err(remote_error)
                    .map(|_| ())
            })
            .await?;
            for entry in source.entries().map_err(local_error)? {
                let name = entry.map_err(local_error)?.file_name();
                let name = name_component(name.to_str().ok_or(Issue::InvalidPath)?)?;
                let child = join(path, name)?;
                Box::pin(self.upload_entry(stop, &source, name, &child, depth + 1, stage)).await?;
            }
        } else if meta.is_file() {
            stage.entries.push((path.to_owned(), RemotePathKind::File));
            self.send_file(stop, source, name, path).await?;
        } else {
            return Err(Issue::UnsupportedItem);
        }
        self.advance(0, 1);
        Ok(())
    }

    async fn receive_file(
        &mut self,
        stop: &Stop,
        path: &str,
        destination: &Dir,
        name: &str,
    ) -> Result<()> {
        let remote = self
            .client
            .open(path, OpenFlags::READ, FileAttributes::empty())
            .await
            .map_err(remote_error)?
            .handle;
        let result = self
            .receive_blocks(stop, remote.as_ref(), destination, name)
            .await;
        let closed = self.client.close(remote).await.map_err(remote_error);
        result?;
        closed?;
        Ok(())
    }

    async fn receive_blocks(
        &mut self,
        stop: &Stop,
        remote: &[u8],
        destination: &Dir,
        name: &str,
    ) -> Result<()> {
        let original = self.client.fstat(remote).await.map_err(remote_error)?.attrs;
        if original.file_type() != FileType::File {
            return Err(Issue::UnsupportedItem);
        }
        let size = original.size.ok_or(Issue::RemoteIo)?;
        self.check_size(size)?;
        let output = destination
            .open_with(
                name,
                OpenOptions::new().write(true).create_new(true).mode(0o600),
            )
            .map_err(local_error)?;
        let mut output = tokio::fs::File::from_std(output.into_std());
        let client = self.client;
        let blocks = stream::iter((0..size).step_by(READ_BLOCK as usize))
            .map(|offset| async move {
                let count = u32::try_from((size - offset).min(u64::from(READ_BLOCK)))
                    .map_err(|_| Issue::Limit)?;
                read_block(client, remote, offset, count).await
            })
            .buffered(IN_FLIGHT);
        let mut blocks = std::pin::pin!(blocks);
        while let Some(block) = {
            stop.wait_if_paused().await?;
            timed(async { Ok(blocks.next().await) }).await?
        } {
            let bytes = block?;
            timed(async { output.write_all(&bytes).await.map_err(local_error) }).await?;
            self.advance(bytes.len() as u64, 0);
        }
        let current = client.fstat(remote).await.map_err(remote_error)?.attrs;
        if current.size != original.size || current.mtime != original.mtime {
            return Err(Issue::Changed);
        }
        timed(async { output.sync_all().await.map_err(local_error) }).await
    }

    async fn download_entry(
        &mut self,
        stop: &Stop,
        path: &str,
        destination: &Dir,
        name: &str,
        depth: usize,
        expected: Option<RemotePathKind>,
    ) -> Result<()> {
        stop.wait_if_paused().await?;
        self.visit(depth)?;
        let attrs = self.client.lstat(path).await.map_err(remote_error)?.attrs;
        match attrs.file_type() {
            FileType::Dir if expected != Some(RemotePathKind::File) => {
                canonical(self.client, path).await?;
                let destination = private_directory(destination, name)?;
                let remote = self
                    .client
                    .opendir(path)
                    .await
                    .map_err(remote_error)?
                    .handle;
                let result = self
                    .download_children(stop, path, &destination, remote.as_ref(), depth)
                    .await;
                let closed = self.client.close(remote).await.map_err(remote_error);
                result?;
                closed?;
            }
            FileType::File if expected != Some(RemotePathKind::Directory) => {
                canonical(self.client, path).await?;
                self.receive_file(stop, path, destination, name).await?;
            }
            _ => return Err(Issue::UnsupportedItem),
        }
        self.advance(0, 1);
        Ok(())
    }

    async fn download_children(
        &mut self,
        stop: &Stop,
        path: &str,
        destination: &Dir,
        remote: &[u8],
        depth: usize,
    ) -> Result<()> {
        loop {
            stop.wait_if_paused().await?;
            let page = match self.client.readdir(remote).await {
                Ok(page) if !page.files.is_empty() => page.files,
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    return Ok(());
                }
                Ok(_) => return Err(Issue::RemoteIo),
                Err(error) => return Err(remote_error(error)),
            };
            for entry in page {
                let name = entry.filename;
                if matches!(name.as_str(), "." | "..") {
                    continue;
                }
                name_component(&name)?;
                let child = join(path, &name)?;
                Box::pin(self.download_entry(stop, &child, destination, &name, depth + 1, None))
                    .await?;
            }
        }
    }
}

async fn read_block(
    client: &RawSftpSession,
    remote: &[u8],
    offset: u64,
    count: u32,
) -> Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(count as usize);
    let mut remaining = count;
    while remaining > 0 {
        let data = match client
            .read(remote, offset + bytes.len() as u64, remaining)
            .await
        {
            Ok(data) => data.data,
            Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                return Err(Issue::Changed);
            }
            Err(error) => return Err(remote_error(error)),
        };
        let received = u32::try_from(data.len()).map_err(|_| Issue::RemoteIo)?;
        if received == 0 || received > remaining {
            return Err(Issue::Changed);
        }
        remaining -= received;
        bytes.extend(data);
    }
    Ok(bytes)
}

struct RemoteStage {
    path: String,
    entries: Vec<(String, RemotePathKind)>,
}

impl RemoteStage {
    async fn clean(&self, client: &RawSftpSession) -> Result<()> {
        canonical(client, &self.path).await?;
        for (path, kind) in self.entries.iter().rev() {
            let result = match kind {
                RemotePathKind::Directory => client.rmdir(path.as_str()).await,
                RemotePathKind::File => client.remove(path.as_str()).await,
            };
            if let Err(error) = result
                && !missing(&error)
            {
                return Err(remote_error(error));
            }
        }
        client
            .rmdir(self.path.as_str())
            .await
            .map_err(remote_error)?;
        Ok(())
    }
}

fn private_directory(parent: &Dir, name: &str) -> Result<Dir> {
    let mut mode = DirBuilder::new();
    mode.mode(0o700);
    parent.create_dir_with(name, &mode).map_err(local_error)?;
    parent.open_dir_nofollow(name).map_err(local_error)
}

fn item_name(path: &Path) -> Result<&str> {
    name_component(
        path.file_name()
            .and_then(|name| name.to_str())
            .ok_or(Issue::InvalidPath)?,
    )
}

fn split_conflict_name(name: &str) -> (&str, &str) {
    if let Some(dot) = name.rfind('.')
        && dot > 0
        && dot + 1 < name.len()
    {
        return (&name[..dot], &name[dot..]);
    }
    (name, "")
}

async fn resolve_unique_remote_path(
    client: &RawSftpSession,
    directory: &str,
    name: &str,
    reserved: &mut HashSet<String>,
) -> Result<(String, String)> {
    let base_path = join(directory, name)?;
    if !reserved.contains(name) {
        match available(client, &base_path).await {
            Ok(()) => {
                reserved.insert(name.to_owned());
                return Ok((name.to_owned(), base_path));
            }
            Err(Issue::Exists) => {}
            Err(error) => return Err(error),
        }
    }
    let (stem, ext) = split_conflict_name(name);
    for index in 1_u32..=999 {
        let candidate_name = format!("{stem} ({index}){ext}");
        if reserved.contains(&candidate_name) {
            continue;
        }
        let candidate_path = join(directory, &candidate_name)?;
        match available(client, &candidate_path).await {
            Ok(()) => {
                reserved.insert(candidate_name.clone());
                return Ok((candidate_name, candidate_path));
            }
            Err(Issue::Exists) => {}
            Err(error) => return Err(error),
        }
    }
    Err(Issue::Exists)
}

#[expect(
    clippy::too_many_lines,
    reason = "Keep upload conflict handling and cleanup together"
)]
async fn upload_items(
    transfer: &mut Transfer<'_>,
    stop: &Stop,
    directory: &str,
    sources: Vec<PathBuf>,
    policy: ConflictPolicy,
    stage: &mut RemoteStage,
    outcome: &mut Outcome,
) -> Result<()> {
    let mut reserved_names = HashSet::new();
    for (index, source) in sources.into_iter().enumerate() {
        stop.wait_if_paused().await?;
        let name = item_name(&source)?;
        outcome.item = Some(name.to_owned());
        if policy == ConflictPolicy::Skip {
            if reserved_names.contains(name) {
                continue;
            }
            let check_path = join(directory, name)?;
            match stop.run(available(transfer.client, &check_path)).await {
                Ok(()) => {}
                Err(Issue::Exists) => continue,
                Err(error) => return Err(error),
            }
        }
        let parent = Dir::open_ambient_dir(
            source.parent().ok_or(Issue::InvalidPath)?,
            ambient_authority(),
        )
        .map_err(local_error)?;
        // Prefix each staged item with its batch index so duplicate basenames in the same batch never collide.
        let temp = join(&stage.path, &format!("{index}-{name}"))?;
        transfer
            .upload_entry(stop, &parent, name, &temp, 0, stage)
            .await?;

        let mut backup_path: Option<String> = None;
        let mut final_path = match policy {
            ConflictPolicy::Rename => {
                let (chosen_name, path) = stop
                    .run(resolve_unique_remote_path(
                        transfer.client,
                        directory,
                        name,
                        &mut reserved_names,
                    ))
                    .await?;
                outcome.item = Some(chosen_name);
                path
            }
            ConflictPolicy::Overwrite => {
                let path = join(directory, name)?;
                // Verify target type and park any existing regular file inside stage.path
                // so a failed rename restores the original file with zero data-loss window.
                let existing = stop
                    .run(async {
                        match transfer.client.lstat(path.as_str()).await {
                            Ok(stat) => Ok(Some(stat.attrs)),
                            Err(error) if missing(&error) => Ok(None),
                            Err(error) => Err(remote_error(error)),
                        }
                    })
                    .await?;
                if let Some(attrs) = existing {
                    if attrs.file_type() != FileType::File {
                        return Err(Issue::Exists);
                    }
                    let parked = join(&stage.path, &format!("backup-{index}-{name}"))?;
                    stop.online(timed(async {
                        transfer
                            .client
                            .rename(path.as_str(), parked.as_str())
                            .await
                            .map_err(remote_error)
                            .map(|_| ())
                    }))
                    .await?;
                    backup_path = Some(parked);
                }
                path
            }
            ConflictPolicy::Fail | ConflictPolicy::Skip => {
                let path = join(directory, name)?;
                stop.run(available(transfer.client, &path)).await?;
                path
            }
        };

        let mut renamed = false;
        for attempt in 0..2 {
            let result = stop
                .online(timed(async {
                    if let Err(error) = transfer
                        .client
                        .rename(temp.as_str(), final_path.as_str())
                        .await
                    {
                        available(transfer.client, &final_path).await?;
                        return Err(remote_error(error));
                    }
                    Ok(())
                }))
                .await;
            match result {
                Ok(()) => {
                    renamed = true;
                    break;
                }
                Err(Issue::Exists) if policy == ConflictPolicy::Rename && attempt == 0 => {
                    let (chosen_name, path) = stop
                        .run(resolve_unique_remote_path(
                            transfer.client,
                            directory,
                            name,
                            &mut reserved_names,
                        ))
                        .await?;
                    outcome.item = Some(chosen_name);
                    final_path = path;
                }
                Err(error) => {
                    if let Some(parked) = backup_path.as_deref() {
                        let _ = stop
                            .online(timed(async {
                                transfer
                                    .client
                                    .rename(parked, final_path.as_str())
                                    .await
                                    .map_err(remote_error)
                                    .map(|_| ())
                            }))
                            .await;
                    }
                    return Err(error);
                }
            }
        }
        if !renamed {
            if let Some(parked) = backup_path.as_deref() {
                let _ = stop
                    .online(timed(async {
                        transfer
                            .client
                            .rename(parked, final_path.as_str())
                            .await
                            .map_err(remote_error)
                            .map(|_| ())
                    }))
                    .await;
            }
            return Err(Issue::Exists);
        }
        if let Some(parked) = backup_path.as_deref() {
            let _ = stop
                .online(timed(async {
                    transfer
                        .client
                        .remove(parked)
                        .await
                        .map_err(remote_error)
                        .map(|_| ())
                }))
                .await;
        }
        if policy == ConflictPolicy::Skip {
            reserved_names.insert(name.to_owned());
        }
        stage.entries.clear();
        outcome.completed += 1;
    }
    Ok(())
}

pub(super) async fn upload(
    client: &RawSftpSession,
    stop: &Stop,
    directory: &str,
    sources: Vec<PathBuf>,
    policy: ConflictPolicy,
    mut notify: impl FnMut(Progress) + Send,
) -> Outcome {
    let mut outcome = Outcome::default();
    let mut stage = RemoteStage {
        path: String::new(),
        entries: Vec::new(),
    };
    let preflight = stop
        .run(async {
            canonical(client, directory).await?;
            let mut names = HashSet::new();
            for source in &sources {
                let name = item_name(source)?;
                outcome.item = Some(name.to_owned());
                if !source.is_absolute() || (policy == ConflictPolicy::Fail && !names.insert(name))
                {
                    return Err(Issue::InvalidPath);
                }
                if policy == ConflictPolicy::Fail {
                    available(client, &join(directory, name)?).await?;
                }
            }
            stage.path = join(
                directory,
                &format!(".nodalstudio-transfer-{}", Uuid::new_v4().simple()),
            )?;
            Ok(())
        })
        .await;
    if let Err(issue) = preflight {
        outcome.issue = Some(issue);
        return outcome;
    }
    if let Err(issue) = stop
        .online(timed(async {
            client
                .mkdir(stage.path.as_str(), private_mode(0o700))
                .await
                .map_err(remote_error)
                .map(|_| ())
        }))
        .await
    {
        if matches!(issue, Issue::Timeout | Issue::Offline | Issue::Connection) {
            outcome.residue = Some(stage.path);
        }
        outcome.issue = Some(issue);
        return outcome;
    }

    let mut transfer = Transfer::new(client, &mut notify);
    outcome.issue = upload_items(
        &mut transfer,
        stop,
        directory,
        sources,
        policy,
        &mut stage,
        &mut outcome,
    )
    .await
    .err();
    transfer.finish();
    let cleanup = tokio::time::timeout(CLEANUP_TIMEOUT, stop.online(stage.clean(client))).await;
    if !matches!(cleanup, Ok(Ok(()))) {
        outcome.residue = Some(stage.path);
    }
    outcome
}

fn open_destination(path: &Path) -> Result<Dir> {
    if !path.is_absolute() {
        return Err(Issue::InvalidPath);
    }
    // Follow a symlink on the user-chosen destination itself (e.g. `/tmp` on
    // macOS); all entries created or moved inside it still enforce no-follow.
    let flags =
        rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::DIRECTORY | rustix::fs::OFlags::CLOEXEC;
    let fd = rustix::fs::open(path, flags, rustix::fs::Mode::empty())
        .map_err(|error| local_error(error.into()))?;
    Ok(Dir::from_std_file(std::fs::File::from(fd)))
}

fn local_available(destination: &Dir, name: &str) -> Result<()> {
    match destination.symlink_metadata(name) {
        Ok(_) => Err(Issue::Exists),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(local_error(error)),
    }
}

pub(super) async fn download(
    client: &RawSftpSession,
    stop: &Stop,
    path: &str,
    expected: RemotePathKind,
    destination: &Path,
    mut notify: impl FnMut(Progress) + Send,
) -> Outcome {
    let mut outcome = Outcome::default();
    let prepared = (|| {
        let name = base_name(path)?;
        outcome.item = Some(name.to_owned());
        let parent = open_destination(destination)?;
        local_available(&parent, name)?;
        let temp = format!(".nodalstudio-transfer-{}", Uuid::new_v4().simple());
        let stage = private_directory(&parent, &temp)?;
        Ok((name, parent, temp, stage))
    })();
    let (name, parent, temp, stage) = match prepared {
        Ok(prepared) => prepared,
        Err(issue) => {
            outcome.issue = Some(issue);
            return outcome;
        }
    };
    let mut transfer = Transfer::new(client, &mut notify);
    outcome.issue = stop
        .run(transfer.download_entry(stop, path, &stage, name, 0, Some(expected)))
        .await
        .err();
    if outcome.issue.is_none() {
        let committed = stop
            .run(async {
                rustix::fs::renameat_with(
                    &stage,
                    name,
                    &parent,
                    name,
                    rustix::fs::RenameFlags::NOREPLACE,
                )
                .map_err(|error| local_error(error.into()))
            })
            .await;
        outcome.issue = committed.err();
        outcome.completed = usize::from(outcome.issue.is_none());
    }
    transfer.finish();
    if stage.remove_open_dir_all().is_err() {
        outcome.residue = Some(destination.join(temp).to_string_lossy().into_owned());
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tokio::sync::watch;
    use tokio_util::sync::CancellationToken;

    fn staging_is_empty(directory: &Path) -> bool {
        directory.read_dir().unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".nodalstudio-transfer-")
        })
    }

    #[test]
    fn open_destination_follows_symlinked_directory_and_rejects_files() {
        let root = tempfile::tempdir().unwrap();
        let target_dir = root.path().join("real-dir");
        let file = root.path().join("file.txt");
        let dir_link = root.path().join("dir-link");
        let file_link = root.path().join("file-link");
        fs::create_dir(&target_dir).unwrap();
        fs::write(&file, b"hello").unwrap();
        std::os::unix::fs::symlink(&target_dir, &dir_link).unwrap();
        std::os::unix::fs::symlink(&file, &file_link).unwrap();

        assert!(open_destination(&dir_link).is_ok());
        assert!(open_destination(&file_link).is_err());
        assert_eq!(
            open_destination(Path::new("relative")).err(),
            Some(Issue::InvalidPath)
        );
    }

    #[test]
    fn transfer_paths_require_literal_absolute_components() {
        assert_eq!(absolute_path("/远程项目/a 'b'.txt"), Ok(()));
        for path in [
            "",
            "relative",
            "~/file",
            "/project/../secrets",
            "/project//file",
            "/a\0b",
        ] {
            assert_eq!(absolute_path(path), Err(Issue::InvalidPath));
        }
        assert_eq!(name_component("../outside"), Err(Issue::InvalidPath));
    }

    #[tokio::test]
    #[ignore = "run python3 Scripts/fixtures/ssh-screenshot/check.py"]
    #[expect(
        clippy::too_many_lines,
        reason = "Exercise transfers and conflicts in one SSH session"
    )]
    async fn transfers_files_and_folders_over_the_terminal_connection() {
        let fixture = PathBuf::from(std::env::var_os("NODAL_TEST_SCREENSHOT_FIXTURE").unwrap());
        let sftp = open_sftp(&fixture.join("master")).await.unwrap();
        let client = &sftp.client;
        let data = tempfile::tempdir_in(&fixture).unwrap();
        let base = data.path().canonicalize().unwrap();
        let source = base.join("本机工程 'demo'");
        let remote = base.join("remote");
        let output = base.join("download");
        let local_file = base.join("data $(literal).dat");
        fs::create_dir_all(source.join("empty")).unwrap();
        fs::create_dir(&remote).unwrap();
        fs::create_dir(&output).unwrap();
        let bytes: Vec<u8> = (0..=255).cycle().take(3 * 1024 * 1024 + 17).collect();
        fs::write(&local_file, &bytes).unwrap();
        fs::write(source.join(".hidden"), b"hidden\n").unwrap();
        let (_online, offline) = watch::channel(false);
        let (_pause_tx, paused) = watch::channel(false);
        let stop = Stop {
            user: CancellationToken::new(),
            session: CancellationToken::new(),
            offline,
            paused,
        };
        let remote_dir = remote.to_str().unwrap();
        let mut sent = 0;
        let uploaded = upload(
            client,
            &stop,
            remote_dir,
            vec![source.clone(), local_file.clone()],
            ConflictPolicy::Fail,
            |progress| sent = progress.bytes,
        )
        .await;
        assert_eq!(uploaded.completed, 2, "{uploaded:?}");
        assert_eq!(uploaded.issue, None);
        assert_eq!(sent, bytes.len() as u64 + 7);
        assert_eq!(
            fs::read(remote.join(local_file.file_name().unwrap())).unwrap(),
            bytes
        );
        assert!(staging_is_empty(&remote));

        let remote_folder = remote.join(source.file_name().unwrap());
        let downloaded = download(
            client,
            &stop,
            remote_folder.to_str().unwrap(),
            RemotePathKind::Directory,
            &output,
            |_| {},
        )
        .await;
        assert_eq!(downloaded.completed, 1, "{downloaded:?}");
        assert!(
            output
                .join(source.file_name().unwrap())
                .join("empty")
                .is_dir()
        );
        assert_eq!(
            fs::read(output.join(source.file_name().unwrap()).join(".hidden")).unwrap(),
            b"hidden\n"
        );
        let remote_file = remote.join(local_file.file_name().unwrap());
        let downloaded = download(
            client,
            &stop,
            remote_file.to_str().unwrap(),
            RemotePathKind::File,
            &output,
            |_| {},
        )
        .await;
        assert_eq!(downloaded.completed, 1, "{downloaded:?}");
        assert_eq!(
            fs::read(output.join(local_file.file_name().unwrap())).unwrap(),
            bytes
        );
        assert_eq!(
            download(
                client,
                &stop,
                remote_file.to_str().unwrap(),
                RemotePathKind::File,
                &output,
                |_| {}
            )
            .await
            .issue,
            Some(Issue::Exists)
        );
        assert_eq!(
            upload(
                client,
                &stop,
                remote_dir,
                vec![local_file.clone()],
                ConflictPolicy::Fail,
                |_| {}
            )
            .await
            .issue,
            Some(Issue::Exists)
        );
        let renamed = upload(
            client,
            &stop,
            remote_dir,
            vec![local_file.clone()],
            ConflictPolicy::Rename,
            |_| {},
        )
        .await;
        assert_eq!(renamed.issue, None, "{renamed:?}");
        assert_eq!(renamed.completed, 1);
        let expected_renamed = {
            let (stem, ext) =
                split_conflict_name(local_file.file_name().unwrap().to_str().unwrap());
            format!("{stem} (1){ext}")
        };
        assert_eq!(renamed.item.as_deref(), Some(expected_renamed.as_str()));
        assert_eq!(fs::read(remote.join(&expected_renamed)).unwrap(), bytes);

        // Counterexample regression: duplicate basenames from two different local folders
        // in one batch must stage cleanly without colliding under ConflictPolicy::Rename.
        let dup_a = base.join("dup-a");
        let dup_b = base.join("dup-b");
        fs::create_dir(&dup_a).unwrap();
        fs::create_dir(&dup_b).unwrap();
        let dup_file_a = dup_a.join("config.yaml");
        let dup_file_b = dup_b.join("config.yaml");
        fs::write(&dup_file_a, b"v1").unwrap();
        fs::write(&dup_file_b, b"v2").unwrap();
        let batch = upload(
            client,
            &stop,
            remote_dir,
            vec![dup_file_a, dup_file_b.clone()],
            ConflictPolicy::Rename,
            |_| {},
        )
        .await;
        assert_eq!(batch.issue, None, "{batch:?}");
        assert_eq!(batch.completed, 2);
        assert_eq!(fs::read(remote.join("config.yaml")).unwrap(), b"v1");
        assert_eq!(fs::read(remote.join("config (1).yaml")).unwrap(), b"v2");

        // Overwrite replaces existing regular file atomically, but refuses to overwrite a directory.
        let overwritten = upload(
            client,
            &stop,
            remote_dir,
            vec![dup_file_b],
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await;
        assert_eq!(overwritten.issue, None, "{overwritten:?}");
        assert_eq!(fs::read(remote.join("config.yaml")).unwrap(), b"v2");

        let dir_collision = base.join("dir-collision");
        fs::create_dir(&dir_collision).unwrap();
        let file_named_like_remote_folder = dir_collision.join(remote_folder.file_name().unwrap());
        fs::write(&file_named_like_remote_folder, b"cannot overwrite dir").unwrap();
        let refused_dir_overwrite = upload(
            client,
            &stop,
            remote_dir,
            vec![file_named_like_remote_folder],
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await;
        assert_eq!(refused_dir_overwrite.issue, Some(Issue::Exists));
        assert!(remote_folder.is_dir());

        rejects_links_and_cleans_up(client, &stop, &remote_folder, &local_file, &output).await;
    }

    async fn rejects_links_and_cleans_up(
        client: &RawSftpSession,
        stop: &Stop,
        remote_folder: &Path,
        local_file: &Path,
        output: &Path,
    ) {
        let symlink = remote_folder.join("link");
        std::os::unix::fs::symlink(local_file, &symlink).unwrap();
        let refused = download(
            client,
            stop,
            symlink.to_str().unwrap(),
            RemotePathKind::File,
            output,
            |_| {},
        )
        .await;
        assert_eq!(refused.issue, Some(Issue::UnsupportedItem));
        assert!(!output.join("link").exists());
        assert!(staging_is_empty(output));

        let remote = remote_folder.parent().unwrap();
        let remote_dir = remote.to_str().unwrap();
        let rejected_folder = local_file.parent().unwrap().join("with-link");
        fs::create_dir(&rejected_folder).unwrap();
        fs::write(rejected_folder.join("normal.txt"), b"normal").unwrap();
        std::os::unix::fs::symlink(local_file, rejected_folder.join("link")).unwrap();
        let refused = upload(
            client,
            stop,
            remote_dir,
            vec![rejected_folder.clone()],
            ConflictPolicy::Fail,
            |_| {},
        )
        .await;
        assert_eq!(refused.issue, Some(Issue::UnsupportedItem));
        assert!(!remote.join("with-link").exists());
        assert!(staging_is_empty(remote));

        let cancelled = upload(
            client,
            stop,
            remote_dir,
            vec![rejected_folder],
            ConflictPolicy::Fail,
            |_| {
                stop.user.cancel();
            },
        )
        .await;
        assert_eq!(cancelled.issue, Some(Issue::Cancelled));
        assert_eq!(cancelled.residue, None);
        assert!(staging_is_empty(remote));
    }
}
