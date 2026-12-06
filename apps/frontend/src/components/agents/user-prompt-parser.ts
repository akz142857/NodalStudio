export interface ParsedUntrustedComment {
  source: string;
  author: string | null;
  role: string | null;
  bodyMarkdown: string;
}

export interface ParsedGitHubBrief {
  mode: "review" | "develop";
  kind: "pr" | "issue";
  number: number;
  repository: string;
  host: string | null;
  url: string | null;
  state: string | null;
  isDraft: boolean;
  branches: string | null;
  title: string;
  author: string | null;
  role: string | null;
  descriptionMarkdown: string;
  comments: ParsedUntrustedComment[];
  extraMarkdown: string;
}

export interface ParsedForwardedQuote {
  instructionMarkdown: string;
  sourceLabel: string;
  branchNote: string | null;
  quotedMarkdown: string;
}

interface UntrustedBlockMatch {
  source: string;
  author: string | null;
  role: string | null;
  body: string;
  endIndex: number;
}

const BRIEF_HEADER_RE = /^(Audit|Implement) GitHub (Pull Request|Issue) #(\d+)\b[^\n]*$/i;
const UNTRUSTED_OPEN_RE = /^<untrusted_github_content\b([^>]*)>\r?\n?/;
const UNTRUSTED_CLOSE_TAG = "</untrusted_github_content>";
const FORWARDED_OPEN_RE = /<forwarded_agent_reply\b([^>]*)>\r?\n?/;
const FORWARDED_CLOSE_TAG = "</forwarded_agent_reply>";

function normalizeNewlines(input: string): string {
  return input.replace(/\r\n?/g, "\n");
}

function unescapeUntrustedBoundaryForDisplay(text: string): string {
  return text
    .replace(/&lt;\/untrusted_github_content&gt;/gi, "</untrusted_github_content>")
    .replace(/&lt;\/untrusted_db_metadata&gt;/gi, "</untrusted_db_metadata>");
}

function escapeAttrValue(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function unescapeAttrValue(raw: string): string {
  return raw
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, "\"")
    .replace(/&amp;/g, "&");
}

function escapeForwardedBoundary(text: string): string {
  return text.replace(/<\/forwarded_agent_reply>/gi, "&lt;/forwarded_agent_reply&gt;");
}

function unescapeForwardedBoundary(text: string): string {
  return text.replace(/&lt;\/forwarded_agent_reply&gt;/gi, "</forwarded_agent_reply>");
}

function parseAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}="([^"]*)"`, "i");
  const match = re.exec(attrs);
  return match ? unescapeAttrValue(match[1]).trim() || null : null;
}

function safeHttpUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function readUntrustedBlockAt(sourceText: string, startIndex: number): UntrustedBlockMatch | null {
  const slice = sourceText.slice(startIndex);
  const openMatch = UNTRUSTED_OPEN_RE.exec(slice);
  if (!openMatch) return null;

  const attrs = openMatch[1] ?? "";
  const bodyStart = startIndex + openMatch[0].length;
  const closeIdx = sourceText.indexOf(UNTRUSTED_CLOSE_TAG, bodyStart);
  if (closeIdx === -1) return null;

  const rawBody = sourceText.slice(bodyStart, closeIdx);
  const body = unescapeUntrustedBoundaryForDisplay(rawBody.replace(/\n$/, ""));
  let endIndex = closeIdx + UNTRUSTED_CLOSE_TAG.length;
  if (sourceText[endIndex] === "\n") {
    endIndex += 1;
  }

  return {
    source: parseAttr(attrs, "source") ?? "",
    author: parseAttr(attrs, "author"),
    role: parseAttr(attrs, "role"),
    body,
    endIndex,
  };
}

function skipBlankLines(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && (text[cursor] === "\n" || text[cursor] === " " || text[cursor] === "\t")) {
    const lineEnd = text.indexOf("\n", cursor);
    if (lineEnd === -1) {
      return text.slice(cursor).trim() === "" ? text.length : cursor;
    }
    if (text.slice(cursor, lineEnd).trim() !== "") {
      return cursor;
    }
    cursor = lineEnd + 1;
  }
  return cursor;
}

/**
 * Parses prompts created by `buildTaskBriefPrompt` (PR / Issue dispatch) into
 * structured metadata + clean Markdown sections without leaking raw XML
 * prompt-injection delimiters into the human-facing chat bubble.
 */
export function parseGitHubBriefPrompt(rawPrompt: string): ParsedGitHubBrief | null {
  const text = normalizeNewlines(rawPrompt).trim();
  if (!text) return null;

  const firstNewline = text.indexOf("\n");
  if (firstNewline === -1) return null;

  const headerLine = text.slice(0, firstNewline).trim();
  const headerMatch = BRIEF_HEADER_RE.exec(headerLine);
  if (!headerMatch) return null;

  const mode: "review" | "develop" = headerMatch[1].toLowerCase() === "audit" ? "review" : "develop";
  const kind: "pr" | "issue" = headerMatch[2].toLowerCase() === "pull request" ? "pr" : "issue";
  const number = Number.parseInt(headerMatch[3], 10);
  if (!Number.isFinite(number)) return null;

  let cursor = skipBlankLines(text, firstNewline + 1);

  let repository = "";
  let host: string | null = null;
  let url: string | null = null;
  let state: string | null = null;
  let isDraft = false;
  let branches: string | null = null;

  // Read metadata lines until blank line or section heading
  while (cursor < text.length) {
    const lineEnd = text.indexOf("\n", cursor);
    const nextCursor = lineEnd === -1 ? text.length : lineEnd + 1;
    const line = (lineEnd === -1 ? text.slice(cursor) : text.slice(cursor, lineEnd)).trim();
    if (!line) {
      cursor = nextCursor;
      break;
    }
    if (line.startsWith("### ") || line.startsWith("Security notice:")) {
      break;
    }
    if (line.startsWith("Repository:")) {
      const val = line.slice("Repository:".length).trim();
      const repoHostMatch = /^(.+?)\s+\(([^)]+)\)$/.exec(val);
      if (repoHostMatch) {
        repository = repoHostMatch[1].trim();
        host = repoHostMatch[2].trim();
      } else {
        repository = val;
      }
    } else if (line.startsWith("URL:")) {
      url = safeHttpUrl(line.slice("URL:".length).trim());
    } else if (line.startsWith("State:")) {
      const rawState = line.slice("State:".length).trim();
      isDraft = /\(draft\)/i.test(rawState);
      state = rawState.replace(/\s*\(draft\)/i, "").trim().toLowerCase() || null;
    } else if (line.startsWith("Branches:")) {
      branches = line.slice("Branches:".length).trim() || null;
    }
    cursor = nextCursor;
  }

  cursor = skipBlankLines(text, cursor);

  // Skip the LLM-targeted security notice line if present
  if (text.startsWith("Security notice:", cursor)) {
    const lineEnd = text.indexOf("\n", cursor);
    cursor = lineEnd === -1 ? text.length : lineEnd + 1;
    cursor = skipBlankLines(text, cursor);
  }

  // Parse `### Title`
  if (!text.startsWith("### Title\n", cursor)) {
    return null;
  }
  cursor += "### Title\n".length;
  const titleBlock = readUntrustedBlockAt(text, cursor);
  if (!titleBlock) return null;
  const title = titleBlock.body.trim();
  let author: string | null = titleBlock.author;
  let role: string | null = titleBlock.role;
  cursor = skipBlankLines(text, titleBlock.endIndex);

  let descriptionMarkdown = "";
  const comments: ParsedUntrustedComment[] = [];

  // Parse `### Description`
  if (text.startsWith("### Description\n", cursor)) {
    cursor += "### Description\n".length;
    const descBlock = readUntrustedBlockAt(text, cursor);
    if (!descBlock) return null;
    const trimmedDesc = descBlock.body.trim();
    descriptionMarkdown = trimmedDesc === "(empty)" ? "" : trimmedDesc;
    if (!author) author = descBlock.author;
    if (!role) role = descBlock.role;
    cursor = skipBlankLines(text, descBlock.endIndex);
  }

  // Parse optional `### Selected Comments (N)`
  const commentsHeaderMatch = /^### Selected Comments(?: \(\d+\))?\n/.exec(text.slice(cursor));
  if (commentsHeaderMatch) {
    cursor = skipBlankLines(text, cursor + commentsHeaderMatch[0].length);
    while (cursor < text.length) {
      const commentBlock = readUntrustedBlockAt(text, cursor);
      if (!commentBlock) break;
      const trimmedComment = commentBlock.body.trim();
      comments.push({
        source: commentBlock.source,
        author: commentBlock.author,
        role: commentBlock.role,
        bodyMarkdown: trimmedComment === "(empty)" ? "" : trimmedComment,
      });
      cursor = skipBlankLines(text, commentBlock.endIndex);
    }
  }

  const extraMarkdown = text.slice(cursor).trim();

  return {
    mode,
    kind,
    number,
    repository,
    host,
    url,
    state,
    isDraft,
    branches,
    title,
    author,
    role,
    descriptionMarkdown,
    comments,
    extraMarkdown,
  };
}

/**
 * Builds a clean, lossless prompt combining a user's instruction with a full
 * quoted reply forwarded from another agent session.
 */
export function buildForwardedQuotePrompt(params: {
  instruction: string;
  sourceLabel: string;
  branchNote?: string;
  replyText: string;
}): string {
  const cleanInstruction = params.instruction.trim();
  const cleanReply = escapeForwardedBoundary(normalizeNewlines(params.replyText).trim());
  const sourceAttr = escapeAttrValue(params.sourceLabel || "Agent");
  const branchClean = (params.branchNote ?? "").trim().replace(/^\((.*)\)$/, "$1").trim();
  const branchAttr = branchClean ? ` branch="${escapeAttrValue(branchClean)}"` : "";
  const block = [
    `<forwarded_agent_reply source="${sourceAttr}"${branchAttr}>`,
    cleanReply,
    FORWARDED_CLOSE_TAG,
  ].join("\n");
  return cleanInstruction ? `${cleanInstruction}\n\n${block}` : block;
}

function findForwardedOpenOutsideFences(text: string): { match: RegExpExecArray; index: number } | null {
  const lines = text.split("\n");
  let inFence = false;
  let fenceChar = "";
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!inFence) {
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = true;
        fenceChar = trimmed.slice(0, 3);
      } else if (line.includes("<forwarded_agent_reply")) {
        const match = FORWARDED_OPEN_RE.exec(text.slice(offset));
        if (match && match.index < line.length) {
          return { match, index: offset + match.index };
        }
      }
    } else if (trimmed.startsWith(fenceChar)) {
      inFence = false;
      fenceChar = "";
    }
    offset += line.length + 1;
  }
  return null;
}

/**
 * Parses prompts composed by `buildForwardedQuotePrompt` into the user's
 * instruction and a structured quoted-reply card.
 */
export function parseForwardedQuotePrompt(rawPrompt: string): ParsedForwardedQuote | null {
  const text = normalizeNewlines(rawPrompt).trim();
  if (!text.includes("<forwarded_agent_reply")) return null;

  const found = findForwardedOpenOutsideFences(text);
  if (!found) return null;

  const openStart = found.index;
  const openMatch = found.match;
  const bodyStart = openStart + openMatch[0].length;
  const closeIdx = text.indexOf(FORWARDED_CLOSE_TAG, bodyStart);
  if (closeIdx === -1) return null;

  const attrs = openMatch[1] ?? "";
  const sourceLabel = parseAttr(attrs, "source") ?? "Agent";
  const branchNote = parseAttr(attrs, "branch");
  const quotedMarkdown = unescapeForwardedBoundary(text.slice(bodyStart, closeIdx).replace(/\n$/, "").trim());

  const before = text.slice(0, openStart).trim();
  const after = text.slice(closeIdx + FORWARDED_CLOSE_TAG.length).trim();
  const instructionMarkdown = [before, after].filter(Boolean).join("\n\n");

  return {
    instructionMarkdown,
    sourceLabel,
    branchNote,
    quotedMarkdown,
  };
}

/**
 * Cleans up standalone `<untrusted_github_content>` wrappers inside arbitrary
 * user prompts (while skipping fenced code blocks) so Markdown renders cleanly.
 */
export function sanitizePromptMarkdownForDisplay(rawPrompt: string): string {
  const normalized = normalizeNewlines(rawPrompt);
  if (
    !normalized.includes("<untrusted_github_content")
    && !normalized.includes("<untrusted_db_metadata")
    && !normalized.includes("<forwarded_agent_reply")
  ) {
    return normalized;
  }

  const lines = normalized.split("\n");
  const out: string[] = [];
  let activeFence: { char: string; length: number } | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFence) {
        activeFence = { char: marker[0], length: marker.length };
      } else if (marker[0] === activeFence.char && marker.length >= activeFence.length && line.trim() === marker) {
        activeFence = null;
      }
      out.push(line);
      i += 1;
      continue;
    }

    if (activeFence) {
      out.push(line);
      i += 1;
      continue;
    }

    const trimmed = line.trim();
    if (/^<(?:untrusted_github_content|untrusted_db_metadata|forwarded_agent_reply)\b[^>]*>\s*$/.test(trimmed)) {
      i += 1;
      continue;
    }

    if (
      trimmed === UNTRUSTED_CLOSE_TAG
      || /^<\/untrusted_db_metadata\s*>$/i.test(trimmed)
      || trimmed === FORWARDED_CLOSE_TAG
    ) {
      i += 1;
      continue;
    }

    out.push(unescapeForwardedBoundary(unescapeUntrustedBoundaryForDisplay(line)));
    i += 1;
  }

  return out.join("\n").trim();
}
