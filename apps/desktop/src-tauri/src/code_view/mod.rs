mod analysis;
mod definition;
pub(crate) mod edit;
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
pub(crate) mod eslint;
#[cfg(target_os = "macos")]
pub(crate) mod extensions;
mod file_index;
#[allow(
    dead_code,
    reason = "Also contains file operations for the retired SQL prototype"
)]
pub(crate) mod files;
#[cfg(target_os = "macos")]
pub(crate) mod finder;
#[cfg_attr(
    feature = "mac-app-store",
    allow(
        dead_code,
        reason = "Git network/worktree helpers are gated in MAS builds"
    )
)]
pub(crate) mod github_git;
mod language_server;
#[allow(
    dead_code,
    reason = "Keep the uncommitted prototype and existing Query draft validation without exposing its operations"
)]
mod legacy_sql;
mod local_definition;
pub(crate) mod managed_worktree;
mod projects;
#[cfg(all(
    target_os = "macos",
    not(feature = "code-syntax-only"),
    not(feature = "mac-app-store")
))]
pub(crate) mod python_debug;
pub(crate) mod references;
pub(crate) mod review;
mod review_index;
pub(crate) mod search;
pub(crate) mod system_files;
pub(crate) mod table_links;
mod watcher;
pub(crate) mod worktree_bootstrap;

pub(crate) use legacy_sql::{QueryHandoff, validate_query_handoff};
