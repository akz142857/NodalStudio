import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ActionIcon } from "../ActionIcon";
import { Button } from "../../design-system/Button";
import { useI18n } from "../../i18n";
import { openAgentPipelineConversation, readPipelineResult, type PipelineRun } from "../../platform/agent-pipeline";
import type { LocalAgentSession } from "../../platform/local-agent-sessions";

export function PipelineConversationButton({ projectPath, repoKey, run, onOpen, compact }: {
  projectPath: string;
  repoKey: string;
  run: PipelineRun;
  compact?: boolean;
  onOpen: (session: LocalAgentSession) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const open = useMutation({
    mutationFn: () => openAgentPipelineConversation(projectPath, repoKey, run.id),
    networkMode: "always",
    onSuccess: session => {
      onOpen(session);
      void queryClient.invalidateQueries({ queryKey: ["local-agent-sessions", projectPath] });
    },
  });
  const result = readPipelineResult(run);
  if (!(result?.hasConversation ?? result?.providerSessionId) || result?.contractViolation
    || (run.state !== "completed" && run.state !== "failed")) return null;
  return <>
    <Button size="small" variant="ghost" disabled={open.isPending} onClick={() => open.mutate()}
      title={compact ? t("agentPipeline.openConversation") : undefined} aria-label={t("agentPipeline.openConversation")}>
      {compact ? <ActionIcon name="sidebarLeft" /> : t("agentPipeline.openConversation")}
    </Button>
    {open.isError && <p role="alert">{String(open.error)}</p>}
  </>;
}
