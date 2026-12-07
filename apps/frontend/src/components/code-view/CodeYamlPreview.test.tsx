import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { isYamlPreviewable } from "./code-review-file-types";
import { CodeYamlPreview } from "./CodeYamlPreview";
import { extractArrayTable, parseYamlPreview } from "./yaml-preview-model";

const sampleOpenApiYaml = `openapi: 3.0.3
info:
  title: TikTok Live Agent API
  version: 0.1.0
  description: >-
    Read-only API for TikTok Live schedules and rooms.

    Supports **snake_case** query parameters and \`page_token\` pagination.
servers:
  - url: https://api.example.com/gateway/agent/tiktok-live
    description: Production gateway
components:
  securitySchemes:
    PortalToken:
      type: http
      scheme: bearer
      bearerFormat: JWT
  schemas:
    RoomSummary:
      type: object
      required:
        - room_id
      properties:
        room_id:
          type: string
          description: Unique live room identifier
        status:
          type: string
          enum: [scheduled, live, ended]
        parent:
          $ref: '#/components/schemas/RoomSummary'
    RoomListResponse:
      type: object
      properties:
        items:
          type: array
          items:
            $ref: '#/components/schemas/RoomSummary'
        has_more:
          type: boolean
tags:
  - name: Rooms
    description: Live room queries
paths:
  /rooms:
    get:
      tags: [Rooms]
      operationId: erp.tiktok_live.rooms.list
      summary: List live rooms
      description: Query rooms within a date window.
      parameters:
        - name: merchant_id
          in: query
          required: true
          description: Target merchant ID
          schema:
            type: string
        - name: limit
          in: query
          schema:
            type: integer
            minimum: 1
            maximum: 20
            default: 20
      responses:
        '200':
          description: Paginated room list
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/RoomListResponse'
  /rooms/{room_id}/notes:
    post:
      tags: [Rooms]
      operationId: erp.tiktok_live.rooms.add_note
      summary: Attach note
      parameters:
        - name: room_id
          in: path
          required: true
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                body:
                  type: string
      responses:
        '201':
          description: Created
`;

const sampleSwagger2Yaml = `swagger: "2.0"
info:
  title: Legacy Inventory API
  version: 1.2.0
host: inventory.internal
basePath: /v1
schemes: [https]
paths:
  /items:
    post:
      summary: Create item
      parameters:
        - in: body
          name: payload
          required: true
          schema:
            $ref: '#/definitions/Item'
      responses:
        '200':
          description: Created item
          schema:
            $ref: '#/definitions/Item'
definitions:
  Item:
    type: object
    properties:
      sku:
        type: string
`;

const sampleGenericYaml = `service: nodal-api
replicas: 3
enabled: true
release_date: 2026-11-01
notes: >-
  First paragraph of multi-line folded YAML text that exceeds one hundred and forty characters so it renders inside a dedicated readable multiline prose container.

  Second paragraph for verification.
ports:
  - name: http
    port: 8080
    protocol: TCP
  - name: grpc
    port: 9090
    protocol: TCP
`;

const multiDocYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-api
spec:
  replicas: 2
---
apiVersion: v1
kind: Service
metadata:
  name: web-api-svc
spec:
  type: ClusterIP
`;

function renderPreview(text: string, onCopy = vi.fn(), onSwitchToSource = vi.fn()) {
  return render(
    <CodeYamlPreview
      text={text}
      heading={<h2>spec.yaml</h2>}
      onCopy={onCopy}
      onSwitchToSource={onSwitchToSource}
    />,
  );
}

describe("yaml-preview-model", () => {
  it("recognizes .yaml and .yml paths as YAML previewable", () => {
    expect(isYamlPreviewable("docs/api/spec.yaml")).toBe(true);
    expect(isYamlPreviewable("docker-compose.yml")).toBe(true);
    expect(isYamlPreviewable("SPEC.YAML")).toBe(true);
    expect(isYamlPreviewable("README.md")).toBe(false);
    expect(isYamlPreviewable(".yaml")).toBe(false);
  });

  it("parses OpenAPI 3.0.3 specs with $ref resolution and circular protection", () => {
    const result = parseYamlPreview(sampleOpenApiYaml);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.openApi).toBeDefined();
    const spec = result.openApi!;
    expect(spec.format).toBe("openapi3");
    expect(spec.specVersion).toBe("3.0.3");
    expect(spec.title).toBe("TikTok Live Agent API");
    expect(spec.version).toBe("0.1.0");
    expect(spec.servers).toHaveLength(1);
    expect(spec.securitySchemes).toHaveLength(1);
    expect(spec.endpoints).toHaveLength(2);
    expect(spec.endpoints[0].operationId).toBe("erp.tiktok_live.rooms.list");
    expect(spec.endpoints[0].parameters).toHaveLength(2);
    expect(spec.schemas.map((s) => s.name)).toEqual(["RoomSummary", "RoomListResponse"]);
    const roomSummary = spec.schemas[0].schema;
    const parentProp = roomSummary.properties?.find((p) => p.name === "parent");
    expect(parentProp?.schema.refName).toBe("RoomSummary");
  });

  it("parses Swagger 2.0 specs including host, definitions, and body parameters", () => {
    const result = parseYamlPreview(sampleSwagger2Yaml);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.openApi?.format).toBe("swagger2");
    expect(result.openApi?.servers[0]?.url).toBe("https://inventory.internal/v1");
    expect(result.openApi?.endpoints[0]?.requestBody?.contents[0]?.schema?.refName).toBe("Item");
    expect(result.openApi?.schemas.map((s) => s.name)).toEqual(["Item"]);
  });

  it("parses multi-document YAML and infers K8s labels", () => {
    const result = parseYamlPreview(multiDocYaml);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.openApi).toBeUndefined();
    expect(result.documents).toHaveLength(2);
    expect(result.documents[0].label).toBe("Deployment / web-api");
    expect(result.documents[1].label).toBe("Service / web-api-svc");
  });

  it("handles circular YAML aliases without throwing", () => {
    const circularYaml = "node: &a\n  name: root\n  self: *a\n";
    const result = parseYamlPreview(circularYaml);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.documents).toHaveLength(1);
  });

  it("reports line and column for invalid YAML", () => {
    const result = parseYamlPreview("a: 1\nb: [unterminated\n");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.line).toBeGreaterThan(0);
    expect(result.error.message).toBeTruthy();
  });

  it("detects homogeneous scalar object arrays for table rendering", () => {
    const table = extractArrayTable([
      { name: "http", port: 8080 },
      { name: "grpc", port: 9090 },
    ]);
    expect(table?.columns).toEqual(["name", "port"]);
    expect(table?.rows).toHaveLength(2);
    expect(extractArrayTable([{ a: { nested: true } }, { a: { nested: false } }])).toBeUndefined();
  });

  it("handles unquoted numeric OpenAPI/Swagger versions and percent-encoded $ref pointers", () => {
    const numericSpec = `openapi: 3.1
info:
  title: Numeric Version API
  version: 1.0
components:
  schemas:
    Room Summary:
      type: object
      properties:
        id:
          type: string
paths:
  /room:
    get:
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Room%20Summary'
`;
    const parsed = parseYamlPreview(numericSpec);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.openApi?.specVersion).toBe("3.1");
    expect(parsed.openApi?.version).toBe("1");
    expect(parsed.openApi?.endpoints[0]?.responses[0]?.contents[0]?.schema?.refName).toBe("Room Summary");

    const numericSwagger = `swagger: 2.0
info:
  title: Numeric Swagger
  version: 2.0
paths: {}
`;
    const parsedSwagger = parseYamlPreview(numericSwagger);
    expect(parsedSwagger.ok).toBe(true);
    if (!parsedSwagger.ok) return;
    expect(parsedSwagger.openApi?.format).toBe("swagger2");
    expect(parsedSwagger.openApi?.specVersion).toBe("2.0");
  });

  it("does not swallow extra documents in multi-document YAML when doc 1 looks like OpenAPI", () => {
    const mixed = `openapi: 3.0.3
info:
  title: Doc One
paths: {}
---
kind: ConfigMap
metadata:
  name: extra-doc
`;
    const parsed = parseYamlPreview(mixed);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.documents).toHaveLength(2);
    expect(parsed.openApi).toBeUndefined();
  });
});

describe("CodeYamlPreview", () => {
  it("renders OpenAPI YAML as API Docs by default and switches to YAML Tree", () => {
    const onCopy = vi.fn();
    renderPreview(sampleOpenApiYaml, onCopy);

    const article = screen.getByRole("article", { name: "Preview" });
    expect(within(article).getByRole("heading", { level: 1, name: "TikTok Live Agent API" })).toBeVisible();
    expect(within(article).getByText("v0.1.0")).toBeVisible();
    expect(within(article).getAllByText("erp.tiktok_live.rooms.list").length).toBeGreaterThan(0);
    expect(within(article).getByText("merchant_id")).toBeVisible();

    // Filter by HTTP method POST
    const methodGroup = screen.getByRole("group", { name: "Filter by HTTP method" });
    fireEvent.click(within(methodGroup).getByRole("button", { name: "POST" }));
    expect(within(article).queryByText("List live rooms")).not.toBeInTheDocument();
    expect(within(article).getByText("Attach note")).toBeVisible();

    // Switch to YAML Tree mode
    fireEvent.click(screen.getByRole("button", { name: "YAML Tree" }));
    expect(within(article).queryByRole("heading", { level: 1, name: "TikTok Live Agent API" })).not.toBeInTheDocument();
    expect(within(article).getByText("openapi")).toBeVisible();
    expect(within(article).getByText("3.0.3")).toBeVisible();
  });

  it("renders generic YAML with tabular array support and tree toggle", () => {
    renderPreview(sampleGenericYaml);

    const article = screen.getByRole("article", { name: "Preview" });
    expect(screen.queryByRole("button", { name: "API Docs" })).not.toBeInTheDocument();
    expect(within(article).getByText("nodal-api")).toBeVisible();
    expect(within(article).getByText("2026-11-01")).toBeVisible();

    // Homogeneous array renders as a table by default, and can toggle to Tree view
    expect(within(article).getByRole("columnheader", { name: "protocol" })).toBeVisible();
    fireEvent.click(within(article).getByRole("button", { name: "Tree view" }));
    expect(within(article).queryByRole("columnheader", { name: "protocol" })).not.toBeInTheDocument();
    expect(within(article).getByRole("button", { name: "Table view" })).toBeVisible();
  });

  it("renders multi-document YAML sections and filters matching keys", () => {
    renderPreview(multiDocYaml);

    const article = screen.getByRole("article", { name: "Preview" });
    expect(within(article).getByRole("heading", { name: /Deployment \/ web-api/ })).toBeVisible();
    expect(within(article).getByRole("heading", { name: /Service \/ web-api-svc/ })).toBeVisible();

    const filterInput = screen.getByLabelText("Filter YAML keys and values");
    fireEvent.change(filterInput, { target: { value: "ClusterIP" } });
    expect(within(article).queryByRole("heading", { name: /Deployment \/ web-api/ })).not.toBeInTheDocument();
    expect(within(article).getByRole("heading", { name: /Service \/ web-api-svc/ })).toBeVisible();
  });

  it("shows diagnostic card with Switch to Source action on invalid YAML", () => {
    const onSwitchToSource = vi.fn();
    renderPreview("info:\n  title: [broken\n", vi.fn(), onSwitchToSource);

    expect(screen.getByRole("alert")).toHaveTextContent("Could not parse YAML");
    fireEvent.click(screen.getByRole("button", { name: "Switch to Source" }));
    expect(onSwitchToSource).toHaveBeenCalledTimes(1);
  });

  it("never nests interactive buttons inside <summary> and lets Collapse All close jumped schemas", () => {
    const { container } = renderPreview(sampleOpenApiYaml);

    // Ensure no <button> or <a> is nested inside any <summary>
    const nestedButtons = container.querySelectorAll("summary button, summary a");
    expect(nestedButtons).toHaveLength(0);

    // Jump to RoomListResponse schema via $ref button
    const refButtons = screen.getAllByRole("button", { name: "$ref RoomListResponse" });
    fireEvent.click(refButtons[0]);

    const schemaDetails = container.querySelector<HTMLDetailsElement>('[data-openapi-anchor="openapi-schema-RoomListResponse"]');
    expect(schemaDetails?.open).toBe(true);

    // Collapse all should collapse even the previously jumped schema
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(schemaDetails?.open).toBe(false);
  });

  it("preserves full descendant subtree when searching by parent key and honors Collapse All while filtering", () => {
    const { container } = renderPreview(multiDocYaml);

    const filterInput = screen.getByLabelText("Filter YAML keys and values");
    fireEvent.change(filterInput, { target: { value: "metadata" } });

    const article = screen.getByRole("article", { name: "Preview" });
    // Searching parent key "metadata" must still show its child key/value "name: web-api"
    expect(within(article).getByText("web-api")).toBeVisible();
    expect(within(article).getByText("web-api-svc")).toBeVisible();

    // Collapse all must work even while query is active
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    const openBranches = container.querySelectorAll("details.code-yaml-tree-branch[open]");
    expect(openBranches).toHaveLength(0);
  });

  it("renders empty strings visibly, supports root scalar YAML, and paginates large containers", () => {
    const onCopy = vi.fn();
    const { unmount } = renderPreview('empty_token: ""\n', onCopy);
    expect(screen.getByText('""')).toBeVisible();
    unmount();

    const onCopyRoot = vi.fn();
    const { unmount: unmountRoot } = renderPreview("hello-root\n", onCopyRoot);
    expect(screen.getByText("hello-root")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Copy value for document root" }));
    expect(onCopyRoot).toHaveBeenCalledWith("hello-root");
    unmountRoot();

    const largeLines = Array.from({ length: 240 }, (_, i) => `key_${i}: value_${i}`).join("\n");
    renderPreview(largeLines);
    expect(screen.getByText("key_0")).toBeVisible();
    expect(screen.queryByText("key_239")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 40 more (40 remaining)" }));
    expect(screen.getByText("key_239")).toBeVisible();
  });
});
