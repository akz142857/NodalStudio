import { ActionIcon } from "../ActionIcon";
import { fileExtension } from "./code-review-file-types";

function RustIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="5.3" stroke="#DE5833" strokeWidth="1.4" strokeDasharray="2.2 1.2" />
      <circle cx="8" cy="8" r="3.9" stroke="#DE5833" strokeWidth="0.9" />
      <path d="M6.4 10.4V5.6h1.9a1.25 1.25 0 0 1 0 2.5H6.4m1.8 0 1.5 2.3" stroke="#DE5833" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReactIcon({ color }: { color: string }) {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="1.25" fill={color} />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" transform="rotate(60 8 8)" />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" transform="rotate(120 8 8)" />
    </svg>
  );
}

function TypeScriptIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M2.6 5.4h4.2M4.7 5.4v5.8" stroke="#3178C6" strokeWidth="1.5" strokeLinecap="round" />
      <path
        d="M12.8 6.4c-.3-.7-1-1-1.9-1-1 0-1.7.5-1.7 1.3 0 .8.6 1.1 1.7 1.3 1.2.2 2 .6 2 1.7 0 1-.8 1.6-2 1.6-1 0-1.8-.4-2.1-1.1"
        stroke="#3178C6"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function JavaScriptIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M6.4 5.4v4.1c0 1.1-.6 1.7-1.6 1.7-.7 0-1.2-.3-1.5-.8" stroke="#D97706" strokeWidth="1.5" strokeLinecap="round" />
      <path
        d="M12.7 6.4c-.3-.7-1-1-1.8-1-1 0-1.7.5-1.7 1.3 0 .8.6 1.1 1.7 1.3 1.2.2 2 .6 2 1.7 0 1-.8 1.6-2 1.6-1 0-1.8-.4-2.1-1.1"
        stroke="#D97706"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GoIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M7.1 6.3a2.4 2.4 0 1 0 .2 3.5V8.3H5.5" stroke="#00ADD8" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="11.5" cy="8.1" r="2.3" stroke="#00ADD8" strokeWidth="1.4" />
    </svg>
  );
}

function BracesIcon({ color }: { color: string }) {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M5.6 3.2C4.6 3.2 4.2 3.8 4.2 4.8v1.6c0 .8-.5 1.3-1.2 1.6.7.3 1.2.8 1.2 1.6v1.6c0 1 .4 1.6 1.4 1.6M10.4 3.2c1 0 1.4.6 1.4 1.6v1.6c0 .8.5 1.3 1.2 1.6-.7.3-1.2.8-1.2 1.6v1.6c0 1-.4 1.6-1.4 1.6"
        stroke={color}
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AngleTagIcon({ color }: { color: string }) {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M5.5 4.2 2.2 8l3.3 3.8M10.5 4.2 13.8 8l-3.3 3.8M9 3.5l-2 9"
        stroke={color}
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CodeBadgeIcon({ color }: { color: string }) {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" stroke={color} strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.5 2v3.5H13M6.7 8.2 5.2 9.7l1.5 1.5M9.3 8.2l1.5 1.5-1.5 1.5" stroke={color} strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function MarkdownIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="1.5" y="3.2" width="13" height="9.6" rx="1.6" stroke="#2563EB" strokeWidth="1.25" />
      <path
        d="M3.8 10.3V5.8l2 2.4 2-2.4v4.5M11.2 5.8v4.3m0 0-1.4-1.5m1.4 1.5 1.4-1.5"
        stroke="#2563EB"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PythonIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M7.9 2.2c-2.2 0-2.1 1-2.1 1v1.4h2.2v.5H4.5S2.5 4.9 2.5 7.5s1.7 2.5 1.7 2.5h1V8.6s-.1-1.6 1.6-1.6h2.7s1.5 0 1.5-1.5V3.7s.2-1.5-3.1-1.5Z"
        fill="#3776AB"
      />
      <path
        d="M8.1 13.8c2.2 0 2.1-1 2.1-1v-1.4H8v-.5h3.5s2 .2 2-2.4-1.7-2.5-1.7-2.5h-1v1.4s.1 1.6-1.6 1.6H6.5s-1.5 0-1.5 1.5v1.8s-.2 1.5 3.1 1.5Z"
        fill="#EAB308"
      />
      <circle cx="6.7" cy="3.5" r="0.6" fill="#FFFFFF" />
      <circle cx="9.3" cy="12.5" r="0.6" fill="#FFFFFF" />
    </svg>
  );
}

function DatabaseIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" stroke="#7C3AED" strokeWidth="1.3" />
      <path d="M3.2 4.2v7.6c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2" stroke="#7C3AED" strokeWidth="1.3" />
      <path d="M3.2 8c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8" stroke="#7C3AED" strokeWidth="1.2" />
    </svg>
  );
}

function TerminalFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="#16A34A" strokeWidth="1.3" />
      <path d="m4.8 6.3 2 1.7-2 1.7M8 9.8h3" stroke="#16A34A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ConfigIcon({ color }: { color: string }) {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M3 4.5h10M3 8h10M3 11.5h10" stroke={color} strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="6" cy="4.5" r="1.4" fill={color} />
      <circle cx="10.5" cy="8" r="1.4" fill={color} />
      <circle cx="7" cy="11.5" r="1.4" fill={color} />
    </svg>
  );
}

function ImageFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.8" stroke="#10B981" strokeWidth="1.3" />
      <circle cx="5.6" cy="6" r="1.1" fill="#10B981" />
      <path d="m2.8 11.4 3.2-3.1 2.2 2 2.1-2.2 2.9 3.3" stroke="#10B981" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function VideoFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="#E11D48" strokeWidth="1.3" />
      <path d="m6.6 5.8 4 2.2-4 2.2V5.8Z" fill="#E11D48" />
    </svg>
  );
}

function AudioFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M6.5 11.5V4.2l6-1.2v7.3" stroke="#EC4899" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4.8" cy="11.6" r="1.7" stroke="#EC4899" strokeWidth="1.3" />
      <circle cx="10.8" cy="10.4" r="1.7" stroke="#EC4899" strokeWidth="1.3" />
    </svg>
  );
}

function PdfFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" stroke="#DC2626" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.5 2v3.5H13M5.5 9.2h5M5.5 11.4h3.5" stroke="#DC2626" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function GitFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="5" cy="4" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <circle cx="5" cy="12" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <circle cx="11.2" cy="5.5" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <path d="M5 5.4v5.2M11.2 6.9c0 2.5-6.2 1.2-6.2 3.7" stroke="#F05032" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function LockFileIcon() {
  return (
    <svg className="code-file-icon" aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.4" stroke="#64748B" strokeWidth="1.3" />
      <path d="M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7" stroke="#64748B" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function CodeFolderIcon({ open = false, className }: { open?: boolean; className?: string }) {
  const classes = ["code-file-icon", "code-folder-icon", className].filter(Boolean).join(" ");
  if (open) {
    return (
      <svg className={classes} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path
          d="M1.75 4.25C1.75 3.42 2.42 2.75 3.25 2.75H6.15C6.53 2.75 6.89 2.9 7.16 3.17L8.08 4.1H12.75C13.58 4.1 14.25 4.77 14.25 5.6V6.25H3.85C3.13 6.25 2.51 6.75 2.36 7.45L1.75 10.25V4.25Z"
          fill="currentColor"
          fillOpacity="0.22"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path
          d="M2.45 7.4C2.58 6.79 3.12 6.35 3.74 6.35H13.52C14.22 6.35 14.74 7 14.58 7.68L13.68 11.75C13.54 12.37 12.99 12.8 12.36 12.8H3.06C2.28 12.8 1.69 12.1 1.84 11.34L2.45 7.4Z"
          fill="currentColor"
          fillOpacity="0.32"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg className={classes} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M1.75 4.25C1.75 3.42 2.42 2.75 3.25 2.75H6.15C6.53 2.75 6.89 2.9 7.16 3.17L8.08 4.1H12.75C13.58 4.1 14.25 4.77 14.25 5.6V11.75C14.25 12.58 13.58 13.25 12.75 13.25H3.25C2.42 13.25 1.75 12.58 1.75 11.75V4.25Z"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CodeFileIcon({ path }: { path: string }) {
  const filename = (path.replaceAll("\\", "/").split("/").pop() ?? path).toLowerCase();
  const ext = fileExtension(filename);

  if (filename === ".gitignore" || filename === ".gitattributes" || filename === ".gitmodules") return <GitFileIcon />;
  if (filename === "cargo.toml") return <RustIcon />;
  if (filename === "cargo.lock" || filename === "pnpm-lock.yaml" || filename === "package-lock.json" || filename === "yarn.lock" || ext === "lock") {
    return <LockFileIcon />;
  }
  if (filename === "dockerfile" || filename.startsWith("dockerfile.")) return <CodeBadgeIcon color="#0EA5E9" />;
  if (filename.startsWith(".env")) return <ConfigIcon color="#EAB308" />;

  switch (ext) {
    case "rs":
      return <RustIcon />;
    case "tsx":
      return <ReactIcon color="#3B82F6" />;
    case "jsx":
      return <ReactIcon color="#F59E0B" />;
    case "ts":
    case "mts":
    case "cts":
      return <TypeScriptIcon />;
    case "js":
    case "mjs":
    case "cjs":
      return <JavaScriptIcon />;
    case "css":
    case "scss":
    case "sass":
    case "less":
      return <BracesIcon color="#2563EB" />;
    case "json":
    case "jsonc":
    case "json5":
      return <BracesIcon color="#D97706" />;
    case "md":
    case "markdown":
    case "mdx":
      return <MarkdownIcon />;
    case "py":
    case "pyw":
    case "pyi":
      return <PythonIcon />;
    case "go":
      return <GoIcon />;
    case "sql":
      return <DatabaseIcon />;
    case "html":
    case "htm":
      return <AngleTagIcon color="#E34F26" />;
    case "xml":
    case "plist":
      return <AngleTagIcon color="#0D9488" />;
    case "svg":
      return <ImageFileIcon />;
    case "java":
      return <CodeBadgeIcon color="#EA580C" />;
    case "kt":
    case "kts":
      return <CodeBadgeIcon color="#7F52FF" />;
    case "c":
    case "h":
    case "cpp":
    case "cc":
    case "cxx":
    case "hpp":
    case "hh":
    case "hxx":
      return <CodeBadgeIcon color="#2563EB" />;
    case "cs":
      return <CodeBadgeIcon color="#7C3AED" />;
    case "swift":
      return <CodeBadgeIcon color="#F05138" />;
    case "php":
    case "phtml":
      return <CodeBadgeIcon color="#6366F1" />;
    case "rb":
      return <CodeBadgeIcon color="#DC2626" />;
    case "vue":
      return <CodeBadgeIcon color="#10B981" />;
    case "svelte":
      return <CodeBadgeIcon color="#F97316" />;
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "ps1":
    case "bat":
    case "cmd":
      return <TerminalFileIcon />;
    case "yml":
    case "yaml":
      return <ConfigIcon color="#8B5CF6" />;
    case "toml":
    case "ini":
    case "conf":
    case "cfg":
      return <ConfigIcon color="#64748B" />;
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "bmp":
    case "ico":
    case "avif":
      return <ImageFileIcon />;
    case "mp4":
    case "m4v":
    case "webm":
    case "mov":
    case "ogv":
      return <VideoFileIcon />;
    case "mp3":
    case "wav":
    case "ogg":
    case "m4a":
    case "flac":
    case "aac":
      return <AudioFileIcon />;
    case "pdf":
      return <PdfFileIcon />;
    default:
      return <ActionIcon name="document" />;
  }
}
