import { useI18n } from "../../i18n";
import { useEffect, useId, useRef, useState } from "react";
import { queryKeys } from "./query-shortcuts";
import { ActionIcon } from "../ActionIcon";
import { focusMenuItem, handleMenuNavigation } from "../popup-layout";

const actionLabels = {
  query: "queryExecution.runQuery",
  write: "writeSql.reviewWrite",
  hint: "queryExecution.showHint",
  blocked: "queryExecution.writeBlocked",
} as const;
const actionIcons = { query: "play", write: "codeDocument", hint: "info", blocked: "lock" } as const;

interface Actions {
  action: keyof typeof actionLabels;
  executing: boolean;
  disabled: boolean;
  blockedReason?: string;
  onRun: () => void;
  onRunCurrent: () => void;
  onReview?: () => void;
  onStop: () => void;
}
function QueryExecutionItems({ action, executing, disabled, blockedReason, onRun, onRunCurrent, onReview, onStop }: Actions) {
  const { t: bt } = useI18n();
  return <>
    <button type="button" role="menuitem" disabled={disabled || executing || Boolean(blockedReason)} onClick={onRun}><span>{bt(actionLabels[action])}</span>{" "}<kbd>{queryKeys.run}</kbd></button>
    <button type="button" role="menuitem" disabled={disabled || executing} onClick={onRunCurrent}><span>{bt("business.runCurrentStatement")}</span>{" "}<kbd>{queryKeys.current}</kbd></button>
    {onReview && <button type="button" role="menuitem" disabled={disabled || executing} onClick={onReview}>{bt("writeSql.reviewSql")}</button>}
    <button type="button" role="menuitem" disabled={!executing} onClick={onStop}><span>{bt("business.stop")}</span>{" "}<kbd>{queryKeys.stop}</kbd></button>
  </>;
}
export function QueryRunControls(props: Actions) {
  const { t: bt } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const blockedReasonId = useId();
  const runDisabled = props.disabled || Boolean(props.blockedReason);
  const onReview = props.onReview;
  const runHint = bt(props.action === "write" ? "writeSql.reviewSelectionHint" : "business.runSelectionOrEditorSQLCtrlEnterAlsoSupported", { value0: queryKeys.run });
  useEffect(() => {
    if (!open) return;
    focusMenuItem(menu.current, menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? undefined);
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function perform(action: () => void) { setOpen(false); trigger.current?.focus({ preventScroll: true }); action(); }
  return <>
    <div className="query-execution-status" aria-live="polite" id={blockedReasonId}>{props.blockedReason}</div>
    <div className="query-execution-controls" role="group" aria-label={bt("business.queryExecution")} ref={root}
      aria-describedby={props.blockedReason ? blockedReasonId : undefined}
      data-executing={props.executing || undefined} data-unavailable={runDisabled && !props.executing || undefined} data-review-write={props.action === "write" || undefined}
      onBlur={(event) => { if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }} onKeyDown={(event) => {
        if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus({ preventScroll: true }); }
      }}>
      {props.executing ? <button type="button" className="query-cancel" title={bt("business.stopDetail", { value0: queryKeys.stop })} onClick={props.onStop}><ActionIcon name="stop" />{bt("business.stop")} <kbd>{queryKeys.stop}</kbd></button>
        : <button type="button" className="query-run" disabled={runDisabled} aria-haspopup={props.action === "write" ? "dialog" : undefined}
          title={props.blockedReason ?? runHint} onClick={props.onRun}>
          <ActionIcon name={actionIcons[props.action]} />{bt(actionLabels[props.action])}{props.blockedReason ? null : <> <kbd>{queryKeys.run}</kbd></>}
        </button>}
      <button ref={trigger} type="button" className="query-execution-disclosure" aria-label={bt("business.queryExecutionOptions")} aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}><ActionIcon name="chevronDown" /></button>
      {open ? <div ref={menu} id={id} role="menu" aria-label={bt("business.queryExecution")} className="query-execution-menu" onKeyDown={handleMenuNavigation}><QueryExecutionItems {...props} onRun={() => perform(props.onRun)} onRunCurrent={() => perform(props.onRunCurrent)} onReview={onReview ? () => perform(onReview) : undefined} onStop={() => perform(props.onStop)} /></div> : null}
    </div>
  </>;
}
