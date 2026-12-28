import type { PaymentProviderProfile } from "@openlup/platform/payments/contracts";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createPostgresInvoiceStore } from "@openlup/platform/invoicing";
import { createPostgresCustomerOrderHistoryReadStore, readCustomerOrderDetail, toOrderMoneyHeader, toOrderMoneyItem } from "@openlup/platform/account-support";
import { createPostgresCommerceReconciliationReadPort } from "@openlup/platform/commerce/server/postgres";
import { deriveOrderMoney } from "@openlup/platform/commerce";
import { createPostgresOrderRefunds, createPostgresPaymentWebhookControlPort, type createPostgresProviderPaymentRail, createVerifiedPaymentIngress,
  type OrderRefundCommand } from "@openlup/platform/payments";
import type { PaymentRefundCreateRequest } from "@openlup/platform/payments/contracts";
import { taxReverseRequestV1Schema, type TaxReverseRequestV1 } from "@openlup/platform/tax/contracts";
import { composeAdminPortalActions } from "../../examples/neutral-store/host/admin-composition.ts";
import { confirmedRefund } from "../../examples/neutral-store/host/post-purchase-mail.ts";
import { createSessions } from "../../examples/neutral-store/host/sessions.ts";
import { configurations } from "../../examples/neutral-store/owned/store.config.ts";
import { composeOrderRefunds, settleRefundWebhook } from "../../examples/neutral-store/host/order-refund.ts";
import { composeReturnRefunds } from "../../examples/neutral-store/host/return-refund.ts";
import { paidOrderState } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import { composeWebhookWithTaxLifecycle, createTaxPosting, postPendingSales, reconcileStripeOrderRefund } from "../../examples/neutral-store/host/tax-transactions.ts";
import { orderRefunds } from "../../examples/neutral-store/shared/account-operation-schemas.ts";
import { createStripeWebhookVerifyPort, stripePaymentCapabilities, referenceSignatureHeader, makeUsMixedOrder, type UsMixedInstallation } from "./checkoutUsMixedFixture.js";
import { bundleFixture, makeBundleOrder } from "./checkoutBundleFixture.js";
import { call } from "./subscriptionNativeFixture.js";
import type { LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

type Payment = (orderId: string, at: string, total: number, currency?: string, profile?: PaymentProviderProfile) => Promise<{
  dispute(): Promise<string>;
  refund(status: "partially_refunded" | "refunded", amount: number, label: string, key?: string, observation?: Record<string, unknown> | null): Promise<unknown>;
}>;

export async function prepareProviderPayment(env: Pick<LifecycleInstallation, "runtime">, orderId: string, at: string, total = 190, currency = "XXX", profile?: PaymentProviderProfile) {
  const channel = profile?.provider ?? "synthetic-provider";
  const cumulative = profile?.refund_kind === "cumulative-snapshot";
  function snapshot(amount: number) {
    if (!profile || !cumulative) return {};
    const [container, id] = profile.refund_operation_path!;
    const [money, value] = profile.refund_amount_path!;
    expect(money).toBe(container);
    return { eventType: profile.refund_event_type, providerPaymentId: charge,
      [container!]: { [id!]: charge, [value!]: amount } };
  }
  const operation = (name: string, args: unknown[]) => call(env.runtime, name, args);
  const scope = { livemode: false, providerAccountRef: "fixture" }, key = `provider:${orderId}`, hash = "a".repeat(64);
  const intent = await operation("payment_provider_intent_create", [
    `intent:${orderId}`, "one_time_order", orderId, null, null, total, currency, {}, channel, at,
  ]);
  const intentId = intent.paymentIntent.id;
  const prepared = await operation("payment_provider_attempt_prepare", [
    `prepare:${orderId}`, intentId, channel, key, hash, "one_time_payment", null, {},
  ]);
  const attempt = prepared.paymentAttempt.id, charge = `charge_${attempt}`;
  await operation("payment_provider_attempt_finalize", [
    `finalize:${orderId}`, intentId, attempt, key, hash, charge, null, "processing", null, {}, {},
  ]);
  const event = async (label: string, succeeded: boolean, amount: number, refundIdempotencyKey?: string, observation?: Record<string, unknown> | null) => (await operation("payment_provider_event_ingest", [
    channel, `evt:${orderId}:${label}`, succeeded ? "payment.succeeded" : "payment.refunded", charge,
    intentId, attempt, profile?.refund_event_money_original ? total : amount, currency, true,
    succeeded ? { ...scope, __paymentTruth: { fingerprint: "b".repeat(64), capturedAmountBasis: "provider_capture_v1" } } : {
      ...scope, ...snapshot(amount),
      refundIdempotencyKey, openlupEvidence: observation === null ? undefined : { refund: {
        operationId: `evt:${orderId}:${label}`, originalPaymentMoney: { amountMinor: total, currency },
        ...(observation ?? { kind: "event-delta", refundedMoney: { amountMinor: amount, currency } }),
        ...(cumulative && { kind: "cumulative-snapshot", operationId: charge }),
      } },
    },
  ])).paymentEvent.id;
  const capture = async (label: string) => operation("payment_provider_result_apply", [
    `apply:${orderId}:${label}`, intentId, await event(label, true, total), "succeeded", at,
    null, null, null, "dunning", "/recover", "recovered", null,
  ]);
  const refund = async (status: "refunded" | "partially_refunded", amount: number, label: string = status, key?: string, observation?: Record<string, unknown> | null) => operation("payment_refund_apply_result", [
    `apply:${orderId}:${label}`, intentId, await event(label, false, amount, key, observation), status, at, null, null, null,
  ]);
  const dispute = async () => {
    const { paymentEvent } = await operation("payment_provider_event_ingest", [
      channel, `evt:${orderId}:chargeback`, "payment.disputed", charge, intentId, attempt, total, currency, true,
      { ...scope, openlupEvidence: { refund: { kind: "full-reversal", reason: "chargeback",
        operationId: `cb:${orderId}`, originalPaymentMoney: { amountMinor: total, currency } } } },
    ]);
    await operation("payment_refund_apply_result", [
      `apply:${orderId}:chargeback`, intentId, paymentEvent.id, "disputed", at, null, null, null,
    ]);
    return paymentEvent.id;
  };
  return { capture, refund, dispute, intentId, attempt };
}

export async function providerPayment(env: Pick<LifecycleInstallation, "runtime">, orderId: string, at: string, total = 190, currency = "XXX", profile?: PaymentProviderProfile) {
  const { capture, refund, dispute, intentId, attempt } = await prepareProviderPayment(env, orderId, at, total, currency, profile);
  expect(await capture("original")).toMatchObject({ paymentResult: { status: "succeeded", replayed: false } });
  const settled = (await env.runtime.query("SELECT external_ref,id FROM public.commerce_settlement_intents WHERE id=$1", [intentId])).rows[0];
  return { capture, refund, dispute, intentId, attempt, fingerprint: createHash("sha256").update(settled.external_ref ?? settled.id).digest("hex") };
}

export function harness(env: Pick<LifecycleInstallation, "runtime">, orderId: string, loseResponse = false, priorCalls = 0) {
  const calls: PaymentRefundCreateRequest[] = [];
  const capabilities = { providerKind: "synthetic-provider", supportedCurrencies: ["XXX", "XTS", "USD"],
    refundCreate: "supported", refundObservation: "supported" } as const;
  const adapter = {
    capabilities, accountScope: { mode: "test" as const, accountRef: "fixture" }, async createRefund(input: PaymentRefundCreateRequest) {
      calls.push(input);
      if (loseResponse && calls.length === 1) throw new Error("response_lost");
      return { kind: "accepted", status: "succeeded", providerRefundRef: `evt:${orderId}:${priorCalls + calls.length}`, money: input.money } as const;
    },
  };
  const port = createPostgresOrderRefunds({ db: env.runtime, adapter });
  const external = createPostgresOrderRefunds({ db: env.runtime,
    adapter: { capabilities: { ...capabilities, refundCreate: "unsupported" } } });
  const command = (...ordinals: number[]): OrderRefundCommand => ({ orderId, idempotencyKey: randomUUID(),
    target: ordinals.length ? { kind: "lines", lines: ordinals.map(sourceOrdinal => ({ sourceOrdinal, quantity: 1 })) }
      : { kind: "remaining" } });
  const evidence = (input: OrderRefundCommand, index: number) => ({ ...input,
    providerEventId: `evt:${orderId}:${index}`, providerRefundRef: `evt:${orderId}:${index}` });
  return { adapter, calls, port, external, command, evidence };
}

async function refundBalance(env: LifecycleInstallation, orderId: string) {
  return (await env.runtime.query("SELECT public.payment_order_refund_balance($1) AS balance", [orderId])).rows[0].balance;
}

const truth = { dunningTemplateSlug: "dunning", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" };
type Compose = NonNullable<Parameters<typeof createPostgresProviderPaymentRail>[0]["composeWebhook"]>;
async function scopedRefundFixture(env: UsMixedInstallation, { live = false, ...options }: { quantity?: number; plain?: boolean; unregistered?: boolean; /** Capture the payment in live mode. */ live?: boolean } = {}, compose?: Compose) {
  const { orderId, clientId, total, paymentScope, taxPostingSnapshot: posted } =
    await makeUsMixedOrder(env, { scopedCard: true, paidShipping: true, quantity: 2, ...options });
  const created = Math.floor(Date.now() / 1000), at = new Date(created * 1000).toISOString();
  const request = { mode: "test", purpose: "initial", paymentScope, clientId, orderRef: orderId,
    amountMinor: total, currency: "USD", methodSelection: { family: "card" } };
  const provider = stripePaymentCapabilities.providerKind, key = randomUUID(), hash = "b".repeat(64);
  const { paymentIntent } = await call(env.runtime, "payment_provider_intent_create", [
    `intent:${orderId}`, "one_time_order", orderId, null, null, total, "USD", {}, provider, at,
  ]);
  for (const mismatch of options.plain ? [] : [{ paymentScope: { ...paymentScope, installationRef: randomUUID() } },
    { amountMinor: total + 1 }, { amountMinor: undefined }, { currency: "EUR" }, { methodSelection: { family: "wallet" } }]) {
    await expect(call(env.runtime, "payment_provider_attempt_prepare", [
      `swapped:${orderId}`, paymentIntent.id, provider, key, hash, "one_time_payment", null, { ...request, ...mismatch },
    ])).rejects.toThrow("payment_provider_scope_mismatch");
  }
  const { paymentAttempt } = await call(env.runtime, "payment_provider_attempt_prepare", [
    `prepare:${orderId}`, paymentIntent.id, provider, key, hash, "one_time_payment", null, request,
  ]);
  const payment = `pi_${orderId}`, charge = `ch_${orderId}`;
  await call(env.runtime, "payment_provider_attempt_finalize", [
    `finalize:${orderId}`, paymentIntent.id, paymentAttempt.id, key, hash, payment, null, "processing", null, request, {},
  ]);
  const control = createPostgresPaymentWebhookControlPort(env.runtime, truth);
  const ingress = createVerifiedPaymentIngress({ provider,
    verifyPort: createStripeWebhookVerifyPort({ webhookSigningSecrets: ["fixture"], clock: () => created }),
    paymentControlPort: control, ...(compose && { createPorts: event => ({ paymentControlPort: compose(event, control) }) }),
  });
  const receive = (id: string, type: string, object: Record<string, unknown>, scope: Record<string, unknown> = {}) => {
    const rawBody = Buffer.from(JSON.stringify({ id, type, created, livemode: false, account: paymentScope.accountRef,
      ...scope, data: { object: { currency: "usd", amount: total, ...object } } }));
    const digest = createHmac("sha256", "fixture").update(`${created}.`).update(rawBody).digest("hex");
    return ingress.receive({ rawBody, headers: { [referenceSignatureHeader]: `t=${created},v1=${digest}` }, receivedAt: at });
  };
  expect(await receive(randomUUID(), "payment_intent.succeeded",
    { id: payment, amount_received: total, latest_charge: charge, payment_method_types: ["card"] }, live ? { livemode: true } : {})).toMatchObject({ status: 200 });
  const { command } = harness(env, orderId);
  const link = (...positions: number[]) => ({ ...command(...positions), providerEventId: randomUUID() });
  return { orderId, clientId, paymentScope, total, posted, link, payment, charge,
    external: () => createPostgresOrderRefunds({ db: env.runtime, adapter: { capabilities: stripePaymentCapabilities } }),
    dispute: (amount = total) => receive(randomUUID(), "charge.dispute.created", { id: randomUUID(), payment_intent: payment, amount }),
    refund: (input: { providerEventId: string }, amount: number, scope = {}, id = charge) =>
      receive(input.providerEventId, "charge.refunded", { id, payment_intent: payment, amount_refunded: amount }, scope),
  };
}

function orderProjection(sku: string) {
  return {
    automaticHoldSource: "test.hold", automaticReleaseSource: "test.release", orderReference: (id: string) => id,
    presentation: { display: () => ({ title: sku, variantName: null, productSlug: sku, displayLabel: null, accentColor: null }) },
    fulfillmentEvidence: () => ({ trackingReferences: [], trackingNumbers: [], trackingNumber: null,
      trackingUrl: null, carrierKind: null, service: null, trackingTimeline: [] }),
  };
}

function returnActions(env: UsMixedInstallation, actor: string,
  refunds: Partial<Parameters<typeof composeAdminPortalActions>[0]> = composeReturnRefunds(env.runtime)) {
  const admin = composeAdminPortalActions({ pool: env.runtime, sessions: createSessions(false),
    authorizeOperator: async () => true, ...refunds });
  const context = { config: configurations.supplements!, commandKey: randomUUID(), actor: { operatorRef: actor, customerRef: null } };
  return {
    issue: (returnRef: string) => admin["operator.returnIssueRefund"]!({ returnRef, reason: "Approved return" }, context),
    inspect: (returnRef: string) => admin["operator.returnInspect"]!({ returnRef }, context),
    queue: (id: string) => admin["operator.exceptionsList"]!({ scope: { kind: "order", id } }, context),
    link: (returnRef: string, refundRef: string) => admin["operator.returnLinkRefund"]!({ returnRef, refundRef, confirmed: true }, context),
  };
}

/** An approved full return. Only `receive` records that the parcel came back. */
export async function approvedReturn(env: LifecycleInstallation, orderId: string, clientId: string, lines: number | null = null) {
  const returnRef = randomUUID(), actor = randomUUID();
  await env.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
  await env.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status,refund_mode)
    VALUES ($1,$2,$3,'other','requested','full')`, [returnRef, orderId, clientId]);
  await env.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
    SELECT $1,id,quantity,'quarantine','ignored' FROM public.commerce_order_items WHERE order_id=$2 ORDER BY line_ordinal LIMIT $3`,
  [returnRef, orderId, lines]);
  await env.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'full',NULL,NULL)", [randomUUID(), returnRef, actor]);
  return { returnRef, actor, receive: () => env.runtime.query(`SELECT public.commerce_return_receive($1,$2,'intact',
    (SELECT jsonb_object_agg(line->>'orderItemId',line->'quantity')
     FROM jsonb_array_elements(public.commerce_return_contents($1)->'lines') line),$3)`, [returnRef, actor, randomUUID()]) };
}

export function installOrderRefundTests(getEnv: () => UsMixedInstallation, capture: Payment,
  discountedOrder: () => Promise<{ orderId: string; clientId: string }>) {
  it.each(["incomplete", "competing key", "lost reply"])("requires a complete receipt and matched capture before requesting the remaining order refund once (%s)", async scenario => {
    const complete = scenario !== "incomplete";
    const env = getEnv();
    const { orderId, clientId } = await discountedOrder();
    const payment = await capture(orderId, new Date().toISOString(), 228);
    const { adapter, calls, port, command, evidence } = harness(env, orderId);
    const rail = { adapter, mode: "test", provider: adapter.capabilities.providerKind } as const;
    const scope = { installation: "fixture", mode: "test", account: "fixture", provider: rail.provider } as const;
    const reporting = { pool: env.owner, scope };
    const { issueReturnRefund: issue } = composeReturnRefunds(env.runtime, rail, reporting);
    if (!issue) throw new Error("expected a configured return refund");
    expect(composeReturnRefunds(env.runtime, rail)).toEqual({});
    expect(composeReturnRefunds(env.runtime, { ...rail, mode: "live" }, reporting)).toEqual({});
    expect(composeReturnRefunds(env.runtime, { ...rail, adapter: { ...adapter,
      capabilities: { ...adapter.capabilities, refundCreate: "unsupported" } } }, reporting)).toEqual({});
    const { returnRef, actor, receive } = await approvedReturn(env, orderId, clientId, complete ? null : 1);
    expect(await issue({ returnRef })).toMatchObject({ ok: false });
    await receive();
    if (!complete) {
      expect(await issue({ returnRef })).toEqual({ ok: false, code: "return_refund_review_required" });
      expect(calls).toHaveLength(0);
      return;
    }
    expect(await issue({ returnRef, amountMinor: 228 })).toMatchObject({ ok: false });
    const mismatch = composeReturnRefunds(env.runtime, { ...rail, adapter: { ...adapter,
      accountScope: { mode: "test", accountRef: "other" } } }, { pool: env.owner, scope: { ...scope, account: "other" } });
    expect(await mismatch.issueReturnRefund?.({ returnRef })).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
    const admin = returnActions(env, actor, composeReturnRefunds(env.runtime, rail, reporting));
    const competing = scenario === "competing key";
    // A refusal moved no money. The same button then sends a new request instead of repeating the old answer.
    const refusing = composeReturnRefunds(env.runtime, { ...rail, adapter: { ...adapter,
      createRefund: async () => ({ kind: "refused", refusal: { code: "hard_do_not_retry", hints: [] } }) } }, reporting);
    if (!competing) expect(await refusing.issueReturnRefund?.({ returnRef })).toMatchObject({ ok: true, status: "refused", replayed: false });
    const original = { ...command(), ...(competing ? {} : { idempotencyKey: "return:" + returnRef + ":2" }) };
    if (competing) expect(await port.request(original)).toMatchObject({ status: "pending" });
    else expect(await admin.issue(returnRef)).toEqual({ ok: true, value: {
      returnRequestId: returnRef, status: "pending", refundedAmountMinor: null } });
    const checkReplay = async (status: "pending" | "settled") => {
      const review = { ok: false, code: "return_refund_review_required" };
      expect(await returnActions(env, actor, mismatch).issue(returnRef)).toEqual(review);
      expect(await admin.issue(returnRef.toUpperCase())).toEqual(competing ? review : { ok: true, replayed: true, value: {
        returnRequestId: returnRef, status, refundedAmountMinor: status === "settled" ? 228 : null } });
    };
    await checkReplay("pending");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.money.amountMinor).toBe(228);
    await payment.refund("refunded", 228, "1");
    await port.reconcile(evidence(original, 1));
    await checkReplay("settled");
    expect(calls).toHaveLength(1);
  });

  it("allocates only consecutive signed charge increments, including the final shipping balance", async () => {
    const env = getEnv();
    const { orderId, total, posted, external, refund, link } = await scopedRefundFixture(env);
    const first = link(2), second = link(2), stale = link(2), last = link();
    expect(await external().request(first)).toEqual({ status: "unsupported" });
    expect(await refund(first, 537)).toMatchObject({ status: 200, data: { replayed: false } });
    expect(await refund(first, 537)).toMatchObject({ status: 200, data: { replayed: true } });
    expect(await refund(second, 1073)).toMatchObject({ status: 200 });
    expect(await refund(stale, 537)).toMatchObject({ status: 200 });
    expect(await refund(last, total)).toMatchObject({ status: 200 });
    await expect(external().recordExternal(stale)).rejects.toThrow("payment_refund_evidence_required");
    await expect(external().recordExternal(second)).rejects.toThrow("payment_refund_increment_out_of_order");
    await expect(external().recordExternal({ ...first, target: last.target })).rejects.toThrow("payment_refund_evidence_mismatch");
    const race = await Promise.all([external().recordExternal(first), external().recordExternal(first)]);
    expect(race.map(r => r.replayed).sort()).toEqual([false, true]);
    expect(race[0]!.correction).toEqual(race[1]!.correction);
    expect(race[0]!.correction).toMatchObject({ fromMinor: 0, toMinor: 537, positions: [
      { originalPositionRef: posted.lines[1]!.originalPositionRef, netDeltaMinor: -500, taxDeltaMinor: -37 },
    ] });
    await expect(external().recordExternal({ ...first, target: last.target })).rejects.toThrow("payment_refund_idempotency_conflict");
    const next = await external().recordExternal(second);
    expect(next.correction).toMatchObject({ fromMinor: 537, toMinor: 1073, positions: [
      { originalPositionRef: posted.lines[1]!.originalPositionRef, netDeltaMinor: -500, taxDeltaMinor: -36 },
    ] });
    // Drop the reply after PostgreSQL committed, then recover with a fresh port.
    const disconnected = createPostgresOrderRefunds({ adapter: { capabilities: stripePaymentCapabilities },
      db: { async query(sql, values) {
        await env.runtime.query(sql, values);
        throw new Error("refund_ack_lost");
      } },
    });
    await expect(disconnected.recordExternal(last)).rejects.toThrow("refund_ack_lost");
    const final = await external().recordExternal(last);
    expect(final.replayed).toBe(true);
    expect(final.correction).toMatchObject({ fromMinor: 1073, toMinor: total, positions: [
      { originalPositionRef: posted.lines[0]!.originalPositionRef, netDeltaMinor: -5000, taxDeltaMinor: -363 },
      { originalPositionRef: posted.shipping!.originalPositionRef, netDeltaMinor: -500, taxDeltaMinor: -36 },
    ] });
    expect(await external().recordExternal(last)).toEqual({ ...final, replayed: true });
    expect(await external().forOperator({ orderId })).toHaveLength(3);
    await verifyScopedRefundTax(env, orderId, [first, second, last]);
  });

  it("sends no store refund for an order whose tax needs the reviewed procedure", async () => {
    const env = getEnv();
    const { orderId, total } = await scopedRefundFixture(env);
    const { adapter, calls } = harness(env, orderId);
    const provider = stripePaymentCapabilities.providerKind;
    const refunds = composeOrderRefunds(env.runtime, { provider, mode: "test",
      adapter: { ...adapter, capabilities: { ...adapter.capabilities, providerKind: provider } } });
    expect(await refunds.preview({ orderId })).toMatchObject({ ok: true, value: { blocked: "tax_items", offer: null, paidMinor: total } });
    expect(await refunds.refund({ orderId, target: { kind: "remaining" }, confirmed: { amountMinor: total, refundedMinor: 0 },
      commandKey: randomUUID() })).toEqual({ ok: false, code: "order_refund_review_required" });
    expect(calls).toEqual([]);
  });

  it("refuses a competing partial refund during dispatch and after tax recovery", async () => {
    await taxedPurchase(getEnv(), {}, async ({ orderId, total, refunds, sends, provider, tax, deliver, posting, record, sale }) => {
      await record();
      const line = (sourceOrdinal: number, amountMinor: number) => ({
        orderId, target: { kind: "lines" as const, lines: [{ sourceOrdinal, quantity: 1 }] },
        confirmed: { amountMinor, refundedMinor: 0 }, commandKey: randomUUID(),
      });
      const first = line(2, 537), competing = line(1, 5363);
      for (const command of [first, competing]) {
        expect(await refunds.preview(command)).toMatchObject({ value: { offer: command.confirmed } });
      }
      const amounts: number[] = [];
      let release = () => {};
      const hold = new Promise<void>(done => { release = done; });
      provider.onSend = async amount => {
        amounts.push(amount);
        if (amounts.length === 1) await hold;
      };
      const pending = refunds.refund(first);
      try {
        await vi.waitFor(() => expect(amounts).toEqual([537]));
        expect(await refunds.refund(competing)).toEqual({ ok: false, code: "order_refund_review_required" });
        expect(sends).toHaveLength(1);
      } finally {
        release();
      }
      expect(await pending).toMatchObject({ ok: true, value: { status: "pending", amountMinor: 537 } });
      tax.reply = "lost";
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_correction", refundedMinor: 537 } });
      tax.reply = "ok";
      expect(await posting.postUnposted()).toMatchObject({ corrected: 1, uncorrected: [] });
      expect(tax.calls[1]).toEqual({ ...tax.calls[0], intent: "recover" });
      // The line still costs the same. Only the previously confirmed balance changed.
      expect(await refunds.preview(competing)).toMatchObject({ value: { offer: { amountMinor: 5363, refundedMinor: 537 } } });
      expect(await refunds.refund(competing)).toEqual({ ok: false, code: "order_refund_amount_changed" });
      const rest = { orderId, target: { kind: "remaining" }, confirmed: { amountMinor: 6435, refundedMinor: 537 }, commandKey: randomUUID() } as const;
      expect(await refunds.preview(rest)).toMatchObject({ value: { offer: rest.confirmed } });
      expect(await refunds.refund(rest)).toMatchObject({ ok: true, value: { status: "pending" } });
      expect(await deliver()).toMatchObject({ status: 200 });
      expect(await refunds.refund(first)).toMatchObject({ ok: true, replayed: true, value: { status: "settled" } });
      expect(await posting.postUnposted()).toMatchObject({ corrected: 0, uncorrected: [] });
      expect(amounts).toEqual([537, 6435]);
      expect(new Set(sends).size).toBe(2);
      expect(tax.calls.map(r => [r.intent, r.fromMinor, r.toMinor])).toEqual([
        ["apply", 0, 537], ["recover", 0, 537], ["apply", 537, total],
      ]);
      expect(total).toBe(6972);
      for (const request of tax.calls) {
        expect(request.positions!.reduce((sum, p) => sum - p.netDeltaMinor - p.taxDeltaMinor, 0)).toBe(request.toMinor - request.fromMinor);
      }
      expect(tax.reversed.size).toBe(2);
      expect(await sale()).toMatchObject({ status: "reversed" });
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ remainingMinor: 0, taxCorrectionMinor: 472 });
    });
  });

  it("refunds mixed items with their tax, and repeats only a tax reversal that failed", async () => {
    await taxedPurchase(getEnv(), {}, async ({ orderId, total, refunds, untaxed, olderHost, sends, tax, deliver, posting, record, sale }) => {
      const units = { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] } as const;
      const part = { orderId, target: units, confirmed: { amountMinor: 537, refundedMinor: 0 }, commandKey: randomUUID() };
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_sale", offer: null } });
      expect(await refunds.refund(part)).toEqual({ ok: false, code: "order_refund_review_required" });
      await record();
      expect(await refunds.preview({ orderId, target: units })).toMatchObject({ value: { blocked: null, wholeOnly: false, offer: part.confirmed } });
      // A host from before this change does not reverse the tax, so the database refuses its request.
      await expect(olderHost()).rejects.toThrow("payment_refund_tax_pending");
      expect(sends).toEqual([]);
      expect(await Promise.all([refunds.refund(part), refunds.refund(part)])).toMatchObject([{ ok: true }, { ok: true }]);
      expect(await refunds.refund({ ...part, commandKey: randomUUID() })).toEqual({ ok: false, code: "order_refund_review_required" });
      expect(sends).toHaveLength(1);
      // The money is settled while the tax provider refuses the reversal.
      tax.reply = "refused";
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_correction", refundedMinor: 537, offer: null } });
      expect(await untaxed.preview({ orderId })).toMatchObject({ value: { blocked: "tax_correction", offer: null } });
      expect(await posting.postUnposted()).toMatchObject({ corrected: 0, uncorrected: [{ orderRef: orderId, reason: "tax_correction_pending" }] });
      expect(await refunds.refund({ ...part, confirmed: { amountMinor: 536, refundedMinor: 537 }, commandKey: randomUUID() }))
        .toEqual({ ok: false, code: "order_refund_review_required" });
      expect(await refunds.refund(part)).toMatchObject({ ok: true, replayed: true, value: { status: "settled" } });
      expect(await refunds.check(orderId)).toMatchObject({ value: { tax: "pending" } });
      expect(sends).toHaveLength(1);
      tax.reply = "ok";
      expect(await refunds.check(orderId)).toMatchObject({ value: { tax: "done" } });
      const one = (requests: TaxReverseRequestV1[]) => new Set(requests.map(request => JSON.stringify({ ...request, intent: null }))).size;
      expect(one(tax.calls)).toBe(1);
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "confirmed", remainingMinor: total - 537, taxCorrectionMinor: 37 });
      // The tax provider is down, so the first request never arrives. The lookup finds nothing and the same request is sent again.
      const before = tax.calls.length;
      tax.reply = "down";
      expect(await refunds.refund({ orderId, target: units, confirmed: { amountMinor: 536, refundedMinor: 537 }, commandKey: randomUUID() }))
        .toMatchObject({ ok: true, value: { status: "pending" } });
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await posting.postUnposted()).toMatchObject({ corrected: 0, uncorrected: [{ orderRef: orderId, reason: "tax_correction_pending" }] });
      expect(tax.reversed.size).toBe(1);
      tax.reply = "ok";
      expect(await posting.postUnposted()).toMatchObject({ corrected: 1, uncorrected: [] });
      expect(tax.calls.slice(before).map(request => request.intent)).toEqual(["apply", "recover", "apply", "recover", "apply"]);
      expect(one(tax.calls.slice(before))).toBe(1);
      expect(tax.reversed.size).toBe(2);
      expect(sends).toHaveLength(2);
      // The provider reversed the tax, but its reply is lost. The lookup finds it. The last cent of each line belongs to the last refund.
      tax.reply = "lost";
      const rest = { orderId, target: { kind: "remaining" }, confirmed: { amountMinor: total - 1073, refundedMinor: 1073 }, commandKey: randomUUID() } as const;
      expect(await refunds.refund(rest)).toMatchObject({ ok: true, value: { status: "pending" } });
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_correction", refundedMinor: total } });
      tax.reply = "ok";
      expect(await posting.postUnposted()).toMatchObject({ corrected: 1, uncorrected: [] });
      expect(tax.calls.slice(-2).map(request => [request.intent, request.fromMinor, request.toMinor]))
        .toEqual([["apply", 1073, total], ["recover", 1073, total]]);
      expect(await deliver()).toMatchObject({ status: 200 });
      expect(await posting.postUnposted()).toMatchObject({ corrected: 0, uncorrected: [] });
      expect(tax.reversed.size).toBe(3);
      expect(sends).toHaveLength(3);
      expect(await sale()).toMatchObject({ status: "reversed" });
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "confirmed", remainingMinor: 0, taxCorrectionMinor: total - 6500 });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "refunded" } });
    });
  });

  it.each([false, true])("corrects the tax when the signed event comes before the provider reply (plain: %s)", async plain => {
    await taxedPurchase(getEnv(), { plain }, async ({ orderId, total, refunds, sends, tax, provider, record, sale }) => {
      await record();
      provider.early = true;
      expect(await refunds.refund({ orderId, target: { kind: "remaining" }, confirmed: { amountMinor: total, refundedMinor: 0 },
        commandKey: randomUUID() })).toMatchObject({ ok: true, value: { status: "settled" } });
      expect(tax.reversed.size).toBe(1);
      expect(sends).toHaveLength(1);
      expect(await sale()).toMatchObject({ status: "reversed" });
    });
  });

  it.each((["down", "lost"] as const).flatMap(reply => [false, true].map(plain => [reply, plain] as const)))(
    "corrects the tax once after restarts and pays a refund once when its tax failed (tax reply: %s, plain: %s)", async (reply, plain) => {
    await taxedPurchase(getEnv(), { plain }, async ({ orderId, total, refunds, sends, tax, deliver, restart, record, sale }) => {
      await record();
      const amountMinor = plain ? total : 537;
      const command: Parameters<typeof restart>[0] = { orderId, target: plain ? { kind: "remaining" } : { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] },
        confirmed: { amountMinor, refundedMinor: 0 }, commandKey: randomUUID() };
      expect(await refunds.refund(command)).toMatchObject({ ok: true, value: { status: "pending" } });
      tax.reply = reply;
      expect(await deliver()).toMatchObject({ status: 503 });
      // Each new process finds the paid refund whose tax is open, while the tax provider still fails and after it recovered.
      const answers = [{ ok: true, replayed: true, value: { status: "settled", amountMinor } }];
      const open = { corrected: 0, uncorrected: [{ orderRef: orderId, reason: "tax_correction_pending" }] }, idle = { corrected: 0, uncorrected: [] };
      expect(await restart(command)).toMatchObject({ found: "tax_correction", passes: [open, open], answers, left: "tax_correction" });
      tax.reply = "ok";
      const left = plain ? "refunded" : null;
      expect(await restart(command)).toMatchObject({ found: "tax_correction", passes: [{ corrected: 1, uncorrected: [] }, idle], answers, left });
      const asked = tax.calls.length;
      expect(await restart(command)).toMatchObject({ found: left, passes: [idle, idle], answers, left });
      expect(await deliver()).toMatchObject({ status: 200 });
      expect(tax.calls).toHaveLength(asked);
      expect(new Set(tax.calls.map(call => call.reversalRef)).size).toBe(1);
      expect(tax.reversed.size).toBe(1);
      expect(sends).toHaveLength(1);
      expect(await sale()).toMatchObject({ status: plain ? "reversed" : "committed" });
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "confirmed", remainingMinor: total - amountMinor });
    });
  });

  it("refunds a plain taxed order only as a whole and reverses its tax once", async () => {
    await taxedPurchase(getEnv(), { plain: true }, async ({ orderId, total, refunds, olderHost, sends, tax, deliver, posting, record, sale }) => {
      await record();
      await expect(olderHost()).rejects.toThrow("payment_refund_tax_pending");
      const line = { kind: "lines", lines: [{ sourceOrdinal: 1, quantity: 1 }] } as const;
      expect(await refunds.preview({ orderId, target: line })).toMatchObject({ value: { blocked: "tax_part", offer: null } });
      expect(await refunds.refund({ orderId, target: line, confirmed: { amountMinor: 5363, refundedMinor: 0 }, commandKey: randomUUID() }))
        .toEqual({ ok: false, code: "order_refund_review_required" });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: null, wholeOnly: true, offer: { amountMinor: total } } });
      const all = { orderId, target: { kind: "remaining" }, confirmed: { amountMinor: total, refundedMinor: 0 }, commandKey: randomUUID() } as const;
      await Promise.all([refunds.refund(all), refunds.refund(all), refunds.refund({ ...all, commandKey: randomUUID() })]);
      expect(sends).toHaveLength(1);
      tax.reply = "lost";
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_correction", refundedMinor: total } });
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "tax_review" });
      expect(await posting.postUnposted()).toMatchObject({ corrected: 0, uncorrected: [{ orderRef: orderId }] });
      tax.reply = "ok";
      expect(await deliver()).toMatchObject({ status: 200 });
      expect(await refunds.check(orderId)).toMatchObject({ value: { status: null, tax: null } });
      expect(new Set(tax.calls.map(request => JSON.stringify(request))).size).toBe(1);
      expect(tax.reversed.size).toBe(1);
      expect(sends).toHaveLength(1);
      expect(await sale()).toMatchObject({ status: "reversed" });
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "confirmed", remainingMinor: 0, taxCorrectionMinor: total - 6500 });
    });
  });

  it.each([false, true])("requests the refund of a received taxed return once and corrects its tax (plain: %s)", async plain => {
    const env = getEnv();
    await taxedPurchase(env, { plain }, async ({ orderId, total, sends, tax, deliver, posting, record, sale, receivedReturn }) => {
      const issue = await receivedReturn("test");
      const review = { ok: false, code: "return_refund_review_required" };
      expect(await issue(posting)).toEqual(review);
      await record();
      expect(await issue()).toEqual(review);
      expect(sends).toEqual([]);
      expect(await issue(posting)).toMatchObject({ ok: true, status: "pending" });
      tax.reply = "down";
      expect(await deliver()).toMatchObject({ status: 503 });
      expect(await issue(posting)).toMatchObject({ ok: true, status: "settled", replayed: true, refundedAmountMinor: total });
      expect(await refundBalance(env, orderId)).toMatchObject({ status: "tax_review" });
      tax.reply = "ok";
      expect(await issue(posting)).toMatchObject({ ok: true, status: "settled", replayed: true });
      expect(tax.reversed.size).toBe(1);
      expect(sends).toHaveLength(1);
      expect(await sale()).toMatchObject({ status: "reversed" });
    });
  });

  it.each((["worker", "check", "event"] as const).flatMap(first => [false, true].map(plain => [first, plain] as const)))(
    "corrects the tax once when the worker, the operator's check and the event repeat it together (%s first, plain: %s)", async (first, plain) => {
    await taxedPurchase(getEnv(), { plain }, async ({ orderId, total, refunds, sends, tax, deliver, worker, posting, record }) => {
      await record();
      expect(await refunds.refund({ orderId, target: plain ? { kind: "remaining" } : { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] },
        confirmed: { amountMinor: plain ? total : 537, refundedMinor: 0 }, commandKey: randomUUID() })).toMatchObject({ ok: true, value: { status: "pending" } });
      tax.reply = "down";
      expect(await deliver()).toMatchObject({ status: 503 });
      tax.reply = "ok";
      const calls = tax.calls.length;
      let answer = () => {};
      tax.hold = new Promise<void>(done => { answer = done; });
      // The renewal command has its own process, so its limit of open tax calls is its own too.
      const paths = { worker: () => worker.postUnposted(), command: () => posting.postUnposted(), check: () => refunds.check(orderId), event: deliver };
      const leading = paths[first]();
      try {
        await vi.waitFor(() => expect(tax.calls).toHaveLength(calls + 1));
        await Promise.all(Object.entries(paths).filter(([name]) => name !== first).map(([, repeat]) => repeat()));
        expect(tax.calls).toHaveLength(calls + 1);
      } finally { answer(); }
      await leading;
      await Promise.all([worker.postUnposted(), posting.postUnposted(), refunds.check(orderId), deliver()]);
      expect(new Set(tax.calls.map(call => call.reversalRef)).size).toBe(1);
      expect(tax.reversed.size).toBe(1);
      expect(sends).toHaveLength(1);
      expect(await refundBalance(getEnv(), orderId)).toMatchObject({ status: "confirmed", remainingMinor: plain ? 0 : total - 537 });
    });
  });

  it("names a dashboard refund in its return while the sale still waits, and keeps recording that sale", async () => {
    await taxedPurchase(getEnv(), {}, async ({ orderId, refunds, sends, tax, received, dashboard }) => {
      const shown = async (returnRef?: string) => {
        const preview = await refunds.preview({ orderId, ...(returnRef ? { returnRef } : {}) });
        if (!preview.ok) throw new Error(preview.code);
        return [preview.value.blocked, preview.value.offer, preview.value.found.map(refund => refund.amountMinor)];
      };
      const returnRef = await received(1);
      expect(await shown(returnRef)).toEqual(["tax_sale", null, []]);
      // The tax provider refuses the sale, and somebody refunds the unit in the payment provider's dashboard all the same.
      await expect(dashboard(1, 5363)).rejects.toThrow("tax_transaction_refund_unproven");
      expect([await shown(returnRef), await shown()]).toEqual([["return_refund_found", null, [5363]], ["tax_sale", null, []]]);
      const again = { orderId, returnRef, target: { kind: "lines" as const, lines: [{ sourceOrdinal: 1, quantity: 1 }] },
        confirmed: { amountMinor: 5363, refundedMinor: 5363 }, commandKey: randomUUID() };
      expect(await refunds.refund(again)).toEqual({ ok: false, code: "order_refund_review_required" });
      const preview = await refunds.preview({ orderId, returnRef });
      expect(await refunds.linkReturn({ returnRef, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true });
      // The balance of an order stays under review until its sale and every correction are recorded, and so does its paid return.
      expect([await shown(returnRef), await shown()]).toEqual([["review", null, []], ["tax_sale", null, []]]);
      expect(await refunds.refund({ ...again, commandKey: randomUUID() })).toEqual({ ok: false, code: "order_refund_review_required" });
      // The paid return does not keep the sale from its next attempt.
      expect(await refunds.check(orderId)).toMatchObject({ value: { status: null, tax: "pending" } });
      tax.sale = "ok";
      expect(await refunds.check(orderId)).toMatchObject({ value: { status: null, tax: "done" } });
      expect(await shown()).toEqual(["tax_items_observed", null, []]);
      expect(await dashboard(1, 5363)).toMatchObject({ status: "settled", amountMinor: 5363 });
      expect((await shown())[0]).toBeNull();
      expect([await shown(returnRef), sends]).toEqual([["refunded", null, []], []]);
    });
  });

  it("asks for no tax record of a sale that is not reported, before and after its refund", async () => {
    const env = getEnv(), commits: string[] = [];
    const lifecycle = { offline: false, marketPack: { taxCodes: { standard: "txcd_99999999" } }, getCommitted: () => undefined, getPostingSnapshot: () => undefined,
      hydratePostingSnapshot() {}, hydrateCommittedOriginal() {}, reserveReverse() {}, reserveCommit() {}, recordCommitted() {},
      taxAdapter: { capabilities: () => ({ scope: null, posting: "provider", reversals: ["full", "lines"], recovery: ["commit", "reverse"] }),
        async commit(request: { transactionRef: string }) {
          commits.push(request.transactionRef);
          return { kind: "unavailable", code: "tax_adapter_unavailable", effect: "unknown" };
        } } } as unknown as Parameters<typeof createTaxPosting>[0]["taxLifecycle"];
    /** What the background worker leaves open for one order, with its tax connection and without it. */
    const open = async (orderId: string) => Promise.all([lifecycle, undefined].map(async connection => {
      const pass = await postPendingSales(env.runtime as Parameters<typeof postPendingSales>[0], async () => connection);
      return [pass.unposted, pass.uncorrected, pass.unreversed].flatMap(rows => rows.filter(row => row.orderRef === orderId).map(row => row.reason));
    }));
    const shipped = await scopedRefundFixture(env, { plain: true, unregistered: true });
    expect(await open(shipped.orderId)).toEqual([[], []]);
    expect(await shipped.refund({ providerEventId: randomUUID() }, shipped.total)).toMatchObject({ status: 200 });
    expect((await env.runtime.query("SELECT status FROM public.commerce_orders WHERE id=$1", [shipped.orderId])).rows).toEqual([{ status: "refunded" }]);
    expect(await open(shipped.orderId)).toEqual([[], []]);
    expect(commits.filter(sale => sale.includes(shipped.orderId))).toEqual([]);

    // Erasing the buyer also empties the tax calculation. The order itself still shows that it carries no tax.
    const erased = await scopedRefundFixture(env, { plain: true, unregistered: true });
    expect((await env.runtime.query("SELECT public.tax_calculation_erase_v1($1) AS erased", [erased.clientId])).rows[0].erased).toBeGreaterThan(0);
    expect(await open(erased.orderId)).toEqual([[], []]);
    expect(await erased.refund({ providerEventId: randomUUID() }, erased.total)).toMatchObject({ status: 200 });
    expect(await open(erased.orderId)).toEqual([[], []]);

    // A taxed sale stays listed, also when this connection cannot report it. It never reaches the provider then.
    for (const plain of [true, false]) {
      const { orderId } = await scopedRefundFixture(env, { plain });
      expect(await open(orderId)).toEqual([["tax_transaction_commit_failed:tax_adapter_unavailable"], ["tax_adapter_unavailable"]]);
      await env.owner.query(`UPDATE public.commerce_orders
        SET metadata=jsonb_set(metadata,'{quoteSnapshot,quote,context,taxPostingSnapshot,reportable}','false') WHERE id=$1`, [orderId]);
      const calls = () => commits.filter(sale => sale.includes(orderId)).length, before = calls();
      expect((await open(orderId))[0]).toEqual(["tax_sale_not_postable"]);
      expect([before, calls()]).toEqual([1, 1]);
    }
  });

  it("reads a finished order's tax decision from the order, however many orders the store has", async () => {
    const env = getEnv();
    const pass = () => postPendingSales(env.runtime as Parameters<typeof postPendingSales>[0], async () => undefined);
    const definition = (await env.owner.query("SELECT pg_get_functiondef('public.tax_calculation_order_exempt(uuid)'::regprocedure) AS ddl")).rows[0].ddl as string;
    /** How often one pass lets the database prove a stored calculation again. That takes about 10 ms for each order. */
    const proofs = async () => {
      await env.owner.query("ALTER SEQUENCE public.exempt_proofs RESTART");
      await pass();
      return Number((await env.owner.query("SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM public.exempt_proofs")).rows[0].n);
    };
    const counted = definition.replace("SELECT EXISTS", "SELECT nextval('public.exempt_proofs')>0 AND EXISTS");
    expect(counted).not.toBe(definition);
    await env.owner.query(`CREATE SEQUENCE public.exempt_proofs; GRANT USAGE ON SEQUENCE public.exempt_proofs TO PUBLIC; ${counted}`);
    try {
      const exempt = await scopedRefundFixture(env, { plain: true, unregistered: true });
      const refunded = await scopedRefundFixture(env, { plain: true, unregistered: true });
      expect(await refunded.refund({ providerEventId: randomUUID() }, refunded.total)).toMatchObject({ status: 200 });
      await taxedPurchase(env, { plain: true }, async ({ orderId: posted, record }) => {
        await record();
        const open = await scopedRefundFixture(env, { plain: true });
        const listed = (await pass()).unposted.map(row => row.orderRef);
        expect(listed).toContain(open.orderId);
        for (const finished of [posted, exempt.orderId]) expect(listed).not.toContain(finished);
        expect(await proofs()).toBe(0);
        // An order from an earlier release can lack the decision. Only that order is proven, and only once.
        for (const { orderId } of [exempt, open]) await env.owner.query(`UPDATE public.commerce_orders
          SET metadata=metadata #- '{quoteSnapshot,quote,context,taxPostingSnapshot}' WHERE id=$1`, [orderId]);
        expect(await proofs()).toBe(2);
        expect((await pass()).unposted.map(row => row.orderRef)).toEqual(listed);
      });
    } finally {
      await env.owner.query(`${definition}; DROP SEQUENCE public.exempt_proofs`);
    }
  });

  it("sends no refund of a taxed order that was paid in live mode", async () => {
    await taxedPurchase(getEnv(), { plain: true, live: true }, async ({ orderId, refunds, posting, sends, olderHost, record, receivedReturn }) => {
      await record();
      const issue = await receivedReturn("live");
      expect(await issue(posting)).toEqual({ ok: false, code: "return_refund_review_required" });
      await expect(olderHost({ taxFollows: true })).rejects.toThrow("payment_refund_tax_pending");
      expect(await refunds.preview({ orderId })).toMatchObject({ value: { blocked: "tax_provider", offer: null } });
      expect(sends).toEqual([]);
    });
  });

  it("rechecks a signed dispute arriving after allocation but before the tax send", async () => {
    const env = getEnv();
    const { orderId, link, refund, dispute, external } = await scopedRefundFixture(env);
    await recordPostedPositions(env, orderId);
    const first = link(2);
    expect(await refund(first, 537)).toMatchObject({ status: 200 });
    const receipt = await external().recordExternal(first);
    const advance = (digest: string | null) => env.runtime.query(
      "SELECT public.tax_transaction_refund_increment($1,$2,$3,NULL) AS step", [orderId, receipt.id, digest]);
    expect((await advance(null)).rows[0].step.action).toBe("prepare");
    expect(await dispute(537)).toMatchObject({ status: 503 });
    expect(await refundBalance(env, orderId)).toMatchObject({ status: "payment_review", remainingMinor: null });
    await expect(advance("a".repeat(64))).rejects.toThrow("tax_transaction_refund_unproven");
  });

  it("refuses a different account, mode, charge or dispute before applying a scoped refund", async () => {
    const env = getEnv();
    const { orderId, total, link, refund, dispute, external } = await scopedRefundFixture(env);
    for (const scope of [{ account: "acct_other" }, { livemode: true }, { livemode: undefined }]) {
      expect(await refund(link(), total, scope)).toMatchObject({ status: 503 });
    }
    expect(await refund(link(), total, {}, "ch_other")).toMatchObject({ status: 503 });
    const first = link(2);
    expect(await refund(first, 537)).toMatchObject({ status: 200 });
    // A partial dispute can reach ingestion without changing the provider state.
    expect(await dispute(537)).toMatchObject({ status: 503 });
    await expect(external().recordExternal(first)).rejects.toThrow("payment_refund_capture_unproven");
    expect(await refund(link(), total)).toMatchObject({ status: 503 });
    expect(await dispute()).toMatchObject({ status: 200 });
    await expect(external().recordExternal(first)).rejects.toThrow("payment_refund_capture_unproven");
    expect(await refund(link(), total)).toMatchObject({ status: 503 });
    expect(await external().forOperator({ orderId })).toEqual([]);
    expect((await env.owner.query(`SELECT r.amount_minor::int AS amount FROM public.payment_refund_evidence r
      JOIN public.commerce_settlement_intents i ON r.payment_intent_id=i.id WHERE i.order_id=$1`, [orderId])).rows)
      .toEqual([{ amount: 537 }]);
    expect((await env.owner.query(`SELECT id FROM public.outbox_events WHERE aggregate_id=$1
      AND event_type='commerce.order.refund_processed'`, [orderId])).rows).toEqual([]);
  });

  it("keeps a replayed full chargeback separate from refunds and allocations", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const report = createPostgresCommerceReconciliationReadPort(env.owner, {
      installation: "fixture", provider: "synthetic-provider", account: "fixture", mode: "test",
    });
    const id = await payment.dispute();
    const result = await report.read([orderId]);
    expect(result.rows).toMatchObject([{ eligible: true, capturedMinor: "7799", refundedMinor: null,
      capturedLessRefundsMinor: null, refundObservations: [], refundAllocations: [],
      disputeObservations: [{ evidenceId: id, kind: "chargeback", amountMinor: "7799" }] }]);
    expect(await payment.dispute()).toBe(id);
    expect((await report.read([orderId])).digest).toEqual(result.digest);
  });

  it("links only the last increment of a cumulative refund without changing payment totals", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const profile: PaymentProviderProfile = (await env.runtime.query(
      "SELECT * FROM public.payment_provider_profile(NULL) WHERE refund_kind='cumulative-snapshot' ORDER BY provider LIMIT 1",
    )).rows[0];
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS", profile);
    const report = createPostgresCommerceReconciliationReadPort(env.owner, {
      installation: "fixture", provider: profile.provider, account: "fixture", mode: "test",
    });
    const external = createPostgresOrderRefunds({ db: env.runtime, adapter: { capabilities: {
      providerKind: profile.provider, supportedCurrencies: ["XTS"], refundCreate: "unsupported", refundObservation: "supported",
    } } });
    await payment.refund("partially_refunded", 3900, "first");
    await payment.refund("refunded", 7799, "last");
    const before = await report.read([orderId]);
    expect(before.rows).toMatchObject([{ eligible: true, evidencedRefundMinor: "7799", refundedMinor: null, refundAllocations: [] }]);
    const link = { ...harness(env, orderId).command(2), providerEventId: `evt:${orderId}:last` };
    const accepted = await external.recordExternal(link);
    expect(accepted).toMatchObject({ status: "settled", amountMinor: 3899 });
    const after = await report.read([orderId]);
    expect(after.rows).toMatchObject([{ evidencedRefundMinor: "7799", refundedMinor: null, capturedLessRefundsMinor: null,
      allocationStatus: "partial", refundAllocations: [{ amountMinor: "3899" }], disputeObservations: [] }]);
    expect(after.totals).toEqual(before.totals);
    expect(after.digest).not.toEqual(before.digest);
    expect(await external.recordExternal(link)).toEqual({ ...accepted, replayed: true });
    expect((await report.read([orderId])).digest).toEqual(after.digest);
    const db = await env.owner.connect();
    try {
      await db.query("BEGIN");
      // A stale link to the earlier snapshot must not reassign the later increment.
      await db.query(`UPDATE public.payment_order_refund_requests a SET evidence_id=r.id
        FROM public.payment_refund_evidence r WHERE a.intent_id=$1 AND r.payment_intent_id=a.intent_id
          AND r.amount_minor=3900`, [after.rows[0]!.intentId]);
      const conflict = await createPostgresCommerceReconciliationReadPort(db, {
        installation: "fixture", provider: profile.provider, account: "fixture", mode: "test",
      }).read([orderId]);
      expect(conflict.rows).toMatchObject([{ allocationStatus: "conflict", refundAllocations: [],
        evidencedRefundMinor: "7799" }]);
    } finally { await db.query("ROLLBACK"); db.release(); }
  });

  it.each(["approve", "correct", "prior", "split", "physical", "exactFullLow", "exactFullHigh", "forward", "reverse", "high", "low", "crossHigh", "crossLow", "multi"] as const)("bounds return decisions by posted US gross amounts (%s)", async mode => {
    const env = getEnv();
    const four = ["high", "low", "crossHigh", "crossLow"].includes(mode);
    await taxedPurchase(env, four ? { quantity: 4 } : {}, async ({ orderId, record, refunds, deliver, sends, total }) => {
      await record();
      const actor = randomUUID();
      await env.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
      const request = async (quantity = 1) => {
        const id = randomUUID();
        await env.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status,refund_mode)
          SELECT $1,id,client_id,'other','requested','full' FROM public.commerce_orders WHERE id=$2`, [id, orderId]);
        await env.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
          SELECT $1,id,$3,'quarantine','ignored' FROM public.commerce_order_items WHERE order_id=$2 AND line_ordinal=2`,
        [id, orderId, ["approve", "correct", "prior"].includes(mode) ? 2 : quantity]);
        return id;
      };
      const id = await request();
      const approve = (ref: string, amount: number) => env.runtime.query(
        "SELECT public.commerce_return_approve($1,$2,$3,'partial',$4,NULL)", [ref, ref, actor, amount]);
      const correct = (previous: number, amount: number) => env.runtime.query(
        "SELECT public.commerce_return_correct_amount($1,$2,$3,$4,0,$5,'Include posted tax')", [id, id, actor, previous, amount]);
      const receive = (ref: string) => env.runtime.query(`SELECT public.commerce_return_receive($1,$2,'intact',
          (SELECT jsonb_object_agg(line->>'orderItemId',line->'quantity')
           FROM jsonb_array_elements(public.commerce_return_contents($1)->'lines') line),$3)`, [ref, actor, randomUUID()]);
      if (mode === "multi") {
        const second = { sourceOrdinal: 2, quantity: 1 };
        for (const [lines, amountMinor, refundedMinor] of [
          [[{ sourceOrdinal: 1, quantity: 1 }, second], 5900, 0], [[second], 536, 5900],
        ] as const) {
          expect(await refunds.refund({ orderId, target: { kind: "lines", lines },
            confirmed: { amountMinor, refundedMinor }, commandKey: randomUUID() })).toMatchObject({ ok: true });
          expect(await deliver()).toMatchObject({ status: 200 });
        }
        const both = await request();
        await env.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
          SELECT $1,id,1,'quarantine','ignored' FROM public.commerce_order_items WHERE order_id=$2 AND line_ordinal=1`, [both, orderId]);
        for (const [ref, amount] of [[id, 536], [both, 5900]] as const) {
          if (ref === both) await expect(approve(ref, 5901)).rejects.toThrow("commerce_return_amount_exceeded");
          await approve(ref, amount);
          await receive(ref);
          const preview = await refunds.preview({ orderId, returnRef: ref });
          if (!preview.ok) throw new Error(preview.code);
          const match = preview.value.found.find(row => row.amountMinor === amount);
          expect(await refunds.linkReturn({ returnRef: ref, refundRef: match!.refundId })).toMatchObject({ ok: true });
        }
        expect(sends).toHaveLength(2);
        return;
      }
      if (four) {
        const target = { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] } as const;
        for (const confirmed of [{ amountMinor: 268, refundedMinor: 0 }, { amountMinor: 269, refundedMinor: 268 }]) {
          expect(await refunds.refund({ orderId, target, confirmed, commandKey: randomUUID() })).toMatchObject({ ok: true });
          expect(await deliver()).toMatchObject({ status: 200 });
        }
        const first = mode === "high" || mode === "crossHigh" ? 269 : 268;
        const linked = mode.startsWith("cross") ? 537 - first : first;
        const rest = await request(3);
        await approve(id, first);
        await expect(approve(rest, 1074 - first)).rejects.toThrow("commerce_return_amount_exceeded");
        await receive(id);
        const preview = await refunds.preview({ orderId, returnRef: id });
        if (!preview.ok) throw new Error(preview.code);
        const match = preview.value.found.find(row => row.amountMinor === linked);
        expect(await refunds.linkReturn({ returnRef: id, refundRef: match!.refundId })).toMatchObject({ ok: true });
        const limit = 1073 - Math.max(first, linked);
        await expect(approve(rest, limit + 1)).rejects.toThrow("commerce_return_amount_exceeded");
        await approve(rest, limit);
        await approve(rest, limit);
        expect(sends).toHaveLength(2);
        return;
      }
      if (mode === "forward" || mode === "reverse" || mode.startsWith("exactFull")) {
        const target = { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 1 }] } as const;
        for (const confirmed of [{ amountMinor: 537, refundedMinor: 0 }, { amountMinor: 536, refundedMinor: 537 }]) {
          // Choose the first settlement ID before posting, keeping every tax reference intact.
          const pin = mode.startsWith("exactFull") && confirmed.refundedMinor === 0;
          if (pin) await env.owner.query(mode === "exactFullLow"
            ? "ALTER TABLE public.payment_order_refund_requests ALTER COLUMN id SET DEFAULT '00000000-0000-4000-8000-000000000001'"
            : "ALTER TABLE public.payment_order_refund_requests ALTER COLUMN id SET DEFAULT 'ffffffff-ffff-4fff-8fff-ffffffffffff'");
          try {
            expect(await refunds.refund({ orderId, target, confirmed, commandKey: randomUUID() })).toMatchObject({ ok: true });
          } finally {
            if (pin) await env.owner.query("ALTER TABLE public.payment_order_refund_requests ALTER COLUMN id SET DEFAULT gen_random_uuid()");
          }
          expect(await deliver()).toMatchObject({ status: 200 });
        }
        expect(await refundBalance(env, orderId)).toMatchObject({ status: "confirmed", taxCorrectionMinor: 73 });
        if (mode.startsWith("exactFull")) {
          expect(await refunds.refund({ orderId, target: { kind: "remaining" }, commandKey: randomUUID(),
            confirmed: { amountMinor: total - 1073, refundedMinor: 1073 } })).toMatchObject({ ok: true });
          expect(await deliver()).toMatchObject({ status: 200 });
          expect(await refundBalance(env, orderId)).toMatchObject({ status: "confirmed", remainingMinor: 0 });
          await env.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'full',NULL,NULL)", [id, id, actor]);
          expect(sends).toHaveLength(3);
          return;
        }
        const other = await request();
        const amounts = mode === "forward" ? [537, 536] : [536, 537];
        for (const [index, ref] of [id, other].entries()) {
          const amount = amounts[index]!;
          await expect(approve(ref, 538)).rejects.toThrow("commerce_return_amount_exceeded");
          if (index === 1 && mode === "forward") await expect(approve(ref, 537)).rejects.toThrow("commerce_return_amount_exceeded");
          await approve(ref, amount);
          if (index === 0 && mode === "forward") await expect(approve(other, 537)).rejects.toThrow("commerce_return_amount_exceeded");
          await receive(ref);
          const preview = await refunds.preview({ orderId, returnRef: ref });
          if (!preview.ok) throw new Error(preview.code);
          const match = preview.value.found.find(row => row.amountMinor === amount);
          expect(await refunds.linkReturn({ returnRef: ref, refundRef: match!.refundId })).toMatchObject({ ok: true });
        }
        await expect(approve(await request(), 536)).rejects.toThrow("commerce_return_amount_exceeded");
        expect(sends).toHaveLength(2);
        return;
      }
      if (mode === "physical") {
        await env.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'none',NULL,NULL)", [id, id, actor]);
        await receive(id);
        await approve(await request(), 537);
        await expect(approve(await request(), 536)).rejects.toThrow("commerce_return_amount_exceeded");
        return;
      }
      if (mode === "split") {
        await approve(id, 500);
        const second = await request();
        await expect(approve(second, 537)).rejects.toThrow("commerce_return_amount_exceeded");
        await approve(second, 536);
        await correct(500, 537);
        return;
      }
      const target = { kind: "lines", lines: [{ sourceOrdinal: 2, quantity: 2 }] } as const;
      const pay = { orderId, target, confirmed: { amountMinor: 1073, refundedMinor: 0 }, commandKey: randomUUID() };
      if (mode === "prior") {
        expect(await refunds.refund(pay)).toMatchObject({ ok: true });
        await deliver();
        expect(await refundBalance(env, orderId)).toMatchObject({ status: "confirmed" });
      }
      if (mode === "correct") {
        await approve(id, 1000);
        await expect(correct(1000, 1074)).rejects.toThrow("commerce_return_amount_exceeded");
        await correct(1000, 1073);
      } else {
        await expect(approve(id, 1074)).rejects.toThrow("commerce_return_amount_exceeded");
        await approve(id, 1073);
      }
      await receive(id);
      if (mode === "prior") {
        const preview = await refunds.preview({ orderId, returnRef: id });
        expect(preview).toMatchObject({ value: { blocked: "return_refund_found" } });
        expect(await refunds.linkReturn({ returnRef: id, refundRef: preview.ok ? preview.value.found[0]!.refundId : "" })).toMatchObject({ ok: true });
      } else {
        expect(await refunds.refund({ ...pay, returnRef: id })).toMatchObject({ ok: true });
        await deliver();
      }
      expect(sends).toHaveLength(1);
    });
  });

  it.each([false, true])("refunds USD by posted position across restart, including paid shipping %s", async paidShipping => {
    const env = getEnv();
    const { orderId, clientId, total, selection, taxPostingSnapshot: posted } = await makeUsMixedOrder(env, { paidShipping });
    expect(total).toBe(paidShipping ? 6972 : 6436);
    const payment = await capture(orderId, new Date().toISOString(), total, "USD");
    const { port, command, calls, evidence } = harness(env, orderId);
    const sample = command(2);
    const other = command(2);
    const results = await Promise.allSettled([port.request(sample), port.request(other)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(calls.map(c => c.money.amountMinor)).toEqual([1073]);
    const accepted = results[0]!.status === "fulfilled" ? sample : other;
    await payment.refund("partially_refunded", 1073, "1");
    const restored = harness(env, orderId, false, calls.length);
    const first = await restored.port.reconcile(evidence(accepted, 1));
    expect(first.correction).toMatchObject({ fromMinor: 0, toMinor: 1073, positions: [
      { originalPositionRef: posted.lines[1]!.originalPositionRef, netDeltaMinor: -1000, taxDeltaMinor: -73 },
    ] });
    expect(await restored.port.request(accepted)).toEqual({ ...first, replayed: true });
    const rest = command();
    const remaining = paidShipping ? 5899 : 5363;
    expect(await restored.port.request(rest)).toMatchObject({ amountMinor: remaining });
    await payment.refund("refunded", remaining, "2");
    const final = await restored.port.reconcile(evidence(rest, 2));
    expect(final.correction).toMatchObject({ fromMinor: 1073, toMinor: total, positions: [
      { originalPositionRef: posted.lines[0]!.originalPositionRef, netDeltaMinor: -5000, taxDeltaMinor: -363 },
      ...(paidShipping ? [{ originalPositionRef: posted.shipping!.originalPositionRef, netDeltaMinor: -500, taxDeltaMinor: -36 }] : []),
    ] });
    expect(await restored.port.reconcile(evidence(rest, 2))).toEqual({ ...final, replayed: true });
    expect(restored.calls.map(c => c.money.amountMinor)).toEqual([remaining]);
    const principalId = randomUUID();
    await env.owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [clientId, principalId]);
    const buyer = await port.forAccount({ orderId, clientId, principalId });
    expect(buyer).toEqual(await port.forOperator({ orderId }));
    expect(orderRefunds.parse(buyer).map(row => row.amountMinor)).toEqual([1073, remaining]);
    expect(JSON.stringify(buyer)).not.toContain("originalPositionRef");
    const [{ refunds }] = (await env.runtime.query("SELECT public.payment_order_refunds($1) AS refunds", [orderId])).rows;
    expect(JSON.stringify(refunds)).not.toContain("originalPositionRef");
    expect(refunds).toEqual(buyer);
    expect(await paidOrderState(env.runtime, orderId, "oms")).toMatchObject({ purchaseLines: selection.lines, refunds });
    const account = createPostgresCustomerOrderHistoryReadStore(env.runtime, {
      clientId, principalId, readInvoiceSummaries: async () => new Map(),
    });
    expect(await account.readCustomerOrder(clientId, orderId)).toMatchObject({
      total_cents: total, purchase_lines: selection.lines, refunds,
    });
    const detail = await readCustomerOrderDetail(account, clientId, orderId, orderProjection("test"));
    expect(detail?.order).toMatchObject({
      subtotal: { amountMinor: 6000 }, shipping: { amountMinor: paidShipping ? 500 : 0 },
      tax: { amountMinor: paidShipping ? 472 : 436 }, total: { currency: "USD", amountMinor: total },
      lines: [{ lineKey: "cycle", purchaseMode: "subscription", total: { amountMinor: 5000 } },
        { lineKey: "today", purchaseMode: "one_time", total: { amountMinor: 1000 } }],
    });
  });

  it("exhausts the 73 cents of sales tax across two unit refunds", async () => {
    const env = getEnv();
    const { orderId, total } = await makeUsMixedOrder(env, { quantity: 2 });
    const payment = await capture(orderId, new Date().toISOString(), total, "USD");
    const { port, command, calls, evidence } = harness(env, orderId);
    for (const [index, tax] of [[1, 37], [2, 36]] as const) {
      const unit = command(2);
      expect(await port.request(unit)).toMatchObject({ amountMinor: 500 + tax });
      await payment.refund("partially_refunded", 500 + tax, String(index));
      const settled = await port.reconcile(evidence(unit, index));
      expect(settled.correction?.positions).toMatchObject([{ netDeltaMinor: -500, taxDeltaMinor: -tax }]);
    }
    await expect(port.request(command(2))).rejects.toThrow("payment_refund_quantity_exceeded");
    expect(calls.map(c => c.money.amountMinor)).toEqual([537, 536]);
  });

  it("reverses the actual discounted units, inclusive VAT, then only the remaining payment including shipping", async () => {
    const env = getEnv();
    const { orderId, clientId } = await discountedOrder();
    const payment = await capture(orderId, new Date().toISOString(), 228);
    const { port, command, calls, evidence, external } = harness(env, orderId);
    const first = command(1);
    expect(await external.request(first)).toEqual({ status: "unsupported" });
    await expect(port.request(command(1, 1))).rejects.toThrow("payment_refund_invalid_target");
    await expect(port.request(command(2))).rejects.toThrow("payment_refund_quantity_exceeded");
    expect(await refundBalance(env, orderId)).toBeNull();
    expect(await port.request(first)).toMatchObject({ status: "pending", amountMinor: 99, correction: null });
    expect(await refundBalance(env, orderId)).toMatchObject({ status: "payment_pending", remainingMinor: null });
    await expect(port.request(command())).rejects.toThrow("payment_refund_reconciliation_required");
    await expect(port.reconcile(evidence(first, 1))).rejects.toThrow("payment_refund_evidence_required");
    await payment.refund("partially_refunded", 99, "1");
    await expect(port.reconcile({ ...evidence(first, 1), providerRefundRef: "other" })).rejects.toThrow("payment_refund_evidence_mismatch");
    const result = await port.reconcile(evidence(first, 1));
    expect(result).toMatchObject({ status: "settled", correction: { fromMinor: 0, toMinor: 99,
      positions: [{ originalPositionRef: "line:1", netDeltaMinor: -83, taxDeltaMinor: -16 }] } });
    expect(await port.reconcile(evidence(first, 1))).toEqual({ ...result, replayed: true });
    // Allocated VAT alone is not evidence of a posted correction.
    expect(await refundBalance(env, orderId)).toEqual({ status: "confirmed", remainingMinor: 129, currency: "XXX", groups: [] });
    const rest = command();
    expect(await port.request(rest)).toMatchObject({ status: "pending", amountMinor: 129 });
    await payment.refund("refunded", 129, "2");
    const final = await port.reconcile(evidence(rest, 2));
    expect(final.correction).toMatchObject({ fromMinor: 99, toMinor: 228, positions: [
      { originalPositionRef: "line:1", netDeltaMinor: -83, taxDeltaMinor: -17 },
      { originalPositionRef: "delivery:2000", netDeltaMinor: -24, taxDeltaMinor: -5 },
    ] });
    taxReverseRequestV1Schema.parse({ ...final.correction, originalRef: orderId, intent: "apply", mode: "lines",
      scope: { adapter: "local", adapterVersion: "1", mode: "test", accountRef: "fixture" } });
    expect(await port.request(rest)).toEqual({ ...final, replayed: true });
    await expect(port.request(command())).rejects.toThrow("payment_refund_reconciliation_required");
    expect(calls.map(c => c.money.amountMinor)).toEqual([99, 129]);
    const principalId = randomUUID();
    await env.owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [clientId, principalId]);
    const owned = { orderId, clientId, principalId };
    expect(await port.forAccount({ ...owned, principalId: randomUUID() })).toBeNull();
    const account = await createPostgresCustomerOrderHistoryReadStore(env.runtime, {
      clientId, principalId, readInvoiceSummaries: async () => new Map(),
    }).readCustomerOrders(clientId, [], 100);
    const summary = orderRefunds.parse(account.find(row => row.id === orderId)?.refunds);
    expect(summary.map(item => item.amountMinor)).toEqual([99, 129]);
    expect(await port.forAccount(owned)).toEqual(summary);
    expect(await port.forOperator({ orderId })).toEqual(summary);
    expect((await paidOrderState(env.runtime, orderId, "oms")).refunds).toEqual(summary);
    expect(await paidOrderState(env.runtime, orderId)).not.toHaveProperty("refunds");
    await expect(env.runtime.query("SELECT * FROM public.payment_order_refund_requests")).rejects.toMatchObject({ code: "42501" });
  });

  it("settles both paid shares of a 77.99 pair once after a lost response and competing final requests", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const { port, command, calls, evidence } = harness(env, orderId, true);
    const first = command(1);
    expect(await port.request(first)).toMatchObject({ status: "unknown", positions: [{ lineKey: "high", amountMinor: 3900 }] });
    expect(await port.request(first)).toMatchObject({ status: "unknown", replayed: true });
    expect(await refundBalance(env, orderId)).toMatchObject({ status: "payment_review", remainingMinor: null });
    await expect(port.request({ ...first, target: command(2).target })).rejects.toThrow("payment_refund_idempotency_conflict");
    await expect(port.request(command(2))).rejects.toThrow("payment_refund_reconciliation_required");
    expect(calls).toHaveLength(1);
    await payment.refund("partially_refunded", 3900, "1", calls[0]!.providerIdempotencyKey);
    expect(await port.reconcile(evidence(first, 1))).toMatchObject({ status: "settled", amountMinor: 3900 });
    await expect(port.request(command(1))).rejects.toThrow("payment_refund_quantity_exceeded");
    const competitors = [command(2), command(2), command()];
    const attempts = await Promise.allSettled(competitors.map(input => port.request(input)));
    const winner = attempts.findIndex(result => result.status === "fulfilled");
    expect(attempts.filter(result => result.status === "rejected")).toHaveLength(2);
    expect(attempts[winner]).toMatchObject({ value: { status: "pending", positions: [{ lineKey: "low", amountMinor: 3899 }] } });
    await payment.refund("partially_refunded", 3899, "2");
    const last = await port.reconcile(evidence(competitors[winner]!, 2));
    expect(last).toMatchObject({ status: "settled", amountMinor: 3899, correction: { fromMinor: 3900, toMinor: 7799 } });
    expect(await port.request(competitors[winner]!)).toEqual({ ...last, replayed: true });
    expect((await env.owner.query(`SELECT o.status, s.status AS payment,
      (SELECT count(*)::int FROM public.payment_refund_evidence e WHERE e.payment_intent_id=i.id) AS observations
      FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
      JOIN public.payment_provider_states s ON s.id=i.id WHERE o.id=$1`, [orderId])).rows)
      .toEqual([{ status: "refunded", payment: "refunded", observations: 2 }]);
    expect(calls.map(c => c.money)).toEqual([
      { amountMinor: 3900, currency: "XTS" }, { amountMinor: 3899, currency: "XTS" },
    ]);
    expect(calls.map(c => c.providerIdempotencyKey)).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)]);
    expect(await refundBalance(env, orderId)).toMatchObject({ remainingMinor: 0, currency: "XTS" });
    expect(new Set(calls.map(c => c.providerIdempotencyKey)).size).toBe(2);
  });

  it.each(["external", "requested", "legacy"])("settles a %s whole refund once with both correction lines", async route => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const { port, command, calls, evidence, external } = harness(env, orderId);
    const all = command();
    if (route === "requested") expect(await port.request(all)).toMatchObject({ status: "pending", correction: null });
    const link = { ...evidence(all, 1), providerEventId: `evt:${orderId}:whole` };
    await payment.refund("refunded", 7799, "whole", undefined, route === "legacy" ? null
      : { kind: "full-reversal", reason: "refund", operationId: link.providerRefundRef });
    const settle = () => route === "requested" ? port.reconcile(link) : external.recordExternal(link);
    const result = await settle();
    expect(result).toMatchObject({ status: "settled", amountMinor: 7799, replayed: false,
      correction: { fromMinor: 0, toMinor: 7799, currency: "XTS", positions: [
        { originalPositionRef: "line:1", netDeltaMinor: -3900, taxDeltaMinor: 0 },
        { originalPositionRef: "line:2", netDeltaMinor: -3899, taxDeltaMinor: 0 },
      ] } });
    expect(await settle()).toEqual({ ...result, replayed: true });
    expect(await port.forOperator({ orderId })).toMatchObject([{ status: "settled", amountMinor: 7799 }]);
    expect(calls).toHaveLength(route === "requested" ? 1 : 0);
    if (route !== "legacy") {
      const report = await createPostgresCommerceReconciliationReadPort(env.owner, {
        installation: "fixture", provider: "synthetic-provider", account: "fixture", mode: "test",
      }).read([orderId]);
      expect(report.rows).toMatchObject([{ capturedMinor: "7799", evidencedRefundMinor: "7799", refundedMinor: null, disputeObservations: [],
        allocationStatus: "complete", refundAllocations: [{ amountMinor: "7799" }] }]);
    }
  });

  it.each([
    { conflict: "chargeback", amount: 7799, observation: { reason: "chargeback" } },
    { conflict: "missing reason", amount: 7799, observation: {} },
    { conflict: "partial delta", amount: 3900, observation: { reason: "refund" } },
    { conflict: "wrong charge", amount: 7799, observation: { reason: "refund",
      originalPaymentMoney: { amountMinor: 7798, currency: "XTS" } } },
  ])("rejects a full reversal with $conflict even when the target matches the ledger", async ({ amount, observation }) => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const { port, command, external } = harness(env, orderId);
    const target = amount === 7799 ? command() : command(1);
    await payment.refund(amount === 7799 ? "refunded" : "partially_refunded", amount, "conflict", undefined,
      { kind: "full-reversal", ...observation });
    await expect(external.recordExternal({ ...target, providerEventId: `evt:${orderId}:conflict` }))
      .rejects.toThrow("payment_refund_evidence_mismatch");
    expect(await port.forOperator({ orderId })).toEqual([]);
  });

  it("refuses a cumulative partial observation recorded as a full delta by a mismatched provider profile", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const { port, command, external } = harness(env, orderId);
    await payment.refund("partially_refunded", 7799, "snapshot", undefined,
      { kind: "cumulative-snapshot", refundedMoney: { amountMinor: 3900, currency: "XTS" } });
    await expect(external.recordExternal({ ...command(), providerEventId: `evt:${orderId}:snapshot` }))
      .rejects.toThrow("payment_refund_evidence_mismatch");
    expect(await port.forOperator({ orderId })).toEqual([]);
    await expect(port.request(command())).rejects.toThrow("payment_refund_reconciliation_required");
  });

  it("blocks an unassigned external refund until the verified event is linked without a second payout", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 1, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7798, "XTS");
    const { port, command, calls, evidence, external } = harness(env, orderId);
    await payment.refund("partially_refunded", 3899, "8");
    await expect(port.request(command())).rejects.toThrow("payment_refund_reconciliation_required");
    await expect(port.request(command(2))).rejects.toThrow("payment_refund_reconciliation_required");
    const link = { ...command(1), providerEventId: `evt:${orderId}:8` };
    await expect(external.recordExternal({ ...link, target: command().target })).rejects.toThrow("payment_refund_evidence_mismatch");
    const initial = await external.recordExternal(link);
    expect(initial).toMatchObject({ status: "settled", positions: [{ sourceOrdinal: 1, amountMinor: 3899 }] });
    expect(await external.recordExternal(link)).toEqual({ ...initial, replayed: true });
    await expect(port.request(command(1))).rejects.toThrow("payment_refund_quantity_exceeded");
    const rest = command();
    expect(await port.request(rest)).toMatchObject({ status: "pending", amountMinor: 3899 });
    await payment.refund("refunded", 3899, "1");
    expect(await port.reconcile(evidence(rest, 1))).toMatchObject({ status: "settled", amountMinor: 3899 });
    expect(calls.map(c => c.money.amountMinor)).toEqual([3899]);
  });

  it("refunds the discounted component of a recurring six-pack once and leaves the loose extra intact", async () => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const a = await fixture.component(), b = await fixture.component();
    const code = await fixture.offer({ [a]: 2, [b]: 4 }, 7799, "subscription",
      { groups: [{ quantity: 2, skus: [a] }, { quantity: 4, skus: [b] }], editable: true, pricing: "fixed" });
    const basket = await fixture.purchase([
      { lineKey: "box", quantity: 1, mode: "subscription", bundle: { code, choices: [{ sku: a, quantity: 2 }, { sku: b, quantity: 4 }] } },
      { lineKey: "extra", quantity: 1, mode: "one_time", sku: a },
    ]);
    const { orderId } = await basket.submit();
    const payment = await capture(orderId, new Date().toISOString(), 11699, "XTS");
    const { port, command, calls, evidence } = harness(env, orderId);
    const index = basket.draft.lines.findIndex(line => line.sku === b && line.unitPriceGross.amountMinor === 1299);
    expect(index).toBeGreaterThanOrEqual(0);
    const component = command(index + 1);
    expect(await port.request(component)).toMatchObject({ amountMinor: 1299, positions: [
      { lineKey: basket.draft.context.purchaseSelection.lines[index]!.lineKey, quantity: 1, amountMinor: 1299 },
    ] });
    await payment.refund("partially_refunded", 1299, "1");
    const settled = await port.reconcile(evidence(component, 1));
    expect(settled).toMatchObject({ status: "settled", amountMinor: 1299 });
    expect(await port.request(component)).toEqual({ ...settled, replayed: true });
    expect(calls).toHaveLength(1);
    await expect(port.request(command(index + 1))).rejects.toThrow("payment_refund_quantity_exceeded");
  });

  it("returns one of two equal bundles by source without consuming a share from its sibling", async () => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const sku = await fixture.component();
    const code = await fixture.offer({ [sku]: 2 }, 7799);
    const basket = await fixture.purchase([{ lineKey: "pairs", quantity: 2, mode: "one_time", bundle: { code } }]);
    const { orderId } = await basket.submit();
    const payment = await capture(orderId, new Date().toISOString(), 15598, "XTS");
    const { port, command, calls, evidence } = harness(env, orderId);
    const second = command(4, 3);
    expect(await port.request(second)).toMatchObject({ amountMinor: 7799, positions: [
      { sourceOrdinal: 3, amountMinor: 3900 }, { sourceOrdinal: 4, amountMinor: 3899 },
    ] });
    await payment.refund("partially_refunded", 7799, "1");
    await port.reconcile(evidence(second, 1));
    await expect(port.request(command(1, 4))).rejects.toThrow("payment_refund_quantity_exceeded");
    const first = command();
    expect(await port.request(first)).toMatchObject({ amountMinor: 7799, positions: [
      { sourceOrdinal: 1, amountMinor: 3900 }, { sourceOrdinal: 2, amountMinor: 3899 },
    ] });
    await payment.refund("refunded", 7799, "2");
    expect(await port.reconcile(evidence(first, 2))).toMatchObject({ status: "settled", amountMinor: 7799 });
    expect(calls).toHaveLength(2);
  });

  it("does not settle a lost dispatch with an unrelated external event of identical value", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 1, "XTS");
    const payment = await capture(orderId, new Date().toISOString(), 7798, "XTS");
    const { port, command, calls, evidence, external } = harness(env, orderId, true);
    const first = command(1);
    expect(await port.request(first)).toMatchObject({ status: "unknown", amountMinor: 3899 });
    await payment.refund("partially_refunded", 3899, "8");
    await expect(port.reconcile(evidence(first, 8))).rejects.toThrow("payment_refund_evidence_mismatch");
    await expect(port.request(command(2))).rejects.toThrow("payment_refund_reconciliation_required");
    await payment.refund("refunded", 3899, "1", calls[0]!.providerIdempotencyKey);
    await port.reconcile(evidence(first, 1));
    expect(await external.recordExternal({ ...command(2), providerEventId: `evt:${orderId}:8` }))
      .toMatchObject({ status: "settled", correction: { fromMinor: 3899, toMinor: 7798 } });
    expect(calls).toHaveLength(1);
  });

  it("allows a new request only after a definite adapter refusal and blocks payout after an external OMS mark", async () => {
    const env = getEnv();
    const { orderId } = await makeBundleOrder(env, 0, "XTS");
    await capture(orderId, new Date().toISOString(), 7799, "XTS");
    const { command, port, calls } = harness(env, orderId);
    let refused = 0;
    const adapter = { capabilities: { providerKind: "synthetic-provider", supportedCurrencies: ["XTS"],
      refundCreate: "supported", refundObservation: "supported" } as const,
    async createRefund() { refused++; return { kind: "refused" as const, refusal: { code: "hard_do_not_retry" as const, hints: [] } }; } };
    const refusal = createPostgresOrderRefunds({ db: env.runtime, adapter });
    const first = command(1);
    expect(await refusal.request(first)).toMatchObject({ status: "refused", replayed: false });
    expect(await refusal.request(first)).toMatchObject({ status: "refused", replayed: true });
    expect(await refusal.request(command(1))).toMatchObject({ status: "refused", replayed: false });
    expect(refused).toBe(2);
    await env.runtime.query("SELECT public.oms_mark_refunded($1,$2,'test external refund')", [randomUUID(), orderId]);
    await expect(port.request(command(1))).rejects.toThrow("payment_refund_reconciliation_required");
    expect(await refundBalance(env, orderId)).toMatchObject({ status: "payment_review", remainingMinor: null });
    expect(calls).toEqual([]);
  });

  it("shows one bundle source and reconciles single-rate VAT when an odd discount splits its paid units", async () => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const sku = await fixture.component();
    const code = await fixture.offer({ [sku]: 2 }, 7600);
    const basket = await fixture.purchase([{ lineKey: "pair", quantity: 1, mode: "one_time", bundle: { code } }], 7);
    const { orderId, quote } = await basket.submitQuoted(2000);
    expect(quote).toMatchObject({ vatAllocation: "effective_lines_v1", totalGross: { amountMinor: 7593 },
      netTotal: { amountMinor: 6328 }, taxTotal: { amountMinor: 1265 } });
    await capture(orderId, new Date().toISOString(), 7593, "XTS");
    expect((await env.runtime.query(`SELECT source_line_ordinal AS source, line_amount_minor::int AS paid
      FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_amount_minor`, [orderId])).rows)
      .toEqual([{ source: 1, paid: 3796 }, { source: 1, paid: 3797 }]);
    const { clientId } = fixture, principalId = randomUUID();
    await env.owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [clientId, principalId]);
    const account = createPostgresCustomerOrderHistoryReadStore(env.runtime, {
      clientId, principalId, readInvoiceSummaries: async () => new Map(),
    });
    const detail = await readCustomerOrderDetail(account, clientId, orderId, orderProjection(sku));
    expect(detail?.order).toMatchObject({ total: quote.totalGross, tax: quote.taxTotal, discount: quote.discountTotalGross,
      lines: [{ quantity: 2, total: { amountMinor: 7600 }, listTotal: { amountMinor: 7800 }, discount: { amountMinor: 200 } }] });
    const header = await account.readCustomerOrder(clientId, orderId);
    const lines = await account.readOrderLines(orderId);
    expect(deriveOrderMoney(toOrderMoneyHeader(header!), lines.map(toOrderMoneyItem)))
      .toMatchObject({ reconciled: true, lines: [{ effectiveNet: quote.netTotal.amountMinor }] });
  });

  it.each(["early", "forward", "reverse"])("links each discounted bundle unit once (%s)", async mode => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const sku = await fixture.component();
    const code = await fixture.offer({ [sku]: 2 }, 7600);
    const basket = await fixture.purchase([{ lineKey: "pair", quantity: 1, mode: "one_time", bundle: { code } }], 7);
    const { orderId } = await basket.submitQuoted(2000);
    const payment = await capture(orderId, new Date().toISOString(), 7593, "XTS");
    const [first, second] = (await env.runtime.query(`SELECT id, line_amount_minor::int AS paid
      FROM public.commerce_order_items WHERE order_id=$1 AND source_line_ordinal=1 ORDER BY line_ordinal`, [orderId])).rows;
    expect(first.paid).not.toBe(second.paid);
    const { port, command, evidence, calls } = harness(env, orderId);
    const actor = randomUUID();
    await env.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
    const items = [first, second].map(item => ({ ...item, ref: randomUUID() }));
    for (const { ref, id } of items) {
      await env.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status)
        VALUES ($1,$2,$3,'other','requested')`, [ref, orderId, fixture.clientId]);
      await env.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
        VALUES ($1,$2,1,'quarantine',$3)`, [ref, id, sku]);
    }
    const settle = async (index: number) => {
      const input = command(1), paid = items[index]!.paid;
      expect(await port.request(input)).toMatchObject({ status: "pending", amountMinor: paid });
      await payment.refund(index === 0 ? "partially_refunded" : "refunded", paid, String(index + 1));
      expect(await port.reconcile(evidence(input, index + 1))).toMatchObject({ status: "settled" });
    };
    await settle(0);
    if (mode !== "early") await settle(1);
    const refunds = composeOrderRefunds(env.runtime as Parameters<typeof composeOrderRefunds>[0]);
    for (const index of mode === "reverse" ? [1, 0] : [0, 1]) {
      const { id, ref, paid } = items[index]!;
      const approve = (amount: number) => env.runtime.query(
        "SELECT public.commerce_return_approve($1,$2,$3,'partial',$4,NULL)", [ref, ref, actor, amount]);
      await expect(approve(paid + 1)).rejects.toThrow("commerce_return_amount_exceeded");
      await approve(paid);
      await approve(paid);
      await env.runtime.query("SELECT public.commerce_return_receive($1,$2,'intact',$3,$4)", [ref, actor, { [id]: 1 }, randomUUID()]);
      if (mode === "early" && index === 1) await settle(1);
      const preview = await refunds.preview({ orderId, returnRef: ref });
      if (!preview.ok) throw new Error(preview.code);
      const refundRef = preview.value.found.find(row => row.amountMinor === paid)!.refundId;
      const link = () => refunds.linkReturn({ returnRef: ref, refundRef });
      expect(await link()).toMatchObject({ ok: true, replayed: false, value: { amountMinor: paid } });
      expect(await link()).toMatchObject({ ok: true, replayed: true, value: { amountMinor: paid } });
    }
    expect(calls).toHaveLength(2);
  });

  it.each(["the same", "another"])("keeps a partial return under review and withholds its notice until the operator names the refund of a different paid split (%s amount)", async approval => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const sku = await fixture.component();
    const code = await fixture.offer({ [sku]: 2 }, 7600);
    const basket = await fixture.purchase([{ lineKey: "pair", quantity: 1, mode: "one_time", bundle: { code } }], 7);
    const { orderId } = await basket.submitQuoted(2000);
    const payment = await capture(orderId, new Date().toISOString(), 7593, "XTS");
    const [first, second] = (await env.runtime.query(`SELECT id, line_amount_minor::int AS paid
      FROM public.commerce_order_items WHERE order_id=$1 AND source_line_ordinal=1 ORDER BY line_ordinal`, [orderId])).rows;
    expect(first.paid).not.toBe(second.paid);
    const { port, command, evidence } = harness(env, orderId);
    const one = command(1);
    expect(await port.request(one)).toMatchObject({ status: "pending", amountMinor: first.paid });
    await payment.refund("partially_refunded", first.paid, "1");
    expect(await port.reconcile(evidence(one, 1))).toMatchObject({ status: "settled" });

    const actor = randomUUID(), returnRef = randomUUID();
    await env.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
    await env.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)", [actor, actor + "@example.invalid"]);
    await env.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [actor]);
    await env.owner.query(`INSERT INTO public.commerce_return_requests(id,order_id,requested_by,reason_code,status)
      VALUES ($1,$2,$3,'other','requested')`, [returnRef, orderId, fixture.clientId]);
    await env.owner.query(`INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,quantity,restock_disposition,sku)
      VALUES ($1,$2,1,'quarantine',$3)`, [returnRef, second.id, sku]);
    await env.runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'partial',$4,NULL)", [randomUUID(), returnRef, actor, approval === "the same" ? first.paid : second.paid]);
    await env.runtime.query("SELECT public.commerce_return_receive($1,$2,'intact',$3,$4)", [returnRef, actor, { [second.id]: 1 }, randomUUID()]);

    const orderRefunds = composeOrderRefunds(env.runtime as Parameters<typeof composeOrderRefunds>[0]);
    const admin = returnActions(env, actor, { orderRefunds }), reference = "refund:" + returnRef;
    expect(await admin.inspect(returnRef)).toMatchObject({ ok: true, value: { review: {
      decision: "review", finance: { reference }, positions: [{ orderItemId: second.id }],
      balance: { status: "confirmed", remainingMinor: second.paid },
    } } });
    expect(await admin.queue(orderId)).toMatchObject({ ok: true, value: { items: expect.arrayContaining([
      expect.objectContaining({ reference, team: "payments" }),
    ]) } });
    const notice = { returnRequestId: returnRef, refundEvidenceVersion: "provider-refund.v2", refundCents: first.paid, currency: "XTS" };
    expect(await confirmedRefund(env.runtime, orderId, notice)).toBe(false);

    const { rows: [{ refundRef }] } = await env.runtime.query("SELECT public.payment_return_refund($1,$2)#>>'{refunds,0,refundId}' AS \"refundRef\"", [orderId, returnRef]);
    const approvedMinor = approval === "the same" ? first.paid : second.paid;
    const value = { returnRequestId: returnRef, refundId: refundRef, amountMinor: first.paid, approvedMinor };
    expect(await admin.link(returnRef.toUpperCase(), refundRef)).toEqual({ ok: true, value });
    expect(await admin.link(returnRef, refundRef)).toEqual({ ok: true, value, replayed: true });
    expect((await env.owner.query("SELECT body AS note FROM public.commerce_order_notes WHERE order_id=$1", [orderId])).rows).toEqual([{
      note: `Refund ${refundRef} of ${first.paid} minor units confirmed as the payment for return ${returnRef}`
        + (approval === "the same" ? "" : ` · approved ${second.paid} minor units`) }]);
    expect(await admin.inspect(returnRef)).toMatchObject({ ok: true, value: { review: { decision: "settled" } } });
    expect(await admin.queue(orderId)).toMatchObject({ ok: true, value: { items: expect.not.arrayContaining([expect.objectContaining({ reference })]) } });
    // The buyer hears of a return refund only when it equals the approval.
    expect(await confirmedRefund(env.runtime, orderId, notice)).toBe(approval === "the same");
  });

  it("uses the same single-rate VAT cents from the discounted bundle quote through invoice and reversal", async () => {
    const env = getEnv(), fixture = await bundleFixture(env, "XTS");
    const sku = await fixture.component();
    const code = await fixture.offer({ [sku]: 2 }, 7799);
    const basket = await fixture.purchase([{ lineKey: "pair", quantity: 1, mode: "one_time", bundle: { code } }], 5);
    const { orderId, quote } = await basket.submitQuoted(2000);
    expect(quote).toMatchObject({ vatAllocation: "effective_lines_v1", totalGross: { amountMinor: 7794 },
      netTotal: { amountMinor: 6496 }, taxTotal: { amountMinor: 1298 } });
    const payment = await capture(orderId, new Date().toISOString(), 7794, "XTS");
    expect((await env.runtime.query(`SELECT line_amount_minor::int AS paid, promotion_discount_allocated_minor::int AS discount
      FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal`, [orderId])).rows)
      .toEqual([{ paid: 3897, discount: 3 }, { paid: 3897, discount: 2 }]);
    const store = createPostgresInvoiceStore(env.runtime, { localDocumentTaxMode: "captured_inclusive_vat" });
    const invoice = await store.requestLocalDocument({ orderId, requestKey: `document:${orderId}`, providerRef: "captured-demo" });
    if (invoice.kind !== "requested") throw new Error("expected a local invoice");
    expect((await env.runtime.query("SELECT metadata FROM public.accounting_documents WHERE id=$1", [invoice.documentId])).rows[0].metadata)
      .toMatchObject({ totalNetMinor: quote.netTotal.amountMinor, totalTaxMinor: quote.taxTotal.amountMinor });
    const { command, port, evidence } = harness(env, orderId);
    const all = command();
    expect(await port.request(all)).toMatchObject({ status: "pending", amountMinor: 7794 });
    await payment.refund("refunded", 7794, "1");
    const result = await port.reconcile(evidence(all, 1));
    expect(result.correction?.positions).toEqual([1, 2].map(ordinal => ({ originalPositionRef: `line:${ordinal}`,
      netDeltaMinor: -3248, taxDeltaMinor: -649, feeDeltaMinor: 0 })));
  });
}

/** The store's refund commands in a new process with its own memory and connections. The worker passes over the tax twice, then
 * the commands run. The card and tax providers keep running here, so they remember what they did. */
export async function restartedHost(db: Pick<Pool, "options">, commands: Parameters<ReturnType<typeof composeOrderRefunds>["refund"]>[0][],
  card?: Pick<NonNullable<Parameters<typeof composeOrderRefunds>[1]>["adapter"], "capabilities" | "createRefund">,
  tax?: Parameters<typeof createTaxPosting>[0]["taxLifecycle"]) {
  const providers: Record<string, ((input: never) => Promise<unknown>) | undefined> = {
    "/refund": card?.createRefund?.bind(card), "/reverse": tax?.taxAdapter.reverse.bind(tax.taxAdapter), "/commit": tax?.taxAdapter.commit.bind(tax.taxAdapter) };
  const server = createServer((request, response) => void (async () => {
    let body = "";
    for await (const part of request) body += String(part);
    return JSON.stringify(await providers[request.url!]!(JSON.parse(body) as never));
  })().then(answer => response.end(answer), () => response.writeHead(500).end())).listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = (file: string) => JSON.stringify(new URL(`../../examples/neutral-store/host/${file}.ts`, import.meta.url).href);
  const run = promisify(execFile)(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { composeOrderRefunds } from ${host("order-refund")};
import { createTaxPosting } from ${host("tax-transactions")};
const { database, origin, card, tax, commands } = JSON.parse(readFileSync(0, "utf8")), pool = new Pool(database), none = () => {};
const ask = path => async input => {
  const response = await fetch(origin + path, { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error("no answer from the provider");
  return response.json();
};
const posting = tax && createTaxPosting({ pool, includeSubscriptions: true, taxLifecycle: { offline: false, marketPack: tax.marketPack,
  getCommitted: none, getPostingSnapshot: none, hydratePostingSnapshot: none, hydrateCommittedOriginal: none, reserveReverse: none,
  reserveCommit: none, recordCommitted: none, taxAdapter: { capabilities: () => tax.capabilities, reverse: ask("/reverse"), commit: ask("/commit") } } });
const refunds = composeOrderRefunds(pool, card && { provider: card.providerKind, mode: "test", adapter: { capabilities: card, createRefund: ask("/refund") } }, posting);
const blocked = async () => (await refunds.preview({ orderId: commands[0].orderId })).value.blocked;
try {
  const found = await blocked(), passes = [], answers = [];
  if (posting) passes.push(await posting.postUnposted(), await posting.postUnposted());
  for (const command of commands) answers.push(await refunds.refund(command));
  process.stdout.write(JSON.stringify({ found, passes, answers, left: await blocked() }));
} finally { await pool.end(); }`], { timeout: 30_000 });
  run.child.stdin!.end(JSON.stringify({ database: { connectionString: db.options.connectionString, options: db.options.options },
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, card: card?.capabilities, commands,
    tax: tax && { marketPack: tax.marketPack, capabilities: tax.taxAdapter.capabilities() } }));
  try { return JSON.parse((await run).stdout) as { found: string | null; passes: unknown[]; answers: unknown[]; left: string | null }; }
  finally { server.closeAllConnections(); server.close(); }
}

/** A paid US order over an in-memory card and tax provider. The tax reference decides whether a repeat has a second effect. */
async function taxedPurchase(env: UsMixedInstallation, options: { quantity?: number; plain?: boolean; live?: boolean }, work: (shop: {
  orderId: string; total: number; sends: string[]; provider: { early: boolean; onSend?: (amount: number) => Promise<void> };
  tax: { /** Whether the provider takes the sale. */ sale: "refused" | "ok"; reply: "ok" | "lost" | "refused" | "down"; /** Each reversal waits for this before it is applied. */ hold?: Promise<void>; calls: TaxReverseRequestV1[]; reversed: Map<string, string> };
  refunds: ReturnType<typeof composeOrderRefunds>; /** The same store without its tax connection. */ untaxed: ReturnType<typeof composeOrderRefunds>; posting: ReturnType<typeof createTaxPosting>;
  /** The same tax connection in the background worker. */ worker: ReturnType<typeof createTaxPosting>;
  deliver: () => Promise<{ status: number }>; record: () => Promise<unknown>; sale: () => Promise<unknown>;
  /** The host starts again and repeats one refund command. */ restart: (command: Parameters<typeof restartedHost>[1][0]) => ReturnType<typeof restartedHost>;
  /** The direct request of a host that never states that it follows the tax. */ olderHost: (extra?: { taxFollows: true }) => Promise<unknown>;
  /** Receive an approved return of the first lines. */ received: (lines: number) => Promise<string>;
  /** One unit refunded in the provider's dashboard: its signed event, then the reviewed procedure. A repeat uses the same command. */
  dashboard: (sourceOrdinal: number, amountMinor: number) => Promise<unknown>;
  /** Receive a full return, then give its "Request remaining order refund" action. */
  receivedReturn: (mode: "live" | "test") => Promise<(taxPosting?: ReturnType<typeof createTaxPosting>) => Promise<unknown>>;
}) => Promise<void>) {
  const provider = stripePaymentCapabilities.providerKind;
  const sends: string[] = [], state: Parameters<typeof work>[0]["provider"] = { early: false }, tax: Parameters<typeof work>[0]["tax"] = { sale: "refused", reply: "ok", calls: [], reversed: new Map() };
  let refunded = 0, event = randomUUID();
  const adapter = {
    capabilities: { ...stripePaymentCapabilities, supportedCurrencies: ["USD"], refundCreate: "supported" as const },
    async createRefund({ providerIdempotencyKey, money }: PaymentRefundCreateRequest) {
      sends.push(providerIdempotencyKey);
      await state.onSend?.(money.amountMinor);
      refunded += money.amountMinor;
      event = randomUUID();
      if (state.early) expect(await deliver()).toMatchObject({ status: 200 });
      return { kind: "accepted", status: "succeeded", providerRefundRef: "re_" + providerIdempotencyKey, money } as const;
    },
  };
  const wired: { posting?: ReturnType<typeof createTaxPosting> } = {};
  const order = await scopedRefundFixture(env, options, (received, control) => composeWebhookWithTaxLifecycle(env.runtime,
    { refund: input => wired.posting!.refund(input), correct: id => wired.posting!.correct(id) },
    (inner, port) => settleRefundWebhook(env.runtime as Pool, adapter, inner, port, db => createPostgresPaymentWebhookControlPort(db, truth)))(received, control));
  const { orderId, clientId, paymentScope, total, posted } = order;
  const deliver = () => order.refund({ providerEventId: event }, refunded);
  const taxLifecycle = {
    offline: false, marketPack: { taxCodes: { standard: "txcd_99999999" } },
    getCommitted: () => undefined, getPostingSnapshot: () => undefined, hydratePostingSnapshot() {}, hydrateCommittedOriginal() {}, reserveReverse() {}, reserveCommit() {}, recordCommitted() {},
    taxAdapter: {
      async commit({ transactionRef }: { transactionRef: string }) {
        if (tax.sale !== "ok" || !transactionRef.includes(orderId)) return { kind: "refused", code: "tax_invalid_input", field: "/", remedy: "fixture" };
        return { kind: "committed", providerTransactionRef: "sale_" + orderId, positions: [...posted.lines, posted.shipping!].map(({ originalPositionRef }, i) =>
          ({ originalPositionRef, postedPositionRef: "posted_" + i })) };
      },
      capabilities: () => ({ scope: posted.scope, posting: "provider", reversals: ["full", "lines"], recovery: ["commit", "reverse"] }),
      async reverse(request: TaxReverseRequestV1) {
        tax.calls.push(taxReverseRequestV1Schema.parse(request));
        await tax.hold;
        if (tax.reply === "down") return { kind: "unavailable", code: "tax_adapter_unavailable", effect: "unknown" };
        if (!tax.reversed.has(request.reversalRef)) {
          if (request.intent === "recover") return { kind: "unavailable", code: "tax_coverage_evidence_unavailable", effect: "unknown" };
          if (tax.reply === "refused") return { kind: "refused", code: "tax_invalid_input", field: "/", remedy: "fixture" };
          tax.reversed.set(request.reversalRef, "rev_" + tax.reversed.size);
        }
        if (tax.reply === "lost") throw new Error("lost_provider_reply");
        return { kind: "reversed", providerReversalRef: tax.reversed.get(request.reversalRef)!, positions: request.positions };
      },
    },
  } as unknown as Parameters<typeof createTaxPosting>[0]["taxLifecycle"];
  let outside: ReturnType<typeof order.link> | undefined;
  const compose = () => createTaxPosting({ pool: env.runtime as Parameters<typeof createTaxPosting>[0]["pool"], taxLifecycle, includeSubscriptions: true });
  const posting = wired.posting = compose();
  await work({ orderId, total, sends, provider: state, tax, deliver, posting, worker: compose(),
    restart: command => restartedHost(env.runtime as Pool, [command], adapter, taxLifecycle),
    olderHost: async extra => createPostgresOrderRefunds({ db: env.runtime, adapter }).request({ orderId, idempotencyKey: randomUUID(), target: { kind: "remaining" }, ...extra }),
    async received(lines) {
      const { returnRef, receive } = await approvedReturn(env, orderId, clientId, lines);
      await receive();
      return returnRef;
    },
    async dashboard(sourceOrdinal, amountMinor) {
      outside ??= order.link(sourceOrdinal);
      expect(await order.refund(outside, amountMinor)).toMatchObject({ status: 200 });
      return reconcileStripeOrderRefund({ db: env.runtime, command: outside, taxLifecycle });
    },
    async receivedReturn(mode) {
      const { returnRef, receive } = await approvedReturn(env, orderId, clientId);
      await receive();
      const { accountRef, installationRef } = paymentScope;
      return async taxPosting => composeReturnRefunds(env.runtime, { provider, mode, adapter: { ...adapter, accountScope: { mode, accountRef } } },
        { pool: env.owner, scope: { installation: installationRef, provider, account: accountRef, mode } }, taxPosting).issueReturnRefund?.({ returnRef });
    },
    refunds: composeOrderRefunds(env.runtime as Parameters<typeof composeOrderRefunds>[0], { provider, mode: "test", adapter }, posting),
    untaxed: composeOrderRefunds(env.runtime as Parameters<typeof composeOrderRefunds>[0], { provider, mode: "test", adapter }),
    sale: async () => (await env.runtime.query("SELECT public.tax_transaction_read($1) AS sale", [orderId])).rows[0].sale,
    async record() {
      if (!options.plain) return recordPostedPositions(env, orderId);
      return env.runtime.query("SELECT public.tax_transaction_commit(id,'sale_'||id,now(),tax_calculation_id) FROM public.commerce_orders WHERE id=$1", [orderId]);
    } });
}

async function recordPostedPositions(env: UsMixedInstallation, orderId: string) {
  const { rows: [order] } = await env.runtime.query(
    "SELECT tax_calculation_id,metadata#>'{quoteSnapshot,quote,context,taxPostingSnapshot}' AS posting FROM public.commerce_orders WHERE id=$1",
    [orderId]);
  const { lines, shipping, scope } = order.posting;
  const positions = [...lines, shipping].map(({ originalPositionRef }, i) => ({ originalPositionRef, postedPositionRef: "posted_" + i }));
  const commit = (mapping: unknown) => env.runtime.query(
    "SELECT public.tax_transaction_commit_positions($1,$2,now(),$3,$4)", [orderId, "sale_" + orderId, order.tax_calculation_id, JSON.stringify(mapping)]);
  await commit(positions);
  return { lines, shipping, scope, positions, commit };
}

async function verifyScopedRefundTax(env: UsMixedInstallation, orderId: string,
  commands: (OrderRefundCommand & { providerEventId: string })[]) {
  const { lines, shipping, scope, positions, commit } = await recordPostedPositions(env, orderId);
  await expect(commit(positions.slice(1))).rejects.toThrow("tax_transaction_conflict");

  const calls: TaxReverseRequestV1[] = [];
  const sent = new Map<string, string>();
  const reverse = (index: number) => reconcileStripeOrderRefund({
    db: env.runtime, command: commands[index]!,
    taxLifecycle: {
      marketPack: { taxCodes: { standard: "txcd_99999999" } },
      reserveReverse(request, original) {
        expect(original.refundedMinor).toBe(request.fromMinor);
        expect(original.units.map(unit => unit.postedPositionRef)).toEqual(positions.map(p => p.postedPositionRef));
        expect(original.units.reduce((sum, u) => sum + u.remainingNetMinor + u.remainingTaxMinor, 0)).toBe(6972 - request.fromMinor);
      },
      taxAdapter: {
        capabilities: () => ({ scope, posting: "provider", reversals: ["lines"], recovery: ["reverse"] }),
        async reverse(request) {
          calls.push(request);
          if (request.intent === "apply") {
            expect(sent.has(request.reversalRef)).toBe(false);
            sent.set(request.reversalRef, "rev_" + index);
            if (index === 0) throw new Error("lost_provider_reply");
          }
          return { kind: "reversed", providerReversalRef: sent.get(request.reversalRef)!, positions: request.positions };
        },
      },
    },
  });
  const state = async () => (await env.runtime.query("SELECT public.tax_transaction_read($1) AS sale", [orderId])).rows[0].sale;
  await expect(reverse(1)).rejects.toThrow("tax_transaction_refund_out_of_order");
  await expect(reverse(0)).rejects.toThrow("lost_provider_reply");
  await expect(env.runtime.query("SELECT public.tax_transaction_refund_increment($1,$2,$3,NULL)",
    [orderId, calls[0]!.reversalRef, "a".repeat(64)])).rejects.toThrow("tax_transaction_conflict");
  await expect(reverse(1)).rejects.toThrow("tax_transaction_refund_out_of_order");
  const first = await reverse(0);
  expect(calls[1]).toEqual({ ...calls[0], intent: "recover" });
  expect((await reverse(0)).id).toBe(first.id);
  await reverse(1);
  expect(await state()).toMatchObject({ status: "committed", providerReversalRef: null });
  await reverse(2);
  await reverse(2);
  await reverse(0);
  expect(await state()).toMatchObject({ status: "reversed", providerReversalRef: "rev_2" });
  expect(sent.size).toBe(3);
  expect(calls.map(r => [r.intent, r.mode, r.fromMinor, r.toMinor])).toEqual([
    ["apply", "lines", 0, 537], ["recover", "lines", 0, 537], ["apply", "lines", 537, 1073], ["apply", "lines", 1073, 6972],
  ]);
  expect(calls[3]!.positions).toMatchObject([
    { originalPositionRef: lines[0].originalPositionRef, netDeltaMinor: -5000, taxDeltaMinor: -363 },
    { originalPositionRef: shipping.originalPositionRef, netDeltaMinor: -500, taxDeltaMinor: -36 },
  ]);
}
