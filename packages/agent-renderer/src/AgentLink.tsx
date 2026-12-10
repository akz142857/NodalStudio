import { useEffect, useState, type ReactNode } from "react";
import { useAgentRendererHost } from "./host-adapter";

type ReviewLocation = { href: string; path: string; side: "L" | "R"; line: string };

function parseReviewLocation(url: URL): ReviewLocation | undefined {
  if (url.protocol !== "codex:" || url.host !== "review" || url.pathname || url.username || url.password || url.hash) return;
  const { searchParams } = url;
  const pullRequest = searchParams.get("pr");
  const path = searchParams.get("path");
  const line = searchParams.get("line");
  const side = searchParams.get("side");
  if (!pullRequest || !path || !line || !/^[1-9]\d{0,8}$/u.test(line) || (side !== "left" && side !== "right")) return;
  if (path.length > 4096 || /[\u0000-\u001f\u007f\\]/u.test(path)
    || path.split("/").some((part) => !part || part === "." || part === "..")) return;
  try {
    const pr = new URL(pullRequest);
    if (pr.origin !== "https://github.com" || pr.username || pr.password || pr.search || pr.hash
      || !/^\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(pr.pathname)) return;
    return { href: `${pr.origin}${pr.pathname.replace(/\/$/u, "")}/files`, path, side: side === "left" ? "L" : "R", line };
  } catch {
    return undefined;
  }
}

export function agentLinkTarget(raw: string, headingPrefix?: string) {
  const text = raw.trim();
  if (text.startsWith("#")) return { href: `#${headingPrefix ?? ""}${text.slice(1)}` };
  try {
    const url = new URL(text);
    const review = parseReviewLocation(url);
    if (review) return { href: review.href, icon: "diff" as const, review };
    if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") {
      return { href: url.href, icon: url.hostname === "github.com" ? "github" as const : undefined };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function reviewLineHref({ href, path, side, line }: ReviewLocation) {
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${href}#diff-${hash}${side}${line}`;
  } catch {
    return href;
  }
}

export function AgentLink({ target, onOpenExternalUrl, children }: {
  target: NonNullable<ReturnType<typeof agentLinkTarget>>;
  onOpenExternalUrl?: (url: string) => void;
  children: ReactNode;
}) {
  const { renderIcon } = useAgentRendererHost();
  const { href, icon, review } = target;
  const path = review?.path;
  const side = review?.side;
  const line = review?.line;
  const reviewKey = review ? JSON.stringify([href, path, side, line]) : undefined;
  const [resolved, setResolved] = useState<{ key: string; href: string }>();
  useEffect(() => {
    if (!reviewKey || !path || !side || !line) return;
    let active = true;
    void reviewLineHref({ href, path, side, line }).then((url) => {
      if (active) setResolved({ key: reviewKey, href: url });
    });
    return () => { active = false; };
  }, [href, line, path, reviewKey, side]);
  const destination = resolved && resolved.key === reviewKey ? resolved.href : href;
  const external = !href.startsWith("#");
  const handleOpen = onOpenExternalUrl && /^https?:\/\//iu.test(href) ? onOpenExternalUrl : undefined;
  return (
    <a
      href={destination}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
      className="agent-renderer-link"
      onClick={handleOpen ? (event) => {
        event.preventDefault();
        if (review && resolved?.key !== reviewKey) void reviewLineHref(review).then(handleOpen);
        else handleOpen(destination);
      } : undefined}
    >
      {icon && <span className="agent-renderer-link-icon" aria-hidden="true">{renderIcon(icon)}</span>}
      {children}
    </a>
  );
}
