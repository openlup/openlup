import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import {
  activateNativePurchaseGroups, activateNativePurchaseWithRenewal, createPostgresPurchaseRenewalWriter, createPostgresRenewalSettlementPort,
  createPostgresRenewalStore, createPostgresRetryLifecycleBinding, createPostgresRetryStore,
  createPostgresSandboxRenewalRail, createSandboxRenewalPolicy, resolveNativePurchaseGroupRefund,
  resumeNativePurchaseGroups, runOneAutomaticSubscriptionRenewal, simulateNativePurchaseGroupRefund, type SubscriptionQueryExecutor,
} from "@openlup/platform/subscriptions";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { transaction } from "./catalogPublicationFixture.js";
import { groupDraft, paidGroupOrder } from "./checkoutGroupFixture.js";
import { call, codec, lifecycleInstallation, truth, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

let env: LifecycleInstallation;
beforeAll(async () => { env = await lifecycleInstallation("qualified-v2"); }, postgresSetupTimeoutMs);
afterAll(() => env?.close(), postgresTeardownTimeoutMs);

it("rejects a fabricated partition before a receipt, including splitting a bundle at an equal price", async () => {
  const { draft, renewalGroups, submit, f } = await groupDraft(env);
  const [short, long] = renewalGroups;
  const [high, low] = short!.lineKeys;
  for (const invalid of [
    [], [short], [short, { ...long, cadenceDays: 28 }], [long, short],
    [short, { ...long, lineKeys: ["extra"] }], [short, { ...long, lineKeys: ["loose", high] }],
    [short, { ...long, shippingMinor: 0, totalMinor: 3900 }],
    [{ ...short, lineKeys: ["loose", low] }, { ...long, lineKeys: [high] }],
  ]) {
    Object.assign(draft.context, { renewalGroups: invalid });
    await expect(submit()).rejects.toThrow("commerce_order_draft_invalid_renewal_groups");
  }
  expect((await env.owner.query("SELECT id FROM public.commerce_orders WHERE client_id=$1", [f.clientId])).rows).toEqual([]);
  const code = await f.offer({ [draft.lines[0]!.sku]: 2 }, 7799, "one_time");
  const once = await f.purchase([{ lineKey: "once", mode: "one_time", quantity: 1, bundle: { code } }]);
  Object.assign(once.draft.context, { renewalGroups });
  await expect(once.submit()).rejects.toThrow("commerce_order_draft_invalid_renewal_groups");
  Reflect.deleteProperty(once.draft.context, "renewalGroups");
  expect(await once.submit()).toMatchObject({ replayed: false });
});

it("persists two paid duties before callback and refuses the single writer, wrong evidence and cross-order reads", async () => {
  const input = await paidGroupOrder(env);
  const links = async (order: string | null, subscription: string | null) => (await env.runtime.query(
    "SELECT * FROM public.subscription_purchase_group_links($1,$2) ORDER BY cadence_days", [order, subscription])).rows;
  expect(await links(input.orderId, null)).toMatchObject([
    { cadence_days: 28, source_ordinals: [2, 3], status: "pending" },
    { cadence_days: 56, source_ordinals: [4], status: "pending" },
  ]);
  expect(await links(null, null)).toEqual([]);
  await expect(env.runtime.query("SELECT purchase_facts FROM public.subscription_purchase_groups")).rejects.toMatchObject({ code: "42501" });
  await expect(activateNativePurchaseWithRenewal(env.runtime, input)).rejects.toThrow("subscription_purchase_groups_required");
  expect(await call(env.runtime, "subscription_reconcile_paid_activation_gaps", [])).toMatchObject({ repaired: 0 });
  await expect(activateNativePurchaseGroups(env.runtime, { ...input, capturedReference: randomUUID() }))
    .rejects.toThrow("subscription_activation_payment_fingerprint_conflict");
  await expect(activateNativePurchaseGroups(env.runtime, { ...input, facts: { ...input.facts, lines: input.facts.lines.slice(1) } }))
    .rejects.toThrow("subscription_renewal_purchase_selection_mismatch");
  const noConsent = await paidGroupOrder(env, undefined, false);
  await expect(activateNativePurchaseGroups(env.runtime, noConsent)).rejects.toThrow("subscription_purchase_groups_not_ready");
  const activated = await activateNativePurchaseGroups(env.runtime, input);
  expect(activated.renewalAttachment).toBe("complete");
  expect(await links(null, activated.groups[1]!.subscriptionId)).toHaveLength(1);
  expect(await links(noConsent.orderId, activated.groups[1]!.subscriptionId)).toEqual([]);
  await expect(activateNativePurchaseGroups(env.runtime, { ...input, facts: { ...input.facts, methodRef: "different" } }))
    .rejects.toThrow("subscription_renewal_purchase_conflict");
  expect(await activateNativePurchaseGroups(env.runtime, input)).toEqual({
    ...activated, activation: { ...activated.activation, replayed: true },
  });
  const writer = createPostgresPurchaseRenewalWriter(env.runtime);
  const event = { subscriptionId: activated.groups[1]!.subscriptionId!, eventKey: randomUUID(), expectedState: "healthy" as const,
    healthState: "method_missing" as const, methodRef: input.facts.methodRef, evidenceRef: randomUUID() };
  expect(await writer.transitionMethod(event)).toMatchObject({ replayed: false });
  expect(await writer.transitionMethod(event)).toMatchObject({ replayed: true });
  expect(await writer.readMethod(event.subscriptionId)).toMatchObject({ healthState: "method_missing" });
  expect(await writer.readMethod(activated.groups[0]!.subscriptionId!)).toMatchObject({ healthState: "healthy" });
});

async function interruptedChild(input: Awaited<ReturnType<typeof paidGroupOrder>>, days: 28 | 56) {
  // A real late constraint failure exercises rollback after cycle, terms and method writes.
  await env.owner.query(`ALTER TABLE public.subscription_method_state_events ADD CONSTRAINT fixture_group_fault
    CHECK (event_key NOT LIKE 'purchase:%:${days}') NOT VALID`);
  try {
    const result = await activateNativePurchaseGroups(env.runtime, input);
    expect(result.renewalAttachment).toBe("pending");
    expect(result.groups.find(group => group.cadenceDays === days)).toMatchObject({
      status: "pending", subscriptionId: null, cycleId: null, failureCode: "23514",
    });
    const good = result.groups.find(group => group.cadenceDays !== days)!;
    expect(good.status).toBe("active");
    return good;
  } finally {
    await env.owner.query("ALTER TABLE public.subscription_method_state_events DROP CONSTRAINT fixture_group_fault");
  }
}

it.each([28, 56] as const)("repairs a failed %i-day child exactly once across two workers and lost acknowledgement", async days => {
  const input = await paidGroupOrder(env);
  const good = await interruptedChild(input, days);
  const resume = () => resumeNativePurchaseGroups(env.runtime, input.orderId);
  const [left, right] = await Promise.all([resume(), resume()]);
  expect(left.groups).toEqual(right.groups);
  expect(left.groups).toContainEqual(good);
  expect(left.renewalAttachment).toBe("complete");
  expect((await activateNativePurchaseGroups(env.runtime, input)).groups).toEqual(left.groups);
  const proof = await env.owner.query(`SELECT
    (SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=o.id AND status='settled') AS captures,
    (SELECT count(*)::int FROM public.subscriptions WHERE client_id=o.client_id) AS contracts,
    (SELECT count(DISTINCT g.acceptance_id)::int FROM public.subscription_purchase_groups g WHERE g.order_id=o.id) AS consents,
    (SELECT count(*)::int FROM public.subscription_cycles c JOIN public.subscriptions s ON s.id=c.subscription_id
      WHERE s.client_id=o.client_id AND c.status='paid') AS cycles,
    (SELECT count(*)::int FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
      WHERE s.client_id=o.client_id AND e.event_type='subscription.activated') AS activations,
    o.total_amount_minor::int AS paid,o.subscription_cycle_id AS anchor
    FROM public.commerce_orders o WHERE o.id=$1`, [input.orderId]);
  expect(proof.rows).toEqual([{ captures: 1, contracts: 2, consents: 1, cycles: 2, activations: 2, paid: 15599, anchor: good.cycleId }]);
});

it("inherits the paid checkout address for both groups until one group changes its future destination", async () => {
  const { runtime, owner } = env;
  const input = await paidGroupOrder(env);
  const { groups } = await activateNativePurchaseGroups(runtime, input);
  const first = groups[0]!.subscriptionId!, second = groups[1]!.subscriptionId!;
  const destinations = createPostgresDestinationPort(runtime);
  const shared = await destinations.read("order", input.orderId);
  expect(await destinations.read("subscription", first)).toEqual(shared);
  expect(await destinations.read("subscription", second)).toEqual(shared);
  const actorId = randomUUID();
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actorId, `${actorId}@example.invalid`]);
  await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [shared.clientId, actorId]);
  const newAddress = { recipientName: "Buyer", line1: "Different street", city: "Example", postalCode: "00000", country: "ZZ" };
  expect(await destinations.changeShippingAddress({ actorId, clientId: shared.clientId, subscriptionId: second,
    idempotencyKey: randomUUID(), expectedVersion: 1, newAddress, now: new Date().toISOString() }))
    .toMatchObject({ outcome: "applied_from_next_parcel" });
  expect(await destinations.read("subscription", second)).toMatchObject({ address: newAddress });
  expect(await destinations.read("subscription", first)).toEqual(shared);
  expect(await destinations.read("order", input.orderId)).toEqual(shared);
});

it("fences an impossible bundle and attributes the paid shares without its sibling or the one-time unit", async () => {
  const input = await paidGroupOrder(env);
  const good = await interruptedChild(input, 28);
  const resolve = () => resolveNativePurchaseGroupRefund(env.runtime, input.orderId, 28);
  await expect(resolveNativePurchaseGroupRefund(env.runtime, input.orderId, 56)).rejects.toThrow("subscription_purchase_group_refund_not_allowed");
  const simulate = () => simulateNativePurchaseGroupRefund(env.runtime, input.orderId, 28);
  await expect(simulate()).rejects.toThrow("subscription_simulated_refund_not_allowed");
  const duty = await resolve();
  expect(duty).toMatchObject({ status: "refund_required", lines: [{ sourceOrdinal: 2, quantity: 1 }, { sourceOrdinal: 3, quantity: 1 }] });
  const positions = await call(env.owner, "payment_order_refund_positions", [input.orderId, { kind: "lines", lines: duty.lines }]);
  expect(positions).toMatchObject([{ sourceOrdinal: 2, amountMinor: 3900 }, { sourceOrdinal: 3, amountMinor: 3899 }]);
  expect(await resolve()).toEqual(duty);
  expect((await resumeNativePurchaseGroups(env.runtime, input.orderId)).groups).toMatchObject([
    { status: "refund_required", subscriptionId: null, cycleId: null }, good,
  ]);
  const [left, right] = await Promise.all([simulate(), simulate()]);
  expect(left).toEqual(right);
  expect(left).toMatchObject({ kind: "sandbox_group_refund", amountMinor: 7799, positions: [
    { sourceOrdinal: 2, netDeltaMinor: -3900, taxDeltaMinor: 0 }, { sourceOrdinal: 3, netDeltaMinor: -3899, taxDeltaMinor: 0 },
  ] });
  expect(await resolve()).toEqual({ status: "refunded", lines: [] });
  expect((await resumeNativePurchaseGroups(env.runtime, input.orderId)).groups).toMatchObject([
    { status: "refunded", subscriptionId: null, cycleId: null }, good,
  ]);
  expect((await env.owner.query(`SELECT count(g.sandbox_refund)::int AS simulations,
    (SELECT count(*)::int FROM public.payment_order_refund_requests r JOIN public.commerce_settlement_intents i
      ON i.id=r.intent_id WHERE i.order_id=$1) AS provider_requests
    FROM public.subscription_purchase_groups g WHERE g.order_id=$1`, [input.orderId])).rows)
    .toEqual([{ simulations: 1, provider_requests: 0 }]);
});

it("runs both schedules on day 56, recovers one decline and keeps the shorter plan running after sibling cancellation", async () => {
  const input = await paidGroupOrder(env);
  const { runtime, owner } = env;
  const { groups } = await activateNativePurchaseGroups(runtime, input);
  const short = groups[0]!.subscriptionId!, long = groups[1]!.subscriptionId!;
  const withTransaction = <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) => transaction(runtime, work);
  const store = createPostgresRenewalStore(runtime, codec, withTransaction);
  const binding = createPostgresRetryLifecycleBinding({ executor: runtime, withTransaction,
    settlement: db => createPostgresRenewalSettlementPort(db, codec, withTransaction),
    correlate: snapshot => codec.decode(snapshot).cycle, failureTemplate: "failed", recoveryPath: "/recover" });
  const atDay = (day: number) => new Date(Date.parse(input.facts.unattendedChargeAuthorizedAt) + day * 86_400_000 + 60_000).toISOString();
  const scheduled = async (day: number) => (await store.listDue(100, atDay(day)))
    .filter(row => row.subscriptionId === short || row.subscriptionId === long);
  const calls: number[] = [];
  function run(due: Awaited<ReturnType<typeof scheduled>>[number], day: number, declined = false) {
    const at = atDay(day);
    const rail = createPostgresSandboxRenewalRail(runtime, { scenario: declined ? "declined" : "succeeded", now: () => at });
    return runOneAutomaticSubscriptionRenewal({ store, ...binding, inventory: createPostgresRenewalReservationPort(runtime),
      paymentRails: { resolve: () => ({ ...rail, execute(request) { calls.push(request.amountMinor); return rail.execute(request); } }) },
      policy: createSandboxRenewalPolicy(input.facts.methodRef), workerId: randomUUID() }, due, at);
  }
  const first = await scheduled(28);
  expect(first.map(row => row.subscriptionId)).toEqual([short]);
  expect((await store.buildCycleSnapshots(first[0]!)).orderSnapshot.lines.map(line => line.lineOrdinal)).toEqual([2, 3]);
  const attempts = await Promise.all([run(first[0]!, 28), run(first[0]!, 28)]);
  expect(attempts.filter(result => result.status === "succeeded")).toHaveLength(1);
  expect(calls).toEqual([7799]);
  const both = await scheduled(56);
  expect(both.map(row => row.subscriptionId).sort()).toEqual([short, long].sort());
  const a = both.find(row => row.subscriptionId === short)!, b = both.find(row => row.subscriptionId === long)!;
  const snapshot = await store.buildCycleSnapshots(b);
  expect(snapshot.orderSnapshot.lines.map(line => line.lineOrdinal)).toEqual([4]);
  expect(snapshot.pricingSnapshot).toMatchObject({ totalAmountMinor: 4400, shippingAmountMinor: 500 });
  const rejected = await run(b, 56, true);
  expect(rejected.status).toBe("refused");
  expect((await run(a, 56)).status).toBe("succeeded");
  expect(await run(b, 56, true)).toMatchObject({ status: "terminal_replay", operationId: rejected.operationId });
  expect(calls).toEqual([7799, 4400, 7799]);
  const retries = createPostgresRetryStore(runtime);
  const retry = (await retries.read(rejected.operationId))!;
  expect(retry).toMatchObject({ state: "waiting", subscriptionId: long, logicalCycleNumber: 2 });
  const key = randomUUID(), at = new Date(Date.parse(retry.nextRetryAt!) + 1000).toISOString();
  const prepare = () => retries.prepare(rejected.operationId, key, {
    paymentIntentId: retry.settlementIntentId, orderRef: retry.orderId, amountMinor: 4400, currency: input.facts.currency,
    idempotencyKey: key, providerIdempotencyKey: key, providerRequestFingerprint: retry.requestFingerprint,
    paymentMethodRef: input.facts.methodRef,
  }, at);
  expect((await Promise.all([prepare(), prepare()])).map(row => row.execute).sort()).toEqual([false, true]);
  const simulator = createPostgresSandboxPaymentSimulator(runtime, truth);
  const { authorizationRef, unattendedChargeAuthorizedAt, payerAccountRef, methodRef, methodEvidenceRef } = input.facts;
  const attempt = await simulator.beginAttempt({ settlementIntentId: retry.settlementIntentId, idempotencyKey: key,
    requestFingerprint: retry.requestFingerprint, methodFacts: {
      authorizationRef, unattendedChargeAuthorizedAt, payerAccountRef, methodRef, methodEvidenceRef,
    }, at });
  const eventKey = `recover:${key}`;
  await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: eventKey, outcome: "captured", occurredAt: at });
  const saved = await simulator.readAttempt({ settlementIntentId: retry.settlementIntentId, attemptId: attempt.id });
  const observed = saved!.latestObservation!;
  const receipt = {
    sourceKind: "accepted_event", sourceReference: observed.id, attemptRef: attempt.id, observedStatus: observed.outcome,
    observedAt: observed.occurredAt, payloadFingerprint: observed.fingerprint,
    prepareKey: key, evidenceKey: `sandbox:${observed.id}`, externalRef: attempt.id, occurredAt: observed.occurredAt, firstRecordedAt: at,
    amountMinor: 4400, currency: input.facts.currency, template: "recovered",
  };
  const recover = () => retries.recordRecovery(rejected.operationId, eventKey, receipt);
  const paid = await recover();
  expect(paid).toMatchObject({ state: "recovered", disposition: "paid" });
  expect(await recover()).toEqual(paid);
  const actor = randomUUID(), client = snapshot.clientId;
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [actor, `${actor}@example.invalid`]);
  await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [client, actor]);
  expect(await call(runtime, "subscription_command_apply", [actor, client, randomUUID(), long, "cancel", {}, at]))
    .toMatchObject({ status: "applied", subscriptionStatus: "cancelled" });
  expect((await scheduled(84)).map(row => row.subscriptionId)).toEqual([short]);
  const totals = await owner.query(`SELECT array_agg(o.total_amount_minor::int ORDER BY o.total_amount_minor) AS orders,
    count(DISTINCT i.id)::int AS captures FROM public.commerce_orders o
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.client_id=$1 AND o.status='paid' AND i.status='settled'`, [client]);
  expect(totals.rows).toEqual([{ orders: [4400, 7799, 7799, 15599], captures: 4 }]);
});
