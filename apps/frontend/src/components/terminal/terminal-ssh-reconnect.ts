import type { SshHostProfile } from "../../platform/ops";
import type { TerminalDisconnectReason } from "../../platform/terminal";

/** An outstanding retry must not follow an edited connection to a new destination. */
export function sshReconnectTarget(host: SshHostProfile | undefined, hosts: ReadonlyMap<string, SshHostProfile>) {
  if (host?.autoReconnectShell !== true) return;
  const jump = host.proxyJumpHostId ? hosts.get(host.proxyJumpHostId) : undefined;
  if (host.proxyJumpHostId && !jump) return;
  return JSON.stringify([
    host.id, host.host, host.port, host.username, host.auth, host.proxyJumpHostId, host.proxyJumpRaw,
    host.privateKeyPath, host.knownHostsPath, host.remoteShellIntegration,
    jump && [jump.host, jump.port, jump.username],
  ]);
}

export function confirmedSshNetworkLoss(
  established: boolean,
  reason: TerminalDisconnectReason | undefined,
  exitCode: number | null | undefined,
  signal: string | null | undefined,
  lostConnectivity: boolean,
) {
  // No terminal text is trusted here. A remote shell can itself return 255.
  return established && exitCode === 255 && !signal
    && (reason === "network" || (reason === "exitCode" && lostConnectivity));
}
