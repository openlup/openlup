import { z } from "./validation.js";
import { allocateBundleTargetPrice } from "@openlup/core/pricing";
import type { PgQueryExecutor } from "../data/index.js";
import { readEffectiveBundles } from "./effectiveBundleCatalogStore.js";
import { evaluateBundleComposition, evaluateBundleFulfillmentMode } from "./bundleRules.js";

const count = z.number().int().min(1).max(99);
const sku = z.string().min(1);
const unit = z.object({ sku, quantity: count }).strict();
const role = z.object({
  lineKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  mode: z.enum(["subscription", "one_time"]), quantity: count,
});
const selection = z.array(z.union([
  role.extend({ sku }).strict(),
  role.extend({ bundle: z.object({ code: sku, choices: z.array(unit).min(1).max(50).optional() }).strict() }).strict(),
])).min(1).max(50);

const choiceRule = z.object({
  kind: z.literal("choice"), version: z.literal(1),
  data: z.object({
    groups: z.array(z.object({ quantity: count, skus: z.array(sku).min(1) }).strict()).min(1),
    pricing: z.enum(["fixed", "sum"]), editable: z.boolean(),
  }).strict(),
}).strict();

/** @experimental Buyer input never supplies a price or a trusted component list. */
export type CheckoutBundleLine = { lineKey: string; quantity: number; mode: "one_time" | "subscription" }
  & ({ sku: string } | { bundle: { code: string; choices?: { sku: string; quantity: number }[] } });
type Mode = CheckoutBundleLine["mode"];
type AmountKind = "gross" | "net";
type NetAnchor = {
  skuId: string; documentRevisionId: string; documentDigest: string; basePriceEntryId: string; priceListId: string;
};

/** @experimental Resolved by the host for one effective price list and mode. */
export interface CheckoutBundleOffer {
  code: string;
  title: string;
  mode: Mode;
  bundleId: string;
  priceId: string;
  revision: string;
  targetPriceMinor: number;
  amountKind?: AmountKind;
  components: { sku: string; quantity: number; unitPriceMinor: number; anchor?: NetAnchor }[];
  choice?: { groups: { quantity: number; skus: string[] }[]; pricing: "fixed" | "sum"; editable: boolean };
}

/** @experimental Each instance has its own rounding remainder and physical line keys. */
export interface CheckoutBundleExpansion<K extends AmountKind = "gross"> {
  lines: { lineKey: string; sku: string; quantity: number; mode: Mode }[];
  bundleAllocations: {
    lineKey: string; bundleLineKey: string; bundleIndex: number; bundleCode: string;
    bundleId: string; revision: string; priceId: string; referenceUnitPriceMinor: number;
  }[];
  bundlePricing: ({
    lineKey: string; sku: string; quantity: number; priceReference: string;
  } & (K extends "net" ? NetAnchor & { unitNetMinor: number; baseUnitAmountMinor: number } : { unitGrossMinor: number }))[];
}

interface Market { currency: string; regionCode: string; atTime: string }

function validChoicePartition(
  choice: NonNullable<CheckoutBundleOffer["choice"]>,
  components: readonly { sku: string; quantity: number }[],
): boolean {
  const bySku = new Map(components.map(c => [c.sku, c.quantity]));
  if (bySku.size !== components.length) return false;
  const allowed = choice.groups.flatMap(group => group.skus);
  if (new Set(allowed).size !== allowed.length || allowed.length !== components.length) return false;
  if (allowed.some(code => !bySku.has(code))) return false;
  return choice.groups.every(group => group.skus.reduce((sum, code) => sum + (bySku.get(code) ?? 0), 0) >= group.quantity);
}

/** @experimental Read only eligible virtual bundles. Stock is checked for the chosen basket. */
export async function listCheckoutBundles(db: PgQueryExecutor, input: Market & { mode: Mode; amountKind?: AmountKind }): Promise<CheckoutBundleOffer[]> {
  const { mode, amountKind = "gross" } = input;
  const active = await readEffectiveBundles(db, input, amountKind === "net" ? "net-checkout" : "checkout");
  return active.flatMap(({ row, components }): CheckoutBundleOffer[] => {
    if (!evaluateBundleFulfillmentMode(row.fulfillment_mode).ok || !evaluateBundleComposition(components).ok
      || components.some(c => c.isAddon) || !row.revision || !row.price_id) return [];
    const constraint = row.composition_constraint;
    const parsed = choiceRule.safeParse(constraint);
    if (!parsed.success && (!constraint || Object.keys(constraint).length > 0)) return [];
    if (parsed.success && !validChoicePartition(parsed.data.data, components)) return [];
    return [{
      code: row.code, title: row.title, mode, bundleId: row.id, priceId: row.price_id,
      revision: row.revision, targetPriceMinor: row.target_price_minor,
      ...(amountKind === "net" && { amountKind }),
      components: components.map(c => ({ sku: c.sku, quantity: c.quantity, unitPriceMinor: c.referenceUnitPriceMinor!,
        ...(c.anchor && { anchor: c.anchor }) })),
      ...(parsed.success ? { choice: parsed.data.data } : {}),
    }];
  });
}

function selectedComponents(offer: CheckoutBundleOffer, choices?: { sku: string; quantity: number }[]) {
  if (!offer.choice) {
    if (choices !== undefined) throw new Error("bundle_choice_invalid");
    return offer.components;
  }
  if (!choices || !validChoicePartition(offer.choice, offer.components)) {
    throw new Error("bundle_choice_invalid");
  }
  const allowed = new Set(offer.components.map(c => c.sku));
  const selected = new Map(choices.map(c => [c.sku, c.quantity]));
  if (selected.size !== choices.length || choices.some(c => !allowed.has(c.sku))
    || offer.choice.groups.some(group => group.skus.reduce((sum, code) => sum + (selected.get(code) ?? 0), 0) !== group.quantity)) {
    throw new Error("bundle_choice_invalid");
  }
  return offer.components.flatMap(component => {
    const quantity = selected.get(component.sku) ?? 0;
    if (quantity > component.quantity) throw new Error("bundle_choice_invalid");
    return quantity ? [{ ...component, quantity }] : [];
  });
}

type ExpandInput = { lines: readonly CheckoutBundleLine[]; offers: readonly CheckoutBundleOffer[] };

/** @experimental Pure preview against a trusted catalogue. Re-resolve on each fresh purchase. */
export function expandCheckoutBundles(input: ExpandInput & { amountKind?: "gross" }): CheckoutBundleExpansion;
export function expandCheckoutBundles<K extends AmountKind>(input: ExpandInput & { amountKind: K }): CheckoutBundleExpansion<K>;
export function expandCheckoutBundles(input: ExpandInput & { amountKind?: AmountKind }): CheckoutBundleExpansion<AmountKind> {
  const parsed = selection.safeParse(input.lines);
  if (!parsed.success) throw new Error("bundle_selection_invalid");
  const keys = parsed.data.map(line => line.lineKey).sort();
  if (new Set(keys).size !== keys.length) throw new Error("bundle_selection_invalid");
  const result: CheckoutBundleExpansion<AmountKind> = { lines: [], bundleAllocations: [], bundlePricing: [] };
  for (const line of parsed.data) {
    if ("sku" in line) {
      result.lines.push(line);
      continue;
    }
    const matches = input.offers.filter(o => o.code === line.bundle.code && o.mode === line.mode
      && (o.amountKind ?? "gross") === (input.amountKind ?? "gross"));
    const offer = matches[0];
    if (!offer || matches.length !== 1) throw new Error("bundle_unavailable");
    const components = selectedComponents(offer, line.bundle.choices);
    const targetPriceMinor = offer.choice?.pricing === "sum"
      ? components.reduce((sum, c) => sum + c.quantity * c.unitPriceMinor, 0) : offer.targetPriceMinor;
    const allocation = allocateBundleTargetPrice({ components, targetPriceMinor });
    if (!allocation.ok) throw new Error("bundle_price_invalid");
    if (result.lines.length + allocation.lines.length * line.quantity > 50) throw new Error("bundle_selection_invalid");
    for (let bundleIndex = 1; bundleIndex <= line.quantity; bundleIndex++) {
      for (const [index, part] of allocation.lines.entries()) {
        const lineKey = `b${keys.indexOf(line.lineKey) + 1}_${bundleIndex}_${index + 1}`;
        if (keys.includes(lineKey)) throw new Error("bundle_selection_invalid");
        const { sku, quantity, effectiveUnitPriceMinor } = part;
        result.lines.push({ lineKey, sku, quantity, mode: line.mode });
        const component = components.find(c => c.sku === sku)!;
        result.bundleAllocations.push({ lineKey, bundleLineKey: line.lineKey, bundleIndex,
          bundleCode: offer.code, bundleId: offer.bundleId, revision: offer.revision, priceId: offer.priceId,
          referenceUnitPriceMinor: component.unitPriceMinor });
        const priceReference = "bundle:" + offer.priceId;
        if (offer.amountKind === "net") {
          if (!component.anchor) throw new Error("bundle_price_invalid");
          result.bundlePricing.push({ ...component.anchor, lineKey, sku, quantity, priceReference,
            unitNetMinor: effectiveUnitPriceMinor, baseUnitAmountMinor: component.unitPriceMinor });
        } else {
          result.bundlePricing.push({ lineKey, sku, quantity, unitGrossMinor: effectiveUnitPriceMinor, priceReference });
        }
      }
    }
  }
  if (result.lines.length > 50 || !result.bundleAllocations.length) throw new Error("bundle_selection_invalid");
  return result;
}

type ResolveInput = Market & {
  lines: readonly CheckoutBundleLine[];
  readStock(skus: readonly string[]): Promise<ReadonlyMap<string, { stale: boolean; availableForNewPurchases: number | null }>>;
};

/** @experimental Resolve prices server-side and check total demand, including loose units. */
export function resolveCheckoutBundles(db: PgQueryExecutor, input: ResolveInput & { amountKind?: "gross" }): Promise<CheckoutBundleExpansion>;
export function resolveCheckoutBundles<K extends AmountKind>(db: PgQueryExecutor, input: ResolveInput & { amountKind: K }): Promise<CheckoutBundleExpansion<K>>;
export async function resolveCheckoutBundles(db: PgQueryExecutor, input: ResolveInput & { amountKind?: AmountKind }): Promise<CheckoutBundleExpansion<AmountKind>> {
  const parsed = selection.safeParse(input.lines);
  if (!parsed.success) throw new Error("bundle_selection_invalid");
  const modes = new Set(parsed.data.filter(line => "bundle" in line).map(line => line.mode));
  const offers = await Promise.all([...modes].map(mode => listCheckoutBundles(db, { ...input, mode })));
  const result = expandCheckoutBundles({ lines: parsed.data, offers: offers.flat(), amountKind: input.amountKind ?? "gross" });
  const demand = new Map<string, number>();
  for (const row of result.lines) demand.set(row.sku, (demand.get(row.sku) ?? 0) + row.quantity);
  const stock = await input.readStock([...demand.keys()]);
  for (const [sku, needed] of demand) {
    const row = stock.get(sku);
    if (!row || row.stale || (row.availableForNewPurchases ?? 0) < needed) throw new Error("bundle_stock_unavailable");
  }
  return result;
}
