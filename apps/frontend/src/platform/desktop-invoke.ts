import { invoke as nativeInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { assertUpdateCanRestart } from "./update-guard";

const activeBlocking = new Map<string, number>();
let activeBlockingTotal = 0;
let installRequested = false;
let installing = false;
let onIdle: (() => void) | undefined;
const installWaitMs = 1_500;

// Always pass through even while an installation is underway.
const PASS_THROUGH_DURING_INSTALL = new Set<string>([
  "get_update_status",
  // Terminal output acknowledgements only release backpressure on an in-memory PTY.
  "terminal_ack",
]);

// Read-only command families and explicitly listed background or transient commands
// are exempt from the pre-install wait. Commands outside these exemptions remain protected.
const NON_BLOCKING_PREFIXES = [
  "get_",
  "list_",
  "read_",
  "inspect_",
  "preview_",
  "search_",
  "find_",
  "compare_",
  "count_",
  "detail_",
  "classify_",
  "compute_",
  "detect_",
  "probe_",
  "validate_",
  "cancel_",
] as const;

const NON_BLOCKING_COMMANDS = new Set<string>([
  // Status polling can be interrupted. Browser evidence capture must finish before restart.
  "browser_bridge_status",
  // Background external session discovery (read-only CLI probes + regenerable local cache).
  "discover_codex_sessions",
  "discover_external_agent_sessions",
  // Regenerable local indexes and background passive signal recording.
  "semantic_index_sync",
  "semantic_index_search",
  "semantic_index_status",
  "index_code_table_links",
  "adaptation_record",
  "adaptation_signals",
  // Read-only checks and workspace refresh/navigation helpers.
  "check_code_open_vsx_updates",
  "check_merge_driver",
  "refresh_code_review",
  "agent_reference_paths",
  "code_review_entry_absolute_path",
  "code_review_git_revision",
  "code_review_inspect_worktree_safety",
  "code_review_list_git_remotes",
  "code_review_pr_diff_file_content",
  "code_review_pr_diff_files",
  "code_review_read_pr_template",
  "resolve_code_review_file_path",
  "resolve_agent_project_context",
  "stream_code_review_search",
  "run_code_eslint",
  // Read-only GitHub queries.
  "github_get_repo_binding",
  "github_get_packaging_status",
  "github_diagnose_check",
  "github_review_snapshot",
  "github_get_task_detail",
  "github_get_task_status",
  "github_list_accounts",
  "github_list_managed_worktrees",
  "github_list_tasks",
  // A device poll can still be in flight while the updater waits for it.
  // Stopping the attempt only signals the poll, which remains protected.
  "github_oauth_cancel",
  // Read-only Ops catalog/status/probe helpers.
  "ops_get_catalog",
  "ops_list_agent_keys",
  "ops_get_tunnel_statuses",
  "ops_scan_ssh_config",
  "ops_build_ssh_command",
  "ops_probe_tunnel",
  "ops_tunnel_logs",
  "ops_test_host",
  // Transient terminal controls. Input writes, transfers, and screenshot uploads stay protected.
  "terminal_list_profiles",
  "terminal_get_cwd",
  "terminal_report_cwd",
  "terminal_resize",
  "terminal_check_folder_access",
  "terminal_resolve_local_path",
  "terminal_open_local_path",
  "terminal_open_url",
  "terminal_write_clipboard",
  "terminal_read_remote_path",
  "terminal_cancel_remote_transfer",
  "terminal_interrupt",
  "terminal_kill",
  // Other read-only fetches, connection tests, and ephemeral UI helpers.
  "fetch_network_table_row",
  "load_sqlite_table",
  "test_agent_connection",
  "test_ai_provider",
  "test_postgres_connection",
  "set_window_theme_background",
  "reveal_app_directory",
]);

export function isUpdateBlockingCommand(command: string): boolean {
  if (PASS_THROUGH_DURING_INSTALL.has(command) || NON_BLOCKING_COMMANDS.has(command)) {
    return false;
  }
  return !NON_BLOCKING_PREFIXES.some((prefix) => command.startsWith(prefix));
}

export type UpdateBusyOperationCategory =
  | "agent"
  | "ai"
  | "query"
  | "export"
  | "importBackup"
  | "sync"
  | "git"
  | "save"
  | "other";

export function classifyUpdateBusyCommand(command: string): UpdateBusyOperationCategory {
  if (
    command === "run_agent_cli_turn"
    || command === "send_agent_chat_completion"
    || command === "respond_agent_orchestrator_decision"
    || command === "respond_codex_native_approval"
  ) {
    return "agent";
  }
  if (
    command === "explain_schema"
    || command === "run_table_explanation"
    || command === "run_discovery"
    || command === "draft_ontology_last_month"
    || command === "verify_ontology_review"
    || command === "prepare_discovery"
    || command === "prepare_knowledge_draft"
    || command === "prepare_table_explanation"
  ) {
    return "ai";
  }
  if (command.startsWith("execute_")) {
    return "query";
  }
  if (
    command.startsWith("export_")
    || command === "save_diagram_export"
    || command === "save_diagram_export_binary"
    || command === "save_schema_report"
  ) {
    return "export";
  }
  if (command.startsWith("import_") || command === "factory_reset") {
    return "importBackup";
  }
  if (
    command === "sync_project"
    || command === "capture_postgres_snapshot"
    || command === "verify_and_refresh_data_source"
    || command.includes("connection_folder")
    || command.includes("sync_")
    || command === "refresh_cloud_session"
    || command === "refresh_organization_policy"
  ) {
    return "sync";
  }
  if (
    command.startsWith("code_review_git_")
    || command === "code_review_pr_closeout"
    || command === "resolve_code_review_conflict"
    || command === "stage_code_review_hunks"
    || command.startsWith("github_")
    || command === "code_review_create_managed_worktree"
    || command === "code_review_remove_managed_worktree"
    || command === "switch_code_review_worktree"
    || command === "create_compare_worktrees"
    || command === "cleanup_managed_worktree"
    || command === "preserve_managed_worktree_head"
  ) {
    return "git";
  }
  if (
    command.startsWith("save_")
    || command.startsWith("update_")
    || command.startsWith("create_")
    || command.startsWith("delete_")
    || command.startsWith("remove_")
    || command.startsWith("rename_")
    || command.startsWith("move_")
    || command.startsWith("duplicate_")
    || command.startsWith("upsert_")
    || command.startsWith("batch_upsert_")
    || command.startsWith("set_")
    || command.startsWith("apply_")
    || command.startsWith("confirm_")
    || command.startsWith("undo_")
    || command.startsWith("restore_")
    || command.startsWith("clear_")
    || command.startsWith("reset_")
    || command.startsWith("edit_")
    || command.startsWith("pin_")
    || command.startsWith("paste_")
    || command.startsWith("ignore_")
    || command.startsWith("rotate_")
    || command.startsWith("revoke_")
    || command.startsWith("copy_")
    || command.startsWith("claim_")
    || command.startsWith("migrate_")
    || command.startsWith("bootstrap_")
  ) {
    return "save";
  }
  return "other";
}

function snapshotActiveBlockingCommands(): string[] {
  return [...activeBlocking.keys()].sort();
}

export class UpdateOperationsBusyError extends Error {
  readonly commands: readonly string[];

  constructor(commands: readonly string[] = []) {
    super("Wait for running operations to finish, then retry installing.");
    this.commands = commands;
  }
}

async function acquireInstallGuard() {
  const deadline = Date.now() + installWaitMs;
  while (activeBlockingTotal > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new UpdateOperationsBusyError(snapshotActiveBlockingCommands());
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onIdle = undefined;
        reject(new UpdateOperationsBusyError(snapshotActiveBlockingCommands()));
      }, remaining);
      onIdle = () => {
        clearTimeout(timer);
        onIdle = undefined;
        resolve();
      };
    });
  }
  assertUpdateCanRestart();
  installing = true;
}

/** One bridge for all application IPC, including long-running imports and exports. */
export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  const call = () => options !== undefined ? nativeInvoke<T>(command, args, options) : args !== undefined ? nativeInvoke<T>(command, args) : nativeInvoke<T>(command);
  if (PASS_THROUGH_DURING_INSTALL.has(command)) return call();
  const install = command === "install_update";
  if (installing || (install && installRequested)) throw new Error("An update is being installed. Please wait for the app to restart.");
  if (install) {
    assertUpdateCanRestart();
    installRequested = true;
    try {
      await acquireInstallGuard();
      return await call();
    } finally {
      installing = false;
      installRequested = false;
    }
  }
  if (!isUpdateBlockingCommand(command)) {
    return call();
  }
  if (installRequested) {
    throw new Error("An update is being installed. Please wait for the app to restart.");
  }
  activeBlocking.set(command, (activeBlocking.get(command) ?? 0) + 1);
  activeBlockingTotal += 1;
  try { return await call(); }
  finally {
    const remaining = (activeBlocking.get(command) ?? 1) - 1;
    if (remaining <= 0) activeBlocking.delete(command);
    else activeBlocking.set(command, remaining);
    activeBlockingTotal -= 1;
    if (activeBlockingTotal === 0) onIdle?.();
  }
}
