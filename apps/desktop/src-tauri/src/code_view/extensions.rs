//! Extension storage and capability checks for the macOS Code workspace.
#[cfg(not(feature = "code-syntax-only"))]
pub(crate) mod open_vsx;
pub(crate) mod syntax_catalog;

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::RwLock,
};

#[cfg(not(feature = "code-syntax-only"))]
use rustix::fs::{CWD, RenameFlags, renameat_with};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;
#[cfg(not(feature = "code-syntax-only"))]
use {
    std::{fs::OpenOptions, io::Write},
    zip::ZipArchive,
};

use super::review::ReviewState;
#[cfg(not(feature = "code-syntax-only"))]
use crate::file_access::{SelectionKind, pick_workspace_path_from};
#[cfg(not(feature = "code-syntax-only"))]
use crate::{AppState, effective_settings};

#[cfg(not(feature = "code-syntax-only"))]
const OFFLINE: &str = "openVsxOffline";
const INVALID: &str = "extensionInvalid";
const LIMIT: &str = "extensionLimit";
const STORAGE: &str = "extensionStorage";
const DISABLED: &str = "extensionDisabled";
const UNSUPPORTED: &str = "extensionUnsupported";
const CHANGED: &str = "extensionChanged";
#[cfg(not(feature = "code-syntax-only"))]
const MAX_ARCHIVE: u64 = 32 * 1024 * 1024;
#[cfg(not(feature = "code-syntax-only"))]
const MAX_UNPACKED: u64 = 64 * 1024 * 1024;
const MAX_ENTRY: u64 = 2 * 1024 * 1024;
#[cfg(not(feature = "code-syntax-only"))]
const MAX_INSTALLED: usize = 32;
static STORAGE_LOCK: RwLock<()> = RwLock::new(());
#[cfg(feature = "code-syntax-only")]
const STORAGE_DIRECTORY: &str = "code-syntax-extensions";
#[cfg(not(feature = "code-syntax-only"))]
const STORAGE_DIRECTORY: &str = "code-extensions-preview";
#[cfg(not(feature = "code-syntax-only"))]
const ESLINT_ID: &str = "dbaeumer.vscode-eslint";
#[cfg(not(feature = "code-syntax-only"))]
const ESLINT_VERSION: &str = "3.0.34";
#[cfg(not(feature = "code-syntax-only"))]
const ESLINT_ARCHIVE_SHA256: &str =
    "ca5334d46f6a39079e751ef4601bfc9f86bc3a46483e87291ec609239d161308";
#[cfg(not(feature = "code-syntax-only"))]
const ESLINT_SERVER: &str = "server/out/eslintServer.js";
#[cfg(not(feature = "code-syntax-only"))]
const ESLINT_SERVER_SHA256: &str =
    "baf39a57d3e04d63140a1d606b76042ccca304309846b2b0374c60d1caacbdb2";
#[cfg(not(feature = "code-syntax-only"))]
const PYTHON_DEBUGGER_ID: &str = "ms-python.debugpy";
#[cfg(not(feature = "code-syntax-only"))]
const PYTHON_DEBUGGER_VERSION: &str = "2026.6.0";
#[cfg(not(feature = "code-syntax-only"))]
const PYTHON_DEBUGGER_SHA256: &str =
    "a5b8169877cbc836b997d7066e8dac164484c976df1c76cd6c0b0ef66a0163a2";
#[cfg(not(feature = "code-syntax-only"))]
const PYTHON_DEBUGGER_ARCHIVE: &str = "debugpy.vsix";
#[cfg(not(feature = "code-syntax-only"))]
const PYTHON_ADAPTER: &str = "extension/bundled/libs/debugpy/adapter";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    name: String,
    publisher: String,
    version: String,
    display_name: Option<String>,
    description: Option<String>,
    engines: Engines,
    main: Option<String>,
    browser: Option<String>,
    #[serde(default)]
    activation_events: Vec<String>,
    #[serde(default)]
    extension_dependencies: Vec<String>,
    #[serde(default)]
    contributes: Contributions,
}

#[derive(Deserialize)]
struct Engines {
    vscode: String,
}

#[derive(Default, Deserialize)]
struct Contributions {
    #[serde(default)]
    languages: Vec<Language>,
    #[serde(default)]
    grammars: Vec<Grammar>,
    #[serde(default)]
    debuggers: serde_json::Value,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Language {
    id: String,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default)]
    filenames: Vec<String>,
    #[serde(default)]
    filename_patterns: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grammar {
    language: Option<String>,
    scope_name: String,
    path: String,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Capability {
    #[cfg(not(feature = "code-syntax-only"))]
    Diagnostics,
    #[cfg(not(feature = "code-syntax-only"))]
    Eslint,
    #[cfg(not(feature = "code-syntax-only"))]
    PythonDebugger,
    Syntax,
    Unsupported,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    file_name: String,
    sha256: String,
    #[serde(default)]
    source: PackageSource,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum PackageSource {
    #[default]
    Local,
    #[cfg(not(feature = "code-syntax-only"))]
    OpenVsx,
    #[cfg(feature = "code-syntax-only")]
    OpenVsxSyntax,
    BundledSyntax,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Extension {
    id: String,
    publisher: String,
    name: String,
    description: String,
    version: String,
    engine: String,
    enabled: bool,
    capability: Capability,
    languages: Vec<Language>,
    #[serde(flatten)]
    receipt: Receipt,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GrammarDependency {
    scope_name: &'static str,
    grammar: &'static str,
}

#[derive(Serialize)]
#[serde(tag = "capability", rename_all = "camelCase")]
pub(crate) enum Prepared {
    #[cfg(not(feature = "code-syntax-only"))]
    Diagnostics { script: String },
    #[serde(rename_all = "camelCase")]
    Syntax {
        grammar: String,
        scope_name: String,
        dependencies: &'static [GrammarDependency],
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ExtensionAction {
    Enable,
    Disable,
    Uninstall,
}

fn is_identifier(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 80
        && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

fn package_id(publisher: &str, name: &str) -> Result<String, String> {
    if !is_identifier(publisher) || !is_identifier(name) {
        return Err(INVALID.into());
    }
    Ok(format!("{publisher}.{name}").to_ascii_lowercase())
}

fn has_valid_id(id: &str) -> bool {
    id.split_once('.')
        .is_some_and(|(publisher, name)| package_id(publisher, name).is_ok_and(|valid| valid == id))
}

fn asset_path<'a>(file: &'a str, extensions: &[&str]) -> Option<&'a Path> {
    let relative = Path::new(file);
    if file.contains('\\')
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    if !relative
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| extensions.contains(&ext))
    {
        return None;
    }
    Some(relative)
}

fn package_asset(root: &Path, file: &str, extensions: &[&str]) -> Option<PathBuf> {
    let relative = asset_path(file, extensions)?;
    let root = root.canonicalize().ok()?;
    let path = root.join(relative).canonicalize().ok()?;
    let meta = path.metadata().ok()?;
    (path.starts_with(root) && meta.is_file() && meta.len() <= MAX_ENTRY).then_some(path)
}

fn bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|_| INVALID)?;
    let metadata = file.metadata().map_err(|_| INVALID)?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(LIMIT.into());
    }
    let mut buffer = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut buffer)
        .map_err(|_| INVALID)?;
    if buffer.len() as u64 > limit {
        return Err(LIMIT.into());
    }
    Ok(buffer)
}

fn parse_manifest(bytes: &[u8]) -> Result<Manifest, String> {
    let manifest: Manifest = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    package_id(&manifest.publisher, &manifest.name)?;
    semver::Version::parse(&manifest.version).map_err(|_| INVALID)?;
    if manifest.engines.vscode.is_empty() {
        return Err(INVALID.into());
    }
    Ok(manifest)
}

fn manifest(root: &Path) -> Result<Manifest, String> {
    parse_manifest(&bounded_file(&root.join("package.json"), MAX_ENTRY)?)
}

fn grammar_for_language<'a>(
    manifest: &'a Manifest,
    language: &str,
) -> impl Iterator<Item = &'a Grammar> {
    manifest.contributes.grammars.iter().filter(move |grammar| {
        grammar.language.as_deref() == Some(language) && !grammar.scope_name.is_empty()
    })
}

fn usable_grammar<'a>(
    manifest: &'a Manifest,
    root: &Path,
    language: &str,
) -> Option<(&'a Grammar, PathBuf)> {
    grammar_for_language(manifest, language).find_map(|grammar| {
        package_asset(root, &grammar.path, &["json"]).map(|asset| (grammar, asset))
    })
}

fn capabilities(manifest: &Manifest, root: Option<&Path>) -> (Capability, Vec<Language>) {
    #[cfg(not(feature = "code-syntax-only"))]
    if manifest.version == PYTHON_DEBUGGER_VERSION
        && package_id(&manifest.publisher, &manifest.name).is_ok_and(|id| id == PYTHON_DEBUGGER_ID)
        && manifest
            .contributes
            .debuggers
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["type"] == "debugpy"))
        && root.is_none_or(|root| {
            root.join("bundled/libs/debugpy/adapter/__main__.py")
                .is_file()
        })
    {
        return (Capability::PythonDebugger, Vec::new());
    }
    if !manifest.extension_dependencies.is_empty() {
        return (Capability::Unsupported, Vec::new());
    }
    #[cfg(feature = "code-syntax-only")]
    if !manifest.activation_events.is_empty()
        || !(manifest.contributes.debuggers.is_null()
            || manifest
                .contributes
                .debuggers
                .as_array()
                .is_some_and(Vec::is_empty))
    {
        return (Capability::Unsupported, Vec::new());
    }
    let asset_exists = |file: &str, suffixes: &[&str]| match root {
        Some(path) => package_asset(path, file, suffixes).is_some(),
        None => asset_path(file, suffixes).is_some(),
    };
    #[cfg(not(feature = "code-syntax-only"))]
    if manifest.version == ESLINT_VERSION
        && package_id(&manifest.publisher, &manifest.name).is_ok_and(|id| id == ESLINT_ID)
        && asset_exists(ESLINT_SERVER, &["js"])
    {
        return (Capability::Eslint, Vec::new());
    }
    #[cfg(not(feature = "code-syntax-only"))]
    if manifest
        .browser
        .as_deref()
        .is_some_and(|entry| asset_exists(entry, &["js", "cjs"]))
        && manifest
            .activation_events
            .iter()
            .any(|event| event == "onLanguage:markdown")
    {
        return (Capability::Diagnostics, Vec::new());
    }
    if manifest.main.is_none() && manifest.browser.is_none() {
        let languages: Vec<Language> = manifest
            .contributes
            .languages
            .iter()
            .filter(|language| {
                grammar_for_language(manifest, &language.id)
                    .any(|grammar| asset_exists(&grammar.path, &["json"]))
            })
            .cloned()
            .collect();
        if !languages.is_empty() {
            return (Capability::Syntax, languages);
        }
    }
    (Capability::Unsupported, Vec::new())
}

fn installation(path: &Path, project_key: &str) -> Result<Extension, String> {
    let root = path.join("extension");
    let manifest = manifest(&root)?;
    let id = package_id(&manifest.publisher, &manifest.name)?;
    let (capability, languages) = capabilities(&manifest, Some(&root));
    let receipt: Receipt =
        serde_json::from_slice(&bounded_file(&path.join("installation.json"), 16 * 1024)?)
            .map_err(|_| STORAGE)?;
    #[cfg(not(feature = "code-syntax-only"))]
    let capability = match capability {
        Capability::Eslint if receipt.sha256 != ESLINT_ARCHIVE_SHA256 => Capability::Unsupported,
        Capability::PythonDebugger
            if receipt.sha256 != PYTHON_DEBUGGER_SHA256
                || !matches!(receipt.source, PackageSource::OpenVsx)
                || !path.join(PYTHON_DEBUGGER_ARCHIVE).is_file() =>
        {
            Capability::Unsupported
        }
        _ => capability,
    };
    Ok(Extension {
        id,
        publisher: manifest.publisher,
        name: manifest.display_name.unwrap_or(manifest.name),
        description: manifest.description.unwrap_or_default(),
        version: manifest.version,
        engine: manifest.engines.vscode,
        enabled: capability != Capability::Unsupported
            && path.join("enabled").join(project_key).is_file(),
        capability,
        languages,
        receipt,
    })
}

#[cfg(not(feature = "code-syntax-only"))]
fn unpack(source: &[u8], target: &Path) -> Result<(), String> {
    unpack_prefix(source, target, Path::new("extension"))
}

#[cfg(not(feature = "code-syntax-only"))]
fn unpack_prefix(source: &[u8], target: &Path, prefix: &Path) -> Result<(), String> {
    let mut archive = ZipArchive::new(io::Cursor::new(source)).map_err(|_| INVALID)?;
    if archive.len() > 2048 {
        return Err(LIMIT.into());
    }
    let mut remaining = MAX_UNPACKED;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| INVALID)?;
        let name = entry.enclosed_name().ok_or(INVALID)?;
        if entry.is_symlink()
            || entry.name().contains('\\')
            || name
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(INVALID.into());
        }
        if !name.starts_with(prefix) {
            continue;
        }
        let path = target.join(name);
        if entry.is_dir() {
            fs::create_dir_all(path).map_err(|_| INVALID)?;
            continue;
        }
        if entry.size() > remaining {
            return Err(LIMIT.into());
        }
        fs::create_dir_all(path.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| INVALID)?;
        let actual =
            io::copy(&mut entry.by_ref().take(remaining + 1), &mut output).map_err(|_| INVALID)?;
        remaining = remaining.checked_sub(actual).ok_or(LIMIT)?;
    }
    Ok(())
}

#[cfg(not(feature = "code-syntax-only"))]
pub(super) fn python_adapter(app: &AppHandle, key: &str, target: &Path) -> Result<PathBuf, String> {
    let archive = {
        let _lock = STORAGE_LOCK.read().map_err(|_| STORAGE)?;
        let directory = storage(app)?.join(PYTHON_DEBUGGER_ID);
        let installed = installation(&directory, key).map_err(|_| DISABLED)?;
        if installed.capability != Capability::PythonDebugger || !installed.enabled {
            return Err(DISABLED.into());
        }
        bounded_file(&directory.join(PYTHON_DEBUGGER_ARCHIVE), MAX_ARCHIVE)?
    };
    if format!("{:x}", Sha256::digest(&archive)) != PYTHON_DEBUGGER_SHA256 {
        return Err(CHANGED.into());
    }
    unpack_prefix(
        &archive,
        target,
        Path::new("extension/bundled/libs/debugpy"),
    )?;
    Ok(target.join(PYTHON_ADAPTER))
}

fn storage(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|_| STORAGE)?
        .join(STORAGE_DIRECTORY);
    fs::create_dir_all(&path).map_err(|_| STORAGE)?;
    Ok(path)
}

pub(crate) async fn remove_all_storage(app: &AppHandle) {
    let Ok(path) = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join(STORAGE_DIRECTORY))
    else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        let Ok(_lock) = STORAGE_LOCK.write() else {
            return;
        };
        let _ = fs::remove_dir_all(path);
    })
    .await;
}

#[cfg(not(feature = "code-syntax-only"))]
pub(super) struct EslintServer {
    pub(super) entry: PathBuf,
    pub(super) script: Vec<u8>,
    pub(super) version: String,
}

#[cfg(not(feature = "code-syntax-only"))]
pub(super) fn eslint_server(
    app: &AppHandle,
    key: &str,
    sha256: &str,
) -> Result<EslintServer, String> {
    if sha256 != ESLINT_ARCHIVE_SHA256 {
        return Err(CHANGED.into());
    }
    let _lock = STORAGE_LOCK.read().map_err(|_| STORAGE)?;
    let directory = storage(app)?.join(ESLINT_ID);
    let item = installation(&directory, key).map_err(|_| CHANGED)?;
    if item.capability != Capability::Eslint || !item.enabled || item.receipt.sha256 != sha256 {
        return Err(CHANGED.into());
    }
    let entry =
        package_asset(&directory.join("extension"), ESLINT_SERVER, &["js"]).ok_or(CHANGED)?;
    let script = bounded_file(&entry, MAX_ENTRY).map_err(|_| CHANGED)?;
    if format!("{:x}", Sha256::digest(&script)) != ESLINT_SERVER_SHA256 {
        return Err(CHANGED.into());
    }
    Ok(EslintServer {
        entry,
        script,
        version: item.version,
    })
}

fn installed_paths(root: &Path) -> Result<Vec<PathBuf>, String> {
    fs::read_dir(root)
        .map_err(|_| STORAGE)?
        .filter_map(|entry| match entry {
            Ok(entry) if entry.file_name().to_str().is_some_and(has_valid_id) => {
                Some(Ok(entry.path()))
            }
            Ok(_) => None,
            Err(_) => Some(Err(STORAGE.into())),
        })
        .collect()
}

#[cfg(not(feature = "code-syntax-only"))]
fn install(root: &Path, archive_path: &Path, project_key: &str) -> Result<Extension, String> {
    if archive_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case("vsix"))
    {
        return Err(INVALID.into());
    }
    let source = bounded_file(archive_path, MAX_ARCHIVE)?;
    let receipt = Receipt {
        file_name: archive_path
            .file_name()
            .ok_or(INVALID)?
            .to_string_lossy()
            .into_owned(),
        sha256: format!("{:x}", Sha256::digest(&source)),
        source: PackageSource::Local,
    };
    let (stage, extension) = stage_package(root, &source, &receipt, project_key)?;
    let _lock = STORAGE_LOCK.write().map_err(|_| STORAGE)?;
    let extension = install_staged(root, stage.path(), project_key, extension)?;
    let _ = stage.keep();
    Ok(extension)
}

#[cfg(not(feature = "code-syntax-only"))]
fn stage_package(
    root: &Path,
    source: &[u8],
    receipt: &Receipt,
    project_key: &str,
) -> Result<(tempfile::TempDir, Extension), String> {
    let temp = tempfile::tempdir_in(root).map_err(|_| STORAGE)?;
    unpack(source, temp.path())?;
    if matches!(receipt.source, PackageSource::OpenVsx) && receipt.sha256 == PYTHON_DEBUGGER_SHA256
    {
        fs::write(temp.path().join(PYTHON_DEBUGGER_ARCHIVE), source).map_err(|_| STORAGE)?;
    }
    let mut file = File::create(temp.path().join("installation.json")).map_err(|_| STORAGE)?;
    serde_json::to_writer(&mut file, receipt).map_err(|_| STORAGE)?;
    file.flush().map_err(|_| STORAGE)?;
    file.sync_all().map_err(|_| STORAGE)?;
    let extension = installation(temp.path(), project_key)?;
    Ok((temp, extension))
}

fn enable_for_project(directory: &Path, project_key: &str) -> Result<(), String> {
    let enabled = directory.join("enabled");
    fs::create_dir_all(&enabled).map_err(|_| STORAGE)?;
    File::create(enabled.join(project_key)).map_err(|_| STORAGE)?;
    Ok(())
}

pub(super) fn is_disk_user_extension(path: &Path, key: &str) -> bool {
    path.exists()
        && installation(path, key)
            .is_ok_and(|item| !matches!(item.receipt.source, PackageSource::BundledSyntax))
}

#[cfg(not(feature = "code-syntax-only"))]
fn install_staged(
    root: &Path,
    stage: &Path,
    project_key: &str,
    mut extension: Extension,
) -> Result<Extension, String> {
    let destination = root.join(&extension.id);
    if destination.exists() {
        if is_disk_user_extension(&destination, project_key) {
            return Err("extensionAlreadyInstalled".into());
        }
        // Clean up legacy on-disk BundledSyntax directory so user VSIX/Open VSX installs succeed.
        let temp = tempfile::tempdir_in(root).map_err(|_| STORAGE)?;
        fs::rename(&destination, temp.path().join("legacy-bundled")).map_err(|_| STORAGE)?;
    }
    let user_installed_count = installed_paths(root)?
        .into_iter()
        .filter(|entry| is_disk_user_extension(entry, project_key))
        .count();
    if user_installed_count >= MAX_INSTALLED {
        return Err(LIMIT.into());
    }
    if extension.capability == Capability::Unsupported {
        return Err(UNSUPPORTED.into());
    }
    enable_for_project(stage, project_key)?;
    fs::rename(stage, destination).map_err(|_| STORAGE)?;
    extension.enabled = true;
    Ok(extension)
}

#[cfg(not(feature = "code-syntax-only"))]
fn newer(version: &str, previous: &str) -> bool {
    let (Ok(version), Ok(previous)) = (
        semver::Version::parse(version),
        semver::Version::parse(previous),
    ) else {
        return false;
    };
    version.cmp_precedence(&previous).is_gt()
}

#[cfg(not(feature = "code-syntax-only"))]
fn compatible_update(current: Capability, incoming: Capability) -> bool {
    incoming != Capability::Unsupported
        && (current == Capability::Unsupported || current == incoming)
}

#[cfg(not(feature = "code-syntax-only"))]
fn replace_staged(
    stage: &Path,
    destination: &Path,
    project_key: &str,
    incoming: &Extension,
    current_sha256: &str,
) -> Result<Extension, String> {
    if !destination.exists() {
        return Err(CHANGED.into());
    }
    let current = installation(destination, project_key)?;
    if current.receipt.sha256 != current_sha256 || !newer(&incoming.version, &current.version) {
        return Err(CHANGED.into());
    }
    if !compatible_update(current.capability, incoming.capability) {
        return Err(UNSUPPORTED.into());
    }
    let previous = destination.join("enabled");
    let enabled = stage.join("enabled");
    if previous.is_dir() {
        fs::create_dir(&enabled).map_err(|_| STORAGE)?;
        for marker in fs::read_dir(previous).map_err(|_| STORAGE)? {
            let marker = marker.map_err(|_| STORAGE)?;
            if marker.file_type().map_err(|_| STORAGE)?.is_file() {
                File::create(enabled.join(marker.file_name())).map_err(|_| STORAGE)?;
            }
        }
    }
    let incoming = installation(stage, project_key)?;
    // Atomic directory exchange keeps the previous installation intact if preparation or replacement fails.
    renameat_with(CWD, stage, CWD, destination, RenameFlags::EXCHANGE).map_err(|_| STORAGE)?;
    Ok(incoming)
}

async fn with_storage_read<T: Send + 'static>(
    app: AppHandle,
    state: &State<'_, ReviewState>,
    project_id: Uuid,
    operation: impl FnOnce(&Path, &str) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        project.directory()?;
        let _lock = STORAGE_LOCK.read().map_err(|_| STORAGE)?;
        operation(&storage(&app)?, project.key())
    })
    .await
    .map_err(|_| STORAGE)?
}

async fn with_storage_write<T: Send + 'static>(
    app: AppHandle,
    state: &State<'_, ReviewState>,
    project_id: Uuid,
    operation: impl FnOnce(&Path, &str) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        project.directory()?;
        let _lock = STORAGE_LOCK.write().map_err(|_| STORAGE)?;
        operation(&storage(&app)?, project.key())
    })
    .await
    .map_err(|_| STORAGE)?
}

#[tauri::command]
pub(crate) async fn list_code_extensions(
    app: AppHandle,
    state: State<'_, ReviewState>,
    project_id: Uuid,
) -> Result<Vec<Extension>, String> {
    with_storage_read(app, &state, project_id, |root, key| {
        let mut items: Vec<_> = installed_paths(root)?
            .into_iter()
            .filter_map(|path| installation(&path, key).ok())
            .filter(|item| !matches!(item.receipt.source, PackageSource::BundledSyntax))
            .collect();
        for bundled in syntax_catalog::list_bundled_extensions(root, key) {
            if !items.iter().any(|item| item.id == bundled.id) {
                items.push(bundled);
            }
        }
        items.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(items)
    })
    .await
}

#[cfg(not(feature = "code-syntax-only"))]
#[tauri::command]
pub(crate) async fn install_code_extension(
    app: AppHandle,
    state: State<'_, ReviewState>,
    project_id: Uuid,
) -> Result<Option<Extension>, String> {
    let project = state.project(project_id)?;
    let Some(source) =
        pick_workspace_path_from(app.clone(), SelectionKind::CodeExtensionVsix, None).await?
    else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || {
        project.directory()?;
        let source = Path::new(&source);
        let _access = crate::file_access::access(source)?;
        install(&storage(&app)?, source, project.key()).map(Some)
    })
    .await
    .map_err(|_| STORAGE)?
}

#[tauri::command]
pub(crate) async fn change_code_extension(
    app: AppHandle,
    state: State<'_, ReviewState>,
    project_id: Uuid,
    id: String,
    action: ExtensionAction,
) -> Result<Option<Extension>, String> {
    if !has_valid_id(&id) {
        return Err(INVALID.into());
    }
    #[cfg(not(feature = "code-syntax-only"))]
    let project = state.project(project_id)?;
    with_storage_write(app, &state, project_id, move |root, key| {
        let path = root.join(&id);
        let disk_user_extension = is_disk_user_extension(&path, key);
        if !disk_user_extension
            && let Some(source) = syntax_catalog::bundled_source(&id)
        {
            return match action {
                ExtensionAction::Enable => {
                    syntax_catalog::set_bundled_enabled(root, key, source.id, true)?;
                    Ok(Some(syntax_catalog::bundled_extension(source, true)))
                }
                ExtensionAction::Disable | ExtensionAction::Uninstall => {
                    syntax_catalog::set_bundled_enabled(root, key, source.id, false)?;
                    Ok(Some(syntax_catalog::bundled_extension(source, false)))
                }
            };
        }
        if matches!(action, ExtensionAction::Uninstall) {
            #[cfg(not(feature = "code-syntax-only"))]
            let parsed = installation(&path, key).ok();
            if path.exists() {
                let temp = tempfile::tempdir_in(root).map_err(|_| STORAGE)?;
                fs::rename(&path, temp.path().join("removed")).map_err(|_| STORAGE)?;
            }
            #[cfg(not(feature = "code-syntax-only"))]
            if id == ESLINT_ID
                || parsed
                    .as_ref()
                    .is_none_or(|item| item.capability == Capability::Eslint)
            {
                project.eslint.revoke_extension();
            }
            #[cfg(not(feature = "code-syntax-only"))]
            if id == PYTHON_DEBUGGER_ID {
                project.debugger.stop(None);
            }
            if let Some(source) = syntax_catalog::bundled_source(&id) {
                let enabled = !syntax_catalog::is_bundled_disabled(root, key, source.id);
                return Ok(Some(syntax_catalog::bundled_extension(source, enabled)));
            }
            return Ok(None);
        }
        let item = installation(&path, key)?;
        let enabled = path.join("enabled");
        let marker = enabled.join(key);
        match action {
            ExtensionAction::Enable => {
                if item.capability == Capability::Unsupported {
                    return Err(UNSUPPORTED.into());
                }
                enable_for_project(&path, key)?;
            }
            ExtensionAction::Disable => {
                if let Err(error) = fs::remove_file(marker)
                    && error.kind() != io::ErrorKind::NotFound
                {
                    return Err(STORAGE.into());
                }
                #[cfg(not(feature = "code-syntax-only"))]
                if item.capability == Capability::Eslint {
                    project.eslint.revoke_extension();
                }
                #[cfg(not(feature = "code-syntax-only"))]
                if item.capability == Capability::PythonDebugger {
                    project.debugger.stop(None);
                }
            }
            ExtensionAction::Uninstall => unreachable!(),
        }
        installation(&path, key).map(Some)
    })
    .await
}

#[tauri::command]
pub(crate) async fn prepare_code_extension(
    app: AppHandle,
    state: State<'_, ReviewState>,
    project_id: Uuid,
    id: String,
    sha256: String,
    language: String,
) -> Result<Prepared, String> {
    if !has_valid_id(&id) {
        return Err(INVALID.into());
    }
    with_storage_read(app, &state, project_id, move |root, key| {
        let path = root.join(&id);
        let disk_user_extension = is_disk_user_extension(&path, key);
        if !disk_user_extension && syntax_catalog::bundled_source(&id).is_some() {
            return syntax_catalog::prepare_bundled_syntax(root, key, &id, &sha256, &language);
        }
        let item = installation(&path, key)?;
        if item.receipt.sha256 != sha256 {
            return Err(CHANGED.into());
        }
        if !item.enabled {
            return Err(DISABLED.into());
        }
        let root = path.join("extension");
        let manifest = manifest(&root)?;
        let read_asset = |path: &Path| {
            String::from_utf8(bounded_file(path, MAX_ENTRY)?).map_err(|_| INVALID.to_owned())
        };
        match item.capability {
            #[cfg(not(feature = "code-syntax-only"))]
            Capability::Diagnostics if language == "markdown" => {
                let entry = manifest
                    .browser
                    .as_deref()
                    .and_then(|entry| package_asset(&root, entry, &["js", "cjs"]))
                    .ok_or(UNSUPPORTED)?;
                Ok(Prepared::Diagnostics {
                    script: read_asset(&entry)?,
                })
            }
            Capability::Syntax => {
                let (grammar, entry) =
                    usable_grammar(&manifest, &root, &language).ok_or(UNSUPPORTED)?;
                let source = read_asset(&entry)?;
                let verify_grammar = match item.receipt.source {
                    PackageSource::BundledSyntax => true,
                    #[cfg(feature = "code-syntax-only")]
                    PackageSource::OpenVsxSyntax => true,
                    _ => false,
                };
                if verify_grammar
                    && format!("{:x}", Sha256::digest(source.as_bytes())) != item.receipt.sha256
                {
                    return Err(CHANGED.into());
                }
                Ok(Prepared::Syntax {
                    grammar: source,
                    scope_name: grammar.scope_name.clone(),
                    dependencies: if matches!(item.receipt.source, PackageSource::BundledSyntax) {
                        syntax_catalog::grammar_dependencies(&item.id, &item.receipt.sha256)
                    } else {
                        &[]
                    },
                })
            }
            _ => Err(UNSUPPORTED.into()),
        }
    })
    .await
}

#[cfg(not(feature = "code-syntax-only"))]
async fn online(app: &AppState) -> Result<(), String> {
    if effective_settings(&app.store, None)
        .await?
        .app
        .privacy
        .offline_mode
    {
        Err(OFFLINE.into())
    } else {
        Ok(())
    }
}

#[cfg(not(feature = "code-syntax-only"))]
async fn while_online<T>(
    app: &AppState,
    request: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    online(app).await?;
    let mut offline_rx = app.subscribe_offline();
    let wait_for_offline = async {
        if offline_rx.wait_for(|offline| *offline).await.is_ok() {
            OFFLINE.into()
        } else {
            std::future::pending::<String>().await
        }
    };
    tokio::select! {
        biased;
        reason = wait_for_offline => Err(reason),
        result = request => result,
    }
}

#[cfg(all(test, not(feature = "code-syntax-only")))]
mod tests {
    use super::*;

    fn syntax_archive(version: &str, browser: Option<&str>) -> Vec<u8> {
        let mut archive = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        archive
            .start_file("extension/package.json", options)
            .unwrap();
        serde_json::to_writer(&mut archive, &serde_json::json!({
            "name": "sample", "publisher": "Example", "version": version, "browser": browser,
            "engines": { "vscode": "*" },
            "contributes": {
                "languages": [{ "id": "sample", "extensions": [".sample"] }],
                "grammars": [{ "language": "sample", "scopeName": "source.sample", "path": "syntax.json" }]
            }
        })).unwrap();
        archive
            .start_file("extension/syntax.json", options)
            .unwrap();
        archive
            .write_all(br#"{"scopeName":"source.sample","patterns":[]}"#)
            .unwrap();
        archive.start_file("extension/unused.js", options).unwrap();
        archive.write_all(b"// Not a grammar asset.").unwrap();
        archive.finish().unwrap().into_inner()
    }

    #[cfg(not(feature = "code-syntax-only"))]
    fn syntax_package(root: &Path, version: &str, sha256: &str) -> (tempfile::TempDir, Extension) {
        stage_package(
            root,
            &syntax_archive(version, None),
            &Receipt {
                file_name: "sample.vsix".into(),
                sha256: sha256.into(),
                source: PackageSource::OpenVsx,
            },
            "current-project",
        )
        .unwrap()
    }

    #[test]
    fn installing_a_vsix_enables_it_for_the_installing_project_only() {
        let source = tempfile::tempdir().unwrap();
        let archive = source.path().join("sample.vsix");
        fs::write(&archive, syntax_archive("1.0.0", None)).unwrap();
        let root = tempfile::tempdir().unwrap();

        let installed = install(root.path(), &archive, "current-project").unwrap();
        let destination = root.path().join(&installed.id);
        assert!(installed.enabled);
        assert!(
            installation(&destination, "current-project")
                .unwrap()
                .enabled
        );
        assert!(!installation(&destination, "other-project").unwrap().enabled);
    }

    #[test]
    #[cfg(not(feature = "code-syntax-only"))]
    fn update_rechecks_the_installed_package_and_preserves_project_enablement() {
        let root = tempfile::tempdir().unwrap();
        let destination = root.path().join("example.sample");
        let old_sha = "1".repeat(64);
        let new_sha = "2".repeat(64);
        let (old, installed) = syntax_package(root.path(), "1.0.0", &old_sha);
        install_staged(root.path(), old.path(), "other-project", installed).unwrap();

        let (staged, incoming) = syntax_package(root.path(), "1.1.0", &new_sha);
        let conflict = replace_staged(
            staged.path(),
            &destination,
            "current-project",
            &incoming,
            &new_sha,
        );
        assert_eq!(conflict.err().as_deref(), Some(CHANGED));
        let retained = installation(&destination, "current-project").unwrap();
        assert_eq!(retained.version, "1.0.0");
        assert!(!retained.enabled);

        let updated = replace_staged(
            staged.path(),
            &destination,
            "current-project",
            &incoming,
            &old_sha,
        )
        .unwrap();
        assert_eq!(updated.version, "1.1.0");
        assert_eq!(updated.receipt.sha256, new_sha);
        assert!(!updated.enabled);
        assert!(installation(&destination, "other-project").unwrap().enabled);
        assert!(
            !installation(&destination, "unapproved-project")
                .unwrap()
                .enabled
        );
        assert_eq!(
            installation(staged.path(), "current-project")
                .unwrap()
                .version,
            "1.0.0"
        );
    }

    #[test]
    #[cfg(not(feature = "code-syntax-only"))]
    fn python_debugger_capability_requires_pinned_version_source_and_digest() {
        let mut archive = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        archive
            .start_file("extension/package.json", options)
            .unwrap();
        serde_json::to_writer(
            &mut archive,
            &serde_json::json!({
                "name": "debugpy",
                "publisher": "ms-python",
                "version": PYTHON_DEBUGGER_VERSION,
                "engines": { "vscode": "^1.92.0" },
                "extensionDependencies": ["ms-python.python"],
                "contributes": { "debuggers": [{ "type": "debugpy" }] }
            }),
        )
        .unwrap();
        archive
            .start_file(
                "extension/bundled/libs/debugpy/adapter/__main__.py",
                options,
            )
            .unwrap();
        archive.write_all(b"print('adapter')\n").unwrap();
        let bytes = archive.finish().unwrap().into_inner();

        let root = tempfile::tempdir().unwrap();
        let (_, pinned) = stage_package(
            root.path(),
            &bytes,
            &Receipt {
                file_name: "debugpy.vsix".into(),
                sha256: PYTHON_DEBUGGER_SHA256.into(),
                source: PackageSource::OpenVsx,
            },
            "project-a",
        )
        .unwrap();
        assert_eq!(pinned.capability, Capability::PythonDebugger);

        let (_, wrong_digest) = stage_package(
            root.path(),
            &bytes,
            &Receipt {
                file_name: "debugpy.vsix".into(),
                sha256: "0".repeat(64),
                source: PackageSource::OpenVsx,
            },
            "project-a",
        )
        .unwrap();
        assert_eq!(wrong_digest.capability, Capability::Unsupported);

        let (_, wrong_source) = stage_package(
            root.path(),
            &bytes,
            &Receipt {
                file_name: "debugpy.vsix".into(),
                sha256: PYTHON_DEBUGGER_SHA256.into(),
                source: PackageSource::Local,
            },
            "project-a",
        )
        .unwrap();
        assert_eq!(wrong_source.capability, Capability::Unsupported);
    }
}
