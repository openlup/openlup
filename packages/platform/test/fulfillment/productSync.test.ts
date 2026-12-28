import { expect, it } from "vitest";
import { runFulfillmentProductSyncWorker as run } from "../../src/fulfillment/index.js";
import type { FulfillmentProductSyncPort } from "../../src/fulfillment/contracts/index.js";
import { at } from "./fixtures.js";

it("preserves additive push, dictionary skip, durable markers and pull ownership/conflict/failure rules", async () => {
  const added: string[] = [], marked: string[] = [], evidence: Parameters<FulfillmentProductSyncPort["recordReconciliationEvidence"]>[0][] = [], resolved: Parameters<FulfillmentProductSyncPort["resolveReconciliationEvidence"]>[0][] = [];
  const input: Parameters<typeof run>[0] = {
    now: () => new Date(at), compatibility: { identity: () => ({ providerRef: "warehouse-a", syncRunId: "legacy-product-run", collectedAt: at, sourceRevision: null, revisionSource: "collection" }), evidenceKey: (s, e, c) => `legacy:${s}:${e}:${c}` },
    provider: { async ensureProduct(sku) { return sku === "skip" ? null : { replayed: true }; },
      async getProductPacks(sku) { if (sku === "failure") throw new Error("synthetic-secret"); return sku === "push" ? [{ ean: "known", quantity: 1 }] : [{ ean: "unit", quantity: 1 }, { ean: "locked", quantity: 2 }, { ean: "owned", quantity: 3 }, { ean: "unknown", quantity: 1 }]; },
      async addProductPack(_sku, pack) { added.push(pack.ean); }, async listStockedSkus() { return ["pull", "failure", " "]; } },
    port: { async listLocalProductPacks() { return [{ sku: "push", packs: [{ ean: "known", quantity: 1, kind: "unit" }, { ean: "new", quantity: 2, kind: "collective" }] }, { sku: "skip", packs: [] }]; },
      async markPackSynced(value) { marked.push(value.ean); }, async upsertPulledPack(value) { return { conflict: value.ean === "locked" ? "local_locked_mismatch" : value.ean === "owned" ? "ean_owned_by_other_sku" : value.ean === "unknown" ? "sku_not_found" : "none", replayed: value.ean === "unit" }; },
      async recordReconciliationEvidence(value) { evidence.push(value); return { replayed: false }; }, async resolveReconciliationEvidence(value) { resolved.push(value); return { resolved: 0 }; } },
  };
  expect(await run(input)).toMatchObject({ ok: false, pushedProducts: 0, pushedPacks: 1, skippedProducts: 1, pulledSkus: 1, reconciliations: 3, failures: 1, reason: "product_sync_operation_failed" });
  expect(added).toEqual(["new"]); expect(marked).toEqual(["new"]);
  expect(evidence.map(e => e.conflictKind)).toEqual(["kind_quantity_conflict", "ean_conflict", "unknown_sku"]);
  expect(resolved).toEqual([{ sku: "pull", activeConflictKinds: ["kind_quantity_conflict", "ean_conflict", "unknown_sku"], syncRunId: "legacy-product-run" }]);
  expect(JSON.stringify(evidence)).not.toContain("synthetic-secret");
});

it("preserves per-SKU stage and HTTP status diagnostics across runPush and runPull failures without leaking prose or unsafe SKUs", async () => {
  const httpError = (status: number, code: string, reason: string, retryable: boolean) =>
    Object.assign(new Error("https://private.invalid/?token=secret"), { status, code, reason, retryable });
  const pushResult = await run({
    mode: "push",
    now: () => new Date(at),
    compatibility: {
      identity: () => ({ providerRef: "warehouse-a", syncRunId: "push-diag", collectedAt: at, sourceRevision: null, revisionSource: "collection" }),
      evidenceKey: (s, e, c) => `${s}:${e}:${c}`,
    },
    provider: {
      async ensureProduct(sku) {
        if (sku === "SKU-FAIL-ENSURE") throw httpError(503, "UPSTREAM_BUSY", "io_failure", true);
        return { replayed: false };
      },
      async getProductPacks() { return []; },
      async addProductPack(sku) {
        if (sku === "SKU-FAIL-PACK") throw httpError(422, "INVALID_PACK", "malformed", false);
      },
      async listStockedSkus() { return []; },
    },
    port: {
      async listLocalProductPacks() {
        return [
          { sku: "SKU-FAIL-ENSURE", packs: [{ ean: "12345678", quantity: 1, kind: "unit" }] },
          { sku: "SKU-FAIL-PACK", packs: [{ ean: "12345679", quantity: 2, kind: "collective" }] },
        ];
      },
      async markPackSynced() {},
      async upsertPulledPack() { return { conflict: "none", replayed: false }; },
      async recordReconciliationEvidence() { return { replayed: false }; },
      async resolveReconciliationEvidence() { return { resolved: 0 }; },
    },
  });
  expect(pushResult).toMatchObject({
    ok: false, failures: 2, pushedProducts: 1, pushedPacks: 0, reason: "product_sync_operation_failed",
    errors: [
      { mode: "push", skuRef: "SKU-FAIL-ENSURE", stage: "ensure_product", status: 503, code: "UPSTREAM_BUSY", reason: "io_failure", retryable: true },
      { mode: "push", skuRef: "SKU-FAIL-PACK", stage: "add_product_pack", status: 422, code: "INVALID_PACK", reason: "malformed", retryable: false },
    ],
  });
  expect(JSON.stringify(pushResult)).not.toContain("secret");

  const pullResult = await run({
    mode: "pull",
    now: () => new Date(at),
    compatibility: {
      identity: () => ({ providerRef: "warehouse-a", syncRunId: "pull-diag", collectedAt: at, sourceRevision: null, revisionSource: "collection" }),
      evidenceKey: (s, e, c) => `${s}:${e}:${c}`,
    },
    provider: {
      async ensureProduct() { return null; },
      async getProductPacks(sku) {
        if (sku === "SKU/UNSAFE") throw httpError(404, "http_404", "io_failure", false);
        return [{ ean: "12345678", quantity: 1 }];
      },
      async addProductPack() {},
      async listStockedSkus() { return ["SKU/UNSAFE", "SKU-DB-FAIL"]; },
    },
    port: {
      async listLocalProductPacks() { return []; },
      async markPackSynced() {},
      async upsertPulledPack() { throw Object.assign(new Error("db secret"), { code: "23505" }); },
      async recordReconciliationEvidence() { return { replayed: false }; },
      async resolveReconciliationEvidence() { return { resolved: 0 }; },
    },
  });
  expect(pullResult).toMatchObject({
    ok: false, failures: 2, pulledSkus: 1, reason: "product_sync_operation_failed",
    errors: [
      { mode: "pull", skuRef: null, stage: "get_product_packs", status: 404, code: "http_404", reason: "io_failure", retryable: false },
      { mode: "pull", skuRef: "SKU-DB-FAIL", stage: "upsert_pulled_pack", status: null, code: "23505", reason: "product_sync_operation_failed", retryable: false },
    ],
  });
  expect(JSON.stringify(pullResult)).not.toMatch(/secret|SKU\/UNSAFE/);
});

it("redacts SKU references and reflected diagnostic fields in both directions only when enabled", async () => {
  const calls: string[] = [];
  function fail(sku: string): never {
    calls.push(sku);
    throw Object.assign(new Error(sku), { status: 503, code: sku, reason: sku, retryable: true });
  }
  const input: Parameters<typeof run>[0] = {
    compatibility: {
      identity: () => ({ providerRef: "warehouse-a", syncRunId: "run-id", collectedAt: at, sourceRevision: null, revisionSource: "collection" }),
      evidenceKey: (sku) => sku,
    },
    provider: {
      async ensureProduct(sku) { return fail(sku); },
      async getProductPacks(sku) { return fail(sku); },
      async addProductPack() {},
      async listStockedSkus() { return ["private_pull"]; },
    },
    port: {
      async listLocalProductPacks() { return [{ sku: "private_push", packs: [] }]; },
      async markPackSynced() {},
      async upsertPulledPack() { return { conflict: "none", replayed: false }; },
      async recordReconciliationEvidence() { return { replayed: false }; },
      async resolveReconciliationEvidence() { return { resolved: 0 }; },
    },
  };
  const original = await run(input);
  expect(original.errors).toMatchObject(["private_push", "private_pull"].map(sku => ({ skuRef: sku, code: sku, reason: sku })));
  expect(JSON.stringify(await run({ ...input, redactSkuRefs: false }))).toBe(JSON.stringify(original));
  const result = await run({ ...input, redactSkuRefs: true });
  expect(JSON.stringify(result)).not.toMatch(/private_push|private_pull/);
  expect(result).toEqual({
    ...original,
    errors: original.errors?.map(error => ({ ...error, skuRef: null, code: null, reason: "product_sync_operation_failed" })),
  });
  expect(calls).toEqual(Array(3).fill(["private_push", "private_pull"]).flat());
});
