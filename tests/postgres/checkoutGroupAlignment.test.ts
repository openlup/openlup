import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresDeliveryAlignmentPort } from "@openlup/platform/fulfillment";
import { activateNativePurchaseGroups } from "@openlup/platform/subscriptions";
import { composePortalCapabilities } from "../../examples/neutral-store/host/e4-composition.ts";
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

it("serializes a child confirmation before carrier arrival can lock its uncovered replacement", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const original = await parcel(order);
  const anchor = (await env.owner.query(`SELECT c.subscription_id FROM public.commerce_orders o
    JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id WHERE o.id=$1`, [order])).rows[0].subscription_id;
  expect([short, long]).toContain(anchor);
  const child = anchor === short ? long : short;
  expect(await admit(child, child === short ? first : second)).toMatchObject({ allowed: false, state: "protected" });
  const held = (await cases(order)).find(row => row.subscription_id === child);
  const replacement = await parcel(order, original);
  expect((await cases(order)).some(row => row.shipment_id === replacement)).toBe(false);

  const gate = await env.owner.connect(), operator = await env.owner.connect(), carrier = await env.runtime.connect();
  const confirm = () => operator.query("SELECT public.subscription_delivery_alignment_confirm_replacement($1,'received') AS answer", [held.id]);
  const delivered = later(second, 1);
  try {
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM public.subscription_delivery_alignment_cases WHERE id=$1 FOR UPDATE", [held.id]);
    const pid = async (client: typeof gate) => (await client.query("SELECT pg_backend_pid() AS id")).rows[0].id;
    const wait = (id: number, blocker: number) => expect.poll(async () => (await gate.query(
      "SELECT $2=ANY(pg_blocking_pids($1)) AS waiting", [id, blocker])).rows[0].waiting).toBe(true);
    const operatorId = await pid(operator), carrierId = await pid(carrier), gateId = await pid(gate);
    const confirmation = confirm();
    await wait(operatorId, gateId);
    const arrival = createPostgresDeliveryAlignmentPort(carrier).recordArrival({
      requestKey: `arrival-${replacement}`, parcelRef: replacement, deliveredAt: delivered.toISOString(), evidenceRef: `evidence:${replacement}`,
    });
    const results = Promise.all([confirmation, arrival]);
    await wait(carrierId, operatorId);
    await gate.query("COMMIT");
    const [receipt] = await results;
    expect(receipt.rows[0].answer).toMatchObject({ confirmed: true, state: "aligned" });
    const settled = await dates(order);
    expect((await confirm()).rows[0].answer).toEqual(receipt.rows[0].answer);
    expect(await arrive(replacement, delivered)).toMatchObject({ replayed: true });
    expect(await dates(order)).toEqual(settled);
    expect((await cases(order)).find(row => row.shipment_id === replacement && row.subscription_id === child))
      .toMatchObject({ state: "aligned" });
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    operator.release();
    carrier.release();
  }
});

it("keeps dates private when a shared exchange arrives after both groups aligned", async () => {
  const { order, second } = await activate(await paidGroupOrder(env));
  const original = await parcel(order);
  const firstArrival = later(second, 1);
  await arrive(original, firstArrival);
  expect(await dates(order)).toEqual([later(firstArrival, 28), later(firstArrival, 56)]);
  const exchange = await parcel(order, original);
  const delivered = later(firstArrival, 5);
  expect(await arrive(exchange, delivered)).toMatchObject({ disposition: "aligned", nextCycleAt: null });
  expect(await dates(order)).toEqual([later(delivered, 28), later(delivered, 56)]);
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

it("settles both unsent-order holds from the first parcel's arrival, each by its own cadence", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  for (const [id, due] of [[short, first], [long, second]] as const) expect(await admit(id, due)).toMatchObject({ allowed: false, state: "manual_review" });
  const delivered = later(second, 3);
  await arrive(await parcel(order), delivered);
  const expected = [later(delivered, 28), later(delivered, 56)];
  expect(await dates(order)).toEqual(expected);
  expect(await cases(order)).toMatchObject(expected.map(aligned_next_cycle_at => ({ shipment_id: null, state: "aligned", aligned_next_cycle_at })));
  expect(await admit(short, first)).toMatchObject({ allowed: false, reason: "stale_next_cycle_at" });
  expect(await admit(short, expected[0]!)).toMatchObject({ allowed: true });
});

it("lets only the service role release a hold for an order without a parcel, one subscription at a time", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  for (const [id, due] of [[short, first], [long, second]] as const) await admit(id, due);
  const [held] = await cases(order);
  const sql = "SELECT public.subscription_delivery_alignment_resolve_case($1,'operator_confirmed','the order cannot be sent') AS result";
  await expect(env.actor(randomUUID(), db => db.query(sql, [held.id]))).rejects.toMatchObject({ code: "42501" });
  expect((await env.runtime.query(sql, [held.id])).rows[0].result).toMatchObject({ state: "released", resolved: true });
  expect(await admit(short, first)).toMatchObject({ allowed: true, state: "released" });
  expect(await admit(long, second)).toMatchObject({ allowed: false, state: "manual_review" });
});

const operator = randomUUID();
/** The operator's release as the starter host binds it, with the command key of the request. */
const release = async (order: string, commandKey: string, { note = "the order cannot be sent", operatorRef = operator, pool = env.runtime } = {}) => {
  const action = composePortalCapabilities(pool, async () => true)["operator.releaseRenewalHold"]!;
  return await action({ orderRef: order, confirmed: true, locale: "en", note },
    { actor: { operatorRef }, commandKey } as unknown as Parameters<typeof action>[1]);
};
const refusal = (code: string) => ({ ok: false, code: `starter_renewal_hold_${code}` });
const answer = (released: number, replayed: boolean) => ({ ok: true, value: { released }, replayed });
const states = async (order: string) => (await cases(order)).map(row => row.state);
const deliveries = async (order: string) => (await env.owner.query(`SELECT
    (SELECT count(*)::int FROM public.fulfillment_shipments WHERE order_id=$1 AND delivered_at IS NOT NULL) AS parcels,
    (SELECT count(*)::int FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1 AND (delivered_at IS NOT NULL OR state='aligned')) AS cases`,
  [order])).rows[0];

it("keeps a repeated release to the renewal it released first", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const key = randomUUID();
  await admit(short, first);
  expect(await release(order, key)).toMatchObject(answer(1, false));
  expect(await admit(short, first)).toMatchObject({ allowed: true, state: "released" });
  expect(await admit(long, second)).toMatchObject({ allowed: false, state: "manual_review" });
  expect(await release(order, key)).toMatchObject(answer(1, true));
  expect(await states(order)).toEqual(["released", "manual_review"]);
  expect(await admit(long, second)).toMatchObject({ allowed: false });
  expect(await dates(order)).toEqual([first, second]);
  expect(await deliveries(order)).toEqual({ parcels: 0, cases: 0 });
});

it("lets a new decision release the later renewal, and an answered command that found nothing release nothing later", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const [one, two] = [randomUUID(), randomUUID()];
  await admit(short, first);
  expect(await release(order, one)).toMatchObject(answer(1, false));
  expect(await release(order, two)).toMatchObject(answer(0, true));
  await admit(long, second);
  expect(await release(order, two)).toMatchObject(answer(0, true));
  // The second answer is stored beside the first one, so the first key is still known.
  expect(await release(order, one)).toMatchObject(answer(1, true));
  expect(await states(order)).toEqual(["released", "manual_review"]);
  expect(await release(order, randomUUID())).toMatchObject(answer(1, false));
  expect(await admit(long, second)).toMatchObject({ allowed: true, state: "released" });
});

it("decides simultaneous releases once, with the same key and with two keys", async () => {
  for (const same of [true, false]) {
    const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
    for (const [id, due] of [[short, first], [long, second]] as const) await admit(id, due);
    const one = randomUUID(), answers = await Promise.all([release(order, one), release(order, same ? one : randomUUID())]);
    expect(answers.map(value => value.ok && value.replayed).sort()).toEqual([false, true]);
    expect(await states(order)).toEqual(["released", "released"]);
    expect(answers.map(value => value.ok && (value.value as { released: number }).released).sort()).toEqual(same ? [2, 2] : [0, 2]);
    expect(await deliveries(order)).toEqual({ parcels: 0, cases: 0 });
  }
});

it("does not spend an old release on the wait that a late delivery leaves", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const key = randomUUID();
  await admit(short, first);
  expect(await release(order, key)).toMatchObject(answer(1, false));
  // The goods are found after all and sent. The other subscription waits for them, with an unpaid renewal beside it.
  const shipment = await parcel(order);
  await admit(long, second);
  expect(await release(order, key)).toMatchObject(answer(1, true));
  await env.owner.query(`INSERT INTO public.subscription_dunning_cases(subscription_id,cycle_id,client_id,idempotency_key)
    SELECT s.id,g.cycle_id,s.client_id,$2 FROM public.subscription_purchase_groups g
    JOIN public.subscriptions s ON s.id=g.subscription_id WHERE s.id=$1`, [long, randomUUID()]);
  await arrive(shipment, later(second, 3));
  const waiting = await cases(order);
  expect(waiting.filter(row => row.subscription_id === long)).toMatchObject([{ state: "manual_review", manual_review_reason: "open_dunning" }]);
  const due = await dates(order);
  expect(await release(order, key)).toMatchObject(answer(1, true));
  expect(await cases(order)).toEqual(waiting);
  expect(await dates(order)).toEqual(due);
});

it("keeps an undelivered replacement protected from an old release and from a new one", async () => {
  const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
  const key = randomUUID();
  await admit(short, first);
  expect(await release(order, key)).toMatchObject(answer(1, false));
  const original = await parcel(order);
  await parcel(order, original);
  await arrive(original, later(second, 1));
  expect(await admit(long, second)).toMatchObject({ allowed: false, state: "protected" });
  const waiting = await cases(order), delivered = await deliveries(order);
  expect(await release(order, key)).toMatchObject(answer(1, true));
  expect(await release(order, randomUUID())).toMatchObject(refusal("parcel_undelivered"));
  expect(await cases(order)).toEqual(waiting);
  expect(await dates(order)).toEqual([first, second]);
  expect(await deliveries(order)).toEqual(delivered);
});

it("binds a key to its first success on one order, whoever repeats it", async () => {
  const [one, other] = [await activate(await paidGroupOrder(env)), await activate(await paidGroupOrder(env))];
  const key = randomUUID();
  // A refusal is not an answer to keep. The same key can still succeed.
  expect(await release(one.order, key)).toMatchObject(refusal("not_found"));
  await admit(one.short, one.first);
  expect(await release(one.order, key)).toMatchObject(answer(1, false));
  await admit(one.long, one.second);
  const recorded = await cases(one.order);
  expect(await release(one.order, key, { note: "another reason" })).toMatchObject(answer(1, true));
  expect(await release(one.order, key, { operatorRef: randomUUID() })).toMatchObject(answer(1, true));
  expect(await cases(one.order)).toEqual(recorded);
  await admit(other.short, other.first);
  expect(await release(other.order, key)).toMatchObject(answer(1, false));
  expect(await states(other.order)).toEqual(["released"]);
});

it("counts only the waits that it ended itself", async () => {
  for (const earlier of [false, true]) {
    const { order, short, long, first, second } = await activate(await paidGroupOrder(env));
    if (earlier) { await admit(short, first); expect(await release(order, randomUUID())).toMatchObject(answer(1, false)); }
    await admit(long, second);
    // Another connection ends the wait after this command read it.
    const pool = { connect: async () => {
      const db = await env.runtime.connect();
      return { release: () => db.release(), query: async (sql: string, values?: unknown[]) => {
        if (sql.includes("alignment_resolve_case")) await env.owner.query("UPDATE public.subscription_delivery_alignment_cases SET state='released' WHERE id=$1", [values![0]]);
        return db.query(sql, values);
      } };
    } } as unknown as typeof env.runtime;
    const key = randomUUID();
    expect(await release(order, key, { pool })).toMatchObject(earlier ? answer(0, true) : refusal("not_found"));
    if (earlier) expect(await release(order, key)).toMatchObject(answer(0, true));
  }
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

it("guards subscription_purchase_group_links privilege in exception and delivery triggers for narrow roles", async () => {
  const { order, short, second } = await activate(await paidGroupOrder(env));
  const shipment = await parcel(order);
  const narrowRole = `align_narrow_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await env.owner.query(`CREATE ROLE ${narrowRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  await env.owner.query(`GRANT USAGE ON SCHEMA public TO ${narrowRole}`);
  await env.owner.query(`GRANT SELECT, INSERT, UPDATE ON public.commerce_order_holds, public.fulfillment_shipments,
    public.subscription_delivery_alignment_cases, public.subscriptions TO ${narrowRole}`);
  await env.owner.query(`GRANT SELECT, INSERT ON public.outbox_events TO ${narrowRole}`);
  await env.owner.query(`GRANT SELECT ON public.commerce_orders, public.subscription_cycles,
    public.subscription_delivery_alignment_control,
    public.subscription_delivery_alignment_cycles, public.subscription_renewal_terms,
    public.subscription_renewal_operations, public.subscription_dunning_cases TO ${narrowRole}`);
  await env.owner.query(`GRANT EXECUTE ON FUNCTION public.subscription_delivery_alignment_get_mode(),
    public.subscription_delivery_alignment_upsert_case(uuid,uuid,uuid,uuid,integer,text,text,timestamptz,text) TO ${narrowRole}`);
  expect((await env.owner.query(
    "SELECT has_function_privilege($1, 'public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') AS ok",
    [narrowRole],
  )).rows[0].ok).toBe(false);

  const at = later(second, 2);
  const tx = await env.owner.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(`SET LOCAL ROLE ${narrowRole}`);
    await tx.query("INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key) VALUES($1,'fulfillment_exception','active',$2)",
      [order, randomUUID()]);
    await tx.query("UPDATE public.fulfillment_shipments SET delivered_at=$2 WHERE id=$1", [shipment, at]);
    await tx.query("COMMIT");
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
    await env.owner.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${narrowRole}; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ${narrowRole}; REVOKE USAGE ON SCHEMA public FROM ${narrowRole}; DROP ROLE ${narrowRole};`);
  }
  const rows = await cases(order);
  expect(rows.some(r => r.subscription_id === short && r.state === "aligned")).toBe(true);
});

it("protects undelivered exception holds and aligns delivered exception holds on group activation without regressing", async () => {
  // Case 1: undelivered parcel with active fulfillment_exception hold creates protected cases upon activation
  const input1 = await paidGroupOrder(env);
  const shipment1 = await parcel(input1.orderId);
  const blocker1 = await env.owner.connect();
  try {
    await blocker1.query("BEGIN");
    await blocker1.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipment1]);
    const interrupted = await activateNativePurchaseGroups(env.runtime, input1);
    expect(interrupted.groups).toMatchObject([{ status: "pending", failureCode: "55P03" }, { status: "pending", failureCode: "55P03" }]);
  } finally { await blocker1.query("ROLLBACK"); blocker1.release(); }
  await env.runtime.query("INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key) VALUES($1,'fulfillment_exception','active',$2)",
    [input1.orderId, randomUUID()]);
  await activateNativePurchaseGroups(env.runtime, input1);
  expect(await cases(input1.orderId)).toMatchObject([
    { shipment_id: shipment1, evidence_kind: "fulfillment_exception", state: "protected" },
    { shipment_id: shipment1, evidence_kind: "fulfillment_exception", state: "protected" },
  ]);

  // Case 2: delivered while/after a fulfillment_exception hold existed aligns even when delivered_at <= next_cycle_at
  const paidAt = new Date();
  const input2 = await paidGroupOrder(env, paidAt.toISOString());
  const shipment2 = await parcel(input2.orderId);
  const blocker2 = await env.owner.connect();
  try {
    await blocker2.query("BEGIN");
    await blocker2.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipment2]);
    await activateNativePurchaseGroups(env.runtime, input2);
  } finally { await blocker2.query("ROLLBACK"); blocker2.release(); }
  const holdId = randomUUID();
  await env.runtime.query("INSERT INTO public.commerce_order_holds(id,order_id,reason,status,idempotency_key) VALUES($1,$2,'fulfillment_exception','active',$3)",
    [holdId, input2.orderId, randomUUID()]);
  const deliveredEarly = later(paidAt, 10);
  await arrive(shipment2, deliveredEarly);
  await env.owner.query("UPDATE public.commerce_order_holds SET status='released', released_at=now() WHERE id=$1", [holdId]);
  await activateNativePurchaseGroups(env.runtime, input2);
  expect(await dates(input2.orderId)).toEqual([later(deliveredEarly, 28), later(deliveredEarly, 56)]);
  expect(await cases(input2.orderId)).toMatchObject([
    { shipment_id: shipment2, evidence_kind: "fulfillment_exception", state: "aligned", aligned_next_cycle_at: later(deliveredEarly, 28) },
    { shipment_id: shipment2, evidence_kind: "fulfillment_exception", state: "aligned", aligned_next_cycle_at: later(deliveredEarly, 56) },
  ]);

  // Case 3: monotonic clamp never moves next_cycle_at earlier even when delivered_at + cadence_days < next_cycle_at
  const input3 = await paidGroupOrder(env, paidAt.toISOString());
  const shipment3 = await parcel(input3.orderId);
  const blocker3 = await env.owner.connect();
  try {
    await blocker3.query("BEGIN");
    await blocker3.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipment3]);
    await activateNativePurchaseGroups(env.runtime, input3);
  } finally { await blocker3.query("ROLLBACK"); blocker3.release(); }
  await env.runtime.query("INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key) VALUES($1,'fulfillment_exception','active',$2)",
    [input3.orderId, randomUUID()]);
  await arrive(shipment3, later(paidAt, -2));
  await activateNativePurchaseGroups(env.runtime, input3);
  expect(await dates(input3.orderId)).toEqual([later(paidAt, 28), later(paidAt, 56)]);
});
