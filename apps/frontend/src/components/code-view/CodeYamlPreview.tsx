import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../design-system/Button";
import { EmptyState } from "../../design-system/EmptyState";
import { useI18n, type Translate } from "../../i18n";
import { ActionIcon } from "../ActionIcon";
import { IconButton } from "../IconButton";
import { Segmented } from "../Segmented";
import { MarkdownContent } from "./CodeMarkdownPreview";
import "./yaml-preview.css";
import {
  extractArrayTable,
  formatYamlScalar,
  getOpenApiSchemaAnchorId,
  isPlainObject,
  isYamlScalar,
  parseYamlPreview,
  type OpenApiEndpoint,
  type OpenApiHttpMethod,
  type OpenApiMediaContent,
  type OpenApiNamedSchema,
  type OpenApiSchemaView,
  type OpenApiSpec,
  type YamlDocumentEntry,
} from "./yaml-preview-model";

type YamlVisualMode = "openapi" | "tree";
type ExpandDirective = { mode: "default" | "all" | "none"; revision: number; forQuery: string };

const TREE_PAGE_SIZE = 200;
const AUTO_EXPAND_CHILD_LIMIT = 40;

function safeExternalUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return trimmed;
  return undefined;
}

function hasItemDetails(items: OpenApiSchemaView | undefined): boolean {
  if (!items) return false;
  return Boolean(
    items.properties?.length
    || items.composition
    || items.enumValues?.length
    || items.items
    || items.description
    || items.format
    || items.constraints.length > 0
    || items.refName
    || items.defaultValue !== undefined
    || items.nullable,
  );
}

function scalarKind(value: unknown): "null" | "boolean" | "number" | "date" | "binary" | "string" {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (value instanceof Date) return "date";
  if (value instanceof Uint8Array) return "binary";
  return "string";
}

function isLongScalarString(value: unknown): value is string {
  return typeof value === "string" && (value.includes("\n") || value.length > 140);
}

function statusCategory(statusCode: string): "success" | "redirect" | "client-error" | "server-error" | "default" {
  if (statusCode.startsWith("2")) return "success";
  if (statusCode.startsWith("3")) return "redirect";
  if (statusCode.startsWith("4")) return "client-error";
  if (statusCode.startsWith("5")) return "server-error";
  return "default";
}

function formatJsonExample(example: unknown): string {
  if (typeof example === "string") return example;
  try {
    return JSON.stringify(example, null, 2);
  } catch {
    return String(example);
  }
}

function formatPathSegment(path: string): ReactNode {
  const parts = path.split(/(\{[^}]+\})/g);
  return parts.map((part, index) => (
    part.startsWith("{") && part.endsWith("}")
      ? <span key={index} className="code-yaml-path-param">{part}</span>
      : <span key={index}>{part}</span>
  ));
}

function joinYamlPath(parent: string, segment: string | number): string {
  if (typeof segment === "number") return `${parent}[${segment}]`;
  const safeIdent = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(segment);
  if (!parent) return safeIdent ? segment : JSON.stringify(segment);
  return safeIdent ? `${parent}.${segment}` : `${parent}[${JSON.stringify(segment)}]`;
}

function matchesYamlQuery(
  key: string | undefined,
  value: unknown,
  query: string,
  seen: WeakSet<object>,
): boolean {
  if (!query) return true;
  if (key && key.toLowerCase().includes(query)) return true;
  if (isYamlScalar(value)) {
    return formatYamlScalar(value).toLowerCase().includes(query);
  }
  if (typeof value !== "object" || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let matched: boolean;
  if (Array.isArray(value)) {
    matched = value.some((item) => matchesYamlQuery(undefined, item, query, seen));
  } else {
    matched = Object.entries(value).some(([childKey, childValue]) => (
      matchesYamlQuery(childKey, childValue, query, seen)
    ));
  }
  seen.delete(value);
  return matched;
}

function endpointMatchesQuery(endpoint: OpenApiEndpoint, query: string): boolean {
  if (!query) return true;
  const haystacks = [
    endpoint.method,
    endpoint.path,
    endpoint.operationId ?? "",
    endpoint.summary ?? "",
    endpoint.description ?? "",
    ...endpoint.tags,
    ...endpoint.parameters.map((p) => `${p.name} ${p.description ?? ""}`),
  ];
  return haystacks.some((item) => item.toLowerCase().includes(query));
}

function schemaMatchesQuery(entry: OpenApiNamedSchema, query: string): boolean {
  if (!query) return true;
  if (entry.name.toLowerCase().includes(query)) return true;
  if (entry.schema.description?.toLowerCase().includes(query)) return true;
  if (entry.schema.properties?.some((prop) => (
    prop.name.toLowerCase().includes(query) || prop.schema.description?.toLowerCase().includes(query)
  ))) {
    return true;
  }
  return false;
}

function SchemaInlineMeta({
  schema,
  schemaNames,
  onJumpSchema,
  disableRefLinks = false,
  t,
}: {
  schema: OpenApiSchemaView;
  schemaNames: ReadonlySet<string>;
  onJumpSchema: (name: string) => void;
  disableRefLinks?: boolean;
  t: Translate;
}) {
  const canJump = Boolean(!disableRefLinks && schema.refName && schemaNames.has(schema.refName));
  return (
    <span className="code-yaml-schema-meta">
      <code className="code-yaml-type-badge">{schema.typeLabel}</code>
      {schema.format && <span className="code-yaml-meta-pill">{schema.format}</span>}
      {schema.nullable && <span className="code-yaml-meta-pill">nullable</span>}
      {schema.deprecated && <span className="code-yaml-meta-pill code-yaml-meta-pill-warn">{t("codeReview.yaml.deprecated")}</span>}
      {schema.readOnly && <span className="code-yaml-meta-pill">readOnly</span>}
      {schema.writeOnly && <span className="code-yaml-meta-pill">writeOnly</span>}
      {schema.refName && (
        canJump ? (
          <button
            type="button"
            className="code-yaml-ref-link"
            onClick={() => onJumpSchema(schema.refName!)}
          >
            {`$ref ${schema.refName}`}
          </button>
        ) : (
          <span className="code-yaml-meta-pill">{`$ref ${schema.refName}`}</span>
        )
      )}
      {schema.circular && <span className="code-yaml-meta-pill code-yaml-meta-pill-warn">{t("codeReview.yaml.circularRef")}</span>}
      {schema.constraints.map((constraint, index) => (
        <span key={index} className="code-yaml-meta-pill code-yaml-meta-pill-mono">{constraint}</span>
      ))}
      {schema.defaultValue !== undefined && (
        <span className="code-yaml-meta-pill code-yaml-meta-pill-mono">
          {`${t("codeReview.yaml.default")}: ${formatYamlScalar(schema.defaultValue)}`}
        </span>
      )}
      {schema.example !== undefined && isYamlScalar(schema.example) && (
        <span className="code-yaml-meta-pill code-yaml-meta-pill-mono">
          {`${t("codeReview.yaml.example")}: ${formatYamlScalar(schema.example)}`}
        </span>
      )}
    </span>
  );
}

function SchemaTreeNode({
  schema,
  depth = 0,
  hideHeaderMeta = false,
  schemaNames,
  onJumpSchema,
  t,
}: {
  schema: OpenApiSchemaView;
  depth?: number;
  hideHeaderMeta?: boolean;
  schemaNames: ReadonlySet<string>;
  onJumpSchema: (name: string) => void;
  t: Translate;
}) {
  const hasProperties = Boolean(schema.properties && schema.properties.length > 0);
  const hasItems = hasItemDetails(schema.items);
  const hasComposition = Boolean(schema.composition && schema.composition.schemas.length > 0);
  const hasAdditionalSchema = typeof schema.additionalProperties === "object";

  return (
    <div className="code-yaml-schema-node" data-depth={depth}>
      {!hideHeaderMeta && (
        <SchemaInlineMeta schema={schema} schemaNames={schemaNames} onJumpSchema={onJumpSchema} t={t} />
      )}
      {schema.description && <p className="code-yaml-schema-desc">{schema.description}</p>}
      {schema.enumValues && schema.enumValues.length > 0 && (
        <div className="code-yaml-enum-row">
          <span className="code-yaml-enum-label">{t("codeReview.yaml.enum")}</span>
          <div className="code-yaml-enum-list">
            {schema.enumValues.map((item, index) => (
              <code key={index} className="code-yaml-enum-chip">{formatYamlScalar(item)}</code>
            ))}
          </div>
        </div>
      )}
      {hasProperties && (
        <ul className="code-yaml-prop-list" role="list">
          {schema.properties!.map((prop) => {
            const nestedExpandable = Boolean(
              prop.schema.properties?.length
              || prop.schema.composition
              || hasItemDetails(prop.schema.items)
              || typeof prop.schema.additionalProperties === "object",
            );
            const canJumpPropRef = Boolean(prop.schema.refName && schemaNames.has(prop.schema.refName));
            return (
              <li key={prop.name} className="code-yaml-prop-item">
                {nestedExpandable && depth < 6 ? (
                  <details className="code-yaml-nested-details" open={depth < 1}>
                    <summary className="code-yaml-nested-summary">
                      <code className="code-yaml-prop-name">{prop.name}</code>
                      {prop.required && <span className="code-yaml-required-badge">{t("codeReview.yaml.required")}</span>}
                      <SchemaInlineMeta
                        schema={prop.schema}
                        schemaNames={schemaNames}
                        onJumpSchema={onJumpSchema}
                        disableRefLinks
                        t={t}
                      />
                    </summary>
                    <div className="code-yaml-nested-body">
                      {canJumpPropRef && (
                        <div className="code-yaml-nested-ref-row">
                          <button
                            type="button"
                            className="code-yaml-ref-link"
                            onClick={() => onJumpSchema(prop.schema.refName!)}
                          >
                            {t("codeReview.yaml.jumpToSchema", { name: prop.schema.refName! })}
                          </button>
                        </div>
                      )}
                      {prop.schema.description && <p className="code-yaml-schema-desc">{prop.schema.description}</p>}
                      {prop.schema.enumValues && prop.schema.enumValues.length > 0 && (
                        <div className="code-yaml-enum-row">
                          <span className="code-yaml-enum-label">{t("codeReview.yaml.enum")}</span>
                          <div className="code-yaml-enum-list">
                            {prop.schema.enumValues.map((item, idx) => (
                              <code key={idx} className="code-yaml-enum-chip">{formatYamlScalar(item)}</code>
                            ))}
                          </div>
                        </div>
                      )}
                      {prop.schema.properties && prop.schema.properties.length > 0 && (
                        <SchemaTreeNode
                          schema={{ ...prop.schema, description: undefined, enumValues: undefined, refName: undefined }}
                          depth={depth + 1}
                          hideHeaderMeta
                          schemaNames={schemaNames}
                          onJumpSchema={onJumpSchema}
                          t={t}
                        />
                      )}
                      {prop.schema.items && (
                        <div className="code-yaml-schema-subblock">
                          <span className="code-yaml-subblock-label">{t("codeReview.yaml.arrayItems")}</span>
                          <SchemaTreeNode
                            schema={prop.schema.items}
                            depth={depth + 1}
                            schemaNames={schemaNames}
                            onJumpSchema={onJumpSchema}
                            t={t}
                          />
                        </div>
                      )}
                      {prop.schema.composition && (
                        <div className="code-yaml-schema-subblock">
                          <span className="code-yaml-subblock-label">{prop.schema.composition.kind}</span>
                          {prop.schema.composition.schemas.map((branch, idx) => (
                            <SchemaTreeNode
                              key={idx}
                              schema={branch}
                              depth={depth + 1}
                              schemaNames={schemaNames}
                              onJumpSchema={onJumpSchema}
                              t={t}
                            />
                          ))}
                        </div>
                      )}
                      {typeof prop.schema.additionalProperties === "object" && (
                        <div className="code-yaml-schema-subblock">
                          <span className="code-yaml-subblock-label">additionalProperties</span>
                          <SchemaTreeNode
                            schema={prop.schema.additionalProperties}
                            depth={depth + 1}
                            schemaNames={schemaNames}
                            onJumpSchema={onJumpSchema}
                            t={t}
                          />
                        </div>
                      )}
                    </div>
                  </details>
                ) : (
                  <div className="code-yaml-prop-leaf">
                    <div className="code-yaml-prop-header">
                      <code className="code-yaml-prop-name">{prop.name}</code>
                      {prop.required && <span className="code-yaml-required-badge">{t("codeReview.yaml.required")}</span>}
                      <SchemaInlineMeta schema={prop.schema} schemaNames={schemaNames} onJumpSchema={onJumpSchema} t={t} />
                    </div>
                    {prop.schema.description && <p className="code-yaml-schema-desc">{prop.schema.description}</p>}
                    {prop.schema.enumValues && prop.schema.enumValues.length > 0 && (
                      <div className="code-yaml-enum-row">
                        <span className="code-yaml-enum-label">{t("codeReview.yaml.enum")}</span>
                        <div className="code-yaml-enum-list">
                          {prop.schema.enumValues.map((item, idx) => (
                            <code key={idx} className="code-yaml-enum-chip">{formatYamlScalar(item)}</code>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!hasProperties && hasItems && schema.items && depth < 6 && (
        <div className="code-yaml-schema-subblock">
          <span className="code-yaml-subblock-label">{t("codeReview.yaml.arrayItems")}</span>
          <SchemaTreeNode
            schema={schema.items}
            depth={depth + 1}
            schemaNames={schemaNames}
            onJumpSchema={onJumpSchema}
            t={t}
          />
        </div>
      )}
      {hasComposition && schema.composition && depth < 6 && (
        <div className="code-yaml-schema-subblock">
          <span className="code-yaml-subblock-label">{schema.composition.kind}</span>
          <div className="code-yaml-composition-list">
            {schema.composition.schemas.map((branch, idx) => (
              <div key={idx} className="code-yaml-composition-branch">
                <SchemaTreeNode
                  schema={branch}
                  depth={depth + 1}
                  schemaNames={schemaNames}
                  onJumpSchema={onJumpSchema}
                  t={t}
                />
              </div>
            ))}
          </div>
        </div>
      )}
      {hasAdditionalSchema && typeof schema.additionalProperties === "object" && depth < 6 && (
        <div className="code-yaml-schema-subblock">
          <span className="code-yaml-subblock-label">additionalProperties</span>
          <SchemaTreeNode
            schema={schema.additionalProperties}
            depth={depth + 1}
            schemaNames={schemaNames}
            onJumpSchema={onJumpSchema}
            t={t}
          />
        </div>
      )}
    </div>
  );
}

function MediaContentViewer({
  contents,
  schemaNames,
  onJumpSchema,
  onCopy,
  t,
}: {
  contents: OpenApiMediaContent[];
  schemaNames: ReadonlySet<string>;
  onJumpSchema: (name: string) => void;
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  if (contents.length === 0) return null;
  const safeIndex = selectedIndex < contents.length ? selectedIndex : 0;
  const current = contents[safeIndex];

  return (
    <div className="code-yaml-media-content">
      {contents.length > 1 ? (
        <div className="code-yaml-media-tabs" role="group" aria-label={t("codeReview.yaml.contentType")}>
          {contents.map((item, idx) => (
            <button
              key={item.mediaType}
              type="button"
              className={`code-yaml-chip-btn${idx === safeIndex ? " active" : ""}`}
              aria-pressed={idx === safeIndex}
              onClick={() => setSelectedIndex(idx)}
            >
              {item.mediaType}
            </button>
          ))}
        </div>
      ) : (
        <div className="code-yaml-media-single">
          <code>{current.mediaType}</code>
        </div>
      )}
      {current.schema && (
        <SchemaTreeNode schema={current.schema} schemaNames={schemaNames} onJumpSchema={onJumpSchema} t={t} />
      )}
      {current.example !== undefined && (
        <div className="code-yaml-example-box">
          <div className="code-yaml-example-bar">
            <span>{t("codeReview.yaml.example")}</span>
            <IconButton
              icon="copy"
              className="code-review-tool"
              label={t("codeReview.copy")}
              onClick={() => onCopy(formatJsonExample(current.example))}
            />
          </div>
          <pre role="region" aria-label={t("codeReview.yaml.example")} tabIndex={0}>
            <code>{formatJsonExample(current.example)}</code>
          </pre>
        </div>
      )}
    </div>
  );
}

function EndpointCard({
  endpoint,
  defaultOpen,
  query,
  forceOpenFromJump,
  jumpSeq,
  expandDirective,
  schemaNames,
  onJumpSchema,
  onCopy,
  t,
}: {
  endpoint: OpenApiEndpoint;
  defaultOpen: boolean;
  query: string;
  forceOpenFromJump: boolean;
  jumpSeq: number;
  expandDirective: ExpandDirective;
  schemaNames: ReadonlySet<string>;
  onJumpSchema: (name: string) => void;
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const controlKey = `${expandDirective.revision}:${query}:${jumpSeq}`;
  const [localOverride, setLocalOverride] = useState<{ key: string; open: boolean }>();
  const directiveApplies = expandDirective.revision > 0 && expandDirective.forQuery === query;
  const baseOpen = forceOpenFromJump
    ? true
    : directiveApplies
      ? expandDirective.mode === "all"
      : defaultOpen;
  const open = localOverride?.key === controlKey ? localOverride.open : baseOpen;

  return (
    <details
      data-openapi-anchor={endpoint.id}
      className={`code-yaml-endpoint${endpoint.deprecated ? " is-deprecated" : ""}`}
      data-method={endpoint.method.toLowerCase()}
      open={open}
      onToggle={(event) => setLocalOverride({ key: controlKey, open: event.currentTarget.open })}
    >
      <summary className="code-yaml-endpoint-summary">
        <span className="code-yaml-method-badge" data-method={endpoint.method.toLowerCase()}>
          {endpoint.method}
        </span>
        <code className="code-yaml-endpoint-path">{formatPathSegment(endpoint.path)}</code>
        {endpoint.operationId && (
          <code className="code-yaml-operation-id">{endpoint.operationId}</code>
        )}
        {endpoint.summary && (
          <span className="code-yaml-endpoint-title">{endpoint.summary}</span>
        )}
        {endpoint.deprecated && (
          <span className="code-yaml-meta-pill code-yaml-meta-pill-warn">{t("codeReview.yaml.deprecated")}</span>
        )}
      </summary>
      <div className="code-yaml-endpoint-body">
        <div className="code-yaml-endpoint-quickbar">
          <button
            type="button"
            className="code-yaml-inline-copy"
            onClick={() => onCopy(endpoint.path)}
          >
            <ActionIcon name="copy" />
            <span>{t("codeReview.yaml.copyPath")}</span>
          </button>
          {endpoint.operationId && (
            <button
              type="button"
              className="code-yaml-inline-copy"
              onClick={() => onCopy(endpoint.operationId!)}
            >
              <ActionIcon name="copy" />
              <span>{`operationId: ${endpoint.operationId}`}</span>
            </button>
          )}
          {endpoint.security.length > 0 && (
            <span className="code-yaml-security-chip">
              <ActionIcon name="lock" />
              <span>{endpoint.security.map((group) => group.join(" + ")).join(" | ")}</span>
            </span>
          )}
        </div>

        {endpoint.description && (
          <div className="code-yaml-markdown-block">
            <MarkdownContent text={endpoint.description} onCopy={onCopy} className="code-yaml-markdown-compact" />
          </div>
        )}

        {endpoint.parameters.length > 0 && (
          <section className="code-yaml-op-section">
            <h4 className="code-yaml-op-section-title">{t("codeReview.yaml.parameters")}</h4>
            <div className="code-yaml-table-wrap">
              <table className="code-yaml-table">
                <caption className="code-yaml-sr-only">{t("codeReview.yaml.parameters")}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t("codeReview.yaml.paramName")}</th>
                    <th scope="col">{t("codeReview.yaml.paramIn")}</th>
                    <th scope="col">{t("codeReview.yaml.paramType")}</th>
                    <th scope="col">{t("codeReview.yaml.paramDescription")}</th>
                  </tr>
                </thead>
                <tbody>
                  {endpoint.parameters.map((param) => (
                    <tr key={`${param.in}:${param.name}`}>
                      <td>
                        <div className="code-yaml-param-name-cell">
                          <code>{param.name}</code>
                          {param.required && <span className="code-yaml-required-badge">{t("codeReview.yaml.required")}</span>}
                          {param.deprecated && <span className="code-yaml-meta-pill code-yaml-meta-pill-warn">{t("codeReview.yaml.deprecated")}</span>}
                        </div>
                      </td>
                      <td>
                        <span className="code-yaml-location-badge">{param.in}</span>
                      </td>
                      <td>
                        {param.schema ? (
                          <div className="code-yaml-param-type-cell">
                            <SchemaInlineMeta schema={param.schema} schemaNames={schemaNames} onJumpSchema={onJumpSchema} t={t} />
                            {param.example !== undefined && isYamlScalar(param.example) && param.schema.example === undefined && (
                              <span className="code-yaml-meta-pill code-yaml-meta-pill-mono">
                                {`${t("codeReview.yaml.example")}: ${formatYamlScalar(param.example)}`}
                              </span>
                            )}
                            {param.schema.enumValues && param.schema.enumValues.length > 0 && (
                              <div className="code-yaml-enum-list">
                                {param.schema.enumValues.map((item, idx) => (
                                  <code key={idx} className="code-yaml-enum-chip">{formatYamlScalar(item)}</code>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : param.example !== undefined && isYamlScalar(param.example) ? (
                          <span className="code-yaml-meta-pill code-yaml-meta-pill-mono">
                            {`${t("codeReview.yaml.example")}: ${formatYamlScalar(param.example)}`}
                          </span>
                        ) : (
                          <span className="code-yaml-muted">—</span>
                        )}
                      </td>
                      <td>
                        {param.description ? (
                          <MarkdownContent text={param.description} onCopy={onCopy} className="code-yaml-markdown-cell" />
                        ) : (
                          <span className="code-yaml-muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {endpoint.requestBody && (
          <section className="code-yaml-op-section">
            <h4 className="code-yaml-op-section-title">
              {t("codeReview.yaml.requestBody")}
              {endpoint.requestBody.required && (
                <span className="code-yaml-required-badge">{t("codeReview.yaml.required")}</span>
              )}
            </h4>
            {endpoint.requestBody.description && (
              <MarkdownContent text={endpoint.requestBody.description} onCopy={onCopy} className="code-yaml-markdown-compact" />
            )}
            <MediaContentViewer
              contents={endpoint.requestBody.contents}
              schemaNames={schemaNames}
              onJumpSchema={onJumpSchema}
              onCopy={onCopy}
              t={t}
            />
          </section>
        )}

        {endpoint.responses.length > 0 && (
          <section className="code-yaml-op-section">
            <h4 className="code-yaml-op-section-title">{t("codeReview.yaml.responses")}</h4>
            <ul className="code-yaml-response-list" role="list">
              {endpoint.responses.map((response) => (
                <li key={response.statusCode} className="code-yaml-response-item">
                  <div className="code-yaml-response-head">
                    <span
                      className="code-yaml-status-badge"
                      data-category={statusCategory(response.statusCode)}
                    >
                      {response.statusCode}
                    </span>
                    {response.description && (
                      <div className="code-yaml-response-desc">
                        <MarkdownContent text={response.description} onCopy={onCopy} className="code-yaml-markdown-cell" />
                      </div>
                    )}
                  </div>
                  {response.contents.length > 0 && (
                    <MediaContentViewer
                      contents={response.contents}
                      schemaNames={schemaNames}
                      onJumpSchema={onJumpSchema}
                      onCopy={onCopy}
                      t={t}
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </details>
  );
}

function SchemaCard({
  entry,
  query,
  forceOpenFromJump,
  jumpSeq,
  expandDirective,
  schemaNames,
  onJumpSchema,
  t,
}: {
  entry: OpenApiNamedSchema;
  query: string;
  forceOpenFromJump: boolean;
  jumpSeq: number;
  expandDirective: ExpandDirective;
  schemaNames: ReadonlySet<string>;
  onJumpSchema: (name: string) => void;
  t: Translate;
}) {
  const controlKey = `${expandDirective.revision}:${query}:${jumpSeq}`;
  const [localOverride, setLocalOverride] = useState<{ key: string; open: boolean }>();
  const directiveApplies = expandDirective.revision > 0 && expandDirective.forQuery === query;
  const baseOpen = forceOpenFromJump
    ? true
    : directiveApplies
      ? expandDirective.mode === "all"
      : Boolean(query);
  const open = localOverride?.key === controlKey ? localOverride.open : baseOpen;

  const propCount = entry.schema.properties?.length;
  return (
    <details
      data-openapi-anchor={entry.id}
      className="code-yaml-schema-card"
      open={open}
      onToggle={(event) => setLocalOverride({ key: controlKey, open: event.currentTarget.open })}
    >
      <summary className="code-yaml-schema-card-summary">
        <code className="code-yaml-schema-card-name">{entry.name}</code>
        <code className="code-yaml-type-badge">{entry.schema.typeLabel}</code>
        {propCount !== undefined && (
          <span className="code-yaml-meta-pill">{t("codeReview.yaml.fieldsCount", { count: propCount })}</span>
        )}
      </summary>
      <div className="code-yaml-schema-card-body">
        <SchemaTreeNode schema={entry.schema} schemaNames={schemaNames} onJumpSchema={onJumpSchema} t={t} />
      </div>
    </details>
  );
}

function OpenApiDocumentView({
  spec,
  query,
  expandDirective,
  onCopy,
  t,
}: {
  spec: OpenApiSpec;
  query: string;
  expandDirective: ExpandDirective;
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const endpointsHeadingId = useId();
  const schemasHeadingId = useId();
  const [methodFilter, setMethodFilter] = useState<OpenApiHttpMethod | "ALL">("ALL");
  const [openedEndpoint, setOpenedEndpoint] = useState<{ id: string; atExpandRevision: number; seq: number }>();
  const [openedSchema, setOpenedSchema] = useState<{ name: string; atExpandRevision: number; seq: number }>();
  const containerRef = useRef<HTMLDivElement>(null);

  const normalizedQuery = query.trim().toLowerCase();
  const schemaNames = useMemo(() => new Set(spec.schemas.map((item) => item.name)), [spec.schemas]);

  const filteredGroups = useMemo(() => (
    spec.tagGroups
      .map((group) => ({
        ...group,
        endpoints: group.endpoints.filter((endpoint) => (
          (methodFilter === "ALL" || endpoint.method === methodFilter)
          && endpointMatchesQuery(endpoint, normalizedQuery)
        )),
      }))
      .filter((group) => group.endpoints.length > 0)
  ), [spec.tagGroups, methodFilter, normalizedQuery]);

  const filteredSchemas = useMemo(() => (
    spec.schemas.filter((entry) => schemaMatchesQuery(entry, normalizedQuery))
  ), [spec.schemas, normalizedQuery]);

  const visibleEndpointCount = useMemo(
    () => filteredGroups.reduce((total, group) => total + group.endpoints.length, 0),
    [filteredGroups],
  );

  const scrollToAnchor = useCallback((anchorId: string) => {
    const root = containerRef.current;
    if (!root) return;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(anchorId)
      : anchorId.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
    const target = root.querySelector<HTMLElement>(`[data-openapi-anchor="${escaped}"]`);
    if (!target) return;
    target.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, []);

  const handleJumpEndpoint = useCallback((id: string) => {
    setOpenedEndpoint((prev) => ({
      id,
      atExpandRevision: expandDirective.revision,
      seq: (prev?.seq ?? 0) + 1,
    }));
    requestAnimationFrame(() => scrollToAnchor(id));
  }, [expandDirective.revision, scrollToAnchor]);

  const handleJumpSchema = useCallback((name: string) => {
    setOpenedSchema((prev) => ({
      name,
      atExpandRevision: expandDirective.revision,
      seq: (prev?.seq ?? 0) + 1,
    }));
    const id = getOpenApiSchemaAnchorId(name);
    requestAnimationFrame(() => scrollToAnchor(id));
  }, [expandDirective.revision, scrollToAnchor]);

  const showNav = spec.endpoints.length > 1 || spec.schemas.length > 0;
  const specLabel = spec.format === "swagger2" ? `Swagger ${spec.specVersion}` : `OpenAPI ${spec.specVersion}`;

  return (
    <div ref={containerRef} className={`code-yaml-openapi-layout${showNav ? " has-nav" : ""}`}>
      {showNav && (
        <nav className="code-yaml-openapi-nav" aria-label={t("codeReview.yaml.apiNavigation")}>
          {filteredGroups.length > 0 && (
            <div className="code-yaml-nav-section">
              <span className="code-yaml-nav-heading">{t("codeReview.yaml.endpoints")}</span>
              <ul className="code-yaml-nav-list" role="list">
                {filteredGroups.flatMap((group) => group.endpoints).map((endpoint) => (
                  <li key={endpoint.id}>
                    <button
                      type="button"
                      className="code-yaml-nav-item"
                      onClick={() => handleJumpEndpoint(endpoint.id)}
                    >
                      <span className="code-yaml-method-dot" data-method={endpoint.method.toLowerCase()}>
                        {endpoint.method}
                      </span>
                      <span className="code-yaml-nav-label">
                        {endpoint.operationId ?? endpoint.summary ?? endpoint.path}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {filteredSchemas.length > 0 && (
            <div className="code-yaml-nav-section">
              <span className="code-yaml-nav-heading">{t("codeReview.yaml.schemas")}</span>
              <ul className="code-yaml-nav-list" role="list">
                {filteredSchemas.map((schema) => (
                  <li key={schema.id}>
                    <button
                      type="button"
                      className="code-yaml-nav-item"
                      onClick={() => handleJumpSchema(schema.name)}
                    >
                      <code className="code-yaml-nav-schema">{schema.name}</code>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </nav>
      )}

      <div className="code-yaml-openapi-main">
        <header className="code-yaml-hero">
          <div className="code-yaml-hero-top">
            <h1 className="code-yaml-hero-title">{spec.title || t("codeReview.yaml.untitledApi")}</h1>
            <div className="code-yaml-hero-badges">
              {spec.version && <span className="code-yaml-pill code-yaml-pill-accent">{`v${spec.version}`}</span>}
              <span className="code-yaml-pill">{specLabel}</span>
              <span className="code-yaml-pill">{t("codeReview.yaml.endpointsCount", { count: spec.endpoints.length })}</span>
              {spec.schemas.length > 0 && (
                <span className="code-yaml-pill">{t("codeReview.yaml.schemasCount", { count: spec.schemas.length })}</span>
              )}
            </div>
          </div>

          {spec.summary && <p className="code-yaml-hero-summary">{spec.summary}</p>}

          {spec.servers.length > 0 && (
            <div className="code-yaml-meta-strip">
              <span className="code-yaml-meta-strip-label">{t("codeReview.yaml.servers")}</span>
              <ul className="code-yaml-server-list" role="list">
                {spec.servers.map((server, idx) => (
                  <li key={idx} className="code-yaml-server-item">
                    <code>{server.url}</code>
                    {server.description && <span className="code-yaml-muted">{server.description}</span>}
                    <IconButton
                      icon="copy"
                      className="code-review-tool"
                      label={t("codeReview.copy")}
                      onClick={() => onCopy(server.url)}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}

          {spec.securitySchemes.length > 0 && (
            <div className="code-yaml-meta-strip">
              <span className="code-yaml-meta-strip-label">{t("codeReview.yaml.security")}</span>
              <div className="code-yaml-security-list">
                {spec.securitySchemes.map((scheme) => (
                  <span key={scheme.name} className="code-yaml-security-chip">
                    <ActionIcon name="lock" />
                    <strong>{scheme.name}</strong>
                    <span>
                      {[scheme.type, scheme.scheme, scheme.bearerFormat, scheme.in && scheme.parameterName ? `${scheme.in}: ${scheme.parameterName}` : undefined]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {spec.description && (
            <div className="code-yaml-hero-description">
              <MarkdownContent text={spec.description} onCopy={onCopy} className="code-yaml-markdown-compact" />
            </div>
          )}

          {(spec.contact || spec.license || spec.externalDocs) && (
            <div className="code-yaml-meta-strip code-yaml-hero-links">
              {spec.contact && (spec.contact.name || spec.contact.email || safeExternalUrl(spec.contact.url)) && (
                <span className="code-yaml-meta-pill">
                  {`${t("codeReview.yaml.contact")}: `}
                  {safeExternalUrl(spec.contact.url) ? (
                    <a href={safeExternalUrl(spec.contact.url)} target="_blank" rel="noreferrer">
                      {spec.contact.name ?? spec.contact.url}
                    </a>
                  ) : spec.contact.email ? (
                    <a href={`mailto:${spec.contact.email}`}>
                      {spec.contact.name ? `${spec.contact.name} (${spec.contact.email})` : spec.contact.email}
                    </a>
                  ) : (
                    spec.contact.name
                  )}
                </span>
              )}
              {spec.license?.name && (
                <span className="code-yaml-meta-pill">
                  {`${t("codeReview.yaml.license")}: `}
                  {safeExternalUrl(spec.license.url) ? (
                    <a href={safeExternalUrl(spec.license.url)} target="_blank" rel="noreferrer">
                      {spec.license.name}
                    </a>
                  ) : (
                    spec.license.name
                  )}
                </span>
              )}
              {spec.externalDocs && safeExternalUrl(spec.externalDocs.url) && (
                <span className="code-yaml-meta-pill">
                  <a href={safeExternalUrl(spec.externalDocs.url)} target="_blank" rel="noreferrer">
                    {spec.externalDocs.description ?? t("codeReview.yaml.externalDocs")}
                  </a>
                </span>
              )}
            </div>
          )}
        </header>

        {spec.endpoints.length > 0 && (
          <section className="code-yaml-section" aria-labelledby={endpointsHeadingId}>
            <div className="code-yaml-section-head">
              <h2 id={endpointsHeadingId}>{t("codeReview.yaml.endpoints")}</h2>
              {spec.methods.length > 1 && (
                <div className="code-yaml-method-filters" role="group" aria-label={t("codeReview.yaml.filterByMethod")}>
                  <button
                    type="button"
                    className={`code-yaml-chip-btn${methodFilter === "ALL" ? " active" : ""}`}
                    aria-pressed={methodFilter === "ALL"}
                    onClick={() => setMethodFilter("ALL")}
                  >
                    {t("codeReview.yaml.allMethods")}
                  </button>
                  {spec.methods.map((method) => (
                    <button
                      key={method}
                      type="button"
                      className={`code-yaml-chip-btn${methodFilter === method ? " active" : ""}`}
                      data-method={method.toLowerCase()}
                      aria-pressed={methodFilter === method}
                      onClick={() => setMethodFilter(method)}
                    >
                      {method}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {filteredGroups.length === 0 ? (
              <p className="code-yaml-empty-filter">{t("codeReview.yaml.noFilterMatches")}</p>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.untagged ? "__untagged__" : group.name} className="code-yaml-tag-group">
                  {(filteredGroups.length > 1 || !group.untagged) && (
                    <div className="code-yaml-tag-header">
                      <h3>{group.untagged ? t("codeReview.yaml.defaultGroup") : group.name}</h3>
                      {group.description && (
                        <MarkdownContent text={group.description} onCopy={onCopy} className="code-yaml-markdown-compact" />
                      )}
                    </div>
                  )}
                  <div className="code-yaml-endpoint-list">
                    {group.endpoints.map((endpoint) => {
                      const jumpedHere = openedEndpoint?.id === endpoint.id
                        && openedEndpoint.atExpandRevision === expandDirective.revision;
                      return (
                        <EndpointCard
                          key={endpoint.id}
                          endpoint={endpoint}
                          defaultOpen={visibleEndpointCount <= 3 || Boolean(normalizedQuery)}
                          query={normalizedQuery}
                          forceOpenFromJump={jumpedHere}
                          jumpSeq={jumpedHere ? openedEndpoint.seq : 0}
                          expandDirective={expandDirective}
                          schemaNames={schemaNames}
                          onJumpSchema={handleJumpSchema}
                          onCopy={onCopy}
                          t={t}
                        />
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </section>
        )}

        {spec.schemas.length > 0 && (
          <section className="code-yaml-section" aria-labelledby={schemasHeadingId}>
            <div className="code-yaml-section-head">
              <h2 id={schemasHeadingId}>{t("codeReview.yaml.schemas")}</h2>
            </div>
            {filteredSchemas.length === 0 ? (
              <p className="code-yaml-empty-filter">{t("codeReview.yaml.noFilterMatches")}</p>
            ) : (
              <div className="code-yaml-schema-list">
                {filteredSchemas.map((entry) => {
                  const jumpedHere = openedSchema?.name === entry.name
                    && openedSchema.atExpandRevision === expandDirective.revision;
                  return (
                    <SchemaCard
                      key={entry.id}
                      entry={entry}
                      query={normalizedQuery}
                      forceOpenFromJump={jumpedHere}
                      jumpSeq={jumpedHere ? openedSchema.seq : 0}
                      expandDirective={expandDirective}
                      schemaNames={schemaNames}
                      onJumpSchema={handleJumpSchema}
                      t={t}
                    />
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

function YamlScalarValue({
  value,
  onCopy,
  t,
}: {
  value: unknown;
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const kind = scalarKind(value);
  const formatted = formatYamlScalar(value);
  if (isLongScalarString(value)) {
    return (
      <div className="code-yaml-multiline-block">
        <pre role="region" aria-label={t("codeReview.yaml.multilineValue")} tabIndex={0}>
          <code>{formatted}</code>
        </pre>
        <IconButton
          icon="copy"
          className="code-review-tool code-yaml-multiline-copy"
          label={t("codeReview.copy")}
          onClick={() => onCopy(formatted)}
        />
      </div>
    );
  }
  const isEmptyString = typeof value === "string" && value.length === 0;
  return (
    <span className="code-yaml-scalar" data-kind={kind} data-empty={isEmptyString ? "true" : undefined}>
      {isEmptyString ? '""' : formatted}
    </span>
  );
}

function YamlTreeNode({
  label,
  value,
  path,
  depth,
  query,
  ancestorMatched = false,
  expandDirective,
  ancestors,
  onCopy,
  t,
}: {
  label?: string;
  value: unknown;
  path: string;
  depth: number;
  query: string;
  ancestorMatched?: boolean;
  expandDirective: ExpandDirective;
  ancestors: readonly object[];
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const isCircular = typeof value === "object" && value !== null && ancestors.includes(value);
  const arrayValue = !isCircular && Array.isArray(value) ? (value as readonly unknown[]) : undefined;
  const objectValue = !isCircular && isPlainObject(value) ? value : undefined;
  const isArray = arrayValue !== undefined;
  const isObj = objectValue !== undefined;
  const tableData = useMemo(() => (arrayValue ? extractArrayTable(arrayValue) : undefined), [arrayValue]);
  const [preferTree, setPreferTree] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(TREE_PAGE_SIZE);

  const entryCount = arrayValue ? arrayValue.length : objectValue ? Object.keys(objectValue).length : 0;
  const controlKey = `${expandDirective.revision}:${query}`;
  const [localOverride, setLocalOverride] = useState<{ key: string; open: boolean }>();
  const directiveApplies = expandDirective.revision > 0 && expandDirective.forQuery === query;
  const defaultExpanded = depth === 0 || (depth === 1 && entryCount <= AUTO_EXPAND_CHILD_LIMIT);
  const baseOpen = directiveApplies
    ? expandDirective.mode === "all"
    : query
      ? true
      : defaultExpanded;
  const open = localOverride?.key === controlKey ? localOverride.open : baseOpen;

  if (isCircular) {
    return (
      <div className="code-yaml-tree-leaf">
        {label !== undefined && <span className="code-yaml-tree-key">{label}</span>}
        <span className="code-yaml-meta-pill code-yaml-meta-pill-warn">{t("codeReview.yaml.circularRef")}</span>
      </div>
    );
  }

  if (!isArray && !isObj) {
    const longString = isLongScalarString(value);
    const formatted = formatYamlScalar(value);
    const copyTargetName = label ?? (path || t("codeReview.yaml.rootValue"));
    const leaf = (
      <div className={`code-yaml-tree-leaf${longString ? " is-multiline" : ""}`}>
        <div className="code-yaml-tree-leaf-head">
          {label !== undefined && <span className="code-yaml-tree-key">{label}</span>}
          {!longString && <YamlScalarValue value={value} onCopy={onCopy} t={t} />}
          {!longString && (
            <button
              type="button"
              className="code-yaml-leaf-copy"
              aria-label={t("codeReview.yaml.copyValueFor", { key: copyTargetName })}
              onClick={() => onCopy(formatted)}
            >
              <ActionIcon name="copy" />
            </button>
          )}
        </div>
        {longString && <YamlScalarValue value={value} onCopy={onCopy} t={t} />}
      </div>
    );
    return label === undefined && depth === 0 ? <div className="code-yaml-tree-root">{leaf}</div> : leaf;
  }

  const nextAncestors = [...ancestors, value as object];
  const entries: { key: string; pathSegment: string | number; value: unknown }[] = arrayValue
    ? arrayValue.map((item, idx) => ({ key: `[${idx}]`, pathSegment: idx, value: item }))
    : Object.entries(objectValue!).map(([k, v]) => ({ key: k, pathSegment: k, value: v }));

  const selfMatched = Boolean(query && (ancestorMatched || (label && label.toLowerCase().includes(query))));
  const filteredEntries = query && !selfMatched
    ? entries.filter((entry) => matchesYamlQuery(entry.key, entry.value, query, new WeakSet()))
    : entries;

  const displayedEntries = filteredEntries.length > visibleLimit
    ? filteredEntries.slice(0, visibleLimit)
    : filteredEntries;
  const remainingCount = filteredEntries.length - displayedEntries.length;

  const badge = isArray
    ? t("codeReview.yaml.itemsCount", { count: entries.length })
    : t("codeReview.yaml.keysCount", { count: entries.length });

  const renderBody = () => {
    if (entries.length === 0) {
      return <p className="code-yaml-muted code-yaml-empty-container">{isArray ? "[]" : "{}"}</p>;
    }
    if (tableData && !preferTree && !query) {
      return (
        <div className="code-yaml-array-table-block">
          <div className="code-yaml-array-mode-bar">
            <button
              type="button"
              className="code-yaml-inline-copy"
              onClick={() => setPreferTree(true)}
            >
              <ActionIcon name="list" />
              <span>{t("codeReview.yaml.viewAsTree")}</span>
            </button>
          </div>
          <div className="code-yaml-table-wrap">
            <table className="code-yaml-table">
              <caption className="code-yaml-sr-only">{label ?? path}</caption>
              <thead>
                <tr>
                  {tableData.columns.map((column) => (
                    <th key={column} scope="col">{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableData.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {tableData.columns.map((column) => {
                      const cell = row[column];
                      return (
                        <td key={column}>
                          {cell === undefined
                            ? <span className="code-yaml-muted">—</span>
                            : <span className="code-yaml-scalar" data-kind={scalarKind(cell)}>{formatYamlScalar(cell)}</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      );
    }
    return (
      <div className="code-yaml-tree-children">
        {tableData && preferTree && !query && (
          <div className="code-yaml-array-mode-bar">
            <button
              type="button"
              className="code-yaml-inline-copy"
              onClick={() => setPreferTree(false)}
            >
              <ActionIcon name="table" />
              <span>{t("codeReview.yaml.viewAsTable")}</span>
            </button>
          </div>
        )}
        {displayedEntries.map((entry) => (
          <YamlTreeNode
            key={String(entry.pathSegment)}
            label={entry.key}
            value={entry.value}
            path={joinYamlPath(path, entry.pathSegment)}
            depth={depth + 1}
            query={query}
            ancestorMatched={selfMatched}
            expandDirective={expandDirective}
            ancestors={nextAncestors}
            onCopy={onCopy}
            t={t}
          />
        ))}
        {remainingCount > 0 && (
          <div className="code-yaml-load-more">
            <button
              type="button"
              className="code-yaml-inline-copy"
              onClick={() => setVisibleLimit((limit) => limit + TREE_PAGE_SIZE)}
            >
              {t("codeReview.yaml.showMoreItems", { count: Math.min(remainingCount, TREE_PAGE_SIZE), remaining: remainingCount })}
            </button>
            {remainingCount > TREE_PAGE_SIZE && (
              <button
                type="button"
                className="code-yaml-inline-copy"
                onClick={() => setVisibleLimit(filteredEntries.length)}
              >
                {t("codeReview.yaml.showAllItems", { count: filteredEntries.length })}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  // Root-level container renders its entries directly without an extra redundant wrapper
  if (label === undefined && depth === 0) {
    return <div className="code-yaml-tree-root">{renderBody()}</div>;
  }

  return (
    <details
      className="code-yaml-tree-branch"
      open={open}
      onToggle={(event) => setLocalOverride({ key: controlKey, open: event.currentTarget.open })}
    >
      <summary className="code-yaml-tree-summary">
        <span className="code-yaml-tree-key">{label}</span>
        <span className="code-yaml-container-badge">{badge}</span>
      </summary>
      <div className="code-yaml-tree-branch-body">
        {renderBody()}
      </div>
    </details>
  );
}

function YamlDocumentsTreeView({
  documents,
  query,
  expandDirective,
  onCopy,
  t,
}: {
  documents: YamlDocumentEntry[];
  query: string;
  expandDirective: ExpandDirective;
  onCopy: (text: string) => void;
  t: Translate;
}) {
  const normalizedQuery = query.trim().toLowerCase();
  const visibleDocs = useMemo(() => (
    normalizedQuery
      ? documents.filter((doc) => matchesYamlQuery(doc.label, doc.value, normalizedQuery, new WeakSet()))
      : documents
  ), [documents, normalizedQuery]);

  if (visibleDocs.length === 0) {
    return <p className="code-yaml-empty-filter">{t("codeReview.yaml.noFilterMatches")}</p>;
  }

  return (
    <div className="code-yaml-tree-view">
      {visibleDocs.map((doc) => (
        <section key={doc.index} className="code-yaml-doc-section">
          {documents.length > 1 && (
            <header className="code-yaml-doc-header">
              <h2>
                {t("codeReview.yaml.documentHeading", { index: doc.index + 1 })}
                {doc.label ? ` · ${doc.label}` : ""}
              </h2>
              <span className="code-yaml-meta-pill">
                {t("codeReview.yaml.nodesCount", { count: doc.nodeCount })}
              </span>
            </header>
          )}
          <YamlTreeNode
            value={doc.value}
            path=""
            depth={0}
            query={normalizedQuery}
            ancestorMatched={Boolean(normalizedQuery && doc.label && doc.label.toLowerCase().includes(normalizedQuery))}
            expandDirective={expandDirective}
            ancestors={[]}
            onCopy={onCopy}
            t={t}
          />
        </section>
      ))}
    </div>
  );
}

export function CodeYamlPreview({
  text,
  viewSwitcher,
  heading,
  onCopy,
  onSwitchToSource,
  outline,
  dock,
  footer,
  comparison,
}: {
  text: string;
  viewSwitcher?: ReactNode;
  heading: ReactNode;
  onCopy: (text: string) => void;
  onSwitchToSource?: () => void;
  outline?: ReactNode;
  dock?: ReactNode;
  footer?: ReactNode;
  comparison?: string;
}) {
  const { t } = useI18n();
  const filterId = useId();
  const parsed = useMemo(() => parseYamlPreview(text), [text]);
  const openApi = parsed.ok ? parsed.openApi : undefined;
  const [preferredMode, setPreferredMode] = useState<YamlVisualMode>("openapi");
  const activeMode: YamlVisualMode = openApi ? preferredMode : "tree";
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const [expandDirective, setExpandDirective] = useState<ExpandDirective>({ mode: "default", revision: 0, forQuery: "" });

  const copyLabel = t("codeReview.copy");
  const canFilter = parsed.ok && parsed.documents.length > 0;
  const statusKindLabel = openApi
    ? (openApi.format === "swagger2" ? `Swagger ${openApi.specVersion}` : `OpenAPI ${openApi.specVersion}`)
    : "YAML";

  return <>
    <div className="code-review-reader-toolbar">
      <div className="code-review-reader-context">
        {viewSwitcher}
        {heading}
      </div>
      <div className="code-review-reader-actions code-yaml-reader-actions" role="group" aria-label={t("codeReview.readerActions")}>
        {openApi && (
          <Segmented
            label={t("codeReview.yaml.visualMode")}
            className="code-review-view-mode code-yaml-mode-switcher"
            value={activeMode}
            onChange={setPreferredMode}
            options={[
              { value: "openapi", label: t("codeReview.yaml.modeApiDocs"), icon: "report" },
              { value: "tree", label: t("codeReview.yaml.modeStructure"), icon: "list" },
            ]}
          />
        )}
        {canFilter && (
          <div role="search" className="code-yaml-search">
            <label htmlFor={filterId} className="code-yaml-sr-only">
              {activeMode === "openapi" ? t("codeReview.yaml.filterApiLabel") : t("codeReview.yaml.filterYamlLabel")}
            </label>
            <ActionIcon name="search" className="code-yaml-search-icon" />
            <input
              id={filterId}
              type="search"
              className="code-yaml-search-input"
              value={query}
              placeholder={activeMode === "openapi" ? t("codeReview.yaml.filterApiPlaceholder") : t("codeReview.yaml.filterYamlPlaceholder")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        )}
        {canFilter && (
          <>
            <IconButton
              icon="expand"
              className="code-review-tool"
              label={t("codeReview.yaml.expandAll")}
              onClick={() => setExpandDirective((prev) => ({ mode: "all", revision: prev.revision + 1, forQuery: normalizedQuery }))}
            />
            <IconButton
              icon="collapse"
              className="code-review-tool"
              label={t("codeReview.yaml.collapseAll")}
              onClick={() => setExpandDirective((prev) => ({ mode: "none", revision: prev.revision + 1, forQuery: normalizedQuery }))}
            />
          </>
        )}
        <IconButton icon="copy" className="code-review-tool" label={copyLabel} onClick={() => onCopy(text)} />
      </div>
    </div>

    <div className="code-review-reader-body">
      <div className="code-review-yaml-frame">
        <article className="code-review-yaml-content" aria-label={t("codeReview.preview")} data-select-all-scope="true">
          {!parsed.ok ? (
            <div className="code-yaml-error-card" role="alert">
              <div className="code-yaml-error-head">
                <ActionIcon name="error" />
                <h2>{t("codeReview.yaml.parseErrorTitle")}</h2>
                {parsed.error.line !== undefined && (
                  <span className="code-yaml-meta-pill code-yaml-meta-pill-mono">
                    {parsed.error.column !== undefined
                      ? t("codeReview.yaml.errorLocation", { line: parsed.error.line, column: parsed.error.column })
                      : t("codeReview.yaml.errorLine", { line: parsed.error.line })}
                  </span>
                )}
              </div>
              <p className="code-yaml-error-reason">{parsed.error.reason ?? parsed.error.message}</p>
              {parsed.error.snippet && (
                <pre role="region" aria-label={t("codeReview.yaml.errorSnippet")} tabIndex={0} className="code-yaml-error-snippet">
                  <code>{parsed.error.snippet}</code>
                </pre>
              )}
              {onSwitchToSource && (
                <div className="code-yaml-error-actions">
                  <Button size="small" onClick={onSwitchToSource}>
                    {t("codeReview.yaml.switchToSource")}
                  </Button>
                </div>
              )}
            </div>
          ) : parsed.documents.length === 0 ? (
            <EmptyState
              className="code-review-placeholder"
              icon={<ActionIcon name="document" />}
              title={t("codeReview.yaml.emptyTitle")}
              actions={onSwitchToSource ? (
                <Button size="small" onClick={onSwitchToSource}>
                  {t("codeReview.yaml.switchToSource")}
                </Button>
              ) : undefined}
            />
          ) : activeMode === "openapi" && openApi ? (
            <OpenApiDocumentView
              spec={openApi}
              query={query}
              expandDirective={expandDirective}
              onCopy={onCopy}
              t={t}
            />
          ) : (
            <YamlDocumentsTreeView
              documents={parsed.documents}
              query={query}
              expandDirective={expandDirective}
              onCopy={onCopy}
              t={t}
            />
          )}
        </article>
      </div>
      {outline}
    </div>

    {dock}
    <div className="code-review-reading-status">
      {footer}
      {comparison && <span className="code-review-status-context">{comparison}</span>}
      {parsed.ok && activeMode === "openapi" && openApi && (
        <span>
          {t("codeReview.yaml.endpointsCount", { count: openApi.endpoints.length })}
          {openApi.schemas.length > 0 ? ` · ${t("codeReview.yaml.schemasCount", { count: openApi.schemas.length })}` : ""}
        </span>
      )}
      {parsed.ok && activeMode === "tree" && parsed.stats.documentCount > 0 && (
        <span>
          {parsed.stats.documentCount > 1
            ? `${t("codeReview.yaml.documentsCount", { count: parsed.stats.documentCount })} · ${t("codeReview.yaml.nodesCount", { count: parsed.stats.nodeCount })}`
            : t("codeReview.yaml.nodesCount", { count: parsed.stats.nodeCount })}
        </span>
      )}
      <span>{statusKindLabel}</span>
    </div>
  </>;
}
