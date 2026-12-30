import type { DocumentSelection } from "./SelectionAgent";
import type { Source } from "./sources";

export function locateSelection(text: string, selection: DocumentSelection) {
  const from = selection.range?.from ?? text.indexOf(selection.text);
  const to = from + selection.text.length;
  if (!selection.text.trim() || from < 0 || text.slice(from, to) !== selection.text ||
      (!selection.range && text.lastIndexOf(selection.text) !== from) ||
      (selection.range && selection.range.to !== to)) return;
  return { ...selection, range: { from, to }, line: text.slice(0, from).split("\n").length };
}

export function comparisonQuery(text: string) {
  const first = text.trim().split(/\r?\n/)[0].slice(0, 120);
  const phrase = first.split(/\d/)[0].trim();
  return phrase.length >= 3 ? phrase : first;
}

// Only compare one explicit measurement in an otherwise identical sentence.
// Avoid inferring meaning for dates, versions, approximations or compound ranges.
function measurement(sentence: string) {
  const value = sentence.trim().replace(/[。.!！?？]$/, "").replace(/\s+/g, " ");
  const numbers = [...value.matchAll(/\d+(?:\.\d+)?/g)];
  if (numbers.length !== 1 || /(?:约|大概|大约|\b(?:around|about|approx)\b)/i.test(value)) return;
  const [number] = numbers;
  const before = value.slice(0, number.index).trimEnd();
  const after = value.slice(number.index + number[0].length).trimStart();
  if (before.length < 4 || /[+\-~±<>≤≥]$/.test(before) ||
      !/^(?:毫秒|分钟|小时|秒|天|字节|%|(?:ms|seconds?|minutes?|hours?|days?|KB|MB|GB|TB)\b)/i.test(after)) return;
  return { before, after, number: Number(number[0]) };
}

export function numericDifference(original: string, candidate: string) {
  const a = measurement(original);
  const b = measurement(candidate);
  return !!a && !!b && a.before === b.before && a.after === b.after && a.number !== b.number;
}

export function comparisonLines(source: Source, matches: Source[], terms: string[]) {
  const candidates: { source: Source; term: string; difference: boolean }[] = [];
  for (const match of matches) {
    if (!match.range || !match.line) continue;
    let from = match.range.from;
    let line = match.line;
    for (const text of match.text.split("\n")) {
      const to = from + text.length;
      const term = terms.find(word => text.toLowerCase().includes(word));
      const overlaps = match.path === source.path && (!source.range || from < source.range.to && to > source.range.from);
      if (term && !overlaps) {
        candidates.push({
          source: { ...match, text, range: { from, to }, line, endLine: line, selection: true },
          term, difference: numericDifference(source.text, text),
        });
        if (candidates.length >= 100) return { candidates, partial: true };
      }
      from = to + 1;
      line++;
    }
  }
  return { candidates, partial: false };
}
