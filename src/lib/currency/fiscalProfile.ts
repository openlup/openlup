import {
  readFiscalProfile as readPlatformFiscalProfile,
  type FiscalProfile,
} from "@openlup/platform/market-packs";

export {
  InvalidFiscalProfileError,
  InvalidMinimumProductPayableError,
  readMinimumProductPayableMinor,
  type FiscalProfile,
} from "@openlup/platform/market-packs";

/**
 * The reference deployment's fiscal facts, and the fallback every unset key
 * resolves to.
 */
export const PLATFORM_DEFAULT_FISCAL_PROFILE: FiscalProfile = {
  included: true,
  country: "PL",
  category: "pet_food",
  vatRateBps: 800,
  legalBasis: "PL VAT Annex 3 item 10c",
};

/**
 * Reads the fiscal profile from an environment record, defaulting absent or
 * blank keys to {@link PLATFORM_DEFAULT_FISCAL_PROFILE}.
 */
export function readFiscalProfile(
  env: Readonly<Record<string, string | undefined>> = {},
): FiscalProfile {
  return readPlatformFiscalProfile(env, PLATFORM_DEFAULT_FISCAL_PROFILE);
}
