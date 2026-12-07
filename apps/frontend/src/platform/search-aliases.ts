import { createContext, useContext } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useQuery } from "@tanstack/react-query";
import { normalizeSearchText } from "../graph/snapshot-search-index";
import type { SearchAliasMatch } from "../graph/schema-search";
import { invoke } from "./desktop-invoke";

export interface PersonalAlias extends SearchAliasMatch {
  recordKey: string;
  sourceDisplayName: string;
}

export interface SavePersonalAlias {
  sourceId: string;
  snapshotId: string;
  alias: string;
  tableKey: string;
  enabled: boolean;
  replaceKey?: string;
}

export interface SearchAliasesState {
  sourceId: string;
  records: readonly PersonalAlias[];
  ready?: boolean;
  failed?: boolean;
  retry?: () => void;
}

export const aliasQueryKey = (sourceId?: string) => ["personal-search-aliases", sourceId] as const;
const emptyAliases: readonly PersonalAlias[] = [];

export function usePersonalAliases(sourceId: string | undefined, active: boolean, revision?: string) {
  return useQuery({
    queryKey: [...aliasQueryKey(sourceId), revision],
    queryFn: () => invoke<PersonalAlias[]>("list_search_aliases", { sourceId }),
    enabled: active && Boolean(sourceId) && isTauri(),
    networkMode: "always",
    staleTime: 30_000,
    retry: false,
  });
}

export const SearchAliasesContext = createContext<SearchAliasesState | undefined>(undefined);

export function useAliasesStateFor(sourceId: string | undefined, active = true) {
  const aliases = useContext(SearchAliasesContext);
  if (!active || !sourceId) return { records: emptyAliases, ready: false };
  if (aliases === undefined) return { records: emptyAliases, ready: !isTauri() };
  if (aliases.sourceId !== sourceId) return { records: emptyAliases, ready: false };
  if (aliases.ready === false) return { records: emptyAliases, ready: false, failed: aliases.failed, retry: aliases.retry };
  return { records: aliases.records, ready: true };
}

export function useAliasesFor(sourceId: string | undefined, active = true) {
  return useAliasesStateFor(sourceId, active).records;
}

export function savePersonalAlias(input: SavePersonalAlias) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<PersonalAlias>("save_search_alias", { input });
}

export function deletePersonalAlias(sourceId: string, recordKey: string) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<void>("delete_search_alias", { sourceId, recordKey });
}

export function copyPersonalAliases(fromSourceId: string, toSourceId: string, snapshotId: string, recordKeys: string[]) {
  if (!isTauri()) return Promise.reject(new Error("Personal aliases require the desktop app."));
  return invoke<number>("copy_search_aliases", { input: { fromSourceId, toSourceId, snapshotId, recordKeys } });
}

const WORD_CHAR_CLASS = "[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}0-9_]";
const WORD_CHAR_RE = new RegExp(`^${WORD_CHAR_CLASS}$`, "u");
const MAX_REDACTION_PASSES = 6;

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function aliasRegex(term: string, flags: string, flexibleWhitespace = false): RegExp {
  const chars = Array.from(term);
  const first = chars[0] ?? "";
  const last = chars.at(-1) ?? "";
  const escaped = escapeRegex(term);
  const body = flexibleWhitespace ? escaped.replaceAll(" ", "\\s+") : escaped;
  const left = WORD_CHAR_RE.test(first) ? `(?<!${WORD_CHAR_CLASS})` : "";
  const right = WORD_CHAR_RE.test(last) ? `(?!${WORD_CHAR_CLASS})` : "";
  return new RegExp(`${left}${body}${right}`, flags);
}

function containsAlias(question: string, alias: string) {
  if (!alias) return false;
  return aliasRegex(alias, "u").test(question);
}

function collidesWithAlias(normalizedText: string, alias: string) {
  if (!alias) return false;
  if (containsAlias(normalizedText, alias)) return true;
  return !/^[a-z0-9_ ]+$/.test(alias) && normalizedText.includes(alias);
}

export function matchingPersonalAliases(question: string, aliases: readonly PersonalAlias[]) {
  const normalized = normalizeSearchText(question);
  if (!normalized) return [];
  return aliases.flatMap((record) => {
    if (!record.enabled) return [];
    if (containsAlias(normalized, record.normalizedAlias)) return [record];
    if (!record.normalizedAlias.startsWith(normalized)) return [];
    // Remember the exact prefix used for this turn so follow-up briefs redact it too.
    return [{ ...record, normalizedAlias: normalized }];
  });
}

export function redactPersonalAliasText(question: string, aliases: readonly PersonalAlias[], replacement: string) {
  const normalized = normalizeSearchText(question);
  if (!normalized) return question;
  const matches = aliases.filter((record) => containsAlias(normalized, record.normalizedAlias));
  const terms = new Set(matches.map((record) => record.normalizedAlias));
  if (aliases.some((record) => record.enabled && record.normalizedAlias.startsWith(normalized))) terms.add(normalized);
  if (!terms.size) return question;
  const normalizedReplacement = normalizeSearchText(replacement);
  const safeReplacement = aliases.some((record) => collidesWithAlias(normalizedReplacement, record.normalizedAlias)) ? " " : replacement;
  let result = question.normalize("NFKC");
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    result = result.replace(aliasRegex(term, "giu", true), () => safeReplacement);
  }
  for (let pass = 0; pass < MAX_REDACTION_PASSES; pass++) {
    const normalizedResult = normalizeSearchText(result);
    if (!normalizedResult) break;
    const collisions = [...new Set(
      aliases
        .map((record) => record.normalizedAlias)
        .filter((term) => collidesWithAlias(normalizedResult, term)),
    )];
    if (!collisions.length) break;
    const before = result;
    for (const term of collisions.sort((a, b) => b.length - a.length)) {
      const pattern = containsAlias(normalizedResult, term)
        ? aliasRegex(term, "giu", true)
        : new RegExp(escapeRegex(term).replaceAll(" ", "\\s+"), "giu");
      result = result.replace(pattern, () => " ");
    }
    if (result === before) break;
  }
  const finalNormalized = normalizeSearchText(result);
  const stillCollides = Boolean(finalNormalized && aliases.some((record) => collidesWithAlias(finalNormalized, record.normalizedAlias)));
  if (result.trim() && !stillCollides) return result;
  return ["[…]", "◌", "…", "◇"].find((placeholder) =>
    aliases.every((record) => !collidesWithAlias(normalizeSearchText(placeholder), record.normalizedAlias))) ?? "\uFFFD";
}
