import type { FulfillmentProductSyncPort, FulfillmentProductSyncProvider } from "./contracts/index.js";
import { reference, safeDiagnosticCode } from "./dispatchProjection.js";
type PackKind = "unit" | "collective";
type PackUpsertConflict = Awaited<ReturnType<FulfillmentProductSyncPort["upsertPulledPack"]>>["conflict"];
type ReconciliationConflict = Parameters<FulfillmentProductSyncPort["recordReconciliationEvidence"]>[0]["conflictKind"];
type SyncIdentity = Parameters<FulfillmentProductSyncPort["recordReconciliationEvidence"]>[0]["identity"];
type ProductSyncFailureStage =
  | "ensure_product"
  | "get_product_packs"
  | "add_product_pack"
  | "mark_pack_synced"
  | "upsert_pulled_pack"
  | "record_reconciliation_evidence"
  | "resolve_reconciliation_evidence";
interface ProductSyncFailureDiagnostic {
  mode: "push" | "pull";
  skuRef: string | null;
  stage: ProductSyncFailureStage;
  status: number | null;
  code: string | null;
  reason: string;
  retryable: boolean;
}
interface ProductSyncResult {
  ok: boolean;
  pushedProducts: number;
  pushedPacks: number;
  skippedProducts: number;
  pulledSkus: number;
  ingestedPacks: number;
  reconciliations: number;
  replayed: number;
  failures: number;
  providerCalls: number;
  syncRunId: string;
  reason?: string;
  errors?: ProductSyncFailureDiagnostic[];
}

function packKindForQuantity(quantity: number): PackKind {
  return quantity > 1 ? "collective" : "unit";
}

function reconciliationKindFor(conflict: PackUpsertConflict): ReconciliationConflict | null {
  switch (conflict) {
    case "sku_not_found":
      return "unknown_sku";
    case "ean_owned_by_other_sku":
      return "ean_conflict";
    case "local_locked_mismatch":
      return "kind_quantity_conflict";
    default:
      return null;
  }
}

function recordProductSyncFailure(
  result: ProductSyncResult,
  mode: "push" | "pull",
  sku: string,
  stage: ProductSyncFailureStage,
  error: unknown,
  redactSkuRefs: boolean,
): void {
  result.ok = false;
  result.failures += 1;
  result.reason = result.reason ?? "product_sync_operation_failed";
  const fields = error && typeof error === "object"
    ? (error as { status?: unknown; code?: unknown; reason?: unknown; retryable?: unknown })
    : null;
  const status = typeof fields?.status === "number" && Number.isInteger(fields.status) && fields.status >= 100 && fields.status <= 599
    ? fields.status
    : null;
  const code = redactSkuRefs ? null : safeDiagnosticCode(fields?.code);
  const reason = (redactSkuRefs ? null : safeDiagnosticCode(fields?.reason)) ?? "product_sync_operation_failed";
  const retryable = fields?.retryable === true;
  (result.errors ??= []).push({
    mode,
    skuRef: redactSkuRefs ? null : reference(sku),
    stage,
    status,
    code,
    reason,
    retryable,
  });
}

export async function runFulfillmentProductSyncWorker(input: {
  port: FulfillmentProductSyncPort;
  provider: FulfillmentProductSyncProvider;
  mode?: "push" | "pull" | "both";
  /** Suppress SKU references and provider codes and reasons in failure diagnostics. Defaults to false. */
  redactSkuRefs?: boolean;
  now?: () => Date;
  compatibility: { identity(now: Date): SyncIdentity; evidenceKey(sku: string, ean: string, kind: ReconciliationConflict): string };
}): Promise<ProductSyncResult> {
  const redactSkuRefs = input.redactSkuRefs === true;
  const now = input.now?.() ?? new Date();
  const mode = input.mode ?? "both";
  const identity = input.compatibility.identity(now);
  const syncRunId = identity.syncRunId;
  const result: ProductSyncResult = {
    ok: true,
    pushedProducts: 0,
    pushedPacks: 0,
    skippedProducts: 0,
    pulledSkus: 0,
    ingestedPacks: 0,
    reconciliations: 0,
    replayed: 0,
    failures: 0,
    providerCalls: 0,
    syncRunId,
  };

  if (mode === "push" || mode === "both") await runPush(input, result, redactSkuRefs);
  if (mode === "pull" || mode === "both") await runPull(input, result, identity, redactSkuRefs);

  return result;
}

async function runPush(
  input: { port: FulfillmentProductSyncPort; provider: FulfillmentProductSyncProvider },
  result: ProductSyncResult,
  redactSkuRefs: boolean,
): Promise<void> {
  const localProducts = await input.port.listLocalProductPacks();
  for (const product of localProducts) {
    let stage: ProductSyncFailureStage = "ensure_product";
    try {
      const ensured = await input.provider.ensureProduct(product.sku);
      result.providerCalls += 1;
      if (ensured === null) {
        result.skippedProducts += 1;
        continue;
      }
      result.pushedProducts += ensured.replayed ? 0 : 1;
      if (ensured.replayed) result.replayed += 1;

      stage = "get_product_packs";
      const existingEans = new Set((await input.provider.getProductPacks(product.sku)).map((pack) => pack.ean));
      result.providerCalls += 1;
      for (const pack of product.packs) {
        if (existingEans.has(pack.ean)) continue;
        stage = "add_product_pack";
        await input.provider.addProductPack(product.sku, { ean: pack.ean, quantity: pack.quantity });
        result.providerCalls += 1;
        stage = "mark_pack_synced";
        await input.port.markPackSynced({ sku: product.sku, ean: pack.ean });
        result.pushedPacks += 1;
      }
    } catch (error) {
      recordProductSyncFailure(result, "push", product.sku, stage, error, redactSkuRefs);
    }
  }
}

async function runPull(
  input: Pick<Parameters<typeof runFulfillmentProductSyncWorker>[0], "port" | "provider" | "compatibility">,
  result: ProductSyncResult,
  identity: SyncIdentity,
  redactSkuRefs: boolean,
): Promise<void> {
  const syncRunId = identity.syncRunId;
  const skus = await input.provider.listStockedSkus();
  result.providerCalls += 1;
  for (const sku of skus.filter((value) => value.trim())) {
    let stage: ProductSyncFailureStage = "get_product_packs";
    try {
      const providerPacks = await input.provider.getProductPacks(sku);
      result.providerCalls += 1;
      result.pulledSkus += 1;
      const activeConflicts = new Set<ReconciliationConflict>();

      for (const pack of providerPacks.filter((entry) => entry.ean.trim())) {
        stage = "upsert_pulled_pack";
        const upsert = await input.port.upsertPulledPack({
          sku,
          ean: pack.ean,
          quantity: pack.quantity,
          kind: packKindForQuantity(pack.quantity),
        });
        const conflictKind = reconciliationKindFor(upsert.conflict);
        if (conflictKind === null) {
          if (!upsert.replayed) result.ingestedPacks += 1;
          else result.replayed += 1;
          continue;
        }
        activeConflicts.add(conflictKind);
        stage = "record_reconciliation_evidence";
        const evidence = await input.port.recordReconciliationEvidence({
          requestKey: input.compatibility.evidenceKey(sku, pack.ean, conflictKind),
          sku,
          ean: pack.ean,
          conflictKind,
          providerQuantity: pack.quantity,
          identity, refusal: null,
        });
        if (evidence.replayed) result.replayed += 1;
        else result.reconciliations += 1;
      }

      stage = "resolve_reconciliation_evidence";
      await input.port.resolveReconciliationEvidence({
        sku,
        activeConflictKinds: [...activeConflicts],
        syncRunId,
      });
    } catch (error) {
      recordProductSyncFailure(result, "pull", sku, stage, error, redactSkuRefs);
    }
  }
}
