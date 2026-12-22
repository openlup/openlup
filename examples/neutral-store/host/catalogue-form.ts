import { buildCatalogReleaseDraftV3, canonicalCatalogDraftJson, CatalogReleaseDraftError, CatalogSkuAuthorityError,
  createPostgresCatalogSkuEnvelopeReadPort, type CatalogDraftPayloadV4, type CatalogProductTypeDefinition,
  type CatalogFullPublicationV3, type CatalogProductSkuInput, type CatalogProductTypeRef, type PublicationDraftRecord } from '@openlup/platform/catalog';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { recurringTemplateVersion } from '../shared/subscription-offer.ts';
import { market } from '../owned/market.config.ts';
import { productFields, type ProductChange, type ProductFields, type ProductForm } from '../shared/operator-catalogue-operation-schemas.ts';
import { isSeedGramSize } from '../shared/seed-physical.ts';
import { digestStarterMedia } from './catalogue-media.ts';

const refused = (code: string, path?: string) =>
  ({ ok: false as const, code, ...(path ? { issues: [{ code, path }] } : {}) });

function declaration({ key, version, dimensions, units, netContentUnits }: CatalogProductTypeDefinition) {
  const size = dimensions.find(row => row.key === 'size');
  const choices = units.filter(row => row.integral && netContentUnits.includes(row.code));
  if (size?.kind !== 'choice' || !size.values.length || !choices.length) return;
  return { type: { key, version }, sizes: size.values, units: choices.map(row => row.code) };
}

type Saved = NonNullable<ProductForm['saved']>;

function buildStage(definition: CatalogProductTypeDefinition, fields: ProductFields[], stage: Saved['stage'],
  skuCode: string, revisionDigest?: string) {
  const form = declaration(definition), first = fields[0]!, target = fields.find(row => row.sku === skuCode);
  if (!form || !target || fields.length > 2 || stage !== 'withdraw' && !revisionDigest) return;
  const { slug, name, mediaRef, taxClass } = first, title = name[market.defaultLocale]!;
  const skus: CatalogProductSkuInput[] = [];
  for (const row of fields) {
    const { sku: code, issuer, gtin, size, logisticsRef, grams, variant } = row;
    const unit = definition.units.find(unit => unit.code === row.unit && unit.integral);
    if (!unit || !form.units.includes(unit.code) || !form.sizes.includes(size)
      || [row.name, variant].some(copy => Object.keys(copy).length !== market.locales.length || market.locales.some(key => !copy[key]))) return;
    // The original document owns the primary's translated label. Each additional SKU has one native title.
    if (row !== first && (row.slug !== slug || row.mediaRef !== mediaRef || row.taxClass !== taxClass || row.size === first.size
      || market.locales.some(key => row.name[key] !== name[key] || variant[key] !== variant[market.defaultLocale]))) return;
    skus.push({ code, logisticsRef, primary: row === first, title: variant[market.defaultLocale]!,
      options: { size: { kind: 'choice', value: size } }, attributes: { size },
      netContent: { dimension: unit.dimension, unit: unit.code, unscaled: row.net, scale: 0 },
      grossMass: { dimension: 'mass', unit: 'openlup:g', unscaled: grams, scale: 0 },
      identifiers: [{ scheme: 'gs1:gtin', issuer, value: gtin, packagingLevel: 'unit' }],
      sell: { oneTime: true, subscription: false } });
  }
  const { release, activation } = buildCatalogReleaseDraftV3({ namespace: 'starter', type: form.type, slug, name: title,
    presentation: { title, shortName: name, mediaRef }, document: { variantName: first.variant }, skus });
  const payload: CatalogDraftPayloadV4 = { ...(stage === 'release' ? release : activation).payload, schemaVersion: 4 };
  payload.product.taxClass = taxClass;
  const { publication, product: { sharedContent } } = payload;
  const metadata = { op: 'set_sku_metadata', skuCode, logisticsRef: target.logisticsRef } as const;
  if (stage === 'release') {
    if (fields.length !== 1) return;
    payload.skus[0]!.logisticsRef = target.logisticsRef;
    publication.operations.push(metadata);
  } else if (stage === 'add') {
    if (fields[1] !== target) return;
    sharedContent.requestedModes = sharedContent.requestedModes.filter(row => row.skuCode !== skuCode);
    sharedContent.offerMemberships = sharedContent.offerMemberships.filter(row => row.skuCode !== skuCode);
    publication.operations = release.payload.publication.operations.filter(op =>
      (op.op === 'create_sku' || op.op === 'create_identifier') && op.skuCode === skuCode);
    publication.operations.push(metadata);
  } else if (stage === 'activate') {
    if (target !== fields.at(-1)) return;
    publication.operations = publication.operations.filter(op => 'skuCode' in op ? op.skuCode === skuCode : fields.length === 1)
      .map(op => op.op === 'set_product_status'
        ? { op: 'set_product_lifecycle', productSlug: slug, expectedState: 'draft', state: 'active', children: [] }
        : op.op === 'set_sku_status' ? { op: 'set_sku_lifecycle', skuCode, expectedState: 'draft', state: 'active' } : op);
  } else if (stage === 'subscribe' || stage === 'remove_recurring') {
    const admitted = stage === 'subscribe';
    const membership = { skuCode, offerVersion: recurringTemplateVersion, admitted };
    sharedContent.offerMemberships = [membership];
    sharedContent.requestedModes = [{ skuCode, modes: admitted ? ['one_time', 'subscription'] : ['one_time'] }];
    publication.operations = [{ op: 'set_offer_membership', ...membership },
      { op: 'set_eligibility', skuCode, sellableStandalone: true, sellableInSubscription: admitted }];
  } else if (stage === 'withdraw') {
    publication.operations = [{ op: 'set_sku_lifecycle', skuCode, expectedState: 'active', state: 'withdrawn' }];
  } else if (stage === 'restore') {
    publication.operations = [{ op: 'restore_sku', skuCode, expectedState: 'withdrawn' },
      { op: 'set_eligibility', skuCode, sellableStandalone: true, sellableInSubscription: false }];
  } else {
    publication.kind = stage === 'compensate' ? 'compensation' : 'release';
    publication.operations = [metadata];
  }
  if (stage !== 'withdraw' && revisionDigest)
    publication.evidence.media = [{ skuCode, mediaRef, assetRefs: [], revisionDigest }];
  return payload;
}

export function readProductForm(definition: CatalogProductTypeDefinition, record?: PublicationDraftRecord) {
  const form = declaration(definition);
  if (!form) return refused('starter_catalogue_declaration_required');
  let saved: ProductForm['saved'] = null;
  if (record) {
    const { payload, draftId, revision, status } = record;
    const advanced = refused('starter_catalogue_advanced_draft');
    if (payload.schemaVersion !== 4 || payload.skus.length > 2) return advanced;
    const { product, publication } = payload, { presentation, document, publicationSkus } = product.sharedContent;
    const skus: Saved['skus'] = [];
    for (const [index, sku] of payload.skus.entries()) {
      const identifier = sku.identifiers?.[0];
      const variant = index ? Object.fromEntries(market.locales.map(key => [key, publicationSkus[index]?.title])) : document?.variantName;
      const fields = productFields.safeParse({ slug: product.slug, sku: sku.code, gtin: identifier?.value, issuer: identifier?.issuer,
        name: presentation.shortName, variant, mediaRef: presentation.mediaRef, taxClass: product.taxClass,
        logisticsRef: sku.logisticsRef, size: sku.options.size?.value, net: sku.netContent?.unscaled,
        unit: sku.netContent?.unit, grams: sku.grossMass?.unscaled }).data;
      if (!fields) return advanced;
      skus.push({ variantId: sku.id, fields });
    }
    const op = publication.operations[0];
    const stage = op?.op === 'create_product' ? 'release' : op?.op === 'create_sku' ? 'add'
      : op?.op === 'set_offer_membership' ? op.admitted ? 'subscribe' : 'remove_recurring'
      : op?.op === 'restore_sku' ? 'restore' : op?.op === 'set_sku_lifecycle' && op.state === 'withdrawn' ? 'withdraw'
      : op?.op === 'set_sku_metadata' ? publication.kind === 'compensation' ? 'compensate' : 'edit' : 'activate';
    const target = op && 'skuCode' in op ? skus.find(row => row.fields.sku === op.skuCode) : skus[0];
    if (!target || revision === 1 && stage !== 'release') return advanced;
    // Never rebuild an advanced draft from a partial projection.
    try {
      const rebuilt = buildStage(definition, skus.map(row => row.fields), stage, target.fields.sku, publication.evidence.media?.[0]?.revisionDigest);
      if (!rebuilt || canonicalCatalogDraftJson(payload) !== canonicalCatalogDraftJson(rebuilt)) return advanced;
    } catch { return advanced; }
    saved = { draftId, revision, status, ...target, productId: product.id, stage, skus, sourceRevision: stage === 'release' || stage === 'add' ? null : revision - 1 };
  }
  return { ok: true as const, value: { ...form, saved } };
}

// The list already has exact revisions. Offer only lossless, open forms for simple editing.
export function productDraftSummary(definition: CatalogProductTypeDefinition | undefined, record: PublicationDraftRecord) {
  const form = definition && record.status === 'open' && readProductForm(definition, record);
  const saved = form && form.ok && form.value.saved;
  return saved ? [{ draftId: record.draftId, slug: saved.fields.slug, name: saved.fields.name,
    skus: saved.skus.map(row => row.fields.sku) }] : [];
}

// Corrections advance the draft while publication still points to the same single-size source.
export function additionSource(definition: CatalogProductTypeDefinition, pending: Saved, exact: CatalogFullPublicationV3,
  prior: PublicationDraftRecord) {
  const { product, items, nextCursor } = exact, { source } = product;
  if (pending.stage !== 'add' || pending.productId !== product.id || pending.draftId !== source.draftId
    || pending.revision <= source.revision || prior.draftId !== source.draftId || prior.revision !== source.revision
    || prior.commandKey !== source.commandKey || prior.fingerprint !== source.fingerprint || prior.status !== 'open'
    || product.lifecycleState !== 'active' || nextCursor || items.length !== 1) return false;
  const form = readProductForm(definition, prior);
  const primary = pending.skus[0]!, { facts, reference } = items[0]!;
  return form.ok && form.value.saved?.skus.length === 1
    && canonicalCatalogDraftJson(form.value.saved.skus[0]) === canonicalCatalogDraftJson(primary)
    && product.primarySkuId === primary.variantId && reference.skuId === primary.variantId
    && facts.id === primary.variantId && facts.code === primary.fields.sku && facts.lifecycleState === 'active'
    && facts.logisticsRef === primary.fields.logisticsRef;
}

export async function successorDraft(definition: CatalogProductTypeDefinition, record: PublicationDraftRecord,
  exact: CatalogFullPublicationV3, change: ProductChange | { kind: 'activate' }, executor: PgQueryExecutor, prior?: PublicationDraftRecord) {
  const form = readProductForm(definition, record);
  if (!form.ok) return form;
  const saved = form.value.saved;
  if (!saved || saved.status !== 'open' || record.payload.schemaVersion !== 4) return refused('catalog_revision_conflict');
  const { product, items } = exact;
  if (product.id !== saved.productId || product.source.draftId !== saved.draftId || product.source.revision !== saved.revision
    || product.primarySkuId !== saved.skus[0]!.variantId || items.length !== saved.skus.length
    || saved.skus.some(row => !items.some(({ facts }) => facts.id === row.variantId && facts.code === row.fields.sku
      && facts.logisticsRef === row.fields.logisticsRef))) return refused('head_conflict');
  if (change.kind !== 'activate' && items.some(row => row.facts.lifecycleState === 'draft'))
    return refused('catalog_lifecycle_state_conflict');
  const fields = saved.skus.map(row => row.fields);
  let sku = saved.fields.sku;
  if (change.kind === 'add') {
    if (fields.length !== 1 || items[0]!.facts.lifecycleState !== 'active') return refused('catalog_lifecycle_state_conflict');
    if (change.fields.size === fields[0]!.size) return refused('duplicate_combination', 'size');
    if (change.fields.sku === sku) return refused('duplicate_sku_code', 'sku');
    if (change.fields.gtin.padStart(14, '0') === fields[0]!.gtin.padStart(14, '0')) return refused('catalog_publication_v3_compile_identifier_conflict', 'gtin');
    if (change.fields.unit !== 'openlup:g') return refused('catalog_publication_integral_grams_required', 'unit');
    const added = await buildProduct(definition, form.value.type, change.fields, executor);
    if (!added.ok) return added;
    sku = change.fields.sku;
    fields.push(change.fields);
  } else if (change.kind === 'activate') {
    if (saved.stage !== 'release' && saved.stage !== 'add') return refused('catalog_revision_conflict');
  } else {
    sku = change.sku;
    const target = fields.find(row => row.sku === sku);
    const current = items.find(row => row.facts.code === sku)?.facts;
    const state = current?.lifecycleState;
    if (change.kind === 'subscribe' || change.kind === 'remove_recurring') {
      const bound = current?.memberships.some(row => row.offerVersion === recurringTemplateVersion && row.admitted);
      if (!current?.sellableStandalone || (change.kind === 'subscribe' ? current.sellableInSubscription : !bound))
        return refused('catalog_lifecycle_state_conflict');
    }
    if (!target || state !== (change.kind === 'restore' ? 'withdrawn' : 'active')) return refused('catalog_lifecycle_state_conflict');
    if (change.kind === 'withdraw' && !items.some(({ facts }) => facts.code !== sku && facts.lifecycleState === 'active'))
      return refused('catalog_lifecycle_last_active_child');
    if (change.kind === 'compensate' || change.kind === 'edit') {
      let mapping;
      if (change.kind === 'edit') mapping = change.logisticsRef;
      else {
        if (saved.stage !== 'edit' || saved.fields.sku !== sku || !prior || prior.draftId !== saved.draftId
          || prior.revision !== saved.sourceRevision) return refused('catalog_revision_conflict');
        const previous = readProductForm(definition, prior);
        if (!previous.ok) return previous;
        mapping = previous.value.saved?.skus.find(row => row.variantId === saved.variantId)?.fields.logisticsRef;
      }
      if (!mapping || mapping === target.logisticsRef) return refused('catalog_publication_v3_compile_change_noop', 'logisticsRef');
      target.logisticsRef = mapping;
    }
  }
  const digest = change.kind === 'withdraw' ? undefined : await digestStarterMedia(saved.fields.mediaRef);
  const original = record.payload.publication.evidence.media?.[0]?.revisionDigest;
  if (change.kind !== 'withdraw' && (!digest || original && digest !== original)) return refused('starter_catalogue_media_invalid', 'mediaRef');
  const value = buildStage(definition, fields, change.kind, sku, digest || undefined);
  return value ? { ok: true as const, value } : refused('starter_catalogue_declaration_required');
}

export async function buildProduct(definition: CatalogProductTypeDefinition, type: CatalogProductTypeRef,
  fields: ProductFields, executor: PgQueryExecutor) {
  if (definition.key !== type.key || definition.version !== type.version) return refused('starter_catalogue_declaration_required');
  if (fields.unit === 'openlup:g') {
    if (!isSeedGramSize(Number(fields.net))) return refused('catalog_publication_integral_grams_required', 'net');
    if (BigInt(fields.grams) < BigInt(fields.net)) return refused('catalog_publication_gross_below_net', 'grams');
  }
  const digest = await digestStarterMedia(fields.mediaRef);
  if (!digest) return refused(digest === null ? 'starter_catalogue_media_unavailable' : 'starter_catalogue_media_invalid', 'mediaRef');
  try {
    const payload = buildStage(definition, [fields], 'release', fields.sku, digest);
    if (!payload) return refused('starter_catalogue_declaration_required');
    try {
      const existing = await createPostgresCatalogSkuEnvelopeReadPort(executor).getSkuEnvelope({ kind: 'sku_code', skuCode: fields.sku });
      if (existing) return refused('duplicate_sku_code', 'sku');
    } catch (error) {
      if (!(error instanceof CatalogSkuAuthorityError && error.code === 'catalog_sku_authority_sku_absent'))
        return refused('starter_catalogue_read_unavailable', 'sku');
    }
    return { ok: true as const, value: payload };
  } catch (error) {
    if (error instanceof CatalogReleaseDraftError) return refused(error.code, error.path);
    throw error;
  }
}
