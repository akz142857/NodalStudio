use std::{
    fs::File,
    io::{self, BufReader, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use uuid::Uuid;

use super::files::{Repository, RootIdentity};

const STORAGE_UNAVAILABLE: &str = "codeReviewProjectListUnavailable";
pub(super) const PROJECT_UNAVAILABLE: &str = "codeReviewSavedProjectUnavailable";

const CATALOG_FORMAT_VERSION: u16 = 2;

const fn default_format_version() -> u16 {
    1
}

#[derive(Deserialize)]
struct RawProjectCatalog {
    #[serde(default = "default_format_version")]
    format_version: u16,
    projects: Vec<SavedProject>,
    #[serde(default)]
    groups: Vec<SavedProjectGroup>,
}

#[derive(Deserialize, Serialize)]
#[serde(from = "RawProjectCatalog")]
pub(super) struct ProjectCatalog {
    format_version: u16,
    // Most recently selected first, including pinned projects.
    projects: Vec<SavedProject>,
    #[serde(default)]
    groups: Vec<SavedProjectGroup>,
}

impl From<RawProjectCatalog> for ProjectCatalog {
    fn from(raw: RawProjectCatalog) -> Self {
        let is_legacy_v1 = raw.format_version == 1;
        let mut projects = raw.projects;
        for project in &mut projects {
            project.legacy_identity =
                project.folder.volume_uuid.is_none() && (is_legacy_v1 || project.legacy_identity);
        }
        Self {
            format_version: CATALOG_FORMAT_VERSION,
            projects,
            groups: raw.groups,
        }
    }
}

impl Default for ProjectCatalog {
    fn default() -> Self {
        Self {
            format_version: CATALOG_FORMAT_VERSION,
            projects: Vec::new(),
            groups: Vec::new(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct SavedProject {
    pub(super) id: Uuid,
    pub(super) root: PathBuf,
    #[serde(flatten)]
    folder: ProjectFolderIdentity,
    pub(super) review_key: String,
    pinned: bool,
    #[serde(default)]
    group_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    legacy_identity: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    task_checkout: bool,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct ProjectFolderIdentity {
    identity: RootIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    volume_uuid: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum StableFolderKey {
    VolumeInode(Uuid, u64),
    DeviceInode(RootIdentity),
}

impl ProjectFolderIdentity {
    pub(super) fn from_directory(directory: &Repository, identity: RootIdentity) -> Self {
        Self {
            identity,
            volume_uuid: directory.volume_uuid(),
        }
    }

    pub(super) fn stable_key(&self) -> StableFolderKey {
        if let Some(volume_uuid) = self.volume_uuid {
            StableFolderKey::VolumeInode(volume_uuid, self.identity.inode())
        } else {
            StableFolderKey::DeviceInode(self.identity.clone())
        }
    }

    pub(super) fn open_directory(&self, root: &Path) -> Result<(Repository, Self), String> {
        let (directory, identity) = Repository::open_directory(root, None)?;
        let current = Self::from_directory(&directory, identity);
        if !self.matches(&current) {
            return Err("The repository folder changed. Choose it again.".into());
        }
        Ok((directory, current))
    }

    fn matches(&self, current: &Self) -> bool {
        if let Some(volume_uuid) = self.volume_uuid {
            current.volume_uuid == Some(volume_uuid)
                && self.identity.has_same_inode(&current.identity)
        } else {
            self.identity == current.identity
        }
    }

    fn is_legacy_same_inode(&self, current: &Self) -> bool {
        self.volume_uuid.is_none()
            && current.volume_uuid.is_some()
            && self.identity.inode() > 2
            && self.identity.has_same_inode(&current.identity)
    }
}

impl SavedProject {
    fn can_upgrade_legacy(&self, current: &ProjectFolderIdentity) -> bool {
        self.legacy_identity && self.folder.is_legacy_same_inode(current)
    }

    pub(super) fn open_directory(&self) -> Result<(Repository, ProjectFolderIdentity), String> {
        let (directory, identity) =
            Repository::open_directory(&self.root, None).map_err(|_| PROJECT_UNAVAILABLE)?;
        let current = ProjectFolderIdentity::from_directory(&directory, identity);
        if !self.folder.matches(&current) && !self.can_upgrade_legacy(&current) {
            return Err(PROJECT_UNAVAILABLE.into());
        }
        Ok((directory, current))
    }

    fn matches_confirmed_legacy(&self, root: &Path, folder: &ProjectFolderIdentity) -> bool {
        self.can_upgrade_legacy(folder)
            && crate::file_access::normalize_path(&self.root)
                == crate::file_access::normalize_path(root)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedProjectInfo {
    id: Uuid,
    name: String,
    path: String,
    review_key: String,
    pinned: bool,
    group_id: Option<Uuid>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedProjectGroup {
    id: Uuid,
    name: String,
    collapsed: bool,
    #[serde(default)]
    color: Option<ProjectGroupColor>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProjectGroupColor {
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
    Purple,
    Gray,
}

#[derive(Serialize)]
pub(crate) struct ProjectCatalogInfo {
    projects: Vec<SavedProjectInfo>,
    groups: Vec<SavedProjectGroup>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum ProjectGroupAction {
    Create {
        name: String,
    },
    Rename {
        id: Uuid,
        name: String,
    },
    Remove {
        id: Uuid,
    },
    Collapse {
        id: Uuid,
        collapsed: bool,
    },
    Color {
        id: Uuid,
        color: Option<ProjectGroupColor>,
    },
    Move {
        project_id: Uuid,
        group_id: Option<Uuid>,
    },
}

impl ProjectCatalog {
    pub(super) fn load(path: &Path) -> Result<Self, String> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(_) => return Err(STORAGE_UNAVAILABLE.into()),
        };
        let mut catalog: Self =
            serde_json::from_reader(BufReader::new(file)).map_err(|_| STORAGE_UNAVAILABLE)?;
        let previous_len = catalog.projects.len();
        catalog.projects.retain(|project| {
            !project.task_checkout
                || !std::fs::symlink_metadata(&project.root)
                    .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        });
        if catalog.projects.len() != previous_len {
            // Cleanup is opportunistic. The missing checkouts are already unavailable in memory.
            let _ = catalog.save(path);
        }
        Ok(catalog)
    }

    pub(super) fn save(&self, path: &Path) -> Result<(), String> {
        let mut file = NamedTempFile::new_in(path.parent().ok_or(STORAGE_UNAVAILABLE)?)
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        serde_json::to_writer(file.as_file_mut(), self).map_err(|_| STORAGE_UNAVAILABLE)?;
        file.flush().map_err(|_| STORAGE_UNAVAILABLE)?;
        file.as_file().sync_all().map_err(|_| STORAGE_UNAVAILABLE)?;
        file.persist(path).map_err(|_| STORAGE_UNAVAILABLE)?;
        Ok(())
    }

    pub(super) fn list(&self) -> Vec<SavedProjectInfo> {
        self.projects
            .iter()
            .filter(|entry| !entry.task_checkout)
            .map(|entry| SavedProjectInfo {
                id: entry.id,
                name: entry
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                path: entry.root.to_string_lossy().into_owned(),
                review_key: entry.review_key.clone(),
                pinned: entry.pinned,
                group_id: entry.group_id,
            })
            .collect()
    }

    pub(super) fn info(&self) -> ProjectCatalogInfo {
        ProjectCatalogInfo {
            projects: self.list(),
            groups: self.groups.clone(),
        }
    }

    pub(super) fn edit_groups(&mut self, action: ProjectGroupAction) -> Result<(), String> {
        match action {
            ProjectGroupAction::Create { name } => {
                let name = self.group_name(&name, None)?;
                self.groups.push(SavedProjectGroup {
                    id: Uuid::new_v4(),
                    name,
                    collapsed: false,
                    color: None,
                });
            }
            ProjectGroupAction::Rename { id, name } => {
                let name = self.group_name(&name, Some(id))?;
                let position = self.group_position(id)?;
                self.groups[position].name = name;
            }
            ProjectGroupAction::Remove { id } => {
                self.groups.remove(self.group_position(id)?);
                for project in &mut self.projects {
                    if project.group_id == Some(id) {
                        project.group_id = None;
                    }
                }
            }
            ProjectGroupAction::Collapse { id, collapsed } => {
                let position = self.group_position(id)?;
                self.groups[position].collapsed = collapsed;
            }
            ProjectGroupAction::Color { id, color } => {
                let position = self.group_position(id)?;
                self.groups[position].color = color;
            }
            ProjectGroupAction::Move {
                project_id,
                group_id,
            } => {
                if let Some(id) = group_id {
                    self.group_position(id)?;
                }
                let position = self.position(project_id)?;
                self.projects[position].group_id = group_id;
            }
        }
        Ok(())
    }

    fn group_position(&self, id: Uuid) -> Result<usize, String> {
        self.groups
            .iter()
            .position(|group| group.id == id)
            .ok_or_else(|| PROJECT_UNAVAILABLE.into())
    }

    fn group_name(&self, name: &str, excluded: Option<Uuid>) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err("codeReviewInvalidGroupName".into());
        }
        if self.groups.iter().any(|group| {
            Some(group.id) != excluded && group.name.to_lowercase() == name.to_lowercase()
        }) {
            return Err("codeReviewDuplicateGroupName".into());
        }
        Ok(name.to_owned())
    }

    pub(super) fn get(&self, id: Uuid) -> Result<&SavedProject, String> {
        self.projects
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| PROJECT_UNAVAILABLE.into())
    }

    pub(super) fn review_key(&self, root: &Path, folder: &ProjectFolderIdentity) -> Option<&str> {
        self.projects
            .iter()
            .find(|entry| entry.folder.matches(folder))
            .or_else(|| {
                self.projects
                    .iter()
                    .find(|entry| entry.matches_confirmed_legacy(root, folder))
            })
            .map(|entry| entry.review_key.as_str())
    }

    pub(super) fn register(
        &mut self,
        root: &Path,
        folder: &ProjectFolderIdentity,
        review_key: &str,
        relocating: Option<Uuid>,
    ) -> Result<SavedProject, String> {
        self.register_folder(root, folder, review_key, relocating, false)
    }

    #[cfg(not(feature = "mac-app-store"))]
    pub(super) fn register_task_checkout(
        &mut self,
        root: &Path,
        folder: &ProjectFolderIdentity,
        review_key: &str,
    ) -> Result<(), String> {
        self.register_folder(root, folder, review_key, None, true)?;
        Ok(())
    }

    fn register_folder(
        &mut self,
        root: &Path,
        folder: &ProjectFolderIdentity,
        review_key: &str,
        relocating: Option<Uuid>,
        task_checkout: bool,
    ) -> Result<SavedProject, String> {
        let existing = self
            .projects
            .iter()
            .position(|entry| entry.folder.matches(folder))
            .or_else(|| {
                self.projects
                    .iter()
                    .position(|entry| entry.matches_confirmed_legacy(root, folder))
            });
        let position = if let Some(id) = relocating {
            let position = self.position(id)?;
            if existing.is_some_and(|existing| existing != position) {
                return Err("codeReviewProjectAlreadyAdded".into());
            }
            Some(position)
        } else {
            existing
        };
        let entry = position.map_or_else(
            || SavedProject {
                id: Uuid::new_v4(),
                root: root.to_path_buf(),
                folder: folder.clone(),
                review_key: review_key.to_owned(),
                pinned: false,
                group_id: None,
                legacy_identity: false,
                task_checkout,
            },
            |position| {
                let mut entry = self.projects.remove(position);
                let same_folder =
                    entry.folder.matches(folder) || entry.matches_confirmed_legacy(root, folder);
                entry.root = root.to_path_buf();
                if !same_folder {
                    review_key.clone_into(&mut entry.review_key);
                }
                entry.folder.clone_from(folder);
                entry.legacy_identity = false;
                entry.task_checkout &= task_checkout;
                entry
            },
        );
        self.projects.insert(0, entry.clone());
        Ok(entry)
    }

    pub(super) fn select(
        &mut self,
        id: Uuid,
        folder: &ProjectFolderIdentity,
    ) -> Result<SavedProject, String> {
        let position = self.position(id)?;
        let saved = &mut self.projects[position];
        if !saved.folder.matches(folder) && !saved.can_upgrade_legacy(folder) {
            return Err(PROJECT_UNAVAILABLE.into());
        }
        saved.folder.clone_from(folder);
        saved.legacy_identity = false;
        self.projects[..=position].rotate_right(1);
        Ok(self.projects[0].clone())
    }

    pub(super) fn pin(&mut self, id: Uuid, pinned: bool) -> Result<(), String> {
        let position = self.position(id)?;
        self.projects[position].pinned = pinned;
        Ok(())
    }

    pub(super) fn remove(&mut self, id: Uuid) -> Result<SavedProject, String> {
        let position = self.position(id)?;
        Ok(self.projects.remove(position))
    }

    pub(super) fn roots(&self) -> Vec<PathBuf> {
        self.projects
            .iter()
            .map(|entry| entry.root.clone())
            .collect()
    }

    pub(super) fn authorizes_path(&self, requested: &Path) -> bool {
        self.projects.iter().any(|entry| {
            requested.starts_with(crate::file_access::normalize_path(&entry.root))
                && entry.open_directory().is_ok()
        })
    }

    fn position(&self, id: Uuid) -> Result<usize, String> {
        self.projects
            .iter()
            .position(|entry| entry.id == id)
            .ok_or_else(|| PROJECT_UNAVAILABLE.into())
    }
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use std::fs;

    fn folder_at(path: &Path) -> ProjectFolderIdentity {
        let (directory, identity) = Repository::open_directory(path, None).unwrap();
        ProjectFolderIdentity::from_directory(&directory, identity)
    }

    #[test]
    fn discards_deleted_task_checkouts_and_preserves_explicitly_saved_projects() {
        let workspace = tempfile::tempdir().unwrap();
        let file = workspace.path().join("projects.json");
        let task = workspace.path().join("task");
        let explicit = workspace.path().join("saved");
        fs::create_dir(&task).unwrap();
        fs::create_dir(&explicit).unwrap();
        let task_folder = folder_at(&task);
        let explicit_folder = folder_at(&explicit);
        let mut catalog = ProjectCatalog::default();
        catalog
            .register_task_checkout(&task, &task_folder, "tasks")
            .unwrap();
        catalog
            .register_task_checkout(&explicit, &explicit_folder, "tasks")
            .unwrap();
        assert!(catalog.list().is_empty());
        let saved = catalog
            .register(&explicit, &explicit_folder, "tasks", None)
            .unwrap();
        catalog
            .register_task_checkout(&explicit, &explicit_folder, "tasks")
            .unwrap();
        catalog.save(&file).unwrap();

        let catalog = ProjectCatalog::load(&file).unwrap();
        assert_eq!(catalog.list()[0].id, saved.id);
        assert!(catalog.authorizes_path(&task.canonicalize().unwrap()));

        fs::rename(&task, workspace.path().join("original-task")).unwrap();
        fs::create_dir(&task).unwrap();
        let catalog = ProjectCatalog::load(&file).unwrap();
        assert!(!catalog.authorizes_path(&task.canonicalize().unwrap()));

        fs::remove_dir(&task).unwrap();
        fs::remove_dir(&explicit).unwrap();
        let catalog = ProjectCatalog::load(&file).unwrap();
        assert_eq!(catalog.roots(), vec![explicit]);
        assert_eq!(catalog.list()[0].id, saved.id);
        let persisted: ProjectCatalog = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(persisted.roots(), catalog.roots());
    }

    #[test]
    fn persists_pins_deduplicates_folders_and_recovers_a_moved_project() {
        let workspace = tempfile::tempdir().unwrap();
        let path = workspace.path().join("projects.json");
        let first = workspace.path().join("first");
        let second = workspace.path().join("second");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let first_folder = folder_at(&first);
        let second_folder = folder_at(&second);
        let mut catalog = ProjectCatalog::load(&path).unwrap();
        let one = catalog
            .register(&first, &first_folder, "first-review", None)
            .unwrap();
        let two = catalog
            .register(&second, &second_folder, "second-review", None)
            .unwrap();
        catalog.pin(one.id, true).unwrap();
        catalog.save(&path).unwrap();

        let mut catalog = ProjectCatalog::load(&path).unwrap();
        assert_eq!(
            catalog
                .list()
                .iter()
                .map(|row| (row.id, row.pinned))
                .collect::<Vec<_>>(),
            [(two.id, false), (one.id, true)]
        );
        assert!(
            catalog
                .register(&second, &second_folder, "second-review", Some(one.id))
                .is_err()
        );
        catalog.select(one.id, &first_folder).unwrap();
        assert_eq!(catalog.list()[0].id, one.id);

        let moved = workspace.path().join("moved");
        fs::rename(&first, &moved).unwrap();
        fs::create_dir(&first).unwrap();
        assert!(one.open_directory().is_err());
        let moved_entry = catalog
            .register(&moved, &first_folder, "key-at-new-path", Some(one.id))
            .unwrap();
        assert_eq!(moved_entry.id, one.id);
        assert_eq!(moved_entry.review_key, "first-review");
        assert!(moved_entry.pinned);
        assert_eq!(
            catalog
                .register(&moved, &first_folder, "key-at-new-path", None)
                .unwrap()
                .id,
            one.id
        );
        catalog.remove(one.id).unwrap();
        assert!(moved.is_dir());
        assert_eq!(catalog.list().len(), 1);
    }

    #[test]
    fn persists_group_membership_and_removes_only_the_group() {
        let workspace = tempfile::tempdir().unwrap();
        let file = workspace.path().join("projects.json");
        let root = workspace.path().join("repository");
        fs::create_dir(&root).unwrap();
        let folder = folder_at(&root);
        let mut catalog: ProjectCatalog = serde_json::from_str(r#"{"projects":[]}"#).unwrap();
        let project = catalog.register(&root, &folder, "review", None).unwrap();
        catalog.pin(project.id, true).unwrap();
        catalog
            .edit_groups(ProjectGroupAction::Create {
                name: "  Backend  ".into(),
            })
            .unwrap();
        let id = catalog.info().groups[0].id;
        assert!(
            catalog
                .edit_groups(ProjectGroupAction::Create {
                    name: "backend".into()
                })
                .is_err()
        );
        catalog
            .edit_groups(ProjectGroupAction::Move {
                project_id: project.id,
                group_id: Some(id),
            })
            .unwrap();
        catalog
            .edit_groups(ProjectGroupAction::Collapse {
                id,
                collapsed: true,
            })
            .unwrap();
        catalog
            .edit_groups(ProjectGroupAction::Color {
                id,
                color: Some(ProjectGroupColor::Orange),
            })
            .unwrap();
        catalog.save(&file).unwrap();

        let mut catalog = ProjectCatalog::load(&file).unwrap();
        assert!(catalog.info().groups[0].collapsed);
        assert_eq!(
            catalog.info().groups[0].color,
            Some(ProjectGroupColor::Orange)
        );
        assert_eq!(catalog.list()[0].group_id, Some(id));
        catalog
            .edit_groups(ProjectGroupAction::Rename {
                id,
                name: "Services".into(),
            })
            .unwrap();
        assert_eq!(catalog.info().groups[0].name, "Services");
        catalog
            .edit_groups(ProjectGroupAction::Remove { id })
            .unwrap();
        assert!(catalog.info().groups.is_empty());
        assert_eq!(catalog.list()[0].group_id, None);
        assert!(catalog.list()[0].pinned);
        assert!(root.is_dir());
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[allow(clippy::too_many_lines)]
    fn macos_reopens_a_saved_project_when_only_the_device_number_changes() {
        let root = tempfile::tempdir().unwrap();
        let folder = folder_at(root.path());
        assert!(folder.volume_uuid.is_some());
        let mut catalog = ProjectCatalog::default();
        let saved = catalog
            .register(root.path(), &folder, "original-review", None)
            .unwrap();
        let mut serialized = serde_json::to_value(catalog).unwrap();
        let original_device = serialized["projects"][0]["identity"][0].as_u64().unwrap();
        serialized["projects"][0]["identity"][0] = serde_json::json!(original_device ^ 1);

        let mut restored: ProjectCatalog = serde_json::from_value(serialized.clone()).unwrap();
        let (_, reopened) = restored.get(saved.id).unwrap().open_directory().unwrap();
        let retained = restored.select(saved.id, &reopened).unwrap();
        assert_eq!(retained.review_key, "original-review");
        let updated = serde_json::to_value(restored).unwrap();
        assert_eq!(updated["projects"][0]["identity"][0], original_device);

        let mut v2_no_uuid = serialized.clone();
        v2_no_uuid["projects"][0]
            .as_object_mut()
            .unwrap()
            .remove("volume_uuid");
        let v2_catalog: ProjectCatalog = serde_json::from_value(v2_no_uuid).unwrap();
        // v2 entries without volume_uuid (e.g. SMB/exFAT/FAT32) must NOT allow loose inode-only matching.
        assert!(v2_catalog.get(saved.id).unwrap().open_directory().is_err());
        assert!(v2_catalog.review_key(root.path(), &folder).is_none());

        serialized["format_version"] = serde_json::json!(1);
        let stale_legacy = serialized["projects"][0].as_object_mut().unwrap();
        stale_legacy.remove("volume_uuid");
        let mut legacy: ProjectCatalog = serde_json::from_value(serialized.clone()).unwrap();
        // Live session `ProjectFolderIdentity::open_directory` remains strict and rejects mismatched device.
        assert!(
            legacy
                .get(saved.id)
                .unwrap()
                .folder
                .open_directory(root.path())
                .is_err()
        );
        // Un-upgraded v1 legacy entry preserves review_key when switching worktrees back.
        assert_eq!(
            legacy.review_key(root.path(), &folder),
            Some("original-review")
        );
        let (_, upgraded) = legacy.get(saved.id).unwrap().open_directory().unwrap();
        let upgraded_entry = legacy.select(saved.id, &upgraded).unwrap();
        assert_eq!(upgraded_entry.review_key, "original-review");
        assert_eq!(upgraded_entry.folder.volume_uuid, folder.volume_uuid);
        assert_eq!(
            legacy.get(saved.id).unwrap().folder.volume_uuid,
            folder.volume_uuid
        );

        // Volume root inodes (<= 2) must NEVER match via legacy same-inode fallback.
        let mut root_inode_legacy = serialized.clone();
        root_inode_legacy["projects"][0]["identity"][1] = serde_json::json!(2);
        let root_inode_catalog: ProjectCatalog = serde_json::from_value(root_inode_legacy).unwrap();
        let mut synthetic_root_folder_json = serde_json::to_value(&folder).unwrap();
        synthetic_root_folder_json["identity"][1] = serde_json::json!(2);
        let synthetic_root_folder: ProjectFolderIdentity =
            serde_json::from_value(synthetic_root_folder_json).unwrap();
        assert!(
            !root_inode_catalog
                .get(saved.id)
                .unwrap()
                .can_upgrade_legacy(&synthetic_root_folder)
        );
        assert!(
            root_inode_catalog
                .review_key(root.path(), &synthetic_root_folder)
                .is_none()
        );

        let mut wrong_inode_legacy = serialized.clone();
        let original_inode = wrong_inode_legacy["projects"][0]["identity"][1]
            .as_u64()
            .unwrap();
        wrong_inode_legacy["projects"][0]["identity"][1] = serde_json::json!(original_inode ^ 1);
        let wrong_inode: ProjectCatalog = serde_json::from_value(wrong_inode_legacy).unwrap();
        assert!(wrong_inode.get(saved.id).unwrap().open_directory().is_err());

        let mut relocated_legacy: ProjectCatalog =
            serde_json::from_value(serialized.clone()).unwrap();
        let relocated = relocated_legacy
            .register(root.path(), &folder, "new-review", Some(saved.id))
            .unwrap();
        assert_eq!(relocated.id, saved.id);
        assert_eq!(relocated.review_key, "original-review");
        assert_eq!(relocated.folder.volume_uuid, folder.volume_uuid);
        assert_eq!(relocated_legacy.list().len(), 1);

        let mut readded_legacy: ProjectCatalog =
            serde_json::from_value(serialized.clone()).unwrap();
        let readded = readded_legacy
            .register(root.path(), &folder, "new-review", None)
            .unwrap();
        assert_eq!(readded.id, saved.id);
        assert_eq!(readded.review_key, "original-review");
        assert_eq!(readded.folder.volume_uuid, folder.volume_uuid);
        assert_eq!(readded_legacy.list().len(), 1);

        let other = tempfile::tempdir().unwrap();
        let other_folder = folder_at(other.path());
        let mut switched_legacy: ProjectCatalog =
            serde_json::from_value(serialized.clone()).unwrap();
        let switched = switched_legacy
            .register(other.path(), &other_folder, "other-review", Some(saved.id))
            .unwrap();
        assert_eq!(switched.id, saved.id);
        assert_eq!(switched.review_key, "other-review");

        serialized["projects"][0]["identity"][0] = serde_json::json!(original_device);
        let mut legacy: ProjectCatalog = serde_json::from_value(serialized.clone()).unwrap();
        let (_, reopened) = legacy.get(saved.id).unwrap().open_directory().unwrap();
        assert_eq!(
            legacy.select(saved.id, &reopened).unwrap().review_key,
            "original-review"
        );
        assert_eq!(
            legacy.get(saved.id).unwrap().folder.volume_uuid,
            folder.volume_uuid
        );

        let mut changed_device_folder = folder.clone();
        let mut folder_json = serde_json::to_value(&changed_device_folder).unwrap();
        folder_json["identity"][0] = serde_json::json!(original_device ^ 1);
        changed_device_folder = serde_json::from_value(folder_json).unwrap();
        assert_eq!(changed_device_folder.stable_key(), folder.stable_key());
        assert!(changed_device_folder.open_directory(root.path()).is_ok());

        serialized["projects"][0]["volume_uuid"] = serde_json::json!(Uuid::new_v4());
        let other_volume: ProjectCatalog = serde_json::from_value(serialized).unwrap();
        assert!(
            other_volume
                .get(saved.id)
                .unwrap()
                .open_directory()
                .is_err()
        );
        assert!(
            other_volume
                .get(saved.id)
                .unwrap()
                .folder
                .open_directory(root.path())
                .is_err()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_multi_project_v1_migration_preserves_unupgraded_siblings_after_save() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let catalog_dir = tempfile::tempdir().unwrap();
        let catalog_file = catalog_dir.path().join("code-review-projects.json");

        let folder_a = folder_at(dir_a.path());
        let folder_b = folder_at(dir_b.path());
        let mut catalog = ProjectCatalog::default();
        let saved_a = catalog
            .register(dir_a.path(), &folder_a, "review-a", None)
            .unwrap();
        let saved_b = catalog
            .register(dir_b.path(), &folder_b, "review-b", None)
            .unwrap();

        // Simulate a v1 catalog on disk with two projects that both lack volume_uuid and have stale st_dev
        let mut serialized = serde_json::to_value(&catalog).unwrap();
        serialized["format_version"] = serde_json::json!(1);
        for item in serialized["projects"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove("volume_uuid");
            let dev = item["identity"][0].as_u64().unwrap();
            item["identity"][0] = serde_json::json!(dev ^ 1);
        }
        std::fs::write(&catalog_file, serde_json::to_vec(&serialized).unwrap()).unwrap();

        // Load v1 catalog, open & upgrade ONLY project A, then save (bumping disk file to format_version 2)
        let mut loaded = ProjectCatalog::load(&catalog_file).unwrap();
        let (_, reopened_a) = loaded.get(saved_a.id).unwrap().open_directory().unwrap();
        loaded.select(saved_a.id, &reopened_a).unwrap();
        loaded.save(&catalog_file).unwrap();

        // Reload v2 catalog from disk and open project B — it must still recover and keep review-b
        let mut reloaded = ProjectCatalog::load(&catalog_file).unwrap();
        let (_, reopened_b) = reloaded.get(saved_b.id).unwrap().open_directory().unwrap();
        let upgraded_b = reloaded.select(saved_b.id, &reopened_b).unwrap();
        assert_eq!(upgraded_b.review_key, "review-b");
        assert_eq!(upgraded_b.folder.volume_uuid, folder_b.volume_uuid);
    }
}
