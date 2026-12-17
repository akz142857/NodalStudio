import { useEffect } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { getAgentPipeline, onAgentPipelineChange, type ProjectPipeline } from "../../platform/agent-pipeline";

// Without cached data a retry temporarily changes error to pending. Keep the
// failure visible until a successful response, including a valid null handoff.
export function pipelineLoadFailed(query: Pick<UseQueryResult, "isError" | "isPending" | "isFetched">) {
  return query.isError || (query.isPending && query.isFetched);
}

export function useProjectPipeline(projectPath: string, repoKey: string, enabled = true) {
  const queryClient = useQueryClient();
  const key = ["agent-pipeline", projectPath, repoKey] as const;
  const pipeline = useQuery({
    queryKey: key,
    queryFn: async (): Promise<ProjectPipeline> => {
      const previous = queryClient.getQueryData<ProjectPipeline>(key);
      const after = previous?.events.at(-1)?.sequence ?? 0;
      const update = await getAgentPipeline(projectPath, repoKey, after);
      // The IPC returns a bounded suffix, including when the cursor is far behind.
      if (!previous || update.events.length === 200) return update;
      const live = new Set(update.plans.map(plan => JSON.stringify([plan.planId, plan.planVersion])));
      // Cascading retention deletes can expose older rows outside the cached window.
      if (previous.events.some(event => !live.has(JSON.stringify([event.planId, event.planVersion])))) {
        return getAgentPipeline(projectPath, repoKey, 0);
      }
      return { ...update, events: [...previous.events, ...update.events].slice(-200) };
    },
    enabled,
    networkMode: "always",
    retry: false,
    refetchInterval: 5_000,
  });
  useEffect(() => {
    if (!enabled) return;
    let closed = false;
    let unlisten: (() => void) | undefined;
    // Layer 1 (DB projection): refresh SQLite pipeline state without triggering
    // blanket worktree Git handoff scans across every open task card.
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["agent-pipeline", projectPath, repoKey] });
    };
    void onAgentPipelineChange(changedRepo => {
      if (!changedRepo || changedRepo === repoKey) refresh();
    }).then(dispose => {
      if (closed) dispose();
      else { unlisten = dispose; refresh(); }
    }).catch(() => undefined);
    return () => { closed = true; unlisten?.(); };
  }, [enabled, queryClient, projectPath, repoKey]);

  return pipeline;
}
