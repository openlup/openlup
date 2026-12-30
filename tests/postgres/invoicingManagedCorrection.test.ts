import { buildAccountingOrderReversalHandlers } from "../../api/_cron/accountingOrderReversalHandlers.js";
import { runAccountingInvoiceCorrectionJob } from "../../server/domains/accounting/accountingJobService.js";
import { readAccountingRuntimeConfig } from "../../server/domains/accounting/accountingRuntimeConfig.js";
import { createTestAccountingProvider } from "../../server/adapters/accounting/testAccountingProvider.js";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readReviewedForwardRegistry } from "../../scripts/reviewed-platform-forward.js";
import { withAccountingInvoiceShadowTrigger, withAutoDispatchAccountingInvoiceTrigger } from "../../server/domains/accounting/fulfillmentInvoiceTrigger.js";
import { createFulfillmentHandoffInvoiceHandler } from "@openlup/platform/invoicing";
import { AccountingInvoicePersistenceError } from "../../src/domains/accounting/ports.js";
import { createSupabaseAccountingInvoicePort } from "../../server/adapters/supabase/accountingInvoicePort.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, dockerAvailable, runPostgresContainer, waitForPostgresTcpReady, type PostgresContainer } from "../helpers/postgresContainer.js";

const managedSeller = {name:"Managed seller",street:"Seller street",postalCode:"12345",city:"Seller city",taxId:"seller-tax",krs:"seller-register",bankAccount:null,departmentId:null};
const ids = { client: "b6100000-0000-4000-8000-000000000001", order: "b6200000-0000-4000-8000-000000000001", invoice: "b6300000-0000-4000-8000-000000000001", outbox: "b6400000-0000-4000-8000-000000000001" };
let container: PostgresContainer | undefined;
let pool: Pool;
beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error("Managed correction proof requires real PostgreSQL");
  container = await runPostgresContainer({ name: `m09-managed-correction-${process.pid}`, password: "synthetic-conformance" });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error("Managed correction PostgreSQL unavailable");
  pool = new Pool({ connectionString: container.connectionString });
  await pool.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT null::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT null::text $$;`);
  await pool.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
  for (const name of readdirSync("supabase/migrations").filter(name => name < "20261022193000").sort()) {
    await pool.query(readFileSync(`supabase/migrations/${name}`, "utf8").replace(/^\\(?:un)?restrict .*$/gmu, ""));
  }
  const entries = readReviewedForwardRegistry(readFileSync("config/reviewed-platform-forwards.json")).managedInvoicingForwards!;
  for (const entry of entries) {
    const bytes = readFileSync(entry.path);
    expect(bytes.equals(readFileSync(`scripts/fixtures/${entry.path.split("/").at(-1)}`))).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry.sha256);
    await pool.query(bytes.toString("utf8"));
  }
  // Keep the committed two-session proof separate from rollback-only prefix cases.
  await pool.query("CREATE DATABASE correction_race TEMPLATE postgres");
}, postgresSetupTimeoutMs);
afterAll(async () => { await closePostgres(container, pool); }, postgresTeardownTimeoutMs);
async function seeded(run: (db: PoolClient) => Promise<void>, initialStatus = "correction_requested") {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`INSERT INTO public.clients(id,email) VALUES ($1,'correction@example.invalid');
    `, [ids.client]);
    await db.query(`INSERT INTO public.commerce_orders(id,client_id,order_number,status,currency,subtotal_cents,tax_cents,total_cents)
      VALUES($1,$2,'MANAGED-CORRECTION','paid','XTS',1080,80,1080)`, [ids.order, ids.client]);
    if (initialStatus === "issue_requested") {
      await db.query(`INSERT INTO public.commerce_order_items(order_id,quantity,unit_price_cents,total_cents,discount_allocated_cents,effective_total_cents,effective_net_cents,vat_rate_bps,allocation_ordinal,product_snapshot)
        VALUES($1,1,1080,1080,0,1080,1000,800,1,'{"name":"Saved product"}')`, [ids.order]);
      await db.query("INSERT INTO public.commerce_payments(id,order_id,provider,status,amount_cents,currency) VALUES('b6900000-0000-4000-8000-000000000009',$1,'test_provider','succeeded',1080,'XTS')", [ids.order]);
      await db.query("INSERT INTO public.commerce_payment_intents(id,target_kind,order_id,payment_id,status,amount_cents,currency) VALUES('b7000000-0000-4000-8000-000000000010','one_time_order',$1,'b6900000-0000-4000-8000-000000000009','succeeded',1080,'XTS')", [ids.order]);
    }
    await db.query(`INSERT INTO public.accounting_invoices(id,order_id,order_ref,invoice_ref,status,currency,buyer_snapshot,order_snapshot,tax_snapshot,lines_snapshot,total_net_cents,total_gross_cents,provider_kind,provider_invoice_id,document_kind,ksef_required,ksef_status,email_status,correction_status)
      VALUES($1,$2,'MANAGED-CORRECTION','MANAGED-CORRECTION:base',$3,'XTS','{"name":"Saved buyer"}','{}','{}','[{"name":"Saved item","quantity":1,"totalGrossMinor":1080,"vatRate":"8"}]',1000,1080,'test_provider',$4,'b2c_named',false,'not_required','sent',$5)`,[ids.invoice,ids.order,initialStatus,initialStatus === 'issue_requested' ? null : 'parent',initialStatus === 'correction_requested' ? 'requested' : 'none']);
    await db.query(`INSERT INTO public.accounting_invoice_correction_outbox(id,invoice_id,provider_kind,correction_reason,payload)
      VALUES($1,$2,'test_provider','full refund','{"manualAuthorization":"saved"}')`,[ids.outbox,ids.invoice]);
    await run(db);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}
async function claim(db: PoolClient) {
  return (await db.query("SELECT public.accounting_invoice_correction_outbox_claim(10,300,'accounting.correction.v2') result")).rows[0].result;
}
async function finish(db: PoolClient, attempt: number, ref = "correction") {
  return (await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,$2,'CORR/1','{}',$3) result",[ids.outbox,ref,attempt])).rows[0].result;
}
// The first three cases pass on both original fdf0cc2a and narrowed P3.
it("persists identity before work, reclaims lost ACK with the same key and rejects stale success/failure without side effects", async () => seeded(async db => {
  const first = await claim(db);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ outboxId: ids.outbox, attemptCount: 1, providerInvoiceId: "parent", payload: { manualAuthorization: "saved", providerCreateIdentity: `accounting-correction:${ids.outbox}` } });
  expect(await claim(db)).toEqual([]);
  await db.query("SAVEPOINT lost_ack");
  expect(await finish(db,1)).toMatchObject({ok:true,replayed:false});
  await db.query("ROLLBACK TO lost_ack");
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 minute' WHERE id=$1",[ids.outbox]);
  const retry = await claim(db);
  expect(retry[0]).toMatchObject({ attemptCount:2,payload:first[0].payload });
  expect(await finish(db,1)).toEqual({ok:false,code:"accounting_invoice_correction_claim_generation_mismatch"});
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) result",[ids.outbox])).rows[0].result)
    .toEqual({ok:false,code:"accounting_invoice_correction_claim_generation_mismatch"});
  expect(await finish(db,2,"parent")).toEqual({ok:false,code:"accounting_invoice_correction_claim_provider_identity_invalid"});
  expect(await finish(db,2)).toMatchObject({ok:true,replayed:false});
  const snapshot = async () => (await db.query("SELECT to_jsonb(i) invoice,to_jsonb(o) outbox FROM public.accounting_invoices i JOIN public.accounting_invoice_correction_outbox o ON o.invoice_id=i.id WHERE i.id=$1",[ids.invoice])).rows;
  const before = await snapshot();
  expect(await finish(db,2)).toEqual({ok:true,replayed:true});
  expect(await finish(db,2,"different")).toEqual({ok:false,code:"accounting_invoice_correction_claim_provider_identity_conflict"});
  expect(await claim(db)).toEqual([]);
  expect(await snapshot()).toEqual(before);
  expect((await db.query("SELECT operation FROM public.accounting_invoice_operations WHERE invoice_id=$1",[ids.invoice])).rows).toEqual([{operation:"correction_issued"}]);
  expect((await db.query("SELECT metadata->>'providerInvoiceId' ref FROM public.accounting_invoice_delivery_outbox WHERE invoice_id=$1",[ids.invoice])).rows).toEqual([{ref:"correction"}]);
}));
it("keeps legacy attempted work visibly unresolved, old callers closed and actual browser privileges denied", async () => seeded(async db => {
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET status='failed',attempt_count=1,last_error='{\"code\":\"unknown\"}',payload='{}',next_attempt_at=now()-interval '1 minute' WHERE id=$1",[ids.outbox]);
  expect(await claim(db)).toEqual([]);
  expect((await db.query("SELECT status,attempt_count,payload,last_error FROM public.accounting_invoice_correction_outbox WHERE id=$1",[ids.outbox])).rows)
    .toEqual([{status:"failed",attempt_count:1,payload:{},last_error:{code:"unknown"}}]);
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'guessed','CORR/1','{}') result",[ids.outbox])).rows[0].result)
    .toEqual({ok:false,code:"accounting_invoice_correction_claim_fence_required"});
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60) result",[ids.outbox])).rows[0].result)
    .toEqual({ok:false,code:"accounting_invoice_correction_claim_fence_required"});
  for (const query of ["SELECT public.accounting_invoice_correction_outbox_claim(10,300)", "SELECT public.accounting_invoice_correction_outbox_claim(10,300,'wrong')"]) {
    await db.query("SAVEPOINT refusal"); await expect(db.query(query)).rejects.toMatchObject({code:"22023"}); await db.query("ROLLBACK TO refusal");
  }
  for (const role of ["anon","authenticated"]) {
    await db.query("SAVEPOINT denied"); await db.query(`SET LOCAL ROLE ${role}`);
    await expect(db.query("SELECT public.accounting_invoice_correction_outbox_claim(10,300,'accounting.correction.v2')")).rejects.toMatchObject({code:"42501"});
    await db.query("ROLLBACK TO denied");
  }
  expect((await db.query("SELECT status,correction_status FROM public.accounting_invoices WHERE id=$1",[ids.invoice])).rows).toEqual([{status:"correction_requested",correction_status:"requested"}]);
}));
it("uses the real v2 adapter for fenced service writes and preserves immutable parent and positive history", async () => seeded(async db => {
  const port = createSupabaseAccountingInvoicePort({
    async rpc(name: string, params: Record<string, unknown>) {
      const args = Object.keys(params); const values = Object.values(params);
      const result = await db.query(`SELECT public.${name}(${args.map((key,i)=>`${key} => $${i+1}`).join(",")}) result`,values);
      return {data:result.rows[0].result,error:null};
    },
  }, { readSeller: async () => ({kind:"found",seller:managedSeller,revisionRef:"managed-first"}) });
  const reversal = { idempotencyKey: "managed-reversal", orderId: ids.order, reason: "order_refunded" as const, providerKind: "test_provider" };
  // Reversal reuses the confirmed parent's existing obligation for the same reason only.
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET correction_reason='order_refunded' WHERE id=$1", [ids.outbox]);
  for (let replay = 0; replay < 2; replay++) {
    expect(await port.requestInvoiceReversalFromOrderStatus(reversal)).toMatchObject({ action: "correction_requested", invoice: { status: "correction_requested", providerInvoiceId: "parent" } });
  }
  expect((await db.query("SELECT count(*)::int count FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [ids.invoice])).rows).toEqual([{ count: 1 }]);
  const claims = await port.claimInvoiceCorrections(10);
  const current = claims[0]!;
  await port.markInvoiceCorrectionFailed({outboxId:current.outboxId,claimAttemptCount:current.attemptCount,error:{code:"unknown"},retrySeconds:60});
  await expect(port.markInvoiceCorrectionSucceeded({outboxId:current.outboxId,claimAttemptCount:current.attemptCount,providerInvoiceId:"correction",providerInvoiceNumber:null,providerRaw:{}})).rejects.toMatchObject({causeCode:"accounting_invoice_correction_claim_inactive"});
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 minute' WHERE id=$1",[ids.outbox]);
  const [retry] = await port.claimInvoiceCorrections(10);
  await port.markInvoiceCorrectionSucceeded({outboxId:retry!.outboxId,claimAttemptCount:retry!.attemptCount,providerInvoiceId:"correction",providerInvoiceNumber:null,providerRaw:{}});
  expect((await db.query("SELECT provider_invoice_id,total_gross_cents,lines_snapshot,status FROM public.accounting_invoices WHERE id=$1",[ids.invoice])).rows)
    .toEqual([{provider_invoice_id:"parent",total_gross_cents:1080,lines_snapshot:[{name:"Saved item",quantity:1,totalGrossMinor:1080,vatRate:"8"}],status:"corrected"}]);
  expect(await port.requestInvoiceReversalFromOrderStatus(reversal)).toMatchObject({ action: "corrected", replayed: true });
  expect(await port.claimInvoiceCorrections(10)).toEqual([]);
}));

function managedPort(db: PoolClient) {
  return createSupabaseAccountingInvoicePort({
    async rpc(name: string, params: Record<string, unknown>) {
      const result = await db.query(`SELECT public.${name}(${Object.keys(params).map((key,i)=>`${key} => $${i+1}`).join(",")}) result`, Object.values(params));
      return {data:result.rows[0].result,error:null};
    },
  }, { readSeller: async () => ({kind:"found",seller:managedSeller,revisionRef:"managed-first"}) });
}
async function requestReversal(db: PoolClient, reason: "order_canceled" | "order_refunded") {
  return managedPort(db).requestInvoiceReversalFromOrderStatus({
    idempotencyKey: `managed-${reason}`, orderId: ids.order, reason, providerKind: "test_provider",
  });
}
async function prepareReversals(db: PoolClient, reasons: readonly ("order_canceled" | "order_refunded")[]) {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [ids.invoice]);
  for (const reason of reasons) await requestReversal(db, reason);
}
// Original fdf0cc2a and narrowed P3 both claim distinct cancel/refund rows.
// This pins the registered incumbent limit, without collapsing their reasons.
it("characterizes the incumbent multi-reason limit: cancel and refund both claim a full correction", async () => seeded(async db => {
  await prepareReversals(db, ["order_canceled", "order_refunded"]);
  const rows = await claim(db);
  expect(rows).toHaveLength(2);
  expect(rows.map((row: { correctionReason: string }) => row.correctionReason).sort()).toEqual(["order_canceled", "order_refunded"]);
  expect(new Set(rows.map((row: { outboxId: string }) => row.outboxId)).size).toBe(2);
  expect(rows.every((row: { attemptCount: number }) => row.attemptCount === 1)).toBe(true);
  expect((await db.query("SELECT status,attempt_count FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [ids.invoice])).rows)
    .toEqual([{status:"processing",attempt_count:1},{status:"processing",attempt_count:1}]);
  expect((await db.query("SELECT metadata->>'correctionOutboxId' receipt FROM public.accounting_invoices WHERE id=$1", [ids.invoice])).rows).toEqual([{receipt:null}]);
}));

// Original fdf0cc2a refuses both finalizers after sync; F4 settles either receipt shape.
for (const matchingReceipt of [false, true]) {
  it(`settles sync-first correction acceptance with ${matchingReceipt ? "a matching" : "no"} outbox identity`, async () => seeded(async db => {
    const [current] = await managedPort(db).claimInvoiceCorrections(10);
    expect(current).toBeDefined();
    expect((await db.query("SELECT metadata->>'correctionOutboxId' receipt FROM public.accounting_invoices WHERE id=$1", [ids.invoice])).rows).toEqual([{receipt:null}]);
    if (matchingReceipt) await db.query("UPDATE public.accounting_invoices SET metadata=metadata || jsonb_build_object('correctionOutboxId',$2::text) WHERE id=$1", [ids.invoice,current!.outboxId]);
    await db.query(`SELECT public.accounting_record_provider_sync_event(
      'sync-first-acceptance',$1,'test_provider','sync-first-acceptance','correction.accepted',
      NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,now(),'synthetic-sync-hash','{}')`, [ids.invoice]);
    expect((await db.query("SELECT status FROM public.accounting_invoices WHERE id=$1", [ids.invoice])).rows)
      .toEqual([{status:"corrected"}]);
    await db.query("SAVEPOINT sync_first");
    // Conflicting receipts still fence both finalizers without audit or delivery effects.
    await db.query("UPDATE public.accounting_invoices SET metadata=metadata || '{\"correctionOutboxId\":\"conflicting\"}' WHERE id=$1", [ids.invoice]);
    const succeed = () => managedPort(db).markInvoiceCorrectionSucceeded({outboxId:current!.outboxId,claimAttemptCount:current!.attemptCount,
      providerInvoiceId:"sync-first-correction",providerInvoiceNumber:"CORR/SYNC",providerRaw:{}});
    const fail = () => managedPort(db).markInvoiceCorrectionFailed({outboxId:current!.outboxId,claimAttemptCount:current!.attemptCount,error:{code:"unknown"},retrySeconds:60});
    await expect(succeed()).rejects.toMatchObject({causeCode:"accounting_invoice_correction_claim_inactive"});
    await expect(fail()).rejects.toMatchObject({causeCode:"accounting_invoice_correction_claim_inactive"});
    expect((await db.query("SELECT count(*)::int count FROM public.accounting_invoice_operations WHERE invoice_id=$1 AND operation IN ('correction_issued','correction_failed')", [ids.invoice])).rows).toEqual([{count:0}]);
    await db.query("ROLLBACK TO sync_first");
    // The failure path also accepts sync-first, retaining the known corrected parent.
    await fail();
    expect((await db.query("SELECT metadata->>'correctionOutboxId' receipt FROM public.accounting_invoices WHERE id=$1", [ids.invoice])).rows)
      .toEqual([{receipt:matchingReceipt ? current!.outboxId : null}]);
    expect((await db.query("SELECT status FROM public.accounting_invoice_correction_outbox WHERE id=$1", [current!.outboxId])).rows).toEqual([{status:"failed"}]);
    expect((await db.query("SELECT operation FROM public.accounting_invoice_operations WHERE invoice_id=$1 AND operation='correction_failed'", [ids.invoice])).rows).toEqual([{operation:"correction_failed"}]);
    await db.query("ROLLBACK TO sync_first");
    await succeed();
    await succeed(); // Exact replay adds neither another operation nor another delivery.
    expect((await db.query("SELECT metadata->>'correctionOutboxId' receipt FROM public.accounting_invoices WHERE id=$1", [ids.invoice])).rows).toEqual([{receipt:current!.outboxId}]);
    expect((await db.query("SELECT status,next_attempt_at FROM public.accounting_invoice_correction_outbox WHERE id=$1", [current!.outboxId])).rows).toEqual([{status:"succeeded",next_attempt_at:null}]);
    expect((await db.query("SELECT operation FROM public.accounting_invoice_operations WHERE invoice_id=$1 AND operation='correction_issued'", [ids.invoice])).rows).toEqual([{operation:"correction_issued"}]);
    expect((await db.query("SELECT status,metadata->>'providerInvoiceId' ref FROM public.accounting_invoice_delivery_outbox WHERE invoice_id=$1", [ids.invoice])).rows).toEqual([{status:"pending",ref:"sync-first-correction"}]);
  }));
}
// Original fdf0cc2a schedules every error; F9 parks classified permanent errors only.
it("parks blocked, unsupported and explicitly non-retryable failures while retaining ordinary retry timing", async () => seeded(async db => {
  const [current] = await managedPort(db).claimInvoiceCorrections(10);
  for (const error of [{kind:"blocked"},{kind:"unsupported"},{retryable:false},{kind:"retryable"},{message:"reference host"},{}]) {
    await db.query("SAVEPOINT failure_kind");
    await managedPort(db).markInvoiceCorrectionFailed({outboxId:current!.outboxId,claimAttemptCount:current!.attemptCount,error,retrySeconds:120});
    const terminal = "retryable" in error ? error.retryable === false : error.kind === "blocked" || error.kind === "unsupported";
    expect((await db.query("SELECT status,last_error,next_attempt_at='infinity'::timestamptz terminal,next_attempt_at=now()+interval '120 seconds' timed FROM public.accounting_invoice_correction_outbox WHERE id=$1", [current!.outboxId])).rows)
      .toEqual([{status:"failed",last_error:error,terminal,timed:!terminal}]);
    expect(await claim(db)).toEqual([]);
    await db.query("ROLLBACK TO failure_kind");
  }
}));

// PART B: all managed seller seams execute the actual adapter and pinned SQL.
const sellerArms = ["paid lock refusal", "handoff lock refusal", "lock contention", "paid", "handoff", "correction", "order reversal", "old reversal", "preissue reversal", "exact replay", "key conflict", "evidence conflict", "frozen retry", "correction legacy retry", "issue legacy retry", "unknown", "unsupported", "scoped correction", "rollback"] as const;
it.each(sellerArms)("P7 installed managed seller adapter: %s", async arm => seeded(async db => {
  const snapshot = async () => (await db.query(`SELECT to_jsonb(i) invoice,
    (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id),'[]') FROM public.accounting_invoice_correction_outbox o WHERE o.invoice_id=i.id) corrections,
    (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.obligation_id),'[]') FROM public.invoicing_managed_seller_revisions s WHERE s.invoice_id=i.id) revisions
    FROM public.accounting_invoices i WHERE i.id=$1`, [ids.invoice])).rows;
  let revision = "managed-first";
  let requestCalls = 0;
  const adapter = (selection: "found" | "unknown" | "unsupported" = "found") => createSupabaseAccountingInvoicePort({
    async rpc(name, params) {
      requestCalls++;
      await db.query("SAVEPOINT adapter_rpc");
      try {
        const result = await db.query(`SELECT public.${name}(${Object.keys(params).map((key,i)=>`${key} => $${i+1}`).join(",")}) result`, Object.values(params));
        await db.query("RELEASE SAVEPOINT adapter_rpc");
        return { data: result.rows[0].result, error: null };
      } catch (error) {
        await db.query("ROLLBACK TO adapter_rpc");
        await db.query("RELEASE SAVEPOINT adapter_rpc");
        return { data: null, error: { code: (error as { code?: string }).code } };
      }
    },
  }, { readSeller: async () => selection === "found" ? { kind: "found", seller: { ...managedSeller, name: revision === "managed-first" ? managedSeller.name : "Changed seller" }, revisionRef: revision }
    : selection === "unknown" ? { kind: "unknown", code: "unknown" } : { kind: "unsupported", code: "host_binding_required", retryable: false, effectMayHaveSucceeded: false } });
  if (arm === "unknown" || arm === "unsupported" || arm === "scoped correction") {
    const before = await snapshot(), port = adapter(arm === "unknown" ? "unknown" : arm === "unsupported" ? "unsupported" : "found");
    await expect(arm === "scoped correction" ? port.claimInvoiceCorrections(1, { orderId: ids.order }) : port.claimInvoiceIssues(1, { orderId: ids.order }))
      .rejects.toMatchObject({ causeCode: arm === "unknown" ? "unknown" : "unsupported" });
    expect(await snapshot()).toEqual(before);
    return;
  }
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [ids.invoice]);
  const port = adapter();
  const issue = arm.endsWith("lock refusal") || arm === "lock contention" || arm === "paid" || arm === "handoff" || arm === "issue legacy retry";
  let invoiceId: string = ids.invoice;
  let obligation: string;
  const payload = { originalEvidence: "saved-payload", source: "contract-source" };
  const scaffold = { invoiceId, reason: "manual-reversal", providerKind: "test_provider", payload };
  if (issue) {
    await db.query("DELETE FROM public.accounting_invoices WHERE id=$1", [ids.invoice]);
    const address = "b6500000-0000-4000-8000-000000000005", payment = "b6600000-0000-4000-8000-000000000006", intent = "b6700000-0000-4000-8000-000000000007";
    await db.query("INSERT INTO public.addresses(id,client_id,kind,line1,city,postal_code,country) VALUES($1,$2,'both','Buyer street','Buyer city','54321','XX')", [address,ids.client]);
    await db.query("UPDATE public.commerce_orders SET shipping_address_id=$2 WHERE id=$1", [ids.order,address]);
    await db.query(`INSERT INTO public.commerce_order_items(order_id,quantity,unit_price_cents,total_cents,discount_allocated_cents,effective_total_cents,effective_net_cents,vat_rate_bps,allocation_ordinal,product_snapshot)
      VALUES($1,1,1080,1080,0,1080,1000,800,1,'{"name":"Saved product"}')`, [ids.order]);
    await db.query("INSERT INTO public.commerce_payments(id,order_id,provider,status,amount_cents,currency) VALUES($1,$2,'test_provider','succeeded',1080,'XTS')", [payment,ids.order]);
    await db.query("INSERT INTO public.commerce_payment_intents(id,target_kind,order_id,payment_id,status,amount_cents,currency) VALUES($1,'one_time_order',$2,$3,'succeeded',1080,'XTS')", [intent,ids.order,payment]);
    if (arm === "handoff" || arm === "lock contention" || arm.endsWith("lock refusal")) {
      const fulfillment = "b6800000-0000-4000-8000-000000000008";
      await db.query(`INSERT INTO public.commerce_fulfillment_orders(id,order_id,client_id,shipping_address_id,create_idempotency_key,status,shipping_address_snapshot,handed_over_at)
        VALUES($1,$2,$3,$4,'fulfillment-key','handed_over','{}','2026-10-20T11:12:13Z')`, [fulfillment,ids.order,ids.client,address]);
      if (arm.endsWith("lock refusal")) {
        const locker = await pool.connect();
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const kind = arm === "paid lock refusal" ? "paid" : "handoff";
        const diagnostic = {
          kind: "refused", name: "AccountingInvoicePersistenceError", causeCode: "55P03",
          sourceKind: kind, sourceId: kind === "paid" ? ids.order : fulfillment,
          retryable: true, effectMayHaveSucceeded: false,
        };
        const noEffects = async () => {
          expect((await db.query("SELECT id FROM public.accounting_invoices WHERE order_id=$1", [ids.order])).rows).toEqual([]);
          expect((await db.query("SELECT id FROM public.accounting_invoice_issue_outbox")).rows).toEqual([]);
          expect((await db.query("SELECT obligation_id FROM public.invoicing_managed_seller_revisions")).rows).toEqual([]);
        };
        try {
          // Block the sidecar INSERT after the incumbent wrote invoice/outbox.
          await locker.query("BEGIN; LOCK TABLE public.invoicing_managed_seller_revisions IN SHARE MODE");
          const dispatched = { kind: "completed" as const, detail: { fulfillmentOrderId: fulfillment } };
          const dispatch = vi.fn(async () => dispatched);
          const trigger = withAutoDispatchAccountingInvoiceTrigger({ ensureFulfilledFromPaidOrder: dispatch }, {
            accountingPort: port, providerKind: "test_provider", issueTrigger: kind,
          });
          expect(await trigger.ensureFulfilledFromPaidOrder({ orderUuid: ids.order, outboxEventId: "paid-event", signal: new AbortController().signal })).toBe(dispatched);
          expect(dispatch).toHaveBeenCalledTimes(1);
          expect(requestCalls).toBe(1);
          expect(warning).toHaveBeenCalledExactlyOnceWith("[accounting] invoice request refused", diagnostic);
          await noEffects();
          if (kind === "handoff") {
            warning.mockClear();
            const handedOver = { ok: true };
            const handoff = vi.fn(async (_request: { idempotencyKey: string; fulfillmentOrderId: string; actorUserId: string }) => handedOver);
            const operator = withAccountingInvoiceShadowTrigger({ handOffCommerceFulfillmentOrder: handoff }, {
              accountingPort: port, providerKind: "test_provider",
            });
            expect(await operator.handOffCommerceFulfillmentOrder({ idempotencyKey: "operator-key", fulfillmentOrderId: fulfillment, actorUserId: "operator" })).toBe(handedOver);
            expect(handoff).toHaveBeenCalledTimes(1);
            expect(requestCalls).toBe(2);
            expect(warning).toHaveBeenCalledExactlyOnceWith("[accounting] invoice request refused", diagnostic);
            await noEffects();
          }
        } finally { warning.mockRestore(); await locker.query("ROLLBACK"); locker.release(); }
        return;
      }
      if (arm === "lock contention") {
        const effects = async () => (await db.query(`SELECT
          (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM public.accounting_invoices i) invoices,
          (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.accounting_invoice_issue_outbox o) issues,
          (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.accounting_invoice_correction_outbox o) corrections,
          (SELECT jsonb_agg(to_jsonb(s) ORDER BY obligation_kind,obligation_id) FROM public.invoicing_managed_seller_revisions s) revisions`)).rows;
        const before = await effects(), locker = await pool.connect();
        try {
          // Compatible with this fixture's reads; blocks the wrapper's INSERT.
          await locker.query("BEGIN; LOCK TABLE public.invoicing_managed_seller_revisions IN SHARE MODE");
          for (const request of [
            () => port.requestInvoiceIssueFromPaidOrder({ idempotencyKey: "paid-busy", orderId: ids.order, providerKind: "test_provider" }),
            () => port.requestInvoiceIssueFromFulfillmentHandoff({ idempotencyKey: "handoff-request-key", fulfillmentOrderId: fulfillment, providerKind: "test_provider" }),
          ]) {
            await expect(request()).rejects.toMatchObject({ name: "AccountingInvoicePersistenceError", causeCode: "55P03" });
            const handler = createFulfillmentHandoffInvoiceHandler({
              descriptor: { eventType: "contract", timeoutMs: 10000 },
              parsePayload: () => ({ success: true, data: {} }), decide: async () => ({ issue: true, action: "issue", detail: {} }),
              request: async () => ({ invoice: (await request()).invoice }), errorDetails: error => ({ message: (error as Error).message,
                causeCode: error instanceof AccountingInvoicePersistenceError ? error.causeCode : undefined }),
            });
            expect(await handler.handle({ payload: {} }, new AbortController().signal)).toMatchObject({ kind: "retry", reason: expect.stringContaining("55P03") });
            expect(await effects()).toEqual(before);
          }
        } finally { await locker.query("ROLLBACK"); locker.release(); }
        const paid = await port.requestInvoiceIssueFromPaidOrder({ idempotencyKey: "paid-busy", orderId: ids.order, providerKind: "test_provider" });
        expect(paid.invoice).toMatchObject({ replayed: false });
        const stable = await effects();
        expect(await port.requestInvoiceIssueFromPaidOrder({ idempotencyKey: "paid-busy", orderId: ids.order, providerKind: "test_provider" })).toEqual(paid);
        expect(await effects()).toEqual(stable);
      }
      invoiceId = (await port.requestInvoiceIssueFromFulfillmentHandoff({ idempotencyKey: "handoff-request-key", fulfillmentOrderId: fulfillment, providerKind: "test_provider" })).invoice.id;
    } else invoiceId = (await port.requestInvoiceIssueFromPaidOrder({ idempotencyKey: "paid-request-key", orderId: ids.order, providerKind: "test_provider" })).invoice.id;
    obligation = (await db.query("SELECT id FROM public.accounting_invoice_issue_outbox WHERE invoice_id=$1", [invoiceId])).rows[0].id;
  } else if (arm.includes("reversal")) {
    if (arm === "old reversal") await db.query("SELECT public.accounting_invoice_request_reversal_from_order_status('old-reversal-key',$1,'order_refunded',$2,'test_provider')", [ids.order,payload]);
    const result = await port.requestInvoiceReversalFromOrderStatus({ idempotencyKey: "order-reversal-key", orderId: ids.order, reason: "order_refunded", payload, providerKind: "test_provider" });
    expect(result).toMatchObject({ action: arm === "preissue reversal" ? "voided" : "correction_requested", invoice: { id: invoiceId } });
    if (arm === "preissue reversal") {
      expect((await db.query("SELECT status,provider_invoice_id FROM public.accounting_invoices WHERE id=$1", [invoiceId])).rows).toEqual([{ status: "voided", provider_invoice_id: null }]);
      expect((await db.query("SELECT * FROM public.invoicing_managed_seller_revisions WHERE invoice_id=$1", [invoiceId])).rows).toEqual([]);
      expect((await db.query("SELECT id FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [invoiceId])).rows).toEqual([]);
      return;
    }
    obligation = (await db.query("SELECT id FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [invoiceId])).rows[0].id;
    expect((await db.query("SELECT payload FROM public.accounting_invoice_correction_outbox WHERE id=$1", [obligation])).rows[0].payload).toMatchObject({ ...payload, source: "order_status_reversal" });
  } else {
    const created = await port.requestCorrectionScaffold(scaffold);
    obligation = created.correctionOutbox.id;
    expect(created).toMatchObject({ correctionOutbox: { id: obligation, invoiceId } });
  }
  const kind = issue ? "issue" : "correction";
  const revisions = async () => (await db.query("SELECT revision_ref,seller_facts,capture_generation FROM public.invoicing_managed_seller_revisions WHERE obligation_kind=$1 AND obligation_id=$2", [kind,obligation])).rows;
  expect(await revisions()).toEqual(arm === "old reversal" ? [] : [{ revision_ref: null, seller_facts: null, capture_generation: null }]);
  if (arm === "exact replay" || arm === "key conflict" || arm === "evidence conflict") {
    const before = await snapshot();
    if (arm === "exact replay") expect(await port.requestCorrectionScaffold(scaffold)).toMatchObject({ correctionOutbox: { id: obligation, invoiceId } });
    else {
      if (arm === "key conflict") await db.query("UPDATE public.accounting_invoice_correction_outbox SET payload=jsonb_set(payload,'{sellerRequestKey}','\"different-key\"') WHERE id=$1", [obligation]);
      const stable = await snapshot();
      await expect(port.requestCorrectionScaffold(arm === "evidence conflict" ? { ...scaffold, payload: { ...payload, originalEvidence: "changed" } } : scaffold))
        .rejects.toMatchObject({ name: "AccountingControlConflictError", details: { code: "identity_mismatch" } });
      expect(await snapshot()).toEqual(stable);
      return;
    }
    expect(await snapshot()).toEqual(before);
  }
  const claim = () => issue ? port.claimInvoiceIssues(1, { orderId: ids.order }) : port.claimInvoiceCorrections(1);
  const outbox = issue ? "accounting_invoice_issue_outbox" : "accounting_invoice_correction_outbox";
  if (arm === "correction legacy retry" || arm === "issue legacy retry") {
    await db.query(issue ? "SELECT public.accounting_invoice_issue_outbox_claim(1,300,$1,'accounting.issue.v2')" : "SELECT public.accounting_invoice_correction_outbox_claim(1,300,'accounting.correction.v2')", issue ? [ids.order] : []);
    await db.query(`UPDATE public.${outbox} SET next_attempt_at=now()-interval '1 second' WHERE id=$1`, [obligation]);
  }
  await db.query("SAVEPOINT seller_claim");
  const [first] = await claim();
  const legacy = arm === "old reversal" || arm === "correction legacy retry" || arm === "issue legacy retry";
  expect(first).toMatchObject({ outboxId: obligation, attemptCount: arm.endsWith("legacy retry") ? 2 : 1, seller: managedSeller, sellerRevision: "managed-first", sellerMode: legacy ? "legacy_fallback" : "frozen" });
  expect((await db.query(`SELECT status,attempt_count FROM public.${outbox} WHERE id=$1`, [obligation])).rows).toEqual([{ status: "processing", attempt_count: first!.attemptCount }]);
  if (arm === "rollback") {
    await db.query("ROLLBACK TO seller_claim");
    expect(await revisions()).toEqual([{ revision_ref: null, seller_facts: null, capture_generation: null }]);
    expect((await db.query(`SELECT status,attempt_count FROM public.${outbox} WHERE id=$1`, [obligation])).rows).toEqual([{ status: "pending", attempt_count: 0 }]);
    return;
  }
  expect(await revisions()).toEqual(arm === "old reversal" ? [] : [{ revision_ref: legacy ? null : "managed-first", seller_facts: legacy ? null : managedSeller, capture_generation: legacy ? null : 1 }]);
  await db.query(`UPDATE public.${outbox} SET next_attempt_at=now()-interval '1 second' WHERE id=$1`, [obligation]);
  revision = "managed-next";
  expect(await claim()).toMatchObject([{ outboxId: obligation, attemptCount: first!.attemptCount + 1,
    seller: legacy ? { ...managedSeller, name: "Changed seller" } : managedSeller, sellerRevision: legacy ? revision : "managed-first", sellerMode: legacy ? "legacy_fallback" : "frozen" }]);
  expect((await db.query(`SELECT status,attempt_count FROM public.${outbox} WHERE id=$1`, [obligation])).rows).toEqual([{ status: "processing", attempt_count: first!.attemptCount + 1 }]);
  expect(await revisions()).toEqual(arm === "old reversal" ? [] : [{ revision_ref: legacy ? null : "managed-first", seller_facts: legacy ? null : managedSeller, capture_generation: legacy ? null : 1 }]);
}, arm === "preissue reversal" ? "issue_requested" : "issued"));

// The M09 prefix above deliberately retains the original multi-reason proof.
it.each(["order_canceled", "order_refunded"] as const)("keeps one full correction with %s first", async first => seeded(async db => {
  await applyCorrectionUpgrade(db);
  const second = first === "order_canceled" ? "order_refunded" : "order_canceled";
  await prepareReversals(db, [first, second]);
  const port = managedPort(db);
  const claims = await port.claimInvoiceCorrections(10);
  expect(claims).toHaveLength(1);
  const current = claims[0]!;
  expect(current).toMatchObject({ correctionReason: first, attemptCount: 1, sellerRevision: "managed-first" });
  await requestReversal(db, second);
  expect(await claim(db)).toEqual([]);
  const success = { outboxId: current.outboxId, claimAttemptCount: 1, providerInvoiceId: "correction-one", providerInvoiceNumber: null, providerRaw: {} };
  await port.markInvoiceCorrectionSucceeded(success);
  await port.markInvoiceCorrectionSucceeded(success);
  expect(await requestReversal(db, first)).toMatchObject({ action: "corrected", replayed: true });
  expect((await db.query("SELECT correction_reason,status,attempt_count FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [ids.invoice])).rows)
    .toEqual([{ correction_reason: first, status: "succeeded", attempt_count: 1 }]);
  expect((await db.query("SELECT operation,count(*)::int n FROM public.accounting_invoice_operations WHERE invoice_id=$1 GROUP BY operation ORDER BY operation", [ids.invoice])).rows)
    .toEqual([{ operation: "correction_issued", n: 1 }, { operation: "reversal_requested", n: 2 }]);
  expect((await db.query("SELECT metadata->>'providerInvoiceId' id FROM public.accounting_invoice_delivery_outbox WHERE invoice_id=$1", [ids.invoice])).rows)
    .toEqual([{ id: "correction-one" }]);
}, "issued"));

async function applyCorrectionUpgrade(db: PoolClient) {
  await db.query(readFileSync("supabase/migrations/20261024185000_provider_refund_evidence.sql", "utf8"));
  await db.query(readFileSync("supabase/migrations/20261227140019_managed_full_correction.sql", "utf8"));
}

it("holds all historical duplicate attempts on upgrade, including late success and failure", async () => seeded(async db => {
  const [leased] = await claim(db);
  await requestReversal(db, "order_canceled");
  await applyCorrectionUpgrade(db);
  const snapshot = async () => (await db.query("SELECT * FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1 ORDER BY id", [ids.invoice])).rows;
  const before = await snapshot();
  expect(before).toHaveLength(2);
  expect(await claim(db)).toEqual([]);
  expect(await finish(db, leased.attemptCount)).toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) result", [ids.outbox])).rows[0].result)
    .toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
  expect(await snapshot()).toEqual(before);
  expect((await db.query("SELECT id FROM public.accounting_invoice_delivery_outbox WHERE invoice_id=$1", [ids.invoice])).rows).toEqual([]);
}));

it("keeps a historical partial scaffold out of the full worker", async () => seeded(async db => {
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET payload=$1 WHERE id=$2", [{ partial: true, amountCents: 500 }, ids.outbox]);
  await applyCorrectionUpgrade(db);
  expect(await claim(db)).toEqual([]);
  await expect(requestReversal(db, "order_canceled")).rejects.toMatchObject({ code: "23505" });
}));

it("keeps the first authorization during a lease, a parked failure and a different manual cause", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await applyCorrectionUpgrade(db);
  const port = managedPort(db);
  await db.query("SELECT public.accounting_invoice_request_correction($1,'review requested')", [ids.invoice]);
  expect(await claim(db)).toEqual([]);
  const manual = { invoiceId: ids.invoice, providerKind: "test_provider", reason: "finance full", payload: { manualAuthorization: "saved" } };
  const id = (await port.requestCorrectionScaffold(manual)).correctionOutbox.id;
  const [current] = await port.claimInvoiceCorrections(1);
  expect(current).toMatchObject({ outboxId: id, attemptCount: 1, payload: { manualAuthorization: "saved" } });
  await requestReversal(db, "order_canceled");
  await port.markInvoiceCorrectionFailed({ outboxId: id, claimAttemptCount: 1, retrySeconds: 30, error: { retryable: false } });
  await requestReversal(db, "order_refunded");
  expect(await port.requestCorrectionScaffold(manual)).toMatchObject({ correctionOutbox: { id, status: "failed" } });
  expect(await claim(db)).toEqual([]);
  expect((await db.query(`SELECT o.id,correction_reason,attempt_count,next_attempt_at='infinity'::timestamptz parked,
    payload->>'manualAuthorization' auth,revision_ref FROM public.accounting_invoice_correction_outbox o
    JOIN public.invoicing_managed_seller_revisions ON obligation_id=o.id`)).rows)
    .toEqual([{ id, correction_reason: manual.reason, attempt_count: 1, parked: true, auth: "saved", revision_ref: "managed-first" }]);
  for (const [command, code] of [
    [() => port.requestCorrectionScaffold({ ...manual, payload: { manualAuthorization: "different" } }), "23505"],
    [() => db.query("UPDATE public.accounting_invoice_correction_outbox SET invoice_id=gen_random_uuid()"), "55000"],
    [() => db.query("UPDATE public.accounting_invoice_correction_outbox SET payload='{}'"), "55000"],
    [() => db.query("UPDATE public.accounting_invoice_operations SET payload='{}' WHERE full_correction_key IS NOT NULL"), "55000"],
    [() => db.query("INSERT INTO public.accounting_invoice_correction_outbox(invoice_id,provider_kind,correction_reason) VALUES($1,'test_provider','duplicate')", [ids.invoice]), "23505"],
    [() => port.requestInvoiceReversalFromOrderStatus({ orderId: ids.order, idempotencyKey: "managed-order_canceled", reason: "order_canceled", providerKind: "test_provider", payload: { changed: true } }), "23505"],
    [() => port.requestCorrectionScaffold({ ...manual, providerKind: "different" }), "23505"],
  ] as const) {
    await db.query("SAVEPOINT rejected_command");
    await expect(command()).rejects.toMatchObject({ code });
    await db.query("ROLLBACK TO rejected_command");
  }
}, "accepted"));

it.each(["direct", "history", "sync"] as const)("checks signed credit evidence at %s settlement", async edge => seeded(async db => {
  const port = managedPort(db);
  const raw = { id: 42, kind: "correction", from_invoice_id: "parent", currency: "XTS", price_gross: "-5.00" };
  if (edge !== "history") await applyCorrectionUpgrade(db);
  const [work] = await claim(db);
  const credit = { outboxId: work.outboxId, claimAttemptCount: 1, providerInvoiceId: "42", providerInvoiceNumber: "K/1" };
  const settle = (providerRaw: Record<string, unknown>) => port.markInvoiceCorrectionSucceeded({ ...credit, providerRaw });
  if (edge === "history") {
    await settle(raw);
    await applyCorrectionUpgrade(db);
  } else if (edge === "sync") {
    await db.query(`SELECT public.accounting_record_provider_sync_event(
      'signed-credit',$1,'test_provider','signed-credit','correction.accepted',
      NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,now(),'signed-credit-hash',$2)`, [ids.invoice, raw]);
  }
  const before = await correctionState(db);
  await expect(settle(edge === "direct" ? raw : {})).rejects.toMatchObject({ causeCode: "accounting_invoice_correction_claim_inactive" });
  expect(await correctionState(db)).toEqual(before);
  if (edge === "history") {
    await expect(port.requestCorrectionScaffold({ invoiceId: ids.invoice, providerKind: "test_provider", reason: "full", payload: {} }))
      .rejects.toMatchObject({ code: "23505" });
  } else {
    expect((await db.query("SELECT id FROM public.accounting_invoice_delivery_outbox")).rows).toEqual([]);
  }
}));

it.each(["direct", "history", "sync"] as const)("accepts exact full credit at %s and replays without another delivery", async edge => seeded(async db => {
  const port = managedPort(db);
  const raw = { id: 42, kind: "correction", invoice_id: "parent", from_invoice_id: "parent", price_gross: "-10.8000" };
  if (edge !== "history") await applyCorrectionUpgrade(db);
  const [work] = await claim(db);
  const settle = (providerRaw: Record<string, unknown>) => port.markInvoiceCorrectionSucceeded({
    outboxId: work.outboxId, claimAttemptCount: 1, providerInvoiceId: "42", providerInvoiceNumber: "K/1", providerRaw,
  });
  const refuse = async (conflict: Record<string, unknown>) => {
    const before = await correctionState(db);
    await expect(settle(conflict)).rejects.toMatchObject({ causeCode: "accounting_invoice_correction_claim_inactive" });
    expect(await correctionState(db)).toEqual(before);
  };
  if (edge === "direct") {
    for (const price_gross of [null, {}, "bad", 10.8, "-10.801", "-10.79", "-10.81", "-" + "1".repeat(200)]) {
      await refuse({ price_gross });
    }
    for (const conflict of [{ id: 43 }, { kind: "invoice" }, { from_invoice_id: "other" }, { invoice_id: null }]) {
      await refuse({ ...raw, ...conflict });
    }
  } else if (edge === "sync") {
    const sync = (id: number) => db.query(`SELECT public.accounting_record_provider_sync_event(
      'full-credit',$1,'test_provider','full-credit','correction.accepted',
      NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,now(),'full-credit-hash',$2)`, [ids.invoice, { ...raw, id }]);
    await db.query("SAVEPOINT conflicting_sync");
    await sync(43);
    await refuse({});
    await db.query("ROLLBACK TO conflicting_sync");
    await sync(42);
  }
  await settle(raw);
  if (edge === "history") await applyCorrectionUpgrade(db);
  const settled = await correctionState(db);
  await refuse({ price_gross: "-5.00" });
  await settle({ price_gross: -10.8 });
  await settle({});
  expect(await correctionState(db)).toEqual(settled);
  expect((await db.query("SELECT id FROM public.accounting_invoice_delivery_outbox")).rows).toHaveLength(1);
}));

it("reuses automatic work for a later scaffold and settles a sync-first lease once", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await applyCorrectionUpgrade(db);
  const port = managedPort(db);
  await requestReversal(db, "order_canceled");
  const [current] = await port.claimInvoiceCorrections(1);
  const id = current!.outboxId;
  expect(await port.requestCorrectionScaffold({ invoiceId: ids.invoice, providerKind: "test_provider", reason: "full", payload: {} }))
    .toMatchObject({ correctionOutbox: { id, status: "processing" } });
  const sync = (payload: Record<string, unknown>) => db.query(`SELECT public.accounting_record_provider_sync_event(
      'sync-first-acceptance',$1,'test_provider','sync-first-acceptance','correction.accepted',
      NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,now(),'synthetic-sync-hash',$2)`, [ids.invoice, payload]);
  const receipt = { outboxId: id, claimAttemptCount: 1, providerInvoiceId: "sync-correction", providerInvoiceNumber: null, providerRaw: {} };
  await expect(port.markInvoiceCorrectionSucceeded({ ...receipt, providerRaw: { partial: true, amountCents: 500 } }))
    .rejects.toMatchObject({ causeCode: "accounting_invoice_correction_claim_inactive" });
  await db.query("SAVEPOINT partial");
  await sync({ partial: true, amountCents: 500 });
  await expect(port.markInvoiceCorrectionSucceeded(receipt)).rejects.toMatchObject({ causeCode: "accounting_invoice_correction_claim_inactive" });
  await expect(port.markInvoiceCorrectionFailed({ outboxId: id, claimAttemptCount: 1, error: {}, retrySeconds: 60 }))
    .rejects.toMatchObject({ causeCode: "accounting_invoice_correction_claim_inactive" });
  expect((await db.query("SELECT id FROM public.accounting_invoice_delivery_outbox")).rows).toEqual([]);
  await db.query("ROLLBACK TO partial");
  await sync({});
  await port.markInvoiceCorrectionSucceeded(receipt);
  await db.query("UPDATE public.accounting_invoice_delivery_outbox SET status='processing' WHERE invoice_id=$1", [ids.invoice]);
  await port.markInvoiceCorrectionSucceeded(receipt);
  expect((await db.query("SELECT status FROM public.accounting_invoice_delivery_outbox WHERE invoice_id=$1", [ids.invoice])).rows).toEqual([{ status: "processing" }]);
}, "issued"));

it("serializes the two causes and recovers a provider write once per original invoice", async () => {
  const race = new Pool({ connectionString: container!.connectionStringFor("correction_race") });
  const a = await race.connect(), b = await race.connect();
  try {
    await applyCorrectionUpgrade(a);
    await a.query("INSERT INTO public.clients(id,email) VALUES ($1,'pair@example.invalid')", [ids.client]);
    const pid = async (tx: PoolClient) => (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const left = await pid(a), right = await pid(b);
    const physical = new Map<string, string>();
    const provider = createTestAccountingProvider();
    const bridge = vi.spyOn(provider.correctionRecovery!, "createFullCorrection").mockImplementation(async (_snapshot, options) => {
      if (!options.recoveryLookupRequired) {
        physical.set(options.correctionRef, options.correctedProviderInvoiceId);
        throw new Error("response lost after acceptance");
      }
      if (physical.get(options.correctionRef) !== options.correctedProviderInvoiceId) throw new Error("unknown recovery");
      return { providerInvoiceId: "credit-" + options.correctedProviderInvoiceId, providerInvoiceNumber: null, raw: {} };
    });
    const port = managedPort(a);
    const work = () => runAccountingInvoiceCorrectionJob({ port, provider, env: {}, expectedProviderKind: "test_provider",
      config: readAccountingRuntimeConfig({ ACCOUNTING_CREATE_ENABLED: "true" }) });
    for (const first of [3796, 3797]) {
      const order = (await a.query(`INSERT INTO public.commerce_orders(client_id,order_number,status,currency,subtotal_cents,tax_cents,total_cents)
        VALUES($1,$2,'paid','XTS',7593,0,7593) RETURNING id`, [ids.client, String(first)])).rows[0].id;
      const invoice = (await a.query(`INSERT INTO public.accounting_invoices(order_id,order_ref,invoice_ref,status,currency,buyer_snapshot,
        order_snapshot,tax_snapshot,lines_snapshot,total_net_cents,total_gross_cents,provider_kind,provider_invoice_id,document_kind,ksef_required)
        VALUES($1,$2,$2,'issued','XTS','{}','{}','{}','[{"name":"Item","quantity":1,"totalGrossMinor":3796,"vatRate":"0"},
        {"name":"Item","quantity":1,"totalGrossMinor":3797,"vatRate":"0"}]',7593,7593,'test_provider',$2,'b2c_named',false) RETURNING id`,
      [order, "parent-" + first])).rows[0].id;
      const payment = (await a.query(`INSERT INTO public.commerce_payments(order_id,provider,status,amount_cents,currency)
        VALUES($1,'test_provider','succeeded',7593,'XTS') RETURNING id`, [order])).rows[0].id;
      const intent = (await a.query(`INSERT INTO public.commerce_payment_intents(target_kind,order_id,payment_id,status,amount_cents,currency)
        VALUES('one_time_order',$1,$2,'succeeded',7593,'XTS') RETURNING id`, [order,payment])).rows[0].id;
      const observe = (amount: number, status = "processed") => a.query(`INSERT INTO public.inbound_provider_events
        (payment_intent_id,provider,provider_event_id,event_type,amount_cents,currency,signature_verified,processing_status)
        VALUES($1,'test_provider',$2,'payment.refunded',$3,'XTS',true,$4)`, [intent, order + "-" + amount, amount, status]);
      const eventType = first === 3796 ? "commerce.order.refunded" : "accounting.order.reversal_requested";
      const handler = buildAccountingOrderReversalHandlers({ accountingPort: port, providerKind: "test_provider", enabled: true })
        .find(h => h.eventType === eventType)!;
      const dispatch = () => handler.handle({
        id: order, created_at: new Date().toISOString(), available_at: new Date().toISOString(), processed_at: null,
        aggregate_type: "commerce_order", aggregate_id: order, event_type: eventType, idempotency_key: order,
        status: "pending", attempts: 0, error: null, metadata: {},
        payload: { orderUuid: order, orderId: order, reason: "order_refunded", businessIdempotencyKey: "refund-" + order,
          sourceEvent: { id: order, eventType: "payment.refunded" } },
      }, new AbortController().signal);
      await observe(first);
      expect(await dispatch()).toMatchObject({ kind: "retry" });
      expect((await a.query("SELECT id FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [invoice])).rows).toEqual([]);
      await observe(7593 - first, "received");
      expect(await dispatch()).toMatchObject({ kind: "retry" });
      expect((await a.query("SELECT id FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [invoice])).rows).toEqual([]);
      await a.query("UPDATE public.inbound_provider_events SET processing_status='processed' WHERE payment_intent_id=$1", [intent]);
      await a.query("BEGIN");
      expect(await dispatch()).toMatchObject({ kind: "processed" });
      const competing = managedPort(b).requestInvoiceReversalFromOrderStatus({
        idempotencyKey: "cancel-" + order, orderId: order, reason: "order_canceled", providerKind: "test_provider",
      });
      try {
        await expect.poll(async () => (await a.query("SELECT $1=ANY(pg_blocking_pids($2)) waiting", [left, right])).rows[0].waiting).toBe(true);
      } finally { await a.query("COMMIT"); }
      expect(await competing).toMatchObject({ replayed: true });
      expect(await work()).toMatchObject({ checked: 1, updated: 0, failures: 1 });
      expect(await dispatch()).toMatchObject({ kind: "processed" });
      await a.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now() WHERE invoice_id=$1", [invoice]);
      expect(await work()).toMatchObject({ checked: 1, updated: 1, failures: 0 });
      expect(await work()).toMatchObject({ checked: 0 });
      expect((await a.query(`SELECT o.status,o.attempt_count,i.total_gross_cents,p.status payment,p.amount_cents,
        d.metadata->>'providerInvoiceId' delivery FROM public.accounting_invoice_correction_outbox o
        JOIN public.accounting_invoices i ON i.id=o.invoice_id JOIN public.commerce_payments p ON p.order_id=i.order_id
        JOIN public.accounting_invoice_delivery_outbox d ON d.invoice_id=i.id WHERE i.id=$1`, [invoice])).rows)
        .toEqual([{ status: "succeeded", attempt_count: 2, total_gross_cents: 7593, payment: "succeeded", amount_cents: 7593, delivery: "credit-parent-" + first }]);
    }
    // A competing partial document commits after reversal has started.
    // The parent lock must make that child visible to the decision.
    const original = (await a.query(`WITH target AS (
      INSERT INTO public.commerce_orders(client_id,order_number,status,currency,subtotal_cents,tax_cents,total_cents)
      VALUES($1,'partial-parent','paid','XTS',7593,0,7593) RETURNING id)
      INSERT INTO public.accounting_invoices(order_id,order_ref,invoice_ref,status,currency,buyer_snapshot,
        order_snapshot,tax_snapshot,lines_snapshot,total_net_cents,total_gross_cents,provider_kind,provider_invoice_id)
      SELECT id,'partial-parent','partial-parent','issued','XTS','{}','{}','{}','[]',7593,7593,'test_provider','partial-parent'
      FROM target RETURNING id,order_id`, [ids.client])).rows[0];
    await a.query("BEGIN");
    await a.query(`INSERT INTO public.accounting_invoices(order_id,order_ref,invoice_ref,status,currency,buyer_snapshot,
      order_snapshot,tax_snapshot,lines_snapshot,total_net_cents,total_gross_cents,provider_kind,correction_of_invoice_id)
      VALUES($1,'partial-parent','partial-child','draft','XTS','{}','{}','{}','[]',3796,3796,'test_provider',$2)`,
    [original.order_id, original.id]);
    const conflict = expect(managedPort(b).requestInvoiceReversalFromOrderStatus({
      orderId: original.order_id, idempotencyKey: "child-race", reason: "order_canceled", providerKind: "test_provider",
    })).rejects.toMatchObject({ code: "22023", message: "accounting_correction_requires_finance_review" });
    try {
      await expect.poll(async () => (await a.query("SELECT $1=ANY(pg_blocking_pids($2)) waiting", [left, right])).rows[0].waiting).toBe(true);
    } finally { await a.query("COMMIT"); }
    await conflict;
    expect((await a.query("SELECT id FROM public.accounting_invoice_correction_outbox WHERE invoice_id=$1", [original.id])).rows).toEqual([]);
    expect(physical.size).toBe(2);
    expect(bridge.mock.calls.map(([, options]) => options.recoveryLookupRequired)).toEqual([false,true,false,true]);
  } finally {
    await a.query("ROLLBACK");
    a.release(); b.release(); await race.end();
  }
});

async function correctionState(db: PoolClient) {
  return (await db.query(`SELECT
    (SELECT jsonb_agg(i ORDER BY id) FROM public.accounting_invoices i) invoices,
    (SELECT jsonb_agg(j ORDER BY id) FROM public.accounting_invoice_issue_outbox j) issues,
    (SELECT jsonb_agg(o ORDER BY id) FROM public.accounting_invoice_operations o) operations,
    (SELECT jsonb_agg(c ORDER BY id) FROM public.accounting_invoice_correction_outbox c) duties,
    (SELECT jsonb_agg(s ORDER BY obligation_id) FROM public.invoicing_managed_seller_revisions s) sellers,
    (SELECT jsonb_agg(d ORDER BY id) FROM public.accounting_invoice_delivery_outbox d) deliveries`)).rows;
}

it.each(["legacy seller", "current seller", "legacy direct", "current direct"])("replays a claimed scaffold without writes for %s", async origin => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  const port = managedPort(db);
  const seller = origin.endsWith("seller");
  const request = async (payload: Record<string, string>) => seller
    ? port.requestCorrectionScaffold({ invoiceId: ids.invoice, providerKind: "test_provider", reason: "finance full", payload })
    : (await db.query("SELECT public.accounting_invoice_request_correction_scaffold($1,'finance full',$2,'test_provider') r", [ids.invoice, payload])).rows[0].r;
  const saved = { manualAuthorization: "saved" };
  if (origin.startsWith("current")) {
    await applyCorrectionUpgrade(db);
    await db.query("SAVEPOINT premature");
    await expect(request({ ...saved, providerCreateIdentity: "invented" })).rejects.toMatchObject({ code: "22023" });
    await db.query("ROLLBACK TO premature");
  }
  const created = await request(saved);
  expect(created).not.toHaveProperty("replayed");
  const id = created.correctionOutbox.id;
  const [job] = await port.claimInvoiceCorrections(1);
  const providerCreateIdentity = "accounting-correction:" + id;
  expect(job).toMatchObject({ outboxId: id, attemptCount: 1, payload: { providerCreateIdentity } });
  if (origin.startsWith("legacy")) await applyCorrectionUpgrade(db);
  const before = await correctionState(db);
  const replay = { correctionOutbox: { id, invoiceId: ids.invoice, status: "processing" } };
  expect(await request(saved)).toMatchObject(replay);
  if (seller) expect(await request({ ...saved, providerCreateIdentity })).toEqual({ ...replay, replayed: true });
  for (const payload of [{ manualAuthorization: "changed" }, { ...saved, providerCreateIdentity: "different" }]) {
    await db.query("SAVEPOINT conflict");
    await expect(request(payload)).rejects.toMatchObject({ code: "providerCreateIdentity" in payload ? "22023" : "23505" });
    await db.query("ROLLBACK TO conflict");
  }
  expect(await correctionState(db)).toEqual(before);
}, "issued"));

it.each(["before void", "after issue"])("preserves an explicit absent parent at void, upgrading %s", async upgrade => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  const command = { orderId: ids.order, idempotencyKey: "void-before-issue", providerKind: "test_provider",
    reason: "order_canceled" as const, payload: { providerInvoiceId: null } };
  const reverse = managedPort(db).requestInvoiceReversalFromOrderStatus;
  if (upgrade === "before void") await applyCorrectionUpgrade(db);
  expect(await reverse(command)).toMatchObject({ action: "voided" });
  const other = { ...command, idempotencyKey: "other-void", reason: "order_refunded" as const };
  if (upgrade === "before void") expect(await reverse(other)).toMatchObject({ action: "voided" });
  await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1)", [ids.outbox]);
  if (upgrade === "after issue") await applyCorrectionUpgrade(db);
  await db.query("SAVEPOINT missing");
  await db.query("DELETE FROM public.accounting_invoice_operations WHERE operation='provider_invoice_created_after_reversal'");
  expect(await claim(db)).toEqual([]);
  await expect(reverse(command)).rejects.toMatchObject({ code: "23505" });
  await db.query("ROLLBACK TO missing");
  const pending = await correctionState(db);
  expect(await reverse(command)).toMatchObject({ action: "correction_requested", replayed: true });
  if (upgrade === "before void") expect(await reverse(other)).toMatchObject({ replayed: true });
  expect(await correctionState(db)).toEqual(pending);
  const claims = await claim(db);
  expect(claims).toHaveLength(1);
  await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1)", [claims[0].outboxId]);
  const settled = await correctionState(db);
  expect(await reverse(command)).toMatchObject({ action: "corrected", replayed: true });
  for (const change of [{ idempotencyKey: "new-command" }, { payload: {} }, { payload: { providerInvoiceId: "late" } }, { payload: { providerInvoiceId: "wrong" } }]) {
    await db.query("SAVEPOINT conflict");
    await expect(reverse({ ...command, ...change })).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO conflict");
  }
  expect(await correctionState(db)).toEqual(settled);
}, "issue_requested"));

// The previous writer kept only the last key. The same key and a changed
// key leave the same evidence when a retry overwrites the late parent ID.
it.each(["pending", "processing", "succeeded"].flatMap(status =>
  ["last-key", "first-key"].map(first => ({ status, first })),
))("holds an ambiguous $status correction for finance after $first → last-key", async ({ status, first }) => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  const reverse = managedPort(db).requestInvoiceReversalFromOrderStatus;
  const command = { orderId: ids.order, idempotencyKey: "last-key", providerKind: "test_provider",
    reason: "order_canceled" as const, payload: { providerInvoiceId: null } };
  expect(await reverse({ ...command, idempotencyKey: first })).toMatchObject({ action: "voided" });
  await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1)", [ids.outbox]);
  expect(await reverse(command)).toMatchObject({ action: "correction_requested" });
  const [duty] = (await db.query(`SELECT o.id, o.payload->'providerInvoiceId' AS parent,
    o.payload ? 'providerInvoiceId' AS explicit, i.provider_invoice_id AS issued,
    i.metadata->>'reversalIdempotencyKey' AS key FROM public.accounting_invoice_correction_outbox o
    JOIN public.accounting_invoices i ON i.id=o.invoice_id`)).rows;
  expect(duty).toMatchObject({ parent: null, explicit: true, issued: "late", key: "last-key" });
  const succeed = async () => (await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [duty.id])).rows[0].r;
  if (status !== "pending") expect(await claim(db)).toMatchObject([{ outboxId: duty.id, attemptCount: 1 }]);
  if (status === "succeeded") expect(await succeed()).toMatchObject({ ok: true, replayed: false });
  await applyCorrectionUpgrade(db);
  const before = await correctionState(db);
  expect(before[0].duties).toMatchObject([{ id: duty.id, status }]);
  expect(await claim(db)).toEqual([]);
  for (const input of [command, { ...command, idempotencyKey: "new-command", payload: {} },
    { ...command, idempotencyKey: "new-command", payload: { providerInvoiceId: "late" } }]) {
    await db.query("SAVEPOINT held");
    await expect(reverse(input)).rejects.toMatchObject(input === command
      ? { code: "23505", message: "invoicing_managed_parent_conflict", hint: expect.stringContaining("finance") }
      : { code: "23505", message: "accounting_correction_requires_finance_review" });
    await db.query("ROLLBACK TO held");
  }
  if (status !== "pending") {
    const held = { ok: false, code: "accounting_invoice_correction_claim_inactive" };
    expect(await succeed()).toMatchObject(held);
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [duty.id])).rows[0].r).toMatchObject(held);
  }
  expect(await correctionState(db)).toEqual(before);
}, "issue_requested"));

it.each(["before reversal", "after settlement", "after legacy retry"])("replays a late issue after refund drift, upgrading %s", async upgrade => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  if (upgrade === "before reversal") await applyCorrectionUpgrade(db);
  expect(await requestReversal(db, "order_refunded")).toMatchObject({ action: "voided" });
  if (upgrade === "before reversal") {
    await db.query("SAVEPOINT sync");
    await expect(db.query("SELECT public.accounting_invoice_record_ksef_status($1,NULL,'accepted')", [ids.invoice])).rejects.toMatchObject({ code: "40001" });
    await db.query("ROLLBACK TO sync");
  }
  const observe = (amount: number) => db.query(`INSERT INTO public.inbound_provider_events
    (payment_intent_id,provider,provider_event_id,event_type,amount_cents,currency,signature_verified,processing_status)
    SELECT id,'test_provider',$2,'payment.refunded',$3,'XTS',true,'processed' FROM public.commerce_payment_intents WHERE order_id=$1`,
    [ids.order, "event-" + amount, amount]);
  await observe(500);
  expect((await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1) r", [ids.outbox])).rows[0].r)
    .toMatchObject({ compensated: true });
  expect((await db.query(`SELECT i.provider_invoice_id,j.status issue,o.status correction
    FROM public.accounting_invoices i JOIN public.accounting_invoice_issue_outbox j ON j.invoice_id=i.id
    JOIN public.accounting_invoice_correction_outbox o ON o.invoice_id=i.id`)).rows)
    .toEqual([{ provider_invoice_id: "late", issue: "cancelled", correction: "pending" }]);
  if (upgrade === "before reversal") expect(await claim(db)).toEqual([]);
  await observe(580);
  if (upgrade === "after legacy retry") {
    expect(await requestReversal(db, "order_refunded")).toMatchObject({ action: "correction_requested" });
  }
  const [current] = await claim(db);
  const finishLate = async () => (await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [current.outboxId])).rows[0].r;
  expect(await finishLate()).toMatchObject({ ok: true, replayed: false });
  if (upgrade !== "before reversal") await applyCorrectionUpgrade(db);
  if (upgrade === "after legacy retry") {
    const settled = await correctionState(db);
    expect(await requestReversal(db, "order_refunded")).toMatchObject({ action: "corrected", replayed: true });
    expect(await correctionState(db)).toEqual(settled);
  }
  await observe(1);
  const before = await correctionState(db);
  expect(await finishLate()).toMatchObject({ ok: true, replayed: true });
  expect(await requestReversal(db, "order_refunded")).toMatchObject({ action: "corrected", replayed: true });
  for (const payload of [{ action: "changed" }, { reason: "changed" }, { changed: true }]) {
    await db.query("SAVEPOINT conflict");
    await expect(managedPort(db).requestInvoiceReversalFromOrderStatus({
      idempotencyKey: "managed-order_refunded", orderId: ids.order, reason: "order_refunded", providerKind: "test_provider", payload,
    })).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO conflict");
  }
  expect(await correctionState(db)).toEqual(before);
}, "issue_requested"));

it("retains the fiscal transition fence during correction and after settlement", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await applyCorrectionUpgrade(db);
  await requestReversal(db, "order_canceled");
  const snapshot = async () => (await db.query(`SELECT to_jsonb(i) invoice,to_jsonb(d) delivery
    FROM public.accounting_invoices i LEFT JOIN public.accounting_invoice_delivery_outbox d ON d.invoice_id=i.id`)).rows;
  const refuse = async () => {
    const before = await snapshot();
    await db.query("SAVEPOINT sync");
    await expect(db.query("SELECT public.accounting_invoice_record_ksef_status($1,NULL,'accepted')", [ids.invoice]))
      .rejects.toMatchObject({ code: "55000", message: "accounting_invoice_provider_status_transition_invalid" });
    await db.query("ROLLBACK TO sync");
    expect(await snapshot()).toEqual(before);
  };
  await refuse();
  const [current] = await claim(db);
  await refuse();
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [current.outboxId])).rows[0].r)
    .toMatchObject({ ok: true, replayed: false });
  await refuse();
}, "issued"));

it.each(["issued","issue_requested"])("checks an old reversal key on the %s parent before returning no_invoice", async initial => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  const port = managedPort(db);
  const original = { orderId: ids.order, idempotencyKey: "legacy-request", providerKind: "test_provider",
    reason: "order_canceled" as const, payload: { source: "original" } };
  await port.requestInvoiceReversalFromOrderStatus(original);
  await applyCorrectionUpgrade(db);
  expect(await port.requestInvoiceReversalFromOrderStatus(original)).toMatchObject({ replayed: true });
  for (const change of [{ payload: { source: "changed" } }, { orderId: ids.client }]) {
    await db.query("SAVEPOINT conflict");
    await expect(port.requestInvoiceReversalFromOrderStatus({ ...original, ...change })).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO conflict");
  }
  expect((await db.query("SELECT operation FROM public.accounting_invoice_operations")).rows).toEqual([{ operation: "reversal_requested" }]);
  expect(await port.requestInvoiceReversalFromOrderStatus({ ...original, orderId: ids.client, idempotencyKey: "unused-request" }))
    .toMatchObject({ action: "no_invoice" });
}, initial));

it("leaves an uncertain original delivery intact while the worker holds a correction lease", async () => seeded(async db => {
  await applyCorrectionUpgrade(db);
  await claim(db);
  await db.query(`INSERT INTO public.accounting_invoice_delivery_outbox(invoice_id,provider_kind,delivery_kind,status,metadata)
    VALUES($1,'test_provider','provider_email','uncertain','{"providerInvoiceId":"parent"}')`, [ids.invoice]);
  expect(await finish(db, 1)).toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
  expect((await db.query("SELECT status,metadata FROM public.accounting_invoice_delivery_outbox")).rows)
    .toEqual([{ status: "uncertain", metadata: { providerInvoiceId: "parent" } }]);
  expect((await db.query("SELECT status FROM public.accounting_invoice_correction_outbox")).rows).toEqual([{ status: "processing" }]);
}));

it.each(["settled", "seller", "direct", "reversals", "consistent", "receipt"] as const)(
  "checks the original scope on upgrade before reusing a %s correction", async origin => seeded(async db => {
    await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
    const port = managedPort(db);
    const partial = { partial: true, amountCents: 500 };
    const full = { partial: false, amountCents: 1080 };
    const reversal = { orderId: ids.order, reason: "order_canceled" as const, providerKind: "test_provider" };
    const scaffold = { invoiceId: ids.invoice, providerKind: "test_provider", reason: reversal.reason, payload: partial };
    if (origin === "direct") {
      await db.query("SELECT public.accounting_invoice_request_correction_scaffold($1,$2,$3,$4)",
        [ids.invoice, scaffold.reason, partial, scaffold.providerKind]);
    } else if (origin === "reversals" || origin === "consistent") {
      await port.requestInvoiceReversalFromOrderStatus({ ...reversal, idempotencyKey: "previous", payload: origin === "consistent" ? full : partial });
    } else {
      await port.requestCorrectionScaffold(origin === "receipt" ? { ...scaffold, payload: full } : scaffold);
    }
    if (origin === "settled" || origin === "receipt") {
      const [old] = await claim(db);
      await port.markInvoiceCorrectionSucceeded({ outboxId: old.outboxId, claimAttemptCount: 1,
        providerInvoiceId: "old-credit", providerInvoiceNumber: null, providerRaw: origin === "receipt" ? partial : {} });
    } else {
      await port.requestInvoiceReversalFromOrderStatus({ ...reversal, idempotencyKey: "later-command", payload: full });
      expect((await db.query("SELECT payload FROM public.accounting_invoice_correction_outbox")).rows[0].payload)
        .toMatchObject(full);
    }
    await applyCorrectionUpgrade(db);
    if (origin === "consistent") {
      expect(await claim(db)).toHaveLength(1);
      return;
    }
    expect(await claim(db)).toEqual([]);
    await db.query("SAVEPOINT finance");
    await expect(port.requestCorrectionScaffold({ ...scaffold, reason: "full", payload: full })).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO finance");
    expect((await db.query("SELECT id FROM public.accounting_invoice_operations WHERE full_correction_key IS NOT NULL")).rows).toEqual([]);
  }, "issued"),
);

it("retains a late invoice and holds a historical partial reversal for finance", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  await managedPort(db).requestInvoiceReversalFromOrderStatus({
    orderId: ids.order, idempotencyKey: "legacy-partial", reason: "order_refunded", providerKind: "test_provider",
    payload: { partial: true, amountCents: 500 },
  });
  await applyCorrectionUpgrade(db);
  expect((await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1) r", [ids.outbox])).rows[0].r)
    .toMatchObject({ compensated: true });
  expect(await claim(db)).toEqual([]);
  expect((await db.query(`SELECT i.provider_invoice_id,j.status issue,o.status correction
    FROM public.accounting_invoices i JOIN public.accounting_invoice_issue_outbox j ON j.invoice_id=i.id
    JOIN public.accounting_invoice_correction_outbox o ON o.invoice_id=i.id`)).rows)
    .toEqual([{ provider_invoice_id: "late", issue: "cancelled", correction: "pending" }]);
}, "issue_requested"));

it.each(["issued", "late", "legacy late"])("refuses to rebuild a lost %s correction after a claim", async origin => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  if (origin !== "legacy late") await applyCorrectionUpgrade(db);
  if (origin !== "issued") {
    await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  }
  await requestReversal(db, "order_canceled");
  if (origin !== "issued") {
    expect((await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1) r", [ids.outbox])).rows[0].r)
      .toMatchObject({ compensated: true });
    expect((await db.query("SELECT metadata ? 'managedDutyPending' pending FROM public.accounting_invoices")).rows).toEqual([{ pending: false }]);
  }
  const [leased] = await claim(db);
  const { payload, correction_reason: reason } = (await db.query("DELETE FROM public.accounting_invoice_correction_outbox RETURNING payload-'providerCreateIdentity' payload,correction_reason")).rows[0];
  if (origin === "legacy late") await applyCorrectionUpgrade(db);
  const before = await correctionState(db);
  for (const write of [
    () => requestReversal(db, "order_canceled"),
    () => requestReversal(db, "order_refunded"),
    ...[leased.outboxId, ids.outbox].map(id => () => db.query(`INSERT INTO public.accounting_invoice_correction_outbox(id,invoice_id,provider_kind,correction_reason,payload)
      VALUES($1,$2,'test_provider',$3,$4)`, [id, ids.invoice, reason, payload])),
  ]) {
    await db.query("SAVEPOINT restore");
    await expect(write()).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO restore");
  }
  expect(await claim(db)).toEqual([]);
  expect(await correctionState(db)).toEqual(before);
}, origin === "issued" ? "issued" : "issue_requested"));

it("rejects a restored zero-attempt duty even under its original claimed UUID", async () => seeded(async db => {
  await applyCorrectionUpgrade(db);
  await db.query("SAVEPOINT old_snapshot");
  const [leased] = await claim(db);
  const marker = (await db.query("SELECT metadata->>'managedCorrectionClaimId' ref FROM public.accounting_invoices")).rows[0].ref;
  expect(marker).toBe(leased.outboxId);
  await db.query("ROLLBACK TO old_snapshot");
  await db.query("UPDATE public.accounting_invoices SET metadata=metadata||jsonb_build_object('managedCorrectionClaimId',$1::text)", [marker]);
  const before = await correctionState(db);
  expect(await claim(db)).toEqual([]);
  expect(await correctionState(db)).toEqual(before);
}));

it("rolls back a late transition when compensation cannot be persisted", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await applyCorrectionUpgrade(db);
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  await requestReversal(db, "order_canceled");
  await db.query("ALTER TABLE public.accounting_invoice_correction_outbox ADD CONSTRAINT unavailable CHECK (false)");
  const before = await correctionState(db);
  await db.query("SAVEPOINT late");
  await expect(db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1)", [ids.outbox]))
    .rejects.toMatchObject({ code: "23514" });
  await db.query("ROLLBACK TO late");
  expect(await correctionState(db)).toEqual(before);
}, "issue_requested"));

it("holds an existing duty when a restored command names a different physical job", async () => seeded(async db => {
  await applyCorrectionUpgrade(db);
  await claim(db);
  await db.query(`INSERT INTO public.accounting_invoice_operations(invoice_id,provider_kind,operation,full_correction_key,payload)
    VALUES($1,'test_provider','reversal_requested','restored','{"reason":"order_canceled","action":"correction_requested","command":{},"outboxId":"b6400000-0000-4000-8000-000000000003"}')`, [ids.invoice]);
  const before = await correctionState(db);
  expect(await finish(db, 1)).toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [ids.outbox])).rows[0].r).toMatchObject({ ok: false });
  expect(await correctionState(db)).toEqual(before);
  await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 second'");
  expect(await claim(db)).toEqual([]);
}));

it("requires the original refund event proof after late issue across an upgrade", async () => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  expect(await managedPort(db).requestInvoiceReversalFromOrderStatus({
    idempotencyKey: "legacy-event", orderId: ids.order, reason: "order_refunded", providerKind: "test_provider",
    payload: { outboxEventId: "event-1", eventType: "commerce.order.refunded" },
  })).toMatchObject({ action: "voided" });
  await applyCorrectionUpgrade(db);
  expect((await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1) r", [ids.outbox])).rows[0].r)
    .toMatchObject({ compensated: true });
  const pending = await correctionState(db);
  expect(await claim(db)).toEqual([]);
  expect(await correctionState(db)).toEqual(pending);
  const observe = (amount: number) => db.query(`INSERT INTO public.inbound_provider_events
    (payment_intent_id,provider,provider_event_id,event_type,amount_cents,currency,signature_verified,processing_status)
    SELECT id,'test_provider',$2,'payment.refunded',$3,'XTS',true,'processed' FROM public.commerce_payment_intents WHERE order_id=$1`,
    [ids.order, "legacy-" + amount, amount]);
  await observe(500);
  expect(await claim(db)).toEqual([]);
  await observe(580);
  await db.query("SAVEPOINT missing_void");
  await db.query("DELETE FROM public.accounting_invoice_operations WHERE operation='reversal_requested'");
  expect(await claim(db)).toEqual([]);
  await db.query("ROLLBACK TO missing_void");
  const [job] = await claim(db);
  await db.query("SAVEPOINT drift");
  await db.query("DELETE FROM public.inbound_provider_events WHERE event_type='payment.refunded'");
  const leased = await correctionState(db);
  const settle = async () => (await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [job.outboxId])).rows[0].r;
  expect(await settle()).toMatchObject({ ok: false });
  expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [job.outboxId])).rows[0].r).toMatchObject({ ok: false });
  expect(await correctionState(db)).toEqual(leased);
  await db.query("ROLLBACK TO drift");
  expect(await settle()).toMatchObject({ ok: true, replayed: false });
  await observe(1);
  expect(await settle()).toMatchObject({ ok: true, replayed: true });
}, "issue_requested"));

it("parks a confirmed partial provider response without another attempt or delivery", async () => seeded(async db => {
  await applyCorrectionUpgrade(db);
  const provider = createTestAccountingProvider();
  const create = vi.spyOn(provider.correctionRecovery!, "createFullCorrection")
    .mockRejectedValueOnce(Object.assign(new Error("accounting_correction_amount_mismatch"), { kind: "blocked" }));
  const run = () => runAccountingInvoiceCorrectionJob({ port: managedPort(db), provider, env: {},
    config: readAccountingRuntimeConfig({ ACCOUNTING_CREATE_ENABLED: "true" }) });
  expect(await run()).toMatchObject({ failures: 1, updated: 0 });
  expect((await db.query(`SELECT status,last_error->>'kind' kind,next_attempt_at='infinity'::timestamptz parked
    FROM public.accounting_invoice_correction_outbox`)).rows).toEqual([{ status: "failed", kind: "blocked", parked: true }]);
  expect(await run()).toMatchObject({ checked: 0 });
  expect(create).toHaveBeenCalledOnce();
  expect((await db.query("SELECT status FROM public.accounting_invoices")).rows).toEqual([{ status: "correction_requested" }]);
  expect((await db.query("SELECT id FROM public.accounting_invoice_delivery_outbox")).rows).toEqual([]);
}));

it.each(["seller", "direct", "leased direct"])("holds a missing legacy sibling for %s reversals", async mode => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  const port = managedPort(db);
  const request = (reason: "order_canceled" | "order_refunded") => mode === "seller"
    ? requestReversal(db, reason)
    : db.query("SELECT public.accounting_invoice_request_reversal_from_order_status($1,$2,$3,'{}','test_provider')",
        ["legacy-" + reason, ids.order, reason]);
  await request("order_canceled");
  const [lost] = await port.claimInvoiceCorrections(1);
  await request("order_refunded");
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox WHERE id=$1", [lost!.outboxId]);
  if (mode === "seller") {
    await db.query("DELETE FROM public.accounting_invoice_operations WHERE payload->>'reason'='order_canceled'");
  }
  const survivor = mode === "leased direct" ? (await claim(db))[0] : null;
  await applyCorrectionUpgrade(db);
  const before = await correctionState(db);
  if (survivor) {
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [survivor.outboxId])).rows[0].r).toMatchObject({ ok: false });
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [survivor.outboxId])).rows[0].r).toMatchObject({ ok: false });
  }
  expect(await claim(db)).toEqual([]);
  expect(await correctionState(db)).toEqual(before);
}, "issued"));

it.each(["orphan", "reset", "matching", "incomplete", "metadata", "delivery"] as const)(
  "reconciles %s correction evidence before restarting an older installation", async mode => seeded(async db => {
    await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
    const port = managedPort(db);
    await db.query("SAVEPOINT initial_invoice");
    await requestReversal(db, "order_canceled");
    const [job] = await port.claimInvoiceCorrections(1);
    expect(job).toMatchObject({ sellerMode: "frozen", attemptCount: 1 });
    if (mode === "matching" || mode === "incomplete" || mode === "reset") {
      if (mode === "reset") {
        await db.query("UPDATE public.accounting_invoice_correction_outbox SET status='pending',attempt_count=0,payload=payload-'providerCreateIdentity'");
      } else {
        await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 second'");
        if (mode === "incomplete") await db.query("UPDATE public.invoicing_managed_seller_revisions SET seller_facts=NULL");
      }
      await applyCorrectionUpgrade(db);
      const retries = await port.claimInvoiceCorrections(1);
      expect(retries).toMatchObject(mode === "matching"
        ? [{ outboxId: job!.outboxId, attemptCount: 2, sellerMode: "frozen", sellerRevision: "managed-first" }] : []);
      return;
    }
    if (mode === "delivery") {
      await port.markInvoiceCorrectionSucceeded({ outboxId: job!.outboxId, claimAttemptCount: 1,
        providerInvoiceId: "credit", providerInvoiceNumber: "K/1", providerRaw: {} });
    }
    if (mode === "metadata") {
      await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
      await db.query("DELETE FROM public.accounting_invoice_operations");
      await db.query("DELETE FROM public.invoicing_managed_seller_revisions");
    } else {
      const table = mode === "delivery" ? "accounting_invoice_delivery_outbox" : "invoicing_managed_seller_revisions";
      const retained = (await db.query(`SELECT to_jsonb(row_data) body FROM public.${table} row_data`)).rows[0].body;
      await db.query("ROLLBACK TO initial_invoice");
      await db.query(`INSERT INTO public.${table} SELECT * FROM jsonb_populate_record(NULL::public.${table},$1)`, [retained]);
    }
    await applyCorrectionUpgrade(db);
    const before = await correctionState(db);
    await db.query("SAVEPOINT replay");
    await expect(requestReversal(db, "order_refunded")).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO replay");
    expect(await claim(db)).toEqual([]);
    expect(await correctionState(db)).toEqual(before);
  }, "issued"),
);

it.each(["job", "operation"])("keeps a retained late %s receipt when the parent was restored to void", async source => seeded(async db => {
  await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
  await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
  await requestReversal(db, "order_canceled");
  const invoke = () => db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1)", [ids.outbox]);
  await db.query("SAVEPOINT prior_issue");
  await invoke();
  await claim(db);
  const receipt = (await db.query("SELECT last_error FROM public.accounting_invoice_issue_outbox")).rows[0].last_error;
  const late = (await db.query("SELECT payload FROM public.accounting_invoice_operations WHERE operation='provider_invoice_created_after_reversal'")).rows[0].payload;
  await db.query("ROLLBACK TO prior_issue");
  if (source === "job") {
    await db.query("UPDATE public.accounting_invoice_issue_outbox SET last_error=$1", [receipt]);
  } else {
    await db.query(`INSERT INTO public.accounting_invoice_operations(invoice_id,operation,provider_kind,provider_ref,payload)
      VALUES($1,'provider_invoice_created_after_reversal','test_provider','late',$2)`, [ids.invoice, late]);
  }
  await applyCorrectionUpgrade(db);
  const before = await correctionState(db);
  await db.query("SAVEPOINT late");
  await expect(invoke()).rejects.toMatchObject({ code: "23505" });
  await db.query("ROLLBACK TO late");
  expect(await claim(db)).toEqual([]);
  expect(await correctionState(db)).toEqual(before);
}, "issue_requested"));

it.each(["issued", "manual", "pending", "leased", "conflict", "intact"])(
  "binds a retained correction sync operation to its processed event for %s", async mode => seeded(async db => {
    const fresh = mode === "issued" || mode === "manual";
    if (fresh) await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
    if (mode === "manual") await db.query("SELECT public.accounting_invoice_request_correction($1,'order_canceled')", [ids.invoice]);
    const leased = ["leased", "conflict", "intact"].includes(mode);
    if (leased) await claim(db);
    const eventType = leased ? "correction.accepted" : "correction.issued";
    if (mode === "issued" || mode === "leased") {
      await db.query(`SELECT public.accounting_record_provider_sync_event(
        'sync-restore',$1,'test_provider','restore',$2,NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,now(),'evidence','{}')`, [ids.invoice, eventType]);
    } else {
      await db.query(`SELECT public.accounting_record_provider_sync_event(
        'sync-restore',$1,'test_provider','restore',$2,NULL,NULL,NULL,NULL,'provider_webhook',NULL,NULL,'receipt',now(),'evidence','{}')`, [ids.invoice, eventType]);
    }
    if (mode === "conflict") await db.query("UPDATE public.accounting_provider_sync_events SET provider_upo_ref=NULL");
    else if (mode !== "intact") await db.query("DELETE FROM public.accounting_provider_sync_events");
    await applyCorrectionUpgrade(db);
    const before = await correctionState(db);
    if (fresh) {
      await db.query("SAVEPOINT request");
      await expect(requestReversal(db, "order_canceled")).rejects.toMatchObject({ code: "23505" });
      await db.query("ROLLBACK TO request");
      if (mode === "manual") {
        await db.query("SAVEPOINT insert_job");
        await expect(db.query(`INSERT INTO public.accounting_invoice_correction_outbox(invoice_id,provider_kind,correction_reason)
          VALUES($1,'test_provider','order_canceled')`, [ids.invoice])).rejects.toMatchObject({ code: "23505" });
        await db.query("ROLLBACK TO insert_job");
      }
    }
    if (leased) {
      await db.query("SAVEPOINT failure");
      expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [ids.outbox])).rows[0].r)
        .toMatchObject({ ok: mode === "intact" });
      await db.query("ROLLBACK TO failure");
      expect(await finish(db, 1)).toMatchObject({ ok: mode === "intact" });
      if (mode === "intact") {
        const settled = await correctionState(db);
        expect(await finish(db, 1)).toMatchObject({ ok: true, replayed: true });
        expect(await correctionState(db)).toEqual(settled);
        return;
      }
    }
    expect(await claim(db)).toEqual([]);
    expect(await correctionState(db)).toEqual(before);
  }, mode === "issued" ? "issued" : mode === "manual" ? "accepted" : "correction_requested"),
);

it.each(["original", "alias only", "lost original during lease"])(
  "requires the original void despite an event-free alias with the same reason (%s)", async mode => seeded(async db => {
    await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
    await db.query("INSERT INTO public.accounting_invoice_issue_outbox(id,invoice_id,provider_kind,status,attempt_count) VALUES($1,$2,'test_provider','processing',1)", [ids.outbox, ids.invoice]);
    const reverse = managedPort(db).requestInvoiceReversalFromOrderStatus;
    const original = { idempotencyKey: "original-void", orderId: ids.order, reason: "order_refunded" as const, providerKind: "test_provider" };
    expect(await reverse({ ...original, payload: mode === "original" ? {} : { outboxEventId: "refund" } })).toMatchObject({ action: "voided" });
    if (mode === "alias only") await db.query("DELETE FROM public.accounting_invoice_operations WHERE operation='reversal_requested'");
    await applyCorrectionUpgrade(db);
    expect(await reverse({ ...original, idempotencyKey: "alias-void" })).toMatchObject({ action: "voided" });
    expect((await db.query("SELECT public.accounting_invoice_issue_outbox_succeed($1,'late','FV/1','{}',1) r", [ids.outbox])).rows[0].r)
      .toMatchObject({ compensated: true });
    if (mode === "alias only") {
      const pending = await correctionState(db);
      expect(await claim(db)).toEqual([]);
      expect(await correctionState(db)).toEqual(pending);
      return;
    }
    if (mode === "lost original during lease") {
      await db.query(`INSERT INTO public.inbound_provider_events
        (payment_intent_id,provider,provider_event_id,event_type,amount_cents,currency,signature_verified,processing_status)
        SELECT id,'test_provider','refund','payment.refunded',1080,'XTS',true,'processed' FROM public.commerce_payment_intents WHERE order_id=$1`, [ids.order]);
    }
    const [job] = await claim(db);
    if (mode === "lost original during lease") {
      await db.query("DELETE FROM public.accounting_invoice_operations WHERE operation='reversal_requested' AND full_correction_key IS NULL");
      await db.query("DELETE FROM public.inbound_provider_events WHERE event_type='payment.refunded'");
    }
    const before = await correctionState(db);
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [job.outboxId])).rows[0].r)
      .toMatchObject({ ok: mode === "original" });
    if (mode !== "original") {
      expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [job.outboxId])).rows[0].r).toMatchObject({ ok: false });
      expect(await correctionState(db)).toEqual(before);
    }
  }, "issue_requested"),
);

it.each(["scaffold","legacy scaffold","automatic","direct first","bare claim"])(
  "keeps the original seller authority after restore for %s", async mode => seeded(async db => {
    await db.query("DELETE FROM public.accounting_invoice_correction_outbox");
    if (mode !== "legacy scaffold") await applyCorrectionUpgrade(db);
    const port = managedPort(db);
    const manual = { invoiceId: ids.invoice, providerKind: "test_provider", reason: "finance full", payload: { manualAuthorization: "saved" } };
    if (mode === "automatic") await requestReversal(db, "order_canceled");
    else if (mode === "direct first") {
      await db.query("SELECT public.accounting_invoice_request_reversal_from_order_status($1,$2,'order_canceled',$3,'test_provider')",
        ["direct-first", ids.order, { sellerObligationId: "untrusted" }]);
      await port.requestCorrectionScaffold(manual);
    } else await port.requestCorrectionScaffold(manual);
    const [job] = mode === "bare claim" ? await claim(db) : await port.claimInvoiceCorrections(1);
    expect(job).toMatchObject({ attemptCount: 1 });
    if (mode === "legacy scaffold") await applyCorrectionUpgrade(db);
    if (mode === "bare claim" || mode === "direct first") {
      await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 second'");
      expect(await port.claimInvoiceCorrections(1)).toMatchObject([{ sellerMode: "legacy_fallback", attemptCount: 2 }]);
      return;
    }
    expect(job).toMatchObject({ sellerMode: "frozen" });
    await db.query("DELETE FROM public.invoicing_managed_seller_revisions WHERE obligation_kind='correction'");
    const before = await correctionState(db);
    await db.query("SAVEPOINT request");
    await expect(requestReversal(db, "order_refunded")).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK TO request");
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_succeed($1,'credit','K/1','{}',1) r", [job.outboxId])).rows[0].r).toMatchObject({ ok: false });
    expect((await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,'{}',60,1) r", [job.outboxId])).rows[0].r).toMatchObject({ ok: false });
    expect(await correctionState(db)).toEqual(before);
    await db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 second'");
    expect(await port.claimInvoiceCorrections(1)).toEqual([]);
  }, "issued"),
);

it.each(["legacy parked","legacy retry","parked","second parked","second retry","ordinary retry","mixed retry"])(
  "distinguishes a consumed lease from a real retry for %s", async mode => seeded(async db => {
    const legacy = mode.startsWith("legacy") || mode === "mixed retry";
    const expire = () => db.query("UPDATE public.accounting_invoice_correction_outbox SET next_attempt_at=now()-interval '1 second'");
    if (!legacy) await applyCorrectionUpgrade(db);
    await claim(db);
    const generation = mode.startsWith("second") ? 2 : 1;
    if (generation === 2) {
      await expire();
      expect(await claim(db)).toMatchObject([{ attemptCount: 2 }]);
    }
    const error = mode.includes("parked") ? { kind: "blocked", retryable: false } : { attempt: 9, correctionAttempt: 12, message: "lost reply" };
    const fail = async (attempt: number) => (await db.query("SELECT public.accounting_invoice_correction_outbox_fail($1,$2,60,$3) r", [ids.outbox, error, attempt])).rows[0].r;
    expect(await fail(generation)).toMatchObject({ ok: true });
    if (legacy) await applyCorrectionUpgrade(db);
    if (mode === "ordinary retry" || mode === "mixed retry") {
      await expire();
      expect(await claim(db)).toMatchObject([{ attemptCount: 2 }]);
      expect(await fail(2)).toMatchObject({ ok: true });
      await expire();
      expect(await claim(db)).toMatchObject([{ attemptCount: 3 }]);
      expect(await finish(db, 3)).toMatchObject({ ok: true, replayed: false });
      expect(await finish(db, 3)).toMatchObject({ ok: true, replayed: true });
      return;
    }
    await db.query(`UPDATE public.accounting_invoice_correction_outbox SET status='processing',last_error='{}',next_attempt_at=now()+interval '5 minutes'`);
    const before = await correctionState(db);
    expect(await finish(db, generation)).toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
    expect(await fail(generation)).toMatchObject({ ok: false, code: "accounting_invoice_correction_claim_inactive" });
    expect(await correctionState(db)).toEqual(before);
    await expire();
    expect(await claim(db)).toEqual([]);
  }),
);
