import type { CodeRoundFile, CodeRoundSnapshot } from "../../platform/code-review";
import { baselineVersion, type ReviewRound } from "./code-round-store";

type Entry = Pick<CodeRoundFile, "path" | "digest" | "dirty">;
export function compareRoundPaths(baseline: readonly Entry[], current: readonly (Entry & Pick<CodeRoundFile, "beforeDigest">)[], priority: readonly string[]) {
  const old = new Map(baseline.map(file => [file.path, file]));
  const latest = new Map(current.map(file => [file.path, file]));
  const rank = new Map<string, number>();
  for (const path of priority) if (!rank.has(path)) rank.set(path, rank.size);
  const paths = [...new Set([...old.keys(), ...latest.keys()])];
  paths.sort((a, b) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size) || a.localeCompare(b));
  return paths.map(path => {
    const after = latest.get(path);
    const before = old.has(path) ? old.get(path)?.digest : after?.beforeDigest;
    const status = before == null || after?.digest == null ? "unknown" : before === after.digest ? "same" : "changed";
    return { path, status } as const;
  });
}

export function roundDelta(round: ReviewRound, snapshot: CodeRoundSnapshot) {
  const priority = round.items.map(i => i.path);
  const feedback = new Set(priority);
  const files = new Map(snapshot.files.map(f => [f.path, f]));
  const previous = new Map(round.files.map(f => [f.path, f]));
  return compareRoundPaths(round.files, snapshot.files, priority)
    .filter(row => row.status !== "same" || feedback.has(row.path))
    .map(row => {
      const { path } = row;
      const file = files.get(path);
      const original = previous.get(path);
      // A HEAD blob cannot substitute for a dirty baseline after a restart.
      const before = original?.dirty ? baselineVersion(round.id, path)
        : original && original.digest !== file?.beforeDigest ? undefined : file?.before;
      return { ...row, before, after: file?.after, related: feedback.has(path) };
    });
}
