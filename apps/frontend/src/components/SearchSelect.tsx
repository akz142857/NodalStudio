import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { ActionIcon } from "./ActionIcon";
import { anchorMoved, appUiScale, revealListItem } from "./popup-layout";
import { isKeyboardComposing } from "./keyboard-composition";
import { usePopupPointerFocus } from "./use-popup-pointer-focus";
import "./search-select.css";

export interface SearchChoice {
  value: string;
  label: string;
  optionLabel?: string;
  detail?: string;
  searchName?: string;
}

interface Props {
  label: string;
  hideLabel?: boolean;
  value: string;
  options: readonly SearchChoice[];
  placeholder?: string;
  searchPlaceholder?: string;
  missingLabel?: string;
  describedBy?: string;
  disabled?: boolean;
  required?: boolean;
  variant?: "database";
  labelAction?: ReactNode;
  busy?: boolean;
  loading?: boolean;
  onOpen?: () => void;
  emptyMessage?: string;
  validateSelection?: boolean;
  showSelectedDetail?: boolean;
  trailingAction?: { label: string; run: () => void };
  onChange: (value: string) => void;
}

const resultLimit = 40;
const popupHeight = 300;
const popupMinWidth = 280;
const popupGap = 6;
const viewportInset = 8;

function matchingChoices(options: readonly SearchChoice[], query: string) {
  const search = query.trim().toLowerCase();
  if (!search) return options;
  const words = search.split(/\s+/);
  return options.flatMap((option) => {
    const label = option.label.toLowerCase();
    const name = option.searchName?.toLowerCase() ?? label;
    const searchable = `${label} ${option.detail?.toLowerCase() ?? ""}`;
    if (!words.every((word) => searchable.includes(word))) return [];
    const rank = search === label || search === name ? 0
      : label.startsWith(search) || name.startsWith(search) ? 1 : 2;
    return [{ option, rank }];
  }).sort((left, right) => left.rank - right.rank).map(({ option }) => option);
}

export function SearchSelect({ label, hideLabel, value, options, placeholder, searchPlaceholder, missingLabel, describedBy, disabled, required, variant, labelAction, busy, loading, onOpen, emptyMessage, validateSelection = true, showSelectedDetail, trailingAction, onChange }: Props) {
  const { t } = useI18n();
  const id = useId();
  const listId = `${id}-options`;
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement>();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<number>();
  const open = Boolean(host && !disabled && !busy);
  const pointerInPopup = usePopupPointerFocus(open, inputRef, listRef);
  const search = open ? query : "";
  const matches = useMemo(() => matchingChoices(options, search), [options, search]);
  const selected = options.find((option) => option.value === value);
  const visible = matches.slice(0, resultLimit);
  if (variant === "database" && !search && selected && !visible.includes(selected)) {
    visible.pop();
    visible.unshift(selected);
  }
  const selectedIndex = variant === "database" ? visible.findIndex((option) => option.value === value) : 0;
  const lastIndex = visible.length - (trailingAction ? 0 : 1);
  const defaultIndex = visible.length > 0 ? (search.trim() ? 0 : Math.max(0, selectedIndex)) : -1;
  const active = Math.min(index ?? defaultIndex, lastIndex);
  const activeId = open && active >= 0 ? `${listId}-${active}` : undefined;
  const selectedLabel = selected
    ? showSelectedDetail && selected.detail ? `${selected.label} · ${selected.detail}` : selected.label
    : value ? missingLabel ?? t("business.missing", { value0: value }) : "";
  const prompt = searchPlaceholder ?? t("business.search", { value0: label.toLocaleLowerCase() });

  function expand(input: HTMLInputElement, last = false) {
    if (disabled || busy) return;
    setQuery("");
    setIndex(last ? resultLimit : undefined);
    setHost(input.closest("dialog") ?? document.body);
    onOpen?.();
  }

  function choose(option: SearchChoice) {
    setHost(undefined);
    if (option.value !== value) onChange(option.value);
  }

  function runTrailingAction() {
    setHost(undefined);
    trailingAction?.run();
  }

  useLayoutEffect(() => {
    const input = inputRef.current;
    const popup = popupRef.current;
    if (!open || !input || !popup) return;
    let anchorBounds: DOMRect;
    const update = () => {
      // The app applies UI zoom to body. Measuring the popup itself feeds its
      // rounded layout width back into the next position calculation.
      const scale = appUiScale();
      const bounds = input.getBoundingClientRect();
      anchorBounds = bounds;
      const viewportWidth = window.innerWidth / scale;
      const viewportHeight = window.innerHeight / scale;
      const top = bounds.top / scale;
      const bottom = bounds.bottom / scale;
      const width = Math.min(Math.max(bounds.width / scale, variant === "database" ? 224 : popupMinWidth), viewportWidth - 2 * viewportInset);
      popup.style.width = `${width}px`;
      popup.style.left = `${Math.max(viewportInset, Math.min(bounds.left / scale, viewportWidth - width - viewportInset))}px`;
      const above = top - viewportInset - popupGap;
      const below = viewportHeight - bottom - viewportInset - popupGap;
      // Keep the same side of the input as results are filtered or loaded.
      const upward = below < popupHeight && above > below;
      popup.style.maxHeight = `${Math.max(0, Math.min(popupHeight, upward ? above : below))}px`;
      popup.style.top = upward ? "auto" : `${bottom + popupGap}px`;
      popup.style.bottom = upward ? `${viewportHeight - top + popupGap}px` : "auto";
    };
    update();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    resize?.observe(input);
    resize?.observe(document.body);
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && event.target !== input && !popup.contains(event.target)) setHost(undefined);
    };
    const dismissOnScroll = (event: Event) => {
      if (event.target instanceof Node && popup.contains(event.target)) return;
      // A scroll into view can dispatch after the click that opens the popup.
      if (anchorMoved(input, anchorBounds)) setHost(undefined);
    };
    window.addEventListener("resize", update);
    window.addEventListener("scroll", dismissOnScroll, true);
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", dismissOnScroll, true);
      document.removeEventListener("pointerdown", dismissOutside, true);
    };
  }, [open, variant]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (open) revealListItem(list, list?.children[active]);
  }, [active, open, search]);

  return <div className="search-select" data-variant={variant}>
    {labelAction ? <div className="search-select-heading"><label htmlFor={id}>{label}</label>{labelAction}</div> : <label htmlFor={id} className={hideLabel ? "visually-hidden" : undefined}>{label}</label>}
    <div className="search-select-anchor">
      <input id={id} ref={inputRef} role="combobox" autoComplete="off" spellCheck={false}
        aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId} aria-required={required} aria-describedby={describedBy}
        aria-invalid={Boolean(validateSelection && value && !selected) || undefined} disabled={disabled}
        aria-busy={busy || undefined} aria-disabled={busy || undefined} readOnly={busy}
        placeholder={open ? prompt : placeholder ?? prompt} value={open ? query : selectedLabel}
        title={open ? undefined : selectedLabel || undefined}
        onFocus={(event) => { if (!open) expand(event.currentTarget); }}
        onClick={(event) => { if (!open) expand(event.currentTarget); }}
        onBlur={() => {
          // The native scrollbar can take focus while its thumb is dragged.
          if (!pointerInPopup.current) setHost(undefined);
        }}
        onChange={(event) => {
          if (!open) expand(event.currentTarget);
          setQuery(event.target.value);
          setIndex(undefined);
        }}
        onKeyDown={(event) => {
          if (busy || isKeyboardComposing(event.nativeEvent)) return;
          if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setHost(undefined);
          } else if (event.key === "Enter" && (open || variant === "database")) {
            event.preventDefault();
            if (!open) expand(event.currentTarget);
            else if (visible[active]) choose(visible[active]);
            else if (active === visible.length && trailingAction) runTrailingAction();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const down = event.key === "ArrowDown";
            if (!open) expand(event.currentTarget, !down);
            else setIndex(Math.max(0, Math.min(lastIndex, active + (down ? 1 : -1))));
          }
        }} />
      {variant === "database" && <ActionIcon className="search-select-leading" name={open ? "search" : "database"} />}
      {busy ? <span className="search-select-progress" aria-hidden="true" /> : <ActionIcon name={open ? "chevronUp" : "chevronDown"} />}
    </div>
    {open && host ? createPortal(<div className="search-select-popup" data-variant={variant} ref={popupRef}>
      {!visible.length ? <div className="search-select-status" role="status">
        {loading && <span className="search-select-progress" aria-hidden="true" />}{emptyMessage ?? t("searchSelect.noMatches")}
      </div> : null}
      <div id={listId} ref={listRef} role="listbox" aria-label={t("business.options", { value0: label })} aria-busy={loading || undefined}>
        {visible.map((option, position) => <button type="button" role="option" tabIndex={-1} key={option.value}
          id={`${listId}-${position}`} aria-selected={option.value === value} data-active={position === active}
          aria-label={option.optionLabel ? option.label : undefined} title={option.label}
          className="search-select-option" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(option)}>
          <span><span>{option.optionLabel ?? option.label}</span>{option.detail ? <small>{option.detail}</small> : null}</span>
          {option.value === value ? <ActionIcon name="check" /> : null}
        </button>)}
        {trailingAction && <button type="button" role="option" tabIndex={-1} id={`${listId}-${visible.length}`}
          aria-selected={false} data-active={active === visible.length} className="search-select-option search-select-action"
          onMouseDown={(event) => event.preventDefault()} onClick={runTrailingAction}>
          <span>{trailingAction.label}</span><ActionIcon name="add" />
        </button>}
      </div>
      {visible.length > 0 && matches.length > resultLimit ? <div className="search-select-status" role="status">
        {t("searchSelect.refine", { value0: resultLimit, value1: matches.length })}
      </div> : null}
    </div>, host) : null}
  </div>;
}
