import type { ExactSubscriptionEditRequest } from "../../src/subscriptions/contracts/exactEdit.js";
import { expect, it, vi } from "vitest";
import { createPostgresPackageEditor } from "../../src/subscriptions/packageEditor.js";
import { createPostgresPackageEditReadPort } from "../../src/subscriptions/packageEditRead.js";
import { mapPackageEditError } from "../../src/subscriptions/packageEditErrors.js";
import type { PackageEditorOptions, PackageEditRequest } from "../../src/subscriptions/packageEditContracts.js";

const id = "11111111-1111-4111-8111-111111111111", client = "22222222-2222-4222-8222-222222222222", actor = { actorId: id, clientId: client };
const money = (amountMinor: number) => ({ amountMinor, currency: "XXX" });
const request: PackageEditRequest = { subscriptionId: id, planDays: 20, base: [{ variantId: id, qty: 6 }], addons: [], expectedTemplateVersion: 1 };
function fixture(group?: Record<string, unknown>) {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const row = { id, grouped: !!group, status: "active", next_cycle_at: "2026-12-01T00:00:00Z", edit_window_hours: 72, template_version: 1,
    cadence_days: 20, composition_constraint: null, method_healthy: true, payment_blocked: false, cycle_locked: false };
  let missing = false;
  let replayAction: string | null = null;
  const options: PackageEditorOptions = {
    now: () => "2026-11-05T00:00:00Z", limits: { maximumPlanDays: 45, maximumBaseLines: 3, maximumAddonLines: 5, maximumQuantity: 50 },
    async withTransaction(work) { return work({ async query(sql, values) {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT r.*") && replayAction) return { rows: [{ matches: true, status: "applied", result: {
        status: "applied", action: replayAction, subscriptionId: id, subscriptionStatus: "active", nextCycleAt: "2026-12-01T00:00:00Z", templateVersion: 2, eventId: id } }] };
      if (sql.startsWith("SELECT s.*")) return { rows: missing ? [] : [row] };
      if (sql.includes("subscription_renewal_purchase_terms")) return { rows: group ? [group] : [] };
      if (sql.startsWith("SELECT cadence_days")) return { rows: [row] };
      if (sql.startsWith("SELECT l.*")) return { rows: [{ id, variant_id: id, quantity: 4, sort_order: 0, is_addon: false, frozen_gross: "400", frozen_currency: "XXX" }] };
      if (sql.startsWith("SELECT value_text")) return { rows: [{ value_text: "4" }] };
      if (sql.includes("AS response")) return { rows: [{ response: { status: "applied", action: sql.includes("subscription_line_edit_apply") ? values?.[4] : "update_package_template", subscriptionId: id,
        subscriptionStatus: "active", nextCycleAt: "2026-12-01T00:00:00Z", templateVersion: 2, eventId: id } }] };
      return { rows: [] };
    } }); },
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => [{ variantId: id, skuCode: "REFILL", sellability: { subscription: true } }] },
    quotePort: { createServerAuthoritativeQuote: vi.fn(async input => {
      const lines = input.lines.map(line => ({ sku: line.sku, quantity: line.quantity, unitPriceGross: money(137), lineSubtotalGross: money(line.quantity * 137) }));
      const total = money(lines.reduce((sum, line) => sum + line.lineSubtotalGross.amountMinor, 0));
      return { quote: { lines, totalGross: total, subtotalGross: total, discountTotalGross: money(0) } };
    }) },
    compositionRulesPort: { validateComposition: async () => ({ ok: true }), resizeComposition: async () => null },
    constraintMapper: { toCore: stored => ({ kind: "synthetic", version: 1, data: stored ?? {} }), fromCore: value => value.data, nominalPlanDays: () => null },
  };
  return { options, calls, row, editor: createPostgresPackageEditor(options), missing() { missing = true; }, replay(action: string) { replayAction = action; } };
}
it.each(["classic", "exact"])("bounds fresh %s editor requests before quoting or writes", async kind => {
  for (const days of [0, 1, 3660, 3661]) {
    const f = fixture(); f.options.limits.maximumPlanDays = 10_000;
    f.options.compositionRulesPort.resizeComposition = async input => ({ coreLines: input.coreLines, constraint: input.constraint });
    const input = kind === "classic" ? { ...request, planDays: days }
      : { subscriptionId: id, action: "update_plan_length" as const, planDays: days };
    if (days === 1 || days === 3660) {
      const preview = await f.editor.preview(actor, input);
      await expect(f.editor.apply(actor, "fresh-boundary-key", { ...input, acceptedQuoteHash: preview.quoteHash })).resolves.toMatchObject({ status: "applied" });
    } else {
      await expect(f.editor.preview(actor, input)).rejects.toThrow("subscription_reprice_invalid_request");
      await expect(f.editor.apply(actor, "fresh-boundary-key", input)).rejects.toThrow("subscription_reprice_invalid_request");
      expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
      expect(f.calls.some(call => call.sql.includes("SELECT public.subscription_"))).toBe(false);
    }
  }
});
it("reads historical classic subscription read cadence independently of template revisions", async () => {
  for (const days of [0, 1, 3660, 3661, 2_147_483_647, 2_147_483_648]) {
    const port = createPostgresPackageEditReadPort({ query: async () => ({ rows: [{ cadence_days: days, template_version: 10_000 }] }) });
    const result = port.readSubscription(id);
    if (days >= 1 && days <= 2_147_483_647) await expect(result).resolves.toMatchObject({ cadenceDays: days, templateVersion: 10_000 });
    else await expect(result).rejects.toThrow("subscription_reprice_invalid_plan_length");
  }
});
it("replays a completed exact cadence edit above the current representation bound", async () => {
  const f = fixture(); f.replay("update_plan_length");
  await expect(f.editor.apply(actor, "completed-exact-cadence", { subscriptionId: id, action: "update_plan_length", planDays: 3661 }))
    .resolves.toMatchObject({ status: "replayed", action: "update_plan_length", originalStatus: "applied" });
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
  expect(f.calls.some(call => call.sql.startsWith("SELECT cadence_days"))).toBe(false);
});
it("admits ownership before any pricing or durable preview work", async () => {
  const f = fixture(); f.missing();
  await expect(f.editor.preview(actor, request)).rejects.toThrow("subscription_command_forbidden");
  await expect(f.editor.apply(actor, "owned-apply", request)).rejects.toThrow("subscription_command_forbidden");
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
  expect(f.calls.some(call => call.sql.includes("subscription_quote_preview_record"))).toBe(false);
});
it("records a content-keyed preview with effective request, complete snapshots, totals and pre-quote expiry", async () => {
  const f = fixture(), preview = await f.editor.preview(actor, request);
  expect(preview).toMatchObject({ preview: { canApply: true, templateVersion: 1 }, quoteExpiresAt: "2026-11-05T00:15:00.000Z",
    packageEdit: { currentRecurringPrice: money(548), newRecurringPrice: money(822), delta: money(274), effectiveCycleAt: "2026-12-01T00:00:00Z" } });
  const record = f.calls.find(call => call.sql.includes("subscription_quote_preview_record"))!;
  expect(record.values).toEqual([id, client, id, preview.quoteHash, 1, "2026-11-05T00:15:00.000Z",
    { planDays: 20, nominalPlanDays: 20, base: request.base, addons: [], expectedTemplateVersion: 1 },
    { baseLines: [{ ...request.base[0], quoteLine: { sku: "REFILL", quantity: 6, unitPriceGross: money(137), lineSubtotalGross: money(822) } }], addonLines: [], compositionConstraint: null },
    { currentRecurringPrice: money(548), newRecurringPrice: money(822), delta: money(274) }, "2026-11-05T00:00:00Z"]);
  const applied = await f.editor.apply(actor, "independent-apply-key", { ...request, acceptedQuoteHash: preview.quoteHash });
  expect(applied.status).toBe("applied");
  expect(f.calls.find(call => call.sql.includes("SELECT public.subscription_package_edit_apply"))!.values?.[2]).toBe("independent-apply-key");
});
it.each([
  [{ payment_blocked: true, cycle_locked: true, status: "cancelled" }, "payment_blocked"],
  [{ status: "cancelled" }, "not_active"], [{ cycle_locked: true, method_healthy: false }, "cycle_locked"],
  [{ method_healthy: false }, "missing_payment_method"], [{ next_cycle_at: "2026-11-06T00:00:00Z" }, "edit_window_closed"],
])("reports blocker precedence %j without quoting", async (change, reason) => {
  const f = fixture(); Object.assign(f.row, change);
  expect((await f.editor.preview(actor, request)).preview).toMatchObject({ canApply: false, blockedReason: reason });
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
});
it("requires a fresh equal quote before any non-replay apply and never accepts browser money", async () => {
  const f = fixture(), preview = await f.editor.preview(actor, request);
  vi.mocked(f.options.quotePort.createServerAuthoritativeQuote).mockRejectedValue(new Error("fresh-price-failed"));
  await expect(f.editor.apply(actor, "fresh-apply-key", { ...request, acceptedQuoteHash: preview.quoteHash })).rejects.toThrow("fresh-price-failed");
  expect(f.calls.some(call => call.sql.includes("SELECT public.subscription_package_edit_apply"))).toBe(false);
  await expect(f.editor.preview(actor, { ...request, newRecurringPrice: money(1) } as PackageEditRequest)).rejects.toThrow("subscription_reprice_invalid_request");
});
it.each(["subscription_reprice_quote_not_accepted", "subscription_reprice_below_minimum_order_units", "subscription_reprice_unknown_variant:synthetic", "subscription_reprice_invalid_base_mix"])("maps %s to a customer request refusal", reason => {
  expect(mapPackageEditError(new Error(reason), "apply")).toMatchObject({ status: 400, code: "BAD_REQUEST", reason });
});
it.each(["subscription_edit_quote_drift", "subscription_edit_quote_expired", "subscription_edit_quote_already_used", "subscription_edit_quote_required",
  "subscription_edit_stale_template", "subscription_edit_window_closed", "subscription_command_payment_blocked", "subscription_lifecycle_payment_blocked", "subscription_command_forbidden", "subscription_command_idempotency_conflict"])("maps durable %s only on apply", reason => {
  expect(mapPackageEditError(new Error(reason), "apply")).toMatchObject({ status: 409, code: "CONFLICT", reason });
  expect(mapPackageEditError(new Error(reason), "preview")).toEqual({ status: 503, code: "UPSTREAM_UNAVAILABLE", message: "Customer subscription preview failed" });
});
it.each(["subscription_reprice_minimum_base_units_unavailable", "subscription_reprice_unavailable", "subscription_reprice_prices_undefined", "network failure"])("keeps unavailable/unknown %s generic", reason => {
  expect(mapPackageEditError(new Error(reason), "apply")).toEqual({ status: 503, code: "UPSTREAM_UNAVAILABLE", message: "Customer subscription action failed" });
});

it("starts preview expiry before quoting but records and applies with the subsequent server clock", async () => {
  const f = fixture(); let clock = "2026-11-05T00:00:00Z"; f.options.now = () => clock;
  const quote = f.options.quotePort.createServerAuthoritativeQuote;
  f.options.quotePort.createServerAuthoritativeQuote = async input => { const result = await quote(input); clock = "2026-11-05T00:20:00Z"; return result; };
  const preview = await f.editor.preview(actor, request), record = f.calls.find(call => call.sql.includes("subscription_quote_preview_record"))!;
  expect(preview.quoteExpiresAt).toBe("2026-11-05T00:15:00.000Z"); expect(record.values?.[9]).toBe("2026-11-05T00:20:00Z");
  await f.editor.apply(actor, "clock-apply-key", { ...request, acceptedQuoteHash: preview.quoteHash });
  expect(f.calls.find(call => call.sql.includes("SELECT public.subscription_package_edit_apply"))!.values?.[5]).toBe("2026-11-05T00:20:00Z");
});

it("retains a string reprice reason but exposes only the matched durable token from RPC diagnostics", () => {
  expect(mapPackageEditError("subscription_reprice_invalid_addons", "apply")).toMatchObject({ status: 400, reason: "subscription_reprice_invalid_addons" });
  expect(mapPackageEditError({ message: "RPC failed: subscription_edit_quote_expired; private diagnostic" }, "apply"))
    .toMatchObject({ status: 409, reason: "subscription_edit_quote_expired" });
});


it.each([
  { action: "swap_base_line", fromVariantId: id, toVariantId: id },
  { action: "add_addon", variantId: id, qty: 2 },
  { action: "update_plan_length", planDays: 10 },
  { action: "update_base_mix", base: [{ variantId: id, qty: 4 }] },
  { action: "update_portion", portionMode: "portion" },
] as const)("binds exact $action previews and applies through the shared ledger", async fields => {
  const f = fixture(); f.options.portionModes = { full: { mode: "full", factor: 1 }, reduced: { mode: "portion", factor: 0.5 } };
  f.options.compositionRulesPort.resizeComposition = async input => ({ coreLines: input.coreLines.map(line => ({ ...line, qty: 2 })),
    constraint: { ...input.constraint, data: { mode: "portion", portionFactor: 0.5 } } });
  const input = { ...fields, subscriptionId: id } as ExactSubscriptionEditRequest;
  const preview = await f.editor.preview(actor, input);
  expect(preview.preview.action).toBe(fields.action); expect(preview.packageEdit).toBeUndefined();
  const record = f.calls.find(call => call.sql.includes("subscription_quote_preview_record"))!;
  expect(record.sql).toContain(`'${fields.action}'`); expect(record.values?.[8]).toEqual({});
  const response = await f.editor.apply(actor, "exact-apply-key", { ...input, acceptedQuoteHash: preview.quoteHash });
  expect(response.action).toBe(fields.action);
  const call = f.calls.find(call => call.sql.includes("SELECT public.subscription_line_edit_apply"))!;
  expect(call.values?.[4]).toBe(fields.action);
  expect(call.values?.[5]).toMatchObject({ request: { action: fields.action, acceptedQuoteHash: preview.quoteHash } });
});
it.each(["remove_addon", "update_addon_quantity"] as const)("keeps absent exact %s previews unavailable", async action => {
  const f = fixture(); await expect(f.editor.preview(actor, { subscriptionId: id, action, variantId: client, ...(action === "update_addon_quantity" ? { qty: 2 } : {}) } as ExactSubscriptionEditRequest))
    .rejects.toThrow("subscription_preview_reprice_unavailable");
});
it("replays an exact completed key before changed pricing or missing portion configuration", async () => {
  const f = fixture(); f.replay("update_portion");
  vi.mocked(f.options.quotePort.createServerAuthoritativeQuote).mockRejectedValue(new Error("must not re-quote"));
  const result = await f.editor.apply(actor, "completed-exact-key", { subscriptionId: id, action: "update_portion", portionMode: "portion", acceptedQuoteHash: "a".repeat(64) });
  expect(result).toMatchObject({ status: "replayed", action: "update_portion", originalStatus: "applied" });
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
});
it("rejects generic aliases and customer-supplied exact price evidence", async () => {
  const f = fixture();
  for (const input of [{ subscriptionId: id, action: "resize_bundle" }, { subscriptionId: id, action: "update_portion", portionMode: "portion", lines: [] }]) {
    await expect(f.editor.preview(actor, input as ExactSubscriptionEditRequest)).rejects.toThrow("subscription_reprice_invalid_request");
  }
});
it("maps exact durable conflicts and plan unservable errors without mapping dependency failures", () => {
  for (const code of ["conflict_duplicate_line", "not_found_line", "not_found_addon", "base_total_mismatch"]) {
    expect(mapPackageEditError(new Error(`subscription_edit_${code}`), "apply")).toMatchObject({ status: 409, reason: `subscription_edit_${code}` });
  }
  expect(mapPackageEditError(new Error("subscription_reprice_plan_length_unservable"), "preview", "update_plan_length"))
    .toMatchObject({ status: 400, message: "plan_length_unavailable" });
});

it.each(["classic", "exact"] as const)("refuses %s admission on preview and fresh apply before ledger or writer", async kind => {
  const f = fixture(); f.options.admitSubscriptionTerms = vi.fn(() => { throw new Error("subscription_reprice_terms_not_admitted"); });
  const editor = createPostgresPackageEditor(f.options), input = kind === "classic" ? request
    : { subscriptionId: id, action: "update_plan_length" as const, planDays: 21 };
  f.options.compositionRulesPort.resizeComposition = async value => ({ coreLines: value.coreLines, constraint: value.constraint });
  await expect(editor.preview(actor, input)).rejects.toThrow("subscription_reprice_terms_not_admitted");
  await expect(editor.apply(actor, "refused-admission", input)).rejects.toThrow("subscription_reprice_terms_not_admitted");
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
  expect(f.calls.some(call => /subscription_(?:quote_preview_record|package_edit_apply|line_edit_apply)\(/u.test(call.sql))).toBe(false);
});
it("rechecks admission on apply after a successful preview even when the quote would be identical", async () => {
  const f = fixture(); let allowed = true;
  f.options.admitSubscriptionTerms = () => { if (!allowed) throw new Error("subscription_reprice_terms_not_admitted"); };
  const editor = createPostgresPackageEditor(f.options), preview = await editor.preview(actor, request); allowed = false;
  await expect(editor.apply(actor, "withdrawn-after-preview", { ...request, acceptedQuoteHash: preview.quoteHash })).rejects.toThrow("subscription_reprice_terms_not_admitted");
  expect(f.calls.filter(call => call.sql.includes("subscription_quote_preview_record("))).toHaveLength(1);
  expect(f.calls.some(call => call.sql.includes("subscription_package_edit_apply("))).toBe(false);
  expect(mapPackageEditError(new Error("subscription_reprice_terms_not_admitted"), "preview")).toMatchObject({ status: 400, reason: "subscription_reprice_terms_not_admitted" });
});

it("applies default 15-minute and custom quoteTtlMinutes on preview and refuses invalid values", async () => {
  for (const [quoteTtlMinutes, expectedIso] of [
    [undefined, "2040-01-01T00:15:00.000Z"],
    [1, "2040-01-01T00:01:00.000Z"],
    [45, "2040-01-01T00:45:00.000Z"],
    [1440, "2040-01-02T00:00:00.000Z"],
  ] as const) {
    const f = fixture();
    f.row.next_cycle_at = "2040-02-01T00:00:00Z";
    const editor = createPostgresPackageEditor({
      ...f.options,
      now: () => "2040-01-01T00:00:00Z",
      ...(quoteTtlMinutes === undefined ? {} : { quoteTtlMinutes }),
    });
    const preview = await editor.preview(actor, request);
    expect(preview.quoteExpiresAt).toBe(expectedIso);
    const record = f.calls.find(call => call.sql.includes("subscription_quote_preview_record"))!;
    expect(record.values?.[5]).toBe(expectedIso);
  }
  for (const bad of [0, -1, 1.5, 1441, Infinity, NaN]) {
    const f = fixture();
    expect(() => createPostgresPackageEditor({ ...f.options, quoteTtlMinutes: bad }))
      .toThrow("subscription_edit_quote_ttl_minutes_policy_invalid");
  }
});

it.each(["classic", "exact"])("binds the retained group delivery charge to %s totals and acceptance", async kind => {
  const purchase = { shippingAmountMinor: 50 };
  const f = fixture({ currency_code: "XXX", product_minor: "400", purchase_facts: purchase });
  const input = kind === "classic" ? request : { subscriptionId: id, action: "add_addon" as const, variantId: id, qty: 2 };
  const preview = await f.editor.preview(actor, input);
  expect(preview).toMatchObject({ currentTotal: money(450), newTotal: money(872), delta: money(422),
    packageEdit: { shipping: { currentMinor: 50, proposedMinor: 50 } } });
  expect(f.options.quotePort.createServerAuthoritativeQuote).toHaveBeenCalledTimes(1);
  expect(f.calls.find(call => call.sql.includes("subscription_quote_preview_record"))!.values?.[8])
    .toEqual({ currentRecurringPrice: money(450), newRecurringPrice: money(872), delta: money(422) });
  purchase.shippingAmountMinor = 51;
  await expect(f.editor.apply(actor, "group-edit-key", { ...input, acceptedQuoteHash: preview.quoteHash }))
    .rejects.toThrow("subscription_reprice_quote_not_accepted");
  expect(f.calls.some(call => call.sql.includes("AS response"))).toBe(false);
});

it("refuses direct package edits on virtual bundle subscriptions and maps the refusal cleanly", async () => {
  const f = fixture();
  Object.assign(f.row, { has_bundle: true });
  await expect(f.editor.preview(actor, request)).rejects.toThrow("subscription_edit_bundle_not_allowed");
  await expect(f.editor.apply(actor, "bundle-blocked-key", request)).rejects.toThrow("subscription_edit_bundle_not_allowed");
  expect(f.calls.at(-1)?.sql).toContain("FOR UPDATE OF s");
  expect(f.options.quotePort.createServerAuthoritativeQuote).not.toHaveBeenCalled();
  expect(f.calls.find(call => call.sql.startsWith("SELECT s.*"))?.sql).toContain("to_jsonb(t)->'bundle_template' IS DISTINCT FROM 'null'::jsonb");
  for (const phase of ["preview", "apply"] as const) {
    expect(mapPackageEditError(new Error("subscription_edit_bundle_not_allowed"), phase)).toEqual({
      status: 409, code: "CONFLICT", message: "Customer subscription action is not allowed", reason: "subscription_edit_bundle_not_allowed",
    });
  }
});
