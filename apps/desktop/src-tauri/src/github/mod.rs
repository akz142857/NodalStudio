//! Device-local GitHub integration core: L0 keychain credentials, L1 `SQLite` cache, HTTPS REST/`OAuth` client, and Tauri IPC commands.

pub mod cache;
pub mod client;
pub mod commands;
pub mod credentials;
mod oauth;
pub mod types;

pub use cache::GitHubState;
