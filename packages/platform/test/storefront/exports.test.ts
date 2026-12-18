import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

/**
 * The one list of the storefront entry's export names. A later change that adds
 * a name extends this constant; a released name is never removed from it.
 */
const STOREFRONT_EXPORTS = {
  ContinuationId: { kind: "type", experimental: false },
  CommandKey: { kind: "type", experimental: false },
  AttemptNumber: { kind: "type", experimental: false },
  toContinuationId: { kind: "value", experimental: false },
  toCommandKey: { kind: "value", experimental: false },
  toAttemptNumber: { kind: "value", experimental: false },
  getOrCreateContinuationId: { kind: "value", experimental: false },
  readContinuationRecord: { kind: "value", experimental: false },
  advanceAttempt: { kind: "value", experimental: false },
  clearContinuationRecord: { kind: "value", experimental: false },
  recoverAmbiguousSubmit: { kind: "value", experimental: false },
  AmbiguousSubmitRecovery: { kind: "type", experimental: false },
  checkPendingResume: { kind: "value", experimental: false },
  decidePendingResume: { kind: "value", experimental: false },
  applyPendingResume: { kind: "value", experimental: false },
  PendingResumeDecision: { kind: "type", experimental: false },
  ContinuationRecord: { kind: "type", experimental: false },
  ContinuationRecordStorageBinding: { kind: "type", experimental: false },
  SubmitTransportBinding: { kind: "type", experimental: false },
  IdentifierBinding: { kind: "type", experimental: false },
  SubmitFailureClass: { kind: "type", experimental: false },
  SubmitFailureClassifier: { kind: "type", experimental: false },
  PendingAction: { kind: "type", experimental: false },
  PendingActionStorageBinding: { kind: "type", experimental: false },
  StatusTransportBinding: { kind: "type", experimental: false },
  StatusReading: { kind: "type", experimental: false },
  ChangedPayloadPolicy: { kind: "type", experimental: false },
  SubmitOutcomeClass: { kind: "type", experimental: false },
  SubmitOutcomeClassifier: { kind: "type", experimental: false },
  PaymentProviderFacts: { kind: "type", experimental: false },
  ClientEventReporter: { kind: "type", experimental: false },
  StorageFailurePolicy: { kind: "type", experimental: false },
  storefrontAnchor: { kind: "value", experimental: true },
  PaymentElementBinding: { kind: "type", experimental: true },
  PaymentElementHandle: { kind: "type", experimental: true },
  PaymentElementResult: { kind: "type", experimental: true },
  PaymentElementView: { kind: "type", experimental: true },
  attachPaymentElement: { kind: "value", experimental: true },
  StorefrontAnchor: { kind: "type", experimental: true },
  StorefrontValueName: { kind: "type", experimental: true },
  createPurchaseContinuation: { kind: "value", experimental: false },
  isLateCreatePending: { kind: "value", experimental: false },
  PurchaseContinuation: { kind: "type", experimental: false },
  PurchaseContinuationBindings: { kind: "type", experimental: false },
  PurchaseContinuationSnapshot: { kind: "type", experimental: false },
  DisplayAmount: { kind: "type", experimental: false },
  toDisplayAmount: { kind: "value", experimental: false },
  displayAmountSchema: { kind: "value", experimental: false },
  formatAmount: { kind: "value", experimental: false },
  formatDecimalAmount: { kind: "value", experimental: false },
  toReportingNumber: { kind: "value", experimental: false },
  QuoteDisclosureKind: { kind: "type", experimental: false },
  QuoteNotAcceptableReason: { kind: "type", experimental: false },
  QuoteDisclosure: { kind: "type", experimental: false },
  QuoteView: { kind: "type", experimental: false },
  quoteViewSchema: { kind: "value", experimental: false },
  projectQuoteView: { kind: "value", experimental: false },
  QuoteSessionSnapshot: { kind: "type", experimental: false },
  QuoteSessionBindings: { kind: "type", experimental: false },
  QuoteSession: { kind: "type", experimental: false },
  createQuoteSession: { kind: "value", experimental: false },
  SubscriptionLifecycleStatus: { kind: "type", experimental: false },
  SubscriptionActionName: { kind: "type", experimental: false },
  SubscriptionFacts: { kind: "type", experimental: false },
  SubscriptionActionPolicy: { kind: "type", experimental: false },
  SubscriptionActionAvailability: { kind: "type", experimental: false },
  subscriptionFactsSchema: { kind: "value", experimental: false },
  evaluateSubscriptionActionAvailability: { kind: "value", experimental: false },
  SubscriptionEditLine: { kind: "type", experimental: true },
  SubscriptionEditBaseline: { kind: "type", experimental: true },
  SubscriptionEditDiff: { kind: "type", experimental: true },
  SubscriptionEditSession: { kind: "type", experimental: true },
  createSubscriptionEditSession: { kind: "value", experimental: true },
  CareWritePendingEntry: { kind: "type", experimental: true },
  CareWriteSubmitResult: { kind: "type", experimental: true },
  CareWriteTrackerOptions: { kind: "type", experimental: true },
  createCareWriteTracker: { kind: "value", experimental: true },
} as const satisfies Record<string, { kind: "type" | "value"; experimental: boolean }>;

const entryFile = fileURLToPath(new URL("../../src/storefront/index.ts", import.meta.url));
const names = (filter: (name: keyof typeof STOREFRONT_EXPORTS) => boolean) =>
  (Object.keys(STOREFRONT_EXPORTS) as Array<keyof typeof STOREFRONT_EXPORTS>).filter(filter).sort();

function entryExports(): Map<string, ts.Symbol> & { checker: ts.TypeChecker } {
  const program = ts.createProgram([entryFile], {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entryFile);
  expect(source, "the storefront entry source exists").toBeDefined();
  const module = checker.getSymbolAtLocation(source!);
  expect(module, "the storefront entry is a module").toBeDefined();
  const exports = new Map(checker.getExportsOfModule(module!).map(symbol => [symbol.getName(), symbol]));
  return Object.assign(exports, { checker });
}

it("exports exactly the listed names", () => {
  expect([...entryExports().keys()].sort()).toEqual(names(() => true));
});

it("tags exactly the listed names experimental", () => {
  const exports = entryExports();
  const tagged = [...exports].flatMap(([name, symbol]) => {
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? exports.checker.getAliasedSymbol(symbol) : symbol;
    const declarations = resolved.getDeclarations() ?? [];
    expect(declarations.length, `${name} has a declaration`).toBeGreaterThan(0);
    return declarations.some(declaration => ts.getJSDocTags(declaration).some(tag => tag.tagName.text === "experimental")) ? [name] : [];
  });
  expect(tagged.sort()).toEqual(names(name => STOREFRONT_EXPORTS[name].experimental));
});

it("exposes runtime values only for the listed values", async () => {
  const entry = await import("../../src/storefront/index.js");
  expect(Object.keys(entry).sort()).toEqual(names(name => STOREFRONT_EXPORTS[name].kind === "value"));
});

it("evaluates isLateCreatePending purely from injected clock and non-negative bounds", async () => {
  const { isLateCreatePending } = await import("../../src/storefront/index.js");
  expect(isLateCreatePending({ clock: { now: () => 24_999 }, submittedAtMs: 0, requestTimeoutMs: 10_000, lateCreateMs: 15_000 })).toBe(true);
  expect(isLateCreatePending({ clock: { now: () => 25_000 }, submittedAtMs: 0, requestTimeoutMs: 10_000, lateCreateMs: 15_000 })).toBe(false);
  expect(isLateCreatePending({ clock: { now: () => 100 }, submittedAtMs: 500, requestTimeoutMs: 10_000, lateCreateMs: 15_000 })).toBe(true);
  expect(isLateCreatePending({ clock: { now: () => Number.NaN }, submittedAtMs: 0, requestTimeoutMs: 10_000, lateCreateMs: 15_000 })).toBe(false);
  expect(isLateCreatePending({ clock: { now: () => 1_000 }, submittedAtMs: 0, requestTimeoutMs: -1, lateCreateMs: 15_000 })).toBe(false);
  expect(isLateCreatePending({ clock: { now: () => 1_000 }, submittedAtMs: 0, requestTimeoutMs: 10_000, lateCreateMs: -1 })).toBe(false);
});

it("brands without validating", async () => {
  const { toAttemptNumber, toCommandKey, toContinuationId } = await import("../../src/storefront/index.js");
  for (const value of ["", "arbitrary value", " x ", "MiXeD-Case", "not-a-uuid"]) {
    expect(toContinuationId(value)).toBe(value);
    expect(toCommandKey(value)).toBe(value);
  }
  for (const value of [0, -1, 1.5]) expect(toAttemptNumber(value)).toBe(value);
});

it("holds the anchor names as frozen strings", async () => {
  const { storefrontAnchor } = await import("../../src/storefront/index.js");
  const grammar = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
  expect(Object.isFrozen(storefrontAnchor)).toBe(true);
  expect(Object.keys(storefrontAnchor)).toEqual(["attribute", "action", "state", "field", "value"]);
  for (const group of Object.values(storefrontAnchor)) {
    expect(Object.isFrozen(group)).toBe(true);
    for (const leaf of Object.values(group)) expect(typeof leaf).toBe("string");
  }
  expect(storefrontAnchor.attribute).toEqual({
    action: "data-openlup-action", state: "data-openlup-state", field: "data-openlup-field", value: "data-openlup-value",
  });
  for (const group of [storefrontAnchor.action, storefrontAnchor.state, storefrontAnchor.field, storefrontAnchor.value]) {
    for (const [key, leaf] of Object.entries(group)) {
      expect(leaf).toBe(key);
      expect(leaf).toMatch(grammar);
    }
  }
  expect(Object.keys(storefrontAnchor.action)).toEqual([
    "proceed_to_checkout", "enter_delivery", "review_order", "place_order", "continue_payment", "retry_payment", "start_over", "submit_payment", "reload_payment_form",
    "refresh_quote", "sign_in", "choose_purchase_mode", "edit_selection",
    "pause_subscription", "resume_subscription", "skip_delivery", "reschedule_delivery",
    "cancel_subscription", "accept_save_offer", "complete_order_payment", "repair_payment",
  ]);
  expect(Object.keys(storefrontAnchor.state)).toEqual([
    "awaiting_payment", "details_changed", "awaiting_authority", "declined", "paid", "paid_pending_activation",
    "payment_form_unavailable", "payment_form_loading", "payment_form_ready", "payment_form_failed",
    "quote_expired", "quote_price_changed", "quote_unavailable", "quote_ready", "consent_required",
    "sign_in_required", "selection_empty", "selection_unsellable", "mode_switch_conflict",
    "subscription_active", "subscription_paused", "subscription_cancelled",
    "subscription_payment_blocked", "delivery_protected", "save_offer_shown",
  ]);
  expect(Object.keys(storefrontAnchor.field)).toEqual(["email", "first_name", "last_name", "phone", "address_line1", "address_line2", "city", "postal_code", "address_region", "terms_accepted"]);
  expect(Object.keys(storefrontAnchor.value)).toEqual(["payable_total", "recurring_total", "delivery_amount", "tax_amount", "first_order_total", "cadence", "terms_revision"]);
  expect(storefrontAnchor.action.proceed_to_checkout).toBe("proceed_to_checkout");
  expect(storefrontAnchor.value.payable_total).toBe("payable_total");
});
