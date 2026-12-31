import { describe, expect, it } from "vitest";
import type {
  ColumnDefinition,
  NetworkColumnMeta,
  QueryCell,
  TableDefinition,
  ViewDefinition,
} from "../../platform/types";
import {
  assessNetworkTableEditability,
  buildNetworkTableChanges,
  buildRowKeyPredicates,
  CHANGE_LIMIT,
  countNetworkDraftChanges,
  getCellEditBlockReason,
  isCellDirectlyEditable,
  isCellEligibleForFullFetch,
  isFloatDatabaseType,
  networkRowDraftId,
  networkValuesEqual,
  queryCellToNetworkValue,
  reviewRowKey,
  type NetworkRowDraft,
} from "./network-table-draft";

function makeColumn(overrides: Partial<ColumnDefinition> & { name: string }): ColumnDefinition {
  return {
    ordinalPosition: 1,
    formattedType: "text",
    typeSchema: "pg_catalog",
    typeName: "text",
    nullable: true,
    defaultValue: null,
    identity: null,
    generated: false,
    comment: null,
    ...overrides,
  };
}

function makeTable(overrides: Partial<TableDefinition> = {}): TableDefinition {
  return {
    key: { kind: "table", schema: "public", name: "orders" },
    tableKind: "ordinary",
    columns: [
      makeColumn({ name: "id", ordinalPosition: 1, formattedType: "bigint", typeName: "int8", nullable: false }),
      makeColumn({ name: "code", ordinalPosition: 2, formattedType: "varchar(64)", typeName: "varchar", nullable: false }),
      makeColumn({ name: "note", ordinalPosition: 3, formattedType: "text", typeName: "text", nullable: true }),
    ],
    primaryKey: { name: "orders_pkey", columns: ["id"] },
    foreignKeys: [],
    indexes: [],
    constraints: [],
    comment: null,
    ...overrides,
  };
}

const sampleView: ViewDefinition = {
  key: { kind: "view", schema: "public", name: "active_orders" },
  definition: "SELECT * FROM public.orders;",
  materialized: false,
  comment: null,
};

describe("assessNetworkTableEditability", () => {
  it("allows editing an ordinary PostgreSQL or MySQL table with a non-null primary key", () => {
    const table = makeTable();
    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table,
    })).toEqual({ editable: true, keyColumns: ["id"] });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "mySql",
      table,
    })).toEqual({ editable: true, keyColumns: ["id"] });
  });

  it("falls back to the first non-null non-partial unique index when primaryKey is absent", () => {
    const table = makeTable({
      primaryKey: null,
      indexes: [
        { name: "idx_partial", method: "btree", columns: ["code"], unique: true, primary: false, predicate: "code <> ''" },
        { name: "idx_nullable", method: "btree", columns: ["code", "note"], unique: true, primary: false, predicate: null },
        { name: "idx_code_unique", method: "btree", columns: ["code"], unique: true, primary: false, predicate: null },
      ],
    });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table,
    })).toEqual({ editable: true, keyColumns: ["code"] });
  });

  it("rejects unique indexes containing any nullable column", () => {
    const table = makeTable({
      primaryKey: null,
      indexes: [
        { name: "idx_nullable_unique", method: "btree", columns: ["code", "note"], unique: true, primary: false, predicate: null },
      ],
    });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "mySql",
      table,
    })).toEqual({ editable: false, reason: "noUniqueKey" });
  });

  it("accepts verified non-null unique keys from live catalog fallback", () => {
    const table = makeTable({ primaryKey: null, indexes: [] });
    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "mySql",
      table,
      verifiedUniqueKeys: [["note"], ["code"]],
    })).toEqual({ editable: true, keyColumns: ["code"] });
  });

  it("rejects views, foreign tables, PostgreSQL inherited tables, readOnlyLock, historyPreview, and Web Viewer", () => {
    const table = makeTable();

    expect(assessNetworkTableEditability({
      runtimeKind: "web",
      databaseType: "postgreSql",
      table,
    })).toEqual({ editable: false, reason: "webViewer" });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      historyPreview: true,
      databaseType: "postgreSql",
      table,
    })).toEqual({ editable: false, reason: "historyPreview" });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      readOnlyLock: true,
      databaseType: "postgreSql",
      table,
    })).toEqual({ editable: false, reason: "readOnlyLock" });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table: sampleView,
    })).toEqual({ editable: false, reason: "view" });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table: makeTable({ tableKind: "foreign" }),
    })).toEqual({ editable: false, reason: "foreignTable" });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table: makeTable({ includesInheritedRows: true }),
    })).toEqual({ editable: false, reason: "inheritedTable" });

    // MySQL ignores includesInheritedRows (PG-only concept).
    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "mySql",
      table: makeTable({ includesInheritedRows: true }),
    })).toEqual({ editable: true, keyColumns: ["id"] });
  });

  it("excludes binary and generated primary keys, falling back to a usable unique key or returning noUniqueKey", () => {
    const binaryPkWithFallback = makeTable({
      columns: [
        makeColumn({ name: "bin_id", ordinalPosition: 1, formattedType: "bytea", typeName: "bytea", nullable: false }),
        makeColumn({ name: "gen_id", ordinalPosition: 2, formattedType: "bigint", typeName: "int8", nullable: false, generated: true }),
        makeColumn({ name: "code", ordinalPosition: 3, formattedType: "varchar(64)", typeName: "varchar", nullable: false }),
      ],
      primaryKey: { name: "pk_bin", columns: ["bin_id"] },
      indexes: [
        { name: "idx_gen_unique", method: "btree", columns: ["gen_id"], unique: true, primary: false, predicate: null },
        { name: "idx_code_unique", method: "btree", columns: ["code"], unique: true, primary: false, predicate: null },
      ],
    });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "postgreSql",
      table: binaryPkWithFallback,
    })).toEqual({ editable: true, keyColumns: ["code"] });

    const binaryPkOnly = makeTable({
      columns: [
        makeColumn({ name: "bin_id", ordinalPosition: 1, formattedType: "varbinary(16)", typeName: "varbinary", nullable: false }),
        makeColumn({ name: "note", ordinalPosition: 2, formattedType: "text", typeName: "text", nullable: true }),
      ],
      primaryKey: { name: "PRIMARY", columns: ["bin_id"] },
      indexes: [],
    });

    expect(assessNetworkTableEditability({
      runtimeKind: "desktop",
      databaseType: "mySql",
      table: binaryPkOnly,
    })).toEqual({ editable: false, reason: "noUniqueKey" });
  });
});

describe("cell editability, type detection, and QueryCell conversion", () => {
  it("blocks generated, binary, and truncated cells from direct inline overwrite", () => {
    const plainText: QueryCell = { kind: "text", value: "hello", truncated: false };
    const truncatedText: QueryCell = { kind: "text", value: "long...", truncated: true };
    const truncatedJson: QueryCell = { kind: "json", value: { a: 1 }, truncated: true };
    const binaryCell: QueryCell = { kind: "binary", byteLength: 32 };

    expect(isCellDirectlyEditable(plainText, { generated: false, databaseType: "text" })).toBe(true);
    expect(getCellEditBlockReason(plainText, { generated: true, databaseType: "text" })).toBe("generated");
    expect(isCellDirectlyEditable(plainText, { generated: true, databaseType: "text" })).toBe(false);

    expect(getCellEditBlockReason(binaryCell, { generated: false, databaseType: "bytea" })).toBe("binary");
    expect(getCellEditBlockReason(plainText, { generated: false, databaseType: "BLOB" })).toBe("binary");
    expect(isCellEligibleForFullFetch(binaryCell, { generated: false, databaseType: "bytea" })).toBe(false);

    expect(getCellEditBlockReason(truncatedText, { generated: false, databaseType: "text" })).toBe("truncated");
    expect(isCellDirectlyEditable(truncatedText, { generated: false, databaseType: "text" })).toBe(false);
    expect(isCellEligibleForFullFetch(truncatedText, { generated: false, databaseType: "text" })).toBe(true);
    expect(isCellEligibleForFullFetch(truncatedJson, { generated: false, databaseType: "jsonb" })).toBe(true);
    expect(isCellEligibleForFullFetch(truncatedText, { generated: true, databaseType: "text" })).toBe(false);
  });

  it("identifies non-exact floating point column types across PostgreSQL and MySQL", () => {
    for (const type of ["float", "FLOAT", "float4", "float8", "REAL", "double", "DOUBLE PRECISION", "DOUBLE UNSIGNED", "float(10,2)"]) {
      expect(isFloatDatabaseType(type)).toBe(true);
    }
    for (const type of ["decimal(18,6)", "numeric", "bigint", "int4", "text", "jsonb"]) {
      expect(isFloatDatabaseType(type)).toBe(false);
    }
  });

  it("preserves exact BIGINT and DECIMAL text, JSON raw text, NULL vs empty string, and rejects truncated/binary", () => {
    expect(queryCellToNetworkValue({ kind: "text", value: "9223372036854775807", truncated: false }, "int8"))
      .toEqual({ kind: "number", value: "9223372036854775807" });
    expect(queryCellToNetworkValue({ kind: "text", value: "1234567890.123456789", truncated: false }, "DECIMAL(20,9)"))
      .toEqual({ kind: "number", value: "1234567890.123456789" });
    expect(queryCellToNetworkValue({ kind: "json", value: { ok: true }, raw: '{"ok": true}', truncated: false }, "jsonb"))
      .toEqual({ kind: "json", value: '{"ok": true}' });
    expect(queryCellToNetworkValue({ kind: "null" }, "text"))
      .toEqual({ kind: "null" });
    expect(queryCellToNetworkValue({ kind: "text", value: "", truncated: false }, "text"))
      .toEqual({ kind: "text", value: "" });
    expect(networkValuesEqual({ kind: "null" }, { kind: "text", value: "" })).toBe(false);
    expect(networkValuesEqual({ kind: "default" }, { kind: "null" })).toBe(false);
    expect(queryCellToNetworkValue({ kind: "text", value: "cut", truncated: true }, "text")).toBeUndefined();
    expect(queryCellToNetworkValue({ kind: "binary", byteLength: 8 }, "bytea")).toBeUndefined();
  });

  it("rejects row keys with null, binary, or truncated values", () => {
    const columns: NetworkColumnMeta[] = [
      { name: "id", databaseType: "int8", nullable: false },
      { name: "payload", databaseType: "bytea", nullable: false },
      { name: "slug", databaseType: "text", nullable: false },
    ];

    expect(buildRowKeyPredicates(["id"], columns, [{ kind: "null" }, { kind: "binary", byteLength: 4 }, { kind: "text", value: "a", truncated: false }]))
      .toBeUndefined();
    expect(buildRowKeyPredicates(["payload"], columns, [{ kind: "text", value: "1", truncated: false }, { kind: "binary", byteLength: 4 }, { kind: "text", value: "a", truncated: false }]))
      .toBeUndefined();
    expect(buildRowKeyPredicates(["slug"], columns, [{ kind: "text", value: "1", truncated: false }, { kind: "binary", byteLength: 4 }, { kind: "text", value: "cut", truncated: true }]))
      .toBeUndefined();

    const validKey = buildRowKeyPredicates(
      ["id"],
      columns,
      [{ kind: "text", value: "9007199254740993", truncated: false }, { kind: "binary", byteLength: 4 }, { kind: "text", value: "a", truncated: false }],
    );
    expect(validKey).toEqual([{ column: "id", databaseType: "int8", value: { kind: "number", value: "9007199254740993" } }]);
    expect(networkRowDraftId(validKey!)).toContain("9007199254740993");
  });
});

describe("buildNetworkTableChanges", () => {
  const columns: NetworkColumnMeta[] = [
    { name: "id", databaseType: "int8", nullable: false, generated: false },
    { name: "title", databaseType: "text", nullable: true, generated: false },
    { name: "score", databaseType: "float8", nullable: true, generated: false },
    { name: "raw_blob", databaseType: "bytea", nullable: true, generated: false },
    { name: "big_note", databaseType: "text", nullable: true, generated: false },
    { name: "computed", databaseType: "text", nullable: true, generated: true },
  ];

  it("serializes inserts, updates with optimistic originals + float skipOptimisticCheck, and deletes with safe expected originals", () => {
    const key = [{ column: "id", databaseType: "int8", value: { kind: "number" as const, value: "42" } }];
    const rowCells: QueryCell[] = [
      { kind: "text", value: "42", truncated: false },
      { kind: "text", value: "Old Title", truncated: false },
      { kind: "number", value: 3.14 },
      { kind: "binary", byteLength: 12 },
      { kind: "text", value: "trunc...", truncated: true },
      { kind: "text", value: "gen", truncated: false },
    ];

    const drafts = new Map<string, NetworkRowDraft>([
      [
        "new-1",
        {
          kind: "insert",
          fields: new Map([
            ["title", { kind: "text", value: "" }],
            ["score", { kind: "default" }],
            ["computed", { kind: "text", value: "ignored-generated" }],
          ]),
        },
      ],
      [
        "pk:42",
        {
          kind: "update",
          original: {
            key,
            cells: rowCells,
            fullCells: {
              big_note: { kind: "text", value: "Full untruncated note", truncated: false },
            },
          },
          fields: new Map([
            ["title", { kind: "null" }],
            ["score", { kind: "number", value: "6.28" }],
            ["big_note", { kind: "text", value: "Updated full note" }],
          ]),
        },
      ],
      [
        "pk:99",
        {
          kind: "delete",
          original: {
            key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "99" } }],
            cells: rowCells,
          },
        },
      ],
    ]);

    expect(countNetworkDraftChanges(drafts)).toEqual({ insertCount: 1, updateCount: 1, deleteCount: 1, total: 3 });

    const changes = buildNetworkTableChanges(drafts, columns);
    expect(changes).toEqual([
      {
        kind: "insert",
        fields: [
          { column: "title", databaseType: "text", value: { kind: "text", value: "" } },
          { column: "score", databaseType: "float8", value: { kind: "default" } },
        ],
      },
      {
        kind: "update",
        key,
        fields: [
          {
            column: "title",
            databaseType: "text",
            value: { kind: "null" },
            originalValue: { kind: "text", value: "Old Title" },
          },
          {
            column: "score",
            databaseType: "float8",
            value: { kind: "number", value: "6.28" },
            originalValue: { kind: "number", value: "3.14" },
            skipOptimisticCheck: true,
          },
          {
            column: "big_note",
            databaseType: "text",
            value: { kind: "text", value: "Updated full note" },
            originalValue: { kind: "text", value: "Full untruncated note" },
          },
        ],
      },
      {
        kind: "delete",
        key: [{ column: "id", databaseType: "int8", value: { kind: "number", value: "99" } }],
        // Only non-key, non-generated, non-float, non-binary, non-truncated original fields are included!
        expectedOriginalFields: [
          { column: "title", databaseType: "text", value: { kind: "text", value: "Old Title" } },
        ],
      },
    ]);
  });

  it("enforces CHANGE_LIMIT = 100 per batch", () => {
    expect(CHANGE_LIMIT).toBe(100);
    const drafts = new Map<string, NetworkRowDraft>();
    for (let i = 0; i <= CHANGE_LIMIT; i += 1) {
      drafts.set(`new-${i}`, {
        kind: "insert",
        fields: new Map([["title", { kind: "text", value: `row-${i}` }]]),
      });
    }
    expect(() => buildNetworkTableChanges(drafts, columns)).toThrow(/100/);
  });
});

it("only builds complete readback keys and uses the intended value for a changed key", () => {
  const id = { column: "id", databaseType: "int8", value: { kind: "number", value: "5" } } as const;
  const code = { column: "code", databaseType: "text", value: { kind: "text", value: "A" } } as const;
  const nextId = { ...id, value: { kind: "number", value: "7" } } as const;
  const columns = ["id", "code"];
  expect(reviewRowKey({ kind: "insert", fields: [code] }, columns)).toBeUndefined();
  expect(reviewRowKey({ kind: "insert", fields: [{ ...id, value: { kind: "default" } }, code] }, columns)).toBeUndefined();
  expect(reviewRowKey({ kind: "insert", fields: [code, id] }, columns)).toEqual([id, code]);
  expect(reviewRowKey({ kind: "update", key: [id, code], fields: [{ ...nextId, originalValue: id.value }] }, columns)).toEqual([nextId, code]);
  expect(reviewRowKey({ kind: "delete", key: [id, code] }, columns)).toEqual([id, code]);
});
