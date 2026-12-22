import { buildCatalogReleaseDraftV3, canonicalCatalogDraftJson, CatalogReleaseDraftError, CatalogSkuAuthorityError,
  createPostgresCatalogSkuEnvelopeReadPort, type CatalogDraftPayloadV4, type CatalogProductTypeDefinition,
  type CatalogProductTypeRef, type PublicationDraftRecord } from '@openlup/platform/catalog';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { market } from '../owned/market.config.ts';
import { productFields, type ProductFields, type ProductForm } from '../shared/operator-catalogue-operation-schemas.ts';
import { digestStarterMedia } from './catalogue-media.ts';

const refused = (code: string, path?: string) =>
  ({ ok: false as const, code, ...(path ? { issues: [{ code, path }] } : {}) });

function declaration({ key, version, dimensions, units, netContentUnits }: CatalogProductTypeDefinition) {
  const size = dimensions.find(row => row.key === 'size');
  const choices = units.filter(row => row.integral && netContentUnits.includes(row.code));
  if (size?.kind !== 'choice' || !size.values.length || !choices.length) return;
  return { type: { key, version }, sizes: size.values, units: choices.map(row => row.code) };
}

function buildStage(definition: CatalogProductTypeDefinition, fields: ProductFields, revisionDigest: string, activate = false) {
  const { slug, sku: code, issuer, gtin, size, logisticsRef, grams, name, variant, mediaRef, taxClass } = fields;
  const unit = definition.units.find(row => row.code === fields.unit && row.integral);
  const form = declaration(definition);
  if (!form || !unit || !form.units.includes(unit.code) || !form.sizes.includes(size)
    || [name, variant].some(copy => Object.keys(copy).length !== market.locales.length || market.locales.some(key => !copy[key]))) return;
  const title = name[market.defaultLocale]!;
  const { release, activation } = buildCatalogReleaseDraftV3({ namespace: 'starter', type: form.type, slug, name: title,
    presentation: { title, shortName: name, mediaRef }, document: { variantName: variant },
    skus: [{ code, logisticsRef, title: variant[market.defaultLocale]!,
      options: { size: { kind: 'choice', value: size } }, attributes: { size },
      netContent: { dimension: unit.dimension, unit: unit.code, unscaled: fields.net, scale: 0 },
      grossMass: { dimension: 'mass', unit: 'openlup:g', unscaled: grams, scale: 0 },
      identifiers: [{ scheme: 'gs1:gtin', issuer, value: gtin, packagingLevel: 'unit' }],
      sell: { oneTime: true, subscription: false } }] });
  const payload: CatalogDraftPayloadV4 = { ...(activate ? activation : release).payload, schemaVersion: 4 };
  payload.product.taxClass = taxClass;
  if (activate) {
    payload.publication.operations = payload.publication.operations.map(op => op.op === 'set_product_status'
      ? { op: 'set_product_lifecycle', productSlug: slug, expectedState: 'draft', state: 'active',
        children: [] }
      : op.op === 'set_sku_status' ? { op: 'set_sku_lifecycle', skuCode: code, expectedState: 'draft', state: 'active' } : op);
  } else {
    payload.skus[0]!.logisticsRef = logisticsRef;
    payload.publication.operations.push({ op: 'set_sku_metadata', skuCode: code, logisticsRef });
  }
  payload.publication.evidence.media = [{ skuCode: code, mediaRef, assetRefs: [], revisionDigest }];
  return payload;
}

export function readProductForm(definition: CatalogProductTypeDefinition, record?: PublicationDraftRecord) {
  const form = declaration(definition);
  if (!form) return refused('starter_catalogue_declaration_required');
  let saved: ProductForm['saved'] = null;
  if (record) {
    const { payload, draftId, revision, status } = record;
    const advanced = refused('starter_catalogue_advanced_draft');
    if (payload.schemaVersion !== 4) return advanced;
    const { product, skus, publication } = payload, sku = skus[0], identifier = sku?.identifiers?.[0];
    const { presentation, document } = product.sharedContent;
    const fields = productFields.safeParse({ slug: product.slug, sku: sku?.code, gtin: identifier?.value, issuer: identifier?.issuer,
      name: presentation.shortName, variant: document?.variantName, mediaRef: presentation.mediaRef,
      taxClass: product.taxClass, logisticsRef: sku?.logisticsRef, size: sku?.options.size?.value,
      net: sku?.netContent?.unscaled, unit: sku?.netContent?.unit, grams: sku?.grossMass?.unscaled }).data;
    const digest = publication.evidence.media?.[0]?.revisionDigest;
    if (!fields || !digest) return advanced;
    // Never rebuild an advanced draft from a partial projection.
    try {
      const rebuilt = buildStage(definition, fields, digest, product.sharedContent.catalogAction === 'revise');
      if (!rebuilt || canonicalCatalogDraftJson(payload) !== canonicalCatalogDraftJson(rebuilt)) return advanced;
    } catch { return advanced; }
    saved = { draftId, revision, status, fields, productId: product.id, variantId: sku!.id,
      stage: product.sharedContent.catalogAction === 'revise' ? 'activate' : 'release' };
  }
  return { ok: true as const, value: { ...form, saved } };
}

export async function activationDraft(definition: CatalogProductTypeDefinition, record: PublicationDraftRecord) {
  const form = readProductForm(definition, record);
  if (!form.ok) return form;
  const saved = form.value.saved;
  if (!saved || saved.stage !== 'release' || saved.status !== 'open') return refused('catalog_revision_conflict');
  const digest = await digestStarterMedia(saved.fields.mediaRef);
  if (!digest || record.payload.schemaVersion !== 4 || digest !== record.payload.publication.evidence.media?.[0]?.revisionDigest)
    return refused('starter_catalogue_media_invalid', 'mediaRef');
  const value = buildStage(definition, saved.fields, digest, true);
  return value ? { ok: true as const, value } : refused('starter_catalogue_declaration_required');
}

export async function buildProduct(definition: CatalogProductTypeDefinition, type: CatalogProductTypeRef,
  fields: ProductFields, executor: PgQueryExecutor) {
  if (definition.key !== type.key || definition.version !== type.version) return refused('starter_catalogue_declaration_required');
  const digest = await digestStarterMedia(fields.mediaRef);
  if (!digest) return refused(digest === null ? 'starter_catalogue_media_unavailable' : 'starter_catalogue_media_invalid', 'mediaRef');
  try {
    const payload = buildStage(definition, fields, digest);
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
