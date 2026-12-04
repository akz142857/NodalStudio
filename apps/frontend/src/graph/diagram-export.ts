import { resolvedTheme } from "../design-system/theme";
import { createTranslator, type Locale } from "../i18n";
import { SvgTree } from "./svg-tree";
import type { Viewport } from "@xyflow/react";
import type { DatabaseSnapshot, SchemaChangeSet } from "../platform";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
type TextStyles = Map<string, { className: string; declarations: string }>;
type Box = { x: number; y: number; width: number; height: number };

export interface DiagramExportOptions {
  root: HTMLElement;
  viewport: Viewport;
  snapshot: DatabaseSnapshot;
  changeSet?: SchemaChangeSet;
  beforeSnapshot?: DatabaseSnapshot;
  colorBlindPalette?: boolean;
  scope?: string;
  locale?: Locale;
  /** Bounded export surfaces supply expected identities before any DOM mounts. */
  tableIds?: ReadonlySet<string>;
  edgeIds?: ReadonlySet<string>;
  markerRoot?: HTMLElement;
}

export interface DiagramSvg {
  svg: string;
  /** Exact escaped UTF-8 size, already checked by the serializer. */
  byteLength?: number;
  width: number;
  height: number;
}

function element(tag: keyof SVGElementTagNameMap, attributes: Record<string, string | number> = {}) {
  const node = new SvgTree(tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, (typeof value === "number" ? String(Math.round(value * 100) / 100) : value));
  return node;
}

function text(parent: SvgTree, value: string, x: number, y: number, color: string, size = 11) {
  const node = element("text", { x, y, fill: color, "font-size": size });
  node.textContent = value;
  parent.append(node);
  return node;
}

export function diagramFileName(databaseName: string, fingerprint: string, format: "svg" | "png") {
  const name = databaseName.normalize("NFKD").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "database";
  const revision = fingerprint.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "current";
  return `${name}-diagram-${revision}.${format}`;
}

export function pngDimensions(width: number, height: number) {
  if (![width, height].every((value) => Number.isFinite(value) && value > 0)) throw new Error("The diagram has invalid dimensions.");
  const scale = Math.min(2, 8192 / width, 8192 / height, Math.sqrt(16_000_000 / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/** Native SVG text/shapes keep PNG rasterization independent of foreignObject support. */
export function captureDiagramSvg(options: DiagramExportOptions): DiagramSvg {
  const capture = createDiagramSvgCapture(options);
  capture.appendTables();
  return capture.finish();
}

/** Hold the common legend/relationships once, then collect full table cards in
 * bounded commits. Callers can return each batch to overview before continuing. */
export function createDiagramSvgCapture(options: DiagramExportOptions) {
  const { root, viewport, snapshot, changeSet, beforeSnapshot, colorBlindPalette, locale = "en" } = options;
  const t = createTranslator(locale);
  if (!Number.isFinite(viewport.zoom) || viewport.zoom <= 0) throw new Error("The diagram is not ready to export.");
  const flowBox = root.getBoundingClientRect();
  const toBox = (rect: DOMRect): Box => ({
    x: (rect.x - flowBox.x - viewport.x) / viewport.zoom,
    y: (rect.y - flowBox.y - viewport.y) / viewport.zoom,
    width: rect.width / viewport.zoom, height: rect.height / viewport.zoom,
  });
  const tables = Array.from(root.querySelectorAll<HTMLElement>(".table-node"));
  const edges = Array.from(root.querySelectorAll<SVGGElement>(".react-flow__edge")).filter((edge) => edge.querySelector("path"));
  const tableCount = options.tableIds?.size ?? tables.length;
  const streaming = options.tableIds !== undefined;
  if (!tableCount) throw new Error("There are no tables in this diagram to export.");
  const boxes = [...tables, ...edges].map((node) => toBox(node.getBoundingClientRect())).filter((box) => box.width > 0 && box.height > 0);
  if (!boxes.length && !streaming) throw new Error("The diagram is still being laid out. Try again when it is ready.");
  const partial = Boolean(changeSet && !beforeSnapshot);
  const headerHeight = changeSet ? partial ? 174 : 154 : 108;
  const theme = resolvedTheme();
  const pageStyle = getComputedStyle(document.documentElement);
  const background = !pageStyle.backgroundColor || ["rgba(0, 0, 0, 0)", "transparent"].includes(pageStyle.backgroundColor) ? theme === "light" ? "#eef0f5" : "#111318" : pageStyle.backgroundColor;
  const foreground = pageStyle.color || (theme === "light" ? "#20242c" : "#e7e9ef");
  const palette = (name: string, fallback: string) => pageStyle.getPropertyValue(`--ds-${name}`).trim() || fallback;
  const muted = palette("secondary", theme === "light" ? "#586274" : "#aab4c3");
  const scope = options.scope ?? t("business.allTables");
  const count = t(tableCount === 1 ? "business.diagramExportOneTable" : "business.diagramExportTableCount", { count: tableCount });
  const fingerprint = snapshot.fingerprint.slice(0, 12);
  const documentTitle = t("business.diagramExportTitle", { database: snapshot.database.name });
  const svg = element("svg", { xmlns: SVG_NS, "xml:lang": locale, "data-theme": theme, "font-family": pageStyle.fontFamily || "system-ui, sans-serif" });
  const title = element("title"); title.textContent = documentTitle;
  const description = element("desc");
  description.textContent = t("business.diagramExportDescription", {
    count, scope, context: t(changeSet ? "business.diagramExportComparisonContext" : "business.diagramExportSnapshotContext"),
  });
  const backgroundRect = element("rect", { fill: background });
  svg.append(title, description, backgroundRect);
  const defs = element("defs"); svg.append(defs);
  let serializedBytes = 0;
  const appendFragment = (parent: SvgTree, child: SvgTree) => {
    serializedBytes += parent.appendSerialized(child, MAX_EXPORT_BYTES - serializedBytes);
  };
  for (const markerDefs of (options.markerRoot ?? root).querySelectorAll(".react-flow__edges defs, .react-flow__marker defs")) {
    for (const child of markerDefs.children) appendFragment(defs, cloneSvg(child));
  }
  const heading = element("g"); svg.append(heading);
  text(heading, documentTitle, 20, 30, foreground, 18);
  text(heading, t("business.diagramExportSubtitle", { count, scope, fingerprint }), 20, 52, muted);
  const relationships = [
    { x: 20, label: t("business.physicalFK"), color: colorBlindPalette ? palette("relation-accessible-blue", "#0072b2") : palette("relation-physical", "#2563eb"), dash: "" },
    { x: 215, label: t("business.logicalRelationship"), color: palette("relation-logical", "#7c3aed"), dash: "8 5" },
    { x: 470, label: t("business.diagramExportInferred"), color: colorBlindPalette ? palette("relation-accessible-orange", "#d55e00") : palette("relation-inferred", "#b7791f"), dash: "6 4" },
  ];
  for (const item of relationships) {
    heading.append(element("path", { d: `M${item.x},77 h28 m-5,-3 l5,3 -5,3`, fill: "none", stroke: item.color, "stroke-width": 2, "stroke-dasharray": item.dash }));
    text(heading, item.label, item.x + 36, 81, foreground);
  }
  text(heading, t("business.diagramExportInactive"), 20, 100, muted, 10);
  if (changeSet) {
    const statuses = [
      { x: 20, width: 100, label: t("business.added"), color: colorBlindPalette ? palette("relation-accessible-blue", "#005a85") : palette("positive", "#166b33"), background: colorBlindPalette ? palette("accent-soft", "#e2f3fc") : palette("positive-soft", "#e3f5e8") },
      { x: 145, width: 110, label: t("business.modified"), color: palette("warning", "#805300"), background: palette("warning-soft", "#fff1d4") },
      { x: 280, width: 180, label: t("business.deletedBefore"), color: colorBlindPalette ? palette("relation-accessible-orange", "#994000") : palette("danger", "#a52d36"), background: colorBlindPalette ? palette("warning-soft", "#fff0e4") : palette("danger-soft", "#ffe8eb") },
    ];
    for (const status of statuses) {
      heading.append(element("rect", { x: status.x, y: 110, width: status.width, height: 19, rx: 3, fill: status.background }));
      text(heading, status.label, status.x + 6, 124, status.color, 12);
    }
    text(heading, t("business.unmarkedUnchanged"), 480, 123, muted);
    text(heading, t("business.diagramExportComparison", { before: beforeSnapshot?.fingerprint.slice(0, 12) ?? t("business.unavailable").toLocaleLowerCase(locale), after: fingerprint }), 20, 145, foreground);
    if (partial) text(heading, t("business.diagramExportPartial"), 20, 166, muted);
  }
  const content = element("g"); svg.append(content);
  const capturedEdges = new Set<string>();
  const appendEdges = (batch: Element[] = Array.from(root.querySelectorAll(".react-flow__edge")).filter((edge) => edge.querySelector("path"))) => {
    for (const edge of batch) {
      const id = edge.getAttribute("data-id") ?? "";
      if (options.edgeIds && (!options.edgeIds.has(id) || capturedEdges.has(id))) throw new Error("The diagram relationships changed during export. Try again.");
      if (streaming) boxes.push(toBox(edge.getBoundingClientRect()));
      appendFragment(content, cloneSvg(edge)); capturedEdges.add(id);
    }
  };
  if (!streaming) appendEdges(edges);
  let clipIndex = 0;
  const textStyles: TextStyles = new Map();
  // WebKit registers live Ranges with the document. Creating one per text run
  // makes every later batch removal walk thousands of range boundaries until
  // GC happens. A single synchronous measurement cursor has bounded cost.
  const textRange = document.createRange();
  const renderHtml = (source: HTMLElement, parent: SvgTree) => {
    if (source.closest(".table-node-actions")) return;
    const style = getComputedStyle(source);
    if (style.display === "none" || style.visibility === "hidden") return;
    const box = toBox(source.getBoundingClientRect());
    if (!box.width || !box.height) return;
    const group = element("g"); parent.append(group);
    if (source.classList.contains("table-node")) group.setAttribute("data-table-id", source.closest(".react-flow__node")?.getAttribute("data-id") ?? "");
    if (source.dataset.columnName) group.setAttribute("data-column-name", source.dataset.columnName);
    const radius = parseFloat(style.borderTopLeftRadius) || 0;
    const clips = [style.overflow, style.overflowX, style.overflowY].some((value) => value === "hidden" || value === "clip");
    // A CSS overflow rule does not need an SVG clip when all content fits.
    // Keep the conservative path when the environment cannot measure client size.
    if (clips && (!source.clientWidth || !source.clientHeight || source.scrollWidth > source.clientWidth || source.scrollHeight > source.clientHeight)) {
      const id = `diagram-clip-${clipIndex++}`;
      const clip = element("clipPath", { id }); clip.append(element("rect", { ...box, rx: radius })); appendFragment(defs, clip);
      group.setAttribute("clip-path", `url(#${id})`);
    }
    if (style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.backgroundColor !== "transparent") group.append(element("rect", { ...box, rx: radius, fill: style.backgroundColor }));
    drawBorders(group, box, style, radius);
    if (source.classList.contains("table-node") && source.dataset.domain === "true") {
      group.append(element("rect", { x: box.x, y: box.y, width: 4, height: box.height, fill: style.getPropertyValue("--domain-color") || "transparent" }));
    }
    if (style.boxShadow.includes("inset")) {
      const color = style.boxShadow.match(/rgba?\([^)]+\)|#[\da-f]+/i)?.[0];
      if (color) group.append(element("rect", { x: box.x, y: box.y, width: 3, height: box.height, fill: color }));
    }
    for (const child of source.childNodes) {
      if (child instanceof HTMLElement) renderHtml(child, group);
      else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) drawText(child as Text, group, style, toBox, textStyles, textRange);
    }
  };
  const expected = new Set<string | HTMLElement>(options.tableIds ?? tables);
  const captured = new Set<string | HTMLElement>();
  return {
    appendEdges,
    appendTables(batch: HTMLElement[] = tables) {
      for (const table of batch) {
        const identity = streaming ? table.closest(".react-flow__node")?.getAttribute("data-id") ?? "" : table;
        if (!expected.has(identity) || captured.has(identity)) throw new Error("The diagram changed during export. Try again.");
        if (table.dataset.overview === "true") throw new Error("Table details are not ready to export.");
        if (streaming) boxes.push(toBox(table.getBoundingClientRect()));
        const fragment = element("g");
        renderHtml(table, fragment);
        appendFragment(content, fragment);
        captured.add(identity);
      }
    },
    finish(): DiagramSvg {
      if (captured.size !== expected.size) throw new Error("Some tables were not captured. Try exporting again.");
      if (options.edgeIds && capturedEdges.size !== options.edgeIds.size) throw new Error("Some relationships were not captured. Try exporting again.");
      const validBoxes = boxes.filter((box) => box.width > 0 && box.height > 0);
      if (!validBoxes.length) throw new Error("The diagram is still being laid out. Try again when it is ready.");
      const left = Math.min(...validBoxes.map((box) => box.x)), top = Math.min(...validBoxes.map((box) => box.y));
      const right = Math.max(...validBoxes.map((box) => box.x + box.width)), bottom = Math.max(...validBoxes.map((box) => box.y + box.height));
      const width = Math.ceil(Math.max(920, right - left + 64)), height = Math.ceil(bottom - top + headerHeight + 64);
      svg.setAttribute("width", String(width)); svg.setAttribute("height", String(height)); svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      backgroundRect.setAttribute("width", String(width)); backgroundRect.setAttribute("height", String(height));
      content.setAttribute("transform", `translate(${Math.round((32 - left) * 100) / 100} ${Math.round((headerHeight + 32 - top) * 100) / 100})`);
      const stylesheet = element("style");
      stylesheet.textContent = [...textStyles.values()].map(({ declarations, className }) => `.${className}{${declarations}}`).join("\n");
      defs.append(stylesheet);
      const payload = svg.serializeWithSize(MAX_EXPORT_BYTES);
      return { svg: payload.xml, byteLength: payload.bytes, width, height };
    },
  };
}

function drawBorders(parent: SvgTree, box: Box, style: CSSStyleDeclaration, radius: number) {
  const sides = ["Top", "Right", "Bottom", "Left"] as const;
  if (sides.every((side) => style[`border${side}Width`] === style.borderTopWidth && style[`border${side}Style`] === style.borderTopStyle && style[`border${side}Color`] === style.borderTopColor)) {
    const strokeWidth = parseFloat(style.borderTopWidth);
    if (strokeWidth && style.borderTopStyle !== "none") parent.append(element("rect", { x: box.x + strokeWidth / 2, y: box.y + strokeWidth / 2, width: box.width - strokeWidth, height: box.height - strokeWidth, rx: radius, fill: "none", stroke: style.borderTopColor, "stroke-width": strokeWidth, "stroke-dasharray": style.borderTopStyle === "dashed" ? "5 4" : "" }));
    return;
  }
  const coordinates = [
    [box.x, box.y, box.x + box.width, box.y], [box.x + box.width, box.y, box.x + box.width, box.y + box.height],
    [box.x, box.y + box.height, box.x + box.width, box.y + box.height], [box.x, box.y, box.x, box.y + box.height],
  ];
  sides.forEach((side, index) => {
    const strokeWidth = parseFloat(style[`border${side}Width`]);
    if (!strokeWidth || style[`border${side}Style`] === "none") return;
    const [x1, y1, x2, y2] = coordinates[index];
    parent.append(element("line", { x1, y1, x2, y2, stroke: style[`border${side}Color`], "stroke-width": strokeWidth, "stroke-dasharray": style[`border${side}Style`] === "dashed" ? "5 4" : "" }));
  });
}

function drawText(source: Text, parent: SvgTree, style: CSSStyleDeclaration, toBox: (rect: DOMRect) => Box, styles: TextStyles, range: Range) {
  range.selectNodeContents(source);
  const rects = Array.from(range.getClientRects());
  const runs: { value: string; box: Box }[] = [];
  if (rects.length <= 1) runs.push({ value: source.data, box: toBox(range.getBoundingClientRect()) });
  else {
    for (let index = 0; index < source.length; index++) {
      range.setStart(source, index); range.setEnd(source, index + 1);
      const box = toBox(range.getBoundingClientRect());
      if (!box.width || !box.height) continue;
      const last = runs.at(-1);
      if (last && Math.abs(last.box.y - box.y) < 1) last.value += source.data[index];
      else runs.push({ value: source.data[index], box });
    }
  }
  for (const run of runs) {
    if (!run.box.height) continue;
    const value = style.textTransform === "uppercase" ? run.value.toUpperCase() : style.textTransform === "lowercase" ? run.value.toLowerCase() : style.textTransform === "capitalize" ? run.value.replace(/\b\w/g, (letter) => letter.toUpperCase()) : run.value;
    const properties = ["color", "font-size", "font-family", "font-weight", "font-style", "text-decoration-line"];
    const values = properties.map((property) => style.getPropertyValue(property));
    const key = JSON.stringify(values);
    let cached = styles.get(key);
    if (!cached) {
      const declaration = document.createElement("span").style;
      properties.forEach((property, index) => {
        if (values[index]) declaration.setProperty(property === "color" ? "fill" : property === "text-decoration-line" ? "text-decoration" : property, values[index]);
      });
      cached = { className: `diagram-text-${styles.size}`, declarations: declaration.cssText };
      styles.set(key, cached);
    }
    const className = cached.className;
    const node = element("text", { x: run.box.x, y: run.box.y + run.box.height * 0.8, class: className });
    node.textContent = value; parent.append(node);
  }
}

function cloneSvg(source: Element): SvgTree {
  const clone = new SvgTree(source.localName);
  for (const attribute of source.attributes) if (attribute.name !== "style") clone.setAttribute(attribute.name, attribute.value);
  if (source instanceof SVGElement) for (const name of Array.from(source.style)) clone.style.setProperty(name, source.style.getPropertyValue(name), source.style.getPropertyPriority(name));
  const style = getComputedStyle(source);
  for (const property of ["fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "opacity", "fill-opacity", "stroke-opacity", "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline", "marker-start", "marker-end"]) {
    // React Flow marker IDs can contain CSS color variables (and parentheses).
    const value = style.getPropertyValue(property).replace(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/g, (_match, doubleQuoted: string, singleQuoted: string, unquoted: string) => {
      const url = doubleQuoted ?? singleQuoted ?? unquoted;
      const fragment = url.indexOf("#");
      return fragment === -1 ? "none" : `url("${url.slice(fragment)}")`;
    });
    if (value) clone.style.setProperty(property, value);
  }
  for (const child of source.childNodes) {
    if (child instanceof Element && !child.classList.contains("react-flow__edge-interaction")) clone.append(cloneSvg(child));
    else if (child.nodeType === Node.TEXT_NODE) clone.append(child.textContent ?? "");
  }
  return clone;
}

export async function diagramPng(document: DiagramSvg): Promise<{ blob: Blob; width: number; height: number }> {
  const dimensions = pngDimensions(document.width, document.height);
  const canvas = window.document.createElement("canvas");
  canvas.width = dimensions.width; canvas.height = dimensions.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG export is unavailable in this browser. Try SVG.");
  const reader = new FileReader();
  const rasterSvg = new DOMParser().parseFromString(document.svg, "image/svg+xml").documentElement;
  rasterSvg.setAttribute("width", String(dimensions.width));
  rasterSvg.setAttribute("height", String(dimensions.height));
  const dataUrl = await new Promise<string>((resolve, reject) => {
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Unable to prepare the diagram image."));
    reader.onerror = () => reject(new Error("Unable to prepare the diagram image."));
    reader.readAsDataURL(new Blob([new XMLSerializer().serializeToString(rasterSvg)], { type: "image/svg+xml;charset=utf-8" }));
  });
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Unable to render PNG. Try SVG."));
    image.src = dataUrl;
  });
  context.drawImage(image, 0, 0, dimensions.width, dimensions.height);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Unable to encode PNG. Try SVG.")), "image/png"));
  if (blob.size > MAX_EXPORT_BYTES) throw new Error("The PNG exceeds 32 MB. Export a smaller filtered view.");
  canvas.width = 0; canvas.height = 0;
  return { blob, ...dimensions };
}
