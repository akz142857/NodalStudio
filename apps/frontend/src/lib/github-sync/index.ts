export {
  githubKeys,
  makeGitHubItemKey,
  makeGitHubListScopeKey,
  makeGitHubRepoKey,
  type GitHubTaskItemKeyParams,
  type GitHubTaskListKeyParams,
} from "./query-keys";

export {
  computeAdaptiveIntervalMs,
  getUserIdleMs,
  GITHUB_RATE_LIMIT_PAUSE_THRESHOLD,
  GITHUB_SYNC_ACTIVE_MS,
  GITHUB_SYNC_BACKGROUND_MS,
  GITHUB_SYNC_FAST_MS,
  GITHUB_SYNC_FOCUS_THROTTLE_MS,
  GITHUB_SYNC_IDLE_MS,
  GITHUB_SYNC_IDLE_THRESHOLD_MS,
  GITHUB_SYNC_JITTER_MAX_MS,
  GITHUB_SYNC_RECENT_MUTATION_WINDOW_MS,
  isDocumentHidden,
  isRateLimitStatePaused,
  isRecentlyMutated,
  recordUserActivity,
  subscribeUserActivity,
  type AdaptiveCadenceInput,
} from "./cadence";

export {
  classifyTaskDelta,
  mergeLiveStatusIntoItems,
  normalizeGitHubCheckTone,
  useGitHubSyncStore,
  type GitHubHostRateLimit,
  type GitHubSyncStoreState,
  type GitHubTaskDelta,
  type GitHubTaskDeltaKind,
  type GitHubTaskSnapshot,
  type NormalizedGitHubCheckTone,
  type RecordTaskListSnapshotOptions,
} from "./delta-store";

export {
  invalidateAllGitHubSync,
  invalidateGitHubRepoSync,
  useGitHubTaskDetailSync,
  useGitHubTaskListSync,
  useGitHubTaskStatusSync,
  useOptionalQueryClient,
  type UseGitHubTaskDetailSyncOptions,
  type UseGitHubTaskDetailSyncResult,
  type UseGitHubTaskListSyncOptions,
  type UseGitHubTaskListSyncResult,
  type UseGitHubTaskStatusSyncOptions,
  type UseGitHubTaskStatusSyncResult,
} from "./hooks";
