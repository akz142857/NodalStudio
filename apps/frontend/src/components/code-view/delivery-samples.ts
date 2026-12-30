import { createContext, useContext, useMemo, useState } from "react";
import { workspaceGeneration } from "../../platform/workspace-storage";
import { CodeDatabaseContext, type SampleReceipt } from "../code-graph/code-database-session";
import { roundRevision } from "./code-round-store";

export interface BoundSample {
  value: SampleReceipt;
  revision: string;
  scope: string;
  roundVersion?: number;
}

interface RoundSource {
  reviewKey?: string;
  base?: string;
  taskId?: string;
  taskRevision?: number;
}

const channel = createContext<RoundSource & {
  reviewKey: string;
  save(revision: string, value: SampleReceipt | undefined, round: boolean): void;
} | undefined>(undefined);
export const SampleProvider = channel.Provider;

// Keep one aggregate in the originating Code session. A new comparison,
// checkout or connection invalidates it even if that selection is later restored.
export function useDeliverySamples(reviewKey: string, watchKey: string, branch: string | null | undefined, taskId?: string, taskRevision?: number, base?: string) {
  const db = useContext(CodeDatabaseContext);
  const generation = workspaceGeneration();
  const scope = useMemo(() => JSON.stringify([reviewKey, watchKey, branch, db?.binding, taskId, taskRevision, generation, base]),
    [reviewKey, watchKey, branch, db?.binding, taskId, taskRevision, generation, base]);
  const [sample, setSample] = useState<BoundSample>();
  if (sample && sample.scope !== scope) setSample(undefined);
  return {
    sample: sample?.scope === scope ? sample : undefined,
    sink: useMemo(() => ({
      reviewKey, taskId, taskRevision, base,
      save(revision: string, value: SampleReceipt | undefined, round: boolean) {
        setSample(value && { value, revision, scope, roundVersion: round ? roundRevision() : undefined });
      },
    }), [reviewKey, scope, taskId, taskRevision, base]),
  };
}

export function useDeliverySample(revision?: string, round?: RoundSource) {
  const sink = useContext(channel);
  return (value?: SampleReceipt) => {
    if (!revision || !sink) return;
    if (round && (round.reviewKey !== sink.reviewKey || round.taskId !== sink.taskId
      || round.taskRevision !== sink.taskRevision || round.base !== sink.base)) return;
    sink.save(revision, value, !!round);
  };
}

export function matchingSample(sample: BoundSample | undefined, revision: string | undefined, version: number) {
  return sample && sample.revision === revision && (sample.roundVersion === undefined || sample.roundVersion === version)
    ? sample.value : undefined;
}
