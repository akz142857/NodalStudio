import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NATIVE_TOOL_LABELS } from "../../platform/agent-engine-registry";
import { AgentEnginePicker } from "./AgentEnginePicker";

it("only marks a detected CLI as installed, including when detection returned a partial list", () => {
  render(<AgentEnginePicker value="codex" toolLabels={NATIVE_TOOL_LABELS} onChange={vi.fn()} nativeTools={[
    { id: "codex", binaryName: "codex", displayName: "Codex", launchMode: "terminal",
      available: true, launchSupported: true, resolvedPath: "/bin/codex" },
    { id: "antigravity", binaryName: "agy", displayName: "Antigravity", launchMode: "app",
      available: true, launchSupported: true, resolvedPath: "/Applications/Antigravity.app" },
  ]} />);
  expect(screen.getByRole("radio", { name: /Codex/ })).toHaveTextContent("Installed");
  expect(screen.getByRole("radio", { name: /Google Antigravity/ })).toHaveTextContent("Not detected");
  expect(screen.getByRole("radio", { name: /Claude Code/ })).toHaveTextContent("Not detected");
});
