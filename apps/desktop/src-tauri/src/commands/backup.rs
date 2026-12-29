//! Settings file and portable backup import/export commands.

#[allow(clippy::wildcard_imports)]
use crate::*;
use std::io::{self, BufWriter, Read, Seek, Write};

const MAX_PORTABLE_BACKUP_BYTES: u64 = 100 * 1024 * 1024;
const BACKUP_TOO_LARGE: &str = "A portable backup cannot exceed 100 MiB.";
const BACKUP_READ_ERROR: &str = "Unable to read the portable backup file.";
const BACKUP_WRITE_ERROR: &str = "Unable to write the portable backup file.";

#[tauri::command]
pub(crate) async fn export_settings_file(
    input: SettingsFileInput,
    state: State<'_, AppState>,
) -> Result<SettingsFileReceipt, String> {
    let path = validate_settings_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    let mut bundle = SettingsExportBundle {
        format_version: settings_model::SETTINGS_SCHEMA_VERSION,
        exported_at: Utc::now().to_rfc3339(),
        app: state
            .store
            .get_app_settings()
            .await
            .map_err(safe_store_error)?,
        sources: state
            .store
            .list_data_source_settings()
            .await
            .map_err(safe_store_error)?,
    };
    bundle.sanitize();
    let payload = serde_json::to_string_pretty(&bundle)
        .map_err(|_| "Unable to serialize the non-sensitive settings bundle.".to_owned())?;
    fs::write(&path, format!("{payload}\n"))
        .map_err(|_| "Unable to write the settings export file.".to_owned())?;
    Ok(SettingsFileReceipt {
        path: path.to_string_lossy().into_owned(),
        source_settings: bundle.sources.len(),
    })
}

#[tauri::command]
pub(crate) async fn import_settings_file(
    app: tauri::AppHandle,
    input: SettingsFileInput,
    state: State<'_, AppState>,
    adaptation: State<'_, local_adaptation::LocalAdaptation>,
    semantic_index: State<'_, local_semantic_index::LocalSemanticIndex>,
    external_mcp: State<'_, commands::external_mcp::ExternalMcpState>,
) -> Result<SettingsFileReceipt, String> {
    let receipt =
        import_settings_file_inner(input, &state, &adaptation, &semantic_index, &external_mcp)
            .await?;
    if semantic_index.generation().is_some() && !*state.subscribe_offline().borrow() {
        local_semantic_pack::trigger_background_download(app);
    }
    Ok(receipt)
}

async fn import_settings_file_inner(
    input: SettingsFileInput,
    state: &AppState,
    adaptation: &local_adaptation::LocalAdaptation,
    semantic_index: &local_semantic_index::LocalSemanticIndex,
    external_mcp: &commands::external_mcp::ExternalMcpState,
) -> Result<SettingsFileReceipt, String> {
    let path = validate_settings_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    if fs::metadata(&path).map_or(true, |metadata| metadata.len() > 2 * 1024 * 1024) {
        return Err("Choose an existing settings JSON file smaller than 2 MB.".into());
    }
    let payload = fs::read_to_string(&path)
        .map_err(|_| "Unable to read the settings import file.".to_owned())?;
    let mut bundle: SettingsExportBundle = serde_json::from_str(&payload)
        .map_err(|_| "The settings import file is invalid.".to_owned())?;
    bundle
        .validate()
        .map_err(|error| format!("Invalid settings import: {error}"))?;
    bundle.sanitize();
    state
        .store
        .save_app_settings(&bundle.app)
        .await
        .map_err(safe_store_error)?;
    let policy = crate::write_guard::active_organization_policy(&state.store).await?;
    let effective = apply_policy(bundle.app, None, &policy);
    adaptation
        .set_enabled(effective.app.privacy.local_adaptation)
        .await;
    semantic_index
        .set_enabled(effective.app.privacy.local_semantic_search)
        .await;
    state.notify_offline(effective.app.privacy.offline_mode);
    let _ = external_mcp.sync_with_settings(&state.store).await;
    for source in &mut bundle.sources {
        let local = state
            .store
            .get_data_source_settings(source.source_id)
            .await
            .map_err(safe_store_error)?;
        source.preserve_local_bindings(&local);
        state
            .store
            .save_data_source_settings(source)
            .await
            .map_err(safe_store_error)?;
    }
    Ok(SettingsFileReceipt {
        path: path.to_string_lossy().into_owned(),
        source_settings: bundle.sources.len(),
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn preview_settings_file(
    input: SettingsFileInput,
) -> Result<SettingsFilePreview, String> {
    let path = validate_settings_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    if fs::metadata(&path).map_or(true, |metadata| metadata.len() > 2 * 1024 * 1024) {
        return Err("Choose an existing settings JSON file smaller than 2 MB.".into());
    }
    let payload = fs::read_to_string(path)
        .map_err(|_| "Unable to read the settings import file.".to_owned())?;
    let mut bundle: SettingsExportBundle = serde_json::from_str(&payload)
        .map_err(|_| "The settings import file is invalid.".to_owned())?;
    bundle
        .validate()
        .map_err(|error| format!("Invalid settings import: {error}"))?;
    bundle.sanitize();
    Ok(SettingsFilePreview {
        format_version: bundle.format_version,
        exported_at: bundle.exported_at,
        source_settings: bundle.sources.len(),
        replaces_app_settings: true,
        credentials_included: false,
    })
}

pub(crate) fn validate_settings_file_path(value: &str) -> Result<std::path::PathBuf, String> {
    let path = std::path::PathBuf::from(value.trim());
    if !path.is_absolute()
        || path.extension().and_then(std::ffi::OsStr::to_str) != Some("json")
        || path.parent().is_none_or(|parent| !parent.is_dir())
    {
        return Err("Choose an absolute .json path inside an existing directory.".into());
    }
    Ok(path)
}

#[tauri::command]
#[allow(clippy::too_many_lines)]
pub(crate) async fn export_portable_backup(
    input: BackupFileInput,
    state: State<'_, AppState>,
) -> Result<BackupReceipt, String> {
    let source_id = input
        .source_id
        .ok_or_else(|| "Choose an active data source before exporting a backup.".to_owned())?;
    let path = validate_backup_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    let snapshots = state
        .store
        .list_snapshot_models(source_id)
        .await
        .map_err(safe_store_error)?;
    let mut change_sets = std::collections::BTreeMap::new();
    for snapshot in &snapshots {
        for change_set in state
            .store
            .change_sets_for_snapshot(snapshot.id)
            .await
            .map_err(safe_store_error)?
        {
            change_sets.insert(change_set.id, change_set);
        }
    }
    let saved_views = state
        .store
        .list_views(source_id)
        .await
        .map_err(safe_store_error)?;
    let mut layouts = Vec::new();
    if let Some(layout) = state
        .store
        .get_layout(source_id, None)
        .await
        .map_err(safe_store_error)?
    {
        layouts.push(layout);
    }
    for view in &saved_views {
        if let Some(layout) = state
            .store
            .get_layout(source_id, Some(view.id))
            .await
            .map_err(safe_store_error)?
        {
            layouts.push(layout);
        }
    }
    let mut source_settings = state
        .store
        .get_data_source_settings(source_id)
        .await
        .map_err(safe_store_error)?;
    source_settings.ai.credential_configured = false;
    source_settings.cloud.credential_configured = false;
    let bundle = PortableBackup {
        format_version: settings_model::SETTINGS_SCHEMA_VERSION,
        exported_at: Utc::now().to_rfc3339(),
        source_id,
        source_profile: state
            .store
            .get_data_source(source_id)
            .await
            .map_err(safe_store_error)?
            .map(|mut profile| {
                profile.sqlite = None;
                profile
            }),
        source_settings,
        snapshots,
        change_sets: change_sets.into_values().collect(),
        annotations: state
            .store
            .list_annotations(source_id)
            .await
            .map_err(safe_store_error)?,
        domain_groups: state
            .store
            .list_domain_groups(source_id)
            .await
            .map_err(safe_store_error)?,
        saved_views,
        layouts,
        provenance: state
            .store
            .list_change_provenance(source_id)
            .await
            .map_err(safe_store_error)?,
        lineage: state
            .store
            .list_lineage(source_id)
            .await
            .map_err(safe_store_error)?,
        logical_relationships: state
            .store
            .list_logical_relationships(source_id)
            .await
            .map_err(safe_store_error)?,
        ignored_relationship_inferences: state
            .store
            .list_ignored_relationship_inferences(source_id)
            .await
            .map_err(safe_store_error)?,
    };
    tokio::task::spawn_blocking(move || {
        write_portable_backup(&path, bundle, MAX_PORTABLE_BACKUP_BYTES)
    })
    .await
    .map_err(|_| BACKUP_WRITE_ERROR)?
}

#[tauri::command]
pub(crate) async fn import_portable_backup(
    input: BackupFileInput,
    state: State<'_, AppState>,
) -> Result<BackupReceipt, String> {
    let path = validate_backup_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    let mut bundle = read_portable_backup(path.clone()).await?;
    bundle.source_settings.ai.credential_configured = false;
    bundle.source_settings.cloud.credential_configured = false;
    state
        .store
        .import_portable_model(&bundle)
        .await
        .map_err(safe_store_error)?;
    Ok(backup_receipt(&path, &bundle))
}

#[tauri::command]
pub(crate) async fn preview_portable_backup(
    input: BackupFileInput,
    state: State<'_, AppState>,
) -> Result<BackupPreview, String> {
    let path = validate_backup_file_path(&input.path)?;
    let _access = file_access::access(&path)?;
    let bundle = read_portable_backup(path).await?;
    let database = bundle.snapshots.first().map(|snapshot| &snapshot.database);
    Ok(BackupPreview {
        format_version: bundle.format_version,
        exported_at: bundle.exported_at,
        source_id: bundle.source_id,
        source_label: bundle
            .source_profile
            .as_ref()
            .map(|profile| profile.display_name.clone()),
        database_name: database.map(|database| database.name.clone()),
        database_type: database.map(|database| database.database_type),
        snapshots: bundle.snapshots.len(),
        annotations: bundle.annotations.len(),
        saved_views: bundle.saved_views.len(),
        will_update_existing_source: state
            .store
            .get_data_source(bundle.source_id)
            .await
            .map_err(safe_store_error)?
            .is_some(),
        conflict_strategy: "Local connection and service settings are preserved. New sources stay offline until configured. Cross-source ID conflicts reject the entire import.",
    })
}

fn backup_receipt(path: &Path, bundle: &PortableBackup) -> BackupReceipt {
    BackupReceipt {
        path: path.to_string_lossy().into_owned(),
        snapshots: bundle.snapshots.len(),
        annotations: bundle.annotations.len(),
        saved_views: bundle.saved_views.len(),
    }
}

async fn read_portable_backup(path: std::path::PathBuf) -> Result<PortableBackup, String> {
    tokio::task::spawn_blocking(move || {
        if !path.is_file() {
            return Err(BACKUP_READ_ERROR.into());
        }
        let file = fs::File::open(path).map_err(|_| BACKUP_READ_ERROR)?;
        decode_portable_backup(&file, MAX_PORTABLE_BACKUP_BYTES)
    })
    .await
    .map_err(|_| BACKUP_READ_ERROR)?
}

fn decode_portable_backup(file: &fs::File, limit: u64) -> Result<PortableBackup, String> {
    let metadata = file.metadata().map_err(|_| BACKUP_READ_ERROR)?;
    if !metadata.is_file() {
        return Err(BACKUP_READ_ERROR.into());
    }
    if metadata.len() > limit {
        return Err(BACKUP_TOO_LARGE.into());
    }
    // Read one byte beyond the boundary in case the file grew after metadata().
    let mut payload = Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or(0) + 1);
    file.take(limit + 1)
        .read_to_end(&mut payload)
        .map_err(|_| BACKUP_READ_ERROR)?;
    if payload.len() as u64 > limit {
        return Err(BACKUP_TOO_LARGE.into());
    }
    let bundle = serde_json::from_slice(&payload).map_err(|_| "The portable backup is invalid.")?;
    validate_portable_backup(&bundle)?;
    Ok(bundle)
}

struct BackupWriter<W> {
    inner: W,
    remaining: u64,
}

impl<W: Write> Write for BackupWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.remaining {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let written = self.inner.write(bytes)?;
        self.remaining -= written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn write_portable_backup(
    path: &Path,
    bundle: PortableBackup,
    limit: u64,
) -> Result<BackupReceipt, String> {
    publish_backup(path, limit, move |file| {
        let mut writer = BackupWriter {
            inner: BufWriter::new(file),
            remaining: limit,
        };
        serde_json::to_writer(&mut writer, &bundle).map_err(|error| {
            match error.io_error_kind() {
                Some(io::ErrorKind::FileTooLarge) => BACKUP_TOO_LARGE,
                Some(_) => BACKUP_WRITE_ERROR,
                None => "Unable to serialize the portable model backup.",
            }
        })?;
        writer.flush().map_err(|_| BACKUP_WRITE_ERROR.to_owned())
    })
}

// A sandboxed save panel can grant just the target file. Foundation provides
// a private directory on the same volume without requiring sibling access.
#[cfg(all(target_os = "macos", any(feature = "mac-app-store", test)))]
struct ReplacementDirectory(std::path::PathBuf);

#[cfg(all(target_os = "macos", any(feature = "mac-app-store", test)))]
impl ReplacementDirectory {
    fn new(path: &Path) -> Result<Self, String> {
        use objc2_foundation::{
            NSFileManager, NSSearchPathDirectory, NSSearchPathDomainMask, NSURL,
        };
        let target = NSURL::from_file_path(path).ok_or(BACKUP_WRITE_ERROR)?;
        let dir = NSFileManager::defaultManager()
            .URLForDirectory_inDomain_appropriateForURL_create_error(
                NSSearchPathDirectory::ItemReplacementDirectory,
                NSSearchPathDomainMask::UserDomainMask,
                Some(&target),
                true,
            )
            .map_err(|_| BACKUP_WRITE_ERROR)?;
        Ok(Self(dir.to_file_path().ok_or(BACKUP_WRITE_ERROR)?))
    }
}

#[cfg(all(target_os = "macos", any(feature = "mac-app-store", test)))]
impl Drop for ReplacementDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn publish_backup(
    path: &Path,
    limit: u64,
    write: impl FnOnce(&mut fs::File) -> Result<(), String>,
) -> Result<BackupReceipt, String> {
    #[cfg(all(target_os = "macos", feature = "mac-app-store"))]
    let directory = ReplacementDirectory::new(path)?;
    #[cfg(all(target_os = "macos", feature = "mac-app-store"))]
    let parent = directory.0.as_path();
    #[cfg(not(all(target_os = "macos", feature = "mac-app-store")))]
    let parent = path.parent().ok_or(BACKUP_WRITE_ERROR)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|_| BACKUP_WRITE_ERROR)?;
    let file = staged.as_file_mut();
    write(file)?;
    file.sync_all().map_err(|_| BACKUP_WRITE_ERROR)?;
    file.rewind().map_err(|_| BACKUP_READ_ERROR)?;
    // Verify the bytes on disk with the preview/import decoder before replacing
    // any existing backup. Dropping the temporary file cleans up all failures.
    let receipt = backup_receipt(path, &decode_portable_backup(file, limit)?);
    // A rename can replace a read-only file in a writable directory on Unix.
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.permissions().readonly() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        _ => return Err(BACKUP_WRITE_ERROR.into()),
    }
    staged.persist(path).map_err(|_| BACKUP_WRITE_ERROR)?;
    Ok(receipt)
}

pub(crate) fn validate_backup_file_path(value: &str) -> Result<std::path::PathBuf, String> {
    let path = std::path::PathBuf::from(value.trim());
    let extension = path.extension().and_then(std::ffi::OsStr::to_str);
    if !path.is_absolute()
        || !matches!(extension, Some("nodalmodel" | "sqlaimodel"))
        || path.parent().is_none_or(|parent| !parent.is_dir())
    {
        return Err("Choose an absolute .nodalmodel path inside an existing directory.".into());
    }
    Ok(path)
}

pub(crate) fn validate_portable_backup(bundle: &PortableBackup) -> Result<(), String> {
    let snapshot_ids = bundle
        .snapshots
        .iter()
        .map(|snapshot| snapshot.id)
        .collect::<BTreeSet<_>>();
    let change_set_ids = bundle
        .change_sets
        .iter()
        .map(|change_set| change_set.id)
        .collect::<BTreeSet<_>>();
    if bundle.format_version != settings_model::SETTINGS_SCHEMA_VERSION
        || bundle.source_settings.source_id != bundle.source_id
        || bundle
            .source_profile
            .as_ref()
            .is_some_and(|profile| profile.id != bundle.source_id)
        || bundle
            .snapshots
            .iter()
            .any(|snapshot| snapshot.source_id != bundle.source_id)
        || bundle
            .annotations
            .iter()
            .any(|annotation| annotation.source_id != bundle.source_id)
        || bundle
            .domain_groups
            .iter()
            .any(|group| group.source_id != bundle.source_id)
        || bundle
            .saved_views
            .iter()
            .any(|view| view.source_id != bundle.source_id)
        || bundle
            .layouts
            .iter()
            .any(|layout| layout.source_id != bundle.source_id)
        || bundle
            .logical_relationships
            .iter()
            .any(|relationship| relationship.source_id != bundle.source_id)
        || bundle
            .ignored_relationship_inferences
            .iter()
            .any(|ignored| ignored.source_id != bundle.source_id)
        || bundle.change_sets.iter().any(|change_set| {
            !snapshot_ids.contains(&change_set.before_snapshot_id)
                || !snapshot_ids.contains(&change_set.after_snapshot_id)
        })
        || bundle
            .provenance
            .iter()
            .any(|provenance| !change_set_ids.contains(&provenance.change_set_id))
    {
        return Err(
            "The portable backup has an unsupported version, mixed source IDs, or broken references."
                .into(),
        );
    }
    bundle
        .source_settings
        .validate()
        .map_err(|error| format!("Invalid source settings in backup: {error}"))
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn sandbox_backup_directory_supports_same_volume_replacement_and_cleanup() {
    use std::os::unix::fs::MetadataExt;
    let destination = tempfile::tempdir().unwrap();
    let path = destination.path().join("模型.nodalmodel");
    for bytes in [b"one", b"two"] {
        let dir = ReplacementDirectory::new(&path).unwrap();
        let temporary = dir.0.clone();
        assert_eq!(
            fs::metadata(&temporary).unwrap().dev(),
            fs::metadata(destination.path()).unwrap().dev()
        );
        let mut staged = tempfile::NamedTempFile::new_in(&temporary).unwrap();
        staged.write_all(bytes).unwrap();
        staged.persist(&path).unwrap();
        drop(dir);
        assert!(!temporary.exists());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;

    fn sample_backup() -> PortableBackup {
        let source_id = Uuid::new_v4();
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "例子".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![],
        );
        snapshot.canonicalize().unwrap();
        PortableBackup {
            format_version: settings_model::SETTINGS_SCHEMA_VERSION,
            exported_at: Utc::now().to_rfc3339(),
            source_id,
            source_profile: None,
            source_settings: DataSourceSettings::defaults_for(source_id),
            snapshots: vec![snapshot],
            change_sets: vec![],
            annotations: vec![],
            domain_groups: vec![],
            saved_views: vec![],
            layouts: vec![],
            provenance: vec![],
            lineage: vec![],
            logical_relationships: vec![],
            ignored_relationship_inferences: vec![],
        }
    }

    #[tokio::test]
    async fn portable_backup_boundary_round_trips_and_oversize_keeps_last_good_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.nodalmodel");
        let mut bundle = sample_backup();
        // Run both sides of the exact byte boundary with small real JSON documents.
        let limit = serde_json::to_vec(&bundle).unwrap().len() as u64 + 1;
        for size in [limit - 1, limit] {
            let receipt = write_portable_backup(&path, bundle.clone(), limit).unwrap();
            assert_eq!(receipt.snapshots, 1);
            assert_eq!(fs::metadata(&path).unwrap().len(), size);
            let preview = read_portable_backup(path.clone()).await.unwrap();
            assert_eq!(preview.snapshots, bundle.snapshots);
            let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
            store.import_portable_model(&preview).await.unwrap();
            assert_eq!(
                store.list_snapshot_models(bundle.source_id).await.unwrap(),
                bundle.snapshots
            );
            bundle.snapshots[0].database.name.push('x');
            bundle.snapshots[0].canonicalize().unwrap();
        }
        let good = fs::read(&path).unwrap();
        let oversized = serde_json::to_vec(&bundle).unwrap();
        assert_eq!(oversized.len() as u64, limit + 1);
        assert!(
            matches!(write_portable_backup(&path, bundle, limit), Err(reason) if reason == BACKUP_TOO_LARGE)
        );
        assert_eq!(fs::read(&path).unwrap(), good);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let other = dir.path().join("external.nodalmodel");
        fs::write(&other, oversized).unwrap();
        assert_eq!(
            decode_portable_backup(&fs::File::open(other).unwrap(), limit).unwrap_err(),
            BACKUP_TOO_LARGE
        );
    }

    #[test]
    fn portable_backup_accepts_exactly_one_hundred_mib() {
        let mut writer = BackupWriter {
            inner: io::sink(),
            remaining: MAX_PORTABLE_BACKUP_BYTES,
        };
        let chunk = vec![0_u8; 1024 * 1024];
        for _ in 0..99 {
            writer.write_all(&chunk).unwrap();
        }
        writer.write_all(&chunk[1..]).unwrap();
        assert_eq!(writer.remaining, 1);
        writer.write_all(&[0]).unwrap();
        assert_eq!(writer.remaining, 0);
        assert_eq!(
            writer.write_all(&[0]).unwrap_err().kind(),
            io::ErrorKind::FileTooLarge
        );
    }

    #[test]
    fn portable_backup_will_not_replace_a_read_only_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.nodalmodel");
        fs::write(&path, b"original").unwrap();
        let original = fs::metadata(&path).unwrap().permissions();
        let mut protected = original.clone();
        protected.set_readonly(true);
        fs::set_permissions(&path, protected).unwrap();
        let result = write_portable_backup(&path, sample_backup(), MAX_PORTABLE_BACKUP_BYTES);
        fs::set_permissions(&path, original).unwrap();
        assert!(matches!(result, Err(reason) if reason == BACKUP_WRITE_ERROR));
        assert_eq!(fs::read(&path).unwrap(), b"original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn portable_backup_write_and_validation_failures_leave_destination_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.nodalmodel");
        let mut bundle = sample_backup();
        let good = serde_json::to_vec(&bundle).unwrap();
        fs::write(&path, &good).unwrap();
        let partial = publish_backup(&path, MAX_PORTABLE_BACKUP_BYTES, |file| {
            file.write_all(b"partial").unwrap();
            Err(BACKUP_WRITE_ERROR.into())
        });
        assert!(matches!(partial, Err(reason) if reason == BACKUP_WRITE_ERROR));
        assert_eq!(fs::read(&path).unwrap(), good);
        let malformed = publish_backup(&path, MAX_PORTABLE_BACKUP_BYTES, |file| {
            file.write_all(b"{").unwrap();
            Ok(())
        });
        assert!(malformed.is_err());
        bundle.snapshots[0].source_id = Uuid::new_v4();
        assert!(write_portable_backup(&path, bundle, MAX_PORTABLE_BACKUP_BYTES).is_err());
        assert_eq!(fs::read(&path).unwrap(), good);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    async fn test_app_state() -> AppState {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(840)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        }
    }

    #[tokio::test]
    async fn import_settings_file_syncs_local_adaptation_and_offline_mode() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("settings.json");
        let mut app = AppSettings::default();
        app.privacy.local_adaptation = false;
        app.privacy.local_semantic_search = true;
        app.privacy.offline_mode = true;
        let bundle = SettingsExportBundle {
            format_version: settings_model::SETTINGS_SCHEMA_VERSION,
            exported_at: Utc::now().to_rfc3339(),
            app,
            sources: Vec::new(),
        };
        std::fs::write(&file, serde_json::to_string(&bundle).unwrap()).unwrap();

        let state = test_app_state().await;
        let offline_rx = state.subscribe_offline();
        let adaptation = local_adaptation::LocalAdaptation::new(dir.path(), true);
        let semantic_index = local_semantic_index::LocalSemanticIndex::new(dir.path(), false);
        let external_mcp = commands::external_mcp::ExternalMcpState::default();
        assert!(adaptation.generation().is_some());
        assert!(semantic_index.generation().is_none());

        import_settings_file_inner(
            SettingsFileInput {
                path: file.to_string_lossy().into_owned(),
            },
            &state,
            &adaptation,
            &semantic_index,
            &external_mcp,
        )
        .await
        .unwrap();

        assert!(adaptation.generation().is_none());
        assert!(semantic_index.generation().is_some());
        assert!(*offline_rx.borrow());

        // Re-importing with local_adaptation = true, local_semantic_search = false, and offline_mode = false syncs both flags.
        let mut app_enabled = AppSettings::default();
        app_enabled.privacy.local_adaptation = true;
        app_enabled.privacy.local_semantic_search = false;
        app_enabled.privacy.offline_mode = false;
        let bundle_enabled = SettingsExportBundle {
            format_version: settings_model::SETTINGS_SCHEMA_VERSION,
            exported_at: Utc::now().to_rfc3339(),
            app: app_enabled,
            sources: Vec::new(),
        };
        std::fs::write(&file, serde_json::to_string(&bundle_enabled).unwrap()).unwrap();

        import_settings_file_inner(
            SettingsFileInput {
                path: file.to_string_lossy().into_owned(),
            },
            &state,
            &adaptation,
            &semantic_index,
            &external_mcp,
        )
        .await
        .unwrap();

        assert!(adaptation.generation().is_some());
        assert!(semantic_index.generation().is_none());
        assert!(!*offline_rx.borrow());
    }
}
