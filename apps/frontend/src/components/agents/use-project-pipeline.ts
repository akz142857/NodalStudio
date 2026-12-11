import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getAgentPipeline, onAgentPipelineChange, type ProjectPipeline } from "../../platform/agent-pipeline";

export function useProjectPipeline(projectPath: string, repoKey: string, enabled = true) {
  const queryClient = useQueryClient();
  const key = ["agent-pipeline", projectPath, repoKey] as const;
  const pipeline = useQuery({
    queryKey: key,
    queryFn: async (): Promise<ProjectPipeline> => {
      const previous = queryClient.getQueryData<ProjectPipeline>(key);
      const events = new Map(previous?.events.map(event => [event.sequence, event]));
      let after = previous?.events.at(-1)?.sequence ?? 0;
      let update = await getAgentPipeline(projectPath, repoKey, after);
      while (true) {
        for (const event of update.events) events.set(event.sequence, event);
        if (update.events.length < 200) break;
        after = update.events.at(-1)!.sequence;
        update = await getAgentPipeline(projectPath, repoKey, after);
      }
      return { ...update, events: [...events.values()].slice(-200) };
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
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ["agent-pipeline", projectPath, repoKey] });
      void queryClient.invalidateQueries({ queryKey: ["agent-pipeline-handoff", projectPath, repoKey] });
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
