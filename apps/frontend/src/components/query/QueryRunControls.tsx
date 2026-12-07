import { useI18n } from "../../i18n";
import { useEffect, useId, useRef, useState } from "react";
import { queryKeys } from "./query-shortcuts";
import { ActionIcon } from "../ActionIcon";
import { focusMenuItem, handleMenuNavigation } from "../popup-layout";
import { usesAppleKeyboard } from "../command-shortcuts";

const actionLabels = {
  query: "queryExecution.runQuery",
  write: "writeSql.reviewWrite",
  hint: "queryExecution.showHint",
  blocked: "queryExecution.writeBlocked",
} as const;
const actionIcons = { query: "play", write: "codeDocument", hint: "info", blocked: "lock" } as const;

interface Actions {
  action: keyof typeof actionLabels;
  runLabel?: string;
  executing: boolean;
  cancelling: boolean;
  disabled: boolean;
  blockedReason?: string;
  onRun: () => void;
  onRunCurrent: () => void;
  onExplain?: () => void;
  onReview?: () => void;
  onStop: () => void;
}
function QueryExecutionItems({ action, runLabel, executing, cancelling, disabled, blockedReason, onRun, onRunCurrent, onExplain, onReview, onStop }: Actions) {
  const { t: bt } = useI18n();
  return <>
    <button type="button" role="menuitem" disabled={disabled || executing || Boolean(blockedReason)} onClick={onRun}><span>{runLabel ?? bt(actionLabels[action])}</span>{" "}<kbd>{queryKeys.run}</kbd></button>
    <button type="button" role="menuitem" disabled={disabled || executing} onClick={onRunCurrent}><span>{bt("business.runCurrentStatement")}</span>{" "}<kbd>{queryKeys.current}</kbd></button>
    {onExplain && <button type="button" role="menuitem" disabled={disabled || executing} onClick={onExplain}><span>{bt("explainPlan.runExplain")}</span>{" "}<kbd>{queryKeys.explain}</kbd></button>}
    {onReview && <button type="button" role="menuitem" disabled={disabled || executing} onClick={onReview}>{bt("writeSql.reviewSql")}</button>}
    <button type="button" role="menuitem" disabled={!executing || cancelling} onClick={onStop}><span>{bt(cancelling ? "queryExecution.cancelling" : "business.stop")}</span>{" "}<kbd>{queryKeys.stop}</kbd></button>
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
  const onExplain = props.onExplain;
  const modifier = usesAppleKeyboard() ? "Meta" : "Control";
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
      <button type="button" className={props.executing ? "query-cancel" : "query-run"} disabled={!props.executing && runDisabled}
        aria-disabled={props.cancelling || undefined}
        aria-haspopup={!props.executing && props.action === "write" ? "dialog" : undefined}
        aria-keyshortcuts={props.executing ? `${modifier}+.` : `${modifier}+R ${modifier}+Enter`}
        title={props.executing ? bt("business.stopDetail", { value0: queryKeys.stop }) : props.blockedReason ?? runHint}
        onClick={props.executing ? () => { if (!props.cancelling) props.onStop(); } : props.onRun}>
        <ActionIcon name={props.executing ? "stop" : actionIcons[props.action]} />
        {props.executing ? bt(props.cancelling ? "queryExecution.cancelling" : "business.stop") : props.runLabel ?? bt(actionLabels[props.action])}
        {props.blockedReason || props.cancelling ? null : <> <kbd>{props.executing ? queryKeys.stop : queryKeys.run}</kbd></>}
      </button>
      <button ref={trigger} type="button" className="query-execution-disclosure" aria-label={bt("business.queryExecutionOptions")} aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}><ActionIcon name="chevronDown" /></button>
      {open ? <div ref={menu} id={id} role="menu" aria-label={bt("business.queryExecution")} className="query-execution-menu ds-menu-surface" onKeyDown={handleMenuNavigation}><QueryExecutionItems {...props} onRun={() => perform(props.onRun)} onRunCurrent={() => perform(props.onRunCurrent)} onExplain={onExplain ? () => perform(onExplain) : undefined} onReview={onReview ? () => perform(onReview) : undefined} onStop={() => perform(props.onStop)} /></div> : null}
    </div>
  </>;
}
