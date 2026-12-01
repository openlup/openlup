import { createHash } from "node:crypto";
import { z } from "zod";
import type { CatalogPriceSetupRefusal } from "./catalogPriceSetupSchemas.js";
import {
  canonicalCatalogPriceSetupCommandV2,
  catalogPriceSetupApplyResultV2Schema,
  catalogPriceSetupCommandV2Schema,
  type CatalogPriceSetupApplyResultV2,
} from "./catalogPriceSetupV2Schemas.js";

const approvalIdSchema = z.guid().refine((value) => value === value.toLowerCase(), "UUID must be lowercase");

/** Persistence for the basis-aware V2 price setup use case. Answers are validated here, never trusted.
 * @experimental
 */
export interface CatalogPriceSetupV2StorePort {
  apply(input: { canonicalCommand: string; fingerprint: string; approvalId?: string | null }): Promise<unknown>;
}

/** @experimental */
export interface CatalogPriceSetupV2HandlerDeps<Context> {
  /** Bound to the same administrator's session that `authorizeOperator` verified. */
  store: CatalogPriceSetupV2StorePort;
  /** The verified administrator's user id, or null when the request carries none. */
  authorizeOperator(context: Context): Promise<{ actorId: string } | null>;
}

const unauthorized = (): CatalogPriceSetupRefusal => ({ outcome: "unauthorized", reason: "operator_required" });
const invalid = (): CatalogPriceSetupRefusal => ({ outcome: "validation_issue", reason: "price_setup_input_invalid" });
const unavailable = (): CatalogPriceSetupRefusal => ({
  outcome: "dependency_unavailable", reason: "price_setup_dependency_unavailable",
});

/** Basis-aware V2 catalog base price setup handler supporting both gross/tax_inclusive and net/tax_exclusive.
 * @experimental
 */
export function createCatalogPriceSetupHandlerV2<Context>(deps: CatalogPriceSetupV2HandlerDeps<Context>) {
  async function operator(context: Context): Promise<{ actorId: string } | CatalogPriceSetupRefusal> {
    try {
      const found = await deps.authorizeOperator(context);
      return found && typeof found.actorId === "string" && found.actorId.length > 0 ? found : unauthorized();
    } catch {
      return unavailable();
    }
  }

  return {
    async apply(
      input: unknown,
      context: Context,
      options?: { approvalId?: string | null },
    ): Promise<CatalogPriceSetupApplyResultV2> {
      const actor = await operator(context);
      if ("outcome" in actor) return actor;
      if (options?.approvalId !== undefined && options.approvalId !== null
        && !approvalIdSchema.safeParse(options.approvalId).success) {
        return invalid();
      }
      let canonicalCommand: string;
      try {
        canonicalCommand = canonicalCatalogPriceSetupCommandV2(input);
      } catch {
        return invalid();
      }
      const command = catalogPriceSetupCommandV2Schema.parse(JSON.parse(canonicalCommand));
      const fingerprint = createHash("sha256").update(canonicalCommand).digest("hex");
      try {
        const parsed = catalogPriceSetupApplyResultV2Schema.safeParse(
          await deps.store.apply({
            canonicalCommand,
            fingerprint,
            ...(options?.approvalId !== undefined ? { approvalId: options.approvalId } : {}),
          }),
        );
        if (!parsed.success) return unavailable();
        const result = parsed.data;
        if ((result.outcome === "committed" || result.outcome === "replayed")
          && (result.receipt.commandKey !== command.commandKey
            || result.receipt.variantId !== command.variantId
            || result.receipt.priceListId !== command.priceListId
            || result.receipt.actorId !== actor.actorId
            || result.receipt.amountBasis !== command.expectedListAmountBasis
            || result.receipt.current.unitPriceMinor !== command.unitPriceMinor
            || result.receipt.current.amountKind !== command.amountKind)) {
          return unavailable();
        }
        return result;
      } catch {
        return unavailable();
      }
    },
  };
}
