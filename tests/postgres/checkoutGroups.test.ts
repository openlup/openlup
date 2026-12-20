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
import { readCardBindings } from "../../examples/neutral-store/host/account-card.ts";
import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { readEditorSubscriptions } from "../../examples/neutral-store/host/subscription-editors.ts";
import { paidOrderState } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { fixture, graph, insertGraph, installPublicationActors, transaction } from "./catalogPublicationFixture.js";
import { bundleFixture } from "./checkoutBundleFixture.js";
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
    [], [short], [short, { ...long, cadenceDays: 28 }], [short, { ...long, cadenceDays: 14 }], [long, short],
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
  for (const group of activated.groups) {
    const { rows } = await env.runtime.query("SELECT public.subscription_renewal_purchase_terms($1) AS terms", [group.subscriptionId]);
    expect(rows[0].terms.purchaseGroup).toEqual({ orderId: input.orderId, cycleId: group.cycleId });
  }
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

// Let registration commit in PostgreSQL, then lose the reply before any child starts.
async function registerOnly(input: Awaited<ReturnType<typeof paidGroupOrder>>) {
  await expect(activateNativePurchaseGroups({ async query(text, values) {
    await env.runtime.query(text, values);
    throw new Error("registration reply lost");
  } }, input)).rejects.toThrow("registration reply lost");
}

it("refuses a used activation key before registration and repairs a concurrent collision without another charge", async () => {
  const { runtime, owner } = env;
  const inputs = [await paidGroupOrder(env), await paidGroupOrder(env)];
  const idempotencyKey = randomUUID();
  await Promise.all(inputs.map(input => registerOnly({ ...input, idempotencyKey })));
  const results = await Promise.allSettled(inputs.map(input => resumeNativePurchaseGroups(runtime, input.orderId)));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const loser = results.findIndex(result => result.status === "rejected");
  expect(results[loser]).toMatchObject({ reason: { message: "subscription_activation_key_conflict", code: "23505" } });
  const retry = inputs[loser]!;
  await expect(activateNativePurchaseGroups(runtime, { ...retry, editWindowHours: 24 }))
    .rejects.toThrow("subscription_renewal_purchase_conflict");
  expect(await activateNativePurchaseGroups(runtime, retry)).toMatchObject({ renewalAttachment: "complete" });
  const next = await paidGroupOrder(env);
  await expect(activateNativePurchaseGroups(runtime, { ...next, idempotencyKey })).rejects.toThrow("subscription_activation_key_conflict");
  await expect(resumeNativePurchaseGroups(runtime, next.orderId)).rejects.toThrow("subscription_purchase_groups_not_ready");
  expect(await activateNativePurchaseGroups(runtime, next)).toMatchObject({ renewalAttachment: "complete" });
  const orders = [...inputs, next].map(input => input.orderId);
  expect((await owner.query(`SELECT count(DISTINCT a.activation_idempotency_key)::int AS keys,
    count(DISTINCT i.id)::int AS captures,count(DISTINCT s.id)::int AS contracts
    FROM public.subscription_activations a JOIN public.commerce_settlement_intents i ON i.order_id=a.order_id
    JOIN public.subscriptions s ON s.client_id=a.client_id WHERE a.order_id=ANY($1::uuid[]) AND i.status='settled'`,
  [orders])).rows).toEqual([{ keys: 3, captures: 3, contracts: 6 }]);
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

it.each([false, true])("closes only the last refund and replays without cancelling the paid one-time line (registered %s)", async registered => {
  const { runtime, owner } = env;
  const input = await paidGroupOrder(env);
  const { orderId } = input;
  if (registered) await registerOnly(input);
  for (const days of [28, 56]) {
    expect(await resolveNativePurchaseGroupRefund(runtime, orderId, days)).toMatchObject({ status: "refund_required" });
  }
  const simulate = (days: number) => simulateNativePurchaseGroupRefund(runtime, orderId, days);
  const first = await simulate(28);
  expect(await paidOrderState(runtime, orderId)).toMatchObject({ activationPending: true });
  const gap = async () => (await owner.query("SELECT order_id FROM public.subscription_paid_activation_gaps WHERE order_id=$1", [orderId])).rows;
  expect(await gap()).toHaveLength(1);
  const last = await simulate(56);
  expect(await simulate(56)).toEqual(last);
  expect(await resolveNativePurchaseGroupRefund(runtime, orderId, 56)).toEqual({ status: "refunded", lines: [] });
  expect([...first.positions, ...last.positions].map(line => line.sourceOrdinal)).toEqual([2, 3, 4]);
  expect(first.amountMinor + last.amountMinor).toBe(15599 - 3900);
  expect(await gap()).toEqual([]);
  expect(await paidOrderState(runtime, orderId)).not.toHaveProperty("activationPending");
  const replay = await resumeNativePurchaseGroups(runtime, orderId);
  expect(replay).toMatchObject({ activation: { state: "compensated", subscriptionId: null, replayed: true },
    groups: [{ status: "refunded" }, { status: "refunded" }], renewalAttachment: "complete" });
  expect(await activateNativePurchaseGroups(runtime, input)).toEqual(replay);
  expect((await owner.query(`SELECT o.status,o.total_amount_minor::int AS paid,i.status AS payment,
    (SELECT count(*)::int FROM public.subscriptions WHERE client_id=o.client_id) AS contracts
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`,
  [orderId])).rows).toEqual([{ status: "paid", paid: 15599, payment: "settled", contracts: 0 }]);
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

it("shows the same paid and free delivery totals in both account views and worker snapshots", async () => {
  const { runtime, owner } = env;
  const input = await paidGroupOrder(env);
  const { groups } = await activateNativePurchaseGroups(runtime, input);
  const short = groups[0]!.subscriptionId!, long = groups[1]!.subscriptionId!;
  const { clientId } = await createPostgresDestinationPort(runtime).read("order", input.orderId);
  const principalId = randomUUID();
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [principalId, `${principalId}@example.invalid`]);
  await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [clientId, principalId]);
  const money = (amountMinor: number) => ({ amountMinor, currency: input.facts.currency });
  const store = createPostgresRenewalStore(runtime, codec, work => transaction(runtime, work));
  const { subscriptions } = await readAccountRenewal(runtime, { principalId, clientId });
  const bindings = await readCardBindings(runtime, { principalId, clientId }, [short, long], input.facts.settlementChannelKey);
  expect([bindings.get(short), bindings.get(long)]).toEqual([{ kind: "group" }, { kind: "group" }]);
  const editor = await readEditorSubscriptions(runtime, { customerRef: clientId, principalRef: principalId, operatorRef: null });
  const due = await store.listDue(100, new Date(Date.now() + 57 * 86_400_000).toISOString());
  for (const [id, total, shipping] of [[long, 4400, 500], [short, 7799, 0]] as const) {
    expect(subscriptions.find(row => row.subscriptionId === id)?.nextCharge).toMatchObject({ ...money(total), source: "retained_terms" });
    expect(editor.find(row => row.subscriptionId === id)).toMatchObject({ recurringTotal: money(total), templateVersion: 1 });
    const snapshot = await store.buildCycleSnapshots(due.find(row => row.subscriptionId === id)!);
    expect(snapshot.pricingSnapshot).toMatchObject({ totalAmountMinor: total, shippingAmountMinor: shipping });
  }
  expect(editor.find(row => row.subscriptionId === long)?.canEditUpcomingPackage).toBe(true);
});

it("activates a catalog-accepted Hamilton price-split bundle group with linePricing without 21000 cardinality_violation", async () => {
  await installPublicationActors(env.owner);
  const f = await bundleFixture(env);
  const splitSku = `SPLIT-${randomUUID()}`;
  const looseSku = await f.component(3900);
  const issued = await transaction(env.owner, async db => {
    const built = await graph(db, { ...fixture(), skuCode: splitSku }, null, true, { lifecycle: "active", subscriptionEligible: true });
    await insertGraph(db, built);
    await db.query("UPDATE public.catalog_skus SET sellable_standalone=true, sellable_in_subscription=true, min_order_qty=1 WHERE id=$1", [built.skuId]);
    await db.query(`INSERT INTO public.price_entries(price_list_id,variant_id,mode,unit_price_minor)
      SELECT id,$1,'any',3900 FROM public.price_lists WHERE currency=$2 ORDER BY created_at DESC LIMIT 1`, [built.skuId, f.currency]);
    await db.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,20,20,0,'sellable',now(),now()+interval '1 year','fixture',$3,repeat('a',64))`,
    [f.stockSourceKey, splitSku, randomUUID()]);
    return built;
  });
  // Register the published SKU inside bundleFixture by adding its bundle via SQL on the same price list.
  const bundleId = randomUUID(), priceId = randomUUID(), bundleCode = randomUUID();
  const priceListId = (await env.owner.query("SELECT id FROM public.price_lists WHERE currency=$1 ORDER BY created_at DESC LIMIT 1", [f.currency])).rows[0].id;
  const revision = (await env.owner.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
    VALUES($1,$2,$2,'active','{}'::jsonb) RETURNING (extract(epoch FROM updated_at)*1000000)::bigint::text AS revision`,
  [bundleId, bundleCode])).rows[0].revision;
  await env.owner.query("INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity) VALUES($1,$2,2)", [bundleId, issued.skuId]);
  await env.owner.query("INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor) VALUES($1,$2,$3,'subscription',7799)",
    [priceId, bundleId, priceListId]);
  const entryId = (await env.owner.query("SELECT id FROM public.price_entries WHERE variant_id=$1 AND price_list_id=$2 LIMIT 1", [issued.skuId, priceListId])).rows[0].id;
  const looseEntry = (await env.owner.query("SELECT e.id,k.id AS sku_id FROM public.price_entries e JOIN public.catalog_skus k ON k.id=e.variant_id WHERE k.sku=$1 LIMIT 1", [looseSku])).rows[0];

  const at = new Date().toISOString();
  const makeFacts = (sku: string, skuId: string, resolvedPriceEntryId: string, unit: number, lineKey: string) => ({
    sku, productSlug: sku, quantity: 1,
    unitPriceGross: { amountMinor: unit, currency: f.currency },
    lineSubtotalGross: { amountMinor: unit, currency: f.currency },
    catalogFacts: { version: "catalog_facts_v1", skuId, resolvedPriceEntryId, mode: "subscription", currency: f.currency,
      resolvedUnitAmountMinor: unit, resolvedLineAmountMinor: unit, baseUnitAmountMinor: 3900,
      basePriceEntryId: resolvedPriceEntryId, documentRevisionId: randomUUID(), documentDigest: "a".repeat(64), atTime: at },
    tax: { included: true, country: "ZZ", category: "standard", vatRateBps: 0, legalBasis: "Synthetic test tax",
      netAmount: { amountMinor: unit, currency: f.currency }, vatAmount: { amountMinor: 0, currency: f.currency },
      grossAmount: { amountMinor: unit, currency: f.currency } },
    lineKey,
  });
  const l1 = makeFacts(splitSku, issued.skuId, entryId, 3900, "split-high");
  const l2 = makeFacts(splitSku, issued.skuId, entryId, 3899, "split-low");
  const l3 = makeFacts(looseSku, looseEntry.sku_id, looseEntry.id, 3900, "loose");
  const bundleAllocations = [
    { lineKey: "split-high", bundleLineKey: "pair", bundleIndex: 1, bundleCode, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
    { lineKey: "split-low", bundleLineKey: "pair", bundleIndex: 1, bundleCode, bundleId, revision, priceId, referenceUnitPriceMinor: 3900 },
  ];
  const shippingTerms = { version: "shipping-threshold.v1" as const, currency: f.currency, freeThresholdMinor: 6000, flatMinor: 500 };
  const renewalGroups = [
    { cadenceDays: 28, lineKeys: ["split-high", "split-low"], productMinor: 7799, shippingMinor: 0, totalMinor: 7799 },
    { cadenceDays: 56, lineKeys: ["loose"], productMinor: 3900, shippingMinor: 500, totalMinor: 4400 },
  ];
  const stripKey = ({ lineKey: _k, ...rest }: ReturnType<typeof makeFacts>) => rest;
  const draft = {
    contractVersion: "commerce.v0", source: "commerce.order_draft.bff.v0", status: "draft", paymentStatus: "not_started",
    currency: f.currency, taxIncluded: true,
    context: {
      mode: "subscription", cadenceDays: 28, bundleAllocations, promoCodes: [],
      purchaseSelection: {
        schemaVersion: 2, configuration: "bundle-demo",
        lines: [
          { lineKey: "split-high", sku: splitSku, quantity: 1, mode: "subscription" },
          { lineKey: "split-low", sku: splitSku, quantity: 1, mode: "subscription" },
          { lineKey: "loose", sku: looseSku, quantity: 1, mode: "subscription" },
        ],
        subscription: { offerVersion: "classic", cadenceDays: 28 },
      },
      renewalGroups, shippingTerms,
      termsDisclosure: { disclosureVersion: "groups-v1", renderedDisclosure: JSON.stringify(renewalGroups), pricingMode: "gross_fixed", acceptedAt: at },
    },
    lines: [stripKey(l1), stripKey(l2), stripKey(l3)],
    discounts: [],
    totals: {
      subtotalGross: { amountMinor: 11699, currency: f.currency },
      discountTotalGross: { amountMinor: 0, currency: f.currency },
      shippingGross: { amountMinor: 0, currency: f.currency },
      shippingDiscountGross: { amountMinor: 0, currency: f.currency },
      totalGross: { amountMinor: 11699, currency: f.currency },
      netTotal: { amountMinor: 11699, currency: f.currency },
      taxTotal: { amountMinor: 0, currency: f.currency },
    },
  };
  const key = randomUUID();
  const snapshot = { contractVersion: "commerce.v0", quote: { currency: f.currency, taxIncluded: true, context: draft.context, lines: draft.lines, discounts: [], ...draft.totals } };
  const row = (await env.runtime.query("SELECT public.commerce_create_order_draft_with_outbox($1,$2,$3,$4) AS result",
    [key, snapshot, draft, f.clientId])).rows[0].result.orderDraft;
  const orderId = String(row.orderId).replace(/^order_/, "");
  const acceptance = { schemaVersion: 2, lines: [{
    schemaVersion: 2, skuCode: splitSku, skuId: issued.skuId, skuRevisionId: issued.skuRevisionId,
    publicationHead: issued.head, typeRef: issued.product.type, netContent: issued.facts.netContent,
    optionDigest: Reflect.get(issued.facts, "optionDigest"), definitionDigest: Reflect.get(issued.product, "definitionDigest"),
  }] };
  await env.owner.query("SELECT public.catalog_attach_order_acceptance($1,$2,$3,$4)",
    [orderId, acceptance, key, { [splitSku]: 2, [looseSku]: 1 }]);
  await createPostgresDestinationPort(env.runtime).registerOrder({ orderId, idempotencyKey: randomUUID(), now: at,
    address: { recipientName: "Buyer", line1: "Example street", city: "Example", postalCode: "00000", country: "ZZ" } });
  await env.runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [randomUUID(), orderId, at]);
  await env.runtime.query("SELECT public.subscription_terms_acceptance_record($1,$2,NULL,'groups-v1',$3,'gross_fixed',$4)",
    [f.clientId, orderId, JSON.stringify(renewalGroups), at]);
  const intent = (await env.runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
    [randomUUID(), orderId, 11699, f.currency, at])).rows[0].result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(env.runtime, truth);
  expect(await captureSandboxPurchase(simulator, { settlementIntentId: intent, key, at })).toMatchObject({ status: 200 });
  const fingerprint = (await env.owner.query<{ fp: string }>(
    "SELECT encode(sha256(convert_to(coalesce(external_ref,id::text),'UTF8')),'hex') AS fp FROM public.commerce_settlement_intents WHERE id=$1",
    [intent],
  )).rows[0]!.fp;
  const attempt = await simulator.readAttempt({ settlementIntentId: intent });
  const facts = {
    settlementChannelKey: "sandbox", ...attempt!.methodFacts, stockSourceKey: f.stockSourceKey,
    templateId: "checkout-template", cadenceDays: 28, currency: f.currency, shippingAmountMinor: 0, acquisitionRef: null,
    lines: [
      { lineOrdinal: 1, sku: splitSku, quantity: 1, unitAmountMinor: 3900 },
      { lineOrdinal: 2, sku: splitSku, quantity: 1, unitAmountMinor: 3899 },
      { lineOrdinal: 3, sku: looseSku, quantity: 1, unitAmountMinor: 3900 },
    ],
    renewalTerms: { version: "native.renewal-terms.v1" as const, pricingMode: "gross_fixed" as const, shippingTerms },
  };
  await env.runtime.query("SELECT public.subscription_register_purchase_groups($1,$2,$3,72,$4)",
    [randomUUID(), orderId, fingerprint, facts]);
  // Inject Hamilton-split duplicate SKUs into renewalTerms.linePricing on both the bundle group and non-bundle group
  const splitPricing = [
    { sku: splitSku, quantity: 1, unitAmountMinor: 3900, isAddon: false, quoteLine: stripKey(l1) },
    { sku: splitSku, quantity: 1, unitAmountMinor: 3899, isAddon: false, quoteLine: stripKey(l2) },
  ];
  const looseSplitPricing = [
    { sku: looseSku, quantity: 1, unitAmountMinor: 2000, isAddon: false, quoteLine: stripKey(l3) },
    { sku: looseSku, quantity: 1, unitAmountMinor: 1900, isAddon: true, quoteLine: stripKey(l3) },
  ];
  await env.owner.query(
    `UPDATE public.subscription_purchase_groups
        SET purchase_facts = jsonb_set(
          purchase_facts,
          '{renewalTerms}',
          jsonb_build_object(
            'version', 'native.renewal-terms.v1',
            'pricingMode', 'gross_fixed',
            'shippingTerms', $2::jsonb,
            'linePricing', CASE WHEN cadence_days = 28 THEN $3::jsonb ELSE $4::jsonb END
          )
        )
      WHERE order_id = $1`,
    [orderId, JSON.stringify(shippingTerms), JSON.stringify(splitPricing), JSON.stringify(looseSplitPricing)],
  );
  const activated = (await env.runtime.query("SELECT public.subscription_resume_purchase_groups($1) AS result", [orderId])).rows[0].result;
  expect(activated.groups).toMatchObject([{ cadenceDays: 28, status: "active" }, { cadenceDays: 56, status: "active" }]);
  const bundleSubId = activated.groups.find((g: { cadenceDays: number }) => g.cadenceDays === 28)!.subscriptionId!;
  const looseSubId = activated.groups.find((g: { cadenceDays: number }) => g.cadenceDays === 56)!.subscriptionId!;
  expect((await env.owner.query("SELECT quantity,is_addon FROM public.subscription_lines WHERE subscription_id=$1", [bundleSubId])).rows)
    .toEqual([{ quantity: 2, is_addon: false }]);
  expect((await env.owner.query("SELECT quantity,is_addon FROM public.subscription_lines WHERE subscription_id=$1", [looseSubId])).rows)
    .toEqual([{ quantity: 1, is_addon: true }]);
});
