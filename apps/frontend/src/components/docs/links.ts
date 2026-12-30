import { parent, leaf } from "./session";
export function relativeLink(from: string, to: string) {
  const prefix = parent(from).split("/").filter(Boolean);
  const parts = to.split("/");
  while (prefix.length && parts.length > 1 && prefix[0] === parts[0]) {
    prefix.shift();
    parts.shift();
  }
  return (
    "../".repeat(prefix.length) +
    parts.map((p) => encodeURIComponent(p).replaceAll("(", "%28").replaceAll(")", "%29")).join("/")
  );
}
export function localPath(from: string, href: string) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    return;
  }
  if (!decoded || decoded.startsWith("/") || /[:\\\0]/.test(decoded)) return;
  const parts = parent(from).split("/").filter(Boolean);
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}
export function wikiLinks(text: string) {
  let fence = "";
  return text
    .split("\n")
    .map((line) => {
      const marker = /^\s*([~\x60]{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = "";
        return line;
      }
      if (fence) return line;
      return line.replace(
        /\x60[^\x60]*\x60|\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g,
        (original: string, ref?: string, alias?: string) => {
          if (!ref) return original;
          return (
            "[" +
            (alias ?? ref) +
            "](wiki:" +
            encodeURIComponent(ref).replaceAll(")", "%29").replaceAll("(", "%28") +
            ")"
          );
        },
      );
    })
    .join("\n");
}
export function matchesWiki(path: string, ref: string) {
  const normalize = (value: string) => value.replace(/\.(md|markdown)$/i, "").toLowerCase();
  return normalize(ref.includes("/") ? path : leaf(path)) === normalize(ref);
}
export function citations(text: string, sources: string[], target: string, lines?: (number | undefined)[]) {
  return text.replace(/\[S(\d+)\](?!\()/g, (raw: string, index: string) => {
    const source = sources[Number(index) - 1];
    const line = lines?.[Number(index) - 1];
    return source
      ? "[" + leaf(source).replace(/[[\]]/g, "") + "](" + relativeLink(target, source) + (line ? "#L" + line : "") + ")"
      : raw;
  });
}

export function documentReferences(path: string, text: string) {
  const refs: { href: string; target?: string; wiki?: string; line: number }[] = [];
  const lines = wikiLinks(text).split("\n");
  let fence = "";
  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}([\x60]{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (fence) continue;
    for (const m of line.matchAll(/\x60[^\x60]*\x60|\]\(\s*(?:<([^>]+)>|([^)\s]+))/g)) {
      const href = m[1] ?? m[2];
      if (!href) continue;
      if (href.startsWith("wiki:")) {
        try {
          const wiki = decodeURIComponent(href.slice(5)).split("#")[0];
          if (wiki) refs.push({ href, wiki, line: i + 1 });
        } catch { /* Ignore malformed URLs. */ }
      } else {
        const target = localPath(path, href.split("#")[0]);
        if (target) refs.push({ href, target, line: i + 1 });
      }
    }
  }
  return refs;
}
