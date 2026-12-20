import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { bundleFixture } from "./checkoutBundleFixture.js";
import { truth, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

type GroupDatabase = Pick<LifecycleInstallation, "owner" | "runtime">;

export async function groupDraft(env: GroupDatabase) {
  const f = await bundleFixture(env);
  const sku = await f.component();
  const code = await f.offer({ [sku]: 2 }, 7799, "subscription");
  const order = await f.purchase([
    { lineKey: "extra", mode: "one_time", quantity: 1, sku },
    { lineKey: "pair", mode: "subscription", quantity: 1, bundle: { code } },
    { lineKey: "loose", mode: "subscription", quantity: 1, sku },
  ]);
  const shippingTerms = { version: "shipping-threshold.v1" as const, currency: f.currency, freeThresholdMinor: 6000, flatMinor: 500 };
  const renewalGroups = [
    { cadenceDays: 28, lineKeys: order.draft.context.bundleAllocations.map(part => part.lineKey),
      productMinor: 7799, shippingMinor: 0, totalMinor: 7799 },
    { cadenceDays: 56, lineKeys: ["loose"], productMinor: 3900, shippingMinor: 500, totalMinor: 4400 },
  ];
  Object.assign(order.draft.context, { renewalGroups, shippingTerms });
  return { ...order, renewalGroups, shippingTerms, f };
}

export async function paidGroupOrder(env: GroupDatabase, at = new Date().toISOString(), accept = true) {
  const { runtime } = env;
  const { submit, draft, key, shippingTerms, renewalGroups, f } = await groupDraft(env);
  Object.assign(draft.context, { termsDisclosure: {
    disclosureVersion: "groups-v1", renderedDisclosure: JSON.stringify(renewalGroups), pricingMode: "gross_fixed", acceptedAt: at,
  } });
  const { orderId } = await submit();
  await createPostgresDestinationPort(runtime).registerOrder({ orderId, idempotencyKey: randomUUID(), now: at,
    address: { recipientName: "Buyer", line1: "Example street", city: "Example", postalCode: "00000", country: "ZZ" } });
  await runtime.query("SELECT public.subscription_declare_provisional_activation($1,$2,28,$3)", [randomUUID(), orderId, at]);
  if (accept) await runtime.query("SELECT public.subscription_terms_acceptance_record($1,$2,NULL,'groups-v1',$3,'gross_fixed',$4)",
    [f.clientId, orderId, JSON.stringify(renewalGroups), at]);
  const intent = (await runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
    [randomUUID(), orderId, draft.totals.totalGross.amountMinor, f.currency, at])).rows[0].result.settlement.id;
  const simulator = createPostgresSandboxPaymentSimulator(runtime, truth);
  expect(await captureSandboxPurchase(simulator, { settlementIntentId: intent, key, at })).toMatchObject({ status: 200 });
  const settled = (await runtime.query("SELECT external_ref,id FROM public.commerce_settlement_intents WHERE id=$1", [intent])).rows[0];
  const lines = draft.lines.flatMap((line, index) => draft.context.purchaseSelection.lines[index]!.mode === "subscription"
    ? [{ lineOrdinal: index + 1, sku: line.sku, quantity: line.quantity, unitAmountMinor: line.unitPriceGross.amountMinor }] : []);
  const attempt = await simulator.readAttempt({ settlementIntentId: intent });
  if (!attempt) throw new Error("Missing captured attempt");
  const facts = { settlementChannelKey: "sandbox", ...attempt.methodFacts, stockSourceKey: f.stockSourceKey,
    templateId: "checkout-template", cadenceDays: 28, currency: f.currency, lines, shippingAmountMinor: 0, acquisitionRef: null,
    renewalTerms: { version: "native.renewal-terms.v1" as const, pricingMode: "gross_fixed" as const, shippingTerms } };
  return { orderId, capturedReference: String(settled.external_ref ?? settled.id), idempotencyKey: randomUUID(), facts };
}
