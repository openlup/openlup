import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  restoreCompatiblePostgresRows,
  type CompatiblePostgresPacket,
  type CompatiblePostgresTable,
  type TransferPostgresQuery,
} from "../../src/portability/postgresRows.js";

const columns = [
  { name: "id", type: "uuid", key: true },
  { name: "amount_minor", type: "bigint", key: false },
  { name: "ratio", type: "numeric", key: false },
  { name: "active", type: "boolean", key: false },
  { name: "note", type: "text", key: false },
];

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function makePacket(table: CompatiblePostgresTable, rows: string[]): CompatiblePostgresPacket {
  const payload = {
    format: "openlup.compatible-rows.v1" as const,
    sourceId: "synthetic-source",
    catalogueId: "synthetic-catalogue",
    tables: [{ table, columns, rows }],
  };
  return { ...payload, sha256: digest(payload) };
}

function makeRow(index: number, overrides: Partial<{ amountMinorLiteral: string; ratioLiteral: string; active: boolean; note: string | null }> = {}): string {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const amount = overrides.amountMinorLiteral ?? "9007199254740993";
  const ratio = overrides.ratioLiteral ?? "12345678901234567890.12345";
  const active = overrides.active ?? (index % 2 === 0);
  const note = overrides.note === undefined ? (index % 3 === 0 ? null : `row-${index}`) : overrides.note;
  return `{"id":"${id}","amount_minor":${amount},"ratio":${ratio},"active":${String(active)},"note":${JSON.stringify(note)}}`;
}

function createHarness(options: {
  alreadyPresent?: (row: string) => boolean;
  readOverride?: (batch: string[]) => Array<{ ord: number; identical: boolean | null }>;
} = {}) {
  const insertBatches: string[][] = [];
  const readBatches: string[][] = [];
  const insertSqls: string[] = [];
  const readSqls: string[] = [];
  const db: TransferPostgresQuery = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<{ rows: Row[] }> {
      if (sql.includes("session_replication_role")) return { rows: [{ mode: "origin" } as unknown as Row] };
      if (sql.startsWith("SET LOCAL") || sql.startsWith("LOCK TABLE")) return { rows: [] };
      if (sql.includes("pg_catalog.pg_attribute")) {
        return { rows: columns.map(column => ({ ...column, generated: "", identity: "" })) as unknown as Row[] };
      }
      if (sql.includes("pg_catalog.pg_trigger")) return { rows: [] };
      if (sql.startsWith("INSERT")) {
        insertSqls.push(sql);
        const batch = values?.[0] as string[];
        insertBatches.push(batch);
        const insertedRows = batch
          .filter(row => !(options.alreadyPresent?.(row) ?? false))
          .map(() => ({ inserted: 1 }) as unknown as Row);
        return { rows: insertedRows };
      }
      if (sql.includes("to_jsonb(t) = u.elem")) {
        readSqls.push(sql);
        const batch = values?.[0] as string[];
        readBatches.push(batch);
        const rows = options.readOverride
          ? options.readOverride(batch)
          : batch.map((_, index) => ({ ord: index + 1, identical: true }));
        return { rows: rows as unknown as Row[] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return {
    db,
    target: { withTransaction: <T>(work: (tx: TransferPostgresQuery) => Promise<T>) => work(db) },
    insertBatches,
    readBatches,
    insertSqls,
    readSqls,
  };
}

describe("restoreCompatiblePostgresRows unnest batching", () => {
  it("skips INSERT and verification queries for empty rows while preserving checksum", async () => {
    const packet = makePacket("subscription_renewal_term_lines", []);
    const harness = createHarness();
    const result = await restoreCompatiblePostgresRows({
      target: harness.target,
      catalogueId: "synthetic-catalogue",
      packet,
    });
    expect(result).toEqual({ inserted: 0, replayed: 0, sha256: packet.sha256 });
    expect(harness.insertBatches).toEqual([]);
    expect(harness.readBatches).toEqual([]);
  });

  it("passes raw JSON strings in $1::jsonb[] preserving bigint, numeric, null, boolean and order", async () => {
    const rows = [
      makeRow(1, { amountMinorLiteral: "9007199254740993", ratioLiteral: "99.995", active: true, note: null }),
      makeRow(2, { amountMinorLiteral: "9007199254740995", ratioLiteral: "0.0001", active: false, note: "exact" }),
    ];
    const packet = makePacket("subscription_renewal_term_lines", rows);
    const harness = createHarness();

    const result = await restoreCompatiblePostgresRows({
      target: harness.target,
      catalogueId: "synthetic-catalogue",
      packet,
    });

    expect(result).toEqual({ inserted: 2, replayed: 0, sha256: packet.sha256 });
    expect(harness.insertSqls[0]).toContain("unnest($1::jsonb[]) WITH ORDINALITY");
    expect(harness.insertSqls[0]).toContain("ORDER BY u.ord ON CONFLICT DO NOTHING");
    expect(harness.readSqls[0]).toContain("unnest($1::jsonb[]) WITH ORDINALITY");
    expect(harness.readSqls[0]).toContain("ORDER BY u.ord");
    expect(harness.insertBatches).toEqual([rows]);
    expect(harness.readBatches).toEqual([rows]);
    expect(harness.insertBatches[0]![0]).toContain('"amount_minor":9007199254740993');
    expect(harness.insertBatches[0]![1]).toContain('"amount_minor":9007199254740995');
  });

  it("chunks into 200-row batches and accumulates inserted and replayed counts with parity", async () => {
    const rows = Array.from({ length: 405 }, (_, index) => makeRow(index + 1));
    const packet = makePacket("subscription_renewal_term_lines", rows);
    // Mark every 5th row as already present in target before batch restore.
    const harness = createHarness({
      alreadyPresent: row => {
        const match = /"note":"row-(\d+)"/.exec(row);
        return match ? Number(match[1]) % 5 === 0 : false;
      },
    });

    const result = await restoreCompatiblePostgresRows({
      target: harness.target,
      catalogueId: "synthetic-catalogue",
      packet,
    });

    expect(harness.insertBatches.map(batch => batch.length)).toEqual([200, 200, 5]);
    expect(harness.readBatches.map(batch => batch.length)).toEqual([200, 200, 5]);
    expect(harness.insertBatches.flat()).toEqual(rows);
    expect(result.inserted + result.replayed).toBe(405);
    const expectedReplayed = rows.filter(row => {
      const match = /"note":"row-(\d+)"/.exec(row);
      return match ? Number(match[1]) % 5 === 0 : false;
    }).length;
    expect(result).toEqual({ inserted: 405 - expectedReplayed, replayed: expectedReplayed, sha256: packet.sha256 });
  });

  it.each([
    { label: "false identical flag", override: () => [{ ord: 1, identical: false }, { ord: 2, identical: true }] },
    { label: "null identical flag (missing target row)", override: () => [{ ord: 1, identical: true }, { ord: 2, identical: null }] },
    { label: "truncated readback length", override: () => [{ ord: 1, identical: true }] },
    { label: "out-of-order ordinality", override: () => [{ ord: 2, identical: true }, { ord: 1, identical: true }] },
  ])("refuses target_conflict on $label", async ({ override }) => {
    const rows = [makeRow(1), makeRow(2)];
    const packet = makePacket("subscription_renewal_term_lines", rows);
    const harness = createHarness({ readOverride: override });

    await expect(restoreCompatiblePostgresRows({
      target: harness.target,
      catalogueId: "synthetic-catalogue",
      packet,
    })).rejects.toMatchObject({ code: "target_conflict", table: "subscription_renewal_term_lines" });
  });
});
