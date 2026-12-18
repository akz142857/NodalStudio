// Monaco runtime for the M1 lab. Only reachable through the lab's dynamic
// import, so none of this lands in the main entry chunk.
//
// Uses the public ESM API (`editor.api`) plus a hand-picked feature list rather
// than the package root, which registers every language and LSP client.
import * as monaco from "monaco-editor/editor/editor.api";

import "monaco-editor/features/codicon/register";
import "monaco-editor/features/codeEditor/register";
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/caretOperations/register";
import "monaco-editor/features/clipboard/register";
import "monaco-editor/features/comment/register";
import "monaco-editor/features/contextmenu/register";
import "monaco-editor/features/cursorUndo/register";
import "monaco-editor/features/dnd/register";
import "monaco-editor/features/find/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/features/gotoLine/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/indentation/register";
import "monaco-editor/features/lineSelection/register";
import "monaco-editor/features/linesOperations/register";
import "monaco-editor/features/multicursor/register";
import "monaco-editor/features/readOnlyMessage/register";
import "monaco-editor/features/smartSelect/register";
import "monaco-editor/features/wordHighlighter/register";
import "monaco-editor/features/wordOperations/register";
import "monaco-editor/features/wordPartOperations/register";

// Languages: JSON (tokenizer + worker diagnostics) and TypeScript Monarch
// tokenization only (no TS language service worker). Plaintext is built in.
import "monaco-editor/languages/features/json/register";
import "monaco-editor/languages/definitions/typescript/register";

export type Monaco = typeof monaco;

let environmentInstalled = false;

/**
 * Workers are same-origin bundled files created exactly like the existing
 * extension workers. Unknown labels throw instead of returning `undefined`,
 * because `undefined` makes Monaco fall back to a `blob:` bootstrap worker,
 * which the desktop CSP (script-src 'self') does not allow.
 */
function installMonacoEnvironment() {
  if (environmentInstalled) return;
  environmentInstalled = true;
  self.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      if (label === "json") {
        return new Worker(new URL("./json.worker.ts", import.meta.url), { type: "module", name: "monaco-json" });
      }
      if (label === "editorWorkerService" || label === "workerMain.js") {
        return new Worker(new URL("./editor.worker.ts", import.meta.url), { type: "module", name: "monaco-editor" });
      }
      throw new Error(`Monaco lab has no bundled worker for label "${label}".`);
    },
  };
}

export function loadMonacoRuntime(): Monaco {
  installMonacoEnvironment();
  return monaco;
}
