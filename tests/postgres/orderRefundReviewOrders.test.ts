import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { providerPayment } from "./checkoutOrderRefunds.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

// payment_order_refund_review_orders() must return exactly the orders the operator
// queue selected by evaluating payment_order_refund_balance for every order.
let env: LifecycleInstallation;
const at = "2026-08-01T10:00:00.000Z";

beforeAll(async () => { env = await lifecycleInstallation("qualified-v2"); }, postgresSetupTimeoutMs);
afterAll(() => env?.close(), postgresTeardownTimeoutMs);

async function unpaid() {
  const { rows: [row] } = await env.owner.query(`WITH inserted AS (
    INSERT INTO public.commerce_orders(status,currency_code,total_amount_minor) VALUES('pending_payment','XXX',190) RETURNING id)
    INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT id,1,1,190,190 FROM inserted RETURNING order_id AS id`);
  return row.id as string;
}

async function paid() {
  const orderId = await unpaid();
  const payment = await providerPayment(env, orderId, at);
  return { orderId, payment };
}

async function balance(orderId: string) {
  return (await env.runtime.query("SELECT public.payment_order_refund_balance($1) AS balance", [orderId])).rows[0].balance;
}

// Copy the captured provider evidence with one changed field set, as a signed or unsigned ingress row.
async function evidence(intentId: string, changes: Record<string, unknown>) {
  const { rows: [row] } = await env.owner.query(`INSERT INTO public.payment_provider_attempt_evidence
    SELECT (jsonb_populate_record(NULL::public.payment_provider_attempt_evidence, to_jsonb(e) || $2::jsonb)).*
    FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=$1 AND e.event_type='payment.succeeded'
    RETURNING id`, [intentId, { id: randomUUID(), provider_event_id: `evt:${randomUUID()}`, ...changes }]);
  return row.id as string;
}

it("returns exactly the orders whose refund balance needs payment review, without evaluating plain orders", async () => {
  const plainPaid = await paid(), plainUnpaid = await unpaid();
  const plain = [plainPaid.orderId, plainUnpaid];
  for (let index = 0; index < 8; index++) plain.push(await unpaid());

  const refunded = await paid();
  await env.owner.query("UPDATE public.commerce_orders SET status='refunded',refunded_at=now() WHERE id=$1", [refunded.orderId]);

  // A held group without a settled intent: the balance cannot compute remaining positions.
  const held = { orderId: await unpaid() };
  await env.owner.query(`INSERT INTO public.subscription_purchase_groups(order_id,cadence_days,source_ordinals,status)
    VALUES($1,28,'{1}','refund_required')`, [held.orderId]);

  const pending = await paid(), uncertain = await paid();
  for (const [{ payment }, status] of [[pending, "pending"], [uncertain, "unknown"]] as const) {
    await env.owner.query(`INSERT INTO public.payment_order_refund_requests(intent_id,idempotency_key,target,status,from_minor,amount_minor,positions)
      VALUES($1,$2,'{"kind":"remaining"}',$3,0,50,'[]')`, [payment.intentId, `request:${randomUUID()}`, status]);
  }

  const providerState = await paid();
  await env.owner.query("UPDATE public.payment_provider_states SET status='partially_refunded' WHERE id=$1", [providerState.payment.intentId]);

  const signed = await paid();
  await evidence(signed.payment.intentId, { event_type: "payment.refunded", signature_verified: true });

  const observed = await paid();
  const source = await evidence(observed.payment.intentId, { event_type: "payment.refunded", signature_verified: false });
  await env.owner.query(`INSERT INTO public.payment_refund_evidence(source_evidence_id,payment_intent_id,payment_attempt_id,
    provider_reference,operation_id,observation_kind,amount_minor,currency,status)
    VALUES($1,$2,$3,'fixture',$4,'event-delta',50,'XXX','ignored')`, [source, observed.payment.intentId, observed.payment.attempt, `op:${source}`]);

  const partial = await paid();
  await partial.payment.refund("partially_refunded", 50, "partial");
  const disputed = await paid();
  await disputed.payment.dispute();

  // Every trigger yields a balance; only payment review reaches the queue.
  expect(await balance(pending.orderId)).toMatchObject({ status: "payment_pending" });
  for (const { orderId } of [refunded, held, uncertain, providerState, signed, observed, disputed]) {
    expect(await balance(orderId)).toMatchObject({ status: "payment_review" });
  }
  expect(await balance(partial.orderId)).not.toBeNull();
  for (const orderId of plain) expect(await balance(orderId)).toBeNull();

  const reviewed = async () => (await env.runtime.query(
    "SELECT order_id FROM public.payment_order_refund_review_orders() ORDER BY order_id")).rows.map(row => row.order_id);
  const scanned = (await env.runtime.query(`SELECT id FROM public.commerce_orders
    WHERE public.payment_order_refund_balance(id)->>'status'='payment_review' ORDER BY id`)).rows.map(row => row.id);
  expect(scanned).toEqual(expect.arrayContaining([refunded, held, uncertain, providerState, signed, observed, disputed].map(row => row.orderId)));
  expect(await reviewed()).toEqual(scanned);
  for (const orderId of [...plain, pending.orderId]) expect(scanned).not.toContain(orderId);

  // Function-call statistics for the current transaction count balance evaluations exactly.
  const candidates = [refunded, held, pending, uncertain, providerState, signed, observed, partial, disputed].length;
  const db = await env.owner.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL track_functions='pl'");
    const { rows: [{ orders }] } = await db.query("SELECT count(*)::int AS orders FROM public.commerce_orders");
    await db.query("SELECT order_id FROM public.payment_order_refund_review_orders()");
    const { rows: [{ calls }] } = await db.query(
      "SELECT pg_stat_get_xact_function_calls('public.payment_order_refund_balance(uuid)'::regprocedure)::int AS calls");
    expect(orders).toBeGreaterThanOrEqual(candidates + plain.length);
    expect(calls).toBe(candidates);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}, postgresSetupTimeoutMs);
