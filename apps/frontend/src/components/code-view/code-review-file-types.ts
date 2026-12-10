const fileTypes: Record<string, string> = {
  go: "Go", java: "Java", php: "PHP", phtml: "PHP", py: "Python", pyw: "Python", rs: "Rust", js: "JavaScript",
  jsx: "JSX", ts: "TypeScript", tsx: "TSX", json: "JSON", md: "Markdown", yml: "YAML", yaml: "YAML", sql: "SQL",
  c: "C", cc: "C++", cpp: "C++", cxx: "C++", "c++": "C++", h: "C/C++", hh: "C++", hpp: "C++", hxx: "C++",
  cs: "C#", swift: "Swift", swiftinterface: "Swift", pyi: "Python", cjs: "JavaScript", mjs: "JavaScript",
  cts: "TypeScript", mts: "TypeScript", ixx: "C++",
};

const nonProgrammingFiles = new Set(["json", "md", "yml", "yaml", "sql"]);

export const fileExtension = (path: string) => /\.([^./]+)$/.exec(path)?.[1].toLowerCase() ?? "";

export function codeFileType(path: string) {
  const extension = fileExtension(path);
  return Object.hasOwn(fileTypes, extension) ? fileTypes[extension] : undefined;
}

export function supportsCodeNavigation(path: string) {
  const extension = fileExtension(path);
  return Object.hasOwn(fileTypes, extension) && !nonProgrammingFiles.has(extension);
}


export function matchesCodeSyntaxFile(filename: string, matchers: {
  extensions: readonly string[];
  filenames?: readonly string[];
  filenamePatterns?: readonly string[];
}): boolean {
  const lower = filename.toLowerCase();
  return Boolean(matchers.filenames?.includes(filename)
    || matchers.extensions.some((suffix) => lower.endsWith(suffix.toLowerCase()))
    || matchers.filenamePatterns?.some((pattern) => pattern.endsWith("*") && !pattern.slice(0, -1).includes("*")
      && filename.startsWith(pattern.slice(0, -1))));
}

const markdownPreviewExtensions = new Set(["md", "markdown", "mdx"]);
const yamlPreviewExtensions = new Set(["yaml", "yml"]);

export function isMarkdownPreviewable(path: string): boolean {
  const filename = path.replaceAll("\\", "/").split("/").pop() ?? path;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return false;
  return markdownPreviewExtensions.has(filename.slice(dot + 1).toLowerCase());
}

export function isYamlPreviewable(path: string): boolean {
  const filename = path.replaceAll("\\", "/").split("/").pop() ?? path;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return false;
  return yamlPreviewExtensions.has(filename.slice(dot + 1).toLowerCase());
}

export type CodeTextPreview = "markdown" | "yaml" | "svg";

export function codeTextPreview(path: string, { markdown = true, yaml = true, svg = true } = {}): CodeTextPreview | undefined {
  if (markdown && isMarkdownPreviewable(path)) return "markdown";
  if (yaml && isYamlPreviewable(path)) return "yaml";
  if (svg && fileExtension(path) === "svg") return "svg";
  return undefined;
}

const mediaKindByExtension: Record<string, "image" | "video" | "audio" | "pdf"> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  bmp: "image", ico: "image", avif: "image", svg: "image",
  mp4: "video", m4v: "video", webm: "video", mov: "video", ogv: "video",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", flac: "audio", aac: "audio",
  pdf: "pdf",
};

export function previewableMediaKind(path: string): "image" | "video" | "audio" | "pdf" | undefined {
  const ext = fileExtension(path);
  return Object.hasOwn(mediaKindByExtension, ext) ? mediaKindByExtension[ext] : undefined;
}
