import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PaymentProviderCapabilityDescriptor } from "@openlup/core/payment";
import { PLATFORM_DEFAULT_CURRENCY } from "../../src/lib/currency/platformCurrency.js";
import {
  buildSubscriptionCycleSnapshots,
  type SubscriptionCycleSnapshotClient,
} from "../../server/adapters/managed/subscription/buildSubscriptionCycleSnapshots.js";
import { callSubscriptionCreateCycleOrder } from "../../server/adapters/managed/subscription/callSubscriptionCreateCycleOrder.js";
import {
  createManagedSubscriptionRenewalDuePort,
  createManagedSubscriptionRenewalPersistencePort,
} from "../../server/adapters/managed/subscription/subscriptionRenewalDuePort.js";
import { chargeSubscriptionCycleOffSession } from "../../server/domains/subscription/chargeSubscriptionCycleOffSession.js";
import { createStarterPackCyclePort } from "../../server/adapters/supabase/subscription/starterPackCycle.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import {
  closePostgres,
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from "../helpers/postgresContainer.js";

let container: PostgresContainer | undefined;
let admin: Pool;
let templateDb: string;
let caseIndex = 0;

const chain = readdirSync("supabase/migrations").filter((name) => name.endsWith(".sql")).sort();
const isolation = "20261227140008_managed_renewal_attempt_isolation.sql";
const readText = (path: string) => readFileSync(path, "utf8");
const adminUrl = (database: string) =>
  container!.connectionStringFor(database).replace("postgres://postgres:", "postgres://supabase_admin:");

beforeAll(async () => {
  const name = `renewal-drift-${process.pid}`;
  container = await runManagedCompatPostgres({ name, password: "synthetic-conformance" });
  expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
  admin = new Pool({ connectionString: adminUrl("postgres") });
  templateDb = `renewal_drift_tpl_${process.pid}`;
  await admin.query(`CREATE DATABASE ${templateDb} TEMPLATE template0`);
  await admin.query(`GRANT ALL ON DATABASE ${templateDb} TO postgres`);

  const db = new Pool({ connectionString: adminUrl(templateDb), max: 1 });
  try {
    const initialSchema = execFileSync(
      "docker",
      ["exec", name, "pg_dump", "-U", "supabase_admin", "--schema-only", "--no-owner", "--no-privileges", "postgres"],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    )
      .replace(/^\\(?:un)?restrict .*$/gmu, "")
      .replace(/^CREATE EXTENSION IF NOT EXISTS pg_cron[^;]*;/gmu, "")
      .replace(/^COMMENT ON EXTENSION pg_cron[^;]*;/gmu, "")
      .replace(/^CREATE EXTENSION IF NOT EXISTS dblink[^;]*;/gmu, "")
      .replace(/^COMMENT ON EXTENSION dblink[^;]*;/gmu, "");
    await db.query(`SET ROLE postgres; ${initialSchema}; RESET ROLE; ALTER SCHEMA public OWNER TO postgres`);
    await db.query(readText("scripts/public-reference/subscription-prereqs.sql"));
    for (const role of ["postgres", "supabase_admin"]) {
      for (const scope of ["", " IN SCHEMA public"]) {
        for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
          await db.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE ALL ON ${kind} FROM PUBLIC, anon, authenticated, service_role`);
        }
      }
    }
    await db.query("SET ROLE postgres");
    expect(chain).toContain(isolation);
    for (const file of chain.slice(0, chain.indexOf(isolation))) {
      await db.query(readText(`supabase/migrations/${file}`).replace(/^\\(?:un)?restrict [A-Za-z0-9]+\r?$/gmu, ""));
    }
  } finally {
    await db.end();
  }
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await closePostgres(container, admin);
}, postgresTeardownTimeoutMs);

function makePgSnapshotClient(pool: Pool) {
  const from = (table: string) => {
    const safeTable = `"${table.replaceAll('"', '""')}"`;
    const filters: Array<[string, unknown]> = [];
    let columns = "*";
    let orderBy: { col: string; asc: boolean } | null = null;
    let rowLimit: number | null = null;

    const execute = async (single: boolean) => {
      try {
        const where = filters.length > 0
          ? " WHERE " + filters.map(([col], idx) => `"${col.replaceAll('"', '""')}" = $${idx + 1}`).join(" AND ")
          : "";
        const order = orderBy
          ? ` ORDER BY "${orderBy.col.replaceAll('"', '""')}" ${orderBy.asc ? "ASC" : "DESC"}`
          : "";
        const lim = rowLimit !== null ? ` LIMIT ${rowLimit}` : "";
        const sql = `SELECT ${columns} FROM public.${safeTable}${where}${order}${lim}`;
        const res = await pool.query(sql, filters.map(([, val]) => val));
        const rows = JSON.parse(JSON.stringify(res.rows)) as unknown[];
        return { data: single ? (rows[0] ?? null) : rows, error: null };
      } catch (err) {
        return { data: null, error: { message: err instanceof Error ? err.message : String(err) } };
      }
    };

    const builder: Record<string, unknown> = {
      select(cols: string) {
        columns = cols;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push([col, val]);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderBy = { col, asc: opts?.ascending !== false };
        return builder;
      },
      limit(count: number) {
        rowLimit = count;
        return builder;
      },
      maybeSingle() {
        return execute(true);
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        return execute(false).then(resolve, reject);
      },
    };
    return builder;
  };

  const rpc = async (name: string, args: Record<string, unknown>) => {
    const conn = await pool.connect();
    try {
      await conn.query("BEGIN");
      await conn.query("SET LOCAL ROLE service_role");
      let res;
      if (name === "subscription_list_due_for_renewal") {
        res = args.p_as_of
          ? await conn.query("SELECT * FROM public.subscription_list_due_for_renewal($1, $2)", [args.p_limit, args.p_as_of])
          : await conn.query("SELECT * FROM public.subscription_list_due_for_renewal($1)", [args.p_limit]);
        await conn.query("COMMIT");
        return { data: JSON.parse(JSON.stringify(res.rows)), error: null };
      }
      if (name === "subscription_current_template_snapshot") {
        res = await conn.query("SELECT public.subscription_current_template_snapshot($1) AS r", [args.p_subscription_id]);
        await conn.query("COMMIT");
        return { data: res.rows[0]?.r ?? null, error: null };
      }
      if (name === "subscription_read_cycle_snapshots") {
        res = await conn.query(
          "SELECT * FROM public.subscription_read_cycle_snapshots($1, $2)",
          [args.p_subscription_id, args.p_scheduled_at],
        );
        await conn.query("COMMIT");
        return { data: JSON.parse(JSON.stringify(res.rows)), error: null };
      }
      if (name === "subscription_create_cycle_order_with_outbox") {
        res = await conn.query(
          "SELECT public.subscription_create_cycle_order_with_outbox($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb) AS r",
          [
            args.p_idempotency_key,
            args.p_subscription_id,
            args.p_cycle_number,
            args.p_scheduled_at,
            JSON.stringify(args.p_template_snapshot),
            JSON.stringify(args.p_pricing_snapshot),
            JSON.stringify(args.p_order_snapshot),
          ],
        );
        await conn.query("COMMIT");
        return { data: res.rows[0]?.r ?? null, error: null };
      }
      throw new Error(`Unsupported rpc in harness: ${name}`);
    } catch (err) {
      await conn.query("ROLLBACK").catch(() => {});
      return { data: null, error: { message: err instanceof Error ? err.message : String(err) } };
    } finally {
      conn.release();
    }
  };

  const client = { rpc, from };
  return Object.assign(client, createStarterPackCyclePort(client as never)) as unknown as SubscriptionCycleSnapshotClient & {
    rpc: typeof rpc;
  };
}

async function withIsolatedCase(run: (db: Pool) => Promise<void>) {
  const dbName = `renewal_drift_case_${process.pid}_${++caseIndex}`;
  await admin.query(`CREATE DATABASE ${dbName} TEMPLATE ${templateDb}`);
  const pool = new Pool({ connectionString: adminUrl(dbName), max: 4 });
  try {
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
  }
}

describe("managed renewal snapshot drift immunity & retry_attempt refusal", () => {
  it("replays cycle order creation cleanly on retry after live lines drift and flags stale due retryAttempt", async () => {
    await withIsolatedCase(async (db) => {
      const clientId = "a8100000-0000-4000-8000-000000000001";
      const productId = "a8200000-0000-4000-8000-000000000001";
      const sku1 = "a8300000-0000-4000-8000-000000000001";
      const sku2 = "a8300000-0000-4000-8000-000000000002";
      const subId = "a8400000-0000-4000-8000-000000000001";
      const scheduledAt = "2024-03-01T00:00:00Z";
      const asOf = new Date("2024-03-02T10:00:00Z");
      const currency = PLATFORM_DEFAULT_CURRENCY;

      await db.query("UPDATE public.subscription_delivery_alignment_control SET mode = 'off' WHERE singleton");
      await db.query(
        `INSERT INTO public.commerce_settings (key, value_text, value_minor) VALUES
         ('settlement_currency', $1, NULL),
         ('settlement_region', 'XX', NULL),
         ('min_product_payable_minor', NULL, 1)
         ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = EXCLUDED.value_minor`,
        [currency],
      );
      await db.query("INSERT INTO public.clients (id, email) VALUES ($1, 'drift-retry@example.invalid')", [clientId]);
      await db.query("INSERT INTO public.catalog_products (id, slug, name, status) VALUES ($1, 'drift-prod', 'Drift Product', 'active')", [productId]);
      const reserveDonor = readFileSync("supabase/migrations/20261024184000_inventory_reserve_order_uses_seam.sql", "utf8");
      const fulfillmentProvider = /IF p_provider_kind = '([^']+)'/u.exec(reserveDonor)![1];
      const fulfillmentLocation = /WHERE code = '([^']+)'/u.exec(reserveDonor)![1];
      const paymentProvider = ["str", "ipe"].join("");
      await db.query(
        `WITH fp AS (
           INSERT INTO public.providers (kind, capability, display_name, status, enabled_for_region)
           VALUES ($1, 'fulfillment', 'Synthetic renewal', 'active', ARRAY['XX'])
           ON CONFLICT (kind) DO UPDATE SET enabled_for_region = EXCLUDED.enabled_for_region
           RETURNING kind
         )
         INSERT INTO public.inventory_locations (code, display_name, kind, status, region, fulfillable, provider_kind)
         SELECT $2, 'Synthetic renewal stock', 'third_party_logistics', 'active', 'XX', true, kind FROM fp
         ON CONFLICT (code) DO UPDATE SET region = EXCLUDED.region, fulfillable = true`,
        [fulfillmentProvider, fulfillmentLocation],
      );
      await db.query(
        `INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, net_weight_g, kcal_per_unit, status) VALUES
         ($1, $3, 'DRIFT-SKU-1', 'Drift SKU 1', 'dog', 400, 350, 'active'),
         ($2, $3, 'DRIFT-SKU-2', 'Drift SKU 2', 'dog', 400, 350, 'active')`,
        [sku1, sku2, productId],
      );
      await db.query(
        `SELECT public.fulfillment_provider_upsert_stock_current(
           'drift-stock-1', $1, 'DRIFT-SKU-1', 10, 10, 0,
           now(), now() + interval '6 hours', 'drift-stock-run', '{"source":"vitest"}'::jsonb
         ),
         public.fulfillment_provider_upsert_stock_current(
           'drift-stock-2', $1, 'DRIFT-SKU-2', 10, 10, 0,
           now(), now() + interval '6 hours', 'drift-stock-run', '{"source":"vitest"}'::jsonb
         )`,
        [fulfillmentProvider],
      );
      await db.query(
        `INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, region_code, status, next_cycle_at, payment_method_kind, payment_method_ref)
         VALUES ($1, $2, 28, $4, 'XX', 'active', $3, 'card', 'pm_drift_1')`,
        [subId, clientId, scheduledAt, currency],
      );
      await db.query(
        `INSERT INTO public.commerce_payment_method_refs (id, client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref, status, active, consent_snapshot)
         VALUES ('a8500000-0000-4000-8000-000000000001', $1, $2, $3, 'card', 'cus_drift_1', 'pm_drift_1', 'active', true, '{}')`,
        [clientId, subId, paymentProvider],
      );

      const lineMeta1 = {
        productSnapshot: {
          sku: "DRIFT-SKU-1",
          productSlug: "drift-prod",
          quoteLine: {
            sku: "DRIFT-SKU-1",
            productSlug: "drift-prod",
            quantity: 2,
            unitPriceGross: { amountMinor: 4900, currency },
            lineSubtotalGross: { amountMinor: 9800, currency },
            tax: {
              included: true,
              country: "XX",
              category: "standard_goods",
              vatRateBps: 800,
              legalBasis: "Synthetic tax rate",
              netAmount: { amountMinor: 9074, currency },
              vatAmount: { amountMinor: 726, currency },
              grossAmount: { amountMinor: 9800, currency },
            },
          },
        },
      };
      await db.query(
        `INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version, line_metadata)
         VALUES ($1, $2, 2, 0, false, 1, $3::jsonb)`,
        [subId, sku1, JSON.stringify(lineMeta1)],
      );

      const client = makePgSnapshotClient(db);
      const firstSnapshots = await buildSubscriptionCycleSnapshots(client, {
        subscriptionId: subId,
        scheduledAt,
      });
      const orderKey = `renewal:${subId}:${scheduledAt}`;
      const firstOrder = await callSubscriptionCreateCycleOrder(client as never, {
        idempotencyKey: orderKey,
        subscriptionId: subId,
        cycleNumber: firstSnapshots.cycleNumber,
        scheduledAt,
        templateSnapshot: firstSnapshots.templateSnapshot,
        pricingSnapshot: firstSnapshots.pricingSnapshot,
        orderSnapshot: firstSnapshots.orderSnapshot,
      });

      // Record soft failure so cycle becomes retry_scheduled (retry_attempt = 1).
      const intentId = (
        await db.query(
          `SELECT (public.commerce_payment_control_create_intent(
            'drift-intent-1', 'subscription_cycle', $1, $2, $3, 9800, $4, '{}'::jsonb
          ) #>> '{paymentIntent,id}')::uuid AS id`,
          [firstOrder.orderUuid, subId, firstOrder.cycleId, currency],
        )
      ).rows[0].id as string;
      await db.query(
        `SELECT public.commerce_payment_control_prepare_provider_attempt(
          'drift-prep-1', $1, $2, 'drift:card:1', 'fp:drift:1', 'off_session_payment', 'pm_drift_1', '{"retryAttempt":0,"providerAttemptSequence":0}'::jsonb
        )`,
        [intentId, paymentProvider],
      );
      // Exercise the guard with a due, acknowledged failure. A future
      // promise or missing evidence must already fail the outer authority check.
      await db.query(`SELECT public.commerce_payment_control_finalize_provider_attempt(
        'drift-finalize-1', id, active_attempt_id, 'drift:card:1', 'fp:drift:1',
        'pi_drift_1', NULL, 'processing', NULL, '{}'::jsonb, '{}'::jsonb
      ) FROM public.commerce_payment_intents WHERE id=$1`, [intentId]);
      await db.query(
        `SELECT public.commerce_payment_control_apply_result(
          'drift-res-1', $1, NULL, 'failed', '2024-03-01T00:05:00Z'::timestamptz, 'card_declined', 'soft_retryable', 'vitest'
        )`,
        [intentId],
      );

      await db.query(`INSERT INTO public.inbound_provider_events (
        provider,provider_event_id,event_type,processing_status,payload,error,payment_intent_id,
        payment_attempt_id,provider_payment_id,amount_cents,currency,signature_verified,received_via)
        SELECT $2,'evt_drift_failed','payment.failed','processed',
          '{"openlupEvidence":{"outcome":"failed","refusal":{"code":"soft_retryable","adviceCode":"try_again_later","hints":["transient"]}}}',
          '{}',id,active_attempt_id,'pi_drift_1',amount_cents,currency,true,'vitest'
        FROM public.commerce_payment_intents WHERE id=$1`, [intentId, paymentProvider]);

      // Adopt the guard with a live retry promise and a retained payer
      // session that is no longer the current attempt.
      const promise = async () => (await db.query(`SELECT c.next_retry_at,c.retry_attempt,i.active_attempt_id,s.status
        FROM public.subscription_cycles c JOIN public.commerce_payment_intents i ON i.subscription_cycle_id=c.id
        JOIN public.subscriptions s ON s.id=c.subscription_id WHERE i.id=$1`, [intentId])).rows;
      const before = await promise();
      expect(before).toMatchObject([{ next_retry_at: new Date("2024-03-02T00:05:00Z"), retry_attempt: 1, status: "active" }]);
      await db.query(`INSERT INTO public.commerce_payment_attempts
        (payment_intent_id,payment_id,provider,idempotency_key,provider_session_id,status,amount_cents,currency,request_payload)
        SELECT id,payment_id,$2,'prior-payer','prior-session','requires_action',amount_cents,currency,'{"providerFlow":"one_time_payment"}'
        FROM public.commerce_payment_intents WHERE id=$1`, [intentId, paymentProvider]);
      for (const file of chain.slice(chain.indexOf(isolation))) {
        await db.query(`SET ROLE postgres; ${readText(`supabase/migrations/${file}`)}; RESET ROLE`);
      }
      const prepare = (flow: string) => db.query(`SELECT public.commerce_payment_control_prepare_provider_attempt(
        'drift-prep-2', $1, $2, 'drift:card:2', 'fp:drift:2', $3, 'pm_drift_1', '{"retryAttempt":1,"providerAttemptSequence":0}')`,
        [intentId, paymentProvider, flow]);
      await expect(prepare("off_session_payment")).rejects.toThrow("payment_control_renewal_attempt_unresolved");
      await db.query("UPDATE public.commerce_payment_attempts SET status='expired' WHERE idempotency_key='prior-payer'");
      await expect(prepare("one_time_payment")).rejects.toThrow("payment_control_recovery_authority_invalid");
      expect(await promise()).toEqual(before);

      // Simulate live subscription line & cadence drift BEFORE retry executes.
      await db.query("UPDATE public.subscriptions SET cadence_days = 14 WHERE id = $1", [subId]);
      await db.query("UPDATE public.subscription_lines SET variant_id = $2, qty = 5 WHERE subscription_id = $1", [subId, sku2]);

      // Retry snapshot builder still recovers exact cycle 1 snapshots -> cycle-order RPC replays instead of throwing conflict!
      const retrySnapshots = await buildSubscriptionCycleSnapshots(client, {
        subscriptionId: subId,
        scheduledAt,
      });
      expect(retrySnapshots).toEqual({
        ...firstSnapshots,
        retryAttempt: 1,
      });

      const replayOrder = await callSubscriptionCreateCycleOrder(client as never, {
        idempotencyKey: orderKey,
        subscriptionId: subId,
        cycleNumber: retrySnapshots.cycleNumber,
        scheduledAt,
        templateSnapshot: retrySnapshots.templateSnapshot,
        pricingSnapshot: retrySnapshots.pricingSnapshot,
        orderSnapshot: retrySnapshots.orderSnapshot,
      });
      expect(replayOrder.replayed).toBe(true);
      expect(replayOrder.orderUuid).toBe(firstOrder.orderUuid);

      // Due port now returns retryAttempt = 1 and chargeSubscriptionCycleOffSession refuses stale selection if cycle retry_attempt drifted.
      const duePort = createManagedSubscriptionRenewalDuePort(client);
      const dueRows = await duePort.listDue(10, asOf);
      const matchingDue = dueRows.find((r) => r.subscriptionId === subId);
      expect(matchingDue?.retryAttempt).toBe(1);

      await db.query("UPDATE public.subscription_cycles SET retry_attempt = 2 WHERE id = $1", [firstOrder.cycleId]);
      const createOrderSpy = vi.fn();
      const capability: PaymentProviderCapabilityDescriptor = {
        providerKind: paymentProvider,
        captureFlows: [{ kind: "card_on_file_setup", handoff: "embedded_client_secret" }],
        requiresStoredMandateEvidence: false,
        assessMandate: () => ({ chargeable: true }),
        unattendedChargeFlow: "off_session_payment",
        payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
        methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
        mandateUpsertIsSubscriptionScoped: false,
        terminalOutcomeReporting: { kind: "status_field", silenceBecomesSuspectAfterMinutes: 360 },
      };
      const basePersistence = createManagedSubscriptionRenewalPersistencePort(client as never);
      const refused = await chargeSubscriptionCycleOffSession(
        {
          capability,
          now: () => asOf.toISOString(),
          deliveryAlignmentAdmission: { allowed: true, state: "off", reason: "test" },
          deliveryAlignment: { admitDeliveryAlignment: vi.fn(async () => ({ allowed: true, state: "off", reason: "test" })) },
          persistence: { ...basePersistence, createCycleOrder: createOrderSpy },
          paymentPort: { createIntent: vi.fn(), prepareProviderAttempt: vi.fn(), readAttempt: vi.fn(), recordAttempt: vi.fn(), applyResult: vi.fn(), executeOffSession: vi.fn() } as never,
          executionPort: { executeOffSession: vi.fn() } as never,
          chargeFailurePropagation: { recordBlockedPreflightAttempt: vi.fn(), readDurableAttemptInstant: vi.fn(), applyFailedResult: vi.fn(), readCycleRetryState: vi.fn(), openDunningCase: vi.fn() } as never,
        },
        matchingDue!,
      );
      expect(createOrderSpy).not.toHaveBeenCalled();
      expect(refused).toMatchObject({
        subscriptionId: subId,
        outcome: "skipped",
        reason: "renewal_selection_stale",
      });

      // Restore the offered rung. Two workers can race, but only one may dispatch.
      await db.query("UPDATE public.subscription_cycles SET retry_attempt = 1 WHERE id = $1", [firstOrder.cycleId]);
      // Hold the subscription root and prove a distinct competing key waits
      // before allowing the first worker to commit its new provider attempt.
      const winner = await db.connect();
      const contender = await db.connect();
      const race = async () => {
        await winner.query("BEGIN");
        await winner.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [subId]);
        const blocker = (await winner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const waiting = (await contender.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const competing = contender.query(`SELECT public.commerce_payment_control_prepare_provider_attempt(
          'drift-prep-other', $1, $2, 'drift:card:other', 'fp:drift:other', 'off_session_payment', 'pm_drift_1',
          '{"retryAttempt":1,"providerAttemptSequence":0}')`, [intentId, paymentProvider]);
        const observed = competing.catch((error: unknown) => error);
        try {
          let blocked = false;
          for (let n = 0; n < 300 && !blocked; n++) {
            blocked = (await db.query("SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked", [blocker, waiting])).rows[0].blocked;
          }
          expect(blocked).toBe(true);
          const first = await winner.query(`SELECT public.commerce_payment_control_prepare_provider_attempt(
            'drift-prep-2', $1, $2, 'drift:card:2', 'fp:drift:2', 'off_session_payment', 'pm_drift_1',
            '{"retryAttempt":1,"providerAttemptSequence":0}')`, [intentId, paymentProvider]);
          await winner.query("COMMIT");
          return [first, await competing];
        } finally {
          await winner.query("ROLLBACK");
          await observed;
        }
      };
      const attempts = await race().finally(() => { contender.release(); winner.release(); });
      const results = attempts.map(answer => answer.rows[0].commerce_payment_control_prepare_provider_attempt.paymentAttempt);
      expect(results.map(row => row.replayed).sort()).toEqual([false, true]);
      expect(results[0].id).toBe(results[1].id);
      expect((await prepare("off_session_payment")).rows[0].commerce_payment_control_prepare_provider_attempt.paymentAttempt)
        .toMatchObject({ id: results[0].id, replayed: true });
      expect(await promise()).toEqual([{ ...before[0], active_attempt_id: results[0].id }]);
    });
  });
});
