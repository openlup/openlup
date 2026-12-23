// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PageContext } from "../../examples/neutral-store/client/context.ts";
import { productSale } from "../../examples/neutral-store/client/pages/product-sale.ts";

const guard = "native_order_guard_unverified", admission = "native_order_admission_unverified";
const denied = (code: string) => ({ ok: false, code, message: "private order details" });
const success = (value: unknown) => ({ ok: true, value });
const policy = { revisionId: "policy", discountBps: 500, roundingQuantumMinor: 1 };
const target = success({ priceListId: "list", currency: "USD", policy });
const current = { entryId: "prior", unitPriceMinor: 100, validFrom: "2026-01-01" };
const updated = { ...current, entryId: "next", unitPriceMinor: 120 };
const applied = success({ currency: "USD", receipt: { commandKey: "review", previous: current, current: updated } });
const oneTimeOnly = { recurringMinimum: null };
function preview(entry: typeof current | null, proposal = false, impact?: { recurringMinimum?: number | null }) {
  return success({ currency: "USD", listEffective: true, priceSetup: {
    current: entry, currentCount: entry ? 1 : 0, inGate: !!entry, hasPending: false, subscription: { ...policy, kind: "derived" },
    ...(proposal && { proposed: { unitPriceMinor: 120 } }),
  }, ...(impact && { impact: { ...impact, reviewKey: proposal ? "review" : null, scheduled: null, observedAt: current.validFrom,
    included: 0, excluded: 0, unresolved: 0, active: 0, paused: 0, edited: 0, locked: 0, pending: 0, failed: 0,
    before: { base: 100, recurring: 95, shipping28: 0, shipping56: 0 },
    after: proposal ? { base: 120, recurring: 114, shipping28: 0, shipping56: 0 } : null } }) });
}

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });

function publication(state: "draft" | "active" | "activate") {
  return [
    success({ head: { revision: 1 }, observations: [] }),
    success({ schemaVersion: 3, product: { id: "product", source: { draftId: "draft", revision: 1 } },
      items: [{ reference: { skuId: "size", revision: 1 },
        facts: { code: "SKU", lifecycleState: state === "active" ? "active" : "draft", logisticsRef: "stock" } }] }),
    success({ items: state === "activate" ? [{ sku: "SKU", updatedAt: "2026-01-01", availableQuantity: 1 }] : [] }),
    target,
  ];
}

function sale(locale: "en" | "pl", state: "draft" | "active" | "activate", ...answers: unknown[]) {
  const fields = { slug: "book", sku: "SKU", issuer: "fixture", gtin: "4006381333931", size: "small",
    unit: "starter:each", net: "1", grams: "100", logisticsRef: "stock", taxClass: null, mediaRef: "cover",
    name: { en: "Book", pl: "Książka" }, variant: { en: "Small", pl: "Mały" } };
  const saved = { status: "open", productId: "product", variantId: "size", draftId: "draft", revision: state === "activate" ? 2 : 1,
    stage: state === "activate" ? "activate" : "release", sourceRevision: 1, fields,
    skus: [{ variantId: "size", fields }] } satisfies Parameters<typeof productSale>[1];
  const money = (minor: number) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(minor / 100);
  const area = productSale({ locale, money, t: key => key, config: { market: { currency: "USD" } } } as PageContext, saved, vi.fn(), vi.fn());
  document.body.append(area);
  const responses = [...publication(state), ...answers];
  const actions: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    actions.push(JSON.parse(String(init.body)).action);
    return { ok: true, json: async () => responses.shift() };
  });
  async function click(label: string) {
    const button = Array.from(area.querySelectorAll("button")).find(node => node.textContent === label);
    expect(button, label).toBeDefined();
    button!.click();
    await vi.waitFor(() => expect(area.disabled).toBe(false), { interval: 1 });
  }
  return { area, actions, click };
}

it.each([
  [guard, "recent orders"],
  [admission, "accepted"],
  ["native_order_claim_guard_unverified", "promotion"],
  ["native_order_policy_pair_unverified", "policy"],
  ["native_order_domain_unverified", "amounts"],
  ["native_order_unverified", "order history"],
] as const)("explains %s before the initial price without exposing order details", async (code, check) => {
  const { area, actions, click } = sale("en", "draft", denied(code));
  await click("Check publication");
  expect(area.textContent).toContain(code);
  expect(area.textContent).toContain("Price check blocked");
  expect(area.textContent).toContain("order team");
  expect(area.textContent).toContain(check);
  expect(area.textContent).toContain("Check publication");
  expect(area.textContent).toContain("for sale");
  expect(area.textContent).not.toContain("private order details");
  expect(area.querySelector("button, input")).toBeNull();
  expect(actions.at(-1)).toBe("price-preview");
});

it("keeps the initial price refusal after confirmation in Polish", async () => {
  const { area, actions, click } = sale("pl", "draft", preview(null), preview(null, true), denied(admission));
  await click("Sprawdź publikację");
  area.querySelector<HTMLInputElement>("[name=unitPriceMinor]")!.value = "120";
  await click("Sprawdź pierwszą cenę");
  await click("Zatwierdź pierwszą cenę");
  expect(area.textContent).toContain(admission);
  expect(area.textContent).toContain("przyjęcia zamówień");
  expect(area.textContent).toContain("Sprawdź publikację");
  expect(actions.at(-1)).toBe("price-apply");
  expect(area.querySelector("button")).toBeNull();
});

it("keeps the initial receipt distinct from a blocked check of the recorded price", async () => {
  const { area, actions, click } = sale("en", "draft", preview(null), preview(null, true),
    success({ currency: "USD", receipt: { previous: null, current: updated } }), ...publication("draft"), denied(guard));
  await click("Check publication");
  area.querySelector<HTMLInputElement>("[name=unitPriceMinor]")!.value = "120";
  await click("Preview initial price");
  expect(area.textContent).toContain("$1.20");
  await click("Confirm initial price");
  expect(area.textContent).toContain("Initial price recorded.");
  expect(area.textContent).toContain(guard);
  expect(actions.filter(action => action === "price-apply")).toHaveLength(1);
});

it("shows the exact readiness subject on a refused activation without leaking its message", async () => {
  const prepared = success({ candidateDigest: "digest", candidateRef: "candidate",
    impact: { productId: "product", skuIds: ["size"] }, issues: [],
    preparation: { postStateDigest: "post", structural: { outcome: "staged" } } });
  const { area, click } = sale("en", "activate", preview(current), prepared, success({}),
    { ...denied("publication_authority_unavailable"), path: "pricing.readiness", subject: guard },
    success({ outcome: "absent" }));
  await click("Check publication");
  await click("Review activation");
  await click("Approve saved revision");
  await click("Activate sale");
  expect(area.textContent).toContain("publication_authority_unavailable");
  expect(area.textContent).toContain(guard);
  expect(area.textContent).toContain("order team");
  expect(area.textContent).not.toContain("private order details");
});

it("keeps a blocked price review in Polish and offers a fresh review", async () => {
  const { area, click } = sale("pl", "active", preview(current), target, denied(guard));
  await click("Sprawdź publikację");
  await click("Zmień cenę · SKU");
  expect(area.textContent).toContain(guard);
  expect(area.textContent).toContain("ostatnich zamówień");
  expect(area.textContent).toContain("Sprawdź ponownie");
  expect(area.textContent).not.toContain("Zatwierdź zmianę ceny");
});

it("blocks a legacy price review that omits the recurring minimum", async () => {
  const { area, actions, click } = sale("en", "active", preview(current), target, preview(current, false, {}));
  await click("Check publication");
  await click("Change price · SKU");
  expect(area.textContent).toContain("Review the current price, policy and agreements again");
  expect(area.textContent).toContain("Review again");
  expect(area.querySelector("input")).toBeNull();
  expect(area.textContent).not.toContain("Confirm price change");
  expect(actions).not.toContain("price-apply");
});

it.each([
  ["blocked change", [denied(admission)], "Price change blocked", admission],
  ["blocked readback", [applied, denied(guard)], "Change recorded", guard],
  ["healthy readback", [applied, preview(updated)], "Price updated", ""],
  ["unrelated refusal", [denied("expected_state_mismatch")], "expected_state_mismatch", ""],
] as const)("distinguishes %s after confirming a reviewed price", async (_name, responses, message, code) => {
  const { area, actions, click } = sale("en", "active", preview(current), target,
    preview(current, false, oneTimeOnly), preview(current, true, oneTimeOnly), ...responses);
  await click("Check publication");
  await click("Change price · SKU");
  area.querySelector<HTMLInputElement>("[name=unitPriceMinor]")!.value = "120";
  await click("Preview price change");
  expect(area.textContent).toContain("Current price 100");
  expect(area.textContent).toContain("New one-time purchases only");
  expect(area.textContent).toContain("100 → 120 (+20)");
  await click("Confirm price change");
  if (responses[0] === applied) {
    expect(area.textContent).not.toContain("Current price 100");
    expect(area.textContent).not.toContain("New one-time purchases only");
    expect(area.textContent).not.toContain("Unit price and shipping");
  }
  expect(actions.filter(action => action === "price-apply")).toHaveLength(1);
  expect(area.textContent).toContain(message);
  if (code) {
    expect(area.textContent).toContain(code);
    expect(area.textContent).toContain("order team");
    expect(area.textContent).not.toContain("Price updated");
  } else expect(area.textContent).not.toContain("order team");
  expect(area.textContent).not.toContain("Confirm price change");
});
