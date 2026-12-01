import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalCatalogPriceSetupCommandV2,
  catalogPriceSetupApplyResultV2Schema,
  catalogPriceSetupCommandV2Schema,
  catalogPriceSetupReceiptV2Schema,
  createCatalogPriceSetupHandlerV2,
  createPostgresCatalogPriceSetupV2Store,
  type CatalogPriceSetupV2StorePort,
} from "../../src/pricing/index.js";

const variantId = "11111111-1111-4111-8111-111111111111";
const priceListId = "22222222-2222-4222-8222-222222222222";
const entryId = "33333333-3333-4333-8333-333333333333";
const prevEntryId = "44444444-4444-4444-8444-444444444444";
const actorId = "55555555-5555-4555-8555-555555555555";
const approvalId = "66666666-6666-4666-8666-666666666666";

const netCommand = {
  schemaVersion: 2 as const,
  commandKey: "cmd-v2-net-1",
  variantId,
  priceListId,
  mode: "one_time" as const,
  minQty: 1 as const,
  amountKind: "net" as const,
  expectedListAmountBasis: "tax_exclusive" as const,
  unitPriceMinor: 2500,
  expected: { entryId: null, unitPriceMinor: null, amountKind: null },
};

const netReceipt = {
  commandKey: netCommand.commandKey,
  variantId,
  priceListId,
  actorId,
  amountBasis: "tax_exclusive" as const,
  previous: null,
  current: {
    entryId,
    unitPriceMinor: 2500,
    validFrom: "2026-12-01T12:00:00.000Z",
    amountKind: "net" as const,
  },
};

describe("catalogPriceSetup V2 contracts, handler, and postgres store", () => {
  it("validates net/tax_exclusive and gross/tax_inclusive V2 commands and rejects malformed payloads", () => {
    expect(catalogPriceSetupCommandV2Schema.safeParse(netCommand).success).toBe(true);
    expect(catalogPriceSetupCommandV2Schema.safeParse({
      ...netCommand,
      amountKind: "gross",
      expectedListAmountBasis: "tax_inclusive",
      expected: { entryId: prevEntryId, unitPriceMinor: 2000, amountKind: "gross" },
    }).success).toBe(true);

    for (const bad of [
      { schemaVersion: 1 },
      { amountKind: "other" },
      { expectedListAmountBasis: "inclusive" },
      { unitPriceMinor: 0 },
      { expected: { entryId: prevEntryId, unitPriceMinor: 2000, amountKind: null } },
      { expected: { entryId: null, unitPriceMinor: null } },
      { extra: true },
    ]) {
      expect(catalogPriceSetupCommandV2Schema.safeParse({ ...netCommand, ...bad }).success).toBe(false);
    }
  });

  it("canonicalizes keys deterministically and computes SHA-256 fingerprint in handler", async () => {
    const apply = vi.fn<CatalogPriceSetupV2StorePort["apply"]>(async () => ({
      outcome: "committed",
      receipt: netReceipt,
    }));
    const handler = createCatalogPriceSetupHandlerV2({
      store: { apply },
      authorizeOperator: async () => ({ actorId }),
    });

    const result = await handler.apply(netCommand, {});
    expect(result).toEqual({ outcome: "committed", receipt: netReceipt });

    const canonical = canonicalCatalogPriceSetupCommandV2(netCommand);
    const expectedFingerprint = createHash("sha256").update(canonical).digest("hex");
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      canonicalCommand: canonical,
      fingerprint: expectedFingerprint,
    });
  });

  it("fails closed when operator is unauthorized, input invalid, or receipt mismatches command", async () => {
    const apply = vi.fn<CatalogPriceSetupV2StorePort["apply"]>(async () => ({
      outcome: "committed",
      receipt: { ...netReceipt, amountBasis: "tax_inclusive" },
    }));
    const unauth = createCatalogPriceSetupHandlerV2({
      store: { apply },
      authorizeOperator: async () => null,
    });
    expect(await unauth.apply(netCommand, {})).toEqual({
      outcome: "unauthorized",
      reason: "operator_required",
    });
    expect(apply).not.toHaveBeenCalled();

    const authed = createCatalogPriceSetupHandlerV2({
      store: { apply },
      authorizeOperator: async () => ({ actorId }),
    });
    expect(await authed.apply({ ...netCommand, unitPriceMinor: -5 }, {})).toEqual({
      outcome: "validation_issue",
      reason: "price_setup_input_invalid",
    });
    expect(await authed.apply(netCommand, {})).toEqual({
      outcome: "dependency_unavailable",
      reason: "price_setup_dependency_unavailable",
    });
  });

  it("rejects mismatched amountKind / basis pairs in command schema, canonicalizer, receipt schema, and handler without calling store", async () => {
    const mismatchedCommands = [
      { ...netCommand, expectedListAmountBasis: "tax_exclusive" as const, amountKind: "gross" as const },
      { ...netCommand, expectedListAmountBasis: "tax_inclusive" as const, amountKind: "net" as const },
    ];
    const apply = vi.fn<CatalogPriceSetupV2StorePort["apply"]>(async () => ({
      outcome: "committed",
      receipt: netReceipt,
    }));
    const handler = createCatalogPriceSetupHandlerV2({
      store: { apply },
      authorizeOperator: async () => ({ actorId }),
    });

    for (const bad of mismatchedCommands) {
      expect(catalogPriceSetupCommandV2Schema.safeParse(bad).success).toBe(false);
      expect(() => canonicalCatalogPriceSetupCommandV2(bad)).toThrow();
      expect(await handler.apply(bad, {})).toEqual({
        outcome: "validation_issue",
        reason: "price_setup_input_invalid",
      });
    }
    expect(apply).not.toHaveBeenCalled();

    const mismatchedReceipts = [
      { ...netReceipt, amountBasis: "tax_exclusive" as const, current: { ...netReceipt.current, amountKind: "gross" as const } },
      { ...netReceipt, amountBasis: "tax_inclusive" as const, current: { ...netReceipt.current, amountKind: "net" as const } },
    ];
    for (const badReceipt of mismatchedReceipts) {
      expect(catalogPriceSetupReceiptV2Schema.safeParse(badReceipt).success).toBe(false);
      expect(catalogPriceSetupApplyResultV2Schema.safeParse({ outcome: "committed", receipt: badReceipt }).success).toBe(false);
    }
  });

  it("rejects malformed approvalId before calling store and forwards valid approvalId", async () => {
    const apply = vi.fn<CatalogPriceSetupV2StorePort["apply"]>(async () => ({
      outcome: "committed",
      receipt: netReceipt,
    }));
    const handler = createCatalogPriceSetupHandlerV2({
      store: { apply },
      authorizeOperator: async () => ({ actorId }),
    });

    for (const badApprovalId of ["not-a-uuid", "", approvalId.toUpperCase()]) {
      expect(await handler.apply(netCommand, {}, { approvalId: badApprovalId })).toEqual({
        outcome: "validation_issue",
        reason: "price_setup_input_invalid",
      });
    }
    expect(apply).not.toHaveBeenCalled();

    const ok = await handler.apply(netCommand, {}, { approvalId });
    expect(ok).toEqual({ outcome: "committed", receipt: netReceipt });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0]?.approvalId).toBe(approvalId);
  });

  it("routes postgres V2 store to catalog_price_setup_apply or catalog_price_setup_apply_v2 and maps refusals", async () => {
    const query = vi.fn(async () => ({ rows: [{ result: { outcome: "committed", receipt: netReceipt } }] }));
    const store = createPostgresCatalogPriceSetupV2Store({ query });
    const canonicalCommand = canonicalCatalogPriceSetupCommandV2(netCommand);
    const fingerprint = createHash("sha256").update(canonicalCommand).digest("hex");

    const direct = await store.apply({ canonicalCommand, fingerprint });
    expect(catalogPriceSetupApplyResultV2Schema.safeParse(direct).success).toBe(true);
    expect(query).toHaveBeenLastCalledWith(
      "SELECT public.catalog_price_setup_apply($1::text,$2::text) AS result",
      [canonicalCommand, fingerprint],
    );

    await store.apply({ canonicalCommand, fingerprint, approvalId });
    expect(query).toHaveBeenLastCalledWith(
      "SELECT public.catalog_price_setup_apply_v2($1::text,$2::text,$3::uuid) AS result",
      [canonicalCommand, fingerprint, approvalId],
    );

    const errStore = createPostgresCatalogPriceSetupV2Store({
      query: async () => { throw { code: "40001", message: "conflict" }; },
    });
    expect(await errStore.apply({ canonicalCommand, fingerprint })).toEqual({
      outcome: "conflict",
      reason: "expected_state_mismatch",
    });
  });
});
