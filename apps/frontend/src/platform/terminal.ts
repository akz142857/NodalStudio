export interface TerminalShellProfile {
  id: string;
  label: string;
  path: string;
  args: string[];
  isDefault: boolean;
}

export interface TerminalSpawnInput {
  cwd?: string;
  relativePath?: string;
  shell?: string;
  sshHostId?: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
}

export interface TerminalSpawnResult {
  sessionId: string;
  shellName: string;
  initialCwd: string;
  pid?: number | null;
}

export type TerminalStreamEvent =
  | { kind: "data"; bytes: Uint8Array | number[]; seq?: number }
  | { kind: "exit"; exitCode?: number | null; signal?: string | null }
  | { kind: "error"; message: string };

export interface TerminalPlatform {
  listProfiles(): Promise<TerminalShellProfile[]>;
  spawn(
    input: TerminalSpawnInput,
    onEvent: (event: TerminalStreamEvent) => void,
  ): Promise<TerminalSpawnResult>;
  write(sessionId: string, data: Uint8Array | string): Promise<void>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  ack(sessionId: string, bytes: number): Promise<void>;
  kill(sessionId: string): Promise<void>;
  getCwd(sessionId: string): Promise<string | null>;
  openUrl(url: string): Promise<void>;
}
