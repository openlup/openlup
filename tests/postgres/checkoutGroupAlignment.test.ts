import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresDeliveryAlignmentPort } from "@openlup/platform/fulfillment";
import { activateNativePurchaseGroups } from "@openlup/platform/subscriptions";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { paidGroupOrder } from "./checkoutGroupFixture.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

let env: LifecycleInstallation;
beforeAll(async () => {
  env = await lifecycleInstallation("qualified-admin");
  await env.owner.query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')");
  await env.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('group-port','3pl',true)");
}, postgresSetupTimeoutMs);
afterAll(async () => env?.close(), postgresTeardownTimeoutMs);

const later = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
const dates = async (order: string) => (await env.owner.query<{ next_cycle_at: Date }>(
  `SELECT s.next_cycle_at FROM public.subscription_purchase_groups g
    JOIN public.subscriptions s ON s.id=g.subscription_id WHERE g.order_id=$1 ORDER BY g.cadence_days`, [order]
)).rows.map(row => row.next_cycle_at);
const cases = async (order: string) => (await env.owner.query(
  `SELECT c.* FROM public.subscription_delivery_alignment_cases c JOIN public.subscriptions s ON s.id=c.subscription_id
    WHERE predecessor_order_id=$1 ORDER BY s.cadence_days,c.id`, [order]
)).rows;
const admit = async (subscription: string, due: Date) => (await env.runtime.query(
  "SELECT public.subscription_delivery_alignment_admit_renewal($1,$2,$2) AS result", [subscription, due]
)).rows[0].result;
const arrive = (shipment: string, at: Date) => createPostgresDeliveryAlignmentPort(env.runtime).recordArrival({
  requestKey: `arrival-${shipment}`, parcelRef: shipment, deliveredAt: at.toISOString(), evidenceRef: `evidence:${shipment}`,
});
async function parcel(order: string, replaces?: string) {
  const id = randomUUID();
  await env.owner.query(`INSERT INTO public.fulfillment_shipments
    (id,order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
    VALUES($1,$2,'group-port','3pl',$3,$4,$5,$6)`, [id, order, randomUUID(), replaces ? 1 : 0, replaces, replaces ? "lost" : null]);
  return id;
}

async function activate(input: Awaited<ReturnType<typeof paidGroupOrder>>) {
  const { groups } = await activateNativePurchaseGroups(env.runtime, input);
  const ids = [28, 56].map(days => groups.find(group => group.cadenceDays === days)?.subscriptionId);
  const [short, long] = ids;
  if (!short || !long) throw new Error("Both groups must activate");
  const order = input.orderId;
  const [first, second] = await dates(order);
  expect(second).toEqual(later(first!, 28));
  return { order, short, long, first: first!, second: second! };
}

it("protects the shared parcel once per subscription and aligns the actual replacement using each cadence", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const original = await parcel(order);
  expect(await Promise.all([admit(short, first), admit(long, second)])).toMatchObject([
    { allowed: false, state: "protected" }, { allowed: false, state: "protected" },
  ]);
  expect(await cases(order)).toMatchObject([short, long].map(subscription_id => ({
    shipment_id: original, subscription_id, predecessor_cycle_number: 0, state: "protected",
  })));
  const substitute = await parcel(order, original);
  await arrive(original, later(second, 1));
  expect(await dates(order)).toEqual([first, second]);
  expect(await admit(long, second)).toMatchObject({ allowed: false, state: "protected" });
  const delivered = later(second, 3);
  const promised = later(delivered, 75);
  await env.owner.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [long, promised]);
  await arrive(substitute, delivered);
  const expected = [later(delivered, 28), promised];
  expect(await dates(order)).toEqual(expected);
  const settled = await cases(order);
  expect(settled).toMatchObject(expected.map(aligned_next_cycle_at => ({ state: "aligned", aligned_next_cycle_at })));
  expect(await arrive(substitute, delivered)).toEqual({ replayed: true, disposition: "aligned", nextCycleAt: null });
  expect(await cases(order)).toEqual(settled);
  expect(await dates(order)).toEqual(expected);
  expect(await admit(long, promised)).toMatchObject({ allowed: true, reason: "predecessor_delivered" });
});

it("keeps missing-shipment protection and cycle-insert refusals for both paid children", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  for (const [id, due] of [[short, first], [long, second]] as const) {
    expect(await admit(id, due)).toMatchObject({ allowed: false, state: "manual_review" });
    await expect(env.runtime.query("INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status) VALUES($1,$2,'payment_pending')",
      [id, due])).rejects.toThrow("subscription_delivery_alignment_protected");
  }
  expect(await cases(order)).toMatchObject([short, long].map(subscription_id => ({
    subscription_id, shipment_id: null, evidence_kind: "missing_fulfillment", state: "manual_review",
  })));
});

it("reconciles an arrival recorded before activation repair without requiring another webhook", async () => {
  const input = await paidGroupOrder(env);
  const shipment = await parcel(input.orderId);
  const delivered = later(new Date(input.facts.unattendedChargeAuthorizedAt), 65);
  const delivery = await env.owner.connect();
  try {
    await delivery.query("BEGIN");
    await delivery.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipment]);
    const interrupted = await activateNativePurchaseGroups(env.runtime, input);
    expect(interrupted.groups).toMatchObject([{ status: "pending", failureCode: "55P03" }, { status: "pending", failureCode: "55P03" }]);
    expect(await dates(input.orderId)).toEqual([]);
  } finally { await delivery.query("ROLLBACK"); delivery.release(); }
  await arrive(shipment, delivered);
  await activateNativePurchaseGroups(env.runtime, input);
  await activateNativePurchaseGroups(env.runtime, input);
  const expected = [later(delivered, 28), later(delivered, 56)];
  expect(await dates(input.orderId)).toEqual(expected);
  const receipts = await env.owner.query(`SELECT (e.payload->>'nextCycleAt')::timestamptz AS due
    FROM public.subscription_events e JOIN public.subscription_purchase_groups g ON g.subscription_id=e.subscription_id
    WHERE g.order_id=$1 AND e.event_type='subscription.activated' ORDER BY g.cadence_days`, [input.orderId]);
  expect(receipts.rows.map(row => row.due)).toEqual(expected);
});

it("isolates dunning when an exception protects both groups", async () => {
  const { order, short, first, second } = await activate(await paidGroupOrder(env));
  const shipment = await parcel(order);
  await env.runtime.query(`INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key)
    VALUES($1,'fulfillment_exception','active',$2)`, [order, randomUUID()]);
  expect(await cases(order)).toMatchObject([{ state: "protected" }, { state: "protected" }]);
  await env.owner.query(`INSERT INTO public.subscription_dunning_cases(subscription_id,cycle_id,client_id,idempotency_key)
    SELECT s.id,g.cycle_id,s.client_id,$2 FROM public.subscription_purchase_groups g
    JOIN public.subscriptions s ON s.id=g.subscription_id WHERE s.id=$1`, [short, randomUUID()]);
  const at = later(second, 1);
  await arrive(shipment, at);
  expect(await dates(order)).toEqual([first, later(at, 56)]);
  expect(await cases(order)).toMatchObject([{ state: "manual_review", manual_review_reason: "open_dunning" }, { state: "aligned" }]);
});

it("aligns a late first arrival without a preflight and keeps a later renewal delay local", async () => {
  const { order, long, second } = await activate(await paidGroupOrder(env));
  const at = later(second, 2);
  await arrive(await parcel(order), at);
  expect(await dates(order)).toEqual([later(at, 28), later(at, 56)]);
  const due = later(at, 56), next = later(due, 56);
  expect(await admit(long, due)).toMatchObject({ allowed: true });
  const renewal = randomUUID(), operation = randomUUID(), cycle = randomUUID();
  const tx = await env.owner.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(`INSERT INTO public.subscription_renewal_operations(id,subscription_id,scheduled_at,cycle_number,identity_key,
      operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,terminal_outcome,terminal_at)
      VALUES($1,$2,$3,1,public.subscription_renewal_identity($2,$3),repeat('a',64),'{}','succeeded',$4,'fixture',
        now(),now()+interval '1 hour','succeeded',now())`, [operation, long, due, randomUUID()]);
    await tx.query(`INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint)
      VALUES($1,$2,$3,'paid',$4,repeat('a',64))`, [cycle, long, due, operation]);
    await tx.query(`INSERT INTO public.commerce_orders(id,client_id,subscription_cycle_id,status,currency_code,total_amount_minor)
      SELECT $1,client_id,$2,'paid','XXX',4400 FROM public.subscriptions WHERE id=$3`, [renewal, cycle, long]);
    await tx.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,1,4400,4400)", [renewal]);
    await tx.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [long, next]);
    await tx.query("COMMIT");
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
  const shipment = await parcel(renewal);
  expect(await admit(long, next)).toMatchObject({ allowed: false, state: "protected" });
  const late = later(next, 5);
  expect(await arrive(shipment, late)).toMatchObject({ disposition: "aligned", nextCycleAt: later(late, 56).toISOString() });
  expect(await cases(renewal)).toMatchObject([{ subscription_id: long, predecessor_cycle_number: 1, state: "aligned" }]);
  expect(await dates(order)).toEqual([later(at, 28), later(late, 56)]);
});

it("ranks manual_review above an earlier protected case on a shared multi-group parcel", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const shipment = await parcel(order);
  expect(await admit(long, second)).toMatchObject({ allowed: false, state: "protected" });
  expect(await admit(short, first)).toMatchObject({ allowed: false, state: "protected" });
  await env.owner.query(`UPDATE public.subscription_delivery_alignment_cases
    SET state='manual_review', manual_review_reason='open_dunning'
    WHERE predecessor_order_id=$1 AND subscription_id=$2`, [order, short]);
  expect(await cases(order)).toMatchObject([
    { subscription_id: short, state: "manual_review" },
    { subscription_id: long, state: "protected" },
  ]);
  expect(await createPostgresDeliveryAlignmentPort(env.runtime).read(shipment)).toEqual({
    disposition: "manual_review",
    nextCycleAt: null,
  });
});
