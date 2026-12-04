import {
  readSettlementProfile as readPlatformSettlementProfile,
  type SettlementProfile,
} from "@openlup/platform/market-packs";
import { PLATFORM_DEFAULT_FISCAL_PROFILE } from "./fiscalProfile.js";

export {
  describesSameSettlement,
  InvalidSettlementCurrencyError,
  InvalidSettlementRegionError,
  type SettlementProfile,
} from "@openlup/platform/market-packs";

/** The currency this platform prices and settles in. */
export const PLATFORM_DEFAULT_CURRENCY = "PLN" as const;

/** The region this platform prices for, as an ISO 3166-1 alpha-2 code. */
export const PLATFORM_DEFAULT_REGION = "PL" as const;

/**
 * Reads the settlement profile from an environment record, defaulting absent
 * or blank keys to the reference deployment's settlement and fiscal fallbacks.
 */
export function readSettlementProfile(
  env: Readonly<Record<string, string | undefined>> = {},
): SettlementProfile {
  return readPlatformSettlementProfile(env, {
    defaultCurrency: PLATFORM_DEFAULT_CURRENCY,
    regionCode: PLATFORM_DEFAULT_REGION,
    fiscalProfile: PLATFORM_DEFAULT_FISCAL_PROFILE,
  });
}
