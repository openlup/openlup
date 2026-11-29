import { PostgresTransferError, type TransferObjectInventory } from "@openlup/platform/portability";
import type { createS3TransferObjectSource, S3SourceReferenceSnapshot, S3TransferObjectCensus } from "../s3/transferObjectSource.js";

export type ManagedRow = Record<string, unknown>;
export type ManagedDisposition = "requires-active-mapping" | "retained-history" | "unsupported-empty" |
  "credential-excluded" | "service-installation-history";

export interface ManagedSourceCapture {
  sourceId: string;
  observation: { cluster: string; database: string; login: string; snapshot: string };
  dispositions: { relation: string; rows: number; disposition: ManagedDisposition; reason: string }[];
  sha256: string;
}

export type ManagedS3Source = ReturnType<typeof createS3TransferObjectSource>;

export interface ManagedStorageProjection {
  bucket: string;
  source: ManagedS3Source;
  inventory: TransferObjectInventory;
  census: S3TransferObjectCensus & {
    referenceSnapshotId: string;
    features: S3SourceReferenceSnapshot["features"];
    obligations: S3SourceReferenceSnapshot["obligations"];
  };
}

// The positive managed profile is finite. A nonempty relation outside this
// inventory refuses; a source schema change never silently becomes an archive.
export const active = new Set([
  "public.clients", "public.admin_users", "public.subscriptions", "public.subscription_cycles",
  "public.subscription_events", "public.subscription_lines", "public.commerce_orders", "public.commerce_order_items",
  "public.commerce_payments", "public.commerce_payment_intents", "public.commerce_payment_attempts",
  "public.outbox_events", "public.commerce_payment_state_transitions", "public.communication_permissions",
  "public.subscription_price_agreements", "public.commerce_payment_method_refs",
  "public.identity_privacy_erasures", "public.customer_subject_lifecycle_events",
  "public.catalog_products", "public.catalog_skus", "public.price_lists", "public.price_entries",
]);

export const history = new Set([
  "public.admin_audit_events", "public.customer_subject_lifecycle_events", "public.commerce_payment_reconciliation_runs",
  "public.payment_provider_settlement_batches", "public.payment_provider_settlement_items",
  "public.accounting_invoice_operations", "public.accounting_invoice_issue_outbox", "public.accounting_invoice_correction_outbox",
  "public.accounting_invoice_delivery_outbox", "public.communication_delivery_events",
  "public.communication_provider_events", "public.communication_email_deliveries",
  "public.subscription_dunning_cases", "public.subscription_dunning_notifications",
  "public.commerce_payment_state_transitions", "public.payment_external_refs",
  "public.commerce_payment_attempts", "public.subscription_price_agreements",
  "public.accounting_invoices", "public.commerce_idempotency_keys",
  "public.communication_contacts", "public.communication_contact_links", "public.communication_permission_events",
]);

// The pinned baseline does not hold these two; the identity mapping reads them when a source does.
export const absentFromBaseline = new Set(["public.identity_privacy_erasures", "public.customer_subject_lifecycle_events"]);

export const installation = new Set(["auth.schema_migrations", "storage.migrations", "public.schema_migrations",
  "_realtime.extensions", "_realtime.schema_migrations", "_realtime.tenants", "realtime.schema_migrations",
  "supabase_functions.migrations", "supabase_migrations.schema_migrations"]);

// Only these immutable registrations are installation metadata. They have no
// business-row projection and never enter the retained restore packet.
export const channelDormantRegistrations: Readonly<Record<string, string>> = {
  "channel.purchase-source.v1": "Immutable accepted channel purchase capture is retained evidence, not a dispatcher command or provider ACK.",
  "channel.purchase-line.v1": "Immutable scoped purchased-line claims preserve one paid obligation across provider form aliases; no dispatcher effect is registered.",
  "channel.pull-page.v1": "Immutable captured provider pages and original cursor receipts remain evidence; page presence never proves journal completeness.",
};

export const credentials = new Set([
  "auth.sessions", "auth.refresh_tokens", "auth.flow_state", "auth.one_time_tokens", "auth.identities",
  "auth.mfa_factors", "auth.mfa_challenges", "auth.mfa_amr_claims", "auth.audit_log_entries",
]);

export const metadata = new Set(["auth.users", "storage.buckets", "storage.objects"]);
export const storageRelations = new Set(["storage.buckets", "storage.objects"]);

export const stateClass = new Set(["public.payment_provider_settlement_batches",
  "public.payment_provider_settlement_items", "public.commerce_idempotency_keys", "public.payment_external_refs",
  "public.commerce_payments", "public.commerce_payment_intents", "public.commerce_payment_attempts",
  "public.commerce_payment_state_transitions"]);

export const priceListEligibility = "snapshot.price_list_eligibility";

export function attemptLinks(
  intent: ManagedRow,
  payment: ManagedRow,
  attempt: ManagedRow | undefined,
  transition: ManagedRow | undefined,
): boolean {
  return !!attempt && !!transition && attempt.payment_intent_id === intent.id && attempt.payment_id === payment.id
    && attempt.amount_cents === intent.amount_cents && attempt.currency === intent.currency
    && payment.amount_cents === intent.amount_cents && payment.currency === intent.currency
    && attempt.provider === payment.provider
    && (payment.provider_payment_id === null || intent.provider_payment_id === null
      || payment.provider_payment_id === intent.provider_payment_id)
    && (intent.active_attempt_id === null || intent.active_attempt_id === attempt.id)
    && (transition.payment_attempt_id === null || transition.payment_attempt_id === attempt.id);
}

export function checkedTerminalUnpaid(intent: ManagedRow | undefined, all: Map<string, ManagedRow[]>): boolean {
  if (!intent || !["failed", "cancelled", "expired"].includes(String(intent.status))) return false;
  const payment = all.get("public.commerce_payments")?.find(row => row.id === intent.payment_id);
  const linkedIntents = all.get("public.commerce_payment_intents")?.filter(row => row.payment_id === intent.payment_id) ?? [];
  const order = all.get("public.commerce_orders")?.find(row => row.id === intent.order_id);
  const attempts = all.get("public.commerce_payment_attempts")?.filter(row => row.payment_intent_id === intent.id) ?? [];
  const transitions = all.get("public.commerce_payment_state_transitions")?.filter(row => row.payment_intent_id === intent.id) ?? [];
  const items = all.get("public.payment_provider_settlement_items") ?? [];
  return !!payment && !!order && linkedIntents.length === 1
    && payment.order_id === intent.order_id && payment.status === intent.status
    && intent.target_kind === "one_time_order" && intent.subscription_id === null && intent.subscription_cycle_id === null
    && intent.amount_cents === order.total_cents && intent.currency === order.currency
    && order.status === "pending_payment" && intent.active_attempt_id === null
    && attempts.length === 1 && attempts[0]?.status === intent.status
    && transitions.length === 1 && transitions[0]?.to_status === intent.status
    && attemptLinks(intent, payment, attempts[0], transitions[0])
    && !items.some(item => item.payment_intent_id === intent.id || item.payment_id === payment.id);
}

export function archiveState(
  relation: string,
  row: ManagedRow,
  expiredReceipts: ReadonlySet<unknown>,
  all: Map<string, ManagedRow[]>,
): boolean {
  if (relation === "public.payment_provider_settlement_batches") return row.status === "reconciled";
  if (relation === "public.payment_provider_settlement_items") return row.status === "matched";
  if (relation === "public.commerce_idempotency_keys") return row.status === "completed" && expiredReceipts.has(row.id);
  if (["public.commerce_payments", "public.commerce_payment_intents", "public.commerce_payment_attempts",
    "public.commerce_payment_state_transitions"].includes(relation)) {
    const intent = relation === "public.commerce_payment_intents" ? row
      : all.get("public.commerce_payment_intents")?.find(value => value.id === row.payment_intent_id
        || relation === "public.commerce_payments" && value.payment_id === row.id);
    return intent?.status !== "failed" && checkedTerminalUnpaid(intent, all);
  }
  if (relation === "public.payment_external_refs") {
    const payment = all.get("public.commerce_payments")?.find(value => value.id === row.payment_id);
    const intents = all.get("public.commerce_payment_intents")?.filter(value => value.payment_id === row.payment_id) ?? [];
    const refs = all.get(relation)?.filter(value => value.payment_id === row.payment_id) ?? [];
    if (!payment || intents.length !== 1 || refs.length !== 1 || row.provider_kind !== payment.provider
      || payment.provider_payment_id !== null && payment.provider_payment_id !== row.provider_payment_id
      || intents[0]!.provider_payment_id !== null && intents[0]!.provider_payment_id !== row.provider_payment_id) return false;
    const intent = intents[0]!;
    return intent.status === "succeeded" && payment.status === "succeeded"
        && intent.provider_payment_id === row.provider_payment_id
      || checkedTerminalUnpaid(intent, all);
  }
  return false;
}

export function fail(code: ConstructorParameters<typeof PostgresTransferError>[0], relation?: string): never {
  throw new PostgresTransferError(code, relation);
}

export const quoted = (value: string): string => value.length <= 63 && !value.includes("\0")
  ? `"${value.replaceAll('"', '""')}"` : fail("invalid_input");

// The exact decimal a JSON number's text denotes, so a rounded number cannot compare equal.
const decimal = (text: string): string => {
  const [mantissa = "", exponent = "0"] = text.toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.replace("-", "").split(".");
  const digits = (whole + fraction).replace(/^0+/, ""), kept = digits.replace(/0+$/, "");
  if (!kept) return "0";
  return `${text.startsWith("-") ? "-" : ""}${kept}e${Number(exponent) - fraction.length + digits.length - kept.length}`;
};

// A number a double cannot hold would reach the target rounded, and restore's census sees only the rounded value.
export const exactNumbers = (relation: string) => (_key: string, value: unknown, context?: { source?: string }): unknown => {
  if (typeof value === "number" && (!context?.source || decimal(context.source) !== decimal(String(value))))
    fail("invalid_input", relation);
  return value;
};
