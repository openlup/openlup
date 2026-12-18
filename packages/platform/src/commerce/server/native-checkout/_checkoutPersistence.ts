import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { AcquisitionTermsError, COMMERCE_CONTRACT_VERSION } from "../../../pricing/index.js";
import { CommerceOrderDraftConflictError, CommerceOrderDraftInvalidResponseError, CommerceOrderDraftPersistenceError } from "../../errors.js";
import { CommerceOrderDraftPriceChangedError, CommerceOrderDraftUnsupportedMoneyError } from "../../orderDraftErrors.js";
import { catalogAdmissionRefusal } from "../catalogAdmissionRefusal.js";
import { catalogAdmissionRefusalMessage } from "../catalogAdmissionRefusalMessage.js";
import {
  clientIdSchema,
  exclusiveRequestSchema,
  exclusiveResponseSchema,
  requestSchema,
  responseSchema,
  type NativeCheckoutDraftInput,
} from "./_schemas.js";
import type {
  NativeCheckoutDraftRequest,
  NativeCheckoutDraftResponse,
  NativeCheckoutExclusiveDraftRequest,
  NativeCheckoutExclusiveDraftResponse,
  NativeCheckoutQuery,
} from "./index.js";

export function nativeCheckoutPersistence(
  executor: NativeCheckoutQuery,
  checkAcquisition?: (input: NativeCheckoutDraftInput, clientId: string | null) => Promise<void>,
) {
  async function persistOrderDraft(
    input: NativeCheckoutDraftInput,
    options?: { clientId?: string | null },
  ): Promise<unknown> {
    const clientId = clientIdSchema.parse(options?.clientId ?? null);
    const { quote } = input.quoteSnapshot;
    const draft = {
      contractVersion: COMMERCE_CONTRACT_VERSION,
      source: "commerce.order_draft.bff.v0",
      status: "draft",
      paymentStatus: "not_started",
      currency: quote.currency,
      taxIncluded: quote.taxIncluded,
      lines: quote.lines,
      discounts: quote.discounts,
      context: quote.context,
      totals: {
        subtotalGross: quote.subtotalGross,
        discountTotalGross: quote.discountTotalGross,
        shippingGross: quote.shippingGross,
        shippingDiscountGross: quote.shippingDiscountGross,
        totalGross: quote.totalGross,
        netTotal: quote.netTotal,
        taxTotal: quote.taxTotal,
      },
    };
    let response: unknown;
    try {
      // The writer authenticates original receipts against the exact snapshots and owner.
      const prior = await executor.query("SELECT 1 FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1", [input.idempotencyKey]);
      if (!prior.rows.length) {
        if (!quote.taxIncluded && quote.context && Object.hasOwn(quote.context, "purchaseSelection")) {
          const installed = await executor.query(
            "SELECT to_regprocedure('public.commerce_checkout_us_mixed_v1(jsonb,uuid)') IS NOT NULL AS installed",
          );
          if (installed.rows[0]?.installed !== true) {
            throw new CommerceOrderDraftPersistenceError(
              "Install the tax-exclusive purchase selection migration before accepting a new order",
              { reason: "exclusive_purchase_selection_unavailable" });
          }
        }
        const cadenceDays = quote.context?.cadenceDays;
        if (typeof cadenceDays === "number" && cadenceDays > MAX_CADENCE_DAYS) {
          throw new CommerceOrderDraftPersistenceError(
            `Choose a subscription cadence from 1..${MAX_CADENCE_DAYS} days for a new order draft`,
            { reason: "cadence_limit_exceeded", cadenceDays, maximumCadenceDays: MAX_CADENCE_DAYS });
        }
        await checkAcquisition?.(input, clientId);
      }
      // Serialize JSON explicitly: pg treats an unencoded JS array as a
      // PostgreSQL array, not JSON. No gateway or driver coercion is assumed.
      const result = await executor.query(`SELECT public.commerce_create_promoted_order_draft_with_outbox(
        $1::text, $2::jsonb, $3::jsonb, $4::uuid) AS response`,
      [input.idempotencyKey, JSON.stringify(input.quoteSnapshot), JSON.stringify(draft), clientId]);
      response = result.rows[0]?.response;
    } catch (error) {
      if (error instanceof CommerceOrderDraftPersistenceError || error instanceof AcquisitionTermsError
        || (error instanceof Error && error.message === "acquisition_terms_changed")) throw error;
      const reason = catalogAdmissionRefusal(error);
      if (reason) throw new CommerceOrderDraftPersistenceError(catalogAdmissionRefusalMessage(reason), { reason });
      const { code, message } = (error && typeof error === "object" ? error : {}) as { code?: string; message?: string };
      if (code === "23505" || code === "40001") {
        throw new CommerceOrderDraftConflictError(undefined, { code });
      }
      if (message?.includes("commerce_order_draft_catalog_price_changed")) {
        throw new CommerceOrderDraftPriceChangedError("Commerce catalog price changed", { code });
      }
      if (message?.includes("commerce_promoted_net_shipping_unsupported")) {
        throw new CommerceOrderDraftUnsupportedMoneyError("net_shipping_unsupported");
      }
      if (message?.includes("commerce_promotion_line_allocation_unsupported")) {
        throw new CommerceOrderDraftUnsupportedMoneyError("line_promotion_unsupported");
      }
      if (message?.includes("commerce_zero_payable_order_unsupported")) {
        throw new CommerceOrderDraftUnsupportedMoneyError("zero_payable_unsupported");
      }
      throw new CommerceOrderDraftPersistenceError(undefined, { code });
    }
    return response;
  }

  async function createOrderDraft(
    request: NativeCheckoutDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutDraftResponse> {
    const input = requestSchema.parse(request);
    const response = await persistOrderDraft(input, options);
    const parsed = responseSchema.safeParse(response);
    if (!parsed.success) throw new CommerceOrderDraftInvalidResponseError();
    return parsed.data as NativeCheckoutDraftResponse;
  }

  async function createExclusiveOrderDraft(
    request: NativeCheckoutExclusiveDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutExclusiveDraftResponse> {
    const input = exclusiveRequestSchema.parse(request);
    const response = await persistOrderDraft(input, options);
    const parsed = exclusiveResponseSchema.safeParse(response);
    if (!parsed.success) throw new CommerceOrderDraftInvalidResponseError();
    return parsed.data as NativeCheckoutExclusiveDraftResponse;
  }

  return { createOrderDraft, createExclusiveOrderDraft };
}
