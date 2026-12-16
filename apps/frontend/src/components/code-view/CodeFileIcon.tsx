import { ActionIcon } from "../ActionIcon";
import { fileExtension } from "./code-review-file-types";

function iconClass(className?: string) {
  return className ? `code-file-icon ${className}` : "code-file-icon";
}

function RustIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="5.3" stroke="#DE5833" strokeWidth="1.4" strokeDasharray="2.2 1.2" />
      <circle cx="8" cy="8" r="3.9" stroke="#DE5833" strokeWidth="0.9" />
      <path d="M6.4 10.4V5.6h1.9a1.25 1.25 0 0 1 0 2.5H6.4m1.8 0 1.5 2.3" stroke="#DE5833" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReactIcon({ color, className }: { color: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="1.25" fill={color} />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" transform="rotate(60 8 8)" />
      <ellipse cx="8" cy="8" rx="6" ry="2.35" stroke={color} strokeWidth="1.05" transform="rotate(120 8 8)" />
    </svg>
  );
}

function TypeScriptIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function JavaScriptIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function GoIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M7.1 6.3a2.4 2.4 0 1 0 .2 3.5V8.3H5.5" stroke="#00ADD8" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="11.5" cy="8.1" r="2.3" stroke="#00ADD8" strokeWidth="1.4" />
    </svg>
  );
}

function VueIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M2 3.2 8 13.4 14 3.2h-2.5L8 9.2 4.5 3.2H2Z" stroke="#10B981" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M5.2 3.2 8 7.9l2.8-4.7" stroke="#059669" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function JavaIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M3.5 6.8h6.8v3.1a3.1 3.1 0 0 1-3.1 3.1H6.6a3.1 3.1 0 0 1-3.1-3.1V6.8Z" stroke="#EA580C" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M10.3 7.6h1.3a1.5 1.5 0 0 1 0 3h-1.3M6.2 4.8c0-.8.8-1.1.8-2M8.4 4.8c0-.8.8-1.1.8-2" stroke="#EA580C" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function DockerIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M2.2 8.8h10.2c.6 0 1.4-.4 1.6-1-.5-.3-1.1-.3-1.6 0-.2-.6-.6-1-1.2-1.2" stroke="#0EA5E9" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.2 8.8c0 2.5 2.1 4.2 5 4.2 3.1 0 5.3-1.5 6.2-4.2" stroke="#0EA5E9" strokeWidth="1.25" strokeLinecap="round" />
      <rect x="4" y="6.3" width="2" height="1.7" rx="0.3" fill="#0EA5E9" />
      <rect x="6.5" y="6.3" width="2" height="1.7" rx="0.3" fill="#0EA5E9" />
      <rect x="9" y="6.3" width="2" height="1.7" rx="0.3" fill="#0EA5E9" />
      <rect x="6.5" y="4.1" width="2" height="1.7" rx="0.3" fill="#0EA5E9" />
    </svg>
  );
}

function BracesIcon({ color, className }: { color: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function AngleTagIcon({ color, className }: { color: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function CodeBadgeIcon({ color, className }: { color: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" stroke={color} strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.5 2v3.5H13M6.7 8.2 5.2 9.7l1.5 1.5M9.3 8.2l1.5 1.5-1.5 1.5" stroke={color} strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function MarkdownIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function PythonIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

function DatabaseIcon({ color = "#DB2777", className }: { color?: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" fill={color} fillOpacity="0.2" stroke={color} strokeWidth="1.3" />
      <path d="M3.2 4.2v7.6c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2" stroke={color} strokeWidth="1.3" />
      <path d="M3.2 8c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8" stroke={color} strokeWidth="1.2" />
    </svg>
  );
}

function GraphqlIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <polygon points="8,2.2 13,5.1 13,10.9 8,13.8 3,10.9 3,5.1" stroke="#E535AB" strokeWidth="1.2" strokeLinejoin="round" />
      <polygon points="8,2.5 12.6,10.7 3.4,10.7" stroke="#E535AB" strokeWidth="1" strokeLinejoin="round" />
      <circle cx="8" cy="2.2" r="1.1" fill="#E535AB" />
      <circle cx="13" cy="5.1" r="1.1" fill="#E535AB" />
      <circle cx="13" cy="10.9" r="1.1" fill="#E535AB" />
      <circle cx="8" cy="13.8" r="1.1" fill="#E535AB" />
      <circle cx="3" cy="10.9" r="1.1" fill="#E535AB" />
      <circle cx="3" cy="5.1" r="1.1" fill="#E535AB" />
    </svg>
  );
}

function TerminalFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="#16A34A" strokeWidth="1.3" />
      <path d="m4.8 6.3 2 1.7-2 1.7M8 9.8h3" stroke="#16A34A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ConfigIcon({ color, className }: { color: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M3 4.5h10M3 8h10M3 11.5h10" stroke={color} strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="6" cy="4.5" r="1.4" fill={color} />
      <circle cx="10.5" cy="8" r="1.4" fill={color} />
      <circle cx="7" cy="11.5" r="1.4" fill={color} />
    </svg>
  );
}

function BuildFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="2.3" stroke="#0D9488" strokeWidth="1.3" />
      <path d="M8 2.4v1.7m0 7.8v1.7M2.4 8h1.7m7.8 0h1.7M4 4l1.2 1.2m5.6 5.6L12 12M12 4l-1.2 1.2M5.2 10.8 4 12" stroke="#0D9488" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function ImageFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.8" stroke="#10B981" strokeWidth="1.3" />
      <circle cx="5.6" cy="6" r="1.1" fill="#10B981" />
      <path d="m2.8 11.4 3.2-3.1 2.2 2 2.1-2.2 2.9 3.3" stroke="#10B981" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function VideoFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="#E11D48" strokeWidth="1.3" />
      <path d="m6.6 5.8 4 2.2-4 2.2V5.8Z" fill="#E11D48" />
    </svg>
  );
}

function AudioFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M6.5 11.5V4.2l6-1.2v7.3" stroke="#EC4899" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4.8" cy="11.6" r="1.7" stroke="#EC4899" strokeWidth="1.3" />
      <circle cx="10.8" cy="10.4" r="1.7" stroke="#EC4899" strokeWidth="1.3" />
    </svg>
  );
}

function PdfFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" stroke="#DC2626" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.5 2v3.5H13M5.5 9.2h5M5.5 11.4h3.5" stroke="#DC2626" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function TextFileIcon({ color = "#64748B", className }: { color?: string; className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z" stroke={color} strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M9.5 2v3.5H13M5.5 8.2h5M5.5 10.6h5M5.5 12.4h3" stroke={color} strokeWidth="1.15" strokeLinecap="round" />
    </svg>
  );
}

function TableFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2.2" y="3" width="11.6" height="10" rx="1.6" stroke="#16A34A" strokeWidth="1.25" />
      <path d="M2.2 6.4h11.6M2.2 9.7h11.6M6.4 6.4V13M10.1 6.4V13" stroke="#16A34A" strokeWidth="1.15" />
    </svg>
  );
}

function SlidesFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="3" width="12" height="8.5" rx="1.5" stroke="#EA580C" strokeWidth="1.25" />
      <path d="M8 11.5v2.2M5.5 13.7h5M5 6.4h6M5 8.8h3.5" stroke="#EA580C" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function NotebookIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="3" y="2.3" width="10.2" height="11.4" rx="1.5" stroke="#F97316" strokeWidth="1.25" />
      <path d="M5.5 2.3v11.4M7.8 5.8h3.2M7.8 8.3h3.2M7.8 10.8h2" stroke="#F97316" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function ArchiveFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2.2" y="3" width="11.6" height="3" rx="1" stroke="#B45309" strokeWidth="1.25" />
      <path d="M3.2 6v6.2a1.3 1.3 0 0 0 1.3 1.3h7a1.3 1.3 0 0 0 1.3-1.3V6M6.5 9h3" stroke="#B45309" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

function FontFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M3.5 12.6 7.4 3.4h1.2l3.9 9.2M5 9.6h6" stroke="#7C3AED" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function GlobeFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="5.5" stroke="#0284C7" strokeWidth="1.25" />
      <ellipse cx="8" cy="8" rx="2.5" ry="5.5" stroke="#0284C7" strokeWidth="1.1" />
      <path d="M2.8 8h10.4" stroke="#0284C7" strokeWidth="1.1" />
    </svg>
  );
}

function KeyFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="5.6" cy="8" r="2.5" stroke="#D97706" strokeWidth="1.3" />
      <path d="M8.1 8h5.4M11.3 8v2.1M13.5 8v1.6" stroke="#D97706" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function LicenseIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="6.2" r="3.4" stroke="#D97706" strokeWidth="1.25" />
      <path d="M6.2 9.2 5.4 13.5 8 12.1l2.6 1.4-.8-4.3" stroke="#D97706" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function GitFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <circle cx="5" cy="4" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <circle cx="5" cy="12" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <circle cx="11.2" cy="5.5" r="1.4" stroke="#F05032" strokeWidth="1.3" />
      <path d="M5 5.4v5.2M11.2 6.9c0 2.5-6.2 1.2-6.2 3.7" stroke="#F05032" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function LockFileIcon({ className }: { className?: string }) {
  return (
    <svg className={iconClass(className)} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none">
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

export function CodeFileIcon({ path, className }: { path: string; className?: string }) {
  const filename = (path.replaceAll("\\", "/").split("/").pop() ?? path).toLowerCase();
  const ext = fileExtension(filename);

  if (
    filename === ".gitignore"
    || filename === ".gitattributes"
    || filename === ".gitmodules"
    || filename === ".gitkeep"
    || filename === ".gitconfig"
    || filename === ".mailmap"
  ) {
    return <GitFileIcon className={className} />;
  }
  if (filename === "cargo.toml" || filename === "rust-toolchain.toml") return <RustIcon className={className} />;
  if (filename === "go.mod" || filename === "go.sum") return <GoIcon className={className} />;
  if (filename === "pyproject.toml" || filename === "requirements.txt" || filename === "pipfile") {
    return <PythonIcon className={className} />;
  }
  if (
    filename === "cargo.lock"
    || filename === "pnpm-lock.yaml"
    || filename === "package-lock.json"
    || filename === "yarn.lock"
    || filename === "bun.lock"
    || filename === "bun.lockb"
    || filename === "poetry.lock"
    || filename === "uv.lock"
    || filename === "composer.lock"
    || filename === "gemfile.lock"
    || filename === "podfile.lock"
    || filename === "flake.lock"
    || ext === "lock"
  ) {
    return <LockFileIcon className={className} />;
  }
  if (
    filename === "dockerfile"
    || filename.startsWith("dockerfile.")
    || filename === ".dockerignore"
    || filename === "docker-compose.yml"
    || filename === "docker-compose.yaml"
    || filename.startsWith("docker-compose.")
    || filename === "compose.yml"
    || filename === "compose.yaml"
  ) {
    return <DockerIcon className={className} />;
  }
  if (
    filename === "license"
    || filename === "license.md"
    || filename === "license.txt"
    || filename === "copying"
    || filename === "notice"
  ) {
    return <LicenseIcon className={className} />;
  }
  if (
    filename === "makefile"
    || filename === "gnumakefile"
    || filename === "cmakelists.txt"
    || filename === "justfile"
    || filename === "rakefile"
    || filename === "procfile"
  ) {
    return <BuildFileIcon className={className} />;
  }
  if (filename === "gemfile") return <CodeBadgeIcon color="#DC2626" className={className} />;
  if (filename === ".env" || filename.startsWith(".env.") || ext === "env") {
    return <ConfigIcon color="#EAB308" className={className} />;
  }
  if (
    filename === ".editorconfig"
    || filename === ".nvmrc"
    || filename === ".node-version"
    || filename === ".tool-versions"
    || filename === ".npmrc"
    || filename === ".yarnrc"
    || filename === ".yarnrc.yml"
    || filename === ".browserslistrc"
    || filename === ".htaccess"
    || filename.startsWith(".prettierrc")
    || filename.startsWith(".eslintrc")
    || filename.startsWith(".stylelintrc")
    || filename.startsWith(".babelrc")
  ) {
    return <ConfigIcon color="#64748B" className={className} />;
  }

  switch (ext) {
    case "rs":
      return <RustIcon className={className} />;
    case "tsx":
      return <ReactIcon color="#3B82F6" className={className} />;
    case "jsx":
      return <ReactIcon color="#F59E0B" className={className} />;
    case "ts":
    case "mts":
    case "cts":
      return <TypeScriptIcon className={className} />;
    case "js":
    case "mjs":
    case "cjs":
      return <JavaScriptIcon className={className} />;
    case "css":
    case "scss":
    case "sass":
    case "less":
      return <BracesIcon color="#2563EB" className={className} />;
    case "json":
    case "jsonc":
    case "json5":
    case "ndjson":
      return <BracesIcon color="#D97706" className={className} />;
    case "md":
    case "markdown":
    case "mdx":
    case "rst":
    case "adoc":
    case "asciidoc":
    case "org":
      return <MarkdownIcon className={className} />;
    case "py":
    case "pyw":
    case "pyi":
      return <PythonIcon className={className} />;
    case "ipynb":
      return <NotebookIcon className={className} />;
    case "go":
      return <GoIcon className={className} />;
    case "sql":
    case "ddl":
    case "dml":
    case "psql":
    case "pgsql":
    case "mysql":
    case "sqlite":
    case "sqlite3":
    case "db":
    case "db3":
    case "prisma":
      return <DatabaseIcon className={className} />;
    case "graphql":
    case "gql":
      return <GraphqlIcon className={className} />;
    case "proto":
      return <CodeBadgeIcon color="#0D9488" className={className} />;
    case "html":
    case "htm":
    case "ejs":
    case "hbs":
    case "pug":
    case "twig":
    case "jinja":
    case "j2":
    case "liquid":
      return <AngleTagIcon color="#E34F26" className={className} />;
    case "xml":
    case "plist":
    case "xsl":
    case "xsd":
    case "wsdl":
    case "csproj":
    case "fsproj":
    case "vbproj":
      return <AngleTagIcon color="#0D9488" className={className} />;
    case "svg":
      return <ImageFileIcon className={className} />;
    case "java":
      return <JavaIcon className={className} />;
    case "kt":
    case "kts":
      return <CodeBadgeIcon color="#7F52FF" className={className} />;
    case "c":
    case "h":
    case "cpp":
    case "cc":
    case "cxx":
    case "c++":
    case "hpp":
    case "hh":
    case "hxx":
    case "ixx":
    case "m":
    case "mm":
      return <CodeBadgeIcon color="#2563EB" className={className} />;
    case "cs":
    case "fs":
    case "fsx":
      return <CodeBadgeIcon color="#7C3AED" className={className} />;
    case "swift":
    case "swiftinterface":
      return <CodeBadgeIcon color="#F05138" className={className} />;
    case "php":
    case "phtml":
      return <CodeBadgeIcon color="#6366F1" className={className} />;
    case "rb":
    case "gemspec":
      return <CodeBadgeIcon color="#DC2626" className={className} />;
    case "vue":
      return <VueIcon className={className} />;
    case "svelte":
    case "astro":
      return <CodeBadgeIcon color="#F97316" className={className} />;
    case "dart":
    case "groovy":
    case "lua":
    case "r":
    case "rmd":
    case "jl":
      return <CodeBadgeIcon color="#0284C7" className={className} />;
    case "scala":
    case "sc":
    case "erl":
    case "hrl":
      return <CodeBadgeIcon color="#DC2626" className={className} />;
    case "ex":
    case "exs":
    case "hs":
    case "lhs":
    case "wasm":
    case "wat":
      return <CodeBadgeIcon color="#7C3AED" className={className} />;
    case "clj":
    case "cljs":
    case "cljc":
    case "edn":
      return <CodeBadgeIcon color="#16A34A" className={className} />;
    case "zig":
      return <CodeBadgeIcon color="#F59E0B" className={className} />;
    case "sol":
      return <CodeBadgeIcon color="#475569" className={className} />;
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "ps1":
    case "bat":
    case "cmd":
    case "awk":
    case "sed":
      return <TerminalFileIcon className={className} />;
    case "mk":
    case "cmake":
    case "gradle":
      return <BuildFileIcon className={className} />;
    case "yml":
    case "yaml":
      return <ConfigIcon color="#8B5CF6" className={className} />;
    case "tf":
    case "tfvars":
    case "hcl":
      return <ConfigIcon color="#7C3AED" className={className} />;
    case "nix":
      return <ConfigIcon color="#2563EB" className={className} />;
    case "toml":
    case "ini":
    case "conf":
    case "cfg":
    case "properties":
    case "editorconfig":
    case "nginx":
      return <ConfigIcon color="#64748B" className={className} />;
    case "diff":
    case "patch":
      return <GitFileIcon className={className} />;
    case "pem":
    case "crt":
    case "cer":
    case "key":
    case "pub":
    case "p12":
    case "jks":
      return <KeyFileIcon className={className} />;
    case "http":
    case "rest":
      return <GlobeFileIcon className={className} />;
    case "csv":
    case "tsv":
    case "xls":
    case "xlsx":
    case "ods":
    case "numbers":
    case "parquet":
      return <TableFileIcon className={className} />;
    case "doc":
    case "docx":
    case "odt":
    case "pages":
      return <TextFileIcon color="#2563EB" className={className} />;
    case "ppt":
    case "pptx":
    case "odp":
      return <SlidesFileIcon className={className} />;
    case "txt":
    case "text":
    case "log":
    case "rtf":
    case "tex":
    case "latex":
      return <TextFileIcon className={className} />;
    case "zip":
    case "tar":
    case "gz":
    case "tgz":
    case "bz2":
    case "xz":
    case "7z":
    case "rar":
    case "dmg":
    case "pkg":
    case "jar":
    case "war":
    case "vsix":
    case "whl":
      return <ArchiveFileIcon className={className} />;
    case "ttf":
    case "otf":
    case "woff":
    case "woff2":
    case "eot":
      return <FontFileIcon className={className} />;
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "bmp":
    case "ico":
    case "avif":
    case "heic":
    case "tiff":
      return <ImageFileIcon className={className} />;
    case "mp4":
    case "m4v":
    case "webm":
    case "mov":
    case "ogv":
    case "mkv":
    case "avi":
      return <VideoFileIcon className={className} />;
    case "mp3":
    case "wav":
    case "ogg":
    case "m4a":
    case "flac":
    case "aac":
      return <AudioFileIcon className={className} />;
    case "pdf":
      return <PdfFileIcon className={className} />;
    default:
      return <ActionIcon name="document" className={iconClass(className)} />;
  }
}
