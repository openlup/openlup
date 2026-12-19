import { createHash } from "node:crypto";
import { z } from "zod";
import { nativeInstant } from "./nativeInstant.js";
import type { NativeRenewalPurchaseFacts } from "./nativePurchaseRenewal.js";
import { assertActivationEditWindowHours, bestEffortNativePurchaseTemplate, resolveNativePurchasePriceList } from "./nativePurchasePriceList.js";
import { nativeRenewalTermsSchema } from "./nativeRenewalTerms.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

const response = z.object({
  activation: z.record(z.string(), z.unknown()),
  groups: z.array(z.object({
    cadenceDays: z.number().int().positive(),
    sourceOrdinals: z.array(z.number().int().positive()).min(1),
    status: z.enum(["pending", "active", "refund_required", "refunded"]),
    failureCode: z.string().nullable(),
    subscriptionId: z.uuid().nullable(),
    cycleId: z.uuid().nullable(),
  })).min(2),
});

/** @experimental Trusted host for sandbox and scoped test-card orders. Use independent commits for registration and resumption.
 * The single paid order and its acceptance cover every group in the receipt. */
export async function activateNativePurchaseGroups(executor: SubscriptionQueryExecutor, input: {
  orderId: string; idempotencyKey: string; capturedReference: string; facts: NativeRenewalPurchaseFacts;
  editWindowHours?: number;
}) {
  assertActivationEditWindowHours(input.editWindowHours);
  if (Object.hasOwn(input.facts, "renewalTerms")) nativeRenewalTermsSchema.parse(input.facts.renewalTerms);
  const fingerprint = createHash("sha256").update(input.capturedReference).digest("hex");
  await executor.query("SELECT public.subscription_register_purchase_groups($1::text,$2::uuid,$3::text,$4::integer,$5::jsonb)",
    [input.idempotencyKey, input.orderId, fingerprint, input.editWindowHours ?? null, JSON.stringify({
      ...input.facts, unattendedChargeAuthorizedAt: nativeInstant(input.facts.unattendedChargeAuthorizedAt),
    })]);
  return resumeNativePurchaseGroups(executor, input.orderId);
}

/** @experimental Retry registered duties without replaying purchase payment or consulting the current offer.
 * Earlier interruptions before registration require the original purchase facts. */
export async function resumeNativePurchaseGroups(executor: SubscriptionQueryExecutor, orderId: string) {
  const { activation, groups } = response.parse((await executor.query(
    "SELECT public.subscription_resume_purchase_groups($1::uuid) AS result", [orderId])).rows[0]?.result);
  if (typeof activation.activatedAt === "string") activation.activatedAt = nativeInstant(activation.activatedAt);
  // SKU editors can use an unambiguous admitted price list. Renewal never depends
  // on this optional lookup or projects a virtual bundle as independently editable SKUs.
  for (const group of groups) {
    if (!group.subscriptionId) continue;
    await bestEffortNativePurchaseTemplate(executor, async () => {
      const eligible = await executor.query(`SELECT 1 FROM public.subscriptions s
        JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
        WHERE s.id=$1 AND s.template_version=1 AND s.price_list_id IS NULL AND s.currency_code IS NULL
          AND t.bundle_template IS NULL`, [group.subscriptionId]);
      if (!eligible.rows.length) return;
      const context = await resolveNativePurchasePriceList(executor, orderId, group.sourceOrdinals);
      if (context.priceListId) await executor.query(`UPDATE public.subscriptions SET price_list_id=$2,currency_code=$3
        WHERE id=$1 AND template_version=1 AND price_list_id IS NULL AND currency_code IS NULL`,
      [group.subscriptionId, context.priceListId, context.currency]);
      if (context.reason) console.warn("subscription_price_list_unresolved", context.reason);
    });
  }
  return { activation, groups, renewalAttachment: groups.every(group => group.status === "active" || group.status === "refunded")
    ? "complete" as const : "pending" as const };
}

const refund = z.object({
  status: z.enum(["refund_required", "refunded"]),
  lines: z.array(z.object({ sourceOrdinal: z.number().int().positive(), quantity: z.number().int().positive() })),
});

/** @experimental Operator-only irreversible decision for an unactivated group. Return remaining
 * paid units for the order refund port. Call again after verified reconciliation.
 * This command itself never contacts a payment provider. */
export async function resolveNativePurchaseGroupRefund(executor: SubscriptionQueryExecutor, orderId: string, cadenceDays: number) {
  return refund.parse((await executor.query("SELECT public.subscription_purchase_group_refund($1::uuid,$2::integer) AS result",
    [orderId, cadenceDays])).rows[0]?.result);
}

const simulation = z.object({
  kind: z.literal("sandbox_group_refund"), simulationId: z.uuid(), simulatedAt: z.string(),
  orderId: z.uuid(), cadenceDays: z.number().int().positive(), currency: z.string(),
  amountMinor: z.number().int().positive(), positions: z.array(z.object({
    sourceOrdinal: z.number().int().positive(), lineKey: z.string(), quantity: z.number().int().positive(),
    amountMinor: z.number().int().nonnegative(), vatRateBps: z.number().int().nonnegative(),
    netDeltaMinor: z.number().int().nonpositive(), taxDeltaMinor: z.number().int().nonpositive(),
  })).min(1),
});

/** @experimental Explicit simulator-only completion of a previously fenced group. One
 * receipt per order and cadence. No bank, provider or tax authority effect. */
export async function simulateNativePurchaseGroupRefund(executor: SubscriptionQueryExecutor, orderId: string, cadenceDays: number) {
  return simulation.parse((await executor.query("SELECT public.subscription_simulate_group_refund($1::uuid,$2::integer) AS result",
    [orderId, cadenceDays])).rows[0]?.result);
}
