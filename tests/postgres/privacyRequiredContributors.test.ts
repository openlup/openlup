import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createPostgresPrivacyStore, createPostgresPrivacyUnitOfWork } from "@openlup/platform/identity";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { captureConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreCapture.js";
import { composeNativePrivacy } from "../../server/runtime/auth/privacyBinding.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { closePostgres, postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { createAccountMutationsTemplate, type AccountMutationsTemplate, type AccountProfile } from "./customerAccountMutations.fixture.js";

const forward = "db/platform/migrations/20261125300000_identity_privacy_required_contributors.sql";
const predecessor = "db/platform/migrations/20261125261000_subscription_activation_units.sql";
const currentForwardFiles = (readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null)?.forward
  .map(unit => unit.file) ?? [];
// The later search-path forward appends pg_temp to pinned function search paths, so the upgrade applies it after the declaration.
const searchPathForward = currentForwardFiles.find(file => file.endsWith("_function_search_path_pg_temp.sql"));
const expectedAppliedFromForward = currentForwardFiles.slice(currentForwardFiles.indexOf(forward));
const table = "public.identity_privacy_required_contributors";
const reader = "public.identity_privacy_required_contributor_ids()";
const owners = ["communication-events", "customer-billing", "customer-preferences", "customer-saved-addresses",
  "destination-documents", "destination-receipts", "fulfillment-parcel-contacts", "identity", "subscriptions", "tax-calculations"];
const currentOwners = owners;
const before = {
  legacy: "688c1dc9d230b0ebf778ccad4cc5b3b607dd6e894d874ba1c5f6b7a2f65c1423",
  bootstrap: "f810f58ff4b75fa1333aad6d7b597aadc75886529e59f76196deba9f81624004",
  separate: "e2be6c4ed06757ac358a20e7cf42ff2afce4cc013acb4271d7276b5fc8d3a8de",
  "admin-managed": "70d83896729151dd68876036fd20a38756615716a519aad0b162813eca6359d3",
  "admin-operator": "1499416892e792f02f456066b7ed11fd01ef15f525dcc930d827dae70a5f7deb",
};
const ledger = (db: Pool) => db.query("SELECT * FROM public.platform_schema_migrations ORDER BY position").then(result => result.rows);
const required = (db: Pool | PoolClient) => db.query<{ ids: string[] }>(`SELECT ${reader} AS ids`).then(result => result.rows[0].ids);

function prepareExactPrefix(root: string) {
  const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
  if (manifest?.schemaVersion !== 3) throw new Error("Expected the qualified platform manifest");
  manifest.objectInventorySha256 = before.legacy;
  manifest.qualified.objectInventorySha256 = { bootstrapMigrator: { withRestore: before.bootstrap }, separateMigrator: { withRestore: before.separate } };
  manifest.qualifiedAdmin.objectInventorySha256 = { installerManaged: before["admin-managed"], operatorProvisioned: before["admin-operator"] };
  for (const plan of [manifest, manifest.qualified, manifest.qualifiedAdmin]) {
    const end = plan.forward.findIndex(unit => unit.file === predecessor);
    expect(end).toBeGreaterThanOrEqual(0);
    plan.forward = plan.forward.slice(0, end + 1);
    for (const unit of [plan.baseline, ...plan.forward]) {
      const target = join(root, unit.file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(unit.file, target);
    }
  }
  mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config/platform-migration-manifest.json"), JSON.stringify(manifest));
}

const profiles = ["legacy", "bootstrap", "separate", "admin-managed", "admin-operator"] as const;
let sharedPrefixRoot: string | undefined;

function ensurePrefixRoot() {
  if (!sharedPrefixRoot) {
    const dir = mkdtempSync(join(tmpdir(), "privacy-declaration-prefix-"));
    try {
      prepareExactPrefix(dir);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    sharedPrefixRoot = dir;
  }
  return sharedPrefixRoot;
}

type ManagedCompatPostgres = Awaited<ReturnType<typeof runManagedCompatPostgres>>;

type PrefetchHandle =
  | { kind: "template"; template: AccountMutationsTemplate }
  | { kind: "tap"; container: ManagedCompatPostgres; owner: Pool; bootstrap: Pool };

async function disposeHandle(handle: PrefetchHandle) {
  if (handle.kind === "template") await handle.template.close();
  else await closePostgres(handle.container, [handle.owner, handle.bootstrap]);
}

function createRollingPrefetch(concurrency: number, entries: readonly { key: string; start: () => Promise<PrefetchHandle> }[]) {
  const factories = new Map(entries.map(entry => [entry.key, entry.start]));
  const pending = entries.map(entry => entry.key);
  const started = new Map<string, Promise<PrefetchHandle>>();
  let inFlight = 0;
  let closed = false;

  const launch = (key: string) => {
    const start = factories.get(key);
    if (!start || started.has(key)) return;
    inFlight += 1;
    const promise = start();
    promise.catch(() => {});
    started.set(key, promise);
  };

  const pump = () => {
    while (!closed && inFlight < concurrency && pending.length > 0) {
      launch(pending.shift()!);
    }
  };

  return {
    async take(key: string): Promise<{ value: PrefetchHandle; release: () => Promise<void> }> {
      if (!started.has(key)) {
        const index = pending.indexOf(key);
        if (index >= 0) pending.splice(0, index + 1);
        launch(key);
      }
      pump();
      let value: PrefetchHandle;
      try {
        value = await started.get(key)!;
      } catch (error) {
        started.delete(key);
        inFlight = Math.max(0, inFlight - 1);
        pump();
        throw error;
      }
      let released = false;
      return {
        value,
        release: async () => {
          if (released) return;
          released = true;
          started.delete(key);
          try {
            await disposeHandle(value);
          } finally {
            inFlight = Math.max(0, inFlight - 1);
            pump();
          }
        },
      };
    },
    async closeAll() {
      closed = true;
      pending.length = 0;
      const entries = [...started.entries()];
      started.clear();
      await Promise.allSettled(entries.map(async ([, promise]) => {
        const handle = await promise;
        await disposeHandle(handle);
      }));
    },
  };
}

const prefetch = createRollingPrefetch(2, [
  ...profiles.map(profile => ({
    key: `prefix:${profile}`,
    start: async (): Promise<PrefetchHandle> => ({
      kind: "template",
      template: await createAccountMutationsTemplate(profile, "privacy-prefix", ensurePrefixRoot()),
    }),
  })),
  ...[false, true].map(withServiceRole => ({
    key: `tap:${withServiceRole}`,
    start: async (): Promise<PrefetchHandle> => {
      const container = await runManagedCompatPostgres({ name: `privacy-declaration-tap-${withServiceRole}-${process.pid}`, password: "synthetic-conformance" });
      let owner: Pool | undefined;
      let bootstrap: Pool | undefined;
      try {
        owner = new Pool({ connectionString: container.connectionString });
        bootstrap = new Pool({ connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:") });
        return { kind: "tap", container, owner, bootstrap };
      } catch (error) {
        await closePostgres(container, [owner, bootstrap]);
        throw error;
      }
    },
  })),
]);

afterAll(async () => {
  try { await prefetch.closeAll(); }
  finally {
    if (sharedPrefixRoot) {
      rmSync(sharedPrefixRoot, { recursive: true, force: true });
      sharedPrefixRoot = undefined;
    }
  }
}, postgresSetupTimeoutMs);

it.each(profiles)(
  "installs the exact privacy declaration from a fresh and exact-predecessor %s chain and replays unchanged", async (profile: AccountProfile) => {
    let template: AccountMutationsTemplate | undefined;
    let prefixLease: { value: PrefetchHandle; release: () => Promise<void> } | undefined;
    try {
      template = await createAccountMutationsTemplate(profile, "privacy-fresh");
      const fresh = await template.clone();
      expect((await fresh.runtime.query("SELECT to_regprocedure($1) IS NOT NULL AS installed", [reader])).rows[0].installed).toBe(true);
      expect(await required(fresh.runtime)).toEqual(currentOwners);
      expect((await fresh.runner.apply()).applied).toEqual([]);
      if (profile === "separate") {
        await fresh.migrator.query(`GRANT SELECT (contributor_id) ON TABLE ${table} TO authenticated`);
        try { await expect(fresh.runner.apply()).rejects.toThrow(/object inventory SHA-256 mismatch/u); }
        finally { await fresh.migrator.query(`REVOKE SELECT (contributor_id) ON TABLE ${table} FROM authenticated`); }
        expect((await fresh.runner.apply()).applied).toEqual([]);
      }
      await template.close();
      template = undefined;
      prefixLease = await prefetch.take(`prefix:${profile}`);
      if (prefixLease.value.kind !== "template") throw new Error("Expected template prefetch handle");
      const upgrade = await prefixLease.value.template.clone();
      const original = await ledger(upgrade.owner);
      expect(original.at(-1)?.catalog_path).toBe(predecessor);
      expect((await upgrade.owner.query("SELECT to_regprocedure($1) AS reader", [reader])).rows[0].reader).toBeNull();
      const contactId = randomUUID(), actor = { principalId: randomUUID() }, idempotencyKey = randomUUID();
      const subject = { kind: "contact" as const, contactId };
      await upgrade.owner.query("INSERT INTO public.clients(id,email) VALUES ($1,'subject@example.invalid')", [contactId]);
      await upgrade.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'owner@example.invalid')", [actor.principalId]);
      await upgrade.owner.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES($1,'admin','active','legacy',now())", [actor.principalId]);
      const unitOfWork = createPostgresPrivacyUnitOfWork({ connectionString: "postgresql://unused.invalid/fixture" }, { poolFactory: () => upgrade.runtime });
      const { operations } = composeNativePrivacy({ store: createPostgresPrivacyStore(), unitOfWork });
      const capture = () => captureConnectedNativeStore({ sourceId: "privacy-upgrade", catalogueId: upgrade.inventory,
        maximumRows: 10_000, maximumBytes: 64 * 1024 * 1024, source: { async withSnapshot(work) {
          const client = await upgrade.owner.connect();
          try {
            await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
            return await work({ query: (sql, values) => client.query(sql, values ? [...values] : undefined) });
          } finally { try { await client.query("ROLLBACK"); } finally { client.release(); } }
        } },
      });
      try {
        for (const call of [() => operations.export(actor, subject), () => operations.erase(actor, { subject, idempotencyKey })]) {
          await expect(call()).rejects.toMatchObject({ code: "PRIVACY_ASSESSMENT_UNAVAILABLE", facts: { fix: expect.stringContaining("EXECUTE") } });
        }
        if (profile === "separate") await expect(capture()).rejects.toMatchObject({ code: "schema_conflict" });
        const applied = (await upgrade.runner.apply()).applied;
        expect(applied.slice(0, 2)).toEqual([forward, searchPathForward]);
        expect(applied).toEqual(expectedAppliedFromForward);
        expect((await ledger(upgrade.owner)).slice(0, original.length)).toEqual(original);
        expect(await required(upgrade.runtime)).toEqual(currentOwners);
        expect((await upgrade.runner.apply()).applied).toEqual([]);
        if (profile === "separate") await expect(capture()).resolves.toMatchObject({ requiredPrivacyContributorIds: currentOwners });
        await expect(operations.export(actor, subject)).resolves.toMatchObject({ missingContributors: [] });
        await expect(operations.erase(actor, { subject, idempotencyKey })).resolves.toMatchObject({ outcome: "ERASED" });
      } finally { await unitOfWork.close(); }
    } finally {
      await Promise.all([template?.close(), prefixLease?.release()]);
    }
  }, postgresSetupTimeoutMs,
);

it.each([false, true])("checks pgTAP privileges with managed-compatible defaults (service_role %s)", async withServiceRole => {
  const lease = await prefetch.take(`tap:${withServiceRole}`);
  if (lease.value.kind !== "tap") throw new Error("Expected tap prefetch handle");
  const { owner, bootstrap } = lease.value;
  let db: PoolClient | undefined;
  try {
    if (!withServiceRole) await bootstrap.query("DROP OWNED BY service_role CASCADE; DROP ROLE service_role");
    const definition = readFileSync(forward, "utf8");
    const defaults = () => bootstrap.query("SELECT * FROM pg_default_acl ORDER BY oid").then(result => result.rows);
    const initialDefaults = await defaults();
    await bootstrap.query("CREATE ROLE privacy_fixture_writer NOLOGIN; GRANT privacy_fixture_writer TO postgres");

    db = await owner.connect();
    const first = `INSERT INTO ${table}(contributor_id) VALUES ('fixture-first') ON CONFLICT (contributor_id) DO NOTHING`;
    const second = `INSERT INTO ${table}(contributor_id) VALUES ('fixture-second') ON CONFLICT (contributor_id) DO NOTHING`;
    const combined = [...owners, "fixture-first", "fixture-second"].sort();
    // Owner first: the declaration's initial seed also covers that installed owner.
    await db.query("BEGIN");
    await db.query(definition.replace("('subscriptions')", "('subscriptions'), ('fixture-first')"));
    expect(await required(db)).toEqual([...owners, "fixture-first"].sort());
    for (const statement of [second, first, second]) await db.query(statement);
    expect(await required(db)).toEqual(combined);
    await db.query("ROLLBACK");
    // Declaration first: the later owner forwards append, including replay in either order.
    await db.query(definition);
    await db.query("BEGIN");
    for (const statement of [first, second, second, first]) await db.query(statement);
    expect(await required(db)).toEqual(combined);
    await db.query("ROLLBACK");
    expect(await defaults()).toEqual(initialDefaults);
    await bootstrap.query("CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions");
    const output = await db.query(readFileSync("tests/postgres/fixtures/privacyRequiredContributors.sql", "utf8"));
    const lines = (Array.isArray(output) ? output : [output]).flatMap(result => result.rows.flatMap(row => Object.values(row).map(String)));
    expect(lines.filter(line => /^(?:not ok|# Looks like)/u.test(line))).toEqual([]);
    expect(lines.filter(line => /^ok \d+/u.test(line))).toHaveLength(10);
  } finally { db?.release(); await lease.release(); }
}, postgresSetupTimeoutMs);
