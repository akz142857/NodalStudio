import { invoke } from "./desktop-invoke";
import type { WorktreeBootstrapSummary } from "./agent-cli-driver";
import { sanitizeExternalHttpUrl } from "./open-external-url";
import { isDesktopRecordStoreAvailable } from "./workspace-records";

export type GitHubAccountSource = "ghCli" | "pat" | "oauth";
export type GitHubTaskKind = "issue" | "pr";
export type GitHubTaskFilter = "needs_action" | "assigned" | "review_requested" | "my_prs" | "issues" | "pulls" | "all";
export type GitHubErrorCode =
  | "unauthenticated"
  | "sso_required"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "network"
  | "comment_unconfirmed"
  | "offline"
  | "validation"
  | "oauth_unconfigured"
  | "sandbox_git_unavailable"
  | "git_branch_head_changed"
  | "worktree_not_clean"
  | "cache_miss"
  | "unknown";

export interface GitHubAccountSummary {
  id: string;
  host: string;
  login: string;
  source: GitHubAccountSource;
  scopes: string[];
  avatarUrl: string | null;
  updatedAt: string;
}

export interface GitHubRepoBinding {
  repoKey: string;
  host: string;
  owner: string;
  repo: string;
  remoteName: string;
  accountId: string | null;
  branchPattern: string | null;
  lastFilter: string | null;
  updatedAt: string;
}

export interface GitHubTaskItem {
  kind: GitHubTaskKind;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string;
  authorAssociation: string;
  assignees: string[];
  requestedReviewers: string[];
  checkState: string | null;
  linkedPrNumbers: number[];
  updatedAt: string;
  url: string;
  baseRef: string | null;
  headRef: string | null;
  baseSha: string | null;
  headSha: string | null;
  isFork: boolean;
  repoId: string;
  host: string;
  owner: string;
  repo: string;
}

export interface GitHubCommentItem {
  id: number;
  author: string;
  authorAssociation: string;
  body: string;
  hasHiddenHtmlComments: boolean;
  createdAt: string;
  updatedAt: string;
  url: string;
  path: string | null;
  line: number | null;
  startLine?: number;
  originalLine?: number;
  originalStartLine?: number;
  side?: string;
  startSide?: string;
  diffHunk?: string;
  isReviewComment: boolean;
}

export interface GitHubCheckItem {
  runId?: string;
  statusId?: string;
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
}

export interface GitHubTaskDetail {
  accountId?: string;
  item: GitHubTaskItem;
  body: string;
  hasHiddenHtmlComments: boolean;
  comments: GitHubCommentItem[];
  checks: GitHubCheckItem[];
  linkedPrs: GitHubTaskItem[];
  fetchedAt: string;
  fromCache: boolean;
}

export interface GitHubTaskListResponse {
  items: GitHubTaskItem[];
  hasNextPage: boolean;
  nextPage: number | null;
  fetchedAt: string;
  fromCache: boolean;
  viewerLogin: string | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
}

export interface GitHubTaskStatusSnapshot {
  kind: GitHubTaskKind;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  assignees: string[];
  requestedReviewers: string[];
  checkState: string | null;
  checks: GitHubCheckItem[];
  checksError?: string | null;
  checksSyncedAt?: string | null;
  checksVerified?: boolean;
  headSha: string | null;
  mergeCommitSha?: string | null;
  baseBranch?: string | null;
  mergeConfirmed?: boolean;
  updatedAt: string;
  fetchedAt: string;
  fromCache: boolean;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
}

export interface GitHubPackagingInput {
  host: string;
  owner: string;
  repo: string;
  sha: string;
  branch: string;
  workflow: string;
  artifacts: string[];
  background: boolean;
  cacheOnly?: boolean;
}

export interface GitHubPackagingStatus {
  sha: string;
  fetchedAt: string;
  run: { id: number; status: string; conclusion: string | null } | null;
  artifacts: { name: string; expiresAt: string }[];
}

export interface GitHubOAuthStartResponse {
  attemptId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubOAuthCompletion =
  | { status: "authorized"; account: GitHubAccountSummary; interval: null }
  | { status: "cancelled" | "expired" | "denied"; account: null; interval: null };

export type GitHubOAuthPollResponse = GitHubOAuthCompletion
  | { status: "pending"; account: null; interval: number | null }
  | { status: "slow_down"; account: null; interval: number | null };

export interface GitHubManagedWorktreeRecord {
  repoKey: string;
  externalKey: string;
  worktreePath: string;
  branch: string | null;
  purpose: "develop" | "review";
  headSha: string | null;
  updatedAt: string;
}

export interface GitHubDraftPrResult {
  number: number;
  url: string;
  title: string;
  isDraft: boolean;
  reusedExisting: boolean;
  headSha: string | null;
}

export interface GitRemoteInfo {
  name: string;
  url: string;
  host: string | null;
  owner: string | null;
  repo: string | null;
  isGithubLike: boolean;
}

export interface PrTemplateInfo {
  path: string;
  content: string;
}

export interface CreateManagedWorktreeInput {
  branchName?: string | null;
  baseRef?: string | null;
  targetSha?: string | null;
  detached: boolean;
  worktreeName: string;
}

export interface ManagedWorktreeResult {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  reused: boolean;
  bootstrap?: WorktreeBootstrapSummary | null;
}

export interface WorktreeSafetyReport {
  path: string;
  exists: boolean;
  isPrimary: boolean;
  dirtyFiles: number;
  untrackedFiles: number;
  unpushedCommits: number;
  safeToRemove: boolean;
  branch: string | null;
  headSha: string | null;
}

export interface PrDiffFileEntry {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
}

export interface PrDiffSummary {
  totalFiles?: number;
  limited?: boolean;
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  files: PrDiffFileEntry[];
}

export interface PrDiffFileContent {
  path: string;
  before: string;
  after: string;
  binary: boolean;
}

export interface GitPushResult {
  remote: string;
  branch: string;
  headSha: string;
  output: string;
}

export interface ListTasksInput {
  host: string;
  owner: string;
  repo: string;
  accountId?: string | null;
  filter?: string;
  state?: "open" | "closed" | "all";
  query?: string | null;
  page?: number;
  perPage?: number;
  forceRefresh?: boolean;
  cacheOnly?: boolean;
  background?: boolean;
}

export interface TaskDetailInput {
  host: string;
  owner: string;
  repo: string;
  kind: GitHubTaskKind;
  number: number;
  accountId?: string | null;
  forceRefresh?: boolean;
  cacheOnly?: boolean;
  background?: boolean;
}

export interface TaskStatusInput {
  host: string;
  owner: string;
  repo: string;
  kind: GitHubTaskKind;
  number: number;
  accountId?: string | null;
  knownHeadSha?: string | null;
  includeChecks?: boolean;
  forceRefresh?: boolean;
  cacheOnly?: boolean;
  background?: boolean;
}

export interface AssignIssueInput {
  host: string;
  owner: string;
  repo: string;
  number: number;
  assignees: string[];
  accountId?: string | null;
}

export interface CreateDraftPrInput {
  host: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
  head: string;
  base: string;
  accountId?: string | null;
}

export interface PostPrCommentInput {
  expectedBaseSha: string;
  expectedHeadSha: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
  body: string;
  accountId?: string | null;
}

export interface ParsedGitHubError {
  code: GitHubErrorCode;
  message: string;
  ssoUrl?: string;
}

const KNOWN_ERROR_CODES = new Set<GitHubErrorCode>([
  "unauthenticated",
  "sso_required",
  "forbidden",
  "not_found",
  "rate_limited",
  "network",
  "comment_unconfirmed",
  "offline",
  "validation",
  "oauth_unconfigured",
  "sandbox_git_unavailable",
  "git_branch_head_changed",
  "worktree_not_clean",
  "cache_miss",
]);

export function parseGitHubError(error: unknown): ParsedGitHubError {
  const raw = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  const sep = raw.indexOf("::");
  if (sep > 0) {
    const candidate = raw.slice(0, sep).trim() as GitHubErrorCode;
    const detail = raw.slice(sep + 2).trim();
    if (KNOWN_ERROR_CODES.has(candidate)) {
      if (candidate === "sso_required") {
        const pipe = detail.indexOf("|");
        const maybeUrl = (pipe >= 0 ? detail.slice(0, pipe) : detail).trim();
        const message = (pipe >= 0 ? detail.slice(pipe + 1) : detail).trim();
        return {
          code: candidate,
          message: message || raw,
          ssoUrl: sanitizeExternalHttpUrl(maybeUrl) ?? undefined,
        };
      }
      return { code: candidate, message: detail || raw };
    }
    if (/^[a-z][a-z0-9_]*$/.test(candidate) && detail) {
      return { code: "unknown", message: detail };
    }
  }
  return { code: "unknown", message: raw.trim() };
}

export function isGitHubDesktopAvailable(): boolean {
  return isDesktopRecordStoreAvailable();
}

export function githubListAccounts(): Promise<GitHubAccountSummary[]> {
  if (!isGitHubDesktopAvailable()) return Promise.resolve([]);
  return invoke<GitHubAccountSummary[]>("github_list_accounts");
}

export function githubDetectGhAccounts(): Promise<GitHubAccountSummary[]> {
  if (!isGitHubDesktopAvailable()) return Promise.resolve([]);
  return invoke<GitHubAccountSummary[]>("github_detect_gh_accounts");
}

export function githubSavePatAccount(host: string, token: string): Promise<GitHubAccountSummary> {
  return invoke<GitHubAccountSummary>("github_save_pat_account", { host, token });
}

export function githubRemoveAccount(accountId: string): Promise<void> {
  if (!isGitHubDesktopAvailable()) return Promise.resolve();
  return invoke<void>("github_remove_account", { accountId });
}

export function githubOAuthStart(host: string, clientId?: string | null): Promise<GitHubOAuthStartResponse> {
  return invoke<GitHubOAuthStartResponse>("github_oauth_start", { host, clientId: clientId ?? null });
}

export function githubOAuthPoll(attemptId: string): Promise<GitHubOAuthPollResponse> {
  return invoke<GitHubOAuthPollResponse>("github_oauth_poll", { attemptId });
}

export function githubOAuthCancel(attemptId: string): Promise<GitHubOAuthCompletion> {
  return invoke<GitHubOAuthCompletion>("github_oauth_cancel", { attemptId });
}

export function githubGetRepoBinding(repoKey: string): Promise<GitHubRepoBinding | null> {
  if (!isGitHubDesktopAvailable() || !repoKey) return Promise.resolve(null);
  return invoke<GitHubRepoBinding | null>("github_get_repo_binding", { repoKey });
}

export function githubSetRepoBinding(input: GitHubRepoBinding): Promise<GitHubRepoBinding> {
  return invoke<GitHubRepoBinding>("github_set_repo_binding", { input });
}

export function githubListTasks(input: ListTasksInput): Promise<GitHubTaskListResponse> {
  return invoke<GitHubTaskListResponse>("github_list_tasks", { input });
}

export function githubGetTaskDetail(input: TaskDetailInput): Promise<GitHubTaskDetail> {
  return invoke<GitHubTaskDetail>("github_get_task_detail", { input });
}

export function githubGetTaskStatus(input: TaskStatusInput): Promise<GitHubTaskStatusSnapshot> {
  return invoke<GitHubTaskStatusSnapshot>("github_get_task_status", { input });
}

export function githubGetPackagingStatus(input: GitHubPackagingInput): Promise<GitHubPackagingStatus> {
  return invoke<GitHubPackagingStatus>("github_get_packaging_status", { input });
}

export function githubAssignIssue(input: AssignIssueInput): Promise<GitHubTaskItem> {
  return invoke<GitHubTaskItem>("github_assign_issue", { input });
}

export function githubCreateDraftPr(input: CreateDraftPrInput): Promise<GitHubDraftPrResult> {
  return invoke<GitHubDraftPrResult>("github_create_draft_pr", { input });
}

export function githubPostPrSummaryComment(input: PostPrCommentInput): Promise<GitHubCommentItem> {
  return invoke<GitHubCommentItem>("github_post_pr_summary_comment", { input });
}

export function githubListManagedWorktrees(repoKey: string): Promise<GitHubManagedWorktreeRecord[]> {
  if (!isGitHubDesktopAvailable() || !repoKey) return Promise.resolve([]);
  return invoke<GitHubManagedWorktreeRecord[]>("github_list_managed_worktrees", { repoKey });
}

export const GITHUB_MANAGED_WORKTREES_CHANGED_EVENT = "nodalstudio:github-managed-worktrees-changed";

export async function githubRecordManagedWorktree(
  input: GitHubManagedWorktreeRecord,
): Promise<GitHubManagedWorktreeRecord> {
  const record = await invoke<GitHubManagedWorktreeRecord>("github_record_managed_worktree", { input });
  window.dispatchEvent(new Event(GITHUB_MANAGED_WORKTREES_CHANGED_EVENT));
  return record;
}

export async function githubDeleteManagedWorktreeRecord(repoKey: string, worktreePath: string): Promise<number> {
  if (!isGitHubDesktopAvailable()) return 0;
  const deleted = await invoke<number>("github_delete_managed_worktree_record", { repoKey, worktreePath });
  window.dispatchEvent(new Event(GITHUB_MANAGED_WORKTREES_CHANGED_EVENT));
  return deleted;
}

export function codeReviewListGitRemotes(projectId: string): Promise<GitRemoteInfo[]> {
  if (!isGitHubDesktopAvailable() || !projectId) return Promise.resolve([]);
  return invoke<GitRemoteInfo[]>("code_review_list_git_remotes", { projectId });
}

export function codeReviewReadPrTemplate(projectId: string): Promise<PrTemplateInfo | null> {
  if (!isGitHubDesktopAvailable() || !projectId) return Promise.resolve(null);
  return invoke<PrTemplateInfo | null>("code_review_read_pr_template", { projectId });
}

export function codeReviewCreateManagedWorktree(
  projectId: string,
  input: CreateManagedWorktreeInput,
  authorizeCreatedCheckout?: boolean,
): Promise<ManagedWorktreeResult> {
  return invoke<ManagedWorktreeResult>("code_review_create_managed_worktree", { projectId, input, authorizeCreatedCheckout });
}

export function codeReviewInspectWorktreeSafety(
  projectId: string,
  worktreePath: string,
): Promise<WorktreeSafetyReport> {
  return invoke<WorktreeSafetyReport>("code_review_inspect_worktree_safety", { projectId, worktreePath });
}

export function codeReviewRemoveManagedWorktree(
  projectId: string,
  worktreePath: string,
  force = false,
): Promise<void> {
  return invoke<void>("code_review_remove_managed_worktree", { projectId, worktreePath, force });
}

export function codeReviewPrDiffFiles(
  projectId: string,
  baseSha: string,
  headSha: string,
): Promise<PrDiffSummary> {
  return invoke<PrDiffSummary>("code_review_pr_diff_files", { projectId, baseSha, headSha });
}

export function codeReviewPrDiffFileContent(
  projectId: string,
  baseSha: string,
  headSha: string,
  path: string,
  previousPath?: string | null,
): Promise<PrDiffFileContent> {
  return invoke<PrDiffFileContent>("code_review_pr_diff_file_content", {
    projectId,
    baseSha,
    headSha,
    path,
    previousPath: previousPath ?? null,
  });
}

export function codeReviewGitFetchRef(
  projectId: string,
  remote: string,
  refspec: string,
): Promise<string> {
  return invoke<string>("code_review_git_fetch_ref", { projectId, remote, refspec });
}

export function codeReviewGitPushBranch(
  projectId: string,
  remote: string,
  branch: string,
  setUpstream = true,
  expectedHeadSha?: string,
): Promise<GitPushResult> {
  return invoke<GitPushResult>("code_review_git_push_branch", {
    projectId,
    remote,
    branch,
    setUpstream,
    expectedHeadSha: expectedHeadSha ?? null,
  });
}

export const GITHUB_ACCOUNTS_CHANGED_EVENT = "nodalstudio:github-accounts-changed";

export function notifyGitHubAccountsChanged(): void {
  try {
    window.dispatchEvent(new Event(GITHUB_ACCOUNTS_CHANGED_EVENT));
  } catch {
    // Ignore non-browser environments.
  }
}
