//! Device-local record of the highest launched version and its upgrade notice.
use std::{
    cmp::Ordering,
    collections::BTreeSet,
    fs::{File, OpenOptions},
    io::{self, Read},
    path::PathBuf,
};

use ring::rand::{SystemRandom, generate};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{Manager, WebviewWindow};
use tempfile::NamedTempFile;

const STORAGE_UNAVAILABLE: &str = "Upgrade celebration state is unavailable.";
const MAX_PORTRAITS: usize = 128;
const MAIN_WINDOW: &str = "main";

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpgradeCelebration {
    version: String,
    portrait_id: String,
}

#[derive(Deserialize, Serialize)]
struct CelebrationState {
    highest_version: String,
    pending_portrait_id: Option<String>,
    last_shown_portrait_id: Option<String>,
}

struct CelebrationStore {
    directory: PathBuf,
    namespace: &'static str,
}

impl CelebrationStore {
    fn for_window(window: &WebviewWindow) -> Result<Self, String> {
        Ok(Self {
            directory: window
                .app_handle()
                .path()
                .app_data_dir()
                .map_err(|_| STORAGE_UNAVAILABLE)?,
            namespace: if crate::purchase::IS_MAS {
                "upgrade-celebration-mac-app-store"
            } else {
                "upgrade-celebration-community"
            },
        })
    }

    fn path(&self, extension: &str) -> PathBuf {
        self.directory
            .join(self.namespace)
            .with_extension(extension)
    }

    fn lock(&self) -> Result<File, String> {
        // Lock the stable lock file, since committing state replaces the JSON file.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path("lock"))
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        file.lock().map_err(|_| STORAGE_UNAVAILABLE)?;
        Ok(file)
    }

    fn load(&self) -> Result<Option<(Version, CelebrationState)>, String> {
        let file = match File::open(self.path("json")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(STORAGE_UNAVAILABLE.into()),
        };
        let mut bytes = Vec::new();
        file.take(4096)
            .read_to_end(&mut bytes)
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        let Ok(state) = serde_json::from_slice::<CelebrationState>(&bytes) else {
            return Ok(None);
        };
        let Ok(version) = Version::parse(&state.highest_version) else {
            return Ok(None);
        };
        if state
            .pending_portrait_id
            .iter()
            .chain(&state.last_shown_portrait_id)
            .any(|id| !valid_portrait_id(id))
        {
            return Ok(None);
        }
        Ok(Some((version, state)))
    }

    fn save(&self, state: &CelebrationState) -> Result<(), String> {
        let mut file = NamedTempFile::new_in(&self.directory).map_err(|_| STORAGE_UNAVAILABLE)?;
        serde_json::to_writer(file.as_file_mut(), state).map_err(|_| STORAGE_UNAVAILABLE)?;
        file.as_file().sync_all().map_err(|_| STORAGE_UNAVAILABLE)?;
        file.persist(self.path("json"))
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        Ok(())
    }

    fn prepare(
        &self,
        running_version: &Version,
        avatar_ids: &[String],
    ) -> Result<Option<UpgradeCelebration>, String> {
        if avatar_ids.len() > MAX_PORTRAITS || avatar_ids.iter().any(|id| !valid_portrait_id(id)) {
            return Err("Invalid upgrade celebration avatars.".into());
        }
        let _lock = self.lock()?;
        let Some((highest, mut state)) = self.load()? else {
            self.save(&CelebrationState {
                highest_version: running_version.to_string(),
                pending_portrait_id: None,
                last_shown_portrait_id: None,
            })?;
            return Ok(None);
        };
        match running_version.cmp_precedence(&highest) {
            Ordering::Less => return Ok(None),
            Ordering::Equal => {}
            Ordering::Greater => {
                state.highest_version = running_version.to_string();
                state.pending_portrait_id =
                    choose_portrait(avatar_ids, state.last_shown_portrait_id.as_deref())?;
                self.save(&state)?;
            }
        }
        Ok(state
            .pending_portrait_id
            .map(|portrait_id| UpgradeCelebration {
                version: running_version.to_string(),
                portrait_id,
            }))
    }

    fn claim(
        &self,
        running_version: &Version,
        notice: &UpgradeCelebration,
    ) -> Result<bool, String> {
        if running_version.to_string() != notice.version {
            return Ok(false);
        }
        let _lock = self.lock()?;
        let Some((highest, mut state)) = self.load()? else {
            return Ok(false);
        };
        if running_version.cmp_precedence(&highest) != Ordering::Equal
            || state.pending_portrait_id.as_deref() != Some(notice.portrait_id.as_str())
        {
            return Ok(false);
        }
        state.last_shown_portrait_id = state.pending_portrait_id.take();
        self.save(&state)?;
        Ok(true)
    }
}

fn valid_portrait_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == b'-'
        })
}

fn choose_portrait(
    avatar_ids: &[String],
    previous: Option<&str>,
) -> Result<Option<String>, String> {
    let mut candidates: BTreeSet<&str> = avatar_ids.iter().map(String::as_str).collect();
    if candidates.len() > 1
        && let Some(previous) = previous
    {
        candidates.remove(previous);
    }
    if candidates.is_empty() {
        return Ok(None);
    }

    // Draw only from the largest multiple of the pool size that fits in one byte.
    let limit = 256 - 256 % candidates.len();
    let random = SystemRandom::new();
    loop {
        let [byte] = generate::<[u8; 1]>(&random)
            .map_err(|_| "Upgrade celebration selection is unavailable.")?
            .expose();
        let index = usize::from(byte);
        if index < limit {
            return Ok(candidates
                .iter()
                .nth(index % candidates.len())
                .map(|id| (*id).to_owned()));
        }
    }
}

#[tauri::command]
pub(crate) async fn prepare_upgrade_celebration(
    window: WebviewWindow,
    avatar_ids: Vec<String>,
) -> Result<Option<UpgradeCelebration>, String> {
    if window.label() != MAIN_WINDOW {
        return Ok(None);
    }
    let store = CelebrationStore::for_window(&window)?;
    let version = window.app_handle().package_info().version.clone();
    tokio::task::spawn_blocking(move || store.prepare(&version, &avatar_ids))
        .await
        .map_err(|_| STORAGE_UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn claim_upgrade_celebration(
    window: WebviewWindow,
    version: String,
    portrait_id: String,
) -> Result<bool, String> {
    if window.label() != MAIN_WINDOW {
        return Ok(false);
    }
    let store = CelebrationStore::for_window(&window)?;
    let running_version = window.app_handle().package_info().version.clone();
    let notice = UpgradeCelebration {
        version,
        portrait_id,
    };
    tokio::task::spawn_blocking(move || store.claim(&running_version, &notice))
        .await
        .map_err(|_| STORAGE_UNAVAILABLE)?
}

#[cfg(test)]
mod tests;
