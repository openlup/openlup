import { captureCompatiblePostgresRows, restoreCompatiblePostgresRows, type CompatiblePostgresTable } from "@openlup/platform/portability";
import { createPlatformPostgresMigrationRunner } from "@openlup/platform/migrations";
import { createPostgresNativeCheckoutPersistence } from "@openlup/platform/commerce/server/native-checkout";
import { createPostgresSubscriptionCommands } from "@openlup/platform/subscriptions";
import type { SubscriptionCommand } from "@openlup/platform/subscriptions/contracts";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Pool, type PoolClient, type QueryConfig } from "pg";
import { aroundEach, expect, it } from "vitest";
import { catalogOriginBindings, catalogOriginCensus, catalogOriginCutoverPath, catalogOriginLock } from "../../scripts/migrations/native-store-admission.js";
import { readPlatformMigrationManifest, readPlatformMigrations, selectPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { sqlSha256 } from "../../scripts/reviewed-platform-forward.js";
import { connectedStoreAllowedInsertTriggers } from "../../server/adapters/postgres/connectedStoreDomains/index.js";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { closePostgres, postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { draftEffectCounts, ownerDraft, seedGovernedDraft } from "./catalogAdmissionOwnerWrite.fixture.js";
import {
  captureRestrictedStore,
  installRestrictedRestore,
  installRestrictedRestorePair,
  type RestrictedRestoreInstalled,
  type RestrictedRestoreMode,
} from "./m14RestrictedConnectedRestore.fixture.js";

const feedbackTable = "subscription_cancel_feedback";
const feedbackRoutine = "public.subscription_cancel_feedback_submit(uuid,uuid,text,boolean)";
const reason = "schedule";
const alternateReason = "other";
const packetDigest = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex");

function feedbackRuntime(installed: RestrictedRestoreInstalled): Pool {
  const url = new URL(installed.container.connectionString);
  url.username = installed.selection.runtimeLogin;
  const pool = new Pool({ connectionString: url.toString() });
  installed.pools.push(pool);
  return pool;
}

function commands(runtime: Pool) {
  return createPostgresSubscriptionCommands({
    lifecycleTerms: { pauseDays: 14, pauseMonths: 1, slideMinDays: 1, slideMaxDays: 30, orderNowDelayMinutes: 15, reactivateDelayDays: 1 },
    futureTerms: async () => { throw new Error("cancel has no future terms"); },
    async withTransaction(work) {
      const db = await runtime.connect();
      try {
        await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await work(db);
        await db.query("COMMIT");
        return result;
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    },
  });
}

async function cancelSubscription(owner: Pool, runtime: Pool) {
  const actorId = randomUUID();
  const { rows: [subject] } = await owner.query<{ id: string; client_id: string; requested_at: string }>(`WITH client AS (
    INSERT INTO public.clients(email,lifecycle_stage) VALUES($1,'lead') RETURNING id
  )
  INSERT INTO public.subscriptions(client_id,cadence_days,next_cycle_at)
    SELECT id,28,now()+interval '28 days' FROM client
    RETURNING id,client_id,now()::text AS requested_at`, [`${actorId}@example.invalid`]);
  const command = {
    actor: { kind: "customer", actorId, clientId: subject!.client_id },
    subscriptionId: subject!.id, idempotencyKey: randomUUID(), now: subject!.requested_at,
    action: "cancel", reason: null, survey: null, saveOffer: null, confirmedChargeTiming: false,
  } satisfies SubscriptionCommand;
  const receipt = await commands(runtime).apply(command);
  if (!("eventId" in receipt) || receipt.outcome !== "applied" || !receipt.eventId) {
    throw new Error("Fixture cancellation did not commit");
  }
  return { command, receipt, event: receipt.eventId, client: subject!.client_id };
}

async function submitFeedback(db: Pool | PoolClient, event: string, client: string, code: string | null, offered: boolean | null) {
  return (await db.query<{ status: string }>("SELECT public.subscription_cancel_feedback_submit($1,$2,$3,$4) AS status",
    [event, client, code, offered])).rows[0]!.status;
}

async function cancellationRows(owner: Pool, subscriptionId: string) {
  return (await owner.query(`SELECT to_jsonb(s)::text AS subscription,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id)::text FROM public.subscription_events e WHERE e.subscription_id=s.id) AS events,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id)::text FROM public.subscription_command_receipts r WHERE r.subscription_id=s.id) AS receipts
    FROM public.subscriptions s WHERE s.id=$1`, [subscriptionId])).rows;
}

async function verifyFeedbackAdmission(mode: RestrictedRestoreMode, expectCase: typeof expect) {
  const source = await installRestrictedRestore("neon", mode, "cancel-feedback", true, expectCase);
  try {
    const runtime = feedbackRuntime(source);
    const before = await cancelSubscription(source.owner, runtime);
    const { event, client, command, receipt } = before;
    const foreign = (await source.owner.query<{ id: string }>(
      "INSERT INTO public.clients(email,lifecycle_stage) VALUES('foreign@example.invalid','lead') RETURNING id")).rows[0]!.id;
    const wrongEvent = (await source.owner.query<{ id: string }>(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload)
      VALUES($1,'synthetic.retained','feedback-wrong-event','{}') RETURNING id`, [command.subscriptionId])).rows[0]!.id;
    const retained = await cancellationRows(source.owner, command.subscriptionId);

    const { rows: [acl] } = await source.owner.query(`SELECT c.relrowsecurity AS rls, p.prosecdef AS definer, p.proconfig,
      has_function_privilege($3::name,p.oid,'EXECUTE') AS runtime_execute,
      has_function_privilege('service_role',p.oid,'EXECUTE') AS service_execute,
      has_table_privilege($3::name,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime_table,
      has_table_privilege('service_role',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS service_table,
      EXISTS (SELECT FROM aclexplode(p.proacl) WHERE grantee=0) AS public_execute,
      EXISTS (SELECT FROM aclexplode(c.relacl) WHERE grantee=0) AS public_table
      FROM pg_proc p, pg_class c WHERE p.oid=$1::regprocedure AND c.oid=$2::regclass`,
    [feedbackRoutine, `public.${feedbackTable}`, source.selection.runtimeLogin]);
    expectCase(acl).toEqual({ rls: true, definer: true, proconfig: ["search_path=pg_catalog, pg_temp"],
      runtime_execute: true, service_execute: true, runtime_table: false, service_table: false, public_execute: false, public_table: false });
    expectCase((await runtime.query("SELECT current_user AS role")).rows).toEqual([{ role: source.selection.runtimeLogin }]);
    for (const statement of [
      "SELECT * FROM public.subscription_cancel_feedback",
      "INSERT INTO public.subscription_cancel_feedback (cancel_event_id,reason_code) VALUES (gen_random_uuid(),'schedule')",
      "UPDATE public.subscription_cancel_feedback SET reason_code='other'",
      "DELETE FROM public.subscription_cancel_feedback",
    ]) {
      await expectCase(runtime.query(statement)).rejects.toMatchObject({ code: "42501" });
    }
    const browser = await runtime.connect();
    try {
      for (const role of ["anon", "authenticated"]) {
        await browser.query(`SET ROLE ${role}`);
        await expectCase(submitFeedback(browser, event, client, reason, true)).rejects.toMatchObject({ code: "42501" });
        await expectCase(browser.query("SELECT * FROM public.subscription_cancel_feedback")).rejects.toMatchObject({ code: "42501" });
      }
    } finally { await browser.query("RESET ROLE"); browser.release(); }

    for (const code of [null, "", "a".repeat(121), "Mixed_case", "a-b", "a\n", "ä"]) {
      expectCase(await submitFeedback(runtime, event, client, code, true)).toBe("invalid_reason");
    }
    const missingEvent = randomUUID();
    for (const [cancelEvent, owner] of [[wrongEvent, client], [missingEvent, client], [event, foreign]] as const) {
      expectCase(await submitFeedback(runtime, cancelEvent, owner, reason, true)).toBe("cancel_not_found");
    }
    expectCase(await submitFeedback(runtime, event, foreign, "Mixed_case", true)).toBe("invalid_reason");
    expectCase(await submitFeedback(runtime, missingEvent, client, "Mixed_case", true)).toBe("invalid_reason");
    for (const offered of [false, null]) {
      expectCase(await submitFeedback(runtime, event, client, reason, offered)).toBe("reason_not_offered");
    }
    expectCase((await source.owner.query("SELECT * FROM public.subscription_cancel_feedback")).rows).toEqual([]);

    await source.owner.query(`CREATE COLLATION public.feedback_loose
      (provider = icu, locale = 'und-u-ka-shifted-ks-level1', deterministic = false)`);
    const submitEquivalent = async (db: Pool | PoolClient, offered: boolean) => {
      const { rows: [result] } = await db.query<{ equal: boolean; status: string }>(`SELECT
        $3::text COLLATE public.feedback_loose = $4::text AS equal,
        public.subscription_cancel_feedback_submit($1,$2,$3::text COLLATE public.feedback_loose,$5) AS status`,
      [event, client, "sche_dule", reason, offered]);
      expectCase(result!.equal).toBe(true);
      return result!.status;
    };

    const writer = await runtime.connect();
    const same = await runtime.connect();
    const different = await runtime.connect();
    let attempts: Promise<PromiseSettledResult<string>[]> | undefined;
    try {
      await writer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      expectCase(await submitFeedback(writer, event, client, reason, true)).toBe("recorded");
      const pids = await Promise.all([same, different].map(async db => (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
      const { pid } = (await writer.query("SELECT pg_backend_pid() AS pid")).rows[0];
      attempts = Promise.allSettled([submitFeedback(same, event, client, reason, true), submitEquivalent(different, true)]);
      // An independent session can share both parent locks while the writer is open.
      const parents = await source.owner.query(`SELECT e.id FROM public.subscriptions s
        JOIN public.subscription_events e ON e.subscription_id=s.id
        WHERE s.id=$1 AND e.id=$2 FOR SHARE OF s,e NOWAIT`, [command.subscriptionId, event]);
      expectCase(parents.rows).toEqual([{ id: event }]);
      // The rivals have reached INSERT on the sidecar before waiting for the writer.
      await expectCase.poll(async () => (await source.owner.query(`SELECT count(*)::int AS waiting FROM unnest($1::int[]) waiting(pid)
        WHERE $2::int=ANY(pg_blocking_pids(waiting.pid)) AND EXISTS (SELECT 1 FROM pg_locks l
          WHERE l.pid=waiting.pid AND l.relation='public.subscription_cancel_feedback'::regclass
          AND l.mode='RowExclusiveLock' AND l.granted)`, [pids, pid])).rows[0].waiting).toBe(2);
      await writer.query("COMMIT");
      expectCase(await attempts).toEqual([{ status: "fulfilled", value: "replayed" }, { status: "fulfilled", value: "reason_conflict" }]);
    } finally {
      await writer.query("ROLLBACK");
      await attempts;
      for (const db of [writer, same, different]) db.release();
    }
    const stored = (await source.owner.query("SELECT * FROM public.subscription_cancel_feedback")).rows;
    expectCase(stored).toEqual([{ cancel_event_id: event, reason_code: reason, recorded_at: expectCase.any(Date) }]);
    expectCase(await submitFeedback(runtime, event, client, reason, false)).toBe("replayed");
    expectCase(await submitEquivalent(runtime, false)).toBe("reason_conflict");
    expectCase(await submitFeedback(runtime, event, client, alternateReason, false)).toBe("reason_conflict");
    expectCase(await submitFeedback(runtime, event, foreign, reason, true)).toBe("cancel_not_found");
    expectCase((await source.owner.query("SELECT * FROM public.subscription_cancel_feedback")).rows).toEqual(stored);
    expectCase(await commands(runtime).apply(command)).toEqual({ ...receipt, outcome: "replayed" });
    expectCase(await cancellationRows(source.owner, command.subscriptionId)).toEqual(retained);
  } finally { await closePostgres(source.container, source.pools); }
}

const activeSerialFixtures = new Set<Promise<void>>();
const activeConcurrentFixtures = new Set<Promise<void>>();

aroundEach(async (runTest, { signal, task }) => {
  // Vitest can time out the case without cancelling its database work.
  await Promise.all(activeSerialFixtures);
  if (!task.concurrent) await Promise.all(activeConcurrentFixtures);
  signal.throwIfAborted();
  await runTest();
}, postgresSetupTimeoutMs);

restoreTest("re-qualifies a governed cutover under the six locks before writing its ledger row", async () => {
  const fixture = await installRestrictedRestore("neon", "installer-managed", "cutover", false, expect,
    ["-c", "wal_level=logical", "-c", "max_wal_senders=2", "-c", "max_logical_replication_workers=0"]);
  const root = fixture.pools[0]!;
  try {
    const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
    if (manifest?.schemaVersion !== 3) throw new Error("Cutover proof requires the complete platform manifest");
    const migrations = readPlatformMigrations(process.cwd());
    const inventory = "cutover transaction witness";
    const beforeCutover = ({ file }: { file: string }) =>
      file < catalogOriginCutoverPath || !/^db\/platform\/migrations\/\d/u.test(file);
    const catalogWithCutover = (probe?: { file: string; sha256: string; content: string }) => {
      const forwards = (units: typeof manifest.forward) => [
        ...units.filter(beforeCutover), ...(probe ? [{ file: probe.file, sha256: probe.sha256 }] : []),
      ];
      return {
        readMigrations: () => ({ ...migrations, migrations: [
          ...migrations.migrations.filter(beforeCutover), ...(probe ? [{ file: probe.file, content: probe.content }] : []),
        ] }),
        readManifest: () => ({ ...manifest, forward: forwards(manifest.forward),
          qualified: { ...manifest.qualified, forward: forwards(manifest.qualified.forward) },
          qualifiedAdmin: { ...manifest.qualifiedAdmin, forward: forwards(manifest.qualifiedAdmin.forward),
            objectInventorySha256: { ...manifest.qualifiedAdmin.objectInventorySha256, installerManaged: sqlSha256(inventory) } } }),
      };
    };
    await createPlatformPostgresMigrationRunner({ connectionString: fixture.container.connectionString }, {
      catalog: catalogWithCutover(), installation: fixture.selection, poolFactory: () => fixture.owner,
      catalogProjectionPayload: async () => inventory,
    }).apply();

    await root.query("CREATE DATABASE cutover_publisher");
    const publisher = new Pool({ connectionString: fixture.container.connectionStringFor("cutover_publisher") });
    fixture.pools.push(publisher);
    await publisher.query("CREATE TABLE public.commerce_orders(id uuid PRIMARY KEY); CREATE PUBLICATION cutover_publication FOR TABLE public.commerce_orders");
    await root.query(`CREATE SUBSCRIPTION cutover_subscription
      CONNECTION 'host=/var/run/postgresql dbname=cutover_publisher user=postgres' PUBLICATION cutover_publication
      WITH (create_slot=false, enabled=false, copy_data=false)`);
    await root.query("CREATE ROLE cutover_outsider NOINHERIT");
    await fixture.owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload)
      VALUES ('synthetic','10000000-0000-4000-8000-000000000001','synthetic.retained','cutover-snapshot','{"before":true}')`);

    const { rows: [guard] } = await fixture.owner.query<{ definition: string }>(
      "SELECT pg_get_functiondef('public.catalog_admission_owner_origin_guard()'::regprocedure) AS definition");
    const content = [catalogOriginLock, catalogOriginCensus, guard!.definition.replace("AS $function$", "AS $function$\n-- Fixture replacement.") + ";",
      catalogOriginBindings[0]!.enable,
      "UPDATE public.outbox_events SET payload = '{\"after\":true}' WHERE idempotency_key = 'cutover-snapshot';"].join("\n");
    const unit = { file: catalogOriginCutoverPath, sha256: sqlSha256(content) };
    const catalog = catalogWithCutover({ ...unit, content });
    const snapshot = async () => ({
      ledger: (await root.query("SELECT * FROM public.platform_schema_migrations ORDER BY position")).rows,
      guard: (await root.query("SELECT pg_get_functiondef('public.catalog_admission_owner_origin_guard()'::regprocedure) AS definition")).rows,
      modes: (await root.query("SELECT oid,tgenabled FROM pg_trigger WHERE tgrelid = ANY($1::regclass[]) ORDER BY oid",
        [catalogOriginBindings.map(binding => binding.table)])).rows,
      retained: (await root.query("SELECT * FROM public.outbox_events WHERE idempotency_key = 'cutover-snapshot'")).rows,
    });
    const before = await snapshot();
    const failurePrefix = `platform migration ${unit.file} failed: `;
    const refusal = expect.stringContaining("catalog_origin_cutover_authority_unverified");
    const faults = [
      ["enabled subscription", "ALTER SUBSCRIPTION cutover_subscription ENABLE", "ALTER SUBSCRIPTION cutover_subscription DISABLE",
        `${failurePrefix}catalog_origin_cutover_subscription_enabled. Logical subscription "cutover_subscription" is enabled for public.commerce_orders. Have the host administrator disable this subscription, or remove the guarded relations from its publications and refresh the subscription, before retrying.`,
        `SELECT s.subenabled AS observed FROM pg_subscription s JOIN pg_subscription_rel sr ON sr.srsubid=s.oid
          WHERE s.subname='cutover_subscription' AND sr.srrelid='public.commerce_orders'::regclass`],
      ["ordinary restore UPDATE", "GRANT UPDATE ON public.commerce_order_draft_receipts TO restore_s",
        "REVOKE UPDATE ON public.commerce_order_draft_receipts FROM restore_s", refusal,
        `SELECT has_table_privilege('restore_s','public.commerce_order_draft_receipts','UPDATE')
          AND NOT has_table_privilege('restore_s','public.commerce_order_draft_receipts','UPDATE WITH GRANT OPTION') AS observed`],
      ...(["SET", "USAGE", "ADMIN"] as const).map(privilege => [
        `control-plane ${privilege}`,
        `GRANT neon_superuser TO cutover_outsider WITH SET ${privilege === "SET"}, INHERIT ${privilege === "USAGE"}, ADMIN ${privilege === "ADMIN"}`,
        "REVOKE neon_superuser FROM cutover_outsider", refusal,
        `SELECT pg_has_role('cutover_outsider','neon_superuser','${privilege === "ADMIN" ? "MEMBER WITH ADMIN OPTION" : privilege}') AS observed`,
      ] as const),
      ["qualified role flags", "ALTER ROLE restore_r INHERIT", "ALTER ROLE restore_r NOINHERIT",
        expect.stringContaining("role_flags_differ_from_qualified_profile"), "SELECT rolinherit AS observed FROM pg_roles WHERE rolname='restore_r'"],
    ] as const;
    for (const [label, change, undo, expectedMessage, observation] of [...faults, ["clean", "", "", "", ""]] as const) {
      const observed = { locks: 0, ledgerWrites: 0 };
      const pool = {
        async connect() {
          const client = await fixture.owner.connect();
          return {
            async query(command: string | QueryConfig, values?: unknown[]) {
              if (typeof command === "string" && command.startsWith("INSERT INTO public.platform_schema_migrations")) observed.ledgerWrites++;
              const result = await client.query(command as string, values);
              if (command === content) {
                // A real forward has returned in this transaction. Entry admission has
                // succeeded and a peer can see all six locks before it changes authority.
                const { rows: [{ pid }] } = await client.query("SELECT pg_backend_pid() AS pid");
                const { rows: [{ held }] } = await root.query(`SELECT count(*)::int AS held FROM pg_locks
                  WHERE pid=$1 AND granted AND mode='ShareRowExclusiveLock' AND relation=ANY($2::regclass[])`,
                [pid, catalogOriginBindings.map(binding => binding.table)]);
                observed.locks = held;
                if (change) {
                  await root.query(change);
                  expect((await root.query(observation)).rows, label).toEqual([{ observed: true }]);
                }
              }
              return result;
            },
            release: client.release.bind(client),
          };
        },
      } as unknown as Pool;
      const runner = createPlatformPostgresMigrationRunner({ connectionString: fixture.container.connectionString }, {
        catalog, installation: fixture.selection, poolFactory: () => pool, catalogProjectionPayload: async () => inventory,
      });
      try {
        const result = await runner.apply().catch((error: unknown) => error);
        if (change) {
          expect(result, label).toBeInstanceOf(Error);
          expect(result, label).toHaveProperty("message", expect.stringContaining(failurePrefix));
          expect(result, label).toHaveProperty("message", expectedMessage);
          expect(observed, label).toEqual({ locks: 6, ledgerWrites: 0 });
          expect(await snapshot(), label).toEqual(before);
        } else {
          expect(result).toEqual({ applied: [unit.file] });
          expect(observed).toEqual({ locks: 6, ledgerWrites: 1 });
          const after = await snapshot();
          expect(after.ledger.slice(0, -1)).toEqual(before.ledger);
          expect(after.ledger.at(-1)).toMatchObject({ catalog_path: unit.file, sha256: unit.sha256 });
          expect(after.guard).not.toEqual(before.guard);
          expect(after.modes).not.toEqual(before.modes);
          expect(after.retained).toMatchObject([{ payload: { after: true } }]);
        }
      } finally {
        if (undo) await root.query(undo);
      }
    }
  } finally { await closePostgres(fixture.container, fixture.pools); }
}, postgresSetupTimeoutMs);

restoreTest("refuses each receipt provenance key on import and repeat before opening the target", async () => {
  const [source, target] = await installRestrictedRestorePair("neon", "installer-managed", "receipt-source", "receipt-target");
  try {
    const { original, profile } = await seedGovernedDraft(source.owner);
    const sku = profile.skuCodes[1];
    const money = (amountMinor: number) => ({ amountMinor, currency: "XTS" });
    const gross = money(1490), zero = money(0);
    const created = await createPostgresNativeCheckoutPersistence(source.owner).createOrderDraft({
      idempotencyKey: original.key,
      quoteSnapshot: { contractVersion: "commerce.v0", quote: { currency: "XTS", taxIncluded: true,
        context: { mode: "one_time", cadenceDays: null, promoCodes: [] },
        lines: [{ sku, productSlug: sku.toLowerCase(), quantity: 1, unitPriceGross: gross, lineSubtotalGross: gross,
          tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic",
            netAmount: gross, vatAmount: zero, grossAmount: gross } }],
        discounts: [], subtotalGross: gross, discountTotalGross: zero, shippingGross: zero,
        shippingDiscountGross: zero, totalGross: gross, netTotal: gross, taxTotal: zero } },
    }, { clientId: original.clientId });
    expect(created.orderDraft.replayed).toBe(false);

    const table = "commerce_order_draft_receipts";
    const key = "catalogAdmissionOwnerOrigin";
    const paths = [[key], ["orderDraft", key]];
    const clean = await captureRestrictedStore(source, "classic-receipt");
    const pristine = await captureRestrictedStore(target, "pristine-receipts");
    const rows = (capture: typeof clean) => capture.owned.find(entry => entry.table === table)!.rows;
    expect(rows(clean)).toHaveLength(1);
    expect(rows(pristine)).toEqual([]);
    const withReceipt = (capture: typeof clean, row: string) => {
      const copy = structuredClone(capture);
      rows(copy).splice(0, 1, row);
      const { sha256: _outer, compatible, ...rest } = copy;
      const { sha256: _inner, ...retained } = compatible;
      const body = { ...rest, compatible: { ...retained, sha256: packetDigest(retained) } };
      return { ...body, sha256: packetDigest(body) };
    };
    const faultBytes = async (store: RestrictedRestoreInstalled, path: string[]) => (await store.owner.query<{ row: string }>(`
      SELECT jsonb_set(to_jsonb(r), ARRAY['response_payload'] || $1::text[], 'null')::text AS row
      FROM public.commerce_order_draft_receipts r WHERE idempotency_key=$2`, [path, original.key])).rows[0]!.row;
    const retained = (capture: typeof clean) => [capture.compatible.tables, capture.owned];
    const input = { owner: target.owner, installation: target.selection, freshTarget: pristine };
    const refusal = { name: "PostgresTransferError", code: "unsupported_table", table,
      remedy: "This version cannot restore stamped governed drafts. Keep the capture for a version that supports their restore." };
    async function refusesBeforeConnecting(packet: typeof clean, freshTarget: typeof clean, before: typeof clean, connect: boolean) {
      let attempts = 0;
      const owner = { async connect() {
        attempts++;
        if (connect) return target.owner.connect();
        throw new Error("Unexpected target connection");
      } } as Pool;
      await expect.soft(restoreConnectedNativeStore({ ...input, owner, packet, freshTarget })).rejects.toMatchObject(refusal);
      expect.soft(attempts).toBe(0);
      expect(retained(await captureRestrictedStore(target, "receipt-refusal-check"))).toStrictEqual(retained(before));
    }
    const faulted = await Promise.all(paths.map(async path => withReceipt(clean, await faultBytes(source, path))));
    for (const packet of faulted) await refusesBeforeConnecting(packet, pristine, pristine, false);

    await expect(restoreConnectedNativeStore({ ...input, packet: clean })).resolves.toMatchObject({ replayed: false });
    const equalClean = await captureRestrictedStore(target, "clean-receipt-repeat");
    expect(retained(equalClean)).toStrictEqual(retained(clean));
    await expect(restoreConnectedNativeStore({ ...input, packet: clean })).resolves.toMatchObject({ replayed: true });
    for (const path of paths) {
      const freshTarget = withReceipt(pristine, await faultBytes(target, path));
      await refusesBeforeConnecting(clean, freshTarget, equalClean, true);
    }

    for (const [index, path] of paths.entries()) {
      const readMode = async () => (await target.owner.query<{ tgenabled: string }>(`SELECT tgenabled FROM pg_trigger
        WHERE tgrelid='public.commerce_order_draft_receipts'::regclass
          AND tgname='commerce_order_draft_receipts_catalog_owner_origin_guard'`)).rows[0]!.tgenabled;
      const mode = await readMode();
      expect(["O", "A"]).toContain(mode);
      const db = await target.owner.connect();
      try {
        await db.query("BEGIN");
        // Simulate retained data from an older writer and reinstall the trigger mode before restore.
        await db.query("ALTER TABLE public.commerce_order_draft_receipts DISABLE TRIGGER commerce_order_draft_receipts_catalog_owner_origin_guard");
        await db.query(`UPDATE public.commerce_order_draft_receipts
          SET response_payload=jsonb_set($1::jsonb,$2::text[],'null') WHERE idempotency_key=$3`,
        [JSON.parse(rows(equalClean)[0]!).response_payload, path, original.key]);
        await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        await db.query(`ALTER TABLE public.commerce_order_draft_receipts ENABLE ${mode === "A" ? "ALWAYS " : ""}TRIGGER commerce_order_draft_receipts_catalog_owner_origin_guard`);
        await db.query("COMMIT");
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
      expect(await readMode()).toBe(mode);
      const equalFaulted = await captureRestrictedStore(target, "faulted-receipt-repeat");
      const packet = faulted[index]!;
      expect(retained(equalFaulted)).toStrictEqual(retained(packet));
      await refusesBeforeConnecting(packet, pristine, equalFaulted, true);
    }
  } finally {
    await Promise.all([source, target].map(store => closePostgres(store.container, store.pools)));
  }
}, postgresSetupTimeoutMs);

function trackFixture(active: Set<Promise<void>>, work: () => Promise<void>) {
  const result = work();
  const drained = result.then(() => undefined, () => undefined);
  active.add(drained);
  void drained.then(() => active.delete(drained));
  return result;
}

function restoreTest(name: string, work: () => Promise<void>, timeout: number) {
  it(name, () => trackFixture(activeSerialFixtures, work), timeout);
}

// Use each case's own assertion context and wait for cleanup even after a case times out.
it.concurrent.for(["installer-managed", "operator-provisioned"] as const)(
  "cx1r_feedback_native_admission_and_replay (%s)", { timeout: postgresSetupTimeoutMs }, async (mode, { expect, onTestFinished }) => {
    const work = trackFixture(activeConcurrentFixtures, () => verifyFeedbackAdmission(mode, expect));
    onTestFinished(({ signal }) => signal.aborted ? work : undefined, postgresSetupTimeoutMs);
    await work;
  });

restoreTest("cx1r_feedback_retries_when_winner_is_deleted", async () => {
  const source = await installRestrictedRestore("neon", "operator-provisioned", "vanished-feedback");
  try {
    const runtime = feedbackRuntime(source);
    const { event, client } = await cancelSubscription(source.owner, runtime);
    // Test-only barrier after an INSERT that changed no rows.
    await source.owner.query(`CREATE FUNCTION public.pause_skipped_feedback_insert() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM inserted_feedback) THEN
          PERFORM pg_advisory_xact_lock(38145, 1);
        END IF;
        RETURN NULL;
      END;
      $$;
      CREATE TRIGGER pause_skipped_feedback_insert AFTER INSERT ON public.subscription_cancel_feedback
      REFERENCING NEW TABLE AS inserted_feedback FOR EACH STATEMENT
      EXECUTE FUNCTION public.pause_skipped_feedback_insert()`);
    const owner = await source.owner.connect();
    const writer = await runtime.connect();
    let pending: Promise<PromiseSettledResult<string>[]> | undefined;
    try {
      const { rows: [{ pid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
      await owner.query("SELECT pg_advisory_lock(38145, 1)");
      await owner.query("BEGIN");
      await owner.query("INSERT INTO public.subscription_cancel_feedback(cancel_event_id,reason_code) VALUES ($1,$2)", [event, reason]);
      pending = Promise.allSettled([submitFeedback(writer, event, client, alternateReason, true)]);
      await expect.poll(async () => (await owner.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting", [pid])).rows[0].waiting)
        .toBe(true);
      await owner.query("COMMIT");
      await expect.poll(async () => (await owner.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=$1
        AND locktype='advisory' AND NOT granted) AS paused`, [pid])).rows[0].paused).toBe(true);
      await owner.query("SET lock_timeout = '5s'");
      const erased = await owner.query("DELETE FROM public.subscription_cancel_feedback WHERE cancel_event_id=$1 RETURNING reason_code", [event]);
      expect(erased.rows).toEqual([{ reason_code: reason }]);
      await owner.query("SELECT pg_advisory_unlock(38145, 1)");
      expect(await pending).toEqual([{ status: "fulfilled", value: "recorded" }]);
      expect(await submitFeedback(writer, event, client, alternateReason, false)).toBe("replayed");
    } finally {
      await owner.query("ROLLBACK");
      await owner.query("SELECT pg_advisory_unlock(38145, 1)");
      await owner.query("RESET lock_timeout");
      await pending;
      owner.release();
      writer.release();
    }
  } finally { await closePostgres(source.container, source.pools); }
}, postgresSetupTimeoutMs);

restoreTest("cx1r_feedback_full_store_round_trip", async () => {
  const [source, target] = await installRestrictedRestorePair("neon", "operator-provisioned", "feedback-source", "feedback-target");
  try {
    const sourceRuntime = feedbackRuntime(source);
    const { event, client, command, receipt } = await cancelSubscription(source.owner, sourceRuntime);
    expect(await submitFeedback(sourceRuntime, event, client, reason, true)).toBe("recorded");
    await source.owner.query(`UPDATE public.subscription_cancel_feedback
      SET recorded_at=date_trunc('second',recorded_at)+interval '0.123456 seconds' WHERE cancel_event_id=$1`, [event]);
    const packet = await captureRestrictedStore(source, "cancel-feedback-source");
    const sidecar = packet.owned.find(entry => entry.table === feedbackTable)!;
    expect(sidecar.rows.map(row => JSON.parse(row))).toEqual([{
      cancel_event_id: event, reason_code: reason, recorded_at: expect.stringMatching(/\.123456\+00:00$/u),
    }]);
    const sourceEvents = packet.compatible.tables.find(entry => entry.table === "subscription_events")!;
    const sourceReceipts = packet.owned.find(entry => entry.table === "subscription_command_receipts")!;
    expect(sourceEvents.rows.map(row => JSON.parse(row).id)).toEqual([event]);
    expect(sourceReceipts.rows.map(row => JSON.parse(row).command_fingerprint)).toEqual([receipt.commandFingerprint]);

    const privateName = feedbackTable as unknown as CompatiblePostgresTable;
    const noDatabase = async () => { throw new Error("The public utility must refuse before connecting"); };
    await expect(captureCompatiblePostgresRows({
      source: { withSnapshot: noDatabase }, sourceId: packet.compatible.sourceId, catalogueId: source.inventory,
      tables: [privateName], maximumRows: 10, maximumBytes: 1024,
    })).rejects.toMatchObject({ code: "unsupported_table" });
    const { sha256: _compatibleDigest, ...compatible } = packet.compatible;
    const publicBody = { ...compatible, tables: [{
      ...sidecar, table: privateName, columns: sidecar.columns.map(column => ({ ...column, key: column.name === "cancel_event_id" })),
    }] };
    await expect(restoreCompatiblePostgresRows({
      target: { withTransaction: noDatabase }, catalogueId: source.inventory,
      packet: { ...publicBody, sha256: packetDigest(publicBody) },
    })).rejects.toMatchObject({ code: "unsupported_table" });

    const freshTarget = await captureRestrictedStore(target, "cancel-feedback-fresh-target");
    const input = { owner: target.owner, installation: target.selection, packet, freshTarget };
    const changed = structuredClone(packet);
    changed.owned.find(entry => entry.table === feedbackTable)!.rows[0] = sidecar.rows[0]!.replace(`"${reason}"`, `"${alternateReason}"`);
    await expect(restoreConnectedNativeStore({ ...input, packet: changed })).rejects.toMatchObject({ code: "invalid_input" });
    expect(await restoreConnectedNativeStore(input)).toMatchObject({ replayed: false });
    const { sha256: _ownerDigest, ...changedBody } = changed;
    await expect(restoreConnectedNativeStore({ ...input, packet: { ...changedBody, sha256: packetDigest(changedBody) } }))
      .rejects.toMatchObject({ code: "target_conflict" });
    const targetRuntime = feedbackRuntime(target);
    expect(await submitFeedback(targetRuntime, event, client, reason, false)).toBe("replayed");
    expect(await commands(targetRuntime).apply(command)).toEqual({ ...receipt, outcome: "replayed" });
    expect(await restoreConnectedNativeStore(input)).toMatchObject({ replayed: true });
    const restored = await captureRestrictedStore(target, "cancel-feedback-restored-target");
    expect(restored.owned.find(entry => entry.table === feedbackTable)).toEqual(sidecar);
    expect(restored.owned.find(entry => entry.table === "subscription_command_receipts")).toEqual(sourceReceipts);
    expect(restored.compatible.tables.find(entry => entry.table === "subscription_events")).toEqual(sourceEvents);
  } finally {
    await closePostgres([target.container, source.container], [...target.pools, ...source.pools]);
  }
}, 245_000);

restoreTest("keeps the elevated control-plane membership requirement for self-host selections", async () => {
  const fixture = await installRestrictedRestore("rds", "installer-managed", "self-host-scope", false);
  try {
    delete fixture.selection.target; delete fixture.selection.layout;
    await expect(fixture.runner.status()).rejects.toThrow("control_plane_membership_missing");
  } finally { await closePostgres(fixture.container, fixture.pools); }
}, postgresSetupTimeoutMs);

restoreTest("does not let an RDS declaration trust a non-stock role without elevated flags", async () => {
  const fixture = await installRestrictedRestore("rds", "installer-managed", "non-stock-authority", false);
  try {
    await fixture.pools[0]!.query(`CREATE ROLE declared_outsider NOLOGIN; REVOKE rds_superuser FROM host_bootstrap;
      GRANT declared_outsider TO host_bootstrap WITH ADMIN TRUE, INHERIT TRUE, SET TRUE`);
    fixture.selection.trustedControlPlane = { roleNames: [...fixture.selection.trustedControlPlane!.roleNames, "declared_outsider"] };
    await expect(fixture.runner.status()).rejects.toThrow("control_plane_membership_missing");
  } finally { await closePostgres(fixture.container, fixture.pools); }
}, postgresSetupTimeoutMs);

for (const role of ["rds_password", "rds_iam", "rds_ad"] as const) {
  restoreTest(`does not count bootstrap membership only in ${role} as RDS authority`, async () => {
    const fixture = await installRestrictedRestore("rds", "installer-managed", `non-authority-${role}`, false);
    try {
      await fixture.pools[0]!.query(`CREATE ROLE ${role} NOLOGIN; REVOKE rds_superuser FROM host_bootstrap;
        GRANT ${role} TO host_bootstrap WITH ADMIN TRUE, INHERIT TRUE, SET TRUE`);
      fixture.selection.trustedControlPlane = { roleNames: [...fixture.selection.trustedControlPlane!.roleNames, role] };
      await expect(fixture.runner.status()).rejects.toThrow("control_plane_membership_missing");
      await fixture.pools[0]!.query("GRANT rds_superuser TO host_bootstrap WITH ADMIN TRUE, INHERIT TRUE, SET TRUE");
      expect((await fixture.runner.status()).pending).toHaveLength(1 + selectPlatformMigrationManifest(JSON.parse(readFileSync('config/platform-migration-manifest.json', 'utf8')), 'qualified-admin', { roleMode: fixture.selection.roleMode }).forward.length);
    } finally { await closePostgres(fixture.container, fixture.pools); }
  }, postgresSetupTimeoutMs);
}

for (const outside of ["grantor", "member"] as const) {
  restoreTest(`compares RDS predefined-role edges with a non-stock ${outside}`, async () => {
    const fixture = await installRestrictedRestore(outside === "grantor" ? "neon" : "rds", "installer-managed", `non-stock-${outside}`, false);
    try {
      fixture.selection.target = "rds"; fixture.selection.layout = "serial-cluster";
      const outsideName = outside === "grantor" ? "rds_superuser" : "declared_outsider";
      await fixture.pools[0]!.query(`CREATE ROLE ${outsideName} NOLOGIN`);
      fixture.selection.trustedControlPlane = { roleNames: [...fixture.selection.trustedControlPlane!.roleNames, outsideName] };
      expect((await fixture.runner.status()).pending).toHaveLength(1 + selectPlatformMigrationManifest(JSON.parse(readFileSync('config/platform-migration-manifest.json', 'utf8')), 'qualified-admin', { roleMode: fixture.selection.roleMode }).forward.length);
      await fixture.pools[0]!.query(`GRANT pg_monitor TO ${outsideName} WITH ADMIN TRUE, INHERIT TRUE, SET TRUE`);
      await expect(fixture.runner.status()).rejects.toThrow("protected_membership_graph_differs");
    } finally { await closePostgres(fixture.container, fixture.pools); }
  }, postgresSetupTimeoutMs);
}

restoreTest("refuses populated outside-profile relations before the dirty-target check", async () => {
  const [source, target] = await installRestrictedRestorePair("neon", "installer-managed", "outside-source", "outside-target");
  try {
    const packet = await captureRestrictedStore(source, "outside-source");
    const freshTarget = await captureRestrictedStore(target, "outside-pristine");
    await target.owner.query(`WITH buyer AS (INSERT INTO public.clients(email) VALUES('outside@example.invalid') RETURNING id)
      INSERT INTO public.customer_identity_challenges(client_id,principal_id,email_fingerprint,token_hash,expires_at)
      SELECT id,gen_random_uuid(),repeat('a',64),repeat('b',64),clock_timestamp()+interval '1 hour' FROM buyer`);
    await expect(restoreConnectedNativeStore({ owner: target.owner, installation: target.selection, packet, freshTarget }))
      .rejects.toMatchObject({ code: "unsupported_table", table: "public.customer_identity_challenges" });
  } finally {
    await Promise.all([source, target].map(store => closePostgres(store.container, store.pools)));
  }
}, postgresSetupTimeoutMs);

function findGovernedDraftOwnerForward(): string {
  const directory = "db/platform/migrations";
  const suffix = "_catalog_governed_draft_owner.sql";
  const matches = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(suffix));
  const [match] = matches;
  if (!match || matches.length !== 1) {
    throw new Error(`Expected exactly one migration ending in ${suffix} under ${directory}, found ${matches.length}`);
  }
  return `${directory}/${match.name}`;
}

restoreTest("restores unstamped rows with exactly the installed INSERT triggers", async () => {
  const [source, target] = await installRestrictedRestorePair("neon", "installer-managed", "unstamped-source", "unstamped-target");
  try {
    await source.owner.query(`INSERT INTO public.commerce_orders(id,status,currency_code,total_amount_minor,created_at,updated_at,metadata)
      VALUES('10000000-0000-4000-8000-000000000001','pending_payment','XTS',0,
        '2026-01-02T03:04:05.123456Z','2026-01-02T03:04:05.123456Z','{"source":"fixture"}')`);
    await source.owner.query(`INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
      VALUES('commerce_order','10000000-0000-4000-8000-000000000001','example.order.created','ordinary-event','{}',
        '{"boundary":"catalog_admission_write_governed_draft"}')`);
    const packet = await captureRestrictedStore(source, "unstamped-order");
    const freshTarget = await captureRestrictedStore(target, "unstamped-pristine");
    const tables = [...packet.compatible.tables, ...packet.owned].map(table => table.table);
    const forwards = [findGovernedDraftOwnerForward(), "db/platform/migrations/20261129170000_catalog_governed_draft_origin_cutover.sql"];
    // The runner commits each forward and its ledger row in the same transaction.
    const { rows: triggers } = await target.owner.query<{ name: string; carried: boolean; installed: boolean }>(`
      SELECT c.relname || '.' || t.tgname AS name, c.relname=ANY($2::text[]) AS carried,
        EXISTS (SELECT 1 FROM public.platform_schema_migrations m WHERE m.catalog_path=ANY($1::text[]) AND t.xmin=m.xmin) AS installed
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND NOT t.tgisinternal
        AND (t.tgtype & 4)<>0 AND t.tgenabled IN ('O','A')`, [forwards, tables]);
    const incumbent = triggers.filter(trigger => trigger.carried && !trigger.installed).map(trigger => trigger.name);
    const installed = triggers.filter(trigger => trigger.installed).map(trigger => trigger.name);
    // The existing allowlist also covers the optional publication authority rail.
    const publicationAuthority = [
      "catalog_price_setup_receipts", "catalog_product_document_revisions", "catalog_products",
      "catalog_sku_identifiers", "catalog_skus", "price_entries",
    ].map(table => `${table}.catalog_publication_live_write`);
    publicationAuthority.push("catalog_publications.catalog_publication_record_write_binding",
      "catalog_publications.catalog_publications_open_draft");
    expect(installed).toHaveLength(8);
    const allowed = Object.entries(connectedStoreAllowedInsertTriggers)
      .flatMap(([table, names]) => names.map(name => `${table}.${name}`)).sort();
    expect(allowed).toStrictEqual([...new Set([...incumbent, ...publicationAuthority]), ...installed].sort());

    await expect(restoreConnectedNativeStore({ owner: target.owner, installation: target.selection, packet, freshTarget }))
      .resolves.toMatchObject({ captureSha256: packet.sha256, replayed: false });
    const restored = await captureRestrictedStore(target, packet.compatible.sourceId);
    expect(restored.owned).toStrictEqual(packet.owned);
    expect(restored.compatible).toStrictEqual(packet.compatible);
    await expect(restoreConnectedNativeStore({ owner: target.owner, installation: target.selection, packet, freshTarget }))
      .resolves.toMatchObject({ replayed: true });
    const order = restored.compatible.tables.find(table => table.table === "commerce_orders")!;
    expect(order.rows).toHaveLength(1);
    // The same unstamped order restored on the predecessor schema yields these bytes.
    expect(packetDigest(order)).toBe("f2abc69bd9cea521965e6446e4974e44894a8aba2ee5e4b9f55767458cd45c33");
  } finally {
    await Promise.all([source, target].map(store => closePostgres(store.container, store.pools)));
  }
}, postgresSetupTimeoutMs);

restoreTest("refuses stamped drafts and their marked events before connecting while preserving legacy restore", async () => {
  const [source, target] = await installRestrictedRestorePair("neon", "installer-managed", "governed-source", "governed-target");
  try {
    const fixture = await seedGovernedDraft(source.owner, { product: 3, shipping: 7 });
    // A scalar or array containing the spelling of the key has no object key.
    await source.owner.query(`INSERT INTO public.commerce_orders(status,currency_code,total_amount_minor,metadata)
      VALUES('pending_payment','XTS',0,jsonb_build_array('catalogAdmissionOwnerOrigin'::text))`);
    const legacy = await captureRestrictedStore(source, "legacy-source");
    const freshTarget = await captureRestrictedStore(target, "governed-pristine");
    await ownerDraft(source.owner, fixture);
    const stamped = await captureRestrictedStore(source, "governed-source");
    const input = { owner: target.owner, installation: target.selection, freshTarget };
    const before = await draftEffectCounts(target.owner);
    const table = (capture: typeof legacy, name: "commerce_orders" | "outbox_events") =>
      capture.compatible.tables.find(entry => entry.table === name)!;
    const reseal = ({ sha256: _outer, compatible, ...rest }: typeof legacy) => {
      const { sha256: _inner, ...rows } = compatible;
      const body = { ...rest, compatible: { ...rows, sha256: packetDigest(rows) } };
      return { ...body, sha256: packetDigest(body) };
    };
    const nullMarker = structuredClone(legacy);
    const orderRows = table(nullMarker, "commerce_orders").rows;
    orderRows[0] = JSON.stringify({ ...JSON.parse(orderRows[0]!), metadata: { catalogAdmissionOwnerOrigin: null } });
    const markedEventOnly = structuredClone(legacy);
    const markedEvent = table(stamped, "outbox_events").rows.find(row =>
      JSON.parse(row).metadata?.boundary === "catalog_admission_write_governed_draft");
    expect(markedEvent).toBeDefined();
    table(markedEventOnly, "outbox_events").rows.push(markedEvent!);
    const withEvent = (capture: typeof legacy, eventType: string) => {
      const fault = structuredClone(capture);
      table(fault, "outbox_events").rows.push(JSON.stringify({ ...JSON.parse(markedEvent!), event_type: eventType,
        metadata: { catalogAdmissionOwnerOrigin: null } }));
      return reseal(fault);
    };

    let connections = 0;
    const unopened = { async connect() { connections++; throw new Error("Unexpected target connection"); } } as unknown as Pool;
    const remedy = "This version cannot restore stamped governed drafts. Keep the capture for a version that supports their restore.";
    for (const [packet, relation] of [
      [stamped, "commerce_orders"],
      [reseal(nullMarker), "commerce_orders"],
      [reseal(markedEventOnly), "outbox_events"],
      [withEvent(legacy, "commerce.order_draft.created"), "outbox_events"],
      [withEvent(legacy, "example.order.created"), "outbox_events"],
    ] as const) {
      await expect(restoreConnectedNativeStore({ ...input, owner: unopened, packet }))
        .rejects.toMatchObject({ name: "PostgresTransferError", code: "unsupported_table", table: relation, remedy });
    }
    for (const badBaseline of [
      withEvent(freshTarget, "commerce.order_draft.created"),
      withEvent(freshTarget, "example.order.created"),
    ]) {
      await expect(restoreConnectedNativeStore({ ...input, owner: unopened, packet: legacy, freshTarget: badBaseline }))
        .rejects.toMatchObject({ code: "unsupported_table", table: "outbox_events", remedy });
    }
    expect(connections).toBe(0);
    expect(await draftEffectCounts(target.owner)).toEqual(before);

    const invalidLegacy = structuredClone(legacy);
    const legacyRows = table(invalidLegacy, "commerce_orders").rows;
    const accepted = table(stamped, "commerce_orders").rows.map(row => JSON.parse(row)).find(row => row.catalog_acceptance !== null);
    legacyRows[0] = JSON.stringify({ ...JSON.parse(legacyRows[0]!), catalog_acceptance: accepted.catalog_acceptance });
    const failure = await restoreConnectedNativeStore({ ...input, packet: reseal(invalidLegacy) }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "target_conflict", cause: {
      outcome: "validation_issue", reason: "catalog_acceptance_receipt_mismatch",
      message: "Supply the persisted draft receipt for this order and retry with its original key.",
    } });
    expect(failure).not.toHaveProperty("remedy");
    expect(await draftEffectCounts(target.owner)).toEqual(before);

    await expect(restoreConnectedNativeStore({ ...input, packet: legacy }))
      .resolves.toMatchObject({ captureSha256: legacy.sha256, replayed: false });
    const retained = await captureRestrictedStore(target, "legacy-restored");
    expect(retained.owned).toStrictEqual(legacy.owned);
    expect(retained.compatible.tables).toStrictEqual(legacy.compatible.tables);
    await expect(restoreConnectedNativeStore({ ...input, packet: legacy }))
      .resolves.toMatchObject({ captureSha256: legacy.sha256, replayed: true });
  } finally {
    await Promise.all([source, target].map(store => closePostgres(store.container, store.pools)));
  }
}, postgresSetupTimeoutMs);
