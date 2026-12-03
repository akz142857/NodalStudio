import type {
  ExecuteMySqlEventDdlInput,
  MySqlEventAction,
  MySqlEventIntervalOffset,
  MySqlEventScheduleSpec,
  MySqlEventSpec,
  MySqlEventTargetStatus,
  ProgramDefinition,
} from "../../platform/types";
import type { SchemaDdlTarget } from "../../platform/schema-ddl";

export const MYSQL_EVENT_INTERVAL_UNITS = [
  "YEAR",
  "QUARTER",
  "MONTH",
  "DAY",
  "HOUR",
  "MINUTE",
  "WEEK",
  "SECOND",
  "MICROSECOND",
  "YEAR_MONTH",
  "DAY_HOUR",
  "DAY_MINUTE",
  "DAY_SECOND",
  "HOUR_MINUTE",
  "HOUR_SECOND",
  "MINUTE_SECOND",
  "DAY_MICROSECOND",
  "HOUR_MICROSECOND",
  "MINUTE_MICROSECOND",
  "SECOND_MICROSECOND",
] as const;

export type MySqlEventIntervalUnit = (typeof MYSQL_EVENT_INTERVAL_UNITS)[number];

const COMPOUND_INTERVAL_UNITS = new Set<string>([
  "YEAR_MONTH",
  "DAY_HOUR",
  "DAY_MINUTE",
  "DAY_SECOND",
  "HOUR_MINUTE",
  "HOUR_SECOND",
  "MINUTE_SECOND",
  "DAY_MICROSECOND",
  "HOUR_MICROSECOND",
  "MINUTE_MICROSECOND",
  "SECOND_MICROSECOND",
]);

export function quoteMySqlIdent(ident: string): string {
  return `\`${ident.replaceAll("`", "``")}\``;
}

export function quoteMySqlString(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

export function isCurrentUserDefiner(definer?: string | null): boolean {
  const trimmed = definer?.trim() ?? "";
  return trimmed.length === 0 || /^CURRENT_USER(?:\s*\(\s*\))?$/i.test(trimmed);
}

function unwrapDefinerPart(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    const inner = trimmed.slice(1, -1);
    return inner.length > 0 ? inner.replaceAll("``", "`") : undefined;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1);
    return inner.length > 0 ? inner.replaceAll("''", "'") : undefined;
  }
  if (
    trimmed.startsWith("`")
    || trimmed.endsWith("`")
    || trimmed.startsWith("'")
    || trimmed.endsWith("'")
  ) {
    return undefined;
  }
  return trimmed;
}

export function isValidMySqlDefiner(definer?: string | null): boolean {
  if (isCurrentUserDefiner(definer)) return true;
  const trimmed = definer!.trim();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex <= 0 || atIndex >= trimmed.length - 1) return false;
  return Boolean(
    unwrapDefinerPart(trimmed.slice(0, atIndex))
    && unwrapDefinerPart(trimmed.slice(atIndex + 1)),
  );
}

export function extractDefinerUser(definer?: string | null): string | undefined {
  if (isCurrentUserDefiner(definer)) return undefined;
  const trimmed = definer!.trim();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex > 0) {
    return unwrapDefinerPart(trimmed.slice(0, atIndex));
  }
  return unwrapDefinerPart(trimmed);
}

export function formatMySqlDefiner(definer?: string | null): string | undefined {
  if (isCurrentUserDefiner(definer)) return undefined;
  const trimmed = definer!.trim();
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex <= 0 || atIndex >= trimmed.length - 1) return undefined;
  const user = unwrapDefinerPart(trimmed.slice(0, atIndex));
  const host = unwrapDefinerPart(trimmed.slice(atIndex + 1));
  if (!user || !host) return undefined;
  return `${quoteMySqlIdent(user)}@${quoteMySqlIdent(host)}`;
}

export function normalizeMySqlTimestamp(value: string): string {
  const trimmed = value.trim();
  const isoLocal = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (isoLocal) {
    return `${isoLocal[1]} ${isoLocal[2]}:${isoLocal[3] ?? "00"}`;
  }
  return trimmed;
}

function formatTimestampExpr(value: string): string {
  const normalized = normalizeMySqlTimestamp(value);
  if (/^CURRENT_TIMESTAMP(?:\(\))?$/i.test(normalized)) {
    return "CURRENT_TIMESTAMP";
  }
  if (/^NOW\(\)$/i.test(normalized)) {
    return "NOW()";
  }
  return quoteMySqlString(normalized);
}

function formatIntervalQty(value: string, unit: string): string {
  const trimmed = value.trim();
  const normalizedUnit = unit.trim().toUpperCase();
  if (!COMPOUND_INTERVAL_UNITS.has(normalizedUnit) && /^\d+$/.test(trimmed)) {
    return trimmed;
  }
  return quoteMySqlString(trimmed);
}

function formatIntervalOffset(offset?: MySqlEventIntervalOffset | null): string {
  if (!offset) return "";
  const value = offset.value.trim();
  const unit = offset.unit.trim().toUpperCase();
  if (!value || !unit) return "";
  return ` + INTERVAL ${formatIntervalQty(value, unit)} ${unit}`;
}

export function formatMySqlSchedule(schedule: MySqlEventScheduleSpec): string {
  if (schedule.kind === "at") {
    const ts = formatTimestampExpr(schedule.timestamp || "CURRENT_TIMESTAMP");
    return `AT ${ts}${formatIntervalOffset(schedule.interval)}`;
  }
  const unit = schedule.intervalField.trim().toUpperCase() || "DAY";
  const value = formatIntervalQty(schedule.intervalValue.trim() || "1", unit);
  const parts = [`EVERY ${value} ${unit}`];
  if (schedule.starts?.trim()) {
    parts.push(`STARTS ${formatTimestampExpr(schedule.starts)}${formatIntervalOffset(schedule.startsInterval)}`);
  }
  if (schedule.ends?.trim()) {
    parts.push(`ENDS ${formatTimestampExpr(schedule.ends)}${formatIntervalOffset(schedule.endsInterval)}`);
  }
  return parts.join(" ");
}

function buildCreateOrAlterEvent(verb: "CREATE" | "ALTER", spec: MySqlEventSpec): string {
  const lines: string[] = [];
  const tz = spec.timeZone?.trim();
  if (tz) {
    lines.push(`SET SESSION time_zone = ${quoteMySqlString(tz)};`);
  }

  const definer = formatMySqlDefiner(spec.definer);
  const qualified = `${quoteMySqlIdent(spec.schema)}.${quoteMySqlIdent(spec.name)}`;
  lines.push(`${verb}${definer ? ` DEFINER = ${definer}` : ""} EVENT ${qualified}`);
  lines.push(`ON SCHEDULE ${formatMySqlSchedule(spec.schedule)}`);
  lines.push(`ON COMPLETION ${spec.onCompletion}`);
  lines.push(spec.status);
  if (spec.comment !== undefined && spec.comment !== null && (spec.comment.length > 0 || verb === "ALTER")) {
    lines.push(`COMMENT ${quoteMySqlString(spec.comment)}`);
  }

  const trimmedBody = spec.body.trim().replace(/;\s*$/, "");
  if (!trimmedBody) {
    lines.push("DO /* event body */;");
  } else if (trimmedBody.includes("\n") || /^BEGIN\b/i.test(trimmedBody)) {
    lines.push(`DO\n${trimmedBody};`);
  } else {
    lines.push(`DO ${trimmedBody};`);
  }

  return lines.join("\n");
}

export function buildMySqlEventDdl(action: MySqlEventAction): string {
  switch (action.kind) {
    case "create":
      return buildCreateOrAlterEvent("CREATE", action.spec);
    case "alter":
      return buildCreateOrAlterEvent("ALTER", action.spec);
    case "setStatus":
      return `ALTER EVENT ${quoteMySqlIdent(action.schema)}.${quoteMySqlIdent(action.name)}\n${action.status};`;
    case "drop":
      return `DROP EVENT ${quoteMySqlIdent(action.schema)}.${quoteMySqlIdent(action.name)};`;
  }
}

export function buildMySqlEventDdlInput(
  ddlTarget: Exclude<SchemaDdlTarget, { databaseType: "sqlite" }>,
  action: MySqlEventAction,
): ExecuteMySqlEventDdlInput {
  return {
    sourceId: ddlTarget.sourceId,
    databaseType: "mySql",
    host: ddlTarget.host,
    port: ddlTarget.port,
    database: ddlTarget.database,
    username: ddlTarget.username,
    profileUpdatedAt: ddlTarget.profileUpdatedAt,
    action,
  };
}

export function mapMySqlEventStatusToTarget(status?: string | null): MySqlEventTargetStatus {
  const normalized = status?.trim().toUpperCase();
  if (normalized === "DISABLED" || normalized === "DISABLE") return "DISABLE";
  if (normalized === "SLAVESIDE_DISABLED" || normalized === "DISABLE ON SLAVE") return "DISABLE ON SLAVE";
  return "ENABLE";
}

export function formatMySqlEventFromProgram(program: ProgramDefinition): string {
  const meta = program.eventMeta;
  if (!meta) {
    return program.definition ?? "";
  }
  const schedule: MySqlEventScheduleSpec = meta.scheduleType === "ONE TIME"
    ? {
        kind: "at",
        timestamp: meta.executeAt ?? "CURRENT_TIMESTAMP",
      }
    : {
        kind: "every",
        intervalValue: meta.intervalValue ?? "1",
        intervalField: meta.intervalField ?? "DAY",
        starts: meta.starts ?? null,
        ends: meta.ends ?? null,
      };
  return buildMySqlEventDdl({
    kind: "create",
    spec: {
      schema: program.key.schema,
      name: program.key.name,
      definer: meta.definer,
      schedule,
      onCompletion: meta.onCompletion,
      status: mapMySqlEventStatusToTarget(meta.status),
      comment: meta.comment,
      body: meta.body ?? "/* definition unavailable */",
      timeZone: meta.timeZone,
    },
  });
}
