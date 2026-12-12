// Keep simple legacy IDs stable. A v2 ID contains no dot, so it cannot
// collide with ANY old schema.table key (even one starting with "v2_").
export function tableNodeId(schema: string, table: string): string {
  if (!schema.includes(".") && !table.includes(".")) return `${schema}.${table}`;
  return "v2_" + encodeURIComponent(JSON.stringify([schema, table])).replaceAll(".", "%2E");
}

export function uniqueLegacyIds(tables: readonly { schema: string; table: { key: { name: string } } }[]) {
  const owners = new Map<string, string | null>();
  for (const { schema, table } of tables) {
    const name = table.key.name;
    if (!schema.includes(".") && !name.includes(".")) continue;
    const legacy = `${schema}.${name}`;
    owners.set(legacy, owners.has(legacy) ? null : tableNodeId(schema, name));
  }
  const aliases = new Map<string, string>();
  for (const [legacy, id] of owners) if (id) aliases.set(id, legacy);
  return aliases;
}
