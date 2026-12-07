import type { InvoiceFacts, InvoiceIdentity, InvoiceLine, InvoiceStorePort, InvoiceHostPorts, InvoiceProviderPort } from "./contracts/index.js";
import { allocateDiscountedGrossTotals } from "./accountingLineAllocation.js";
import { claimInvoiceSellerRevision } from "./sellerRevision.js";
import { createNativeUnsupportedInvoicePorts } from "./nativeUnsupported.js";

/** Input merchandise line for tax-inclusive native invoice position projection. */
export interface PostgresTaxInclusiveInvoicePositionInputLine {
  readonly description: string;
  readonly quantity: number;
  readonly catalogUnitGrossMinor: number;
  readonly catalogTotalGrossMinor: number;
  readonly vatRateBps: number;
  readonly effectiveTotalGrossMinor?: number;
  readonly discountAllocatedMinor?: number;
}

/** Input totals and lines for `projectPostgresTaxInclusiveInvoicePositions`. */
export interface PostgresTaxInclusiveInvoiceProjectionInput {
  readonly lines: readonly PostgresTaxInclusiveInvoicePositionInputLine[];
  readonly orderDiscountMinor: number;
  readonly shippingGrossMinor: number;
  readonly shippingDiscountMinor: number;
  readonly totalGrossMinor: number;
  readonly deliveryDescription?: string;
}

/** Projected canonical invoice position satisfying both `InvoiceLine` and `mapCanonicalIssueLines`. */
export interface PostgresTaxInclusiveInvoicePosition extends InvoiceLine {
  readonly name: string;
  readonly vatRate: string;
  readonly vatRateBps: number;
}

/** Projected tax-inclusive invoice positions and totals with zero minor-unit drift. */
export interface PostgresTaxInclusiveInvoiceProjection {
  readonly positions: readonly PostgresTaxInclusiveInvoicePosition[];
  readonly totalNetMinor: number;
  readonly totalTaxMinor: number;
  readonly totalGrossMinor: number;
  readonly chargedTotalGrossMinor: number;
}

type InvoiceClaim = Parameters<InvoiceStorePort["preflight"]>[0]["claim"];
type NativeStore = InvoiceStorePort & {
  /** Read-only discovery before a host can install facts. Replays may repeat targets. */
  discoverDuties(limit: number, afterDutyId?: string | null): Promise<readonly { readonly dutyId: string; readonly orderId: string }[]>;
};
type DeliveryClaim = Exclude<Awaited<ReturnType<InvoiceStorePort["claimDeliveries"]>>, { kind: "unsupported" }>[number];
type DeliveryProjection = {
  /** Host-owned M04 keys, presentation and recipient resolution, after leasing.
   * Return only the envelope for this document; a failed projection never sends.
   */
  projectDelivery(input: { readonly deliveryRef: string; readonly documentId: string; readonly channel: string; readonly recipientRef: string; readonly attemptCount: number }): Promise<Pick<DeliveryClaim, "identity" | "delivery">>;
};
type Executor = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
const unsupported = { kind: "unsupported", code: "host_binding_required", retryable: false, effectMayHaveSucceeded: false } as const;

/** Bind an autocommit executor. Never pass a transaction spanning host/provider I/O.
 * Missing fiscal facts or delivery binding refuse before writes; no scheduler is installed.
 */
export function createPostgresInvoiceStore(
  db: Executor,
  options?: Partial<DeliveryProjection> & {
    readonly seller?: InvoiceHostPorts["seller"];
    readonly localDocumentTaxMode?: "none" | "captured_inclusive_vat";
  },
): NativeStore {
  async function call<T>(name: string, values: unknown[]): Promise<T> {
    const result = await db.query(`SELECT public.${name}(${values.map((_, i) => `$${i + 1}`).join(",")}) AS response`, values);
    if (result.rows[0]?.response === undefined) throw new Error("invoicing_native_response_missing");
    return result.rows[0].response as T;
  }
  const fence = (claim: InvoiceClaim) => [claim.dutyId, claim.token, claim.generation];
  return {
    ...createNativeUnsupportedInvoicePorts().store,
    async discoverDuties(limit, afterDutyId = null) {
      const result = await db.query(`SELECT d.id AS "dutyId", d.order_id AS "orderId"
        FROM public.invoicing_duties d
        WHERE ($2::uuid IS NULL OR d.id>$2::uuid)
          AND d.request_id IS NULL AND d.status IN ('owed','blocked')
          AND d.reversal IS NULL AND d.available_at<=now()
          AND NOT EXISTS (SELECT 1 FROM public.invoicing_fact_revisions f WHERE f.duty_id=d.id)
        ORDER BY d.id LIMIT least(greatest(coalesce($1::integer,10),1),100)`, [limit, afterDutyId]);
      return result.rows.map(row => ({ dutyId: row.dutyId as string, orderId: row.orderId as string }));
    },
    async captureDuty(v) {
      try { return await call<Awaited<ReturnType<InvoiceStorePort["captureDuty"]>>>("invoicing_request_with_seller_policy", [v.requestKey, v.sourceKind, v.sourceId, v.orderId, v.evidence, v.occurredAt]); }
      catch (error) { if (isConflict(error)) return { kind: "conflict", code: "identity_mismatch" }; throw error; }
    },
    async installFacts(v) {
      if (!validFacts(v.facts)) return unsupported;
      return call<Awaited<ReturnType<InvoiceStorePort["installFacts"]>>>("invoicing_install_facts", [v.dutyId, v.facts, v.facts.factRevision]);
    },
    sweep: limit => call("invoicing_sweep_duties", [limit]),
    async prepareFacts(v) {
      const result = await call<{ status: "owed" | "ready" | "issued" | "voided" | "unsupported" | "stale"; documentId?: string; requestId?: string; kind?: "retryable" | "legacy_facts_unproved" }>("invoicing_prepare_facts", [v.dutyId, v.token]);
      const { kind, ...rest } = result;
      return kind ? { ...rest, code: kind } : rest;
    },
    async finishFacts(v) {
      const result = await call<{ status: "owed" | "ready" | "issued" | "voided" | "unsupported" | "faulted" | "stale" }>("invoicing_finish_facts", [v.dutyId, v.token, { ...v.result, kind: v.result.code }]);
      return { ...result, dutyId: v.dutyId };
    },
    readDuties: orderId => call("invoicing_duty_readback", [orderId]),
    async claim(v) {
      if (!options?.seller) return unsupported;
      const selected = await claimInvoiceSellerRevision(() => options!.seller!.read({ orderId: v.orderId ?? null }));
      if (selected.kind !== "found") return unsupported;
      // Revisions are immutable. Refuse legacy/incomplete host projections before
      // the lease RPC mutates a duty; supported writers install through this store.
      const candidates = await db.query(`SELECT f.facts FROM public.invoicing_duties d
        JOIN public.invoicing_fact_revisions f ON f.duty_id=d.id
        WHERE ($1::uuid IS NULL OR d.order_id=$1) AND (d.provider IS NULL OR d.provider=$2)
          AND d.status IN ('ready','processing','unknown') AND d.available_at<=now()
          AND (d.status<>'processing' OR d.lease_until<=now())`, [v.orderId ?? null, v.providerRef]);
      if (candidates.rows.some(row => !validFacts(row.facts as InvoiceFacts))) return unsupported;
      const rows = await call<Record<string, unknown>[]>("invoicing_claim_with_seller", [v.limit, v.visibilitySeconds, v.providerRef, selected.seller, selected.revisionRef, v.orderId ?? null]);
      return rows.map(row => {
        const facts = row.facts as InvoiceFacts & { before?: InvoiceFacts; reason?: string; parentExternalId?: string };
        if (!validFacts(facts)) throw new Error("invoicing_native_facts_invalid");
        const correction = row.parent_duty_id !== null;
        return {
          dutyId: row.id as string, documentId: row.document_id as string, requestId: row.request_id as string,
          token: row.claim_token as string, generation: row.generation as number, leaseUntil: row.lease_until as string,
          identity: identity(row, facts), facts: { ...facts, seller: row.seller as InvoiceFacts["seller"], sellerRevision: row.sellerRevision as string, sellerMode: row.sellerMode as "frozen" | "legacy_fallback" },
          action: (row.last_result as { action: "create" | "readback" }).action,
          correction: correction ? { before: facts.before!, reason: facts.reason!, after: { totalNetMinor: 0, totalTaxMinor: 0, totalGrossMinor: 0 } } : null,
        };
      });
    },
    preflight: v => call("invoicing_preflight_duty", [...fence(v.claim), {
      kind: v.status === "unavailable" || v.status === "unknown" || v.status === "absent" || v.amountMinor === null || v.currency === null ? "unavailable" : "observed",
      outcome: v.status === "succeeded" ? "captured" : v.status,
      amountMinor: v.amountMinor, currency: v.currency, proof: v.status === "absent" ? v.evidence : v.proof,
    }]),
    async finish(v) {
      if (!sameIdentity(v.claim.identity, v.result.identity)) return unsupported;
      return call(v.claim.correction ? "invoicing_finish_correction" : "invoicing_finish_issue", [
        ...fence(v.claim), v.result.providerDocumentRef, v.result.providerDocumentNumber,
        { kind: v.result.kind === "issued" ? "issued" : "readback_found", externalId: v.result.providerDocumentRef,
          providerCreateIdentity: v.claim.identity.providerCreateIdentity, parentExternalId: v.claim.identity.parentProviderDocumentRef, proof: v.result.proof },
      ]);
    },
    async fail(v) {
      if (v.kind === "absent" && (!sameIdentity(v.claim.identity, v.evidence.identity)
        || !sameIdentity(v.claim.identity, v.evidence.evidence.scope)
        || v.evidence.evidence.exact !== true || v.evidence.evidence.complete !== true)) return unsupported;
      const evidence = v.kind === "absent"
        ? { kind: "authoritative_absence", providerCreateIdentity: v.claim.identity.providerCreateIdentity, proof: v.evidence.evidence }
        : { ...(v.kind === "retryable" ? { phase: "before_send" } : {}), proof: v.proof };
      const result = await call<{ kind: string }>("invoicing_fail_duty", [...fence(v.claim), v.kind, evidence, v.retrySeconds]);
      return { kind: result.kind === "stale" || result.kind === "voided" ? result.kind : "recorded" };
    },
    async requestReversal(v) {
      try {
      const result = await call<{ kind: "missing" | "voided" | "pending_readback" | "correction_requested" | "unsupported"; dutyId?: string; replayed?: boolean }>("invoicing_request_with_seller_policy", [v.requestKey, "correction", null, v.orderId, { ...v.proof, reason: v.reason }, null]);
      return result.kind === "unsupported" ? { ...result, kind: "unsupported_recorded" } : { ...result, kind: result.kind };
      } catch (error) { if (isConflict(error)) return { kind: "conflict", code: "identity_mismatch" }; throw error; }
    },
    async requestLocalDocument(v) {
      if (options?.localDocumentTaxMode === "captured_inclusive_vat") {
        return requestCapturedInclusiveLocalDocument(db, v);
      }
      const result = await db.query(LOCAL_DOCUMENT_SQL, [v.requestKey, v.orderId, v.providerRef]);
      const response = result.rows[0]?.response as { replayed?: boolean; document?: { id?: string; status?: string } } | undefined;
      if (typeof response?.document?.id !== "string" || typeof response.replayed !== "boolean" || typeof response.document.status !== "string") throw new Error("accounting_paid_order_document_response_invalid");
      const document = (await db.query("SELECT document_ref FROM public.accounting_documents WHERE id=$1::uuid", [response.document.id])).rows[0];
      if (typeof document?.document_ref !== "string") throw new Error("accounting_paid_order_document_reference_missing");
      return { kind: "requested", documentId: response.document.id, invoiceRef: document.document_ref, replayed: response.replayed, status: response.document.status };
    },
    async claimDeliveries(v) {
      if (typeof options?.projectDelivery !== "function") return unsupported;
      const rows = await call<{ delivery_id: string; document_id: string; channel: string; recipient_reference: string; claim_token: string; generation: number }[]>(
        "invoicing_claim_deliveries", [v.limit, v.visibilitySeconds, v.requireClearance, v.orderId ?? null]);
      if (!rows.length) return [];
      const documentIds = [...new Set(rows.map(row => row.document_id))];
      const docs = (await db.query(
        "SELECT id, order_id, provider_reference FROM public.accounting_documents WHERE id = ANY($1::uuid[])",
        [documentIds],
      )).rows;
      const docsById = new Map(docs.map(doc => [String(doc.id), doc]));
      const claims: DeliveryClaim[] = [];
      for (const row of rows) {
        let retryable = true;
        try {
          const projected = await options!.projectDelivery!({ deliveryRef: row.delivery_id, documentId: row.document_id,
            channel: row.channel, recipientRef: row.recipient_reference, attemptCount: row.generation });
          const doc = docsById.get(row.document_id);
          const { identity, delivery } = projected;
          if (!doc || !nonempty(doc.provider_reference) || identity.documentRef !== row.document_id
            || identity.providerDocumentRef !== doc.provider_reference || delivery.documentRef !== row.document_id
            || delivery.deliveryRef !== row.delivery_id || delivery.orderId !== doc.order_id
            || delivery.providerDocumentRef !== doc.provider_reference || delivery.attemptCount !== row.generation
            || delivery.orderRef !== identity.orderRef || delivery.invoiceRef !== identity.invoiceRef
            || !nonempty(delivery.requestKey) || !nonempty(delivery.recipient)) {
            retryable = false;
            throw new Error("invoicing_delivery_projection_invalid");
          }
          claims.push({ ...projected, token: row.claim_token, generation: row.generation, providerDocumentRef: doc.provider_reference });
        } catch {
          const settled = await call<{ kind: string }>("invoicing_settle_delivery", [
            row.delivery_id, row.claim_token, row.generation, "failed_before_send", null,
            { phase: "before_send", retryable, retrySeconds: Math.min(3600, 300 * Math.max(1, row.generation)),
              code: retryable ? "retryable" : "identity_mismatch" },
          ]);
          if (settled.kind !== "failed_before_send") throw new Error("invoicing_delivery_fence");
        }
      }
      return claims;
    },
    async settleDelivery(v) {
      if (typeof options?.projectDelivery !== "function") return unsupported;
      const doc = (await db.query(`SELECT doc.provider_reference FROM public.accounting_document_deliveries d
        JOIN public.accounting_documents doc ON doc.id=d.document_id WHERE d.id=$1::uuid`, [v.deliveryRef])).rows[0];
      if (!doc || doc.provider_reference !== v.providerDocumentRef) return unsupported;
      const result = v.result;
      const kind = result.kind === "provider_accepted" ? "sent" : result.kind;
      const receipt = result.kind === "provider_accepted" ? result.receiptRef : null;
      const evidence = result.kind === "failed_before_send"
        ? { phase: "before_send", retryable: result.retryable, retrySeconds: v.retrySeconds, code: result.code }
        : result.kind === "uncertain" ? { code: result.code, receiptHint: result.receiptRef } : { proof: result.proof };
      const settled = await call<{ kind: string; replayed?: boolean }>("invoicing_settle_delivery",
        [v.deliveryRef, v.token, v.generation, kind, receipt, evidence]);
      return { kind: settled.kind === "stale" ? "stale" : "recorded", replayed: settled.replayed ?? false };
    },
  };
}

function isConflict(error: unknown): boolean { return typeof error === "object" && error !== null && "code" in error && error.code === "23505"; }
function sameIdentity(a: InvoiceIdentity, b: InvoiceIdentity): boolean {
  return (Object.keys(a) as (keyof InvoiceIdentity)[]).every(key => a[key] === b[key]);
}
function identity(row: Record<string, unknown>, facts: InvoiceFacts & { parentExternalId?: string }): InvoiceIdentity {
  const correction = row.parent_duty_id !== null;
  return {
    providerRef: row.provider as string, requestKey: row.original_key as string,
    providerCreateIdentity: row.providerCreateIdentity as string, factRevision: facts.factRevision,
    orderRef: facts.refs.orderRef, invoiceRef: facts.refs.invoiceRef,
    operation: correction ? "full_reversal" : "issue", correctionRef: correction ? `invoicing:${row.id}` : null,
    parentProviderDocumentRef: correction ? facts.parentExternalId! : null,
  };
}
function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function validFacts(facts: InvoiceFacts): boolean {
  if (!facts || !nonempty(facts.factRevision) || !nonempty(facts.policyVersion) || !nonempty(facts.documentKind)
    || !facts.refs?.orderId || !facts.refs.orderRef || !facts.refs.invoiceRef || !facts.dates?.issueDate || !facts.dates.sellDate
    || !facts.buyer?.name || !facts.payment?.intentRef || facts.payment.currency !== facts.currency || typeof facts.clearanceRequired !== "boolean"
    || facts.currency?.length !== 3 || !Array.isArray(facts.lines) || !facts.lines.length) return false;
  const sums = [0, 0, 0];
  for (const line of facts.lines) {
    if (!line || !nonempty(line.description) || !Number.isSafeInteger(line.quantity) || line.quantity < 1
      || !Number.isSafeInteger(line.taxRateBps) || line.taxRateBps < 0 || line.taxRateBps > 10000
      || ![line.unitNetMinor, line.unitGrossMinor, line.totalNetMinor, line.totalTaxMinor, line.totalGrossMinor].every(Number.isSafeInteger)
      || line.totalNetMinor < 0 || line.totalTaxMinor < 0 || line.totalNetMinor + line.totalTaxMinor !== line.totalGrossMinor) return false;
    sums[0] += line.totalNetMinor; sums[1] += line.totalTaxMinor; sums[2] += line.totalGrossMinor;
  }
  return [facts.totalNetMinor, facts.totalTaxMinor, facts.totalGrossMinor].every((n, i) => Number.isSafeInteger(n) && n === sums[i])
    && facts.chargedTotalGrossMinor === facts.totalGrossMinor;
}

function assertNonnegativeSafeInt(value: number, code: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(code);
  return value;
}

function inclusiveNetFromGross(grossMinor: number, vatRateBps: number): number {
  return Math.round((grossMinor * 10_000) / (10_000 + vatRateBps));
}

function apportionMinorByBigIntWeights(weights: readonly bigint[], totalMinor: number): number[] {
  if (totalMinor === 0) return weights.map(() => 0);
  const sumWeights = weights.reduce((acc, weight) => acc + weight, 0n);
  if (sumWeights <= 0n) throw new Error("invoicing_inclusive_projection_weight_sum_invalid");
  const totalExact = BigInt(totalMinor);
  const scaled = weights.map((weight) => {
    const product = weight * totalExact;
    return { base: Number(product / sumWeights), remainder: product % sumWeights };
  });
  const shares = scaled.map((entry) => entry.base);
  let leftover = totalMinor - shares.reduce((acc, share) => acc + share, 0);
  const byRemainder = scaled
    .map((entry, index) => ({ index, remainder: entry.remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : b.remainder > a.remainder ? 1 : -1));
  for (const { index } of byRemainder) {
    if (leftover <= 0) break;
    shares[index]! += 1;
    leftover -= 1;
  }
  return shares;
}

/**
 * Project paid tax-inclusive order lines and adjustments into canonical EU/VAT invoice positions
 * matching `mapCanonicalIssueLines` and `validFacts` at zero minor-unit drift.
 */
export function projectPostgresTaxInclusiveInvoicePositions(
  input: PostgresTaxInclusiveInvoiceProjectionInput,
): PostgresTaxInclusiveInvoiceProjection {
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new Error("invoicing_inclusive_projection_lines_required");
  }
  const orderDiscountMinor = assertNonnegativeSafeInt(input.orderDiscountMinor, "invoicing_inclusive_projection_discount_invalid");
  const shippingGrossMinor = assertNonnegativeSafeInt(input.shippingGrossMinor, "invoicing_inclusive_projection_shipping_invalid");
  const shippingDiscountMinor = assertNonnegativeSafeInt(input.shippingDiscountMinor, "invoicing_inclusive_projection_shipping_discount_invalid");
  if (shippingDiscountMinor > shippingGrossMinor) {
    throw new Error("invoicing_inclusive_projection_shipping_discount_invalid");
  }
  const totalGrossMinor = assertNonnegativeSafeInt(input.totalGrossMinor, "invoicing_inclusive_projection_total_invalid");

  let subtotalGrossMinor = 0;
  for (const line of input.lines) {
    if (!nonempty(line.description)) throw new Error("invoicing_inclusive_projection_description_invalid");
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      throw new Error("invoicing_inclusive_projection_quantity_invalid");
    }
    const unitGross = assertNonnegativeSafeInt(line.catalogUnitGrossMinor, "invoicing_inclusive_projection_unit_gross_invalid");
    const lineGross = assertNonnegativeSafeInt(line.catalogTotalGrossMinor, "invoicing_inclusive_projection_line_gross_invalid");
    if (unitGross * line.quantity !== lineGross) {
      throw new Error("invoicing_inclusive_projection_catalog_line_mismatch");
    }
    if (!Number.isSafeInteger(line.vatRateBps) || line.vatRateBps < 0 || line.vatRateBps > 10_000) {
      throw new Error("invoicing_inclusive_projection_vat_rate_invalid");
    }
    subtotalGrossMinor += lineGross;
    if (!Number.isSafeInteger(subtotalGrossMinor)) {
      throw new Error("invoicing_inclusive_projection_subtotal_overflow");
    }
  }
  if (orderDiscountMinor > subtotalGrossMinor) {
    throw new Error("invoicing_inclusive_projection_discount_exceeds_subtotal");
  }
  const deliveryGrossMinor = shippingGrossMinor - shippingDiscountMinor;
  if (subtotalGrossMinor - orderDiscountMinor + deliveryGrossMinor !== totalGrossMinor) {
    throw new Error("invoicing_inclusive_projection_totals_mismatch");
  }

  const catalogTotals = input.lines.map((line) => line.catalogTotalGrossMinor);
  const allocated = allocateDiscountedGrossTotals(catalogTotals, subtotalGrossMinor - orderDiscountMinor);
  const positions: PostgresTaxInclusiveInvoicePosition[] = [];

  for (let index = 0; index < input.lines.length; index++) {
    const line = input.lines[index]!;
    const effectiveGross = allocated[index]!;
    const discountAllocated = line.catalogTotalGrossMinor - effectiveGross;
    if (line.effectiveTotalGrossMinor !== undefined && line.effectiveTotalGrossMinor !== effectiveGross) {
      throw new Error("invoicing_inclusive_projection_effective_line_mismatch");
    }
    if (line.discountAllocatedMinor !== undefined && line.discountAllocatedMinor !== discountAllocated) {
      throw new Error("invoicing_inclusive_projection_discount_allocation_mismatch");
    }
    const totalNetMinor = inclusiveNetFromGross(effectiveGross, line.vatRateBps);
    const totalTaxMinor = effectiveGross - totalNetMinor;
    const vatRate = String(line.vatRateBps / 100);
    positions.push({
      description: line.description.trim(),
      name: line.description.trim(),
      quantity: line.quantity,
      unitNetMinor: Math.round(totalNetMinor / line.quantity),
      unitGrossMinor: Math.round(effectiveGross / line.quantity),
      totalNetMinor,
      totalTaxMinor,
      totalGrossMinor: effectiveGross,
      taxRateBps: line.vatRateBps,
      vatRateBps: line.vatRateBps,
      vatRate,
      taxRateLabel: vatRate,
      positionKind: "item",
      catalogTotalGrossMinor: line.catalogTotalGrossMinor,
      discountAllocatedMinor: discountAllocated,
      shippingGrossMinor: null,
      shippingDiscountMinor: null,
    });
  }

  if (deliveryGrossMinor > 0) {
    const deliveryName = nonempty(input.deliveryDescription) ? input.deliveryDescription.trim() : "delivery";
    const rateSet = [...new Set(input.lines.map((line) => line.vatRateBps))].sort((a, b) => a - b);
    const buckets: Array<{ vatRateBps: number; share: number; bucketShippingGross: number; bucketShippingDiscount: number }> = [];
    if (rateSet.length === 1) {
      buckets.push({
        vatRateBps: rateSet[0]!,
        share: deliveryGrossMinor,
        bucketShippingGross: shippingGrossMinor,
        bucketShippingDiscount: shippingDiscountMinor,
      });
    } else {
      const effectiveByRate = rateSet.map((rate) => {
        let sum = 0n;
        for (let index = 0; index < input.lines.length; index++) {
          if (input.lines[index]!.vatRateBps === rate) sum += BigInt(allocated[index]!);
        }
        return sum;
      });
      const useEffective = effectiveByRate.some((weight) => weight > 0n);
      const rawWeights = useEffective
        ? effectiveByRate
        : rateSet.map((rate) => {
            let sum = 0n;
            for (const line of input.lines) {
              if (line.vatRateBps === rate) sum += BigInt(line.catalogTotalGrossMinor);
            }
            return sum;
          });
      const positiveGroups = rateSet
        .map((vatRateBps, index) => ({ vatRateBps, weight: rawWeights[index]! }))
        .filter((group) => group.weight > 0n);
      const shares = apportionMinorByBigIntWeights(
        positiveGroups.map((group) => group.weight),
        deliveryGrossMinor,
      );
      const emitted = positiveGroups
        .map((group, index) => ({ vatRateBps: group.vatRateBps, share: shares[index]! }))
        .filter((group) => group.share > 0);
      const discountShares = apportionMinorByBigIntWeights(
        emitted.map((group) => BigInt(group.share)),
        shippingDiscountMinor,
      );
      for (let index = 0; index < emitted.length; index++) {
        const group = emitted[index]!;
        const discountShare = discountShares[index]!;
        buckets.push({
          vatRateBps: group.vatRateBps,
          share: group.share,
          bucketShippingGross: group.share + discountShare,
          bucketShippingDiscount: discountShare,
        });
      }
    }
    for (const bucket of buckets) {
      const totalNetMinor = inclusiveNetFromGross(bucket.share, bucket.vatRateBps);
      const totalTaxMinor = bucket.share - totalNetMinor;
      const vatRate = String(bucket.vatRateBps / 100);
      positions.push({
        description: deliveryName,
        name: deliveryName,
        quantity: 1,
        unitNetMinor: totalNetMinor,
        unitGrossMinor: bucket.share,
        totalNetMinor,
        totalTaxMinor,
        totalGrossMinor: bucket.share,
        taxRateBps: bucket.vatRateBps,
        vatRateBps: bucket.vatRateBps,
        vatRate,
        taxRateLabel: vatRate,
        positionKind: "delivery",
        catalogTotalGrossMinor: null,
        discountAllocatedMinor: null,
        shippingGrossMinor: bucket.bucketShippingGross,
        shippingDiscountMinor: bucket.bucketShippingDiscount,
      });
    }
  }

  const totalNetMinor = positions.reduce((sum, position) => sum + position.totalNetMinor, 0);
  const totalTaxMinor = positions.reduce((sum, position) => sum + position.totalTaxMinor, 0);
  if (totalNetMinor + totalTaxMinor !== totalGrossMinor) {
    throw new Error("invoicing_inclusive_projection_sum_mismatch");
  }
  return {
    positions,
    totalNetMinor,
    totalTaxMinor,
    totalGrossMinor,
    chargedTotalGrossMinor: totalGrossMinor,
  };
}

interface CapturedInclusiveOrderItemRow {
  lineOrdinal: number;
  sourceLineOrdinal: number | null;
  quantity: number;
  unitAmountMinor: number;
  lineAmountMinor: number;
  catalogUnitAmountMinor: number | null;
  catalogLineAmountMinor: number | null;
  discountAllocatedMinor: number | null;
  skuTitle: string | null;
  skuCode: string | null;
}

const CAPTURED_INCLUSIVE_ORDER_SQL = `
  WITH adj AS (
    SELECT
      COALESCE(sum(CASE WHEN kind='promotion_discount' AND scope<>'shipping' THEN amount_minor ELSE 0 END),0)::bigint AS order_discount_minor,
      COALESCE(sum(CASE WHEN kind='shipping_charge' THEN amount_minor ELSE 0 END),0)::bigint AS shipping_gross_minor,
      COALESCE(sum(CASE WHEN kind='promotion_discount' AND scope='shipping' THEN amount_minor ELSE 0 END),0)::bigint AS shipping_discount_minor
    FROM public.commerce_order_adjustments WHERE order_id=$1::uuid
  ), items AS (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'lineOrdinal', item.line_ordinal,
          'sourceLineOrdinal', item.source_line_ordinal,
          'quantity', item.quantity,
          'unitAmountMinor', item.unit_amount_minor,
          'lineAmountMinor', item.line_amount_minor,
          'catalogUnitAmountMinor', item.catalog_unit_amount_minor,
          'catalogLineAmountMinor', item.catalog_line_amount_minor,
          'discountAllocatedMinor', item.promotion_discount_allocated_minor,
          'skuTitle', sku.title,
          'skuCode', sku.sku
        ) ORDER BY item.line_ordinal, item.id
      ),
      '[]'::jsonb
    ) AS rows
    FROM public.commerce_order_items item
    LEFT JOIN public.catalog_skus sku ON sku.id = item.sku_id
    WHERE item.order_id=$1::uuid
  )
  SELECT
    o.paid_at IS NOT NULL AS paid,
    o.total_amount_minor,
    COALESCE(o.tax_minor, 0) AS tax_minor,
    o.metadata #> '{quoteSnapshot,quote}' AS quote,
    adj.order_discount_minor,
    adj.shipping_gross_minor,
    adj.shipping_discount_minor,
    items.rows AS items
  FROM public.commerce_orders o
  CROSS JOIN adj
  CROSS JOIN items
  WHERE o.id=$1::uuid`;

async function requestCapturedInclusiveLocalDocument(
  db: Executor,
  v: { readonly requestKey: string; readonly orderId: string; readonly providerRef: string },
) {
  const snapshotResult = await db.query(CAPTURED_INCLUSIVE_ORDER_SQL, [v.orderId]);
  const orderRow = snapshotResult.rows[0] as {
    paid?: boolean;
    total_amount_minor?: unknown;
    tax_minor?: unknown;
    quote?: unknown;
    order_discount_minor?: unknown;
    shipping_gross_minor?: unknown;
    shipping_discount_minor?: unknown;
    items?: CapturedInclusiveOrderItemRow[];
  } | undefined;
  if (!orderRow || orderRow.paid !== true) {
    const response = (await db.query(
      "SELECT public.accounting_document_request_from_paid_order($1, $2::uuid, '[]'::jsonb, 0, jsonb_build_object('providerKind', $3::text)) AS response",
      [v.requestKey, v.orderId, v.providerRef],
    )).rows[0]?.response as { replayed?: boolean; document?: { id?: string; status?: string } } | undefined;
    if (typeof response?.document?.id !== "string" || typeof response.replayed !== "boolean" || typeof response.document.status !== "string") {
      throw new Error("accounting_paid_order_document_response_invalid");
    }
    const document = (await db.query("SELECT document_ref FROM public.accounting_documents WHERE id=$1::uuid", [response.document.id])).rows[0];
    if (typeof document?.document_ref !== "string") throw new Error("accounting_paid_order_document_reference_missing");
    return { kind: "requested" as const, documentId: response.document.id, invoiceRef: document.document_ref, replayed: response.replayed, status: response.document.status };
  }

  const taxMinor = Number(orderRow.tax_minor ?? 0);
  const quote = orderRow.quote && typeof orderRow.quote === "object" && !Array.isArray(orderRow.quote)
    ? orderRow.quote as Record<string, unknown>
    : null;
  const quoteLines = quote && Array.isArray(quote.lines) ? quote.lines : null;
  const rawItems = Array.isArray(orderRow.items) ? orderRow.items : [];
  if (!Number.isSafeInteger(taxMinor) || taxMinor !== 0 || quote?.taxIncluded !== true || !quoteLines?.length || !rawItems.length) {
    return unsupported;
  }

  const byOrdinal = new Map<number, {
    quantity: number;
    effectiveGross: number;
    catalogUnit: number;
    catalogGross: number;
    discountAllocated: number;
    skuTitle: string | null;
    skuCode: string | null;
  }>();
  for (let index = 0; index < rawItems.length; index++) {
    const item = rawItems[index]!;
    const sourceOrdinal = item.sourceLineOrdinal ?? item.lineOrdinal;
    const promoted = item.sourceLineOrdinal != null;
    const catalogUnit = Number(promoted ? item.catalogUnitAmountMinor : item.unitAmountMinor);
    const catalogGross = Number(promoted ? item.catalogLineAmountMinor : item.lineAmountMinor);
    const effectiveGross = Number(item.lineAmountMinor);
    const quantity = Number(item.quantity);
    const discountAllocated = promoted ? Number(item.discountAllocatedMinor ?? 0) : 0;
    if (!Number.isSafeInteger(sourceOrdinal) || sourceOrdinal < 1 || !Number.isSafeInteger(quantity) || quantity < 1
      || !Number.isSafeInteger(catalogUnit) || !Number.isSafeInteger(catalogGross)
      || !Number.isSafeInteger(effectiveGross) || !Number.isSafeInteger(discountAllocated)) {
      return unsupported;
    }
    const existing = byOrdinal.get(sourceOrdinal);
    const nextSkuCode = item.skuCode ?? null;
    if (!existing) {
      byOrdinal.set(sourceOrdinal, {
        quantity, effectiveGross, catalogUnit, catalogGross, discountAllocated,
        skuTitle: item.skuTitle ?? null, skuCode: nextSkuCode,
      });
    } else {
      if (existing.catalogUnit !== catalogUnit || (existing.skuCode !== null && nextSkuCode !== null && existing.skuCode !== nextSkuCode)) {
        return unsupported;
      }
      byOrdinal.set(sourceOrdinal, {
        quantity: existing.quantity + quantity,
        effectiveGross: existing.effectiveGross + effectiveGross,
        catalogUnit,
        catalogGross: existing.catalogGross + catalogGross,
        discountAllocated: existing.discountAllocated + discountAllocated,
        skuTitle: existing.skuTitle ?? item.skuTitle ?? null,
        skuCode: existing.skuCode ?? nextSkuCode,
      });
    }
  }

  const projectionLines: PostgresTaxInclusiveInvoicePositionInputLine[] = [];
  for (const [ordinal, item] of [...byOrdinal.entries()].sort((a, b) => a[0] - b[0])) {
    const captured = quoteLines[ordinal - 1];
    if (!captured || typeof captured !== "object" || Array.isArray(captured)) return unsupported;
    const capturedLine = captured as Record<string, unknown>;
    const taxObj = capturedLine.tax && typeof capturedLine.tax === "object" && !Array.isArray(capturedLine.tax)
      ? capturedLine.tax as Record<string, unknown>
      : null;
    const vatRateBps = Number(taxObj?.vatRateBps);
    if (!Number.isSafeInteger(vatRateBps) || vatRateBps < 0 || vatRateBps > 10_000) return unsupported;
    if (typeof capturedLine.sku === "string" && item.skuCode && capturedLine.sku !== item.skuCode) return unsupported;
    const description = [capturedLine.title, capturedLine.name, item.skuTitle, item.skuCode, capturedLine.sku]
      .find(nonempty) ?? `order position ${ordinal}`;
    projectionLines.push({
      description,
      quantity: item.quantity,
      catalogUnitGrossMinor: item.catalogUnit,
      catalogTotalGrossMinor: item.catalogGross,
      vatRateBps,
      effectiveTotalGrossMinor: item.effectiveGross,
      discountAllocatedMinor: item.discountAllocated,
    });
  }

  let projected: PostgresTaxInclusiveInvoiceProjection;
  try {
    projected = projectPostgresTaxInclusiveInvoicePositions({
      lines: projectionLines,
      orderDiscountMinor: Number(orderRow.order_discount_minor ?? 0),
      shippingGrossMinor: Number(orderRow.shipping_gross_minor ?? 0),
      shippingDiscountMinor: Number(orderRow.shipping_discount_minor ?? 0),
      totalGrossMinor: Number(orderRow.total_amount_minor),
    });
  } catch {
    return unsupported;
  }

  const dbPositions = projected.positions.map((pos) => ({
    description: pos.description,
    quantity: pos.quantity,
    unitGrossMinor: pos.unitGrossMinor,
    totalGrossMinor: pos.totalGrossMinor,
    taxRateBps: pos.taxRateBps,
    metadata: {
      positionKind: pos.positionKind,
      name: pos.name,
      unitNetMinor: pos.unitNetMinor,
      totalNetMinor: pos.totalNetMinor,
      totalTaxMinor: pos.totalTaxMinor,
      vatRate: pos.vatRate,
      vatRateBps: pos.taxRateBps,
      catalogTotalGrossMinor: pos.catalogTotalGrossMinor,
      discountAllocatedMinor: pos.discountAllocatedMinor,
      shippingGrossMinor: pos.shippingGrossMinor,
      shippingDiscountMinor: pos.shippingDiscountMinor,
    },
  }));

  const result = await db.query(
    "SELECT public.accounting_document_request_from_paid_order($1, $2::uuid, $3::jsonb, $4::bigint, $5::jsonb) AS response",
    [
      v.requestKey,
      v.orderId,
      JSON.stringify(dbPositions),
      projected.totalGrossMinor,
      JSON.stringify({
        providerKind: v.providerRef,
        taxMode: "captured_inclusive_vat",
        totalNetMinor: projected.totalNetMinor,
        totalTaxMinor: projected.totalTaxMinor,
      }),
    ],
  );
  const response = result.rows[0]?.response as { replayed?: boolean; document?: { id?: string; status?: string } } | undefined;
  if (typeof response?.document?.id !== "string" || typeof response.replayed !== "boolean" || typeof response.document.status !== "string") {
    throw new Error("accounting_paid_order_document_response_invalid");
  }
  const document = (await db.query("SELECT document_ref FROM public.accounting_documents WHERE id=$1::uuid", [response.document.id])).rows[0];
  if (typeof document?.document_ref !== "string") throw new Error("accounting_paid_order_document_reference_missing");
  return { kind: "requested" as const, documentId: response.document.id, invoiceRef: document.document_ref, replayed: response.replayed, status: response.document.status };
}

// Local-only constructor; effective delivery and exclusive sales tax are separate positions. Zero tax is not a fiscal projection.
const LOCAL_DOCUMENT_SQL = `
  WITH shipping AS (
    SELECT COALESCE(sum(CASE WHEN kind='shipping_charge' THEN amount_minor
      WHEN kind='promotion_discount' AND scope='shipping' THEN -amount_minor ELSE 0 END),0) AS amount
    FROM public.commerce_order_adjustments WHERE order_id=$2::uuid
  ), snapshot AS (
    SELECT
      order_row.total_amount_minor,
      COALESCE(order_row.tax_minor, 0) AS tax_minor,
      COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'description', 'order position ' || item.line_ordinal::text,
            'quantity', item.quantity,
            'unitGrossMinor', item.unit_amount_minor,
            'totalGrossMinor', item.line_amount_minor,
            'taxRateBps', 0
          ) ORDER BY item.line_ordinal
        ) FILTER (WHERE item.id IS NOT NULL),
        '[]'::jsonb
      ) AS positions
    FROM public.commerce_orders order_row
    LEFT JOIN public.commerce_order_items item ON item.order_id = order_row.id
    WHERE order_row.id = $2::uuid
    GROUP BY order_row.id, order_row.total_amount_minor, order_row.tax_minor
  )
  SELECT public.accounting_document_request_from_paid_order(
    $1, $2::uuid, snapshot.positions || CASE WHEN shipping.amount>0 THEN
      jsonb_build_array(jsonb_build_object('description','delivery','quantity',1,
        'unitGrossMinor',shipping.amount,'totalGrossMinor',shipping.amount,'taxRateBps',0))
      ELSE '[]'::jsonb END || CASE WHEN snapshot.tax_minor>0 THEN
      jsonb_build_array(jsonb_build_object('description','sales tax','quantity',1,
        'unitGrossMinor',snapshot.tax_minor,'totalGrossMinor',snapshot.tax_minor,'taxRateBps',0))
      ELSE '[]'::jsonb END, snapshot.total_amount_minor,
    jsonb_build_object('providerKind', $3::text)
  ) AS response
  FROM snapshot CROSS JOIN shipping`;

type MoneyEvidence = Awaited<ReturnType<InvoiceHostPorts["money"]["read"]>>;
class ClaimFenceError extends Error {}

/** Native issue/readback binding that awaits each supplied store call separately
 * from subsequent host/provider work; supplied stores own their transaction
 * boundaries. Native claim selects the host seller before candidate lookup and
 * the lease call.
 * @consumer Explicit native host issue binding and installed-consumer conformance.
 */
export async function runNativeInvoiceIssueJob(input: {
  store: Pick<InvoiceStorePort, "claim" | "preflight" | "finish" | "fail">;
  provider: Pick<InvoiceProviderPort, "issue" | "correct" | "read">;
  money: InvoiceHostPorts["money"];
  readLocalPayment(claim: InvoiceClaim): Promise<MoneyEvidence>;
  providerRef: string;
  orderId?: string | null;
  limit?: number;
  visibilitySeconds?: number;
}) {
  const batch = await input.store.claim({ limit: input.limit ?? 10, visibilitySeconds: input.visibilitySeconds ?? 300,
    providerRef: input.providerRef, orderId: input.orderId });
  if ("kind" in batch) return batch;
  let updated = 0, failures = 0;
  for (const native of batch) {
    const claim = { ...native, attemptCount: native.generation };
    let remoteStarted = false;
    const retrySeconds = Math.min(3600, 300 * Math.max(1, claim.attemptCount));
    const check = (result: { kind: string }) => {
      if (result.kind === "stale") throw new ClaimFenceError("invoicing_claim_fence");
      if (result.kind === "unsupported") throw new Error("invoicing_host_binding_required");
    };
    const fail = async (outcome: Parameters<InvoiceStorePort["fail"]>[0]) => {
      check(await input.store.fail(outcome));
    };
    const preflight = async (evidence: MoneyEvidence) => {
      const common = { claim, amountMinor: evidence.kind === "observed" ? evidence.amountMinor : null,
        currency: evidence.kind === "observed" ? evidence.currency : null };
      const result = await input.store.preflight(evidence.kind === "absent"
        ? { ...common, status: "absent", evidence: evidence.evidence }
        : { ...common, status: evidence.kind === "observed" ? evidence.status : "unavailable",
          proof: evidence.kind === "observed" ? evidence.proof : null });
      check(result);
      return result.kind;
    };
    try {
      if (claim.action === "readback") {
        remoteStarted = true;
        const result = await input.provider.read(claim.identity);
        if (result.kind === "found") {
          check(await input.store.finish({ claim, result }));
          updated++;
        } else {
          await fail(result.kind === "absent" ? { claim, retrySeconds, kind: "absent", evidence: result }
            : { claim, retrySeconds, kind: "unknown", proof: null });
          failures++;
        }
        continue;
      }
      // Non-observed local evidence is unavailable, never a reason to stop the
      // owed duty. A fresh authoritative host read still runs before dispatch.
      const local = await preflight(await input.readLocalPayment(claim));
      if (local === "blocked" || local === "mismatch") {
        await fail({ claim, retrySeconds, kind: "blocked", proof: null });
        failures++; continue;
      }
      const fresh = await preflight(await input.money.read({ intentRef: claim.facts.payment.intentRef,
        providerRef: claim.facts.payment.providerRef ?? input.providerRef,
        providerPaymentRef: claim.facts.payment.providerPaymentRef,
        expectedMoney: { amountMinor: claim.facts.totalGrossMinor, currency: claim.facts.currency } }));
      if (fresh !== "ready") {
        await fail(fresh === "unavailable" ? { claim, retrySeconds, kind: "retryable", phase: "before_send", proof: null }
          : { claim, retrySeconds, kind: "blocked", proof: null });
        failures++; continue;
      }
      const correctionFacts = claim.correction && { ...claim.correction.before,
        seller: claim.facts.seller, sellerRevision: claim.facts.sellerRevision, sellerMode: claim.facts.sellerMode };
      remoteStarted = true;
      const result = claim.correction
        ? await input.provider.correct({ identity: { ...claim.identity, operation: "full_reversal",
          correctionRef: claim.identity.correctionRef!, parentProviderDocumentRef: claim.identity.parentProviderDocumentRef! },
          ...claim.correction,
          before: correctionFacts!,
          recoveryLookupRequired: claim.attemptCount > 1 })
        : await input.provider.issue({ identity: { ...claim.identity, operation: "issue", correctionRef: null, parentProviderDocumentRef: null },
          facts: claim.facts, recoveryLookupRequired: claim.attemptCount > 1 });
      if (result.kind === "issued") {
        check(await input.store.finish({ claim, result })); updated++;
      } else {
        await fail(result.kind === "refused" && result.retryable
          ? { claim, retrySeconds, kind: "retryable", phase: "before_send", proof: null }
          : { claim, retrySeconds, kind: result.kind === "refused" ? "blocked" : result.kind === "unsupported" ? "unsupported" : "unknown", proof: null });
        failures++;
      }
    } catch (error) {
      failures++;
      if (error instanceof ClaimFenceError) continue;
      const recorded = await input.store.fail(remoteStarted ? { claim, retrySeconds, kind: "unknown", proof: null }
        : { claim, retrySeconds, kind: "retryable", phase: "before_send", proof: null });
      if (recorded.kind !== "stale") check(recorded);
    }
  }
  return { checked: batch.length, updated, failures, ok: failures === 0 };
}


/** Read the buyer frozen by first native duty capture and enforce it during later fiscal-fact installation.
 * Existing obligations without a buyer component are never backfilled. */
export function createPostgresBillingInvoiceStore(db: { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }, options?: Parameters<typeof createPostgresInvoiceStore>[1]) {
 const store = createPostgresInvoiceStore(db,options);
 const call = async <T>(name: string,values: unknown[]): Promise<T> => (await db.query(`SELECT public.${name}(${values.map((_,i)=>`$${i+1}`).join(',')}) AS value`,values)).rows[0]?.value as T;
 return { ...store,
  sweep: (limit: number): ReturnType<InvoiceStorePort['sweep']> => call('customer_billing_sweep_invoice_duties',[limit]),
  async captureDuty(v: Parameters<InvoiceStorePort['captureDuty']>[0]): ReturnType<InvoiceStorePort['captureDuty']> {
   try { return await call('customer_billing_capture_invoice',[v.requestKey,v.sourceKind,v.sourceId,v.orderId,v.evidence,v.occurredAt]); }
   catch(error) { if (isConflict(error)) return {kind:'conflict',code:'identity_mismatch'};throw error; }
  },
  async installFacts(v: Parameters<InvoiceStorePort['installFacts']>[0]): ReturnType<InvoiceStorePort['installFacts']> {
   if (!validFacts(v.facts)) return unsupported;
   return call('customer_billing_install_invoice_facts',[v.dutyId,v.facts,v.facts.factRevision]);
  },
  readCapturedBuyer(orderId: string) { return call<import('./contracts/facts.js').InvoiceBuyerSelection|null>('customer_billing_buyer_read',[orderId]); },
 };
}
