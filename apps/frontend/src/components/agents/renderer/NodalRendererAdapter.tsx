import {
  AgentContentCanvas as BaseAgentContentCanvas,
  AgentRendererProvider,
  AgentTurnRenderer as BaseAgentTurnRenderer,
  CodeBlockCard as BaseCodeBlockCard,
  DiagramBlockCard as BaseDiagramBlockCard,
  ImageBlockCard as BaseImageBlockCard,
  type AgentContentCanvasProps,
  type AgentRendererHostAdapter,
  type AgentTurnRendererProps,
  type CodeBlockCardProps,
  type CodeHighlighterAdapter,
} from "@nodalstudio/agent-renderer";
import { useContext, useMemo, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { readAgentPreviewImage } from "../../../platform/agent-cli-driver";
import { openPlatformExternalUrl } from "../../../platform/open-external-url";
import { ActionIcon } from "../../ActionIcon";
import { TurnToolActivityBar } from "../TurnToolActivityBar";
import { NativeConversationImageScope } from "./native-image-context";
import {
  getCachedLanguageSupport,
  highlightCodeToLines,
  loadLanguageSupport,
} from "./syntax-highlighter";

const nodalCodeHighlighter: CodeHighlighterAdapter = {
  highlightSync(code, language) {
    const support = getCachedLanguageSupport(language);
    return support ? highlightCodeToLines(code, support) : null;
  },
  async highlightAsync(code, language) {
    const support = await loadLanguageSupport(language);
    return support ? highlightCodeToLines(code, support) : null;
  },
};

export function NodalRendererProvider({ children, allowLocalImages = true }: { children: ReactNode; allowLocalImages?: boolean }) {
  const { t } = useI18n();
  const conversation = useContext(NativeConversationImageScope);
  const adapter = useMemo<AgentRendererHostAdapter>(
    () => ({
      messages: {
        diff: t("codeReview.diff"),
        copy: t("codeReview.copy"),
        copied: t("agentsWorkspace.renderer.copied"),
        wrap: t("agentsWorkspace.renderer.wrap"),
        openInQuery: t("agentsWorkspace.renderer.openInQuery"),
        sendToTerminal: t("agentsWorkspace.renderer.sendToTerminal"),
        collapseCode: t("agentsWorkspace.renderer.collapseCode"),
        expandCode: (count) => t("agentsWorkspace.renderer.expandCode", { count }),
        thinkingStreaming: t("agentsWorkspace.renderer.thinkingStreaming"),
        thoughtFor: (duration) => t("agentsWorkspace.renderer.thoughtFor", { duration }),
        thoughtSummary: t("agentsWorkspace.renderer.thoughtSummary"),
        detailsSummary: t("agentsWorkspace.renderer.detailsSummary"),
        diagramPreview: t("agentsWorkspace.renderer.diagramPreview"),
        diagramSource: t("agentsWorkspace.renderer.diagramSource"),
        diagramTitle: t("agentsWorkspace.renderer.diagramTitle"),
        diagramKind: {
          flowchart: t("agentsWorkspace.renderer.diagramKind.flowchart"),
          sequence: t("agentsWorkspace.renderer.diagramKind.sequence"),
          er: t("agentsWorkspace.renderer.diagramKind.er"),
          state: t("agentsWorkspace.renderer.diagramKind.state"),
        },
        imagePreview: t("agentsWorkspace.renderer.imagePreview"),
        enterFullscreen: t("agentsWorkspace.orchestrator.enterFullscreen"),
        close: t("agentsWorkspace.rosterClose"),
        viewDetails: t("agentsWorkspace.orchestrator.viewDetails"),
        callout: {
          note: t("agentsWorkspace.renderer.callout.note"),
          tip: t("agentsWorkspace.renderer.callout.tip"),
          important: t("agentsWorkspace.renderer.callout.important"),
          warning: t("agentsWorkspace.renderer.callout.warning"),
          caution: t("agentsWorkspace.renderer.callout.caution"),
        },
      },
      renderIcon: (name) => <ActionIcon name={name} />,
      highlighter: nodalCodeHighlighter,
      resolveLocalImage: allowLocalImages ? (path, src) => readAgentPreviewImage(path, src, conversation) : undefined,
      openExternalUrl: openPlatformExternalUrl,
      renderToolTrace: (tools, running, activities) => (
        <TurnToolActivityBar toolsUsed={tools} running={running} activities={activities} />
      ),
    }),
    [allowLocalImages, conversation, t],
  );

  return (
    <AgentRendererProvider adapter={adapter}>
      {children}
    </AgentRendererProvider>
  );
}

export function AgentContentCanvas({ allowLocalImages, ...props }: AgentContentCanvasProps & { allowLocalImages?: boolean }) {
  return (
    <NodalRendererProvider allowLocalImages={allowLocalImages}>
      <BaseAgentContentCanvas {...props} />
    </NodalRendererProvider>
  );
}

export function AgentTurnRenderer(props: AgentTurnRendererProps) {
  return (
    <NodalRendererProvider>
      <BaseAgentTurnRenderer {...props} />
    </NodalRendererProvider>
  );
}

export function CodeBlockCard(props: CodeBlockCardProps) {
  return (
    <NodalRendererProvider>
      <BaseCodeBlockCard {...props} />
    </NodalRendererProvider>
  );
}

export function DiagramBlockCard(props: Parameters<typeof BaseDiagramBlockCard>[0]) {
  return (
    <NodalRendererProvider>
      <BaseDiagramBlockCard {...props} />
    </NodalRendererProvider>
  );
}

export function ImageBlockCard(props: Parameters<typeof BaseImageBlockCard>[0]) {
  return (
    <NodalRendererProvider>
      <BaseImageBlockCard {...props} />
    </NodalRendererProvider>
  );
}
