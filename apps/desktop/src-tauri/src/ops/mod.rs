//! Ops SSH host and tunnel management.
#[cfg(all(unix, not(feature = "sandboxed-ops-ssh")))]
pub(crate) mod agent;
pub(crate) mod catalog;
pub(crate) mod credentials;
pub(crate) mod host_key;
pub(crate) mod privilege;
#[cfg(any(test, not(feature = "sandboxed-ops-ssh")))]
pub(crate) mod ssh_config;
pub(crate) mod tunnel;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
#[cfg(not(feature = "sandboxed-ops-ssh"))]
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

use catalog::{OpsCatalog, OpsTag, SshHostProfile};
#[cfg(not(feature = "sandboxed-ops-ssh"))]
use ssh_config::{SshConfigCandidate, scan_default_ssh_config};
use tunnel::{
    HostTunnelRuntime, OpsTunnelManager, SshTestResult, TunnelRequest, build_copyable_ssh_command,
    test_ssh_connection,
};

const CATALOG_FILE_NAME: &str = "ops-ssh-catalog.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SshMode {
    #[cfg(not(feature = "sandboxed-ops-ssh"))]
    Full,
    #[cfg(feature = "sandboxed-ops-ssh")]
    Sandboxed,
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
pub(crate) const SSH_MODE: SshMode = SshMode::Full;
#[cfg(feature = "sandboxed-ops-ssh")]
pub(crate) const SSH_MODE: SshMode = SshMode::Sandboxed;

#[derive(Default)]
pub(crate) struct OpsState {
    catalog_lock: Arc<Mutex<()>>,
    pub(crate) tunnels: OpsTunnelManager,
}

fn catalog_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(CATALOG_FILE_NAME))
        .map_err(|error| format!("Could not resolve Ops catalog path: {error}"))
}

fn hydrate_credential_state(host: &mut SshHostProfile) {
    if host.auth == catalog::OpsSshAuth::Agent {
        host.has_saved_secret = false;
        host.credential_needs_rebind = false;
        return;
    }
    let binding = credentials::SshSecretBinding::from_profile(host);
    if let Ok(lookup) = credentials::inspect_secret(host.id, &binding) {
        host.has_saved_secret = lookup.is_bound();
        host.credential_needs_rebind = lookup.needs_rebind();
    } else {
        host.has_saved_secret = false;
        host.credential_needs_rebind = false;
    }
}

fn load_catalog_hydrated(app: &AppHandle) -> Result<OpsCatalog, String> {
    let path = catalog_path(app)?;
    let mut catalog = OpsCatalog::load(&path)?;
    for host in &mut catalog.hosts {
        hydrate_credential_state(host);
    }
    Ok(catalog)
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn load_catalog_for_sync(app: &AppHandle) -> Result<OpsCatalog, String> {
    if let Some(state) = app.try_state::<OpsState>() {
        let _guard = state
            .catalog_lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(app)?;
        return OpsCatalog::load(&path);
    }
    let path = catalog_path(app)?;
    OpsCatalog::load(&path)
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) struct SyncedSshHostMutation {
    pub profile: SshHostProfile,
    pub clear_credentials: bool,
    pub disable_auto_connect: bool,
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn apply_synced_catalog_ops(
    app: &AppHandle,
    upsert_tags: &[OpsTag],
    delete_tag_ids: &[Uuid],
    upsert_hosts: &[SyncedSshHostMutation],
    delete_host_ids: &[Uuid],
) -> Result<(), String> {
    let apply = || -> Result<(), String> {
        let path = catalog_path(app)?;
        let mut catalog = OpsCatalog::load(&path)?;
        for tag in upsert_tags {
            let _ = catalog.upsert_tag(tag.clone());
        }
        for tag_id in delete_tag_ids {
            let _ = catalog.delete_tag(*tag_id);
        }
        for mutation in upsert_hosts {
            let endpoint_changed = catalog
                .hosts
                .iter()
                .find(|existing| existing.id == mutation.profile.id)
                .is_some_and(|existing| !can_reuse_saved_secret(existing, &mutation.profile));
            let must_clear = mutation.clear_credentials || endpoint_changed;
            catalog.upsert_synced_host_safe(
                mutation.profile.clone(),
                must_clear,
                mutation.disable_auto_connect || must_clear,
            )?;
            if must_clear {
                credentials::delete_secret(mutation.profile.id);
            }
        }
        for host_id in delete_host_ids {
            if catalog.delete_host(*host_id) {
                credentials::delete_secret(*host_id);
                privilege::delete_scope_secrets(&host_id.to_string());
            }
        }
        catalog.save(&path)
    };
    if let Some(state) = app.try_state::<OpsState>() {
        for host_id in delete_host_ids {
            state.tunnels.disconnect(app, *host_id);
            state.tunnels.purge_host(*host_id);
        }
        let _guard = state
            .catalog_lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        return apply();
    }
    apply()
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn merge_synced_catalog(
    app: &AppHandle,
    tags: &[OpsTag],
    hosts: &[SshHostProfile],
) -> Result<(), String> {
    let mutations: Vec<SyncedSshHostMutation> = hosts
        .iter()
        .cloned()
        .map(|profile| SyncedSshHostMutation {
            profile,
            clear_credentials: false,
            disable_auto_connect: true,
        })
        .collect();
    apply_synced_catalog_ops(app, tags, &[], &mutations, &[])
}

pub(crate) fn load_host_and_all(
    app: &AppHandle,
    state: &OpsState,
    host_id: Uuid,
) -> Result<(SshHostProfile, Vec<SshHostProfile>), String> {
    let _guard = state
        .catalog_lock
        .lock()
        .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
    let path = catalog_path(app)?;
    let catalog = OpsCatalog::load(&path)?;
    let target = catalog
        .hosts
        .iter()
        .find(|item| item.id == host_id)
        .cloned()
        .ok_or_else(|| format!("SSH host not found: {host_id}"))?;
    Ok((target, catalog.hosts))
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<OpsState>() {
        state.tunnels.disconnect_all(None);
    }
}

const OFFLINE_SSH_ERROR: &str =
    "Offline mode is enabled. Disable offline mode in Settings before connecting over SSH.";

pub(crate) async fn is_offline_mode(app: &AppHandle) -> Result<bool, String> {
    let Some(app_state) = app.try_state::<crate::AppState>() else {
        return Ok(false);
    };
    let effective = crate::effective_settings(&app_state.store, None).await?;
    Ok(effective.app.privacy.offline_mode)
}

async fn ensure_online(app: &AppHandle) -> Result<(), String> {
    if is_offline_mode(app).await? {
        return Err(OFFLINE_SSH_ERROR.to_owned());
    }
    Ok(())
}

fn same_ssh_endpoint(saved: &SshHostProfile, candidate: &SshHostProfile) -> bool {
    saved.id == candidate.id
        && saved.host.eq_ignore_ascii_case(&candidate.host)
        && saved.port == candidate.port
        && saved.username == candidate.username
        && saved.proxy_jump_host_id == candidate.proxy_jump_host_id
        && saved.proxy_jump_raw == candidate.proxy_jump_raw
}

fn can_reuse_saved_secret(saved: &SshHostProfile, candidate: &SshHostProfile) -> bool {
    same_ssh_endpoint(saved, candidate)
        && saved.auth == candidate.auth
        && saved.private_key_path == candidate.private_key_path
}

/// An automatic shell retry may only reopen the originally confirmed route.
/// Use the local catalog, including the resolved jump host, even if another
/// window or a sync operation edited the profile after the UI last read it.
pub(crate) fn shell_reconnect_key(
    host: &SshHostProfile,
    hosts: &[SshHostProfile],
    expected: Option<&str>,
) -> Result<Option<String>, String> {
    use sha2::{Digest, Sha256};

    let jump = host.proxy_jump_host_id.and_then(|id| {
        hosts
            .iter()
            .find(|candidate| candidate.id == id)
            .map(|item| (item.id, &item.host, item.port, &item.username))
    });
    let key = if host.auto_reconnect_shell && (host.proxy_jump_host_id.is_none() || jump.is_some())
    {
        let route = serde_json::to_vec(&(
            host.id,
            &host.host,
            host.port,
            &host.username,
            host.auth,
            &host.private_key_path,
            &host.known_hosts_path,
            &host.proxy_jump_raw,
            jump,
            host.remote_shell_integration,
        ))
        .map_err(|_| "Could not verify SSH reconnect settings.")?;
        Some(hex::encode(Sha256::digest(route)))
    } else {
        None
    };
    if expected.is_some() && key.as_deref() != expected {
        return Err("SSH settings changed. Review the host before reconnecting.".into());
    }
    Ok(key)
}

pub(crate) fn start_autoconnect_tunnels(app: &AppHandle) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(app_state) = app_handle.try_state::<crate::AppState>() {
            let mut rx = app_state.subscribe_offline();
            let app_for_watch = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    if rx.wait_for(|offline| *offline).await.is_err() {
                        break;
                    }
                    if let Some(ops_state) = app_for_watch.try_state::<OpsState>() {
                        ops_state.tunnels.disconnect_all(Some(&app_for_watch));
                    }
                    if rx.wait_for(|offline| !*offline).await.is_err() {
                        break;
                    }
                }
            });
        }
        if is_offline_mode(&app_handle).await.unwrap_or(false) {
            return;
        }
        let Ok(path) = catalog_path(&app_handle) else {
            return;
        };
        let Ok(Ok(catalog)) =
            tauri::async_runtime::spawn_blocking(move || OpsCatalog::load(&path)).await
        else {
            return;
        };
        let Some(state) = app_handle.try_state::<OpsState>() else {
            return;
        };
        let all_hosts = catalog.hosts.clone();
        for host in &catalog.hosts {
            if host.auto_connect_tunnels && host.tunnels.iter().any(|rule| rule.enabled) {
                let _ = state
                    .tunnels
                    .connect(
                        app_handle.clone(),
                        host,
                        &all_hosts,
                        TunnelRequest::Start(None),
                    )
                    .await;
            }
        }
    });
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpsCatalogSnapshot {
    pub agent_management: bool,
    pub tags: Vec<OpsTag>,
    pub hosts: Vec<SshHostProfile>,
    pub runtimes: Vec<HostTunnelRuntime>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveSshHostInput {
    pub profile: SshHostProfile,
    pub secret: Option<String>,
    #[serde(default)]
    pub clear_secret: bool,
    pub retry_agent_revision: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSshHost {
    #[serde(flatten)]
    profile: SshHostProfile,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_error: Option<String>,
}

fn validate_agent_recovery(
    existing: Option<&SshHostProfile>,
    input: &SaveSshHostInput,
) -> Result<(), String> {
    let profile = &input.profile;
    let Some(previous) = existing else {
        return Err("retryHostChanged".into());
    };
    if previous.auth != catalog::OpsSshAuth::Agent
        || profile.auth == catalog::OpsSshAuth::Agent
        || !same_ssh_endpoint(previous, profile)
        || previous.tunnels != profile.tunnels
        || previous.auto_reconnect != profile.auto_reconnect
        || previous.auto_reconnect_shell != profile.auto_reconnect_shell
        || previous.known_hosts_path != profile.known_hosts_path
    {
        return Err("retryHostChanged".into());
    }
    if profile.auth == catalog::OpsSshAuth::Password
        && (input.clear_secret || input.secret.as_deref().is_none_or(str::is_empty))
    {
        return Err("retryPasswordRequired".into());
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_get_catalog(
    app: AppHandle,
    state: State<'_, OpsState>,
) -> Result<OpsCatalogSnapshot, String> {
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    let catalog = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        load_catalog_hydrated(&app_clone)
    })
    .await
    .map_err(|error| format!("Could not load Ops catalog: {error}"))??;
    Ok(OpsCatalogSnapshot {
        agent_management: cfg!(all(unix, not(feature = "sandboxed-ops-ssh"))),
        tags: catalog.tags,
        hosts: catalog.hosts,
        runtimes: state.tunnels.list_statuses(),
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_save_host(
    app: AppHandle,
    state: State<'_, OpsState>,
    input: SaveSshHostInput,
) -> Result<SavedSshHost, String> {
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    let (saved, all_hosts, reconfigure) = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app_clone)?;
        let mut catalog = OpsCatalog::load(&path)?;
        let existing = catalog
            .hosts
            .iter()
            .find(|existing| existing.id == input.profile.id);
        if input.retry_agent_revision.is_some() {
            validate_agent_recovery(existing, &input)?;
        }
        let mut profile = input.profile;
        #[cfg(feature = "sandboxed-ops-ssh")]
        tunnel::validate_sandbox_host(&profile)?;

        let endpoint_changed =
            existing.is_some_and(|existing| !can_reuse_saved_secret(existing, &profile));
        let reconfigure = existing.and_then(|existing| {
            if let Some(revision) = input.retry_agent_revision {
                Some(TunnelRequest::RetryAgent(revision))
            } else if endpoint_changed
                || existing.known_hosts_path != profile.known_hosts_path
                || existing.auto_reconnect != profile.auto_reconnect
                || input.clear_secret
                || input.secret.as_ref().is_some_and(|value| !value.is_empty())
            {
                Some(TunnelRequest::RestartHost)
            } else {
                (existing.tunnels != profile.tunnels).then_some(TunnelRequest::UpdateRules)
            }
        });

        // Never persist credential presence in JSON; compute dynamically on read.
        profile.has_saved_secret = false;
        profile.credential_needs_rebind = false;
        let mut saved = catalog.upsert_host(profile)?;
        let binding = credentials::SshSecretBinding::from_profile(&saved);

        if input.clear_secret {
            credentials::delete_secret(saved.id);
        } else if let Some(secret) = input.secret.as_deref().filter(|value| !value.is_empty()) {
            credentials::save_bound_secret(saved.id, &binding, secret)?;
        } else if endpoint_changed {
            credentials::delete_secret(saved.id);
        }

        catalog.save(&path)?;
        hydrate_credential_state(&mut saved);
        Ok::<_, String>((saved, catalog.hosts, reconfigure))
    })
    .await
    .map_err(|error| format!("Could not save SSH host: {error}"))??;

    // Saving succeeded. A failed retry must not prompt another credential write.
    let mut retry_error = None;
    if let Some(request) = reconfigure {
        if matches!(request, TunnelRequest::RetryAgent(_)) {
            retry_error = if ensure_online(&app).await.is_err() {
                Some("retryOffline".into())
            } else {
                state
                    .tunnels
                    .connect(app, &saved, &all_hosts, request)
                    .await
                    .err()
            };
        } else {
            let _ = state
                .tunnels
                .connect(app, &saved, &all_hosts, request)
                .await;
        }
    }

    Ok(SavedSshHost {
        profile: saved,
        retry_error,
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_delete_host(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
) -> Result<bool, String> {
    state.tunnels.disconnect(&app, host_id);
    state.tunnels.purge_host(host_id);
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        credentials::delete_secret(host_id);
        privilege::delete_scope_secrets(&host_id.to_string());
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app_clone)?;
        let mut catalog = OpsCatalog::load(&path)?;
        let removed = catalog.delete_host(host_id);
        if removed {
            catalog.save(&path)?;
        }
        Ok(removed)
    })
    .await
    .map_err(|error| format!("Could not delete SSH host: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_duplicate_host(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
) -> Result<SshHostProfile, String> {
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app_clone)?;
        let mut catalog = OpsCatalog::load(&path)?;
        let source = catalog
            .hosts
            .iter()
            .find(|item| item.id == host_id)
            .cloned()
            .ok_or_else(|| format!("SSH host not found: {host_id}"))?;

        let mut copy = source;
        copy.id = Uuid::new_v4();
        copy.name = format!("{} (Copy)", copy.name);
        copy.pinned = false;
        copy.auto_connect_tunnels = false;
        copy.auto_reconnect_shell = false;
        copy.has_saved_secret = false;
        copy.credential_needs_rebind = false;
        for rule in &mut copy.tunnels {
            rule.id = Uuid::new_v4();
        }

        let saved = catalog.upsert_host(copy)?;
        catalog.save(&path)?;
        Ok(saved)
    })
    .await
    .map_err(|error| format!("Could not duplicate SSH host: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_save_tag(
    app: AppHandle,
    state: State<'_, OpsState>,
    tag: OpsTag,
) -> Result<OpsTag, String> {
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app_clone)?;
        let mut catalog = OpsCatalog::load(&path)?;
        let saved = catalog.upsert_tag(tag)?;
        catalog.save(&path)?;
        Ok(saved)
    })
    .await
    .map_err(|error| format!("Could not save tag: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_delete_tag(
    app: AppHandle,
    state: State<'_, OpsState>,
    tag_id: Uuid,
) -> Result<bool, String> {
    let lock = Arc::clone(&state.catalog_lock);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app_clone)?;
        let mut catalog = OpsCatalog::load(&path)?;
        let removed = catalog.delete_tag(tag_id);
        if removed {
            catalog.save(&path)?;
        }
        Ok(removed)
    })
    .await
    .map_err(|error| format!("Could not delete tag: {error}"))?
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
#[tauri::command]
pub(crate) async fn ops_scan_ssh_config() -> Result<Vec<SshConfigCandidate>, String> {
    tauri::async_runtime::spawn_blocking(scan_default_ssh_config)
        .await
        .map_err(|error| format!("Could not scan SSH config: {error}"))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_pick_private_key(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(feature = "sandboxed-ops-ssh")]
    return crate::connection_security::pick_connection_file(app).await;
    #[cfg(not(feature = "sandboxed-ops-ssh"))]
    pick_private_key(app).await
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
async fn pick_private_key(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = app.dialog().file().set_title("Choose SSH Private Key");
    #[cfg(unix)]
    let dialog = match std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join(".ssh"))
        .filter(|path| path.is_dir())
    {
        Some(ssh_dir) => dialog.set_directory(ssh_dir),
        None => dialog,
    };
    dialog.pick_file(move |picked| {
        let path = picked
            .and_then(|file| file.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned());
        let _ = tx.send(path);
    });
    Ok(rx.await.ok().flatten())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_connect_tunnel(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
    rule_ids: Option<Vec<Uuid>>,
) -> Result<HostTunnelRuntime, String> {
    ensure_online(&app).await?;
    let (host, all_hosts) = load_host_and_all(&app, &state, host_id)?;
    state
        .tunnels
        .connect(
            app,
            &host,
            &all_hosts,
            TunnelRequest::Start(rule_ids.as_deref()),
        )
        .await
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn ops_disconnect_tunnel(app: AppHandle, state: State<'_, OpsState>, host_id: Uuid) {
    state.tunnels.disconnect(&app, host_id);
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn ops_disconnect_tunnel_rule(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
    rule_id: Uuid,
) -> Result<HostTunnelRuntime, String> {
    state.tunnels.disconnect_rule(&app, host_id, rule_id)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn ops_disconnect_all_tunnels(app: AppHandle, state: State<'_, OpsState>) {
    state.tunnels.disconnect_all(Some(&app));
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn ops_get_tunnel_statuses(state: State<'_, OpsState>) -> Vec<HostTunnelRuntime> {
    state.tunnels.list_statuses()
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_build_ssh_command(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
    include_tunnels: bool,
    rule_id: Option<Uuid>,
) -> Result<String, String> {
    let (mut host, all_hosts) = load_host_and_all(&app, &state, host_id)?;
    if let Some(id) = rule_id {
        host.tunnels.retain(|rule| rule.id == id);
        let [rule] = host.tunnels.as_mut_slice() else {
            return Err("Tunnel rule not found.".to_owned());
        };
        // A one-off launch can include a rule disabled for automatic startup.
        rule.enabled = true;
    }
    Ok(build_copyable_ssh_command(
        &host,
        &all_hosts,
        include_tunnels,
    ))
}

#[tauri::command]
pub(crate) async fn ops_test_host(
    app: AppHandle,
    state: State<'_, OpsState>,
    input: SaveSshHostInput,
) -> Result<SshTestResult, String> {
    ensure_online(&app).await?;
    let all_hosts = {
        let _guard = state
            .catalog_lock
            .lock()
            .map_err(|_| "Ops catalog lock was poisoned.".to_owned())?;
        let path = catalog_path(&app)?;
        OpsCatalog::load(&path)?.hosts
    };

    let host_id = input.profile.id;
    let saved_matches = all_hosts
        .iter()
        .find(|saved| saved.id == host_id)
        .is_some_and(|saved| can_reuse_saved_secret(saved, &input.profile));
    let secret = if let Some(typed) = input.secret.filter(|value| !value.is_empty()) {
        Some(typed)
    } else if input.clear_secret
        || !saved_matches
        || input.profile.auth == catalog::OpsSshAuth::Agent
    {
        None
    } else {
        let binding = credentials::SshSecretBinding::from_profile(&input.profile);
        let lookup = tauri::async_runtime::spawn_blocking(move || {
            credentials::inspect_secret(host_id, &binding)
        })
        .await
        .map_err(|error| format!("Could not load SSH credential: {error}"))??;
        if let Some(message) = lookup.rebind_error(input.profile.auth) {
            return Ok(SshTestResult {
                ok: false,
                latency_ms: 0,
                message,
                remote_info: None,
                authenticated_key: None,
            });
        }
        match lookup {
            credentials::CredentialLookup::Bound(secret) => Some(secret),
            credentials::CredentialLookup::LegacyUnbound
            | credentials::CredentialLookup::BindingMismatch
            | credentials::CredentialLookup::Missing => None,
        }
    };

    Ok(test_ssh_connection(&input.profile, &all_hosts, secret).await)
}

#[cfg(test)]
mod tests {
    use super::catalog::{
        OpsCatalog, OpsSshAuth, OpsTagColor, OpsTagIcon, PortForwardKind, PortForwardRule,
        SshHostProfile,
    };
    use super::ssh_config::parse_ssh_config_text;
    use super::tunnel::{
        build_copyable_ssh_command, build_test_args, build_tunnel_args, preflight_local_ports,
        select_tunnel_rules, validate_test_input,
    };
    use std::net::TcpListener;
    use uuid::Uuid;

    pub(super) fn sample_host() -> SshHostProfile {
        SshHostProfile {
            id: Uuid::new_v4(),
            name: "Dragonfly".to_owned(),
            host: "64.23.157.26".to_owned(),
            port: 22,
            username: "root".to_owned(),
            auth: OpsSshAuth::Agent,
            private_key_path: None,
            known_hosts_path: None,
            proxy_jump_host_id: None,
            proxy_jump_raw: None,
            tag_ids: Vec::new(),
            pinned: false,
            auto_connect_tunnels: false,
            auto_reconnect: true,
            auto_reconnect_shell: false,
            notify_on_status_change: false,
            remote_shell_integration: super::catalog::RemoteShellIntegration::Off,
            tunnels: vec![
                PortForwardRule {
                    id: Uuid::new_v4(),
                    name: "API".to_owned(),
                    kind: PortForwardKind::Local,
                    enabled: true,
                    bind_host: "127.0.0.1".to_owned(),
                    bind_port: 6002,
                    target_host: Some("127.0.0.1".to_owned()),
                    target_port: Some(6002),
                },
                PortForwardRule {
                    id: Uuid::new_v4(),
                    name: "SOCKS".to_owned(),
                    kind: PortForwardKind::Dynamic,
                    enabled: true,
                    bind_host: "127.0.0.1".to_owned(),
                    bind_port: 1080,
                    target_host: None,
                    target_port: None,
                },
            ],
            has_saved_secret: false,
            credential_needs_rebind: false,
        }
    }

    #[test]
    fn shell_reconnect_uses_the_original_authorized_route() {
        let mut host = sample_host();
        host.auto_reconnect_shell = true;
        let mut jump = sample_host();
        host.proxy_jump_host_id = Some(jump.id);
        let resolve = |profile: &SshHostProfile, via: &SshHostProfile, prior: Option<&str>| {
            super::shell_reconnect_key(profile, std::slice::from_ref(via), prior)
        };
        let key = resolve(&host, &jump, None).unwrap().unwrap();
        let expected = Some(key.as_str());
        host.auto_reconnect = false;
        assert!(resolve(&host, &jump, expected).is_ok());
        jump.port += 1;
        assert!(resolve(&host, &jump, expected).is_err());
        assert!(super::shell_reconnect_key(&host, &[], expected).is_err());
        jump.port -= 1;
        host.port += 1;
        assert!(resolve(&host, &jump, expected).is_err());
        host.port -= 1;
        host.auto_reconnect_shell = false;
        assert!(resolve(&host, &jump, expected).is_err());
    }

    #[test]
    fn interactive_reconnect_requires_a_separate_local_opt_in() {
        let mut legacy = serde_json::to_value(sample_host()).unwrap();
        legacy.as_object_mut().unwrap().remove("autoReconnectShell");
        let mut host: SshHostProfile = serde_json::from_value(legacy).unwrap();
        assert!(host.auto_reconnect);
        assert!(!host.auto_reconnect_shell);
        host.auto_reconnect_shell = true;
        host.auto_reconnect = false;
        let saved: SshHostProfile =
            serde_json::from_value(serde_json::to_value(&host).unwrap()).unwrap();
        assert!(saved.auto_reconnect_shell);
        assert!(!saved.auto_reconnect);
        #[cfg(not(feature = "mac-app-store"))]
        {
            let mut catalog = OpsCatalog::default();
            let imported = catalog
                .upsert_synced_host_safe(host.clone(), false, false)
                .unwrap();
            assert!(!imported.auto_reconnect_shell);
            catalog.upsert_host(host.clone()).unwrap();
            let preserved = catalog
                .upsert_synced_host_safe(imported, false, false)
                .unwrap();
            assert!(preserved.auto_reconnect_shell);
            host.port = 2222;
            let changed = catalog.upsert_synced_host_safe(host, false, false).unwrap();
            assert!(!changed.auto_reconnect_shell);
        }
    }

    #[test]
    fn recovery_requires_the_same_destination_and_valid_new_credentials() {
        let host = sample_host();
        let mut input = super::SaveSshHostInput {
            profile: host.clone(),
            retry_agent_revision: Some(42),
            secret: None,
            clear_secret: false,
        };
        let validate =
            |input: &super::SaveSshHostInput| super::validate_agent_recovery(Some(&host), input);
        assert!(validate(&input).is_err());
        input.profile.auth = OpsSshAuth::Password;
        assert!(validate(&input).is_err());
        input.secret = Some("fixture".into());
        assert!(validate(&input).is_ok());
        input.profile.port = 2222;
        assert!(validate(&input).is_err());
        input.profile.port = host.port;
        input.profile.tunnels[0].bind_port += 1;
        assert!(validate(&input).is_err());
        let wire = serde_json::to_value(super::SavedSshHost {
            profile: host.clone(),
            retry_error: None,
        })
        .unwrap();
        assert_eq!(wire, serde_json::to_value(host).unwrap());
    }

    #[test]
    fn catalog_saves_loads_and_rejects_duplicate_local_ports() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("ops-ssh-catalog.json");

        let mut catalog = OpsCatalog::load(&path).expect("default catalog");
        assert_eq!(catalog.tags.len(), 3);
        assert_eq!(catalog.tags[0].icon, OpsTagIcon::Shield);
        assert_eq!(catalog.tags[0].color, OpsTagColor::Red);

        let host = sample_host();
        catalog.upsert_host(host.clone()).expect("upsert valid");
        catalog.save(&path).expect("save catalog");

        let reloaded = OpsCatalog::load(&path).expect("reload catalog");
        assert_eq!(reloaded.hosts.len(), 1);
        assert_eq!(reloaded.hosts[0].name, "Dragonfly");
        assert_eq!(reloaded.hosts[0].tunnels.len(), 2);

        for (icon, wire) in [
            (OpsTagIcon::Home, "\"home\""),
            (OpsTagIcon::Work, "\"work\""),
            (OpsTagIcon::Office, "\"office\""),
            (OpsTagIcon::Laptop, "\"laptop\""),
            (OpsTagIcon::Cpu, "\"cpu\""),
        ] {
            let encoded = serde_json::to_string(&icon).expect("serialize tag icon");
            assert_eq!(encoded, wire);
            assert_eq!(
                serde_json::from_str::<OpsTagIcon>(&encoded).expect("deserialize tag icon"),
                icon
            );
        }

        let mut dup = host;
        dup.tunnels.push(PortForwardRule {
            id: Uuid::new_v4(),
            name: "Conflict".to_owned(),
            kind: PortForwardKind::Local,
            enabled: true,
            bind_host: "127.0.0.1".to_owned(),
            bind_port: 6002,
            target_host: Some("127.0.0.1".to_owned()),
            target_port: Some(5432),
        });
        assert!(catalog.upsert_host(dup).is_err());
    }

    #[test]
    fn ssh_config_parser_extracts_hosts_keys_jumps_and_forwards() {
        let config = r"
# Comment line
Host *
  ServerAliveInterval 60

Host prod-api
  HostName 64.23.157.26
  User root
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  ProxyJump bastion@10.0.0.1
  LocalForward 127.0.0.1:6002 127.0.0.1:6002
  RemoteForward 8080 localhost:3000
  DynamicForward 1080
";
        let parsed = parse_ssh_config_text(config);
        assert_eq!(parsed.len(), 1);
        let item = &parsed[0];
        assert_eq!(item.alias, "prod-api");
        assert_eq!(item.host, "64.23.157.26");
        assert_eq!(item.username, "root");
        assert_eq!(item.port, 2222);
        assert_eq!(item.auth, OpsSshAuth::PrivateKey);
        assert_eq!(item.private_key_path.as_deref(), Some("~/.ssh/id_ed25519"));
        assert_eq!(item.proxy_jump_raw.as_deref(), Some("bastion@10.0.0.1"));
        assert_eq!(item.tunnels.len(), 3);
        assert_eq!(item.tunnels[0].kind, PortForwardKind::Local);
        assert_eq!(item.tunnels[1].kind, PortForwardKind::Remote);
        assert_eq!(item.tunnels[2].kind, PortForwardKind::Dynamic);
    }

    #[test]
    fn tunnel_args_and_copyable_command_format_cleanly() {
        let host = sample_host();
        let args =
            build_tunnel_args(&host, std::slice::from_ref(&host), &host.tunnels).expect("args");
        assert!(args.contains(&"-N".to_owned()));
        assert!(args.contains(&"-L".to_owned()));
        assert!(args.contains(&"127.0.0.1:6002:127.0.0.1:6002".to_owned()));
        assert!(args.contains(&"-D".to_owned()));
        assert!(args.contains(&"127.0.0.1:1080".to_owned()));

        let cmd = build_copyable_ssh_command(&host, std::slice::from_ref(&host), true);
        assert!(cmd.starts_with("ssh "));
        assert!(
            cmd.ends_with(
                "-N -L 127.0.0.1:6002:127.0.0.1:6002 -D 127.0.0.1:1080 root@64.23.157.26"
            )
        );
        #[cfg(feature = "sandboxed-ops-ssh")]
        {
            assert!(cmd.contains("-F /dev/null"));
            assert!(cmd.contains("StrictHostKeyChecking=yes"));
            assert!(cmd.contains("IdentityAgent=none"));
        }
    }

    #[test]
    fn manual_tunnel_launch_uses_only_requested_rules_without_changing_saved_flags() {
        let mut host = sample_host();
        host.tunnels[0].enabled = false;
        let local = host.tunnels[0].id;
        let dynamic = host.tunnels[1].id;

        let configured = select_tunnel_rules(&host, None).expect("configured rules");
        assert_eq!(
            configured.iter().map(|rule| rule.id).collect::<Vec<_>>(),
            [dynamic]
        );

        let selected = select_tunnel_rules(&host, Some(&[local])).expect("manual rule");
        let args = build_tunnel_args(&host, std::slice::from_ref(&host), &selected).expect("args");
        assert!(args.iter().any(|arg| arg == "-L"));
        assert!(!args.iter().any(|arg| arg == "-D"));
        assert!(!host.tunnels[0].enabled);
        assert!(select_tunnel_rules(&host, Some(&[local, Uuid::new_v4()])).is_err());
        assert!(select_tunnel_rules(&host, Some(&[])).is_err());
    }

    #[test]
    fn preflight_detects_occupied_local_port() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
        let occupied_port = listener.local_addr().expect("addr").port();
        let rules = vec![PortForwardRule {
            id: Uuid::new_v4(),
            name: "Occupied".to_owned(),
            kind: PortForwardKind::Local,
            enabled: true,
            bind_host: "127.0.0.1".to_owned(),
            bind_port: occupied_port,
            target_host: Some("127.0.0.1".to_owned()),
            target_port: Some(80),
        }];
        assert!(preflight_local_ports(&rules).is_err());
        drop(listener);
    }

    #[test]
    fn test_args_enable_batch_mode_only_without_secret() {
        let host = sample_host();
        let no_secret = build_test_args(&host, std::slice::from_ref(&host), false);
        assert!(no_secret.contains(&"BatchMode=yes".to_owned()));
        assert!(no_secret.contains(&"-T".to_owned()));
        assert!(no_secret.contains(&"root@64.23.157.26".to_owned()));

        let with_secret = build_test_args(&host, std::slice::from_ref(&host), true);
        assert!(!with_secret.contains(&"BatchMode=yes".to_owned()));
        assert!(with_secret.contains(&"--".to_owned()));
    }

    #[test]
    fn validate_test_input_blocks_ssh_option_injection_and_self_jump() {
        let mut injected_host = sample_host();
        injected_host.host = "-oProxyCommand=id".to_owned();
        assert!(validate_test_input(&injected_host, None).is_some());

        let mut injected_user = sample_host();
        injected_user.username = "-oPermitLocalCommand=yes".to_owned();
        assert!(validate_test_input(&injected_user, None).is_some());

        let mut injected_jump = sample_host();
        injected_jump.proxy_jump_raw = Some("bastion -oProxyCommand=id".to_owned());
        assert!(validate_test_input(&injected_jump, None).is_some());

        let mut self_jump = sample_host();
        self_jump.proxy_jump_host_id = Some(self_jump.id);
        assert!(validate_test_input(&self_jump, None).is_some());

        let mut valid_multi_jump = sample_host();
        valid_multi_jump.proxy_jump_raw = Some("jump1@10.0.0.1:22,jump2@10.0.0.2:2222".to_owned());
        assert!(validate_test_input(&valid_multi_jump, None).is_none());
    }

    #[test]
    fn saved_secret_reuse_requires_exact_target_identity() {
        let saved = sample_host();
        assert!(super::can_reuse_saved_secret(&saved, &saved));

        let mut modified_host = saved.clone();
        modified_host.host = "attacker.example".to_owned();
        assert!(!super::can_reuse_saved_secret(&saved, &modified_host));

        let mut modified_port = saved.clone();
        modified_port.port = 2222;
        assert!(!super::can_reuse_saved_secret(&saved, &modified_port));

        let mut modified_user = saved.clone();
        modified_user.username = "other".to_owned();
        assert!(!super::can_reuse_saved_secret(&saved, &modified_user));
    }

    #[test]
    fn ipv6_tunnel_hosts_are_bracketed_and_agent_forwarding_disabled() {
        let host = sample_host();
        let args = build_test_args(&host, std::slice::from_ref(&host), false);
        assert!(args.contains(&"ForwardAgent=no".to_owned()));

        let ipv6_rule = PortForwardRule {
            id: Uuid::new_v4(),
            name: "IPv6".to_owned(),
            kind: PortForwardKind::Local,
            enabled: true,
            bind_host: "::1".to_owned(),
            bind_port: 8080,
            target_host: Some("::1".to_owned()),
            target_port: Some(80),
        };
        let (flag, spec) = super::tunnel::format_forward_flag(&ipv6_rule).unwrap();
        assert_eq!(flag, "-L");
        assert_eq!(spec, "[::1]:8080:[::1]:80");
    }

    #[test]
    fn tunnel_secret_resolution_surfaces_rebind_errors_for_password_and_private_key() {
        use super::credentials::CredentialLookup;
        use super::tunnel::resolve_tunnel_secret;

        assert_eq!(
            resolve_tunnel_secret(OpsSshAuth::Password, CredentialLookup::Bound("pw".into())),
            Ok(Some("pw".into()))
        );
        assert_eq!(
            resolve_tunnel_secret(OpsSshAuth::PrivateKey, CredentialLookup::Bound("kp".into())),
            Ok(Some("kp".into()))
        );
        assert_eq!(
            resolve_tunnel_secret(OpsSshAuth::PrivateKey, CredentialLookup::Missing),
            Ok(None)
        );
        assert!(
            resolve_tunnel_secret(OpsSshAuth::Password, CredentialLookup::Missing)
                .unwrap_err()
                .contains("Save the SSH password")
        );

        for auth in [OpsSshAuth::Password, OpsSshAuth::PrivateKey] {
            let legacy_err =
                resolve_tunnel_secret(auth, CredentialLookup::LegacyUnbound).unwrap_err();
            assert!(
                legacy_err.contains("earlier version") && legacy_err.contains("Edit Host"),
                "unexpected legacy error for {auth:?}: {legacy_err}"
            );
            let mismatch_err =
                resolve_tunnel_secret(auth, CredentialLookup::BindingMismatch).unwrap_err();
            assert!(
                mismatch_err.contains("does not match") && mismatch_err.contains("Edit Host"),
                "unexpected mismatch error for {auth:?}: {mismatch_err}"
            );
        }
    }
}
