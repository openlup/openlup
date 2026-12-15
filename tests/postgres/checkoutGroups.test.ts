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
import { readAccountRenewal } from "../../examples/neutral-store/host/account-renewal.ts";
import { readEditorSubscriptions } from "../../examples/neutral-store/host/subscription-editors.ts";
import { paidOrderState } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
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

it("shows shipping in both account views until the edited group qualifies for free delivery", async () => {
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
  async function check(amount: number, version: number) {
    const { subscriptions } = await readAccountRenewal(runtime, { principalId, clientId });
    const editor = await readEditorSubscriptions(runtime, { customerRef: clientId, principalRef: principalId, operatorRef: null });
    const due = await store.listDue(100, new Date(Date.now() + 57 * 86_400_000).toISOString());
    for (const [id, total, templateVersion] of [[long, amount, version], [short, 7799, 1]] as const) {
      expect(subscriptions.find(row => row.subscriptionId === id)?.nextCharge).toMatchObject({ ...money(total), source: "retained_terms" });
      expect(editor.find(row => row.subscriptionId === id)).toMatchObject({ recurringTotal: money(total), templateVersion });
      const snapshot = await store.buildCycleSnapshots(due.find(row => row.subscriptionId === id)!);
      expect(snapshot.pricingSnapshot.totalAmountMinor).toBe(total);
    }
    return editor.find(row => row.subscriptionId === long)!;
  }
  const loose = await check(4400, 1);
  expect(loose.canEditUpcomingPackage).toBe(true);
  const { variantId, sku } = loose.lines[0]!;
  const base = [{ variantId, qty: 2 }], compositionConstraint = { kind: "plan_days", value: 56 };
  const request = { planDays: 56, nominalPlanDays: 56, base, addons: [], compositionConstraint };
  const quoteLine = { sku, quantity: 2, unitPriceGross: money(3900), lineSubtotalGross: money(7800) };
  const snapshot = { baseLines: [{ ...base[0], quoteLine }], addonLines: [], compositionConstraint };
  const totals = { currentRecurringPrice: money(4400), newRecurringPrice: money(7800), delta: money(3400) };
  const acceptedQuoteHash = "a".repeat(64), expectedTemplateVersion = loose.templateVersion, now = new Date().toISOString();
  await owner.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES('subscription_minimum_base_units','2')
    ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text`);
  await call(runtime, "subscription_quote_preview_record", [principalId, clientId, long, "update_package_template",
    acceptedQuoteHash, expectedTemplateVersion, new Date(Date.now() + 900_000).toISOString(), request, snapshot, totals, now]);
  const payload = { ...request, ...snapshot, ...totals, acceptedQuoteHash, expectedTemplateVersion,
    request: { ...request, acceptedQuoteHash, expectedTemplateVersion } };
  expect(await call(runtime, "subscription_package_edit_apply", [principalId, clientId, randomUUID(), long, payload, now]))
    .toMatchObject({ status: "applied", templateVersion: 2 });
  await check(7800, 2);
});
