import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresStockWaitStore, runRenewalBatchRows, type NativeRenewalCodec, type SubscriptionQueryExecutor } from "@openlup/platform/subscriptions";
import { createPostgresMigrationRunner, type PostgresMigrationRunnerOptions } from "../../server/adapters/postgres/migrationRunner.js";
import { qualifiedPostgresStartupOptions, qualifiedAdminPostgresStartupOptions } from "../../server/adapters/postgres/qualifiedInstall.js";
import type { RenewalFrozenSnapshot } from "@openlup/platform/subscriptions/contracts";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";
import { bindSubscriptionJob } from "../helpers/subscriptionJob.fixture.js";
import { fixture as paidShipment } from "../helpers/fulfillmentNative.js";
import { allPublicRows } from "./subscriptionStockWaitCases.js";
import { AT, call, later, recordRenewalMethod, renewal, type Renewal } from "./subscriptionNativeFixture.js";

for (const generation of ["legacy", "qualified-v2", "qualified-admin"] as const) {
  describe(`stock-wait busy reporting on ${generation}`, () => {
    let container: PostgresContainer | undefined, owner: Pool, runtime: Pool, migration: Pool;
    beforeAll(async () => {
      const timezone = "UTC";
      container = await runPostgresContainer({ name: `stock-wait-busy-${generation}-${process.pid}`, password: "synthetic-conformance",
        command: ["postgres", "-c", `timezone=${timezone}`] });
      expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
      owner = new Pool({ connectionString: container.connectionString });
      let migrationUrl = container.connectionString;
      if (generation !== "legacy") {
        for (const name of [...(generation === "qualified-admin" ? ["busy_migration"] : []), "busy_runtime", "busy_restore"]) {
          await owner.query(`CREATE ROLE ${name} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB ${name === "busy_migration" ? "CREATEROLE" : "NOCREATEROLE"} NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
        }
        if (generation === "qualified-admin") {
          const database = (await owner.query("SELECT current_database() AS name")).rows[0].name as string;
          await owner.query(`ALTER DATABASE "${database.replaceAll('"', '""')}" OWNER TO busy_migration`);
          const url = new URL(container.connectionString); url.username = "busy_migration"; migrationUrl = url.toString();
        }
      }
      const installation: NonNullable<PostgresMigrationRunnerOptions["installation"]> = generation === "legacy"
        ? { generation } : { generation, roleMode: "installer-managed", bootstrapLogin: "postgres", migrationLogin: generation === "qualified-admin" ? "busy_migration" : "postgres", runtimeLogin: "busy_runtime", restoreLogin: "busy_restore" };
      migration = new Pool({ connectionString: migrationUrl, options: installation.generation === "legacy" ? undefined
        : installation.generation === "qualified-v2" ? qualifiedPostgresStartupOptions(installation) : qualifiedAdminPostgresStartupOptions(installation) });
      await createPostgresMigrationRunner({ connectionString: migrationUrl }, { installation, poolFactory: () => migration }).apply();
      const url = new URL(container.connectionString);
      if (generation !== "legacy") url.username = "busy_runtime";
      runtime = new Pool({ connectionString: url.toString(), ...(generation === "legacy" ? {} : { options: "-c role=service_role" }) });
      expect((await runtime.query("SHOW timezone")).rows).toEqual([{ TimeZone: timezone }]);
      expect((await runtime.query("SELECT current_user,(SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated")).rows)
        .toEqual([{ current_user: generation === "legacy" ? "postgres" : "service_role", elevated: generation === "legacy" }]);
    }, postgresSetupTimeoutMs);
    afterAll(() => closePostgres(container, [owner, runtime, migration]), postgresTeardownTimeoutMs);

    it("grants both scheduler SQL functions only to the renewal runtime roles", async () => {
      const grants = await owner.query(`SELECT role, signature, has_function_privilege(role,signature,'execute') AS allowed
        FROM (SELECT rolname::text AS role FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')) AS logins
        CROSS JOIN (VALUES ('public.subscription_stock_wait_job_candidates(integer,timestamptz)'),
          ('public.subscription_stock_wait_job_close_stale(integer,timestamptz)')) AS rpcs(signature)
        ORDER BY role, signature`);
      const restricted = [["anon", false], ["anon", false], ["authenticated", false], ["authenticated", false]];
      expect(grants.rows.map(({ role, allowed }) => [role, allowed])).toEqual(generation === "legacy" ? restricted
        : [...restricted, ["service_role", true], ["service_role", true]]);
    });

    async function fixture() {
      const f = await renewal(owner, 0);
      const snapshot: RenewalFrozenSnapshot = { contractVersion: "platform.subscription.renewal.v1",
        subscriptionId: f.subscription, clientId: f.client, scheduledAt: AT, scheduledInstant: Date.parse(AT),
        frozenRevision: "original", frozenFingerprint: f.fingerprint, stockSourceKey: f.source,
        cycle: { status: "correlated", logicalCycleNumber: 3, nativeRenewalCounter: 2, activationCycleId: null, evidenceRef: "fixture" },
        retryAttempt: 0, externalAttemptSequence: 0,
        templateSnapshot: { templateId: "original", version: 1, cadenceDays: 28, lines: f.snapshot.lines },
        pricingSnapshot: { currency: "XXX", totalAmountMinor: f.snapshot.totalAmountMinor, shippingAmountMinor: 0, agreementPolicy: "lock_until_edit", proration: "none" },
        orderSnapshot: { shippingAddressRef: null, shippingQuoteRef: null, acquisitionRef: null, lines: f.snapshot.lines },
        settlementChannelKey: "fixture", authorizationRef: "frozen-mandate", payerAccountRef: null, unattendedChargeAuthorizedAt: AT };
      const due = { ...snapshot, cadenceDays: 28, currency: "XXX", deliveryAdmission: "allowed" as const, deliveryBlockReason: null };
      const codec: NativeRenewalCodec = { due: () => due, freeze: () => snapshot, encode: () => f.snapshot,
        decode: () => snapshot, fingerprint: () => f.fingerprint, identity: () => f.identity,
        readback: () => { throw new Error("fixture_unexpected_recovery_success"); } };
      const store = createPostgresStockWaitStore({ executor: runtime, codec, workerId: "stock-busy",
        async withTransaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) {
          const db = await runtime.connect();
          try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
          catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
        } });
      return { ...f, snapshot, due, store, input: { operationId: f.operation.toUpperCase(), claimToken: f.token.toUpperCase(), snapshot, now: AT } };
    }

    async function waitForStock() {
      const row = await fixture();
      const waiting = await row.store.admit(row.input);
      expect(waiting.waiting).toBe(true);
      return { ...row, caseId: waiting.caseId! };
    }

    async function foreignStockReceipt(row: Pick<Renewal, "operation" | "fingerprint">, reason: string | null = "inventory_unavailable") {
      await owner.query(`INSERT INTO public.subscription_renewal_outcomes
        (renewal_operation_id,operation_fingerprint,event_key,outcome,reason,occurred_at)
        VALUES($1,$2,'foreign-stock-refusal','refused',$3,$4)`, [row.operation, row.fingerprint, reason, AT]);
    }

    it.each(["selection", "cleanup"] as const)("bounds %s, skipping busy rows without retaining their earlier locks", async pass => {
      // Reset only the earlier synthetic cases in this file's disposable database.
      await owner.query("UPDATE public.subscriptions SET status='cancelled'");
      await owner.query("UPDATE public.subscription_stock_wait_cases SET state='closed' WHERE state IN ('waiting','stock_secured')");
      const rows = [await waitForStock(), await waitForStock(), await waitForStock()]
        .sort((a, b) => a.caseId.localeCompare(b.caseId));
      const [blocked, available, laterCase] = rows;
      const invalid = await waitForStock();
      const foreign = await waitForStock();
      await foreignStockReceipt(invalid, null);
      await foreignStockReceipt(foreign);
      const noCase = await fixture();
      expect(await call(owner, "fulfillment_reserve_subscription_renewal", [noCase.operation, noCase.token, 900, AT]))
        .toMatchObject({ reserved: false });
      if (pass === "selection") {
        for (const [row, stamp] of [[invalid, -5], [foreign, -4], [blocked, -3], [available, -1]] as const) {
          await owner.query("UPDATE public.subscription_stock_wait_cases SET last_selected_at=$2 WHERE id=$1", [row.caseId, later(stamp)]);
        }
        await owner.query("UPDATE public.subscription_stock_wait_cases SET last_selected_at=$2 WHERE id=$1", [laterCase.caseId, AT]);
        await owner.query("UPDATE public.subscription_renewal_operations SET updated_at=$2 WHERE id=$1", [noCase.operation, later(-2)]);
      } else {
        const protectedSuccess = await waitForStock();
        await owner.query(`UPDATE public.subscription_renewal_operations
          SET state='succeeded',terminal_outcome='succeeded',terminal_at=$2,terminal_reason=NULL WHERE id=$1`,
          [protectedSuccess.operation, AT]);
        await owner.query("UPDATE public.subscriptions SET status='cancelled'");
      }

      const expected = pass === "selection" ? await call(runtime, "subscription_stock_wait_frozen", [available.subscription, AT]) : null;
      const blocker = await owner.connect(), execution = await runtime.connect(), probe = await owner.connect();
      const stamp = async (id: string) => (await owner.query(`SELECT state,last_selected_at,closed_at
        FROM public.subscription_stock_wait_cases WHERE id=$1`, [id])).rows[0];
      const before = await Promise.all(rows.map(row => stamp(row.caseId)));
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM public.subscription_stock_wait_cases WHERE id=$1 FOR UPDATE", [blocked.caseId]);
        await blocker.query("SELECT id FROM public.subscription_renewal_operations WHERE id=$1 FOR UPDATE", [noCase.operation]);
        await execution.query("BEGIN");
        await execution.query("SET LOCAL lock_timeout='250ms'");
        if (pass === "selection") {
          const selected = await execution.query(`SELECT public.subscription_stock_wait_job_candidates(1,$1) AS frozen`, [later(1)]);
          expect(selected.rows).toEqual([{ frozen: expected }]);
        } else {
          expect(await call(execution, "subscription_stock_wait_job_close_stale", [1, later(1)])).toBe(1);
        }

        // Successful candidate locks still belong to execution. Earlier skipped
        // subscription/operation locks must be gone even before it commits.
        await probe.query("BEGIN");
        await expect(probe.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE NOWAIT", [available.subscription]))
          .rejects.toMatchObject({ code: "55P03" });
        await probe.query("ROLLBACK");
        await probe.query("BEGIN");
        const skipped = await probe.query("SELECT id FROM public.subscriptions WHERE id=ANY($1::uuid[]) FOR UPDATE NOWAIT",
          [[blocked.subscription, noCase.subscription]]);
        expect(skipped.rows.map(row => row.id).sort()).toEqual([blocked.subscription, noCase.subscription].sort());
        await probe.query("SELECT id FROM public.subscription_renewal_operations WHERE id=$1 FOR UPDATE NOWAIT", [blocked.operation]);
        await probe.query("ROLLBACK");

        await execution.query("COMMIT");
        expect(await stamp(blocked.caseId)).toEqual(before[0]);
        expect(await stamp(laterCase.caseId)).toEqual(before[2]);
        expect(await stamp(available.caseId)).toMatchObject(pass === "selection"
          ? { state: "waiting", last_selected_at: new Date(later(1)), closed_at: null }
          : { state: "closed", closed_at: new Date(later(1)) });
        expect((await stamp(invalid.caseId)).state).toBe("waiting");
        expect((await stamp(foreign.caseId)).state).toBe("waiting");
        await blocker.query("ROLLBACK");

        if (pass === "selection") {
          const selected = await runtime.query(`SELECT public.subscription_stock_wait_job_candidates(1,$1) AS frozen`, [later(2)]);
          expect(selected.rows[0]?.frozen).toMatchObject({ operationId: blocked.operation });
          expect((await stamp(blocked.caseId)).last_selected_at).toEqual(new Date(later(2)));
          const captured = await runtime.query(`SELECT public.subscription_stock_wait_job_candidates(1,$1) AS frozen`, [later(3)]);
          expect(captured.rows[0]?.frozen).toMatchObject({ caseId: null, operationId: noCase.operation });
          expect((await owner.query("SELECT updated_at FROM public.subscription_renewal_operations WHERE id=$1", [noCase.operation])).rows)
            .toEqual([{ updated_at: new Date(later(3)) }]);
        } else {
          expect(await call(runtime, "subscription_stock_wait_job_close_stale", [1, later(2)])).toBe(1);
          expect(await stamp(blocked.caseId)).toMatchObject({ state: "closed", closed_at: new Date(later(2)) });
          expect(await call(runtime, "subscription_stock_wait_job_close_stale", [1, later(3)])).toBe(1);
          expect(await call(runtime, "subscription_stock_wait_job_close_stale", [1, later(3)])).toBe(0);
        }
      } finally {
        await Promise.all([execution.query("ROLLBACK"), blocker.query("ROLLBACK"), probe.query("ROLLBACK")]);
        execution.release(); blocker.release(); probe.release();
      }
    }, 10_000);

    it.each(["selection", "cleanup"] as const)("keeps incomplete or foreign stock-wait graphs out of %s", async pass => {
      await owner.query("UPDATE public.subscriptions SET status='cancelled'");
      await owner.query("UPDATE public.subscription_stock_wait_cases SET state='closed' WHERE state IN ('waiting','stock_secured')");
      const paid = await paidShipment(owner, null);
      const cycle = await waitForStock(), order = await waitForStock(), shipment = await waitForStock();
      const alteredSnapshot = await waitForStock(), available = await waitForStock();
      const protectedCases = [cycle.caseId, order.caseId, shipment.caseId, alteredSnapshot.caseId];
      // Each independent case reference is valid, but the paid artifacts have no renewal operation backlink.
      await owner.query("UPDATE public.subscription_stock_wait_cases SET cycle_id=$2 WHERE id=$1", [cycle.caseId, paid.cycle]);
      await owner.query("UPDATE public.subscription_stock_wait_cases SET order_id=$2 WHERE id=$1", [order.caseId, paid.order]);
      await owner.query("UPDATE public.subscription_stock_wait_cases SET fulfillment_id=$2 WHERE id=$1", [shipment.caseId, paid.shipment]);
      await owner.query("UPDATE public.subscription_stock_wait_cases SET cycle_snapshot='{}' WHERE id=$1", [alteredSnapshot.caseId]);
      await owner.query("UPDATE public.subscription_stock_wait_cases SET last_selected_at=$2 WHERE id=$1", [available.caseId, AT]);
      const readProtectedCases = async () => (await owner.query(`SELECT * FROM public.subscription_stock_wait_cases
        WHERE id=ANY($1::uuid[]) ORDER BY id`, [protectedCases])).rows;
      const before = await readProtectedCases();

      if (pass === "selection") {
        expect((await runtime.query("SELECT public.subscription_stock_wait_job_candidates(1,$1) AS frozen", [later(1)])).rows)
          .toEqual([{ frozen: await call(runtime, "subscription_stock_wait_frozen", [available.subscription, AT]) }]);
      } else {
        await owner.query("UPDATE public.subscriptions SET status='cancelled'");
        expect(await call(runtime, "subscription_stock_wait_job_close_stale", [1, later(1)])).toBe(1);
        expect((await owner.query("SELECT state FROM public.subscription_stock_wait_cases WHERE id=$1", [available.caseId])).rows)
          .toEqual([{ state: "closed" }]);
        expect(await call(runtime, "subscription_stock_wait_job_close_stale", [1, later(2)])).toBe(0);
      }
      expect(await readProtectedCases()).toEqual(before);
    }, 10_000);

    if (generation === "legacy") {
      it("hydrates a single frozen snapshot at limit one as the waiting cohort grows", async () => {
        await owner.query("UPDATE public.subscriptions SET status='cancelled'");
        await owner.query("UPDATE public.subscription_stock_wait_cases SET state='closed' WHERE state IN ('waiting','stock_secured')");
        let seeded = 0;
        for (const size of [1, 5, 20]) {
          while (seeded < size) {
            await waitForStock();
            seeded += 1;
          }
          const db = await owner.connect();
          try {
            await db.query("BEGIN");
            // A sequence counts every hydration, including an attempt rolled back by the candidate guard.
            await db.query(`CREATE TEMP SEQUENCE measured_stock_wait_hydrations;
              ALTER FUNCTION public.subscription_stock_wait_frozen(uuid,timestamptz) RENAME TO measured_stock_wait_frozen;
              CREATE FUNCTION public.subscription_stock_wait_frozen(uuid,timestamptz) RETURNS jsonb
              LANGUAGE plpgsql AS $$
              BEGIN
                PERFORM nextval('pg_temp.measured_stock_wait_hydrations');
                RETURN public.measured_stock_wait_frozen($1,$2);
              END;
              $$`);
            expect((await db.query("SELECT public.subscription_stock_wait_job_candidates(1,$1)", [later(1)])).rows).toHaveLength(1);
            const stats = await db.query("SELECT last_value::integer AS calls,is_called FROM pg_temp.measured_stock_wait_hydrations");
            expect(stats.rows, `waiting cohort size ${size}`).toEqual([{ calls: 1, is_called: true }]);
          } finally {
            await db.query("ROLLBACK");
            db.release();
          }
        }
      }, 10_000);
    }

    it("charges the normal due cohort in a native run while a stock wait case is locked", async () => {
      await owner.query("UPDATE public.subscriptions SET status='cancelled'");
      await owner.query("UPDATE public.subscription_stock_wait_cases SET state='closed' WHERE state IN ('waiting','stock_secured')");
      const wait = await renewal(owner, 0);
      const waitMethod = `stock-wait-${wait.client}`;
      await recordRenewalMethod(owner, wait, waitMethod);
      const waiting = bindSubscriptionJob(runtime, wait);
      waiting.method(waitMethod);
      expect(await waiting.binding.services.run()).toMatchObject({
        renewals: [{ status: "refused", reason: "inventory_unavailable" }],
      });
      const healthy = await renewal(owner, 10);
      const healthyMethod = `stock-wait-${healthy.client}`;
      await recordRenewalMethod(owner, healthy, healthyMethod);
      const b = bindSubscriptionJob(runtime, healthy);
      b.method(healthyMethod);
      b.time(later(2));
      const blocker = await owner.connect();
      try {
        await blocker.query("BEGIN");
        const { rows } = await blocker.query(`SELECT id,last_selected_at FROM public.subscription_stock_wait_cases
          WHERE renewal_operation_id=$1 FOR UPDATE`, [wait.operation]);
        expect(rows).toHaveLength(1);
        expect(await b.binding.services.run()).toMatchObject({
          retries: [], renewals: [{ subscriptionId: healthy.subscription, status: "succeeded" }],
        });
        expect(b.execute).toHaveBeenCalledTimes(1);
        expect((await owner.query("SELECT last_selected_at FROM public.subscription_stock_wait_cases WHERE id=$1", [rows[0].id])).rows)
          .toEqual([{ last_selected_at: rows[0].last_selected_at }]);
        expect(await call(owner, "subscription_read_renewal", [healthy.identity])).toMatchObject({ state: "succeeded" });
      } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    }, 10_000);

    // Runtime profiles and session zones measured below 0.33 s per case; retain a bounded 10 s deadline.
    it.each(["admit", "recover_refusal", "deficits", "row_lock"] as const)("omits %s busy without an error result, retry or durable outcome", async site => {
      const f = await fixture();
      const waiting = await f.store.admit(f.input);
      expect(waiting.waiting).toBe(true);
      const before = await allPublicRows(owner), blocker = await owner.connect();
      let attempts = 0, observed: unknown;
      try {
        await blocker.query("BEGIN");
        if (site === "row_lock") await blocker.query("SELECT sku FROM public.fulfillment_stock_current WHERE source_key=$1 FOR UPDATE", [f.source]);
        else await blocker.query("SELECT pg_advisory_xact_lock(846832106,1)");
        const result = await runRenewalBatchRows([f.due], async () => {
          attempts++;
          try {
            if (site === "admit") await f.store.admit({ ...f.input, now: later(1) });
            else if (site === "recover_refusal") await f.store.recoverRefusedSchedule({ operationId: f.operation.toUpperCase(), caseId: waiting.caseId!.toUpperCase(),
              claimGeneration: 1, frozenFingerprint: f.fingerprint, scheduledAt: AT, now: later(1) });
            else await f.store.deficits({ snapshot: f.snapshot, operationId: f.operation.toUpperCase(), now: later(1) });
          } catch (error) { observed = error; throw error; }
          throw new Error("fixture_expected_busy");
        }, { identityKey: () => f.identity });
        expect(observed).toMatchObject({ details: { code: "55P03", reason: site === "row_lock" ? "inventory_lock_unavailable" : "inventory_admission_busy" } });
        expect(result).toEqual([]);
        expect(result.filter(row => row.status === "error")).toHaveLength(0);
        expect(attempts).toBe(1);
        expect(await allPublicRows(owner)).toEqual(before);
      } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    }, 10_000);

    it("keeps a non-busy stock error as renewal_processing_failed", async () => {
      const f = await fixture();
      await owner.query("DELETE FROM public.fulfillment_stock_current WHERE source_key=$1", [f.source]);
      const before = await allPublicRows(owner);
      const result = await runRenewalBatchRows([f.due], async () => {
        await f.store.admit(f.input);
        throw new Error("fixture_expected_stock_error");
      }, { identityKey: () => f.identity });
      expect(result).toEqual([{ subscriptionId: f.subscription, identityKey: f.identity, operationId: "", status: "error", replayed: false, reason: "renewal_processing_failed" }]);
      expect(await allPublicRows(owner)).toEqual(before);
    }, 10_000);
  });
}
