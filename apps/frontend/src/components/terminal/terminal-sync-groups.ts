import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";

export interface TerminalSyncGroup {
  id: string;
  name: string;
  enabled: boolean;
  memberPaneIds: string[];
  isolatedPaneIds: string[];
}

export interface PaneSyncStatus {
  groupId: string;
  groupName: string;
  enabled: boolean;
  isolated: boolean;
  activeTargetCount: number;
}

const TOTP_PROMPT_PATTERNS = [
  /\b(?:verification\s+code|one-time\s+password|authenticator|otp|totp|mfa)\s*[:：]\s*$/iu,
  /(?:验证码|动态口令|二次验证)\s*[:：]\s*$/u,
];

const SUDO_PASSWORD_PROMPT_PATTERNS = [
  /\[sudo\]\s*password/iu,
  /\bpassword(?:\s+for\s+[^:\r\n]+)?\s*[:：]\s*$/iu,
  /\bpassphrase(?:\s+for\s+[^:\r\n]+)?\s*[:：]\s*$/iu,
  /(?:密码|口令)\s*[:：]\s*$/u,
];

export function detectPrivilegePromptKind(lineText: string | undefined): "sudo" | "totp" | null {
  if (!lineText) return null;
  const trimmed = lineText.trim();
  if (!trimmed || trimmed.length > 240) return null;
  if (/(?:password\s+(?:accepted|incorrect|failed|updated)|authentication\s+failure|sorry,\s+try\s+again)/iu.test(trimmed)) {
    return null;
  }
  if (TOTP_PROMPT_PATTERNS.some((re) => re.test(trimmed))) return "totp";
  if (SUDO_PASSWORD_PROMPT_PATTERNS.some((re) => re.test(trimmed))) return "sudo";
  return null;
}

/**
 * Detects whether the current terminal cursor line appears to be prompting for a password,
 * sudo credential, passphrase, or OTP code so broadcast input is never mirrored to sibling hosts.
 */
export function looksLikePrivilegePrompt(lineText: string | undefined): boolean {
  return detectPrivilegePromptKind(lineText) !== null;
}

export interface TerminalSyncGroupsState {
  groups: TerminalSyncGroup[];
  createGroup: (name: string, paneIds: string[]) => string;
  addPaneToGroup: (groupId: string, paneId: string) => boolean;
  removePane: (paneId: string) => void;
  toggleGroupEnabled: (groupId: string) => void;
  setPaneIsolated: (paneId: string, isolated: boolean) => void;
  /** Auto-isolates a pane after reconnect/restart so diverged shells never receive blind broadcast. */
  isolateOnReconnect: (paneId: string) => void;
  disbandGroup: (groupId: string) => void;
  getPaneStatus: (paneId: string) => PaneSyncStatus | undefined;
  getBroadcastTargets: (sourcePaneId: string) => string[];
}

let groupCounter = 0;

export function createTerminalSyncGroupsStore() {
  return createStore<TerminalSyncGroupsState>((set, get) => ({
    groups: [],

    createGroup(name, paneIds) {
      groupCounter += 1;
      const id = `sync_${Date.now().toString(36)}_${groupCounter.toString(36)}`;
      const uniquePanes = Array.from(new Set(paneIds));
      set((state) => {
        // Enforce invariant: each pane can belong to at most one sync group.
        const cleaned = state.groups
          .map((group) => group.memberPaneIds.some((id) => uniquePanes.includes(id)) ? {
            ...group,
            memberPaneIds: group.memberPaneIds.filter((pid) => !uniquePanes.includes(pid)),
            isolatedPaneIds: group.isolatedPaneIds.filter((pid) => !uniquePanes.includes(pid)),
          } : group)
          .filter((group) => group.memberPaneIds.length > 0);
        return {
          groups: [
            ...cleaned,
            {
              id,
              name: name.trim() || `Sync #${cleaned.length + 1}`,
              enabled: true,
              memberPaneIds: uniquePanes,
              isolatedPaneIds: [],
            },
          ],
        };
      });
      return id;
    },

    addPaneToGroup(groupId, paneId) {
      if (!get().groups.some((group) => group.id === groupId)) return false;
      const existingOwner = get().groups.find((g) => g.memberPaneIds.includes(paneId));
      if (existingOwner && existingOwner.id !== groupId) return false;
      set((state) => ({
        groups: state.groups.map((group) =>
          group.id === groupId && !group.memberPaneIds.includes(paneId)
            ? { ...group, memberPaneIds: [...group.memberPaneIds, paneId] }
            : group,
        ),
      }));
      return true;
    },

    removePane(paneId) {
      const { groups } = get();
      const owner = groups.find(group => group.memberPaneIds.includes(paneId));
      if (!owner) return;
      if (owner.memberPaneIds.length <= 2) {
        get().disbandGroup(owner.id);
        return;
      }
      set({
        groups: groups.map(group => group === owner ? {
          ...group,
          memberPaneIds: group.memberPaneIds.filter(id => id !== paneId),
          isolatedPaneIds: group.isolatedPaneIds.filter(id => id !== paneId),
        } : group),
      });
    },

    toggleGroupEnabled(groupId) {
      set((state) => ({
        groups: state.groups.map((group) =>
          group.id === groupId ? { ...group, enabled: !group.enabled } : group,
        ),
      }));
    },

    setPaneIsolated(paneId, isolated) {
      const owner = get().groups.find((group) => group.memberPaneIds.includes(paneId));
      if (!owner || owner.isolatedPaneIds.includes(paneId) === isolated) return;
      set((state) => ({
        groups: state.groups.map((group) => {
          if (group !== owner) return group;
          const next = isolated
            ? Array.from(new Set([...group.isolatedPaneIds, paneId]))
            : group.isolatedPaneIds.filter((id) => id !== paneId);
          return { ...group, isolatedPaneIds: next };
        }),
      }));
    },

    isolateOnReconnect(paneId) {
      get().setPaneIsolated(paneId, true);
    },

    disbandGroup(groupId) {
      set((state) => ({
        groups: state.groups.filter((group) => group.id !== groupId),
      }));
    },

    getPaneStatus(paneId) {
      const group = get().groups.find((item) => item.memberPaneIds.includes(paneId));
      if (!group) return undefined;
      const isolated = group.isolatedPaneIds.includes(paneId);
      const activeTargetCount = group.enabled && !isolated
        ? group.memberPaneIds.filter((id) => !group.isolatedPaneIds.includes(id)).length
        : 0;
      return {
        groupId: group.id,
        groupName: group.name,
        enabled: group.enabled,
        isolated,
        activeTargetCount,
      };
    },

    getBroadcastTargets(sourcePaneId) {
      const group = get().groups.find((item) => item.memberPaneIds.includes(sourcePaneId));
      if (!group || !group.enabled || group.isolatedPaneIds.includes(sourcePaneId)) return [];
      return group.memberPaneIds.filter(
        (id) => id !== sourcePaneId && !group.isolatedPaneIds.includes(id),
      );
    },
  }));
}

export type TerminalSyncGroupsStore = ReturnType<typeof createTerminalSyncGroupsStore>;

export function useTerminalSyncGroupsStore<T>(
  store: TerminalSyncGroupsStore,
  selector: (state: TerminalSyncGroupsState) => T,
): T {
  return useStore(store, selector);
}
