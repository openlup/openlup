import { z } from 'zod';
import { invoiceDate } from './account-operation-schemas.ts';
import { isRecord } from './offer.ts';

const text = z.string();
const locale = z.unknown().optional();
const json = z.json();
const facts = z.record(text, json);
const guid = z.guid();
export const publicationProductId = guid.refine(value => value === value.toLowerCase());
const id = publicationProductId;
const uuid = text.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const digest = text.regex(/^[a-f0-9]{64}$/u);
const int32 = z.int().min(0).max(2_147_483_647);
const revision = int32.min(1);
const bounded = (max: number) => text.min(1).max(max).refine(value => value === value.trim());
const nextCursor = text.nullable();
const currency = text.regex(/^[A-Z]{3}$/u);

export const bundlesInput = z.strictObject({ locale });
export const bundleInput = bundlesInput.extend({ bundleCode: bounded(120) });
export const bundleCommandInput = z.discriminatedUnion('action', [
  bundleInput.extend({ action: z.literal('create'), title: bounded(200) }),
  bundleInput.extend({ action: z.literal('set_composition'), components: z.array(z.strictObject({
    sku: bounded(160), quantity: z.int().min(1).max(10_000), isAddon: z.boolean(),
  })).max(100) }),
  bundleInput.extend({ action: z.literal('set_target_price'), amountMinor: revision }),
  bundleInput.extend({ action: z.literal('clone'), newCode: bounded(120) }),
  bundleInput.extend({ action: z.enum(['activate', 'deactivate', 'archive', 'restore']) }),
]);
const bundleSummary = z.object({ code: text, title: text, status: text, fulfillmentMode: text, componentCount: z.int().nonnegative(),
  hasActiveTargetPrice: z.boolean(), updatedAt: invoiceDate });
const bundlePrice = z.object({ mode: text, targetPriceMinor: z.int(), currency, amountKind: text, active: z.boolean(),
  validFrom: invoiceDate, validTo: invoiceDate.nullable() });
export const bundlesResult = z.object({ bundles: z.array(bundleSummary), total: z.int().nonnegative() });
export const bundleResult = bundleSummary.extend({
  compositionConstraint: z.object({ kind: text, version: z.int(), data: facts }).nullable(),
  metadata: facts, components: z.array(z.object({ sku: text, title: text.nullable(), productSlug: text, variantId: guid,
    quantity: z.int().positive(), isAddon: z.boolean(), sortOrder: z.int(), referenceUnitPriceMinor: z.int().nullable() })),
  prices: z.array(bundlePrice), resolvedTargetPrice: bundlePrice.nullish(),
  resolvedCurrency: currency.nullable(), resolvedPriceListId: guid.nullable(),
});
export const bundleCommandResult = z.object({ idempotent: z.boolean(), dryRun: z.boolean(),
  code: text.optional(), bundleId: guid.optional(), componentCount: z.int().nonnegative().optional() });

const head = z.strictObject({ publicationId: id, revision, documentDigest: digest });
const prepareInput = z.strictObject({ action: z.literal('prepare'), draftId: id, expectedRevision: revision,
  expectedHead: head.nullable().optional(), locale });
const draftGet = z.strictObject({ action: z.literal('get'), draftId: id, revision: revision.optional(), locale });
const draftCommand = z.strictObject({ action: z.enum(['create', 'revise', 'abandon', 'resume']), draftId: id,
  expectedRevision: int32.max(2_147_483_646), locale, payload: z.custom<Record<string, unknown>>(value =>
    value !== null && typeof value === 'object' && !Array.isArray(value)).optional() });
// The native draft parser checks the authoritative V1/V2/V3 grammar after the
// authorized placeholder lookup. The JSON payload here retains its original bytes.
export const draftInput = z.union([
  z.strictObject({ action: z.undefined().optional(), locale }),
  z.strictObject({ action: z.literal('example'), locale }), draftGet, prepareInput, draftCommand,
]);

const quantity = z.object({ dimension: z.enum(['mass', 'volume', 'count']),
  unscaled: text.regex(/^[1-9][0-9]{0,39}$/u), scale: z.int().min(0).max(12), unit: text });
const option = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('choice'), value: text }),
  z.object({ kind: z.literal('quantity'), value: quantity }),
  z.object({ kind: z.literal('boolean'), value: z.boolean() }),
]);
const scalar = z.union([text, z.boolean(), quantity, z.object({ namespace: text, id: text }), z.record(text, text)]);
const attributes = z.record(text, z.union([scalar, z.array(scalar)]));
const documentRevision = z.object({ id: guid, productId: guid, revisionNo: z.int().positive(), schemaId: text,
  documentRef: text, sourceRef: text, digest });
const type = z.object({ key: text, version: revision });
const product = z.object({ id, type, slug: text.optional(), primarySkuId: id.optional(), dimensions: z.array(text),
  documentRevision: documentRevision.optional(), sharedContent: json.optional() });
const identifier = z.object({ scheme: text, issuer: text, value: text, packagingLevel: z.enum(['unit', 'case']),
  quantity: z.int().positive().optional() });
const sku = z.object({ id, productId: id, code: text.optional(), options: z.record(text, option),
  netContent: quantity.optional(), identifiers: z.array(identifier).optional(), assetRefs: z.array(text).optional(),
  grossMass: quantity.optional(), priceRef: text.optional(), logisticsRef: text.optional() });
const expected = z.union([
  z.strictObject({ entryId: z.null(), unitPriceMinor: z.null() }), z.strictObject({ entryId: id, unitPriceMinor: int32 }),
]);
const prices = z.object({ schemaVersion: z.literal(1), commandKey: text, variantId: id, priceListId: id,
  mode: z.literal('one_time'), minQty: z.literal(1), amountKind: z.literal('gross'), unitPriceMinor: revision, expected });
const productV2 = product.extend({ attributes: attributes.optional() });
const skuV2 = sku.omit({ priceRef: true }).extend({ attributes: attributes.optional(), priceOperations: z.array(prices).optional() });
const commercialMode = z.enum(['one_time', 'subscription']);
const skuFacts = z.object({ skuCode: text, title: text, minQuantity: revision, isAddon: z.boolean(), facts });
const membership = z.object({ skuCode: text, offerVersion: text, admitted: z.boolean() });
const content = z.object({ schemaVersion: z.literal(1), catalogAction: z.enum(['create', 'revise']), presentation: facts,
  offerMemberships: z.array(membership), requestedModes: z.array(z.object({ skuCode: text, modes: z.array(commercialMode) })),
  publicationSkus: z.array(skuFacts) });
const claim = z.object({ draftId: id, revision, commandKey: text, fingerprint: digest });
const provenance = z.discriminatedUnion('source', [
  z.object({ source: z.literal('current_draft') }),
  z.object({ source: z.literal('retained_draft'), draftId: id, draftRevision: revision, draftCommandKey: text, draftFingerprint: digest }),
]);
const saleStatus = z.enum(['active', 'archived']);
const publishedIdentifier = identifier.extend({ quantity: revision, isPrimary: z.boolean(), label: text.nullable(), sourceRef: text.nullable() });
const publicationOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create_product'), productId: id, productSlug: text, name: text }),
  z.object({ op: z.literal('register_document_revision'), productSlug: text, revisionId: id, revisionNo: revision,
    documentRef: text, sourceRef: text, canonicalText: text, digest, provenance }),
  skuFacts.extend({ op: z.literal('create_sku'), skuId: id, productSlug: text, documentRevisionNo: revision }),
  publishedIdentifier.extend({ op: z.literal('create_identifier'), skuCode: text }),
  z.object({ op: z.literal('set_eligibility'), skuCode: text, sellableStandalone: z.boolean(), sellableInSubscription: z.boolean() }),
  z.object({ op: z.literal('set_sku_status'), skuCode: text, status: saleStatus }),
  z.object({ op: z.literal('move_document_pointer'), productSlug: text, documentRevisionNo: revision }),
  z.object({ op: z.literal('set_primary_sku'), productSlug: text, skuCode: text }),
  z.object({ op: z.literal('set_product_status'), productSlug: text, status: saleStatus }),
  membership.extend({ op: z.literal('set_offer_membership') }),
  z.object({ op: z.literal('set_product_presentation'), productSlug: text, presentation: facts.nullable() }),
  z.object({ op: z.literal('set_sku_metadata'), skuCode: text, logisticsRef: text.nullable() }),
  z.object({ op: z.literal('set_derived_sku_facts'), skuCode: text, documentRevisionNo: revision, netContent: quantity, facts }),
]);
const payloadV3 = z.object({ schemaVersion: z.literal(3), product: productV2.extend({ sharedContent: content.extend({ document: facts.optional() }) }),
  skus: z.array(skuV2), publication: z.object({ kind: z.enum(['release', 'compensation']), operations: z.array(publicationOperation),
    evidence: z.object({ drafts: z.array(claim).optional(),
      media: z.array(z.object({ skuCode: text, mediaRef: text, assetRefs: z.array(text), revisionDigest: digest })).optional() }) }) });
const payload = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(1), product, skus: z.array(sku) }),
  z.object({ schemaVersion: z.literal(2), product: productV2, skus: z.array(skuV2) }), payloadV3,
]);
const draftSummary = claim.extend({ productId: id, status: z.enum(['open', 'abandoned']), actorId: text, createdAt: z.iso.datetime({ offset: true }) });
const draftRecord = draftSummary.extend({ payload }).refine(record => record.productId === record.payload.product.id);
const draftIssue = z.object({ path: text, code: text });
const candidateIssue = draftIssue.extend({ phase: z.enum(['structural', 'pricing', 'activation']).optional(), subject: text.optional(),
  message: text.optional(), hook: text.optional(), cause: z.enum(['throw', 'undefined_result', 'realm_limit', 'invalid_result']).optional(),
  quantityCause: text.optional() });
const structural = z.object({ outcome: z.enum(['staged', 'blocked-input', 'unknown']), issues: z.array(candidateIssue) });
const preparation = z.object({ postStateDigest: digest.optional(), structural,
  activation: z.object({ outcome: z.enum(['ready', 'pending', 'blocked-input', 'unknown']),
    issues: z.array(candidateIssue.extend({ channel: commercialMode.optional() })) }) });
const governedPreparation = z.object({ candidateRef: text, candidateDigest: digest, expectedHead: head.nullable(),
  issues: z.array(draftIssue), preparation: preparation.optional(),
  impact: z.object({ productId: id, skuIds: z.array(id), priceOperationCount: z.int().nonnegative() }) });
const preparationFallback = z.object({ structural: structural.extend({ outcome: z.literal('unknown') }),
  activation: z.never().optional(), postStateDigest: z.never().optional() });
const draftPreparation = z.union([governedPreparation, preparation.extend({ expectedHead: z.never().optional() }),
  preparationFallback.extend({ expectedHead: z.never().optional() })]);
const draftList = z.object({ outcome: z.literal('listed'), page: z.object({ items: z.array(draftSummary), nextCursor: id.nullable() }) });
const draftRead = z.object({ outcome: z.literal('found'), record: draftRecord.nullable() });
const draftWritten = z.object({ outcome: z.enum(['committed', 'replayed']), record: draftRecord,
  readiness: z.object({ publication: z.object({ status: z.enum(['incomplete', 'not_assessed']), issues: z.array(draftIssue) }),
    commercial: z.object({ status: z.literal('inactive'), issues: z.array(draftIssue) }) }).optional() });
export const draftResult = z.union([draftList, draftRead, draftWritten, draftPreparation, payloadV3]);
export const draftWire = (input: Record<string, unknown>) => {
  switch (input.action) {
    case undefined: return draftList;
    case 'get': return draftRead;
    case 'example': return payloadV3;
    case 'prepare': return Object.hasOwn(input, 'expectedHead') ? governedPreparation : draftPreparation;
    default: return draftWritten;
  }
};

const identifiers = { variantId: id, priceListId: id };
export const priceTargetInput = z.strictObject({ action: z.literal('price-target'), locale });
export const pricePreviewInput = z.strictObject({ action: z.literal('price-preview'), ...identifiers, unitPriceMinor: revision.optional(), locale });
export const priceApplyInput = z.strictObject({ action: z.literal('price-apply'), ...identifiers,
  policyRevisionId: id, unitPriceMinor: revision, expected: expected.optional(), locale });
export const priceAction = z.discriminatedUnion('action', [priceTargetInput, pricePreviewInput, priceApplyInput]);
const safeText = (limit: number) => text.min(1).refine(value =>
  new TextEncoder().encode(value).length <= limit && !/\0|[\uD800-\uDFFF]/u.test(value));
const publicationReason = safeText(1000).refine(value => /[^ ]/u.test(value)).nullable();
const publicationCommand = { productId: uuid, candidateRef: text.max(200), candidateDigest: digest };
export const publishInput = z.discriminatedUnion('action', [
  z.strictObject({ ...publicationCommand, action: z.literal('approve'), reason: publicationReason.optional(), postStateDigest: digest, locale }),
  z.strictObject({ ...publicationCommand, action: z.literal('publish'), expectedHead: head.nullable(), locale,
    changes: z.array(z.strictObject({ variantId: uuid, expectedRevision: revision, state: z.enum(['active', 'withdrawn']) })).max(10_000) }),
]);
const exactReadInput = z.strictObject({ action: z.literal('exact'), head, cursor: nextCursor.optional(), locale });
const publicationSelectors = [
  z.strictObject({ action: z.literal('current'), productId: id, locale }),
  z.strictObject({ action: z.literal('history'), productId: id, cursor: nextCursor.optional(), locale }),
  z.strictObject({ action: z.literal('receipt'), productId: id, commandKey: bounded(200), locale }),
] as const;
export const publicationReadInput = z.discriminatedUnion('action', [exactReadInput, ...publicationSelectors]);
// Exact readback checks its full head inside the admitted native read snapshot.
export const publicationReadRequest = z.discriminatedUnion('action', [
  exactReadInput.extend({ head: z.custom<Record<string, unknown>>(isRecord) }), ...publicationSelectors,
]);
export const publicationInput = z.union([priceAction, publishInput, publicationReadInput]);

export const pricePolicy = z.object({ revisionId: id, discountBps: z.int().min(0).max(10_000),
  roundingQuantumMinor: revision, roundingRule: z.literal('FLOOR_TO_QUANTUM') });
const priceTarget = z.object({ actorId: id, priceListId: id, currency, policy: pricePolicy });
const priceEntry = z.object({ entryId: id, unitPriceMinor: int32, validFrom: invoiceDate });
const readiness = z.object({ ready: z.boolean(), reasons: z.array(text) });
const pricePreview = z.object({ currency, listEffective: z.boolean(), priceSetup: z.object({
  outcome: z.literal('preview'), ...identifiers, inGate: z.boolean(), current: priceEntry.nullable(), currentCount: int32,
  subscription: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('derived'), revisionId: id, discountBps: int32, roundingQuantumMinor: revision, derivedUnitPriceMinor: int32.nullable() }),
    z.object({ kind: z.literal('stored'), unitPriceMinor: int32 }), z.object({ kind: z.literal('unresolved'), reason: text }),
  ]), readiness, proposed: z.object({ unitPriceMinor: int32, readiness }).optional(), hasPending: z.boolean(),
}) });
const priceApply = z.object({ currency, outcome: z.enum(['committed', 'replayed']), receipt: z.object({
  ...identifiers, commandKey: text, actorId: id, previous: priceEntry.nullable(), current: priceEntry,
}) });
const observation = z.object({ productId: id, variantId: id, sku: text, state: z.enum(['draft', 'active', 'withdrawn']),
  variantRevision: revision, publicationHead: head.nullable(),
  draftRef: z.object({ draftId: id, revision }).nullable() });
const publicationReceipt = z.object({ commandKey: text, fingerprint: digest, actorId: id, previousHead: head.nullable(),
  head, changes: z.array(observation) });
const versionedReceipt = publicationReceipt.extend({ schemaVersion: z.literal(2), productId: id, publicationDigest: digest, committedAt: invoiceDate });
const lifecycle = z.enum(['draft', 'active', 'withdrawn', 'archived']);
const storedReceipt = z.discriminatedUnion('schemaVersion', [versionedReceipt, versionedReceipt.extend({ schemaVersion: z.literal(3),
  changes: z.array(observation.extend({ state: lifecycle })) })]);
const approved = z.object({ ...publicationCommand, schemaVersion: z.literal(2), action: z.literal('approve'), commandKey: text,
  reason: publicationReason, postStateDigest: digest, actorId: id, fingerprint: digest, decidedAt: invoiceDate });
const approval = z.object({ outcome: z.enum(['committed', 'replayed']), receipt: approved });
const published = approval.extend({ receipt: storedReceipt });
const current = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('unpublished') }),
  z.object({ outcome: z.literal('found'), head, documentRef: text, observations: z.array(observation) }),
]);
const history = z.object({ outcome: z.literal('page'), receipts: z.array(publicationReceipt), limit: revision, nextCursor });
const receipt = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('absent') }), z.object({ outcome: z.literal('found'), receipt: storedReceipt }),
]);
const publicationProduct = z.object({ id, slug: text, name: text, status: z.enum(['draft', 'active', 'archived']),
  type, axes: z.array(text), attributes, primarySkuId: id.nullable(), presentation: facts.nullable(),
  document: documentRevision.nullable(), source: claim, content });
const publicationSku = z.object({ id, productId: id, code: text, title: text, status: z.enum(['draft', 'active', 'archived']),
  minQuantity: revision, isAddon: z.boolean(), sellableStandalone: z.boolean(), sellableInSubscription: z.boolean(),
  netContent: quantity, grossMass: quantity.nullable(), options: z.record(text, option), attributes, facts,
  identifiers: z.array(publishedIdentifier), assetRefs: z.array(text), logisticsRef: text.nullable(),
  memberships: z.array(membership.omit({ skuCode: true })), source: claim });
const exact = z.object({ outcome: z.literal('page'), schemaVersion: z.literal(2), head, product: publicationProduct,
  items: z.array(z.object({ reference: z.object({ skuId: id, revisionId: id, revision, digest }), facts: publicationSku })), nextCursor });
const publicationResults = { 'price-target': priceTarget, 'price-preview': pricePreview, 'price-apply': priceApply,
  approve: approval, publish: published, exact, current, history, receipt };
export const publicationResult = z.union([priceTarget, pricePreview, priceApply, approval, published, exact, current, history, receipt]);
export const publicationWire = (input: Record<string, unknown>) => typeof input.action === 'string' && Object.hasOwn(publicationResults, input.action)
  ? publicationResults[input.action as keyof typeof publicationResults] : z.never();
