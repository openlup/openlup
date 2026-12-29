import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { evaluationDigest, makeTaxQuoteRequest, verifyTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';
import type { TaxQuoteRequestV1, TaxQuoteResultV1 } from '@openlup/platform/tax/contracts';
import { verifyRenewalTaxProbe } from '@openlup/platform/tax/stripe';
import type { StoreConfig } from '../shared/config.ts';
import { retryMaxAgeHours } from '../shared/renewal-config.ts';
import { readJobsHold } from './job-admission.ts';
import { mixedPaymentScope, readInstalledTaxCoverage, resolveSubscriptionDestinationForTax,
  usesExplicitLocalTestTaxTable, type UsTaxLifecycleBridge } from './us-exclusive-tax.ts';

type Final = Extract<TaxQuoteResultV1, { kind: 'final' }>;
type Binding = { paymentScope: NonNullable<ReturnType<typeof mixedPaymentScope>>; taxScope: TaxQuoteRequestV1['input']['scope'] };
/** A trusted server owner supplies the exclusive collection permission and
 * authenticates current registrations, rules, assignments and validity.
 * A local rate table or an equal new price cannot replace this authority. */
export type RenewalSaleOwner = Binding & {
  revision: string;
  captureMs: number;
  postingMs: number;
  probeLimit: number;
  authorized(revision: string): Promise<boolean>;
  attest(request: TaxQuoteRequestV1, result: Final): Promise<Parameters<typeof verifyRenewalTaxProbe>[4]>;
};

export const saleDigest = (value: unknown) =>
  createHash('sha256').update(canonicalCatalogDraftJson(value), 'utf8').digest('hex');

export function renewalSalePolicy(db: Pool, config: StoreConfig, tax: UsTaxLifecycleBridge, owner: RenewalSaleOwner) {
  const paymentScope = mixedPaymentScope(config), cfg = config.purchase.taxExclusive;
  if (!config.renewal.enabled || config.renewal.usSaleRetry !== true || !paymentScope || !cfg
    || !isDeepStrictEqual(paymentScope, owner.paymentScope) || !isDeepStrictEqual(tax.marketPack.scope, owner.taxScope)
    || owner.taxScope.mode !== 'test' || owner.taxScope.accountRef !== cfg.accountRef
    || owner.taxScope.adapter !== 'stripeTax' || owner.taxScope.adapterVersion !== '1'
    || typeof owner.authorized !== 'function' || typeof owner.attest !== 'function'
    || typeof owner.revision !== 'string' || !owner.revision.trim()
    || ![owner.captureMs, owner.postingMs, owner.probeLimit].every(n => Number.isSafeInteger(n) && n > 0 && n < 100_000_000)
    || owner.probeLimit > 3) return;
  const adapter = tax.taxAdapter;
  function supported() {
    if (tax.offline !== false || tax.reportingInstallationRef !== paymentScope!.installationRef
      || usesExplicitLocalTestTaxTable(config) || adapter !== tax.taxAdapter) return false;
    const caps = adapter.capabilities();
    return isDeepStrictEqual(caps.scope, owner.taxScope) && caps.posting === 'provider'
      && caps.reversals.includes('full') && caps.reversals.includes('lines')
      && caps.recovery.includes('commit') && caps.recovery.includes('reverse');
  }
  if (!supported()) return;
  const { revision, captureMs, postingMs, probeLimit } = owner;
  const taxScope = structuredClone(owner.taxScope);
  const limits = { captureMs, postingMs, probeLimit, maxAgeHours: retryMaxAgeHours(config.renewal),
    leaseSeconds: config.renewal.leaseSeconds };
  const fingerprint = () => saleDigest({ revision: owner.revision, paymentScope: mixedPaymentScope(config), taxScope: owner.taxScope,
    tax: config.purchase.taxExclusive, limits: { ...limits, captureMs: owner.captureMs, postingMs: owner.postingMs,
      probeLimit: owner.probeLimit, maxAgeHours: retryMaxAgeHours(config.renewal), leaseSeconds: config.renewal.leaseSeconds } });
  const digest = fingerprint();
  const current = () => config.renewal.enabled && config.renewal.usSaleRetry === true
    && supported() && isDeepStrictEqual(paymentScope, owner.paymentScope)
    && isDeepStrictEqual(paymentScope, mixedPaymentScope(config)) && fingerprint() === digest;
  async function authorized() {
    try {
      return current() && await owner.authorized(revision) === true && !await readJobsHold(db) && current();
    } catch {
      console.error(JSON.stringify({ renewalRetry: { code: 'starter_renewal_policy_unavailable' } }));
      return false;
    }
  }
  async function original(intent: string, subscription: string) {
    const sealed = (await db.query<{ proof: { request: TaxQuoteRequestV1; result: Final } | null }>(
      `SELECT public.tax_calculation_read_probe_v1(ord.tax_calculation_id,
        o.cycle_snapshot#>>'{pricingSnapshot,taxEvidenceDigest}') proof
       FROM public.subscription_retry_obligations o JOIN public.commerce_orders ord ON ord.id=o.order_id
       WHERE o.settlement_intent_id=$1 AND o.subscription_id=$2`, [intent, subscription])).rows[0]?.proof;
    if (!sealed) return;
    const { input } = sealed.request;
    const coverage = await readInstalledTaxCoverage(db, paymentScope!.installationRef, taxScope.accountRef);
    if (!isDeepStrictEqual(input.scope, taxScope) || input.market !== 'US' || input.currency !== 'USD'
      || input.policyRevision !== cfg!.policyRevision || input.classMapRevision !== cfg!.classMapRevision
      || input.shipFromRef !== cfg!.shipFromRef || !coverage || coverage.revision !== input.coverage.revision
      || coverage.installationRef !== paymentScope!.installationRef || coverage.accountRef !== taxScope.accountRef
      || coverage.coverageDigest !== evaluationDigest('coverage-revision', coverage.coverage)) return;
    // The installation retains declaration order. The quote owner sorts
    // declarations before hashing. Rebuild through the same owner.
    return restoreRequest(db, subscription, { ...sealed, request: {
      ...sealed.request, input: { ...input, coverage: coverage.coverage },
    } });
  }
  return {
    enrollment: { paymentScope, taxScope, policy: { digest, ...limits } }, authorized, original,
    async refresh(previous: NonNullable<Awaited<ReturnType<typeof original>>>, taxDate: string, current: () => Promise<boolean>) {
      const probe = makeTaxQuoteRequest(previous.request.key, { ...previous.request.input, taxDate });
      if (verifyTaxQuoteRequest(probe) || !await current()) return;
      const result = await tax.taxAdapter.quote(structuredClone(probe));
      if (result.kind === 'unavailable') throw new Error('starter_renewal_tax_unavailable');
      if (result.kind !== 'final' || verifyTaxQuoteResult(probe, result)) return;
      const seal = await owner.attest(structuredClone(probe), structuredClone(result));
      const verified = verifyRenewalTaxProbe(previous.request, previous.result, probe, result, seal,
        { now: new Date().toISOString(), captureMs, postingMs });
      if (verified.kind !== 'verified' || !await current()) return;
      return { result, proofDigest: saleDigest(seal), captureBefore: verified.captureBefore, postBefore: verified.postBefore };
    },
  };
}


type Reader = Parameters<typeof resolveSubscriptionDestinationForTax>[0];

async function restoreRequest(db: Reader, subscription: string, sealed: { request: TaxQuoteRequestV1; result: Final }, orderId?: string) {
  const { input, key, inputDigest } = sealed.request;
  const location = await resolveSubscriptionDestinationForTax(db, subscription, orderId);
  if (!location || location.countryCode !== 'US') return;
  const { line1, line2, city, subdivisionCode, postalCode, countryCode } = location;
  const address = { line1, ...(line2 ? { line2 } : {}), city, subdivisionCode, postalCode, countryCode };
  const request = makeTaxQuoteRequest(key, { ...input, destination: { ...input.destination, address } });
  if (request.inputDigest !== inputDigest || verifyTaxQuoteRequest(request) || verifyTaxQuoteResult(request, sealed.result)) return;
  return { request, result: sealed.result };
}

// Rebuild only from the frozen destination after capture. A later change of
// the subscription address must not change the transaction being reported.
export async function restoreSaleQuote(db: Reader, orderId: string, digest: string, result: Final) {
  const { rows } = await db.query(
    `SELECT sc.subscription_id, public.tax_calculation_read_probe_v1(o.tax_calculation_id,$2) proof
     FROM public.commerce_orders o JOIN public.subscription_cycles sc ON sc.id=o.subscription_cycle_id
     WHERE o.id=$1`, [orderId, digest]);
  const sealed = rows[0]?.proof as { request: TaxQuoteRequestV1; result: Final } | null;
  const subscription = rows[0]?.subscription_id;
  if (!sealed || typeof subscription !== 'string') return;
  const source = await restoreRequest(db, subscription, sealed, orderId);
  if (!source) return;
  const request = makeTaxQuoteRequest(source.request.key, { ...source.request.input, taxDate: result.evidence.taxDate });
  if (verifyTaxQuoteRequest(request) || verifyTaxQuoteResult(request, result)) return;
  return { request, result, closed: false };
}
