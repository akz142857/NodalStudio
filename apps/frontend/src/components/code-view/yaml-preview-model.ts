import { YAMLException, loadAll } from "js-yaml";

export interface YamlParseError {
  message: string;
  reason?: string;
  line?: number;
  column?: number;
  snippet?: string;
}

export interface YamlDocumentEntry {
  index: number;
  label?: string;
  value: unknown;
  nodeCount: number;
  maxDepth: number;
}

export interface YamlPreviewStats {
  documentCount: number;
  nodeCount: number;
  maxDepth: number;
}

export type OpenApiHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD" | "TRACE";

export interface OpenApiServer {
  url: string;
  description?: string;
}

export interface OpenApiSecurityScheme {
  name: string;
  type: string;
  scheme?: string;
  bearerFormat?: string;
  in?: string;
  parameterName?: string;
  description?: string;
}

export interface OpenApiSchemaView {
  typeLabel: string;
  refName?: string;
  circular?: boolean;
  nullable?: boolean;
  format?: string;
  description?: string;
  defaultValue?: unknown;
  example?: unknown;
  enumValues?: unknown[];
  deprecated?: boolean;
  readOnly?: boolean;
  writeOnly?: boolean;
  constraints: string[];
  requiredSet: ReadonlySet<string>;
  properties?: { name: string; required: boolean; schema: OpenApiSchemaView }[];
  additionalProperties?: boolean | OpenApiSchemaView;
  items?: OpenApiSchemaView;
  composition?: {
    kind: "allOf" | "oneOf" | "anyOf";
    schemas: OpenApiSchemaView[];
  };
}

export interface OpenApiParameter {
  name: string;
  in: string;
  required: boolean;
  deprecated: boolean;
  description?: string;
  schema?: OpenApiSchemaView;
  example?: unknown;
}

export interface OpenApiMediaContent {
  mediaType: string;
  schema?: OpenApiSchemaView;
  example?: unknown;
}

export interface OpenApiRequestBody {
  required: boolean;
  description?: string;
  contents: OpenApiMediaContent[];
}

export interface OpenApiResponse {
  statusCode: string;
  description?: string;
  contents: OpenApiMediaContent[];
}

export interface OpenApiEndpoint {
  id: string;
  method: OpenApiHttpMethod;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags: string[];
  deprecated: boolean;
  security: string[][];
  parameters: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses: OpenApiResponse[];
}

export interface OpenApiTagGroup {
  name: string;
  untagged: boolean;
  description?: string;
  endpoints: OpenApiEndpoint[];
}

export interface OpenApiNamedSchema {
  id: string;
  name: string;
  schema: OpenApiSchemaView;
}

export interface OpenApiSpec {
  format: "openapi3" | "swagger2";
  specVersion: string;
  title: string;
  version?: string;
  summary?: string;
  description?: string;
  termsOfService?: string;
  contact?: { name?: string; url?: string; email?: string };
  license?: { name?: string; url?: string };
  externalDocs?: { description?: string; url?: string };
  servers: OpenApiServer[];
  securitySchemes: OpenApiSecurityScheme[];
  endpoints: OpenApiEndpoint[];
  tagGroups: OpenApiTagGroup[];
  schemas: OpenApiNamedSchema[];
  methods: OpenApiHttpMethod[];
}

export type YamlParseResult =
  | {
    ok: true;
    documents: YamlDocumentEntry[];
    openApi?: OpenApiSpec;
    stats: YamlPreviewStats;
  }
  | {
    ok: false;
    error: YamlParseError;
  };

export interface YamlArrayTable {
  columns: string[];
  rows: Record<string, unknown>[];
}

const HTTP_METHODS: readonly Lowercase<OpenApiHttpMethod>[] = [
  "get", "post", "put", "patch", "delete", "options", "head", "trace",
];

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof RegExp || value instanceof Uint8Array) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isYamlScalar(value: unknown): boolean {
  return value === null
    || value === undefined
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
    || value instanceof Date
    || value instanceof RegExp
    || value instanceof Uint8Array;
}

export function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return ".nan";
    if (value === Infinity) return ".inf";
    if (value === -Infinity) return "-.inf";
    return String(value);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return String(value);
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (value instanceof Uint8Array) {
    return `<binary ${value.byteLength} B>`;
  }
  if (value instanceof RegExp) return value.toString();
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
}

export function extractArrayTable(items: readonly unknown[]): YamlArrayTable | undefined {
  if (items.length < 2 || items.length > 200) return undefined;
  const columns: string[] = [];
  const columnSet = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!isPlainObject(item)) return undefined;
    const entries = Object.entries(item);
    if (entries.length === 0) return undefined;
    for (const [key, val] of entries) {
      if (!isYamlScalar(val)) return undefined;
      if (typeof val === "string" && (val.includes("\n") || val.length > 120)) return undefined;
      if (!columnSet.has(key)) {
        columnSet.add(key);
        columns.push(key);
        if (columns.length > 8) return undefined;
      }
    }
    rows.push(item);
  }
  return columns.length > 0 ? { columns, rows } : undefined;
}

function measureValue(value: unknown, depth: number, seen: WeakSet<object>): { nodeCount: number; maxDepth: number } {
  if (isYamlScalar(value)) return { nodeCount: 1, maxDepth: depth };
  if (typeof value !== "object" || value === null) return { nodeCount: 1, maxDepth: depth };
  if (seen.has(value)) return { nodeCount: 1, maxDepth: depth };
  seen.add(value);
  let nodeCount = 1;
  let maxDepth = depth;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    const childStats = measureValue(child, depth + 1, seen);
    nodeCount += childStats.nodeCount;
    if (childStats.maxDepth > maxDepth) maxDepth = childStats.maxDepth;
  }
  seen.delete(value);
  return { nodeCount, maxDepth };
}

function inferDocumentLabel(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const kind = typeof value.kind === "string" ? value.kind.trim() : "";
  const metadata = isPlainObject(value.metadata) ? value.metadata : undefined;
  const metaName = metadata && typeof metadata.name === "string" ? metadata.name.trim() : "";
  if (kind && metaName) return `${kind} / ${metaName}`;
  if (kind) return kind;
  const info = isPlainObject(value.info) ? value.info : undefined;
  if (info && typeof info.title === "string" && info.title.trim()) return info.title.trim();
  if (typeof value.name === "string" && value.name.trim()) return value.name.trim();
  return undefined;
}

function hasYamlContent(text: string): boolean {
  for (const rawLine of text.split(/\r\n?|\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed === "---" || trimmed === "...") continue;
    return true;
  }
  return false;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asScalarText(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return asTrimmedString(value);
}

function decodePointerSegment(segment: string): string {
  let decoded = segment;
  if (decoded.includes("%")) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep original segment when percent-encoding is malformed.
    }
  }
  return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveJsonPointer(root: Record<string, unknown>, ref: string): { target: unknown; refName: string } | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref.slice(2).split("/").map(decodePointerSegment);
  let current: unknown = root;
  for (const segment of segments) {
    if (UNSAFE_KEYS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else if (isPlainObject(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return { target: current, refName: segments[segments.length - 1] ?? ref };
}

function resolveObjectRef(
  root: Record<string, unknown>,
  value: unknown,
  seenRefs: Set<string> = new Set(),
): { object: Record<string, unknown>; refName?: string } | undefined {
  if (!isPlainObject(value)) return undefined;
  const ref = asTrimmedString(value.$ref);
  if (!ref) return { object: value };
  if (seenRefs.has(ref)) return undefined;
  const resolved = resolveJsonPointer(root, ref);
  if (!resolved || !isPlainObject(resolved.target)) return { object: value, refName: ref.split("/").pop() };
  const nextSeen = new Set(seenRefs);
  nextSeen.add(ref);
  const nested = resolveObjectRef(root, resolved.target, nextSeen);
  const base = nested?.object ?? resolved.target;
  // OpenAPI 3.1 allows sibling summary/description next to $ref
  const merged = Object.keys(value).length > 1 ? { ...base, ...value, $ref: undefined } : base;
  return { object: merged, refName: nested?.refName ?? resolved.refName };
}

function schemaIdForName(name: string): string {
  return `openapi-schema-${encodeURIComponent(name)}`;
}

function extractConstraints(schema: Record<string, unknown>): string[] {
  const constraints: string[] = [];
  if (typeof schema.minimum === "number") {
    constraints.push(schema.exclusiveMinimum === true ? `> ${schema.minimum}` : `≥ ${schema.minimum}`);
  } else if (typeof schema.exclusiveMinimum === "number") {
    constraints.push(`> ${schema.exclusiveMinimum}`);
  }
  if (typeof schema.maximum === "number") {
    constraints.push(schema.exclusiveMaximum === true ? `< ${schema.maximum}` : `≤ ${schema.maximum}`);
  } else if (typeof schema.exclusiveMaximum === "number") {
    constraints.push(`< ${schema.exclusiveMaximum}`);
  }
  if (typeof schema.minLength === "number") constraints.push(`minLength: ${schema.minLength}`);
  if (typeof schema.maxLength === "number") constraints.push(`maxLength: ${schema.maxLength}`);
  if (typeof schema.minItems === "number") constraints.push(`minItems: ${schema.minItems}`);
  if (typeof schema.maxItems === "number") constraints.push(`maxItems: ${schema.maxItems}`);
  if (schema.uniqueItems === true) constraints.push("uniqueItems");
  if (typeof schema.pattern === "string" && schema.pattern) constraints.push(`/${schema.pattern}/`);
  return constraints;
}

function normalizeSchema(
  root: Record<string, unknown>,
  raw: unknown,
  activeRefs: ReadonlySet<string> = new Set(),
  depth = 0,
): OpenApiSchemaView {
  if (!isPlainObject(raw)) {
    return { typeLabel: "any", constraints: [], requiredSet: new Set() };
  }
  const ref = asTrimmedString(raw.$ref);
  if (ref) {
    const refName = ref.startsWith("#/")
      ? decodePointerSegment(ref.slice(2).split("/").pop() ?? ref)
      : ref;
    if (activeRefs.has(ref) || depth > 10) {
      return {
        typeLabel: refName,
        refName,
        circular: activeRefs.has(ref),
        description: asString(raw.description),
        constraints: [],
        requiredSet: new Set(),
      };
    }
    const resolved = resolveJsonPointer(root, ref);
    if (resolved && isPlainObject(resolved.target)) {
      const nextRefs = new Set(activeRefs);
      nextRefs.add(ref);
      const inner = normalizeSchema(root, resolved.target, nextRefs, depth + 1);
      return {
        ...inner,
        refName: resolved.refName,
        description: asString(raw.description) ?? inner.description,
        nullable: raw.nullable === true || inner.nullable,
      };
    }
    return {
      typeLabel: refName,
      refName,
      description: asString(raw.description),
      constraints: [],
      requiredSet: new Set(),
    };
  }

  let nullable = raw.nullable === true;
  let typeLabel = "";
  if (typeof raw.type === "string") {
    typeLabel = raw.type;
  } else if (Array.isArray(raw.type)) {
    const parts = raw.type.filter((item): item is string => typeof item === "string");
    if (parts.includes("null")) nullable = true;
    const nonNull = parts.filter((item) => item !== "null");
    typeLabel = nonNull.join(" | ") || "null";
  }

  const format = asTrimmedString(raw.format);
  const requiredSet = new Set(
    Array.isArray(raw.required) ? raw.required.filter((item): item is string => typeof item === "string") : [],
  );

  let properties: { name: string; required: boolean; schema: OpenApiSchemaView }[] | undefined;
  if (isPlainObject(raw.properties)) {
    properties = Object.entries(raw.properties).map(([propName, propSchema]) => ({
      name: propName,
      required: requiredSet.has(propName),
      schema: normalizeSchema(root, propSchema, activeRefs, depth + 1),
    }));
    if (!typeLabel) typeLabel = "object";
  }

  let items: OpenApiSchemaView | undefined;
  if (raw.items !== undefined) {
    items = normalizeSchema(root, raw.items, activeRefs, depth + 1);
    if (!typeLabel) typeLabel = "array";
  }

  let additionalProperties: boolean | OpenApiSchemaView | undefined;
  if (typeof raw.additionalProperties === "boolean") {
    additionalProperties = raw.additionalProperties;
  } else if (isPlainObject(raw.additionalProperties)) {
    additionalProperties = normalizeSchema(root, raw.additionalProperties, activeRefs, depth + 1);
    if (!typeLabel) typeLabel = "object";
  }

  let composition: OpenApiSchemaView["composition"];
  for (const kind of ["allOf", "oneOf", "anyOf"] as const) {
    if (Array.isArray(raw[kind]) && raw[kind].length > 0) {
      composition = {
        kind,
        schemas: raw[kind].map((sub) => normalizeSchema(root, sub, activeRefs, depth + 1)),
      };
      if (!typeLabel) typeLabel = kind;
      break;
    }
  }

  if (typeLabel === "array" && items) {
    const itemLabel = items.refName ?? items.typeLabel;
    typeLabel = `${itemLabel}[]`;
  } else if (!typeLabel) {
    typeLabel = Array.isArray(raw.enum) ? "enum" : "any";
  }

  return {
    typeLabel,
    nullable,
    format,
    description: asString(raw.description),
    defaultValue: raw.default,
    example: raw.example,
    enumValues: Array.isArray(raw.enum) ? raw.enum : raw.const !== undefined ? [raw.const] : undefined,
    deprecated: raw.deprecated === true,
    readOnly: raw.readOnly === true,
    writeOnly: raw.writeOnly === true,
    constraints: extractConstraints(raw),
    requiredSet,
    properties,
    additionalProperties,
    items,
    composition,
  };
}

function extractMediaContents(root: Record<string, unknown>, contentObj: unknown): OpenApiMediaContent[] {
  if (!isPlainObject(contentObj)) return [];
  return Object.entries(contentObj).map(([mediaType, rawMedia]) => {
    const media = isPlainObject(rawMedia) ? rawMedia : {};
    let example = media.example;
    if (example === undefined && isPlainObject(media.examples)) {
      const firstExample = Object.values(media.examples)[0];
      const resolvedExample = resolveObjectRef(root, firstExample)?.object;
      if (resolvedExample && resolvedExample.value !== undefined) {
        example = resolvedExample.value;
      }
    }
    return {
      mediaType,
      schema: media.schema !== undefined ? normalizeSchema(root, media.schema) : undefined,
      example,
    };
  });
}

function normalizeParameter(
  root: Record<string, unknown>,
  rawParam: unknown,
  format: "openapi3" | "swagger2",
): { parameter?: OpenApiParameter; swaggerBody?: OpenApiRequestBody } {
  const resolved = resolveObjectRef(root, rawParam)?.object;
  if (!resolved) return {};
  const name = asTrimmedString(resolved.name);
  const location = asTrimmedString(resolved.in) ?? "query";
  if (!name) return {};

  if (format === "swagger2" && location === "body") {
    const schema = resolved.schema !== undefined ? normalizeSchema(root, resolved.schema) : undefined;
    return {
      swaggerBody: {
        required: resolved.required === true,
        description: asString(resolved.description),
        contents: [{ mediaType: "application/json", schema }],
      },
    };
  }

  let schema: OpenApiSchemaView | undefined;
  if (resolved.schema !== undefined) {
    schema = normalizeSchema(root, resolved.schema);
  } else if (format === "swagger2") {
    // Swagger 2.0 puts type/format/enum/default directly on parameter
    schema = normalizeSchema(root, resolved);
  }

  return {
    parameter: {
      name,
      in: location,
      required: resolved.required === true || location === "path",
      deprecated: resolved.deprecated === true,
      description: asString(resolved.description),
      schema,
      example: resolved.example,
    },
  };
}

function normalizeSecurity(rawSecurity: unknown): string[][] {
  if (!Array.isArray(rawSecurity)) return [];
  return rawSecurity
    .filter(isPlainObject)
    .map((entry) => Object.keys(entry))
    .filter((keys) => keys.length > 0);
}

function extractOpenApiSpec(doc: unknown): OpenApiSpec | undefined {
  if (!isPlainObject(doc)) return undefined;
  const openApiVersion = asScalarText(doc.openapi);
  const swaggerVersion = asScalarText(doc.swagger);
  let format: "openapi3" | "swagger2";
  let specVersion: string;
  if (openApiVersion && /^3\.\d+/.test(openApiVersion)) {
    format = "openapi3";
    specVersion = openApiVersion;
  } else if (swaggerVersion && (/^2\.\d+/.test(swaggerVersion) || (swaggerVersion === "2" && (isPlainObject(doc.info) || isPlainObject(doc.paths))))) {
    format = "swagger2";
    specVersion = swaggerVersion === "2" ? "2.0" : swaggerVersion;
  } else {
    return undefined;
  }

  const info = isPlainObject(doc.info) ? doc.info : {};
  const contactObj = isPlainObject(info.contact) ? info.contact : undefined;
  const licenseObj = isPlainObject(info.license) ? info.license : undefined;
  const externalDocsObj = isPlainObject(doc.externalDocs) ? doc.externalDocs : undefined;

  const servers: OpenApiServer[] = [];
  if (format === "openapi3" && Array.isArray(doc.servers)) {
    for (const rawServer of doc.servers) {
      if (!isPlainObject(rawServer)) continue;
      const url = asTrimmedString(rawServer.url);
      if (url) {
        servers.push({ url, description: asString(rawServer.description) });
      }
    }
  } else if (format === "swagger2") {
    const host = asTrimmedString(doc.host);
    const basePath = asTrimmedString(doc.basePath) ?? "";
    const schemes = Array.isArray(doc.schemes)
      ? doc.schemes.filter((s): s is string => typeof s === "string" && s.length > 0)
      : [];
    if (host) {
      const scheme = schemes[0] ?? "https";
      servers.push({ url: `${scheme}://${host}${basePath}` });
    } else if (basePath) {
      servers.push({ url: basePath });
    }
  }

  const components = isPlainObject(doc.components) ? doc.components : undefined;
  const rawSchemes = format === "openapi3"
    ? (components && isPlainObject(components.securitySchemes) ? components.securitySchemes : undefined)
    : (isPlainObject(doc.securityDefinitions) ? doc.securityDefinitions : undefined);
  const securitySchemes: OpenApiSecurityScheme[] = rawSchemes
    ? Object.entries(rawSchemes).flatMap(([schemeName, rawScheme]) => {
      const resolved = resolveObjectRef(doc, rawScheme)?.object;
      if (!resolved) return [];
      return [{
        name: schemeName,
        type: asTrimmedString(resolved.type) ?? "unknown",
        scheme: asTrimmedString(resolved.scheme),
        bearerFormat: asTrimmedString(resolved.bearerFormat),
        in: asTrimmedString(resolved.in),
        parameterName: asTrimmedString(resolved.name),
        description: asString(resolved.description),
      }];
    })
    : [];

  const rootSecurity = normalizeSecurity(doc.security);
  const endpoints: OpenApiEndpoint[] = [];
  const methodSet = new Set<OpenApiHttpMethod>();

  const defaultProduces = Array.isArray(doc.produces)
    ? doc.produces.filter((p): p is string => typeof p === "string" && p.length > 0)
    : ["application/json"];

  if (isPlainObject(doc.paths)) {
    let endpointCounter = 0;
    for (const [pathKey, rawPathItem] of Object.entries(doc.paths)) {
      const pathItem = resolveObjectRef(doc, rawPathItem)?.object;
      if (!pathItem) continue;
      const pathParamsRaw: unknown[] = Array.isArray(pathItem.parameters) ? (pathItem.parameters as unknown[]) : [];

      for (const methodKey of HTTP_METHODS) {
        const rawOperation = pathItem[methodKey];
        if (!isPlainObject(rawOperation)) continue;

        const method = methodKey.toUpperCase() as OpenApiHttpMethod;
        methodSet.add(method);

        const paramMap = new Map<string, OpenApiParameter>();
        let swaggerBody: OpenApiRequestBody | undefined;
        const opParamsRaw: unknown[] = Array.isArray(rawOperation.parameters) ? (rawOperation.parameters as unknown[]) : [];
        for (const rawParam of [...pathParamsRaw, ...opParamsRaw]) {
          const normalized = normalizeParameter(doc, rawParam, format);
          if (normalized.swaggerBody) {
            swaggerBody = normalized.swaggerBody;
          } else if (normalized.parameter) {
            paramMap.set(`${normalized.parameter.in}:${normalized.parameter.name}`, normalized.parameter);
          }
        }

        let requestBody = swaggerBody;
        if (format === "openapi3" && rawOperation.requestBody !== undefined) {
          const resolvedBody = resolveObjectRef(doc, rawOperation.requestBody)?.object;
          if (resolvedBody) {
            requestBody = {
              required: resolvedBody.required === true,
              description: asString(resolvedBody.description),
              contents: extractMediaContents(doc, resolvedBody.content),
            };
          }
        }

        const responses: OpenApiResponse[] = [];
        if (isPlainObject(rawOperation.responses)) {
          const opProduces = Array.isArray(rawOperation.produces)
            ? rawOperation.produces.filter((p): p is string => typeof p === "string" && p.length > 0)
            : defaultProduces;
          for (const [statusCode, rawResponse] of Object.entries(rawOperation.responses)) {
            const resolvedResp = resolveObjectRef(doc, rawResponse)?.object;
            if (!resolvedResp) continue;
            const contents = format === "openapi3"
              ? extractMediaContents(doc, resolvedResp.content)
              : resolvedResp.schema !== undefined
                ? [{
                  mediaType: opProduces[0] ?? "application/json",
                  schema: normalizeSchema(doc, resolvedResp.schema),
                  example: isPlainObject(resolvedResp.examples) ? Object.values(resolvedResp.examples)[0] : undefined,
                }]
                : [];
            responses.push({
              statusCode,
              description: asString(resolvedResp.description),
              contents,
            });
          }
        }

        const tags = Array.isArray(rawOperation.tags)
          ? rawOperation.tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
          : [];

        const opSecurity = rawOperation.security !== undefined
          ? normalizeSecurity(rawOperation.security)
          : rootSecurity;

        endpoints.push({
          id: `openapi-op-${endpointCounter}`,
          method,
          path: pathKey,
          operationId: asTrimmedString(rawOperation.operationId),
          summary: asString(rawOperation.summary),
          description: asString(rawOperation.description),
          tags,
          deprecated: rawOperation.deprecated === true,
          security: opSecurity,
          parameters: Array.from(paramMap.values()),
          requestBody,
          responses,
        });
        endpointCounter += 1;
      }
    }
  }

  // Group endpoints by declared tag order, then undeclared tags, then untagged
  const tagDescriptions = new Map<string, string | undefined>();
  const declaredTagOrder: string[] = [];
  if (Array.isArray(doc.tags)) {
    for (const rawTag of doc.tags) {
      if (!isPlainObject(rawTag)) continue;
      const name = asTrimmedString(rawTag.name);
      if (name && !tagDescriptions.has(name)) {
        tagDescriptions.set(name, asString(rawTag.description));
        declaredTagOrder.push(name);
      }
    }
  }

  const grouped = new Map<string, OpenApiEndpoint[]>();
  const untaggedEndpoints: OpenApiEndpoint[] = [];
  for (const endpoint of endpoints) {
    if (endpoint.tags.length === 0) {
      untaggedEndpoints.push(endpoint);
      continue;
    }
    const primaryTag = endpoint.tags[0];
    const bucket = grouped.get(primaryTag);
    if (bucket) bucket.push(endpoint);
    else grouped.set(primaryTag, [endpoint]);
  }

  const tagGroups: OpenApiTagGroup[] = [];
  const emittedTags = new Set<string>();
  for (const tagName of declaredTagOrder) {
    const list = grouped.get(tagName);
    if (list && list.length > 0) {
      tagGroups.push({ name: tagName, untagged: false, description: tagDescriptions.get(tagName), endpoints: list });
      emittedTags.add(tagName);
    }
  }
  for (const [tagName, list] of grouped.entries()) {
    if (!emittedTags.has(tagName) && list.length > 0) {
      tagGroups.push({ name: tagName, untagged: false, description: tagDescriptions.get(tagName), endpoints: list });
    }
  }
  if (untaggedEndpoints.length > 0) {
    tagGroups.push({ name: "", untagged: true, endpoints: untaggedEndpoints });
  }

  const rawSchemas = format === "openapi3"
    ? (components && isPlainObject(components.schemas) ? components.schemas : undefined)
    : (isPlainObject(doc.definitions) ? doc.definitions : undefined);
  const schemas: OpenApiNamedSchema[] = rawSchemas
    ? Object.entries(rawSchemas).map(([name, rawSchema]) => ({
      id: schemaIdForName(name),
      name,
      schema: normalizeSchema(doc, rawSchema),
    }))
    : [];

  const methods = HTTP_METHODS
    .map((m) => m.toUpperCase() as OpenApiHttpMethod)
    .filter((m) => methodSet.has(m));

  return {
    format,
    specVersion,
    title: asTrimmedString(info.title) ?? "",
    version: asScalarText(info.version),
    summary: asString(info.summary),
    description: asString(info.description),
    termsOfService: asTrimmedString(info.termsOfService),
    contact: contactObj ? {
      name: asTrimmedString(contactObj.name),
      url: asTrimmedString(contactObj.url),
      email: asTrimmedString(contactObj.email),
    } : undefined,
    license: licenseObj ? {
      name: asTrimmedString(licenseObj.name),
      url: asTrimmedString(licenseObj.url),
    } : undefined,
    externalDocs: externalDocsObj ? {
      description: asString(externalDocsObj.description),
      url: asTrimmedString(externalDocsObj.url),
    } : undefined,
    servers,
    securitySchemes,
    endpoints,
    tagGroups,
    schemas,
    methods,
  };
}

export function getOpenApiSchemaAnchorId(name: string): string {
  return schemaIdForName(name);
}

export function parseYamlPreview(text: string): YamlParseResult {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!hasYamlContent(normalized)) {
    return {
      ok: true,
      documents: [],
      stats: { documentCount: 0, nodeCount: 0, maxDepth: 0 },
    };
  }

  try {
    const rawDocs: unknown[] = [];
    loadAll(normalized, (doc) => {
      rawDocs.push(doc);
    });

    const filteredDocs = rawDocs.length > 1
      ? rawDocs.filter((doc) => doc !== undefined)
      : rawDocs;

    let totalNodes = 0;
    let overallMaxDepth = 0;
    const documents: YamlDocumentEntry[] = filteredDocs.map((value, index) => {
      const measured = measureValue(value, 0, new WeakSet());
      totalNodes += measured.nodeCount;
      if (measured.maxDepth > overallMaxDepth) overallMaxDepth = measured.maxDepth;
      return {
        index,
        label: inferDocumentLabel(value),
        value,
        nodeCount: measured.nodeCount,
        maxDepth: measured.maxDepth,
      };
    });

    const openApi = documents.length === 1 ? extractOpenApiSpec(documents[0].value) : undefined;
    return {
      ok: true,
      documents,
      openApi,
      stats: {
        documentCount: documents.length,
        nodeCount: totalNodes,
        maxDepth: overallMaxDepth,
      },
    };
  } catch (err) {
    if (err instanceof YAMLException) {
      const mark = err.mark as { line?: number; column?: number; snippet?: string } | undefined;
      return {
        ok: false,
        error: {
          message: err.message,
          reason: err.reason || undefined,
          line: typeof mark?.line === "number" ? mark.line + 1 : undefined,
          column: typeof mark?.column === "number" ? mark.column + 1 : undefined,
          snippet: mark?.snippet || undefined,
        },
      };
    }
    return {
      ok: false,
      error: {
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
