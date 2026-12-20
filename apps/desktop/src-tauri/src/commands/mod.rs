//! Tauri command groups split out of the crate root by domain.

pub(crate) mod agent_browser_mcp;
pub(crate) mod agent_cli_driver;
pub(crate) mod agent_handoffs;
pub(crate) mod agent_models;
pub(crate) mod agent_orchestrator_db_tools;
pub(crate) mod agent_orchestrator_mcp;
pub(crate) mod agent_skill_cards;
pub(crate) mod agent_tools;
pub(crate) mod ai;
pub(crate) mod backup;
pub(crate) mod cloud;
pub(crate) mod credentials;
pub(crate) mod git_merge;
pub(crate) mod git_workspace;
pub(crate) mod local_agent_sessions;
pub(crate) mod native_codex_reader;
pub(crate) mod native_session_reader;
pub(crate) mod project_context;
pub(crate) mod project_memory;
pub(crate) mod query;
pub(crate) mod relationships;
pub(crate) mod search_aliases;
pub(crate) mod semantics;
pub(crate) mod settings;
pub(crate) mod storage;
pub(crate) mod workspace_records;
