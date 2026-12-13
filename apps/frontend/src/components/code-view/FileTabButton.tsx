import type { ComponentProps } from "react";
import { Button } from "../../design-system/Button";
import { CodeFileIcon } from "./CodeFileIcon";
import type { DisambiguatedLabel } from "./code-review-tabs";
import "./file-tabs.css";

interface Props {
  path: string;
  title?: string;
  label: DisambiguatedLabel;
  active: boolean;
  tone?: "danger" | "warning" | "positive" | "accent";
  status?: string;
  onClick: ComponentProps<typeof Button>["onClick"];
  onDoubleClick?: ComponentProps<typeof Button>["onDoubleClick"];
}

export function FileTabButton({ path, title, label, active, tone, status, onClick, onDoubleClick }: Props) {
  return (
    <Button
      variant="ghost"
      size="small"
      title={title ?? path}
      aria-current={active ? "true" : undefined}
      aria-haspopup="menu"
      aria-keyshortcuts="Shift+F10"
      onClick={onClick}
      onDoubleClick={onDoubleClick}
    >
      <CodeFileIcon path={path} />
      <span className="code-review-tab-name">{label.basename}</span>
      {label.disambiguator && (
        <span className="code-review-tab-dir" aria-hidden="true">
          {label.disambiguator}
        </span>
      )}
      {tone && (
        <span
          className="code-review-tab-status"
          data-tone={tone}
          aria-label={status}
          aria-hidden={status ? undefined : true}
        />
      )}
    </Button>
  );
}
