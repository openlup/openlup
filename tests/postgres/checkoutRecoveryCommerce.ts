import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createPostgresBundleAdminWriteStore } from "@openlup/platform/catalog";
import { createPostgresCommerceReconciliationReadPort, type RefundCoverage } from "@openlup/platform/commerce/server/postgres";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import {
  activateNativePurchaseGroups, createPostgresRenewalSettlementPort, createPostgresRenewalStore, createPostgresRetryLifecycleBinding,
  createPostgresSandboxRenewalRail, createSandboxRenewalPolicy, runOneAutomaticSubscriptionRenewal, type SubscriptionQueryExecutor,
} from "@openlup/platform/subscriptions";
import { transaction } from "./catalogPublicationFixture.js";
import { bundleFixture } from "./checkoutBundleFixture.js";
import { paidGroupOrder } from "./checkoutGroupFixture.js";
import { harness as refundHarness, providerPayment } from "./checkoutOrderRefunds.js";
import { codec, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

const scope = { installation: "recovery", provider: "synthetic-provider", account: "fixture", mode: "test" } as const;

async function captureAndRefund(env: LifecycleInstallation, orderId: string) {
  const payment = await providerPayment(env, orderId, new Date().toISOString(), 7799, "XTS");
  expect(await payment.capture("original")).toMatchObject({ paymentResult: { replayed: true } });
  const { port, command, calls, evidence } = refundHarness(env, orderId);
  const request = command(1);
  expect(await port.request(request)).toMatchObject({ status: "pending", amountMinor: 3900 });
  await payment.refund("partially_refunded", 3900, "1", calls[0]!.providerIdempotencyKey);
  const result = await port.reconcile(evidence(request, 1));
  expect(result).toMatchObject({ status: "settled", amountMinor: 3900 });
  expect(await port.request(request)).toEqual({ ...result, replayed: true });
  expect(calls).toHaveLength(1);

  // The synthetic provider saw exactly one refund. Retain its complete statement
  // outside the transferred database, bound to the original accepted event.
  const { rows } = await env.owner.query(`SELECT e.id,
    to_char(t.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred,
    to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff
    FROM public.payment_provider_attempt_evidence e JOIN public.payment_truth_events t
      ON t.settlement_intent_id=e.settlement_intent_id AND t.source_evidence->>'sourceReference'=e.id::text
    WHERE e.provider=$1 AND e.provider_event_id=$2 AND e.settlement_intent_id=$3 AND e.payment_attempt_id=$4
      AND e.provider_payment_id=$5 AND t.outcome='captured' AND t.state='settled'`,
  [scope.provider, `evt:${orderId}:original`, payment.intentId, payment.attempt, `charge_${payment.attempt}`]);
  expect(rows).toHaveLength(1);
  const statement: RefundCoverage = {
    capture: { ...scope, orderId, intent: payment.intentId, evidenceId: rows[0].id, attemptId: payment.attempt,
      renewalId: null, occurredAt: rows[0].occurred, currency: "XTS", total: "7799" },
    receiptId: randomUUID(), asOf: rows[0].cutoff, complete: true, snapshots: [],
    operations: [{ operationId: `evt:${orderId}:1`, amountMinor: "3900" }],
  };
  return { request, result, statement };
}

async function checkBalance(env: LifecycleInstallation, statement: RefundCoverage) {
  const ids = [statement.capture.orderId];
  const missing = await createPostgresCommerceReconciliationReadPort(env.owner, scope).read(ids);
  expect(missing.rows).toMatchObject([{ eligible: true, refundedMinor: null, capturedLessRefundsMinor: null }]);
  const report = await createPostgresCommerceReconciliationReadPort(env.owner, scope, {
    async load() { return [statement]; },
  }).read(ids);
  expect(report.rows).toMatchObject([{ eligible: true, refundStatus: "complete", allocationStatus: "complete",
    capturedMinor: "7799", refundedMinor: "3900", capturedLessRefundsMinor: "3899" }]);
  return report.digest;
}

async function writeBundleDraft(env: LifecycleInstallation, actor: string) {
  const store = createPostgresBundleAdminWriteStore({ connectionString: env.runtime.options.connectionString! });
  try {
    return await store.upsertDraft(actor, { mode: "commit", idempotencyKey: "restore-draft",
      bundle: { code: "RECOVERY", title: "Recovery draft", fulfillmentMode: "virtual" } });
  } finally { await store.close(); }
}

export async function seedCommerce(source: LifecycleInstallation) {
  const actor = randomUUID();
  expect((await writeBundleDraft(source, actor)).idempotent).toBe(false);
  const input = await paidGroupOrder(source);
  const active = await activateNativePurchaseGroups(source.runtime, input);
  expect(active.groups).toMatchObject([{ cadenceDays: 28, status: "active" }, { cadenceDays: 56, status: "active" }]);

  const catalog = await bundleFixture(source, "XTS");
  const code = await catalog.offer({ [await catalog.component()]: 2 }, 7799);
  const basket = await catalog.purchase([{ lineKey: "pair", mode: "one_time", quantity: 1, bundle: { code } }]);
  const original = await basket.submit();
  const prior = await captureAndRefund(source, original.orderId);
  const digest = await checkBalance(source, prior.statement);

  return async (target: LifecycleInstallation) => {
    const { runtime, owner } = target;
    expect((await writeBundleDraft(target, actor)).idempotent).toBe(true);
    expect(await checkBalance(target, prior.statement)).toBe(digest);
    expect(await basket.submit(basket.key, runtime)).toEqual({ ...original, replayed: true });
    const replay = refundHarness(target, original.orderId);
    expect(await replay.port.request(prior.request)).toEqual({ ...prior.result, replayed: true });
    expect(replay.calls).toHaveLength(0);
    expect(await activateNativePurchaseGroups(runtime, input)).toEqual({
      ...active, activation: { ...active.activation, replayed: true },
    });

    const key = randomUUID();
    const sale = await basket.submit(key, runtime);
    expect(sale.replayed).toBe(false);
    expect(sale.orderId).not.toBe(original.orderId);
    expect(await basket.submit(key, runtime)).toEqual({ ...sale, replayed: true });
    await checkBalance(target, (await captureAndRefund(target, sale.orderId)).statement);

    const at = new Date(Date.parse(input.facts.unattendedChargeAuthorizedAt) + 28 * 86_400_000 + 60_000).toISOString();
    const withTransaction = <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) => transaction(runtime, work);
    const store = createPostgresRenewalStore(runtime, codec, withTransaction);
    const [due] = await store.listDue(100, at);
    expect(due?.subscriptionId).toBe(active.groups[0]!.subscriptionId);
    const rail = createPostgresSandboxRenewalRail(runtime, { scenario: "succeeded", now: () => at });
    const calls: number[] = [];
    const binding = createPostgresRetryLifecycleBinding({ executor: runtime, withTransaction,
      settlement: db => createPostgresRenewalSettlementPort(db, codec, withTransaction),
      correlate: snapshot => codec.decode(snapshot).cycle, failureTemplate: "failed", recoveryPath: "/recover" });
    const run = () => runOneAutomaticSubscriptionRenewal({ store, ...binding, inventory: createPostgresRenewalReservationPort(runtime),
      paymentRails: { resolve: () => ({ ...rail, execute(request) { calls.push(request.amountMinor); return rail.execute(request); } }) },
      policy: createSandboxRenewalPolicy(input.facts.methodRef), workerId: randomUUID() }, due!, at);
    const first = await run();
    expect(first.status).toBe("succeeded");
    expect(await run()).toMatchObject({ status: "terminal_replay", operationId: first.operationId });
    expect(calls).toEqual([7799]);
    expect(await store.listDue(100, at)).toEqual([]);
    expect((await owner.query(`SELECT i.amount_minor::int AS amount, i.currency_code AS currency FROM public.commerce_settlement_intents i
      JOIN public.commerce_orders o ON o.id=i.order_id WHERE o.status='paid' AND i.status='settled' AND o.client_id=(
        SELECT client_id FROM public.commerce_orders WHERE id=$1) ORDER BY i.amount_minor`, [input.orderId])).rows)
      .toEqual([{ amount: 7799, currency: "XXX" }, { amount: 15599, currency: "XXX" }]);
  };
}
