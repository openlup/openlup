import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";

export const ledgerForward = /_tax_ledger_storage\.sql$/u;
export const capturedAt = "2026-11-29T12:00:00.123Z";
export const scope = { adapter: "fixture-pay", adapterVersion: "1.0", accountRef: "fixture:account", mode: "test" };

export async function seedLedgerParents(db: PoolClient) {
  const client = randomUUID(), order = randomUUID(), intent = randomUUID();
  const transition = randomUUID(), calculation = randomUUID();
  await db.query(readFileSync("tests/postgres/fixtures/paymentProvider/setup.sql", "utf8"));
  await db.query("INSERT INTO public.clients(id,email) VALUES ($1,$2)", [client, `${client}@example.invalid`]);
  await db.query("SELECT pg_temp.provider_order($1,$2,200)", [order, client]);
  await db.query("UPDATE public.commerce_orders SET status='paid' WHERE id=$1", [order]);
  await db.query(`INSERT INTO public.commerce_settlement_intents
    (id,order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at)
    VALUES ($1,$2,'fixture','settled',200,'XXX',$3,$4)`, [intent, order, `open:${order}`, capturedAt]);
  await db.query(`INSERT INTO public.commerce_settlement_transitions
    (id,intent_id,from_status,to_status,outcome,idempotency_key,occurred_at)
    VALUES ($1,$2,'created','settled','succeeded',$3,$4)`, [transition, intent, `settle:${order}`, capturedAt]);
  await db.query("INSERT INTO public.tax_calculations(calculation_id,state) VALUES ($1,'erased')", [calculation]);
  return { order, transition, calculation };
}

export const insertSale = `INSERT INTO public.tax_transactions
  (order_id,calculation_id,settlement_transition_id,capture_evidence_ref,installation_ref,scope,
   disposition,state,currency,paid_minor,captured_at,tax_date,fiscal_valid_until)
  VALUES ($1,$2,$3,'capture:fixture','fixture:installation',$4,'required','pending','XXX',200,
    $5,'2026-11-29T10:00:00Z','2026-11-30T00:00:00Z')`;

export const insertAdmissionCase = `INSERT INTO public.tax_reporting_cases
  (case_key,order_id,settlement_transition_id,calculation_id,reason,state,attempts,revision,opened_at)
  VALUES ('tax-admission.v1.' || $1::uuid::text,$1,$2,$3,'evidence_erased','open',0,9007199254740993,$4)`;

export const insertCoverageCase = `INSERT INTO public.tax_reporting_cases
  (case_key,calculation_id,reason,state,attempts,revision,opened_at)
  VALUES ('tax-coverage.v1.' || $1::uuid::text,$1,'coverage_inconsistent','open',1,1,$2)`;
