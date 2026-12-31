import { z } from 'zod';
import { CATALOG_DRAFT_MAX_PAGE, isValidGtin } from '@openlup/platform/catalog/read-contracts';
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
const bundleWrite = bundleInput.extend({
  mode: z.enum(['dry_run', 'commit']).optional(), review: digest.optional(), confirmed: z.literal(true).optional(),
});
const choiceCount = z.int().min(1).max(99);
export const bundleCommandInput = z.discriminatedUnion('action', [
  bundleWrite.extend({ action: z.literal('create'), title: bounded(200) }),
  bundleWrite.extend({ action: z.literal('set_composition'), components: z.array(z.strictObject({
    sku: bounded(160), quantity: z.int().min(1).max(10_000), isAddon: z.boolean(),
  })).max(100) }),
  bundleWrite.extend({ action: z.literal('set_choice'), quantity: choiceCount,
    options: z.array(z.strictObject({ sku: bounded(160), quantity: choiceCount })).min(1).max(50) }),
  bundleWrite.extend({ action: z.literal('set_target_price'), amountMinor: revision }),
  bundleWrite.extend({ action: z.literal('clone'), newCode: bounded(120) }),
  bundleWrite.extend({ action: z.enum(['activate', 'deactivate', 'archive', 'restore']) }),
]).refine(command => command.mode === 'commit' ? command.confirmed && command.review !== undefined
  : !command.confirmed && !command.review && (command.action !== 'set_choice' || command.mode === 'dry_run'))
  .refine(command => command.action !== 'set_choice' ||
    (new Set(command.options.map(item => item.sku)).size === command.options.length
      && command.options.reduce((total, item) => total + item.quantity, 0) >= command.quantity));
export type BundleCommand = z.infer<typeof bundleCommandInput>;
const bundleSummary = z.object({ code: text, title: text, status: z.enum(['draft', 'active', 'archived']), fulfillmentMode: z.enum(['virtual', 'kitted']), componentCount: z.int().nonnegative(),
  hasActiveTargetPrice: z.boolean(), updatedAt: invoiceDate });
const bundlePrice = z.object({ mode: z.enum(['one_time', 'subscription', 'any']), targetPriceMinor: int32, currency,
  amountKind: z.enum(['gross', 'net']), active: z.boolean(),
  validFrom: invoiceDate, validTo: invoiceDate.nullable() });
export const bundlesResult = z.object({ bundles: z.array(bundleSummary), total: z.int().nonnegative(), allowedVersions: z.array(text).optional() });
export const bundleResult = bundleSummary.extend({
  compositionConstraint: z.object({ kind: text, version: z.int(), data: facts }).nullable(),
  metadata: facts, components: z.array(z.object({ sku: text, title: text.nullable(), productSlug: text, variantId: guid,
    quantity: z.int().positive(), isAddon: z.boolean(), sortOrder: z.int(), referenceUnitPriceMinor: z.int().nullable() })),
  prices: z.array(bundlePrice), resolvedTargetPrice: bundlePrice.nullish(),
  resolvedCurrency: currency.nullable(), resolvedPriceListId: guid.nullable(),
});
const committedBundle = z.object({ idempotent: z.boolean(), dryRun: z.literal(false),
  code: text.min(1), bundleId: guid.optional(), componentCount: z.int().nonnegative().optional() });
const bundlePreview = committedBundle.extend({
  dryRun: z.literal(true), idempotent: z.literal(false), review: digest,
  quantity: choiceCount.nullable(), targetPriceMinor: revision.nullable(),
  components: z.array(z.object({ sku: text, quantity: choiceCount, stock: z.int().nullable(),
    oneTimeMinor: revision.nullable(), subscriptionMinor: revision.nullable() })),
});
export const bundleCommandResult = z.discriminatedUnion('dryRun', [committedBundle, bundlePreview]);
export function bundleCommandWire(input: Record<string, unknown>) {
  const request = bundleCommandInput.safeParse(input);
  if (!request.success) return z.never();
  const command = request.data;
  const code = command.action === 'clone' ? command.newCode : command.bundleCode;
  return bundleCommandResult.superRefine((receipt, context) => {
    if (receipt.code !== code) context.addIssue({ code: 'custom', path: ['code'], message: 'Return the commanded bundle code.' });
    if (receipt.dryRun !== (command.mode === 'dry_run'))
      context.addIssue({ code: 'custom', path: ['dryRun'], message: 'Return the requested write mode.' });
    if (receipt.dryRun && command.action === 'set_choice'
      && (receipt.quantity !== command.quantity || receipt.components.length !== command.options.length
        || command.options.some(({ sku, quantity }, index) =>
          receipt.components[index]?.sku !== sku || receipt.components[index]?.quantity !== quantity)))
      context.addIssue({ code: 'custom', path: ['components'], message: 'Return the reviewed choices and limits.' });
    if (receipt.dryRun && ((command.action === 'set_target_price' && receipt.targetPriceMinor !== command.amountMinor)
      || (command.action === 'clone' && receipt.targetPriceMinor !== null)))
      context.addIssue({ code: 'custom', path: ['targetPriceMinor'], message: 'Return the reviewed target.' });
    if (!receipt.dryRun && !receipt.idempotent && (command.action === 'create' || command.action === 'clone') && receipt.bundleId === undefined)
      context.addIssue({ code: 'custom', path: ['bundleId'], message: 'Return the created bundle ID.' });
    if (command.action === 'set_choice' && !receipt.idempotent && receipt.componentCount !== command.options.length)
      context.addIssue({ code: 'custom', path: ['componentCount'], message: 'Return the applied option count.' });
    if (command.action === 'set_composition' && (!receipt.idempotent || receipt.componentCount !== undefined)
      && receipt.componentCount !== command.components.length)
      context.addIssue({ code: 'custom', path: ['componentCount'], message: 'Return the applied component count.' });
  });
}

const head = z.strictObject({ publicationId: id, revision, documentDigest: digest });
const prepareInput = z.strictObject({ action: z.literal('prepare'), draftId: id, expectedRevision: revision,
  expectedHead: head.nullable().optional(), locale });
const draftGet = z.strictObject({ action: z.literal('get'), draftId: id, revision: revision.optional(), locale });
const draftCommand = z.strictObject({ action: z.enum(['create', 'revise', 'abandon', 'resume']), draftId: id,
  expectedRevision: int32.max(2_147_483_646), locale, payload: z.custom<Record<string, unknown>>(value =>
    value !== null && typeof value === 'object' && !Array.isArray(value)).optional() });
const commercialMode = z.enum(['one_time', 'subscription']);
const safeText = (limit: number) => text.min(1).refine(value =>
  new TextEncoder().encode(value).length <= limit && !/\0|[\uD800-\uDFFF]/u.test(value));
const ref = bounded(240);
const code = text.min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/u);
const claim = z.object({ draftId: uuid, revision, commandKey: ref, fingerprint: digest });
const dimensions = text.max(64).regex(/^[a-z][a-z0-9_-]*$/u)
  .refine(key => !['__proto__', 'constructor', 'prototype'].includes(key));
const namespacedKey = text.max(120).regex(/^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$/u);
const expected = z.union([
  z.strictObject({ entryId: z.null(), unitPriceMinor: z.null() }), z.strictObject({ entryId: id, unitPriceMinor: int32 }),
]);

const quantity = z.object({ dimension: z.enum(['mass', 'volume', 'count']),
  unscaled: text.regex(/^[1-9][0-9]{0,39}$/u), scale: z.int().min(0).max(12), unit: namespacedKey });
const option = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('choice'), value: text.min(1).max(120) }),
  z.object({ kind: z.literal('quantity'), value: quantity }),
  z.object({ kind: z.literal('boolean'), value: z.boolean() }),
]);
const scalar = z.union([text, z.boolean(), quantity,
  z.strictObject({ namespace: namespacedKey, id: text.min(1).max(120) }), z.record(text, text)]);
const attributes = z.record(text, z.union([scalar, z.array(scalar)]));
const documentRevision = z.object({ id: guid, productId: guid, revisionNo: z.int().positive(), schemaId: text.trim().min(1).max(240),
  documentRef: text.trim().min(1).max(240), sourceRef: text.trim().min(1).max(240), digest });
const type = z.object({ key: namespacedKey, version: revision });
// The simple editor uses single-line controls. Keep multiline values in the full editor.
const singleLine = (max: number) => bounded(max).regex(/^[^\r\n]+$/u);
const localizedName = z.record(text, singleLine(500));
export const productFields = z.strictObject({
  slug: bounded(64).regex(/^[a-z0-9][a-z0-9_-]*$/u), sku: code, issuer: singleLine(240),
  gtin: bounded(128).refine(isValidGtin), size: bounded(120),
  unit: namespacedKey, net: quantity.shape.unscaled, grams: quantity.shape.unscaled, logisticsRef: singleLine(240),
  taxClass: z.null(), mediaRef: singleLine(240), name: localizedName, variant: localizedName,
});
const formInput = z.strictObject({ action: z.literal('form'), draftId: id.optional(), locale });
const activationDraft = z.strictObject({ action: z.literal('activation'), draftId: id, expectedRevision: revision, locale });
const successor = activationDraft.extend({ action: z.literal('successor'), change: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), fields: productFields }),
  z.strictObject({ kind: z.literal('edit'), sku: code, logisticsRef: productFields.shape.logisticsRef }),
  z.strictObject({ kind: z.enum(['withdraw', 'restore', 'compensate', 'subscribe', 'remove_recurring']), sku: code }),
]) });
export type ProductChange = z.output<typeof successor>['change'];
const buildInput = z.strictObject({ action: z.literal('build'), type, fields: productFields, locale });
const formResult = z.strictObject({ type, units: z.array(namespacedKey).nonempty(), sizes: z.array(text.min(1)).nonempty(),
  saved: z.strictObject({ draftId: id, revision, status: z.enum(['open', 'abandoned']), fields: productFields,
    productId: uuid, variantId: uuid, stage: z.enum(['release', 'activate', 'add', 'edit', 'withdraw', 'restore', 'compensate', 'subscribe', 'remove_recurring']),
    sourceRevision: revision.nullable(), skus: z.array(z.strictObject({ fields: productFields, variantId: uuid })).min(1).max(2) }).nullable() });
export type ProductForm = z.output<typeof formResult>;
export type ProductFields = z.output<typeof productFields>;
// The native draft parser checks the authoritative V1–V4 grammar after the
// authorized placeholder lookup. The JSON payload here retains its original bytes.
export const draftInput = z.union([
  z.strictObject({ action: z.undefined().optional(), afterDraftId: id.optional(), productDetails: z.literal(true).optional(), locale }),
  z.strictObject({ action: z.literal('example'), locale }), draftGet, prepareInput, draftCommand, formInput, buildInput, activationDraft, successor,
]);

const product = z.object({ id, type, slug: code.optional(), primarySkuId: id.optional(), dimensions: z.array(dimensions).max(16),
  documentRevision: documentRevision.optional(), sharedContent: json.optional() });
const identifier = z.object({ scheme: namespacedKey, issuer: ref, value: text.min(1).max(128), packagingLevel: z.enum(['unit', 'case']),
  quantity: revision.optional() });
const sku = z.object({ id, productId: id, code: code.optional(), options: z.record(dimensions, option),
  netContent: quantity.optional(), identifiers: z.array(identifier).max(32).optional(), assetRefs: z.array(ref).max(32).optional(),
  grossMass: quantity.optional(), priceRef: ref.optional(), logisticsRef: ref.optional() });
const prices = z.object({ schemaVersion: z.literal(1), commandKey: ref, variantId: id, priceListId: id,
  mode: z.literal('one_time'), minQty: z.literal(1), amountKind: z.literal('gross'), unitPriceMinor: revision, expected });
const productV2 = product.extend({ attributes: attributes.optional() });
const skuV2 = sku.omit({ priceRef: true }).extend({ attributes: attributes.optional(), priceOperations: z.array(prices).optional() });
const skuFacts = z.object({ skuCode: text, title: text, minQuantity: revision, isAddon: z.boolean(), facts });
const membership = z.object({ skuCode: text, offerVersion: text, admitted: z.boolean() });
const draftContent = z.object({ schemaVersion: z.literal(1), catalogAction: z.enum(['create', 'revise']), presentation: facts,
  offerMemberships: z.array(membership), requestedModes: z.array(z.object({ skuCode: text, modes: z.array(commercialMode) })),
  publicationSkus: z.array(skuFacts) });
const provenance = z.discriminatedUnion('source', [
  z.object({ source: z.literal('current_draft') }),
  z.object({ source: z.literal('retained_draft'), draftId: id, draftRevision: revision, draftCommandKey: ref, draftFingerprint: digest }),
]);
const saleStatus = z.enum(['active', 'archived']);
const draftIdentifier = identifier.extend({ quantity: z.int().min(1).max(999_999), isPrimary: z.boolean(), label: bounded(500).nullable(), sourceRef: ref.nullable() });
const publicationOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create_product'), productId: id, productSlug: text, name: text }),
  z.object({ op: z.literal('register_document_revision'), productSlug: text, revisionId: id, revisionNo: revision,
    documentRef: text, sourceRef: text, canonicalText: text, digest, provenance }),
  skuFacts.extend({ op: z.literal('create_sku'), skuId: id, productSlug: text, documentRevisionNo: revision }),
  draftIdentifier.extend({ op: z.literal('create_identifier'), skuCode: text }),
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
const payloadV3 = z.object({ schemaVersion: z.literal(3), product: productV2.extend({ sharedContent: draftContent.extend({ document: facts.optional() }) }),
  skus: z.array(skuV2).max(10_000), publication: z.object({ kind: z.enum(['release', 'compensation']), operations: z.array(publicationOperation),
    evidence: z.object({ drafts: z.array(claim).optional(),
      media: z.array(z.object({ skuCode: text, mediaRef: text, assetRefs: z.array(text), revisionDigest: digest })).optional() }) }) });
const lifecycle = z.enum(['draft', 'active', 'withdrawn', 'archived']);
const taxClass = text.min(1).max(120).nullable().optional();
const lifecycleOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set_product_lifecycle'), productSlug: text, expectedState: lifecycle, state: lifecycle,
    children: z.array(z.object({ skuCode: text, expectedState: lifecycle })) }),
  z.object({ op: z.literal('restore_product'), productSlug: text, expectedState: z.literal('withdrawn') }),
  z.object({ op: z.literal('set_sku_lifecycle'), skuCode: text, expectedState: lifecycle, state: lifecycle }),
  z.object({ op: z.literal('restore_sku'), skuCode: text, expectedState: z.literal('withdrawn') }),
]);
const payloadV4 = payloadV3.extend({ schemaVersion: z.literal(4), product: payloadV3.shape.product.extend({ taxClass }),
  skus: z.array(skuV2.extend({ taxClassOverride: taxClass })).max(10_000),
  publication: payloadV3.shape.publication.extend({ operations: z.array(z.union([publicationOperation, lifecycleOperation])) }) });
const payload = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(1), product, skus: z.array(sku).max(10_000) }),
  z.object({ schemaVersion: z.literal(2), product: productV2, skus: z.array(skuV2).max(10_000) }), payloadV3, payloadV4,
]);
const draftSummary = claim.extend({ productId: id, status: z.enum(['open', 'abandoned']), actorId: ref, createdAt: z.iso.datetime({ offset: true }) });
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
const ungoverned = { candidateRef: z.never().optional(), candidateDigest: z.never().optional(), impact: z.never().optional(), expectedHead: z.never().optional() };
const draftPreparation = z.union([governedPreparation, preparation.extend(ungoverned), preparationFallback.extend(ungoverned)]);
const listedProduct = z.strictObject({ draftId: id, slug: productFields.shape.slug, name: localizedName, skus: z.array(code).min(1).max(2) });
const draftList = z.object({ outcome: z.literal('listed'), products: z.array(listedProduct).max(CATALOG_DRAFT_MAX_PAGE).optional(),
  page: z.object({ items: z.array(draftSummary).max(CATALOG_DRAFT_MAX_PAGE), nextCursor: id.nullable() }) });
const draftRead = z.object({ outcome: z.literal('found'), record: draftRecord.nullable() });
const draftWritten = z.object({ outcome: z.enum(['committed', 'replayed']), record: draftRecord,
  readiness: z.object({ publication: z.object({ status: z.enum(['incomplete', 'not_assessed']), issues: z.array(draftIssue) }),
    commercial: z.object({ status: z.literal('inactive'), issues: z.array(draftIssue) }) }).optional() });
export const draftResult = z.union([draftList, draftRead, draftWritten, draftPreparation, payloadV3, formResult, payloadV4]);
export interface ReceiptContext {
  commandKey: string;
  operatorRef: string | null;
}

const matchesHead = (actual: z.output<typeof head> | null, expected: unknown) =>
  actual === null ? expected === null : isRecord(expected) && actual.publicationId === expected.publicationId
    && actual.revision === expected.revision && actual.documentDigest === expected.documentDigest;

export const draftWire = (input: Record<string, unknown>, context?: ReceiptContext) => {
  switch (input.action) {
    case undefined: return draftList;
    case 'get': {
      const request = draftGet.safeParse(input);
      return request.success ? draftRead.refine(({ record }) => record === null || (record.draftId === request.data.draftId
        && (request.data.revision === undefined || record.revision === request.data.revision)), { path: ['record'] }) : z.never();
    }
    case 'form': return formResult.refine(({ saved }) => saved?.draftId === input.draftId);
    case 'activation': return payloadV4;
    case 'successor': {
      const request = successor.safeParse(input);
      if (!request.success) return z.never();
      const { change } = request.data;
      const sku = change.kind === 'add' ? change.fields.sku : change.sku;
      return payloadV4.refine(({ skus, publication }) => skus.some(row => row.code === sku)
        && publication.operations.length > 0 && publication.operations.every(op => 'skuCode' in op && op.skuCode === sku));
    }
    case 'build': {
      const request = buildInput.safeParse(input);
      if (!request.success) return z.never();
      const { fields, type } = request.data;
      return payloadV4.refine(({ product, skus }) => product.type.key === type.key && product.type.version === type.version
        && product.slug === fields.slug && skus.length === 1 && skus[0]?.code === fields.sku && product.primarySkuId === skus[0].id);
    }
    case 'example': return payloadV3;
    case 'prepare': {
      const request = prepareInput.safeParse(input);
      if (!request.success) return z.never();
      const governed = governedPreparation.refine(({ candidateRef, expectedHead: selected }) => {
        const headRef = selected === null ? 'unpublished' : `${selected.publicationId}@${selected.revision}`;
        return candidateRef === `v1:${request.data.draftId}@${request.data.expectedRevision}/${headRef}`
          && (request.data.expectedHead === undefined || matchesHead(selected, request.data.expectedHead));
      }, { path: ['candidateRef'] });
      return Object.hasOwn(input, 'expectedHead') ? governed : z.union([governed, draftPreparation.options[1], draftPreparation.options[2]]);
    }
    default: {
      const request = draftCommand.safeParse(input);
      return request.success ? draftWritten.refine(({ record }) => record.draftId === request.data.draftId
        && (context === undefined || record.commandKey === context.commandKey && record.actorId === context.operatorRef), { path: ['record'] }) : z.never();
    }
  }
};

const identifiers = { variantId: id, priceListId: id };
const benefit = z.enum(['intro', 'coupon']);
export const benefitInput = z.strictObject({
  action: z.enum(['benefit-preview', 'benefit-apply']), benefit, change: z.enum(['schedule', 'withdraw']),
  sku: text.min(1).max(120), quantity: z.int().positive().max(99), locale,
  validFrom: z.iso.datetime({ precision: 3 }).optional(), validTo: z.iso.datetime({ precision: 3 }).optional(),
  coupon: z.strictObject({ code: text.regex(/^[A-Z0-9_-]{1,32}$/), percent: z.int().min(1).max(99),
    limit: z.int().positive().max(999999999) }).optional(), reviewKey: digest.optional(),
}).refine(value => (value.action === 'benefit-apply') === !!value.reviewKey
  && (value.change === 'schedule' ? !!value.validFrom && !!value.validTo && value.validFrom < value.validTo
    && (value.benefit === 'coupon') === !!value.coupon : !value.validFrom && !value.validTo && !value.coupon));
const benefitResult = z.strictObject({
  benefit, reviewKey: digest, revision: z.int().positive(), active: z.boolean(), applied: z.boolean(),
  sample: z.strictObject({ sku: text, quantity: z.int().positive(), currency: text, baseMinor: int32, totalMinor: int32,
    nextMinor: int32.nullable(), regularMinor: int32.nullable() }).optional(),
});

export const priceTargetInput = z.strictObject({ action: z.literal('price-target'), locale });
export const pricePreviewInput = z.strictObject({ action: z.literal('price-preview'), ...identifiers,
  productDetails: z.literal(true).optional(), impact: z.literal(true).optional(), unitPriceMinor: revision.optional(), locale });
export const priceApplyInput = z.strictObject({ action: z.literal('price-apply'), ...identifiers, reviewed: z.literal(true).optional(),
  policyRevisionId: id, unitPriceMinor: revision, expected: expected.optional(), locale });
export const priceAction = z.discriminatedUnion('action', [priceTargetInput, pricePreviewInput, priceApplyInput]);
const publicationReason = safeText(1000).refine(value => /[^ ]/u.test(value)).nullable();
const publicationCommand = { productId: uuid, candidateRef: text.max(200), candidateDigest: digest };
export const publishInput = z.discriminatedUnion('action', [
  z.strictObject({ ...publicationCommand, action: z.literal('approve'), reason: publicationReason.optional(), postStateDigest: digest, locale }),
  z.strictObject({ ...publicationCommand, action: z.literal('publish'), expectedHead: head.nullable(), locale,
    price: z.strictObject({ priceListId: id, policyRevisionId: id, entryId: id, unitPriceMinor: revision }).optional(),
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
export const publicationInput = z.union([benefitInput, priceAction, publishInput, publicationReadInput]);

export const pricePolicy = z.object({ revisionId: id, discountBps: z.int().min(0).max(10_000),
  roundingQuantumMinor: revision, roundingRule: z.literal('FLOOR_TO_QUANTUM') });
const priceTarget = z.object({ actorId: id, priceListId: id, currency, policy: pricePolicy });
// Matches the native price setup schemas, plus the starter's availability fields.
const priceReason = text.min(1).max(160).regex(/^[a-z][a-z0-9_]*$/u);
const priceEntry = z.object({ entryId: id, unitPriceMinor: int32, validFrom: z.iso.datetime({ offset: true }) });
const readiness = z.object({ ready: z.boolean(), reasons: z.array(priceReason).max(32) });
const sample = z.object({ base: revision, recurring: int32, shipping28: int32, shipping56: int32 });
const priceImpact = z.object({
  included: z.literal(0), excluded: int32, unresolved: int32, active: int32, paused: int32, edited: int32,
  locked: int32, pending: int32, failed: int32, observedAt: z.iso.datetime({ offset: true }),
  scheduled: priceEntry.omit({ entryId: true }).nullable(), reviewKey: digest.nullable(),
  before: sample.nullable(), after: sample.nullable(), recurringMinimum: revision.nullable().optional(),
});
const pricePreview = z.object({ currency, priceListName: text.min(1).optional(), impact: priceImpact.optional(), listEffective: z.boolean(), priceSetup: z.object({
  outcome: z.literal('preview'), ...identifiers, inGate: z.boolean(), current: priceEntry.nullable(), currentCount: z.int().nonnegative(),
  subscription: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('derived'), ...pricePolicy.omit({ roundingRule: true }).shape, derivedUnitPriceMinor: int32.nullable() }),
    z.object({ kind: z.literal('stored'), unitPriceMinor: int32 }), z.object({ kind: z.literal('unresolved'), reason: priceReason }),
  ]), readiness, proposed: z.object({ unitPriceMinor: revision, readiness }).optional(), hasPending: z.boolean(),
}) });
const priceApply = z.object({ currency, outcome: z.enum(['committed', 'replayed']), receipt: z.object({
  ...identifiers, commandKey: ref, actorId: id, previous: priceEntry.nullable(), current: priceEntry,
}) });
const observation = z.object({ productId: uuid, variantId: uuid, sku: code, state: z.enum(['draft', 'active', 'withdrawn']),
  variantRevision: revision, publicationHead: head, draftRef: z.object({ draftId: uuid, revision }).strict() });
const receiptKey = text.min(1).refine(value => new TextEncoder().encode(value).length <= 200);
const stamp = text.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
const publicationReceipt = z.object({ commandKey: receiptKey, fingerprint: digest, actorId: uuid, previousHead: head.nullable(),
  head, changes: z.array(observation).max(10_000) });
const versionedReceipt = publicationReceipt.extend({ schemaVersion: z.literal(2), productId: uuid, publicationDigest: digest, committedAt: stamp });
const storedReceipt = z.discriminatedUnion('schemaVersion', [versionedReceipt, versionedReceipt.extend({ schemaVersion: z.literal(3),
  changes: z.array(observation.extend({ state: lifecycle })).max(10_000) })]);
const approved = z.object({ ...publicationCommand, schemaVersion: z.literal(2), action: z.literal('approve'), commandKey: safeText(200),
  reason: publicationReason, postStateDigest: digest, actorId: uuid, fingerprint: digest, decidedAt: stamp });
const approval = z.object({ outcome: z.enum(['committed', 'replayed']), receipt: approved });
const published = approval.extend({ receipt: storedReceipt });
const current = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('unpublished') }),
  z.object({ outcome: z.literal('found'), head, documentRef: ref, observations: z.array(observation).max(10_000) }),
]);
const pageItems = 100;
const history = z.object({ outcome: z.literal('page'), receipts: z.array(publicationReceipt).max(pageItems), limit: z.literal(pageItems), nextCursor });
const receipt = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('absent') }), z.object({ outcome: z.literal('found'), receipt: storedReceipt }),
]);
// Keep legacy and governed publication projections distinct.
const localeTag = text.min(2).max(35).regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u);
const title = text.min(1).max(500);
const presentation = z.strictObject({
  title: title.optional(), routePath: z.record(localeTag, title.startsWith('/')).optional(),
  shortName: z.record(localeTag, title).optional(), advertisedWeightsG: z.array(z.int().min(1).max(9_999_999)).max(500)
    .refine(values => values.every((value, index) => index === 0 || values[index - 1]! < value)).optional(),
  mediaRef: ref.optional(), accent: text.regex(/^#[0-9a-fA-F]{6}$/u).optional(),
});
const content = z.strictObject({ schemaVersion: z.literal(1), catalogAction: z.enum(['create', 'revise']), presentation,
  offerMemberships: z.array(z.object({ skuCode: code, offerVersion: ref, admitted: z.boolean() })).max(10_000),
  requestedModes: z.array(z.object({ skuCode: code, modes: z.array(commercialMode).max(2).refine(modes => new Set(modes).size === modes.length) })).max(10_000),
  publicationSkus: z.array(z.object({ skuCode: code, title: bounded(500), minQuantity: revision, isAddon: z.boolean(), facts })).max(10_000) })
  .refine(value => [value.offerMemberships, value.requestedModes, value.publicationSkus]
    .every(rows => new Set(rows.map(row => row.skuCode)).size === rows.length));
const publishedIdentifier = z.object({ scheme: ref, issuer: ref, value: text.min(1).max(128), packagingLevel: z.enum(['unit', 'case']),
  quantity: z.int().min(1).max(999_999), isPrimary: z.boolean(), label: bounded(500).nullable(), sourceRef: ref.nullable() })
  .refine(value => value.packagingLevel === 'unit' ? value.quantity === 1 : value.quantity >= 2)
  .refine(value => !value.isPrimary || value.scheme === 'gs1:gtin' && value.packagingLevel === 'unit')
  .refine(value => value.scheme !== 'gs1:gtin' || isValidGtin(value.value));
const publicationProduct = z.object({ id: uuid, slug: text.min(1), name: title, status: z.enum(['draft', 'active', 'archived']),
  type: type, axes: z.array(dimensions).max(16).refine(values => new Set(values).size === values.length),
  attributes, primarySkuId: uuid, presentation: presentation.nullable(), document: documentRevision, source: claim, content });
const publicationSku = z.object({ id: uuid, productId: uuid, code, title, status: z.enum(['draft', 'active', 'archived']),
  minQuantity: revision, isAddon: z.boolean(), sellableStandalone: z.boolean(), sellableInSubscription: z.boolean(),
  netContent: quantity, grossMass: quantity.nullable(), options: z.record(dimensions, option), attributes, facts,
  identifiers: z.array(publishedIdentifier), assetRefs: z.array(ref).max(32), logisticsRef: bounded(500).nullable(),
  memberships: z.array(z.object({ offerVersion: ref, admitted: z.boolean() })), source: claim })
  .refine(value => value.identifiers.filter(row => row.isPrimary).length <= 1
    && value.memberships.every((row, index) => index === 0 || utf8Before(value.memberships[index - 1]!.offerVersion, row.offerVersion)));

function utf8Before(left: string, right: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left), b = encoder.encode(right);
  const mismatch = a.findIndex((byte, index) => index >= b.length || byte !== b[index]);
  return mismatch < 0 ? a.length < b.length : mismatch < b.length && a[mismatch]! < b[mismatch]!;
}

const skuReference = z.object({ skuId: uuid, revisionId: uuid, revision, digest });
const page = z.object({ outcome: z.literal('page'), head, nextCursor });
const governed = { schemaVersion: z.literal(3), lifecycleState: lifecycle };
const exact = z.discriminatedUnion('schemaVersion', [
  page.extend({ schemaVersion: z.literal(2), product: publicationProduct,
    items: z.array(z.object({ reference: skuReference, facts: publicationSku })).max(pageItems) }),
  page.extend({ schemaVersion: z.literal(3), product: publicationProduct.extend({ ...governed, definitionDigest: digest, taxClass }),
    items: z.array(z.object({ reference: skuReference, facts: publicationSku.safeExtend({
      ...governed, optionDigest: digest, taxClassOverride: taxClass }) })).max(pageItems) }),
]);
export const publicationResult = z.union([benefitResult, priceTarget, pricePreview, priceApply, approval, published, exact, current, history, receipt]);

export function publicationWire(input: Record<string, unknown>, context?: ReceiptContext) {
  const request = publicationInput.safeParse(input);
  if (!request.success) return z.never();
  const command = request.data;
  const commandMatches = (value: { commandKey: string; actorId: string }) =>
    context === undefined || value.commandKey === context.commandKey && value.actorId === context.operatorRef;
  switch (command.action) {
    case 'benefit-preview': case 'benefit-apply': return benefitResult.refine(value =>
      value.benefit === command.benefit && value.active === (command.change === 'schedule')
      && (command.action === 'benefit-apply' ? value.applied && !value.sample && value.reviewKey === command.reviewKey
        : !value.applied && value.sample?.sku === command.sku && value.sample.quantity === command.quantity));
    case 'price-target': return priceTarget.refine(value => context === undefined || value.actorId === context.operatorRef, { path: ['actorId'] });
    case 'price-preview': return pricePreview.refine(({ priceSetup: value, impact }) => (!command.impact || !!impact)
      && value.variantId === command.variantId
      && value.priceListId === command.priceListId && value.proposed?.unitPriceMinor === command.unitPriceMinor, { path: ['priceSetup'] });
    case 'price-apply': return priceApply.refine(({ receipt: value }) => commandMatches(value) && value.variantId === command.variantId
      && value.priceListId === command.priceListId && value.current.unitPriceMinor === command.unitPriceMinor && (!command.reviewed || (!!command.expected?.entryId
      && value.previous?.entryId === command.expected.entryId && value.previous.unitPriceMinor === command.expected.unitPriceMinor)),
    { path: ['receipt'] });
    case 'approve': return approval.refine(({ receipt: value }) => commandMatches(value) && value.productId === command.productId
      && value.candidateRef === command.candidateRef && value.candidateDigest === command.candidateDigest
      && value.postStateDigest === command.postStateDigest && value.reason === (command.reason ?? null), { path: ['receipt'] });
    case 'publish': return published.refine(({ receipt: value }) => commandMatches(value) && value.productId === command.productId
      && matchesHead(value.previousHead, command.expectedHead), { path: ['receipt'] });
    case 'exact': return exact.refine(value => matchesHead(value.head, command.head)
      && value.items.every(item => item.reference.skuId === item.facts.id && item.facts.productId === value.product.id), { path: ['items'] });
    case 'current': return current.refine(value => value.outcome === 'unpublished'
      || value.observations.every(item => item.productId === command.productId), { path: ['observations'] });
    case 'history': return history.refine(value => value.receipts.every(row => row.changes.every(item => item.productId === command.productId)),
      { path: ['receipts'] });
    case 'receipt': return receipt.refine(value => value.outcome === 'absent' || value.receipt.productId === command.productId
      && value.receipt.commandKey === command.commandKey, { path: ['receipt'] });
  }
}
