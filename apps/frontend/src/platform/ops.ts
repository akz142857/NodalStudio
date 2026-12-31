import type { TerminalTabColor } from "../components/terminal/terminal-types";

export const OPS_TAG_ICONS = [
  "shield",
  "server",
  "flask",
  "rocket",
  "code",
  "database",
  "cloud",
  "flame",
  "globe",
  "terminal",
  "home",
  "work",
  "office",
  "laptop",
  "cpu",
] as const;

export type OpsTagIcon = (typeof OPS_TAG_ICONS)[number];

export interface OpsTag {
  id: string;
  name: string;
  icon: OpsTagIcon;
  color: TerminalTabColor;
}

export type OpsSshAuth = "agent" | "privateKey" | "password";
export type PortForwardKind = "local" | "remote" | "dynamic";
export type RemoteShellIntegration = "off" | "sessionOnly";

export interface PortForwardRule {
  id: string;
  name: string;
  kind: PortForwardKind;
  enabled: boolean;
  bindHost: string;
  bindPort: number;
  targetHost?: string | null;
  targetPort?: number | null;
}

export interface SshHostProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: OpsSshAuth;
  privateKeyPath?: string | null;
  knownHostsPath?: string | null;
  proxyJumpHostId?: string | null;
  proxyJumpRaw?: string | null;
  tagIds: string[];
  pinned: boolean;
  autoConnectTunnels: boolean;
  autoReconnect: boolean;
  /** Per-device opt-in for interactive SSH shells, independent of tunnel retries. */
  autoReconnectShell?: boolean;
  notifyOnStatusChange: boolean;
  remoteShellIntegration?: RemoteShellIntegration;
  tunnels: PortForwardRule[];
  hasSavedSecret?: boolean;
  credentialNeedsRebind?: boolean;
}

export type TunnelConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export interface TunnelSession {
  id: string;
  ruleIds: string[];
  state: TunnelConnectionState;
  connectedAt?: number | null;
  authenticatedKey?: string | null;
}

export type TunnelProbeResult =
  | "tlsVerified" | "tlsFailed" | "greeting" | "silent" | "closed"
  | "unavailable" | "unsupported" | "socksReady" | "socksFailed" | "timedOut";

export type AgentFailure = "empty" | "emptyWithRejectedKeys" | "unavailable" | "signingFailed"
  | "tooManyAttempts" | "additionalAuth" | "keysRejected" | "denied";

export interface HostTunnelRuntime {
  agentFailures?: Record<string, AgentFailure>;
  sessions?: TunnelSession[];
  hostId: string;
  revision?: number;
  state: TunnelConnectionState;
  activeRuleIds: string[];
  connectedRuleIds?: string[];
  connectedAt?: number | null;
  lastError?: string | null;
  recentLogs: string[];
  authenticatedKeys?: string[];
}

export interface SshAgentKey {
  algorithm: string;
  bits: number;
  fingerprint: string;
}

export interface SshAgentApi {
  list(): Promise<SshAgentKey[]>;
  add(seconds: number, passphrase: string): Promise<boolean>;
  remove(fingerprint: string, chinese: boolean): Promise<boolean>;
}

export interface OpsCatalogSnapshot {
  agentManagement?: boolean;
  tags: OpsTag[];
  hosts: SshHostProfile[];
  runtimes: HostTunnelRuntime[];
}

export interface SaveSshHostInput {
  /** Only the failed rules from this runtime revision may be retried after saving. */
  retryAgentRevision?: number;
  profile: SshHostProfile;
  secret?: string;
  clearSecret?: boolean;
}

export interface SshTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  remoteInfo?: string | null;
  authenticatedKey?: string | null;
}

export interface SshConfigCandidate {
  alias: string;
  host: string;
  port: number;
  username: string;
  auth: OpsSshAuth;
  privateKeyPath?: string | null;
  proxyJumpRaw?: string | null;
  tunnels: PortForwardRule[];
}

export type HostKeyCheckResult =
  | { status: "verified"; fingerprint: string; keyType: string }
  | { status: "unknown"; fingerprint: string; keyType: string; hostEntry: string }
  | {
      status: "changed";
      expectedFingerprint: string;
      actualFingerprint: string;
      keyType: string;
      hostEntry: string;
    };

export type PrivilegeSecretKind = "sudo" | "totp";

export interface PrivilegeSecretStatus {
  hasSudo: boolean;
  hasTotp: boolean;
}

export interface PrivilegeFillResult {
  filled: boolean;
  remainingSeconds?: number;
  period?: number;
}

export interface OpsPlatform {
  agent?: SshAgentApi;
  getCatalog(): Promise<OpsCatalogSnapshot>;
  saveHost(input: SaveSshHostInput): Promise<SshHostProfile & { retryError?: string }>;
  deleteHost(hostId: string): Promise<boolean>;
  duplicateHost(hostId: string): Promise<SshHostProfile>;
  saveTag(tag: OpsTag): Promise<OpsTag>;
  deleteTag(tagId: string): Promise<boolean>;
  scanSshConfig(): Promise<SshConfigCandidate[]>;
  pickPrivateKey(): Promise<string | null>;
  connectTunnel(hostId: string, ruleIds?: string[]): Promise<HostTunnelRuntime>;
  disconnectTunnel(hostId: string): Promise<void>;
  disconnectTunnelRule?(hostId: string, ruleId: string): Promise<HostTunnelRuntime>;
  disconnectAllTunnels(): Promise<void>;
  getTunnelStatuses(): Promise<HostTunnelRuntime[]>;
  probeTunnel?: (hostId: string, sessionId: string, ruleId: string, tls: boolean) => Promise<TunnelProbeResult>;
  tunnelLogs?: (hostId: string, sessionId: string) => Promise<string[]>;
  buildSshCommand(hostId: string, includeTunnels: boolean, ruleId?: string): Promise<string>;
  testHost(input: SaveSshHostInput): Promise<SshTestResult>;
  onTunnelStatus(callback: (runtime: HostTunnelRuntime) => void): Promise<() => void>;
  checkHostKey?(hostId: string): Promise<HostKeyCheckResult>;
  trustHostKey?(hostId: string, expectedFingerprint: string, hostEntry: string, replaceExisting: boolean): Promise<boolean>;
  savePrivilegeSecret?(this: void, scopeId: string, kind: PrivilegeSecretKind, secret: string): Promise<boolean>;
  hasPrivilegeSecret?(this: void, scopeId: string): Promise<PrivilegeSecretStatus>;
  fillPrivilegeSecret?(sessionId: string, scopeId: string, kind: PrivilegeSecretKind): Promise<PrivilegeFillResult>;
  deletePrivilegeSecret?(this: void, scopeId: string, kind: PrivilegeSecretKind): Promise<boolean>;
}
