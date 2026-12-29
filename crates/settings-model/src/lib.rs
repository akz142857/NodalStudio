//! Versioned, non-sensitive settings shared by desktop persistence and policy evaluation.
#![allow(clippy::struct_excessive_bools)]

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

pub const SETTINGS_SCHEMA_VERSION: u16 = 1;
pub const DEFAULT_EXTERNAL_MCP_PORT: u16 = 19847;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub schema_version: u16,
    pub legacy_storage_migration_version: u16,
    pub general: GeneralSettings,
    pub appearance: AppearanceSettings,
    pub canvas: CanvasSettings,
    #[serde(default)]
    pub connection_defaults: ConnectionDefaults,
    pub history: HistorySettings,
    pub privacy: PrivacySettings,
    pub notifications: NotificationSettings,
    pub shortcuts: ShortcutSettings,
    pub updates: UpdateSettings,
    #[serde(default)]
    pub terminal: TerminalSettings,
    #[serde(default)]
    pub browser_bridge: BrowserBridgeSettings,
    #[serde(default)]
    pub external_mcp: ExternalMcpSettings,
    pub advanced: AdvancedSettings,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            legacy_storage_migration_version: 0,
            general: GeneralSettings::default(),
            appearance: AppearanceSettings::default(),
            canvas: CanvasSettings::default(),
            connection_defaults: ConnectionDefaults::default(),
            history: HistorySettings::default(),
            privacy: PrivacySettings::default(),
            notifications: NotificationSettings::default(),
            shortcuts: ShortcutSettings::default(),
            updates: UpdateSettings::default(),
            terminal: TerminalSettings::default(),
            browser_bridge: BrowserBridgeSettings::default(),
            external_mcp: ExternalMcpSettings::default(),
            advanced: AdvancedSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalMcpSettings {
    pub enabled: bool,
    pub port: u16,
}

impl Default for ExternalMcpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_EXTERNAL_MCP_PORT,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserBridgeProfileMode {
    #[default]
    Ephemeral,
    Project,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserBridgeMcpMode {
    #[default]
    ObserveOnly,
    Interactive,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BrowserBridgeSettings {
    pub custom_binary_path: String,
    pub profile_mode: BrowserBridgeProfileMode,
    pub default_mcp_mode: BrowserBridgeMcpMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalCursorStyle {
    Block,
    Bar,
    Underline,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalCursorInactiveStyle {
    #[default]
    Outline,
    Block,
    Bar,
    Underline,
    None,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalPalette {
    #[default]
    Application,
    Nord,
    SolarizedLight,
}

const fn default_terminal_cursor_width() -> u16 {
    1
}

fn is_optional_hex_color(value: &str) -> bool {
    value.is_empty()
        || (value.len() == 7
            && value.starts_with('#')
            && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalSettings {
    pub font_family: String,
    pub font_size: u16,
    pub cursor_style: TerminalCursorStyle,
    #[serde(default = "default_terminal_cursor_width")]
    pub cursor_width: u16,
    pub cursor_blink: bool,
    #[serde(default)]
    pub cursor_inactive_style: TerminalCursorInactiveStyle,
    #[serde(default)]
    pub cursor_color: String,
    #[serde(default)]
    pub cursor_text_color: String,
    #[serde(default)]
    pub palette: TerminalPalette,
    pub scrollback: u32,
    pub default_shell: String,
    pub copy_on_select: bool,
    #[serde(default)]
    pub option_as_meta: bool,
    #[serde(default)]
    pub default_cwd: String,
    #[serde(default)]
    pub custom_home_dir: String,
    #[serde(default)]
    pub use_user_shell_config: bool,
    #[serde(default = "default_true")]
    pub restore_workspace_layout: bool,
}

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            font_family: String::new(),
            font_size: 13,
            cursor_style: TerminalCursorStyle::Block,
            cursor_width: default_terminal_cursor_width(),
            cursor_blink: true,
            cursor_inactive_style: TerminalCursorInactiveStyle::default(),
            cursor_color: String::new(),
            cursor_text_color: String::new(),
            palette: TerminalPalette::default(),
            scrollback: 5_000,
            default_shell: String::new(),
            copy_on_select: false,
            option_as_meta: false,
            default_cwd: String::new(),
            custom_home_dir: String::new(),
            use_user_shell_config: false,
            restore_workspace_layout: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionDefaults {
    pub database_engine: DatabaseEngine,
    pub ssl_mode: DefaultSslMode,
}

impl Default for ConnectionDefaults {
    fn default() -> Self {
        Self {
            database_engine: DatabaseEngine::PostgreSql,
            ssl_mode: DefaultSslMode::Disable,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneralSettings {
    pub language: Language,
    pub theme: Theme,
    pub ui_scale_percent: u16,
    pub start_page: StartPage,
    pub reopen_last_workspace: bool,
    pub confirm_before_quit: bool,
    pub date_time_format: DateTimeFormat,
    #[serde(default)]
    pub last_source_id: Option<Uuid>,
    #[serde(default = "default_last_view_mode")]
    pub last_view_mode: String,
}

fn default_last_view_mode() -> String {
    "code".into()
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            language: Language::System,
            theme: Theme::System,
            ui_scale_percent: 110,
            start_page: StartPage::LastDataSource,
            reopen_last_workspace: true,
            confirm_before_quit: true,
            date_time_format: DateTimeFormat::Local,
            last_source_id: None,
            last_view_mode: default_last_view_mode(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceSettings {
    pub density: Density,
    #[serde(default)]
    pub center_documents: bool,
    #[serde(default)]
    pub center_videos: bool,
    #[serde(default = "default_reading_width")]
    pub reading_width: u16,
    pub ui_font_size: u16,
    pub node_font_size: u16,
    pub monospace_font_size: u16,
    pub reduce_motion: bool,
    pub high_contrast_relations: bool,
    pub color_blind_palette: bool,
    pub left_sidebar_expanded: bool,
    pub left_sidebar_width: u16,
    pub right_sidebar_expanded: bool,
    pub right_sidebar_width: u16,
    pub restore_sidebar_state: bool,
}

const fn default_reading_width() -> u16 {
    880
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            density: Density::Comfortable,
            center_documents: false,
            center_videos: false,
            reading_width: default_reading_width(),
            ui_font_size: 13,
            node_font_size: 12,
            monospace_font_size: 11,
            reduce_motion: false,
            high_contrast_relations: false,
            color_blind_palette: false,
            left_sidebar_expanded: true,
            left_sidebar_width: 322,
            right_sidebar_expanded: false,
            right_sidebar_width: 280,
            restore_sidebar_state: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasSettings {
    pub show_schema: bool,
    pub show_table_comments: bool,
    pub show_column_types: bool,
    pub show_column_nullable: bool,
    pub show_column_defaults: bool,
    pub show_column_comments: bool,
    pub show_key_badges: bool,
    pub indexes: IndexDisplay,
    pub max_initial_columns: u16,
    pub show_declared_relationships: bool,
    pub show_inferred_relationships: bool,
    pub field_level_edges: bool,
    pub show_relation_names: bool,
    pub show_cardinality: bool,
    pub show_referential_actions: bool,
    pub relationship_highlight_depth: u8,
    pub edge_style: EdgeStyle,
    #[serde(default)]
    pub edge_notation: EdgeNotation,
    pub layout_direction: LayoutDirection,
    pub node_spacing: u16,
    pub layer_spacing: u16,
    pub edge_spacing: u16,
    pub restore_personal_layout: bool,
    pub large_model_threshold: u16,
}

impl Default for CanvasSettings {
    fn default() -> Self {
        Self {
            show_schema: true,
            show_table_comments: true,
            show_column_types: true,
            show_column_nullable: true,
            show_column_defaults: false,
            show_column_comments: true,
            show_key_badges: true,
            indexes: IndexDisplay::Expanded,
            max_initial_columns: 60,
            show_declared_relationships: true,
            show_inferred_relationships: true,
            field_level_edges: true,
            show_relation_names: false,
            show_cardinality: false,
            show_referential_actions: false,
            relationship_highlight_depth: 1,
            edge_style: EdgeStyle::Orthogonal,
            edge_notation: EdgeNotation::Arrow,
            layout_direction: LayoutDirection::LeftToRight,
            node_spacing: 70,
            layer_spacing: 110,
            edge_spacing: 24,
            restore_personal_layout: true,
            large_model_threshold: 500,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySettings {
    pub capture_policy: CapturePolicy,
    pub retention: RetentionPolicy,
    pub retention_value: u16,
    pub preserve_high_risk: bool,
    pub storage_warning_megabytes: u32,
}

impl Default for HistorySettings {
    fn default() -> Self {
        Self {
            capture_policy: CapturePolicy::OnChange,
            retention: RetentionPolicy::Forever,
            retention_value: 100,
            preserve_high_risk: true,
            storage_warning_megabytes: 1024,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacySettings {
    #[serde(default = "default_true")]
    pub local_adaptation: bool,
    #[serde(default = "default_true")]
    pub local_semantic_search: bool,
    pub offline_mode: bool,
    pub diagnostics_enabled: bool,
    pub crash_reports_enabled: bool,
    pub log_level: LogLevel,
    pub log_retention_days: u16,
}

const fn default_true() -> bool {
    true
}

impl Default for PrivacySettings {
    fn default() -> Self {
        Self {
            local_adaptation: default_true(),
            local_semantic_search: default_true(),
            offline_mode: false,
            diagnostics_enabled: false,
            crash_reports_enabled: false,
            log_level: LogLevel::Warn,
            log_retention_days: 14,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    pub schema_changes: ChangeNotificationLevel,
    pub git_conflicts: bool,
    pub cloud_failures: bool,
    pub storage_warnings: bool,
    pub update_available: bool,
    pub system_notifications: bool,
    pub quiet_hours_enabled: bool,
    pub quiet_hours_start: String,
    pub quiet_hours_end: String,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            schema_changes: ChangeNotificationLevel::HighRisk,
            git_conflicts: true,
            cloud_failures: true,
            storage_warnings: true,
            update_available: true,
            system_notifications: false,
            quiet_hours_enabled: false,
            quiet_hours_start: "22:00".into(),
            quiet_hours_end: "08:00".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutSettings {
    pub bindings: BTreeMap<String, String>,
}

impl Default for ShortcutSettings {
    fn default() -> Self {
        Self {
            bindings: BTreeMap::from([
                ("openSettings".into(), "Mod+,".into()),
                ("focusSearch".into(), "Mod+F".into()),
                ("refreshSchema".into(), "Mod+R".into()),
                ("toggleLeftSidebar".into(), "Mod+Shift+L".into()),
                ("toggleRightInspector".into(), "Mod+Shift+I".into()),
                ("fitCanvas".into(), "F".into()),
                ("focusSelectedTable".into(), "Enter".into()),
                ("relayoutCanvas".into(), "Mod+Shift+R".into()),
            ]),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettings {
    pub automatic_checks: bool,
    pub channel: UpdateChannel,
    pub custom_feed_url: Option<String>,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            automatic_checks: true,
            channel: UpdateChannel::Stable,
            custom_feed_url: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedSettings {
    pub performance_metrics: bool,
    pub layout_worker_timeout_ms: u32,
    pub render_degrade_threshold: u16,
    pub beta_features: bool,
    #[serde(default = "default_experimental_features")]
    pub experimental_features: BTreeMap<String, bool>,
    #[serde(default = "default_extensions")]
    pub extensions: BTreeMap<String, bool>,
}

const POSTGRES_BATCH_READ_SETUP: &str = "postgresBatchReadSetup";

impl AdvancedSettings {
    #[must_use]
    pub fn postgres_batch_read_setup_enabled(&self) -> bool {
        self.beta_features
            && self.experimental_features.get(POSTGRES_BATCH_READ_SETUP) == Some(&true)
    }
}

fn default_experimental_features() -> BTreeMap<String, bool> {
    BTreeMap::from([
        ("largeModelVirtualization".into(), false),
        ("relationshipInferenceV2".into(), false),
        (POSTGRES_BATCH_READ_SETUP.into(), false),
    ])
}

fn default_extensions() -> BTreeMap<String, bool> {
    BTreeMap::from([
        ("environmentDrift".into(), true),
        ("migrationProvenance".into(), true),
        ("codeLineage".into(), true),
    ])
}

impl Default for AdvancedSettings {
    fn default() -> Self {
        Self {
            performance_metrics: false,
            layout_worker_timeout_ms: 15_000,
            render_degrade_threshold: 500,
            beta_features: false,
            experimental_features: default_experimental_features(),
            extensions: default_extensions(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceSettings {
    pub schema_version: u16,
    pub legacy_storage_migration_version: u16,
    pub source_id: Uuid,
    pub refresh: RefreshSettings,
    pub storage: SourceStorageSettings,
    pub git: GitSettings,
    pub ai: AiSettings,
    pub cloud: CloudSettings,
}

impl DataSourceSettings {
    /// Keep local service destinations and credentials out of portable imports.
    /// Unknown sources must pass their local defaults instead.
    pub fn preserve_local_bindings(&mut self, local: &Self) {
        self.ai.clone_from(&local.ai);
        self.cloud.clone_from(&local.cloud);
        self.git.clone_from(&local.git);
        self.refresh.auto_connect = false;
    }

    pub fn defaults_for(source_id: Uuid) -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            legacy_storage_migration_version: 0,
            source_id,
            refresh: RefreshSettings::default(),
            storage: SourceStorageSettings::default(),
            git: GitSettings::default(),
            ai: AiSettings::default(),
            cloud: CloudSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshSettings {
    pub interval_seconds: u32,
    pub pause_in_background: bool,
    pub change_notifications: ChangeNotificationLevel,
    pub connection_timeout_seconds: u16,
    pub introspection_timeout_seconds: u16,
    pub auto_connect: bool,
}

impl Default for RefreshSettings {
    fn default() -> Self {
        Self {
            interval_seconds: 30,
            pause_in_background: true,
            change_notifications: ChangeNotificationLevel::HighRisk,
            connection_timeout_seconds: 15,
            introspection_timeout_seconds: 60,
            auto_connect: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceStorageSettings {
    pub capture_policy: CapturePolicy,
    pub retention: RetentionPolicy,
    pub retention_value: u16,
    pub preserve_high_risk: bool,
}

impl Default for SourceStorageSettings {
    fn default() -> Self {
        Self {
            capture_policy: CapturePolicy::OnChange,
            retention: RetentionPolicy::Forever,
            retention_value: 100,
            preserve_high_risk: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitSettings {
    pub repository_path: String,
    pub commit_reminders: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReplyLanguage {
    #[default]
    Interface,
    English,
    Chinese,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReplyDetail {
    Concise,
    #[default]
    Balanced,
    Detailed,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminologyStyle {
    Plain,
    #[default]
    Technical,
    Bilingual,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplyPreferences {
    pub language: ReplyLanguage,
    pub detail: ReplyDetail,
    pub terminology: TerminologyStyle,
    pub additional_instructions: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    pub enabled: bool,
    pub provider: AiProviderKind,
    pub endpoint: String,
    pub model: String,
    pub timeout_seconds: u16,
    pub max_retries: u8,
    pub max_concurrency: u8,
    pub context_scope: AiContextScope,
    #[serde(default)]
    pub reply_preferences: ReplyPreferences,
    pub include_comments: bool,
    pub include_confirmed_semantics: bool,
    pub credential_configured: bool,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: AiProviderKind::Offline,
            endpoint: String::new(),
            model: String::new(),
            timeout_seconds: 30,
            max_retries: 1,
            max_concurrency: 2,
            context_scope: AiContextScope::CurrentTable,
            reply_preferences: ReplyPreferences::default(),
            include_comments: true,
            include_confirmed_semantics: true,
            credential_configured: false,
        }
    }
}

/// Only explicitly complete collections authorize removing missing local items.
/// Older bundles have no declaration and can only upsert the records they contain.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCollections {
    pub saved_views: bool,
    pub annotations: bool,
    pub domains: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSettings {
    pub enabled: bool,
    pub endpoint: String,
    #[serde(default)]
    pub viewer_url: String,
    pub account_label: String,
    pub team_id: String,
    pub project_id: String,
    pub sync_semantics: bool,
    pub sync_domains: bool,
    pub sync_saved_views: bool,
    pub sync_change_sets: bool,
    pub sync_snapshots: bool,
    pub sync_shared_layouts: bool,
    pub sync_personal_layouts: bool,
    pub conflict_strategy: ConflictStrategy,
    pub credential_configured: bool,
    #[serde(default)]
    pub base_version: i64,
    #[serde(default)]
    pub last_success_at: Option<String>,
}

impl Default for CloudSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: String::new(),
            viewer_url: String::new(),
            account_label: String::new(),
            team_id: String::new(),
            project_id: String::new(),
            sync_semantics: true,
            sync_domains: true,
            sync_saved_views: true,
            sync_change_sets: true,
            sync_snapshots: false,
            sync_shared_layouts: true,
            sync_personal_layouts: false,
            conflict_strategy: ConflictStrategy::Ask,
            credential_configured: false,
            base_version: 0,
            last_success_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationPolicy {
    pub version: u64,
    pub source: String,
    pub expires_at: Option<String>,
    pub force_offline: bool,
    #[serde(default)]
    pub force_database_read_only: bool,
    pub allow_remote_ai: bool,
    pub allow_cloud_sync: bool,
    pub allow_diagnostics: bool,
    pub allow_update_checks: bool,
    pub max_retention_days: Option<u16>,
}

impl Default for OrganizationPolicy {
    fn default() -> Self {
        Self {
            version: 0,
            source: "Local defaults".into(),
            expires_at: None,
            force_offline: false,
            force_database_read_only: false,
            allow_remote_ai: true,
            allow_cloud_sync: true,
            allow_diagnostics: true,
            allow_update_checks: true,
            max_retention_days: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSetting {
    pub path: String,
    pub source: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSettings {
    pub app: AppSettings,
    pub source: Option<DataSourceSettings>,
    pub project: Option<ProjectSettings>,
    pub managed: Vec<ManagedSetting>,
    #[serde(default = "default_true")]
    pub remote_ai_allowed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSettings {
    pub schema_version: u16,
    pub project_id: String,
    pub shared_canvas: Option<CanvasSettings>,
    pub allow_snapshot_sync: bool,
    pub allow_shared_layouts: bool,
    pub allow_remote_ai: bool,
    pub updated_at: String,
}

impl ProjectSettings {
    pub fn defaults_for(project_id: impl Into<String>) -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            project_id: project_id.into(),
            shared_canvas: None,
            allow_snapshot_sync: false,
            allow_shared_layouts: true,
            allow_remote_ai: true,
            updated_at: String::new(),
        }
    }

    /// Verifies the project identity and shared Settings schema.
    ///
    /// # Errors
    ///
    /// Returns an error when the document cannot be safely applied.
    pub fn validate(&self) -> Result<(), SettingsValidationError> {
        if self.schema_version != SETTINGS_SCHEMA_VERSION {
            return Err(SettingsValidationError::UnsupportedVersion);
        }
        if self.project_id.trim().is_empty() {
            return Err(SettingsValidationError::InvalidProjectId);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub snapshot_bytes: u64,
    pub semantic_bytes: u64,
    pub layout_bytes: u64,
    pub sync_queue_bytes: u64,
    pub settings_bytes: u64,
    pub snapshot_count: u64,
    pub pending_sync_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityStatus {
    pub offline_mode: bool,
    pub database_credential_configured: bool,
    pub ai_credential_configured: bool,
    pub cloud_credential_configured: bool,
    pub weak_ssl_sources: u64,
    pub failed_or_conflicted_sync_items: u64,
    pub stale_model_sources: u64,
    pub unresolved_git_conflict_reports: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeDriverStatus {
    pub repository_is_git: bool,
    pub manifest_present: bool,
    pub attributes_configured: bool,
    pub driver_configured: bool,
    #[serde(default)]
    pub driver_version: Option<String>,
    #[serde(default)]
    pub expected_version: String,
    #[serde(default)]
    pub install_command: String,
    pub conflict_reports: Vec<String>,
    pub fingerprint_matches: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsExportBundle {
    pub format_version: u16,
    pub exported_at: String,
    pub app: AppSettings,
    pub sources: Vec<DataSourceSettings>,
}

impl SettingsExportBundle {
    pub fn sanitize(&mut self) {
        self.app.external_mcp.enabled = false;
        for source in &mut self.sources {
            source.ai.credential_configured = false;
            source.cloud.credential_configured = false;
        }
    }

    /// Validates every document before it is imported into local persistence.
    ///
    /// # Errors
    ///
    /// Returns an error when the format or any nested settings document is invalid.
    pub fn validate(&self) -> Result<(), SettingsValidationError> {
        if self.format_version != SETTINGS_SCHEMA_VERSION {
            return Err(SettingsValidationError::UnsupportedVersion);
        }
        self.app.validate()?;
        for source in &self.sources {
            source.validate()?;
        }
        Ok(())
    }
}

pub fn apply_policy(
    app: AppSettings,
    source: Option<DataSourceSettings>,
    policy: &OrganizationPolicy,
) -> EffectiveSettings {
    apply_settings_layers(app, source, None, policy)
}

#[allow(clippy::too_many_lines)]
pub fn apply_settings_layers(
    mut app: AppSettings,
    mut source: Option<DataSourceSettings>,
    project: Option<ProjectSettings>,
    policy: &OrganizationPolicy,
) -> EffectiveSettings {
    let mut managed = Vec::new();
    if let (Some(source_settings), Some(project_settings)) = (&mut source, &project) {
        if let Some(shared_canvas) = &project_settings.shared_canvas {
            app.canvas.clone_from(shared_canvas);
            managed.push(ManagedSetting {
                path: "canvas".into(),
                source: format!("Project {}", project_settings.project_id),
                reason: "This project shares a common ER presentation policy.".into(),
            });
        }
        if !project_settings.allow_snapshot_sync {
            source_settings.cloud.sync_snapshots = false;
            managed.push(ManagedSetting {
                path: "cloud.syncSnapshots".into(),
                source: format!("Project {}", project_settings.project_id),
                reason: "Snapshot sync is disabled for this project.".into(),
            });
        }
        if !project_settings.allow_shared_layouts {
            source_settings.cloud.sync_shared_layouts = false;
        }
        if !project_settings.allow_remote_ai
            && source_settings.ai.provider != AiProviderKind::Offline
        {
            source_settings.ai.enabled = false;
            managed.push(ManagedSetting {
                path: "ai.enabled".into(),
                source: format!("Project {}", project_settings.project_id),
                reason: "Remote AI is disabled for this project.".into(),
            });
        }
    }
    let mut lock = |path: &str, reason: &str| {
        managed.push(ManagedSetting {
            path: path.into(),
            source: policy.source.clone(),
            reason: reason.into(),
        });
    };
    if policy.force_offline {
        app.privacy.offline_mode = true;
        lock(
            "privacy.offlineMode",
            "The organization requires offline operation.",
        );
    }
    if policy.force_database_read_only {
        lock(
            "database.globalReadOnly",
            "The organization enforces global database read-only mode.",
        );
    }
    if !policy.allow_diagnostics || app.privacy.offline_mode {
        app.privacy.diagnostics_enabled = false;
        app.privacy.crash_reports_enabled = false;
        lock(
            "privacy.diagnosticsEnabled",
            "External diagnostics are not allowed.",
        );
    }
    if !policy.allow_update_checks || app.privacy.offline_mode {
        app.updates.automatic_checks = false;
        lock(
            "updates.automaticChecks",
            "External update checks are not allowed.",
        );
    }
    let remote_ai_allowed = !app.privacy.offline_mode
        && policy.allow_remote_ai
        && project.as_ref().is_none_or(|p| p.allow_remote_ai);
    if !policy.allow_remote_ai || app.privacy.offline_mode {
        if let Some(settings) = &mut source
            && settings.ai.provider != AiProviderKind::Offline
        {
            settings.ai.enabled = false;
        }
        lock("ai.enabled", "Remote AI is disabled by privacy policy.");
        app.external_mcp.enabled = false;
        lock(
            "externalMcp.enabled",
            "External MCP is disabled by offline mode or remote AI policy.",
        );
    }
    if let Some(settings) = &mut source {
        if !policy.allow_cloud_sync || app.privacy.offline_mode {
            settings.cloud.enabled = false;
            lock("cloud.enabled", "Cloud sync is disabled by privacy policy.");
        }
        if let Some(days) = policy.max_retention_days
            && settings.storage.retention == RetentionPolicy::Days
            && settings.storage.retention_value > days
        {
            settings.storage.retention_value = days;
            lock(
                "storage.retentionValue",
                "Retention is limited by organization policy.",
            );
        }
    }
    EffectiveSettings {
        app,
        source,
        project,
        managed,
        remote_ai_allowed,
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum SettingsValidationError {
    #[error("settings schema version is not supported")]
    UnsupportedVersion,
    #[error("UI scale must be between 90 and 125 percent")]
    InvalidUiScale,
    #[error("sidebar width is outside the supported range")]
    InvalidSidebarWidth,
    #[error("reading width must be between 320 and 3840 pixels")]
    InvalidReadingWidth,
    #[error("terminal cursor width must be between 1 and 5 pixels")]
    InvalidTerminalCursorWidth,
    #[error("terminal cursor color must be empty or a 6-digit hex color")]
    InvalidTerminalCursorColor,
    #[error("refresh interval must be off or at least 30 seconds")]
    InvalidRefreshInterval,
    #[error("timeout values must be greater than zero")]
    InvalidTimeout,
    #[error("AI additional instructions must not exceed 1000 characters")]
    InvalidAiInstructions,
    #[error("remote endpoints must use HTTP or HTTPS")]
    InvalidEndpoint,
    #[error("retention value must be greater than zero")]
    InvalidRetention,
    #[error("project settings require a project identifier")]
    InvalidProjectId,
    #[error("browser binary path must not exceed 1024 characters or contain control characters")]
    InvalidBrowserBinaryPath,
    #[error("external MCP port must be 0 or between 1024 and 65535")]
    InvalidExternalMcpPort,
}

impl AppSettings {
    /// Verifies schema compatibility and bounded UI/storage values.
    ///
    /// # Errors
    ///
    /// Returns the first invalid or unsupported setting.
    pub fn validate(&self) -> Result<(), SettingsValidationError> {
        if self.schema_version != SETTINGS_SCHEMA_VERSION {
            return Err(SettingsValidationError::UnsupportedVersion);
        }
        if !(90..=125).contains(&self.general.ui_scale_percent) {
            return Err(SettingsValidationError::InvalidUiScale);
        }
        if !(320..=3840).contains(&self.appearance.reading_width) {
            return Err(SettingsValidationError::InvalidReadingWidth);
        }
        if !(220..=480).contains(&self.appearance.left_sidebar_width)
            || !(240..=520).contains(&self.appearance.right_sidebar_width)
        {
            return Err(SettingsValidationError::InvalidSidebarWidth);
        }
        if self.history.retention != RetentionPolicy::Forever && self.history.retention_value == 0 {
            return Err(SettingsValidationError::InvalidRetention);
        }
        if !(1..=5).contains(&self.terminal.cursor_width) {
            return Err(SettingsValidationError::InvalidTerminalCursorWidth);
        }
        if !is_optional_hex_color(&self.terminal.cursor_color)
            || !is_optional_hex_color(&self.terminal.cursor_text_color)
        {
            return Err(SettingsValidationError::InvalidTerminalCursorColor);
        }
        if self.browser_bridge.custom_binary_path.len() > 1024
            || self
                .browser_bridge
                .custom_binary_path
                .chars()
                .any(char::is_control)
        {
            return Err(SettingsValidationError::InvalidBrowserBinaryPath);
        }
        if self.external_mcp.port != 0 && self.external_mcp.port < 1024 {
            return Err(SettingsValidationError::InvalidExternalMcpPort);
        }
        Ok(())
    }
}

impl DataSourceSettings {
    /// Verifies source-scoped intervals, endpoints, timeouts, and retention values.
    ///
    /// # Errors
    ///
    /// Returns the first invalid or unsupported setting.
    pub fn validate(&self) -> Result<(), SettingsValidationError> {
        if self
            .ai
            .reply_preferences
            .additional_instructions
            .chars()
            .count()
            > 1000
        {
            return Err(SettingsValidationError::InvalidAiInstructions);
        }
        if self.schema_version != SETTINGS_SCHEMA_VERSION {
            return Err(SettingsValidationError::UnsupportedVersion);
        }
        if self.refresh.interval_seconds != 0 && self.refresh.interval_seconds < 30 {
            return Err(SettingsValidationError::InvalidRefreshInterval);
        }
        if self.refresh.connection_timeout_seconds == 0
            || self.refresh.introspection_timeout_seconds == 0
            || self.ai.timeout_seconds == 0
        {
            return Err(SettingsValidationError::InvalidTimeout);
        }
        if self.storage.retention != RetentionPolicy::Forever && self.storage.retention_value == 0 {
            return Err(SettingsValidationError::InvalidRetention);
        }
        for endpoint in [
            &self.ai.endpoint,
            &self.cloud.endpoint,
            &self.cloud.viewer_url,
        ] {
            if !endpoint.is_empty()
                && !endpoint.starts_with("https://")
                && !endpoint.starts_with("http://")
            {
                return Err(SettingsValidationError::InvalidEndpoint);
            }
        }
        Ok(())
    }
}

macro_rules! string_enum {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $name { $($variant),+ }
    };
}

string_enum!(Language { System, ZhCn, En });
string_enum!(Theme {
    System,
    Dark,
    Light
});
string_enum!(StartPage {
    LastDataSource,
    Connection,
    Blank
});
string_enum!(DateTimeFormat { Local, Iso8601 });
string_enum!(Density {
    Comfortable,
    Compact
});
string_enum!(IndexDisplay {
    Expanded,
    Collapsed,
    Hidden
});
string_enum!(EdgeStyle { Orthogonal, Curved });
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EdgeNotation {
    #[default]
    Arrow,
    CrowsFoot,
}
string_enum!(LayoutDirection {
    LeftToRight,
    TopToBottom
});
string_enum!(CapturePolicy {
    OnChange,
    Interval,
    Manual
});
string_enum!(RetentionPolicy {
    Forever,
    Count,
    Days
});
string_enum!(LogLevel {
    Error,
    Warn,
    Info,
    Debug
});
string_enum!(ChangeNotificationLevel { All, HighRisk, Off });
string_enum!(UpdateChannel { Stable, Beta });
string_enum!(AiProviderKind {
    Offline,
    OpenAiCompatible
});
string_enum!(AiContextScope {
    CurrentTable,
    OneHop,
    Domain
});
string_enum!(ConflictStrategy {
    Ask,
    KeepLocal,
    KeepRemote
});
string_enum!(DatabaseEngine {
    PostgreSql,
    MySql,
    Sqlite
});
string_enum!(DefaultSslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_viewing_defaults_for_legacy_settings_and_round_trips() {
        let mut legacy = serde_json::to_value(AppSettings::default()).unwrap();
        let appearance = legacy["appearance"].as_object_mut().unwrap();
        for field in ["centerDocuments", "centerVideos", "readingWidth"] {
            appearance.remove(field);
        }
        let mut app: AppSettings = serde_json::from_value(legacy).unwrap();
        assert_eq!(app.appearance, AppearanceSettings::default());
        app.appearance.center_documents = true;
        app.appearance.center_videos = true;
        app.appearance.reading_width = 720;
        app.validate().unwrap();
        let saved = serde_json::to_value(&app).unwrap();
        assert_eq!(saved["appearance"]["readingWidth"], 720);
        assert_eq!(serde_json::from_value::<AppSettings>(saved).unwrap(), app);
        for width in [319, 3841] {
            app.appearance.reading_width = width;
            assert!(matches!(
                app.validate(),
                Err(SettingsValidationError::InvalidReadingWidth)
            ));
        }
    }

    #[test]
    fn terminal_appearance_defaults_for_legacy_settings_and_survives_round_trip() {
        let mut legacy = serde_json::to_value(AppSettings::default()).unwrap();
        let terminal = legacy["terminal"].as_object_mut().unwrap();
        terminal.remove("cursorWidth");
        terminal.remove("cursorInactiveStyle");
        terminal.remove("cursorColor");
        terminal.remove("cursorTextColor");
        terminal.remove("optionAsMeta");
        terminal.remove("palette");
        let mut app: AppSettings = serde_json::from_value(legacy).unwrap();
        assert_eq!(app.terminal.cursor_width, 1);
        assert_eq!(
            app.terminal.cursor_inactive_style,
            TerminalCursorInactiveStyle::Outline
        );
        assert!(app.terminal.cursor_color.is_empty());
        assert!(app.terminal.cursor_text_color.is_empty());
        assert!(!app.terminal.option_as_meta);
        assert_eq!(app.terminal.palette, TerminalPalette::Application);

        app.terminal.cursor_width = 4;
        app.terminal.cursor_inactive_style = TerminalCursorInactiveStyle::None;
        app.terminal.cursor_color = "#007aff".to_owned();
        app.terminal.cursor_text_color = "#ffffff".to_owned();
        app.terminal.option_as_meta = true;
        app.terminal.palette = TerminalPalette::Nord;
        let restored: AppSettings =
            serde_json::from_value(serde_json::to_value(&app).unwrap()).unwrap();
        assert_eq!(restored, app);
        assert!(restored.validate().is_ok());

        app.terminal.cursor_color = "not-a-color".to_owned();
        assert_eq!(
            app.validate(),
            Err(SettingsValidationError::InvalidTerminalCursorColor)
        );
        app.terminal.cursor_color = "#007aff".to_owned();

        app.terminal.cursor_width = 0;
        assert_eq!(
            app.validate(),
            Err(SettingsValidationError::InvalidTerminalCursorWidth)
        );
    }

    #[test]
    fn update_checks_default_on_but_preserve_an_explicit_opt_out() {
        assert!(AppSettings::default().updates.automatic_checks);
        let stored: UpdateSettings = serde_json::from_value(serde_json::json!({
            "automaticChecks": false, "channel": "stable", "customFeedUrl": null
        }))
        .unwrap();
        assert!(!stored.automatic_checks);
    }

    #[test]
    fn defaults_are_valid_and_do_not_serialize_secrets() {
        let app = AppSettings::default();
        let source = DataSourceSettings::defaults_for(Uuid::new_v4());
        app.validate().unwrap();
        source.validate().unwrap();
        let serialized = serde_json::to_string(&(app, source)).unwrap();
        for forbidden in ["password", "apiKey", "accessToken", "connectionString"] {
            assert!(!serialized.contains(forbidden));
        }
    }

    #[test]
    fn offline_policy_disables_every_external_capability() {
        let mut app = AppSettings::default();
        app.privacy.diagnostics_enabled = true;
        app.updates.automatic_checks = true;
        let mut source = DataSourceSettings::defaults_for(Uuid::new_v4());
        source.ai.enabled = true;
        source.ai.provider = AiProviderKind::OpenAiCompatible;
        source.cloud.enabled = true;
        let effective = apply_policy(
            app,
            Some(source),
            &OrganizationPolicy {
                force_offline: true,
                ..OrganizationPolicy::default()
            },
        );
        assert!(effective.app.privacy.offline_mode);
        assert!(!effective.app.privacy.diagnostics_enabled);
        assert!(!effective.app.updates.automatic_checks);
        assert!(!effective.source.unwrap().cloud.enabled);
    }

    #[test]
    fn organization_policy_enforces_global_database_read_only_and_defaults_backward_compatibly() {
        let legacy_json = r#"{
            "version": 1,
            "source": "Legacy org",
            "expiresAt": null,
            "forceOffline": false,
            "allowRemoteAi": true,
            "allowCloudSync": true,
            "allowDiagnostics": true,
            "allowUpdateChecks": true,
            "maxRetentionDays": null
        }"#;
        let parsed: OrganizationPolicy = serde_json::from_str(legacy_json).unwrap();
        assert!(!parsed.force_database_read_only);

        let effective = apply_policy(
            AppSettings::default(),
            None,
            &OrganizationPolicy {
                source: "Security Policy".into(),
                force_database_read_only: true,
                ..OrganizationPolicy::default()
            },
        );
        assert!(
            effective
                .managed
                .iter()
                .any(|item| item.path == "database.globalReadOnly"
                    && item.source == "Security Policy")
        );
    }

    #[test]
    fn rejects_unsafe_refresh_and_endpoint_values() {
        let mut source = DataSourceSettings::defaults_for(Uuid::new_v4());
        source.refresh.interval_seconds = 5;
        assert_eq!(
            source.validate(),
            Err(SettingsValidationError::InvalidRefreshInterval)
        );
        source.refresh.interval_seconds = 30;
        source.cloud.endpoint = "file:///tmp/token".into();
        assert_eq!(
            source.validate(),
            Err(SettingsValidationError::InvalidEndpoint)
        );
    }

    #[test]
    fn settings_export_removes_credential_presence_metadata() {
        let mut source = DataSourceSettings::defaults_for(Uuid::new_v4());
        source.ai.credential_configured = true;
        source.cloud.credential_configured = true;
        let mut bundle = SettingsExportBundle {
            format_version: SETTINGS_SCHEMA_VERSION,
            exported_at: "2026-07-11T00:00:00Z".into(),
            app: AppSettings::default(),
            sources: vec![source],
        };
        bundle.sanitize();
        bundle.validate().unwrap();
        assert!(!bundle.sources[0].ai.credential_configured);
        assert!(!bundle.sources[0].cloud.credential_configured);
    }

    #[test]
    fn project_rules_override_source_and_canvas_before_organization_policy() {
        let app = AppSettings::default();
        let mut source = DataSourceSettings::defaults_for(Uuid::new_v4());
        source.cloud.sync_snapshots = true;
        source.ai.enabled = true;
        source.ai.provider = AiProviderKind::OpenAiCompatible;
        let mut project = ProjectSettings::defaults_for("project-1");
        project.allow_snapshot_sync = false;
        project.allow_remote_ai = false;
        let shared_canvas = CanvasSettings {
            indexes: IndexDisplay::Hidden,
            ..CanvasSettings::default()
        };
        project.shared_canvas = Some(shared_canvas);

        let effective = apply_settings_layers(
            app,
            Some(source),
            Some(project),
            &OrganizationPolicy::default(),
        );

        assert_eq!(effective.app.canvas.indexes, IndexDisplay::Hidden);
        assert!(!effective.source.as_ref().unwrap().cloud.sync_snapshots);
        assert!(!effective.source.unwrap().ai.enabled);
        assert!(effective.managed.iter().any(|item| item.path == "canvas"));
    }

    #[test]
    fn local_semantic_search_defaults_on_for_legacy_settings_and_round_trips() {
        let mut legacy = serde_json::to_value(AppSettings::default()).unwrap();
        let privacy = legacy["privacy"].as_object_mut().unwrap();
        assert_eq!(
            privacy.get("localSemanticSearch"),
            Some(&serde_json::json!(true))
        );
        privacy.remove("localSemanticSearch");

        let mut restored: AppSettings = serde_json::from_value(legacy).unwrap();
        assert!(restored.privacy.local_semantic_search);
        assert!(restored.privacy.local_adaptation);

        restored.privacy.local_semantic_search = false;
        let round_tripped: AppSettings =
            serde_json::from_value(serde_json::to_value(&restored).unwrap()).unwrap();
        assert!(!round_tripped.privacy.local_semantic_search);
        assert!(round_tripped.validate().is_ok());
    }

    #[test]
    fn remote_ai_policy_applies_without_source_and_deserializes_backward_compatibly() {
        let org_blocked = apply_policy(
            AppSettings::default(),
            None,
            &OrganizationPolicy {
                source: "Corp Policy".into(),
                allow_remote_ai: false,
                ..OrganizationPolicy::default()
            },
        );
        assert!(!org_blocked.remote_ai_allowed);
        assert!(
            org_blocked
                .managed
                .iter()
                .any(|item| item.path == "ai.enabled" && item.source == "Corp Policy")
        );

        let offline_blocked = apply_policy(
            AppSettings::default(),
            None,
            &OrganizationPolicy {
                source: "Corp Policy".into(),
                force_offline: true,
                allow_remote_ai: true,
                ..OrganizationPolicy::default()
            },
        );
        assert!(!offline_blocked.remote_ai_allowed);
        assert!(
            offline_blocked
                .managed
                .iter()
                .any(|item| item.path == "ai.enabled")
        );

        let mut project = ProjectSettings::defaults_for("proj-strict");
        project.allow_remote_ai = false;
        let project_blocked = apply_settings_layers(
            AppSettings::default(),
            None,
            Some(project),
            &OrganizationPolicy::default(),
        );
        assert!(!project_blocked.remote_ai_allowed);

        let allowed = apply_policy(AppSettings::default(), None, &OrganizationPolicy::default());
        assert!(allowed.remote_ai_allowed);

        let mut legacy = serde_json::to_value(&allowed).unwrap();
        legacy.as_object_mut().unwrap().remove("remoteAiAllowed");
        let restored: EffectiveSettings = serde_json::from_value(legacy).unwrap();
        assert!(restored.remote_ai_allowed);
    }
}

#[cfg(test)]
mod reply_preferences_tests {
    use super::*;
    #[test]
    fn legacy_settings_default_and_preferences_round_trip() {
        let mut source = DataSourceSettings::defaults_for(Uuid::new_v4());
        let mut legacy = serde_json::to_value(&source).unwrap();
        legacy["ai"]
            .as_object_mut()
            .unwrap()
            .remove("replyPreferences");
        let restored: DataSourceSettings = serde_json::from_value(legacy).unwrap();
        assert_eq!(restored.ai.reply_preferences, ReplyPreferences::default());
        source.ai.reply_preferences = ReplyPreferences {
            language: ReplyLanguage::Chinese,
            detail: ReplyDetail::Detailed,
            terminology: TerminologyStyle::Bilingual,
            additional_instructions: "Explain aggregation grain first".into(),
        };
        let restored: DataSourceSettings =
            serde_json::from_value(serde_json::to_value(&source).unwrap()).unwrap();
        assert_eq!(restored, source);
        assert!(restored.validate().is_ok());
        source.ai.reply_preferences.additional_instructions = "x".repeat(1001);
        assert_eq!(
            source.validate(),
            Err(SettingsValidationError::InvalidAiInstructions)
        );
        assert!(
            serde_json::from_value::<ReplyPreferences>(serde_json::json!({"language":"arbitrary"}))
                .is_err()
        );
    }

    #[test]
    fn browser_bridge_defaults_ephemeral_and_validates_binary_path() {
        let legacy_json = serde_json::to_value(AppSettings::default()).unwrap();
        let mut without_bridge = legacy_json.as_object().unwrap().clone();
        without_bridge.remove("browserBridge");
        let restored: AppSettings =
            serde_json::from_value(serde_json::Value::Object(without_bridge)).unwrap();
        assert_eq!(
            restored.browser_bridge.profile_mode,
            BrowserBridgeProfileMode::Ephemeral
        );
        assert_eq!(
            restored.browser_bridge.default_mcp_mode,
            BrowserBridgeMcpMode::ObserveOnly
        );
        assert!(restored.validate().is_ok());

        let mut invalid = AppSettings::default();
        invalid.browser_bridge.custom_binary_path = "/Applications/Chrome\n--evil".into();
        assert_eq!(
            invalid.validate(),
            Err(SettingsValidationError::InvalidBrowserBinaryPath)
        );
    }

    #[test]
    fn external_mcp_defaults_backward_compatibly_and_rejects_privileged_ports() {
        let defaults = AppSettings::default();
        assert!(!defaults.external_mcp.enabled);
        assert_eq!(defaults.external_mcp.port, DEFAULT_EXTERNAL_MCP_PORT);
        assert_eq!(DEFAULT_EXTERNAL_MCP_PORT, 19847);
        assert!(defaults.validate().is_ok());

        let mut legacy = serde_json::to_value(&defaults).unwrap();
        legacy.as_object_mut().unwrap().remove("externalMcp");
        let restored: AppSettings = serde_json::from_value(legacy).unwrap();
        assert_eq!(restored.external_mcp, ExternalMcpSettings::default());

        let mut app = AppSettings::default();
        for port in [0_u16, 1024, DEFAULT_EXTERNAL_MCP_PORT, 65535] {
            app.external_mcp.port = port;
            assert!(app.validate().is_ok());
        }
        for port in [1_u16, 80, 443, 1023] {
            app.external_mcp.port = port;
            assert_eq!(
                app.validate(),
                Err(SettingsValidationError::InvalidExternalMcpPort)
            );
        }
    }

    #[test]
    fn external_mcp_policy_locks_on_offline_or_disallowed_remote_ai() {
        let mut enabled_app = AppSettings::default();
        enabled_app.external_mcp.enabled = true;

        let allowed = apply_policy(enabled_app.clone(), None, &OrganizationPolicy::default());
        assert!(allowed.app.external_mcp.enabled);
        assert!(
            !allowed
                .managed
                .iter()
                .any(|item| item.path == "externalMcp.enabled")
        );

        let mut user_offline = enabled_app.clone();
        user_offline.privacy.offline_mode = true;
        let effective_user_offline =
            apply_policy(user_offline, None, &OrganizationPolicy::default());
        assert!(!effective_user_offline.app.external_mcp.enabled);
        assert!(
            effective_user_offline
                .managed
                .iter()
                .any(|item| item.path == "externalMcp.enabled")
        );

        let effective_force_offline = apply_policy(
            enabled_app.clone(),
            None,
            &OrganizationPolicy {
                source: "Corp Policy".into(),
                force_offline: true,
                ..OrganizationPolicy::default()
            },
        );
        assert!(!effective_force_offline.app.external_mcp.enabled);
        assert!(
            effective_force_offline
                .managed
                .iter()
                .any(|item| { item.path == "externalMcp.enabled" && item.source == "Corp Policy" })
        );

        let effective_no_remote_ai = apply_policy(
            enabled_app,
            None,
            &OrganizationPolicy {
                source: "AI Policy".into(),
                allow_remote_ai: false,
                ..OrganizationPolicy::default()
            },
        );
        assert!(!effective_no_remote_ai.app.external_mcp.enabled);
        assert!(
            effective_no_remote_ai
                .managed
                .iter()
                .any(|item| { item.path == "externalMcp.enabled" && item.source == "AI Policy" })
        );
    }

    #[test]
    fn settings_export_sanitize_disables_external_mcp() {
        let mut app = AppSettings::default();
        app.external_mcp.enabled = true;
        app.external_mcp.port = 21000;
        let mut bundle = SettingsExportBundle {
            format_version: SETTINGS_SCHEMA_VERSION,
            exported_at: "2026-12-25T00:00:00Z".into(),
            app,
            sources: Vec::new(),
        };
        bundle.sanitize();
        bundle.validate().unwrap();
        assert!(!bundle.app.external_mcp.enabled);
        assert_eq!(bundle.app.external_mcp.port, 21000);
    }
}
