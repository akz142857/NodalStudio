#!/usr/bin/env node
/**
 * Zero-drift portable specification generator for `@nodalstudio/agent-renderer`.
 *
 * Compiles the modular spec chapters (`docs/specs/agent-renderer/01..07`) together
 * with live tested source code from `packages/agent-renderer/src/` into a single,
 * self-contained Markdown specification (`docs/specs/agent-renderer/AGENT_RENDERER_PORTABLE_SPEC.md`)
 * that external repositories or AI coding agents can read and implement directly.
 *
 * Usage:
 *   node Scripts/export-agent-renderer-spec.mjs          # regenerate portable spec
 *   node Scripts/export-agent-renderer-spec.mjs --check  # fail with exit 1 if out of sync
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SPEC_DIR = resolve(ROOT, "docs/specs/agent-renderer");
const PKG_SRC_DIR = resolve(ROOT, "packages/agent-renderer/src");
const PKG_JSON_PATH = resolve(ROOT, "packages/agent-renderer/package.json");
const OUTPUT_PATH = resolve(SPEC_DIR, "AGENT_RENDERER_PORTABLE_SPEC.md");

const CHAPTER_FILES = [
  "01-PROTOCOL_AND_TYPES.md",
  "02-PARSER_AND_INLINE.md",
  "03-DIAGRAM_AND_MEDIA.md",
  "04-HOST_ADAPTER_SPEC.md",
  "05-DESIGN_TOKENS_HIG.md",
  "06-SECURITY_AND_CSP.md",
  "07-CONFORMANCE_TESTS.md",
];

// Core live reference files embedded verbatim so the portable spec stays executable & zero-drift.
const EMBEDDED_SOURCE_FILES = [
  { file: "message-blocks.ts", lang: "ts", title: "Turn Message Block Registry (`message-blocks.ts`)" },
  { file: "shell-utils.ts", lang: "ts", title: "Language & Terminal Sanitization Utilities (`shell-utils.ts`)" },
  { file: "host-adapter.tsx", lang: "tsx", title: "Host Adapter Provider & Default Icons (`host-adapter.tsx`)" },
  { file: "ModalSurface.tsx", lang: "tsx", title: "Native Top-Layer Dialog (`ModalSurface.tsx`)" },
  { file: "tokens-default.css", lang: "css", title: "Apple HIG Semantic Design Tokens (`tokens-default.css`)" },
];

const PACKAGE_MANIFEST_FILES = [
  "block-parser.ts",
  "mermaid-parser.ts",
  "message-blocks.ts",
  "shell-utils.ts",
  "host-adapter.tsx",
  "ModalSurface.tsx",
  "CodeBlockCard.tsx",
  "DiagramBlockCard.tsx",
  "ImageBlockCard.tsx",
  "AgentLink.tsx",
  "AgentContentCanvas.tsx",
  "AgentTurnRenderer.tsx",
  "agent-renderer.css",
  "tokens-default.css",
  "core.ts",
  "index.ts",
];

function readNormalized(filePath) {
  return readFileSync(filePath, "utf8").replace(/\r\n?/g, "\n").trimEnd();
}

function buildPortableSpec() {
  const pkg = JSON.parse(readFileSync(PKG_JSON_PATH, "utf8"));
  const sections = [];

  sections.push(`# ${pkg.name} — Portable Specification & Reference Code (v${pkg.version})

> **Auto-generated Single-File Portable Spec** — DO NOT edit manually.
> Generated from \`packages/agent-renderer/src/\` and \`docs/specs/agent-renderer/01..07\` via \`pnpm docs:export-renderer-spec\`.
>
> **Purpose**: Feed this single Markdown document to any external repository, design team, or AI coding agent to adopt or re-implement NodalStudio's offline-first, Apple HIG flat editorial Agent Rendering System with 100% behavioral parity.
`);

  // Package inventory table derived directly from live files
  const manifestRows = PACKAGE_MANIFEST_FILES.map((file) => {
    const content = readNormalized(resolve(PKG_SRC_DIR, file));
    const lines = content.split("\n").length;
    return `| \`packages/agent-renderer/src/${file}\` | ${lines} |`;
  });
  sections.push(`## Package Source Manifest

| Module | Lines |
| :--- | ---: |
${manifestRows.join("\n")}
`);

  // Append all 7 specification chapters
  for (const chapter of CHAPTER_FILES) {
    const body = readNormalized(resolve(SPEC_DIR, chapter));
    sections.push(`---\n\n${body}`);
  }

  // Append live tested reference implementations verbatim
  const refBlocks = EMBEDDED_SOURCE_FILES.map(({ file, lang, title }) => {
    const code = readNormalized(resolve(PKG_SRC_DIR, file));
    return `### ${title}\n\n\`\`\`${lang}\n${code}\n\`\`\``;
  });

  sections.push(`---

# Appendix — Live Tested Reference Code (Synced from \`packages/agent-renderer/src/\`)

The following modules are embedded directly from the live workspace package so adopting systems can copy-paste exact contracts, host adapters, modal focus isolation, and Light/Dark CSS tokens with zero drift. For the full parser and SVG engine sources (\`block-parser.ts\`, \`mermaid-parser.ts\`, \`DiagramBlockCard.tsx\`, \`AgentContentCanvas.tsx\`, \`agent-renderer.css\`), copy directly from \`packages/agent-renderer/src/\`.

${refBlocks.join("\n\n")}
`);

  return `${sections.join("\n\n")}\n`;
}

const isCheckMode = process.argv.includes("--check");
const generated = buildPortableSpec();

if (isCheckMode) {
  if (!existsSync(OUTPUT_PATH)) {
    console.error(`[export-agent-renderer-spec] Missing ${OUTPUT_PATH}. Run: pnpm docs:export-renderer-spec`);
    process.exit(1);
  }
  const current = readFileSync(OUTPUT_PATH, "utf8").replace(/\r\n?/g, "\n");
  if (current !== generated) {
    console.error(`[export-agent-renderer-spec] Drift detected in ${OUTPUT_PATH}. Run: pnpm docs:export-renderer-spec`);
    process.exit(1);
  }
  console.log("[export-agent-renderer-spec] OK — portable spec matches live source.");
  process.exit(0);
}

writeFileSync(OUTPUT_PATH, generated, "utf8");
const lineCount = generated.split("\n").length;
console.log(`[export-agent-renderer-spec] Wrote ${OUTPUT_PATH} (${lineCount} lines).`);
