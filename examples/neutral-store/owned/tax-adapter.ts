import type { TaxCalculationPortV1 } from '@openlup/platform/tax';

export interface OwnedTaxQuoteAdapterComposition {
  readonly mode: 'sandbox' | 'provider';
  readonly adapter: TaxCalculationPortV1 | null;
}

export interface OwnedTaxQuoteAdapterOptions {
  /** Optional tax calculation adapter mounted by the adopter. Empty keeps sandbox / unconfigured mode. */
  readonly adapter?: TaxCalculationPortV1 | undefined;
}

/**
 * Application-owned tax calculation adapter seam (`TaxCalculationPortV1`).
 *
 * Leave `undefined` for tax-inclusive or zero-credential sandbox mode. Supply a
 * provider-backed `TaxCalculationPortV1` implementation here to handle live
 * exclusive tax quotes, commits, and reversals on PostgreSQL.
 */
export const taxQuoteAdapter: TaxCalculationPortV1 | undefined = undefined;

/**
 * Validates and projects an optional `TaxCalculationPortV1` implementation for host composition.
 */
export function createOwnedTaxQuoteAdapter(
  options: OwnedTaxQuoteAdapterOptions = {},
): OwnedTaxQuoteAdapterComposition {
  const candidate = options.adapter ?? taxQuoteAdapter;
  if (!candidate) {
    return { mode: 'sandbox', adapter: null };
  }
  if (
    candidate.contractVersion !== 'platform.tax-calculation.v1'
    || typeof candidate.capabilities !== 'function'
    || typeof candidate.quote !== 'function'
    || typeof candidate.readFiscalValidity !== 'function'
    || typeof candidate.closeCalculation !== 'function'
    || typeof candidate.commit !== 'function'
    || typeof candidate.reverse !== 'function'
  ) {
    throw new TypeError('owned_tax_adapter_methods_required');
  }
  return { mode: 'provider', adapter: candidate };
}
