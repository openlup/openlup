import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createPostgresPurchaseRenewalWriter } from "@openlup/platform/subscriptions";
import { createPostgresCustomerOrderHistoryReadStore } from "@openlup/platform/account-support";
import { paidOrderState } from "../../examples/neutral-store/host/acquisition-predecessors.ts";
import type { LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

/** A separate runtime session repairs the optional template after the SQL attachment.
 * Removing today's extra and changing tomorrow's offer must never rewrite the purchase. */
export async function assertCheckoutPurchaseTemplate(env: LifecycleInstallation, orderId: string, subscriptionId: string,
  customer: string, ordinal: number) {
  const { owner, runtime } = env;
  const principalId = randomUUID();
  await owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [customer, principalId]);
  const account = (actor = principalId) => createPostgresCustomerOrderHistoryReadStore(runtime, {
    principalId: actor, clientId: customer, readInvoiceSummaries: async () => new Map(),
  });
  const archived = ordinal === 1;
  const change = archived
    ? "UPDATE public.catalog_skus SET status=$1 WHERE sku='CHECK-B'"
    : `UPDATE public.price_entries p SET unit_price_minor=$1 FROM public.catalog_skus k
      WHERE k.sku='CHECK-A' AND p.variant_id=k.id AND p.mode='subscription'`;
  expect((await owner.query(change, [archived ? "archived" : 130])).rowCount).toBe(1);
  try {
    const writer = createPostgresPurchaseRenewalWriter(runtime);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await writer.complete(orderId)).toMatchObject({ subscriptionId, replayed: true });
    }
    const template = await runtime.query(`SELECT sku.sku,l.quantity,l.unit_price_minor::int AS price,l.sort_order,
      s.price_list_id IS NOT NULL AS resolved FROM public.subscription_lines l
      JOIN public.catalog_skus sku ON l.variant_id=sku.id JOIN public.subscriptions s ON s.id=l.subscription_id
      WHERE s.id=$1`, [subscriptionId]);
    expect(template.rows).toEqual([{ sku: "CHECK-A", quantity: 1, price: 90, sort_order: ordinal - 1, resolved: archived }]);
    expect((await owner.query(`SELECT
      (SELECT count(*)::int FROM public.commerce_settlement_intents WHERE order_id=$1 AND status='settled') AS settlements,
      (SELECT count(*)::int FROM public.subscription_activations WHERE order_id=$1 AND state='active') AS activations,
      (SELECT count(*)::int FROM public.subscription_renewal_attachments WHERE order_id=$1 AND completed_at IS NOT NULL) AS attachments,
      (SELECT count(*)::int FROM public.commerce_order_items WHERE order_id=$1) AS items`, [orderId])).rows)
      .toEqual([{ settlements: 1, activations: 1, attachments: 1, items: 2 }]);
    expect(await account(randomUUID()).readCustomerOrder(customer, orderId)).toBeNull();
    const order = await account().readCustomerOrder(customer, orderId);
    const recurring = { lineKey: "cycle", mode: "subscription", sku: "CHECK-A", quantity: 1 };
    const once = { lineKey: "today", mode: "one_time", sku: archived ? "CHECK-B" : "CHECK-A", quantity: 1 };
    const expected = archived ? [recurring, once] : [once, recurring];
    expect(order).toMatchObject({ total_cents: 190, purchase_lines: expected });
    expect(await paidOrderState(runtime, orderId)).toEqual({ purchaseLines: expected });
    expect((await account().readOrderLines(orderId)).map(line => [line.line_key, line.purchase_mode, line.unit_price_cents]))
      .toEqual(expected.map(line => [line.lineKey, line.mode, line.mode === "subscription" ? 90 : 100]));
  } finally {
    await owner.query(change, [archived ? "active" : 90]);
  }
}
