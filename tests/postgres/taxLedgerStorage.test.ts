import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { captureStoreJourney } from "../helpers/storeJourney.js";
import { transaction } from "./catalogPublicationFixture.js";
import { installAccountMutations, installAccountMutationsBeforeForward } from "./customerAccountMutations.fixture.js";
import {
  capturedAt, insertAdmissionCase, insertCoverageCase, insertSale, ledgerForward, scope, seedLedgerParents,
} from "./taxLedgerStorage.fixture.js";

const ledgerTables = ["tax_transactions", "tax_reporting_cases"] as const;
const activation = "SELECT public.tax_ledger_activation_v1() AS active";
const fixtureActivation = "2026-11-29T19:00:00.777Z";
const capture = (db: Pool, catalogueId: string) => captureStoreJourney(db, "tax-ledger", { catalogueId });

async function privacyDefinitions(db: Pool) {
  return (await db.query(`SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS body, p.proacl::text AS acl
    FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND p.proname ~ '^(identity_privacy_|tax_calculation_(guard|export|erase)_v1|commerce_destination_v2_(export|erase))'
    ORDER BY name`)).rows;
}

it("upgrades the measured native predecessor and restores ledger evidence with the target gate off", async () => {
  const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (manifest?.schemaVersion !== 3) throw new Error("Complete manifest required");
  const forwards = manifest.qualified.forward;
  const forward = forwards.find(unit => ledgerForward.test(unit.file))!;
  const predecessor = forwards.slice(0, forwards.indexOf(forward));
  expect(predecessor.map(unit => unit.file)).toContainEqual(expect.stringMatching(/_fulfillment_verified_dispatch\.sql$/u));
  expect(readFileSync(forward.file.replace("db/platform/migrations/", "packages/platform/sql/")))
    .toEqual(readFileSync(forward.file));

  const source = await installAccountMutationsBeforeForward(manifest, forward.file, "bootstrap", "tax-ledger-before");
  try {
    const parents = await transaction(source.owner, seedLedgerParents);
    const before = await capture(source.owner, source.inventory);
    const priorDefinitions = await privacyDefinitions(source.owner);
    expect(await source.runtime.query(activation).catch(error => ({ code: error.code }))).toEqual({ code: "42883" });
    expect(before.owned.some(entry => entry.table === "tax_transactions" || entry.table === "tax_reporting_cases")).toBe(false);
    expect(before.outsideProfileCensus.some(entry => entry.relation === "public.tax_ledger_activation")).toBe(false);
    await source.owner.query("CREATE TABLE public.tax_ledger_activation (activated_at timestamptz NOT NULL)");
    try {
      await expect(capture(source.owner, source.inventory)).rejects.toMatchObject({ code: "schema_conflict", table: "tax_ledger_activation" });
    } finally { await source.owner.query("DROP TABLE public.tax_ledger_activation"); }

    expect((await source.runner.apply()).applied).toContain(forward.file);
    expect(await source.runner.apply()).toEqual({ applied: [] });
    expect(await privacyDefinitions(source.owner)).toEqual(priorDefinitions);
    const empty = await capture(source.owner, source.inventory);
    expect(empty.requiredPrivacyContributorIds).toEqual(before.requiredPrivacyContributorIds);
    expect(JSON.stringify(empty.owned.slice(0, before.owned.length))).toBe(JSON.stringify(before.owned));
    expect(JSON.stringify(empty.compatible.tables)).toBe(JSON.stringify(before.compatible.tables));
    expect(empty.owned.slice(before.owned.length).map(({ table, rows }) => ({ table, rows })))
      .toEqual(ledgerTables.map(table => ({ table, rows: [] })));
    expect(empty.outsideProfileCensus).toContainEqual(expect.objectContaining({
      relation: "public.tax_ledger_activation", rows: "0", disposition: "intentionally-not-carried",
    }));
    await source.owner.query("ALTER TABLE public.tax_reporting_cases RENAME TO fixture_held_cases");
    try {
      await expect(capture(source.owner, source.inventory)).rejects.toMatchObject({ code: "schema_conflict", table: "tax_reporting_cases" });
    } finally { await source.owner.query("ALTER TABLE public.fixture_held_cases RENAME TO tax_reporting_cases"); }

    const { order, calculation, transition } = parents;
    await expect(source.owner.query(insertSale, [order, calculation, transition, { ...scope, accountRef: "not a token" }, capturedAt]))
      .rejects.toMatchObject({ code: "22023", message: "tax_ledger_invalid", detail: "/input" });
    await source.owner.query(insertSale, [order, calculation, transition, scope, capturedAt]);
    await source.owner.query(insertAdmissionCase, [order, transition, calculation, capturedAt]);
    await source.owner.query(insertCoverageCase, [calculation, capturedAt]);
    await source.owner.query("INSERT INTO public.tax_ledger_activation VALUES ($1)", [fixtureActivation]);
    expect((await source.runtime.query(activation)).rows).toEqual([{ active: true }]);
    const packet = await capture(source.owner, source.inventory);
    expect(packet.outsideProfileCensus).toContainEqual(expect.objectContaining({
      relation: "public.tax_ledger_activation", rows: "1", disposition: "intentionally-not-carried",
    }));
    expect(JSON.stringify(packet)).not.toContain(fixtureActivation.slice(0, 10) + "T19:00");
    expect(packet.owned.find(entry => entry.table === "tax_reporting_cases")?.rows)
      .toEqual(expect.arrayContaining([expect.stringContaining("9007199254740993")]));

    await source.owner.query("DELETE FROM public.tax_ledger_activation");
    const probeConflict = { code: "schema_conflict", table: "tax_ledger_activation_v1" };
    await source.owner.query("ALTER FUNCTION public.tax_ledger_activation_v1() RENAME TO fixture_ledger_activation");
    await expect(capture(source.owner, source.inventory)).rejects.toMatchObject(probeConflict);
    await source.owner.query("ALTER FUNCTION public.fixture_ledger_activation() RENAME TO tax_ledger_activation_v1");
    await source.owner.query("DROP FUNCTION public.tax_ledger_activation_v1()");
    await expect(capture(source.owner, source.inventory)).rejects.toMatchObject(probeConflict);
    await source.owner.query("CREATE FUNCTION public.tax_ledger_activation_v1() RETURNS integer LANGUAGE sql AS 'SELECT 0'");
    await expect(capture(source.owner, source.inventory)).rejects.toMatchObject(probeConflict);

    const target = await installAccountMutations("bootstrap", false, "tax-ledger-target");
    try {
      if (target.installation.generation !== "qualified-v2") throw new Error("Qualified runtime required");
      const { runtimeLogin } = target.installation;
      expect((await target.runtime.query("SELECT session_user AS login")).rows).toEqual([{ login: runtimeLogin }]);
      expect((await target.runtime.query(activation)).rows).toEqual([{ active: false }]);
      for (const table of [...ledgerTables, "tax_ledger_activation"]) {
        await expect(target.runtime.query(`SELECT * FROM public.${table}`)).rejects.toMatchObject({ code: "42501" });
      }
      await expect(target.runtime.query(insertSale, [order, calculation, transition, scope, capturedAt]))
        .rejects.toMatchObject({ code: "42501" });
      await expect(target.runtime.query("INSERT INTO public.tax_ledger_activation VALUES (now())"))
        .rejects.toMatchObject({ code: "42501" });
      const { rows } = await target.owner.query(`SELECT has_function_privilege($1,'public.tax_ledger_storage_guard_v1()','EXECUTE') AS guard,
        has_function_privilege('authenticated','public.tax_ledger_activation_v1()','EXECUTE') AS browser`, [runtimeLogin]);
      expect(rows).toEqual([{ guard: false, browser: false }]);

      const freshTarget = await capture(target.migrator, target.inventory);
      const input = { owner: target.migrator, installation: target.installation, packet, freshTarget };
      await expect(restoreConnectedNativeStore(input)).resolves.toMatchObject({ replayed: false, captureSha256: packet.sha256 });
      await expect(restoreConnectedNativeStore(input)).resolves.toMatchObject({ replayed: true, captureSha256: packet.sha256 });
      const restored = await capture(target.migrator, target.inventory);
      expect(JSON.stringify(restored.owned)).toBe(JSON.stringify(packet.owned));
      expect(restored.requiredPrivacyContributorIds).toEqual(packet.requiredPrivacyContributorIds);
      expect((await target.runtime.query(activation)).rows).toEqual([{ active: false }]);
      await target.owner.query("INSERT INTO public.tax_ledger_activation VALUES ($1)", ["2026-11-30T00:00:00Z"]);
      await expect(restoreConnectedNativeStore(input)).rejects.toMatchObject({ code: "unsupported_table", table: "public.tax_ledger_activation" });
    } finally { await target.close(); }
  } finally { await source.close(); }
}, postgresSetupTimeoutMs);
