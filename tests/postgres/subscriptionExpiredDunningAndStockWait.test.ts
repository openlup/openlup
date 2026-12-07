import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Pool, type PoolClient, type QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createNativeRenewalCodec,
  createNativeSubscriptionBinding,
  createPostgresRenewalSettlementPort,
  createPostgresSubscriptionCommandStore,
  createSandboxRenewalPolicy,
  type SubscriptionQueryExecutor,
} from "@openlup/platform/subscriptions";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import type { RenewalDynamicTaxQuote } from "@openlup/platform/subscriptions/contracts";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import {
  qualifiedPostgresStartupOptions,
  type QualifiedPostgresInstallation,
} from "../../server/adapters/postgres/qualifiedInstall.js";
import { fixture as deliveryFixture, openCase, schedule } from "../helpers/fulfillmentNative.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import {
  closePostgres,
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from "../helpers/postgresContainer.js";
import { AT, call, later, seedRenewalStock } from "./subscriptionNativeFixture.js";

function withTx(pool: Pool) {
  return async <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T> => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  };
}

function tapLines(result: QueryResult | QueryResult[]): string[] {
  const results = Array.isArray(result) ? result : [result];
  return results
    .flatMap(part => part.rows.flatMap(row => Object.values(row)))
    .filter((value): value is string => typeof value === "string" && /^(?:ok |not ok |1\.\.|#)/u.test(value));
}

describe("SUB-2 & SUB-3 native PostgreSQL regressions (qualified-v2 service_role)", () => {
  let container: PostgresContainer | undefined;
  let owner: Pool;
  let runtime: Pool;
  const pools: Pool[] = [];

  beforeAll(async () => {
    container = await runPostgresContainer({
      name: `sub2-sub3-native-${process.pid}`,
      password: "synthetic-conformance",
    });
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    const makePool = (url: string, options?: string) => {
      const db = new Pool({ connectionString: url, options: `${options ?? ""} -c timezone=UTC` });
      pools.push(db);
      return db;
    };
    const bootstrap = makePool(container.connectionString);
    const password = randomUUID();
    const login = (name: string) => {
      const url = new URL(container!.connectionString);
      url.username = name;
      url.password = password;
      return url.toString();
    };
    await bootstrap.query(`
      CREATE ROLE sub23_m LOGIN INHERIT SUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
      ALTER DATABASE postgres OWNER TO sub23_m;
      CREATE ROLE sub23_r LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
      CREATE ROLE sub23_s LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
    `);
    const installation: QualifiedPostgresInstallation = {
      generation: "qualified-v2",
      roleMode: "installer-managed",
      bootstrapLogin: "postgres",
      migrationLogin: "sub23_m",
      runtimeLogin: "sub23_r",
      restoreLogin: "sub23_s",
    };
    owner = makePool(login("sub23_m"), qualifiedPostgresStartupOptions(installation));
    const runner = createPostgresMigrationRunner({ connectionString: "injected" }, { installation, poolFactory: () => owner });
    await runner.apply();
    expect(await runner.apply()).toEqual({ applied: [] });
    runtime = makePool(login("sub23_r"), "-c role=service_role");
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    await closePostgres(container, pools);
  }, postgresTeardownTimeoutMs);

  async function seedExpiredDunningOnPaidSubscription(initialStatus: "active" | "paused" | "cancelled") {
    await call(owner, "subscription_delivery_alignment_set_mode", ["off"]);
    const f = await deliveryFixture(owner);
    const actor = randomUUID();
    const { source, basket } = await seedRenewalStock(owner, 10, 1);
    await owner.query("UPDATE public.subscriptions SET status = $2, started_at = '2026-07-01T12:00:00Z' WHERE id = $1", [
      f.subscription,
      initialStatus === "cancelled" ? "cancelled" : "active",
    ]);
    await owner.query(
      `INSERT INTO public.subscription_renewal_terms
        (subscription_id, next_cycle_number, currency_code, stock_source_key, settlement_channel_key, unattended_charge_authorized_at, authorization_ref)
       VALUES ($1, 2, 'XXX', $2, 'sandbox', $3, 'frozen-mandate')`,
      [f.subscription, source, AT],
    );
    await owner.query(
      `INSERT INTO public.subscription_renewal_term_lines (subscription_id, line_ordinal, sku, quantity, unit_amount_minor)
       VALUES ($1, 1, $2, $3, $4)`,
      [f.subscription, basket[0]!.sku, basket[0]!.quantity, basket[0]!.unitAmountMinor],
    );
    await owner.query(
      "INSERT INTO public.subscription_method_states (subscription_id, health_state) VALUES ($1, 'healthy')",
      [f.subscription],
    );
    if (initialStatus === "paused") {
      expect(
        await call(runtime, "subscription_command_apply", [
          actor,
          f.client,
          `pause-seed:${f.subscription}`,
          f.subscription,
          "pause",
          { pausePreset: "indefinite" },
          AT,
        ]),
      ).toMatchObject({ status: "applied", subscriptionStatus: "paused" });
    }
    const unpaidCycle = randomUUID();
    const unpaidOrder = randomUUID();
    const caseId = randomUUID();
    const noticeId = randomUUID();
    const tokenHash = createHash("sha256").update(`token:${caseId}`).digest("hex");
    const unpaidOp = randomUUID();
    await owner.query(
      `INSERT INTO public.subscription_renewal_operations
        (id, subscription_id, scheduled_at, cycle_number, identity_key, operation_fingerprint, cycle_snapshot, state, claim_token, claimed_by, claimed_at, lease_expires_at, terminal_outcome, terminal_reason, terminal_at)
       VALUES ($1, $2, '2026-08-29T12:00:00Z', 2, $3, $4, '{}', 'refused', $5, 'fixture', '2026-08-29T12:00:00Z', '2026-08-29T12:05:00Z', 'refused', 'payment_expired', '2026-08-29T12:01:00Z')`,
      [unpaidOp, f.subscription, `subscription:${f.subscription}:cycle:2026-08-29T12:00:00.000Z`, "b".repeat(64), randomUUID()],
    );
    await owner.query(
      "INSERT INTO public.subscription_cycles (id, subscription_id, scheduled_at, status, renewal_operation_id, renewal_operation_fingerprint) VALUES ($1, $2, '2026-08-29T12:00:00Z', $5, $3, $4)",
      [unpaidCycle, f.subscription, unpaidOp, "b".repeat(64), initialStatus === "cancelled" ? "cancelled" : "payment_pending"],
    );
    await withTx(owner)(async db => {
      await db.query(
        `INSERT INTO public.commerce_orders (id, client_id, subscription_cycle_id, status, currency_code, total_amount_minor)
         VALUES ($1, $2, $3, $4, 'XXX', 200)`,
        [unpaidOrder, f.client, unpaidCycle, initialStatus === "cancelled" ? "cancelled" : "pending_payment"],
      );
      await db.query(
        `INSERT INTO public.commerce_order_items (order_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor)
         VALUES ($1, 1, 2, 100, 200)`,
        [unpaidOrder],
      );
    });
    await owner.query(
      `INSERT INTO public.subscription_dunning_cases
        (id, subscription_id, cycle_id, client_id, status, retry_attempt, idempotency_key, opened_at, updated_at, expired_at)
       VALUES ($1, $2, $3, $4, 'expired', 4, $5, $6, $6, $6)`,
      [caseId, f.subscription, unpaidCycle, f.client, `expired:${caseId}`, AT],
    );
    await owner.query(
      `INSERT INTO public.subscription_dunning_notifications
        (id, case_id, subscription_id, recipient_ref, recipient_kind, notification_kind, template_slug, retry_attempt, recovery_url_path, status)
       VALUES ($1, $2, $3, $4, 'customer', 'payment_expired', 'payment_expired', 0, '/recover/expired', 'queued')`,
      [noticeId, caseId, f.subscription, f.client],
    );
    await owner.query(
      `INSERT INTO public.commerce_checkout_recovery_tokens (order_id, client_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '7 days')`,
      [unpaidOrder, f.client, tokenHash],
    );
    return { ...f, actor, caseId, noticeId, unpaidCycle, unpaidOrder, tokenHash };
  }

  async function seedFuturePaidCycleWithShipment(subscription: string, client: string) {
    const opId = randomUUID();
    const cycleId = randomUUID();
    const orderId = randomUUID();
    const shipmentId = randomUUID();
    const cycleAt = "2026-10-01T12:00:00.000Z";
    const nextCycleAt = "2026-10-29T12:00:00.000Z";
    await owner.query("UPDATE public.subscriptions SET next_cycle_at = $2 WHERE id = $1", [subscription, nextCycleAt]);
    await owner.query(
      `INSERT INTO public.subscription_renewal_operations
        (id, subscription_id, scheduled_at, cycle_number, identity_key, operation_fingerprint, cycle_snapshot, state, claim_token, claimed_by, claimed_at, lease_expires_at, terminal_outcome, terminal_at)
       VALUES ($1, $2, $3, 3, $4, $5, '{}', 'succeeded', $6, 'fixture', $3, $3::timestamptz + interval '1 hour', 'succeeded', $3)`,
      [opId, subscription, cycleAt, `subscription:${subscription}:cycle:${cycleAt}`, "d".repeat(64), randomUUID()],
    );
    await owner.query(
      `INSERT INTO public.subscription_cycles
        (id, subscription_id, scheduled_at, status, renewal_operation_id, renewal_operation_fingerprint)
       VALUES ($1, $2, $3, 'paid', $4, $5)`,
      [cycleId, subscription, cycleAt, opId, "d".repeat(64)],
    );
    await withTx(owner)(async db => {
      await db.query(
        `INSERT INTO public.commerce_orders (id, client_id, subscription_cycle_id, status, currency_code, total_amount_minor)
         VALUES ($1, $2, $3, 'paid', 'XXX', 200)`,
        [orderId, client, cycleId],
      );
      await db.query(
        `INSERT INTO public.commerce_order_items (order_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor)
         VALUES ($1, 1, 2, 100, 200)`,
        [orderId],
      );
    });
    await owner.query(
      `INSERT INTO public.fulfillment_shipments (id, order_id, port_key, provider_type, create_idempotency_key)
       VALUES ($1, $2, 'fixture-port', '3pl', $3)`,
      [shipmentId, orderId, `future-ship:${shipmentId}`],
    );
    return { order: orderId, shipment: shipmentId, cycle: cycleId };
  }

  it("SUB-2: native resume closes historical expired dunning cases without false payment recovery and restores self-service + delivery alignment", async () => {
    const f = await seedExpiredDunningOnPaidSubscription("paused");
    const observedBlockers: Array<string | null> = [];
    const store = createPostgresSubscriptionCommandStore({
      withTransaction: withTx(runtime),
      admitSubscriptionCommand: async facts => {
        observedBlockers.push(facts.paymentBlocker);
      },
    });

    // Before resume: paymentBlocker reports payment_expired.
    expect(
      await store.apply({
        actorId: f.actor,
        clientId: f.client,
        subscriptionId: f.subscription,
        idempotencyKey: `resume-expired:${f.subscription}`,
        action: "resume",
        payload: {},
        now: later(1),
      }),
    ).toMatchObject({ status: "applied", subscriptionStatus: "active" });
    expect(observedBlockers).toEqual(["payment_expired"]);

    // Expired dunning row is closed as cancelled (NOT recovered!), expired_at cleared, queued notice skipped, token revoked.
    expect(
      (await owner.query("SELECT status, next_retry_at, expired_at, recovered_at FROM public.subscription_dunning_cases WHERE id = $1", [f.caseId])).rows,
    ).toEqual([{ status: "cancelled", next_retry_at: null, expired_at: null, recovered_at: null }]);
    expect(
      (await owner.query("SELECT status, error, recovery_url_path FROM public.subscription_dunning_notifications WHERE id = $1", [f.noticeId])).rows,
    ).toEqual([{ status: "skipped", error: "subscription_resumed", recovery_url_path: null }]);
    expect(
      (await owner.query("SELECT revoked_at IS NOT NULL AS revoked FROM public.commerce_checkout_recovery_tokens WHERE token_hash = $1", [f.tokenHash])).rows,
    ).toEqual([{ revoked: true }]);

    // dunning_lifecycle_scan_recovered must NOT emit a false payment recovery.
    expect(
      (await owner.query("SELECT case_id FROM public.dunning_lifecycle_scan_recovered(7, 50) WHERE case_id = $1", [f.caseId])).rows,
    ).toEqual([]);

    // Replay of resume is idempotent.
    expect(
      await store.apply({
        actorId: f.actor,
        clientId: f.client,
        subscriptionId: f.subscription,
        idempotencyKey: `resume-expired:${f.subscription}`,
        action: "resume",
        payload: {},
        now: later(2),
      }),
    ).toMatchObject({ status: "replayed", originalStatus: "applied" });

    // After resume: self-service commands see paymentBlocker: null and succeed!
    observedBlockers.length = 0;
    expect(
      await store.apply({
        actorId: f.actor,
        clientId: f.client,
        subscriptionId: f.subscription,
        idempotencyKey: `skip-after-resume:${f.subscription}`,
        action: "skip_next_cycle",
        payload: {},
        now: later(2),
      }),
    ).toMatchObject({ status: "applied", subscriptionStatus: "active" });
    expect(observedBlockers).toEqual([null]);

    // After resume: delivery alignment qualifies & aligns late delivery on a future cycle (not forced into manual_review/open_dunning).
    const future = await seedFuturePaidCycleWithShipment(f.subscription, f.client);
    await openCase(owner, { ...f, order: future.order, shipment: future.shipment }, "auto_align");
    await call(runtime, "fulfillment_record_alignment_arrival", [
      `arrival-resume:${future.shipment}`,
      future.shipment,
      "2026-11-08T12:00:00Z",
      `evidence:${future.shipment}`,
    ]);
    expect(await schedule(owner, f.subscription)).toMatchObject({
      status: "active",
      next_cycle_at: new Date("2026-12-06T12:00:00Z"),
    });
    expect(
      (await owner.query("SELECT state, manual_review_reason FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id = $1", [future.order])).rows,
    ).toEqual([{ state: "aligned", manual_review_reason: null }]);
  }, 30_000);

  it("SUB-2: native cancel -> reactivate closes expired dunning cases and restores self-service + delivery alignment", async () => {
    const f = await seedExpiredDunningOnPaidSubscription("active");
    const observedBlockers: Array<string | null> = [];
    const store = createPostgresSubscriptionCommandStore({
      withTransaction: withTx(runtime),
      admitSubscriptionCommand: async facts => {
        observedBlockers.push(facts.paymentBlocker);
      },
    });

    expect(
      await store.apply({
        actorId: f.actor,
        clientId: f.client,
        subscriptionId: f.subscription,
        idempotencyKey: `cancel-expired:${f.subscription}`,
        action: "cancel",
        payload: {},
        now: later(1),
      }),
    ).toMatchObject({ status: "applied", subscriptionStatus: "cancelled" });
    expect(observedBlockers).toEqual(["payment_expired"]);
    expect(
      (await owner.query("SELECT status, next_retry_at, expired_at, recovered_at FROM public.subscription_dunning_cases WHERE id = $1", [f.caseId])).rows,
    ).toEqual([{ status: "cancelled", next_retry_at: null, expired_at: null, recovered_at: null }]);
    expect(
      (await owner.query("SELECT status, error, recovery_url_path FROM public.subscription_dunning_notifications WHERE id = $1", [f.noticeId])).rows,
    ).toEqual([{ status: "skipped", error: "subscription_cancelled", recovery_url_path: null }]);
    expect(
      (await owner.query("SELECT revoked_at IS NOT NULL AS revoked FROM public.commerce_checkout_recovery_tokens WHERE token_hash = $1", [f.tokenHash])).rows,
    ).toEqual([{ revoked: true }]);

    observedBlockers.length = 0;
    expect(
      await store.apply({
        actorId: f.actor,
        clientId: f.client,
        subscriptionId: f.subscription,
        idempotencyKey: `reactivate-expired:${f.subscription}`,
        action: "reactivate",
        payload: { confirmedChargeTiming: true },
        now: later(2),
      }),
    ).toMatchObject({ status: "applied", subscriptionStatus: "active" });
    expect(observedBlockers).toEqual([null]);

    // Delivery alignment works cleanly on a future cycle after reactivate!
    const future = await seedFuturePaidCycleWithShipment(f.subscription, f.client);
    await openCase(owner, { ...f, order: future.order, shipment: future.shipment }, "auto_align");
    await call(runtime, "fulfillment_record_alignment_arrival", [
      `arrival-reactivate:${future.shipment}`,
      future.shipment,
      "2026-11-08T12:00:00Z",
      `evidence:${future.shipment}`,
    ]);
    expect(await schedule(owner, f.subscription)).toMatchObject({
      status: "active",
      next_cycle_at: new Date("2026-12-06T12:00:00Z"),
    });
    expect(
      (await owner.query("SELECT state, manual_review_reason FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id = $1", [future.order])).rows,
    ).toEqual([{ state: "aligned", manual_review_reason: null }]);

    // Pre-fix cancelled subscription with lingering expired row is also healed on reactivate.
    const g = await seedExpiredDunningOnPaidSubscription("cancelled");
    expect(
      await call(runtime, "subscription_command_apply", [
        g.actor,
        g.client,
        `reactivate-legacy:${g.subscription}`,
        g.subscription,
        "reactivate",
        { confirmedChargeTiming: true },
        later(2),
      ]),
    ).toMatchObject({ status: "applied", subscriptionStatus: "active" });
    expect(
      (await owner.query("SELECT status, expired_at FROM public.subscription_dunning_cases WHERE id = $1", [g.caseId])).rows,
    ).toEqual([{ status: "cancelled", expired_at: null }]);
  }, 30_000);

  it("SUB-3: net_fixed stock-wait with expired frozen tax quote never acquires/extends ATP holds and closes wait case at 72h cap", async () => {
    await call(owner, "subscription_delivery_alignment_set_mode", ["off"]);
    const codec = createNativeRenewalCodec();

    async function seedNetFixedSubscription(initialStock: number) {
      const client = randomUUID();
      const subscription = randomUUID();
      const activationOrder = randomUUID();
      const activationCycle = randomUUID();
      const { source, basket } = await seedRenewalStock(owner, initialStock, 1);

      await owner.query("INSERT INTO public.clients (id, email) VALUES ($1, $2)", [client, `${client}@example.invalid`]);
      await owner.query(
        "INSERT INTO public.subscriptions (id, client_id, cadence_days, next_cycle_at, status) VALUES ($1, $2, 28, $3, 'active')",
        [subscription, client, AT],
      );
      await owner.query(
        "INSERT INTO public.subscription_cycles (id, subscription_id, scheduled_at, status) VALUES ($1, $2, '2026-08-04T12:00:00Z', 'paid')",
        [activationCycle, subscription],
      );
      await withTx(owner)(async db => {
        await db.query(
          `INSERT INTO public.commerce_orders (id, client_id, subscription_cycle_id, status, currency_code, total_amount_minor)
           VALUES ($1, $2, $3, 'paid', 'USD', 200)`,
          [activationOrder, client, activationCycle],
        );
        await db.query(
          `INSERT INTO public.commerce_order_items (order_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor)
           VALUES ($1, 1, 2, 100, 200)`,
          [activationOrder],
        );
      });
      await owner.query(
        `INSERT INTO public.subscription_activations
          (order_id, client_id, subscription_id, cadence_days, state, payment_fingerprint, activation_idempotency_key, declare_idempotency_key, declared_at, activated_at)
         VALUES ($1, $2, $3, 28, 'active', $4, $5, $6, '2026-08-04T12:00:00Z', '2026-08-04T12:00:00Z')`,
        [activationOrder, client, subscription, "a".repeat(64), `act:${activationOrder}`, `decl:${activationOrder}`],
      );
      await owner.query(
        `INSERT INTO public.subscription_renewal_terms
          (subscription_id, next_cycle_number, currency_code, stock_source_key, settlement_channel_key, unattended_charge_authorized_at, authorization_ref)
         VALUES ($1, 1, 'USD', $2, 'sandbox', $3, 'frozen-mandate')`,
        [subscription, source, AT],
      );
      await owner.query(
        `INSERT INTO public.subscription_renewal_term_lines (subscription_id, line_ordinal, sku, quantity, unit_amount_minor)
         VALUES ($1, 1, $2, $3, $4)`,
        [subscription, basket[0]!.sku, basket[0]!.quantity, basket[0]!.unitAmountMinor],
      );
      await owner.query(
        "INSERT INTO public.subscription_method_states (subscription_id, health_state) VALUES ($1, 'healthy')",
        [subscription],
      );
      const purchaseFacts = {
        templateId: "starter:us-net-fixed",
        shippingAmountMinor: 0,
        acquisitionRef: null,
        renewalTerms: {
          version: "native.renewal-terms.v1",
          pricingMode: "net_fixed",
        },
      };
      await owner.query(
        `INSERT INTO public.subscription_renewal_attachments (order_id, subscription_id, purchase_facts, completed_at)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [activationOrder, subscription, JSON.stringify(purchaseFacts), AT],
      );
      return { client, subscription, source, sku: basket[0]!.sku };
    }

    let currentNow = AT;
    const taxQuote: RenewalDynamicTaxQuote = {
      taxAmountMinor: 16,
      taxCalculationRef: "taxcalc_pg_sub3",
      taxCalculationExpiresAt: later(1),
      taxEvidenceDigest: "c".repeat(64),
    };
    let dynamicTaxCalls = 0;

    const binding = createNativeSubscriptionBinding({
      enabled: true,
      population: "sub3-real-pg",
      executor: runtime,
      withTransaction: withTx(runtime),
      withRunLease: async (_population, work) => work(),
      codec: { ...codec, withDestination: undefined },
      settlement: db => createPostgresRenewalSettlementPort(db, codec),
      inventory: createPostgresRenewalReservationPort(runtime),
      paymentRails: {
        resolve: () => ({
          execute: async () => {
            throw new Error("must_not_execute_payment_on_expired_tax");
          },
          findExternalAttempt: async () => null,
          readOutcome: async () => {
            throw new Error("unused");
          },
        }),
      },
      policy: createSandboxRenewalPolicy("sandbox_method"),
      dynamicTax: {
        async quote() {
          dynamicTaxCalls += 1;
          return { kind: "quoted", tax: taxQuote };
        },
      },
      retry: {
        readFrozenMandate: async () => {
          throw new Error("unused");
        },
        retryInput: () => {
          throw new Error("unused");
        },
        payments: {
          execute: async () => {
            throw new Error("unused");
          },
          readOutcome: async () => {
            throw new Error("unused");
          },
        },
        recoveredTemplate: "recovered",
      },
      failureTemplate: "failed",
      recoveryPath: "/recover",
      workerId: "sub3-worker",
      now: () => currentNow,
      catalogue: { version: "1", migration: "test" },
      readiness: async () => ({
        state: "ready",
        candidate: { artifact: "test", configuration: "test", environment: "disposable", database: "test", schema: "complete" },
        loadedPackages: [],
        issues: [],
      }),
    });

    const renewalsOf = (run: Awaited<ReturnType<typeof binding.services.run>>) => {
      if (!run || !("renewals" in run)) {
        throw new Error(`expected renewal run result, got ${JSON.stringify(run)}`);
      }
      return run.renewals;
    };

    // Scenario A: shortage at T=0h -> stock replenished at T=2h after tax quote expired at T=1h -> refused at T=73h.
    const a = await seedNetFixedSubscription(0);
    currentNow = AT;
    const initialRun = await binding.services.run();
    const initialResult = renewalsOf(initialRun).find(r => r.subscriptionId === a.subscription);
    expect(initialResult).toMatchObject({ status: "refused", reason: "inventory_unavailable" });
    expect(dynamicTaxCalls).toBe(1);
    expect(
      (await owner.query("SELECT state FROM public.subscription_stock_wait_cases WHERE subscription_id = $1", [a.subscription])).rows,
    ).toEqual([{ state: "waiting" }]);

    // Replenish stock, advance past taxCalculationExpiresAt (later(1)), stay within 72h cap!
    await owner.query("UPDATE public.fulfillment_stock_current SET total_quantity = 10, for_sale_quantity = 10 WHERE source_key = $1", [a.source]);
    for (const atTime of [later(2), later(24), later(48)]) {
      currentNow = atTime;
      const run = await binding.services.run();
      expect(renewalsOf(run).find(r => r.subscriptionId === a.subscription)).toMatchObject({
        status: "deferred",
        reason: "tax_calculation_expired",
      });
      // ZERO ATP holds acquired! Wait case stays waiting, never flips to stock_secured!
      expect(
        (await owner.query(
          `SELECT count(*)::int AS held FROM public.fulfillment_inventory_reservations r
           JOIN public.subscription_renewal_operations op ON op.id = r.renewal_operation_id
           WHERE op.subscription_id = $1 AND r.status = 'held'`,
          [a.subscription],
        )).rows[0],
      ).toEqual({ held: 0 });
      expect(
        (await owner.query("SELECT state FROM public.subscription_stock_wait_cases WHERE subscription_id = $1", [a.subscription])).rows,
      ).toEqual([{ state: "waiting" }]);
    }

    // Advance past 72h cap -> refuses cleanly WITHOUT acquiring ATP hold, closes stock-wait case!
    currentNow = later(73);
    const capRun = await binding.services.run();
    expect(renewalsOf(capRun).find(r => r.subscriptionId === a.subscription)).toMatchObject({
      status: "refused",
      reason: "tax_deferral_cap_exceeded",
    });
    expect(
      (await owner.query("SELECT state, terminal_reason FROM public.subscription_renewal_operations WHERE subscription_id = $1", [a.subscription])).rows,
    ).toEqual([{ state: "refused", terminal_reason: "tax_deferral_cap_exceeded" }]);
    expect(
      (await owner.query("SELECT state, block_reason, closed_at IS NOT NULL AS has_closed_at FROM public.subscription_stock_wait_cases WHERE subscription_id = $1", [a.subscription])).rows,
    ).toEqual([{ state: "closed", block_reason: "tax_deferral_cap_exceeded", has_closed_at: true }]);
    expect(
      (await owner.query(
        `SELECT count(*)::int AS held FROM public.fulfillment_inventory_reservations r
         JOIN public.subscription_renewal_operations op ON op.id = r.renewal_operation_id
         WHERE op.subscription_id = $1 AND r.status = 'held'`,
        [a.subscription],
      )).rows[0],
    ).toEqual({ held: 0 });
    // Never selected as stock-wait candidate again!
    expect(
      ((await call(runtime, "subscription_stock_wait_candidates", [50, later(74)])) as Array<{ snapshot: { subscriptionId: string } }>)
        .filter(row => row.snapshot.subscriptionId === a.subscription),
    ).toEqual([]);

    // Scenario B: already stock_secured with held ATP reservation when tax quote expires -> hold is NOT re-extended; 72h refusal releases hold and closes wait case.
    const b = await seedNetFixedSubscription(0);
    currentNow = AT;
    await binding.services.run();
    await owner.query("UPDATE public.fulfillment_stock_current SET total_quantity = 10, for_sale_quantity = 10 WHERE source_key = $1", [b.source]);
    const bOp = (await owner.query("SELECT id, operation_fingerprint FROM public.subscription_renewal_operations WHERE subscription_id = $1", [b.subscription])).rows[0] as { id: string; operation_fingerprint: string };
    // Simulate stock secured at T=0h30m (before tax quote expired at T=1h), then worker died before prepare.
    await call(runtime, "subscription_stock_wait_recover_refusal", [bOp.id, bOp.operation_fingerprint, "sub3-worker", later(0.5)]);
    // Keep the reservation hold artificially unexpired across the T=2h check to prove it is NOT re-extended.
    const originalHoldExpiry = later(3);
    await owner.query("UPDATE public.fulfillment_inventory_reservations SET expires_at = $2 WHERE renewal_operation_id = $1", [bOp.id, originalHoldExpiry]);

    currentNow = later(2);
    const bDeferred = await binding.services.run();
    expect(renewalsOf(bDeferred).find(r => r.subscriptionId === b.subscription)).toMatchObject({
      status: "deferred",
      reason: "tax_calculation_expired",
    });
    expect(
      (await owner.query("SELECT status, expires_at FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id = $1", [bOp.id])).rows[0],
    ).toEqual({ status: "held", expires_at: new Date(originalHoldExpiry) });

    // At T=73h (keep hold unexpired until refusal to also test release inside subscription_refuse_renewal_preflight):
    await owner.query("UPDATE public.fulfillment_inventory_reservations SET expires_at = $2 WHERE renewal_operation_id = $1", [bOp.id, later(75)]);
    currentNow = later(73);
    const bRefused = await binding.services.run();
    expect(renewalsOf(bRefused).find(r => r.subscriptionId === b.subscription)).toMatchObject({
      status: "refused",
      reason: "tax_deferral_cap_exceeded",
    });
    expect(
      (await owner.query("SELECT status, terminal_reason, expires_at FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id = $1", [bOp.id])).rows,
    ).toEqual([{ status: "released", terminal_reason: "tax_deferral_cap_exceeded", expires_at: null }]);
    expect(
      (await owner.query("SELECT state, block_reason, closed_at IS NOT NULL AS has_closed_at FROM public.subscription_stock_wait_cases WHERE renewal_operation_id = $1", [bOp.id])).rows,
    ).toEqual([{ state: "closed", block_reason: "tax_deferral_cap_exceeded", has_closed_at: true }]);
  }, 60_000);
});

describe("SUB-2 managed PostgreSQL regressions (cancel -> reactivate closes expired dunning)", () => {
  let container: PostgresContainer | undefined;
  let pool: Pool;
  let db: PoolClient;

  beforeAll(async () => {
    container = await runManagedCompatPostgres({
      name: `sub2-managed-${process.pid}`,
      password: "synthetic-conformance",
    });
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    pool = new Pool({
      connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:"),
      max: 2,
    });
    db = await pool.connect();
    await db.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
    for (const role of ["postgres", "supabase_admin"]) {
      for (const scope of ["", " IN SCHEMA public"]) {
        for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
          await db.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE ALL ON ${kind} FROM PUBLIC, anon, authenticated, service_role`);
        }
      }
    }
    await db.query("SET ROLE postgres");
    const names = readdirSync("supabase/migrations").filter(name => name.endsWith(".sql")).sort();
    expect(names).toContain("20261207140001_managed_cancel_expired_dunning.sql");
    for (const name of names) {
      const sql = readFileSync(`supabase/migrations/${name}`, "utf8").replace(/^\\(?:un)?restrict [A-Za-z0-9]+\r?$/gmu, "");
      await db.query(sql);
    }
    await db.query("RESET ROLE; CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions");
    await db.query(`DO $$ DECLARE fn regprocedure; BEGIN
      FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p
        JOIN pg_depend d ON d.objid=p.oid AND d.classid='pg_proc'::regclass
        JOIN pg_extension e ON e.oid=d.refobjid WHERE e.extname='pgtap' AND d.deptype='e'
      LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC',fn); END LOOP;
    END $$; SET ROLE postgres; SET search_path=public,extensions`);
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    db?.release();
    await closePostgres(container, pool);
  }, postgresTeardownTimeoutMs);

  it.each([
    "subscription_cancel_closes_dunning_test.sql",
    "subscription_resume_after_expired_dunning_test.sql",
  ])("preserves existing managed pgTAP suite: %s", async file => {
    try {
      const result = await db.query(readFileSync(`supabase/tests/${file}`, "utf8"));
      const tap = tapLines(result);
      expect(tap.length).toBeGreaterThan(1);
      expect(tap.filter(line => /^not ok |^# (?:Looks like|Failed)/u.test(line)), tap.join("\n")).toEqual([]);
    } finally {
      await db.query("ROLLBACK; RESET ROLE; SET ROLE postgres; SET search_path=public,extensions");
    }
  }, 120_000);

  it("closes expired dunning cases and payment_failed cycles on managed cancel -> reactivate (and pre-fix cancelled -> reactivate)", async () => {
    try {
      await db.query("BEGIN");
      const authUser = randomUUID();
      const clientId = randomUUID();
      const subId = randomUUID();
      const prodId = randomUUID();
      const skuId = randomUUID();
      const cycleId = randomUUID();
      const orderId = randomUUID();
      const intentId = randomUUID();
      const caseId = randomUUID();
      const tokenHash = createHash("sha256").update(`managed-expired-token:${caseId}`).digest("hex");

      await db.query("INSERT INTO auth.users (id) VALUES ($1)", [authUser]);
      await db.query("INSERT INTO public.clients (id, email, auth_user_id) VALUES ($1, $2, $3)", [
        clientId,
        `${clientId}@example.invalid`,
        authUser,
      ]);
      await db.query(
        `INSERT INTO public.subscriptions
          (id, client_id, cadence_days, currency, status, started_at, next_cycle_at, payment_method_ref, payment_method_kind)
         VALUES ($1, $2, 30, 'XTS', 'paused', '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 'pm_managed_exp', 'card')`,
        [subId, clientId],
      );
      await db.query("INSERT INTO public.catalog_products (id, slug, name, status) VALUES ($1, $2, 'Managed Exp', 'active')", [
        prodId,
        `managed-exp-${prodId}`,
      ]);
      await db.query(
        `INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, status, net_weight_g, kcal_per_unit)
         VALUES ($1, $2, $3, 'Managed Exp SKU', 'dog', 'active', 400, 350)`,
        [skuId, prodId, `MEXP-${skuId.slice(0, 8)}`],
      );
      await db.query(
        `INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
         VALUES ($1, $2, 1, 0, false, 1)`,
        [subId, skuId],
      );
      await db.query(
        `INSERT INTO public.commerce_payment_method_refs
          (id, client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref, status, active)
         VALUES ($1, $2, $3, 'card_rail', 'card', 'cus_managed_exp', 'pm_managed_exp', 'active', true)`,
        [randomUUID(), clientId, subId],
      );
      await db.query(
        `INSERT INTO public.subscription_cycles
          (id, subscription_id, cycle_number, scheduled_at, status, engine_idempotency_key, retry_attempt, failure_reason)
         VALUES ($1, $2, 1, '2026-06-01T00:00:00Z', 'payment_failed', $3, 4, 'payment_expired')`,
        [cycleId, subId, `mexp-cycle:${cycleId}`],
      );
      await db.query(
        `INSERT INTO public.commerce_orders
          (id, client_id, subscription_id, subscription_cycle_id, mode, status, currency, region_code, size_constraint, subtotal_cents, discount_cents, total_cents)
         VALUES ($1, $2, $3, $4, 'subscription_cycle', 'pending_payment', 'XTS', 'ZZ', '{"kind":"units","value":30}'::jsonb, 1000, 0, 1000)`,
        [orderId, clientId, subId, cycleId],
      );
      const createdIntentId = (
        await db.query(
          `SELECT (public.commerce_payment_control_create_intent(
            $1, 'subscription_cycle', $2, $3, $4, 1000, 'XTS', '{}'::jsonb
          ) -> 'paymentIntent' ->> 'id')::uuid AS id`,
          [`mexp-intent:${intentId}`, orderId, subId, cycleId],
        )
      ).rows[0].id as string;
      await db.query("UPDATE public.commerce_payment_intents SET status = 'failed' WHERE id = $1", [createdIntentId]);
      await db.query(
        `INSERT INTO public.subscription_dunning_cases
          (id, subscription_id, cycle_id, order_id, payment_intent_id, client_id, status, retry_attempt, opened_at, expired_at, last_event_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'expired', 4, '2026-06-01T00:00:00Z', '2026-06-08T00:00:00Z', '2026-06-08T00:00:00Z')`,
        [caseId, subId, cycleId, orderId, createdIntentId, clientId],
      );
      await db.query(
        `INSERT INTO public.subscription_payment_recovery_tokens
          (case_id, subscription_id, cycle_id, order_id, client_id, token_hash, purpose, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'resume_subscription', '2026-08-01T00:00:00Z')`,
        [caseId, subId, cycleId, orderId, clientId, tokenHash],
      );
      await db.query(
        `INSERT INTO public.subscription_dunning_notifications
          (case_id, subscription_id, cycle_id, order_id, payment_intent_id, recipient_kind, recipient_ref, notification_kind, template_slug, retry_attempt, idempotency_key, recovery_url_path, status)
         VALUES ($1, $2, $3, $4, $5, 'customer', $6, 'payment_expired', 'payment_expired', 4, $7, '/recover/mexp', 'queued')`,
        [caseId, subId, cycleId, orderId, createdIntentId, clientId, `mexp-notice:${caseId}`],
      );

      // Cancel while paused with expired dunning case!
      const cancelRes = (
        await db.query(
          `SELECT public.customer_self_service_apply_subscription_action(
            $1, $2, $3, 'cancel', '{}'::jsonb, '2026-07-01T10:00:00Z'::timestamptz
          ) AS result`,
          [authUser, `mexp-cancel:${subId}`, subId],
        )
      ).rows[0].result;
      expect(cancelRes.subscriptionAction).toMatchObject({ status: "applied", subscriptionStatus: "cancelled" });

      expect(
        (await db.query("SELECT status, next_retry_at, metadata->>'closedReason' AS closed_reason FROM public.subscription_dunning_cases WHERE id = $1", [caseId])).rows,
      ).toEqual([{ status: "cancelled", next_retry_at: null, closed_reason: "subscription_cancelled" }]);
      expect(
        (await db.query("SELECT revoked_at IS NOT NULL AS revoked FROM public.subscription_payment_recovery_tokens WHERE token_hash = $1", [tokenHash])).rows,
      ).toEqual([{ revoked: true }]);
      expect(
        (await db.query("SELECT status, recovery_url_path FROM public.subscription_dunning_notifications WHERE case_id = $1", [caseId])).rows,
      ).toEqual([{ status: "skipped", recovery_url_path: null }]);
      expect(
        (await db.query("SELECT status FROM public.subscription_cycles WHERE id = $1", [cycleId])).rows,
      ).toEqual([{ status: "cancelled" }]);
      expect(
        (await db.query("SELECT status FROM public.commerce_orders WHERE id = $1", [orderId])).rows,
      ).toEqual([{ status: "cancelled" }]);
      expect(
        (await db.query("SELECT status FROM public.commerce_payment_intents WHERE id = $1", [createdIntentId])).rows,
      ).toEqual([{ status: "cancelled" }]);

      // Reactivate -> subscription becomes active, due-list admits it, and self-service skip works!
      const reactivateRes = (
        await db.query(
          `SELECT public.customer_self_service_apply_subscription_action(
            $1, $2, $3, 'reactivate', '{"confirmedChargeTiming":true}'::jsonb, '2026-07-02T10:00:00Z'::timestamptz
          ) AS result`,
          [authUser, `mexp-reactivate:${subId}`, subId],
        )
      ).rows[0].result;
      expect(reactivateRes.subscriptionAction).toMatchObject({ status: "applied", subscriptionStatus: "active" });

      // Reactivated subscription is admitted by subscription_list_due_for_renewal once next_cycle_at (2026-07-04T10:00Z) arrives!
      const dueRows = (
        await db.query(
          "SELECT subscription_id FROM public.subscription_list_due_for_renewal(50, '2026-07-05T00:00:00Z'::timestamptz) WHERE subscription_id = $1",
          [subId],
        )
      ).rows;
      expect(dueRows).toEqual([{ subscription_id: subId }]);

      // No open or expired dunning rows remain!
      expect(
        (await db.query("SELECT count(*)::int AS n FROM public.subscription_dunning_cases WHERE subscription_id = $1 AND status IN ('open', 'expired')", [subId])).rows,
      ).toEqual([{ n: 0 }]);

      // Pre-fix cancelled subscription with lingering expired dunning case is also closed on reactivate!
      await db.query("UPDATE public.subscriptions SET status = 'cancelled' WHERE id = $1", [subId]);
      await db.query("UPDATE public.subscription_dunning_cases SET status = 'expired' WHERE id = $1", [caseId]);
      await db.query("UPDATE public.subscription_cycles SET status = 'payment_failed' WHERE id = $1", [cycleId]);
      const reactivatePreFix = (
        await db.query(
          `SELECT public.customer_self_service_apply_subscription_action(
            $1, $2, $3, 'reactivate', '{"confirmedChargeTiming":true}'::jsonb, '2026-07-03T10:00:00Z'::timestamptz
          ) AS result`,
          [authUser, `mexp-reactivate-prefix:${subId}`, subId],
        )
      ).rows[0].result;
      expect(reactivatePreFix.subscriptionAction).toMatchObject({ status: "applied", subscriptionStatus: "active" });
      expect(
        (await db.query("SELECT status FROM public.subscription_dunning_cases WHERE id = $1", [caseId])).rows,
      ).toEqual([{ status: "cancelled" }]);
      expect(
        (await db.query("SELECT status FROM public.subscription_cycles WHERE id = $1", [cycleId])).rows,
      ).toEqual([{ status: "cancelled" }]);
    } finally {
      await db.query("ROLLBACK; RESET ROLE; SET ROLE postgres; SET search_path=public,extensions");
    }
  }, 60_000);
});
