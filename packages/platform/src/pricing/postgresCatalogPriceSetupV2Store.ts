import { catalogPriceSetupApplyResultV2Schema } from "./catalogPriceSetupV2Schemas.js";
import type { CatalogPriceSetupV2StorePort } from "./catalogPriceSetupV2Handler.js";
import { catalogPriceSetupRefusal, type CatalogPriceSetupQueryExecutor } from "./postgresCatalogPriceSetupStore.js";

/** Session-bound SQL authority for V2 basis-aware catalog base price setup.
 * Uses `public.catalog_price_setup_apply` (which dispatches `schemaVersion: 2` to
 * `catalog_price_setup_apply_v2`) for authenticated operator sessions, and calls
 * `public.catalog_price_setup_apply_v2` directly when a publication `approvalId` is supplied.
 * @experimental
 */
export function createPostgresCatalogPriceSetupV2Store(
  client: CatalogPriceSetupQueryExecutor,
): CatalogPriceSetupV2StorePort {
  return {
    async apply(input) {
      try {
        const result = input.approvalId !== undefined && input.approvalId !== null
          ? await client.query(
            "SELECT public.catalog_price_setup_apply_v2($1::text,$2::text,$3::uuid) AS result",
            [input.canonicalCommand, input.fingerprint, input.approvalId],
          )
          : await client.query(
            "SELECT public.catalog_price_setup_apply($1::text,$2::text) AS result",
            [input.canonicalCommand, input.fingerprint],
          );
        const parsed = catalogPriceSetupApplyResultV2Schema.safeParse(
          result.rows.length === 1 ? result.rows[0]?.result : undefined,
        );
        return parsed.success
          ? parsed.data
          : { outcome: "dependency_unavailable" as const, reason: "invalid_store_response" };
      } catch (error) {
        return catalogPriceSetupRefusal(error);
      }
    },
  };
}
