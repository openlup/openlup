import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { transaction } from "./catalogPublicationFixture.js";
import {
  capturedAt, insertAdmissionCase, insertCoverageCase, insertSale, ledgerForward, scope, seedLedgerParents,
} from "./taxLedgerStorage.fixture.js";

it("guards fiscal evidence, closed values and owner keys in PostgreSQL", async () => {
  const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (!manifest) throw new Error("Complete manifest required");
  const position = manifest.forward.findIndex(unit => ledgerForward.test(unit.file));
  expect(position).toBeGreaterThan(0);
  const container = await runManagedCompatPostgres({ name: `tax-ledger-tap-${process.pid}`, password: "synthetic-conformance" });
  const url = new URL(container.connectionString);
  url.username = "supabase_admin";
  const bootstrap = new Pool({ connectionString: url.toString() });
  url.pathname = "/tax_ledger_proof";
  const owner = new Pool({ connectionString: url.toString() });
  try {
    await bootstrap.query(`DROP SCHEMA auth CASCADE; DROP OWNED BY anon,authenticated,service_role CASCADE;
      DROP ROLE anon,authenticated,service_role; CREATE ROLE service_role`);
    await bootstrap.query("CREATE DATABASE tax_ledger_proof WITH TEMPLATE template0");
    await owner.query("CREATE SCHEMA extensions; CREATE EXTENSION pgtap WITH SCHEMA extensions");
    for (const unit of [manifest.baseline, ...manifest.forward.slice(0, position + 1)]) {
      await owner.query(readFileSync(unit.file, "utf8"));
    }
    await transaction(owner, async db => {
      const { order, transition, calculation } = await seedLedgerParents(db);
      await db.query(insertSale, [order, calculation, transition, scope, capturedAt]);
      await db.query(insertAdmissionCase, [order, transition, calculation, capturedAt]);
      await db.query(insertCoverageCase, [calculation, capturedAt]);
      await db.query("SET LOCAL search_path=public,extensions");
      const lines: string[] = [];
      const tap = async (functionCall: string, values: readonly unknown[] = []) => {
        const { rows } = await db.query<{ line: string }>(`SELECT ${functionCall} AS line`, [...values]);
        lines.push(...rows.map(row => row.line));
      };
      await tap("no_plan()");
      const throws = (sql: string, code: string, label: string) =>
        tap("throws_ok($1,$2,$3,$4)", [sql, code, code === "22023" ? "tax_ledger_invalid" : null, label]);
      const lives = (sql: string, label: string) => tap("lives_ok($1,$2)", [sql, label]);
      const sale = (assignment: string) => `UPDATE public.tax_transactions SET ${assignment}`;
      const hold = (assignment: string) => `UPDATE public.tax_reporting_cases SET ${assignment} WHERE order_id IS NOT NULL`;
      const coverage = (assignment: string) => `UPDATE public.tax_reporting_cases SET ${assignment} WHERE order_id IS NULL`;
      const scopeAssignment = (value: unknown) => `scope='${JSON.stringify(value)}'::jsonb`;

      for (const value of [[], "text", null, { ...scope, email: "private@example.invalid" }]) {
        await throws(sale(scopeAssignment(value)), "22023", "stored_json_closed_keys_each_level rejects a non-object or extra key");
      }
      for (const key of ["adapter", "adapterVersion", "accountRef", "mode"] as const) {
        await throws(sale(`scope=scope-'${key}'`), "22023", `scope requires ${key}`);
        await throws(sale(scopeAssignment({ ...scope, [key]: { extra: "private" } })), "22023", `scope rejects a nested object at ${key}`);
      }
      for (const key of ["adapter", "adapterVersion", "accountRef"] as const) {
        await throws(sale(scopeAssignment({ ...scope, [key]: 123 })), "22023", `scope rejects a numeric value at ${key}`);
        await throws(sale(scopeAssignment({ ...scope, [key]: "private@example.invalid" })), "22023", `scope rejects a non-token value at ${key}`);
      }
      await throws(sale(scopeAssignment({ ...scope, mode: "other" })), "22023", "scope mode is closed");
      for (const column of ["installation_ref", "capture_evidence_ref"]) {
        await throws(sale(`${column}='private@example.invalid'`), "22023", `stored_values_allowed_key_controls restricts ${column}`);
        await throws(sale(`${column}=repeat('a',129)`), "22023", `${column} maximum is 128 characters`);
        await lives(sale(`${column}=repeat('a',128)`), `${column} accepts a 128-character token`);
      }
      await throws(sale("currency='xxx'"), "22023", "currency is three uppercase ASCII letters");
      for (const column of ["captured_at", "tax_date", "fiscal_valid_until"]) {
        await throws(sale(`${column}='2026-11-29T12:00:00.1234Z'`), "22023", `${column} rejects sub-millisecond precision`);
      }
      await throws(sale("captured_at='0001-01-01 BC'"), "22023", "instants start in year 0001");
      await throws(sale("captured_at='10000-01-01 00:00:00Z'"), "22023", "instants stop before year 10000");
      await throws(sale("tax_date='infinity'"), "22023", "instants cannot be infinite");
      await throws(sale("paid_minor=0"), "23514", "paid amount is positive");
      await throws(sale("paid_minor=2147483648"), "22003", "paid amount fits a PostgreSQL integer");
      await throws(sale("disposition='unknown'"), "23514", "sale disposition is closed");
      await throws(sale("state='posted'"), "23514", "sale state is closed");
      await throws(sale("state='closed_local'"), "23514", "required sale stays pending");
      await throws(sale("scope=NULL"), "23514", "adapter-backed sale requires scope");
      await lives(sale("state='closed_local', disposition='skip'"), "adapter scope survives a skipped sale");
      await lives(sale("scope=NULL, disposition='no_provider_posting'"), "fiscal local close accepts null scope");
      await throws(`INSERT INTO public.tax_transactions SELECT gen_random_uuid(),order_id,calculation_id,
        settlement_transition_id,capture_evidence_ref,installation_ref,scope,disposition,state,currency,
        paid_minor,captured_at,tax_date,fiscal_valid_until,created_at FROM public.tax_transactions`,
      "23505", "one sale per order");
      for (const key of ["order_id", "calculation_id", "settlement_transition_id"]) {
        await throws(sale(`${key}=gen_random_uuid()`), "23503", `sale ${key} references its owner`);
      }
      await throws(hold("case_key='raw case reference'"), "22023", "admission key is derived from the order");
      await throws(coverage(`case_key='tax-coverage.v1.' || '${order}'`), "22023", "coverage key is derived from the calculation");
      await throws("INSERT INTO public.tax_reporting_cases SELECT * FROM public.tax_reporting_cases", "23505", "one case per derived key");
      for (const key of ["calculation_id", "settlement_transition_id"]) {
        await throws(hold(`${key}=gen_random_uuid()`), "23503", `case ${key} references its owner`);
      }
      for (const [assignment, label] of [
        ["reason='unknown'", "case reasons are closed"],
        ["state='unknown'", "case states are closed"],
        ["settlement_transition_id=NULL", "an admission case has a transition"],
        ["reason='coverage_inconsistent'", "an order case is separate from coverage"],
        ["resolution='admitted'", "open cases have no resolution"],
        ["resolved_at='2026-11-29T12:00:00Z'", "open cases have no resolved instant"],
        ["attempts=-1", "attempts are nonnegative"],
        ["revision=0", "stored revisions are positive"],
      ]) await throws(hold(assignment), "23514", label);
      await throws(hold("next_check_at='2026-11-29T12:00:00.1234Z'"), "22023", "case check instants are exact milliseconds");
      await throws(coverage("next_check_at='2026-11-29T12:00:00Z'"), "23514", "coverage cases have no automatic recheck");
      await throws(hold("state='resolved',resolution='bad',resolved_at=TIMESTAMPTZ '2026-11-29T12:00:00Z'"), "23514", "resolutions are closed");
      await throws(hold("state='resolved'"), "23514", "resolved cases require a resolution");
      await throws(hold("state='resolved',resolution='admitted'"), "23514", "resolved cases require the decision instant");
      await lives(hold("state='resolved',resolution='admitted',resolved_at=TIMESTAMPTZ '2026-11-29T12:00:00Z'"), "admission can resolve");
      await throws(hold("next_check_at='2026-11-29T12:00:00Z'"), "23514", "resolved cases have no due time");
      await throws(hold("resolution='coverage_reconciled',resolving_calculation_id=calculation_id"), "23514", "the resolution follows the case kind");
      await lives(coverage("state='resolved',resolution='coverage_reconciled',resolved_at=TIMESTAMPTZ '2026-11-29T12:00:00Z',resolving_calculation_id=calculation_id"), "coverage resolution records its calculation FK");
      await throws(coverage("resolving_calculation_id=NULL"), "23514", "resolved coverage requires a resolving calculation");
      await throws(coverage("resolving_calculation_id=gen_random_uuid()"), "23503", "the resolving calculation must exist");
      await lives("INSERT INTO public.tax_ledger_activation VALUES ('2026-11-29T12:00:00Z')", "owner fixtures can plant activation");
      await throws("INSERT INTO public.tax_ledger_activation VALUES ('2026-11-30T00:00:00Z')", "23505", "activation is a singleton");
      await tap("finish()");
      expect(lines.filter(line => /^(?:not ok|# Looks like)/u.test(line))).toEqual([]);
      expect(lines.filter(line => /^ok \d+/u.test(line)).length).toBeGreaterThan(40);
    });
  } finally { await closePostgres(container, [bootstrap, owner]); }
}, postgresSetupTimeoutMs);
