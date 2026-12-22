import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { allocateBundleTargetPrice } from '@openlup/core/pricing';
import { BundleCatalogReadError, BundleRpcError, createBundleAdminWriteStore, createPostgresBundleCatalogStore,
  type AdminBundleWritePort } from '@openlup/platform/catalog';
import type { PgGatewayClient } from '@openlup/platform/data';
import type { BundleCard } from '../shared/config.ts';
import type { BundleCommand } from '../shared/operator-catalogue-operation-schemas.ts';
import type { ActionContext } from './bindings.ts';
import { resolveBundleCards } from './bundle-cards.ts';
import { boxComponents } from './box-preview.ts';

const refused = (code: string) => ({ ok: false as const, code });
const group = z.object({ quantity: z.int().min(1).max(99), skus: z.array(z.string()) });
const fixedChoice = z.object({ kind: z.literal('choice'), version: z.literal(1),
  data: z.object({ editable: z.literal(true), pricing: z.literal('fixed'), groups: z.tuple([group]) }) });

// Use the same native port inside one transaction for constraint + cap replacement,
// and to let a failed checkout read roll back publication.
function transactionalWriter(db: PgGatewayClient) {
  return createBundleAdminWriteStore({
    from: table => db.from(table),
    rpc(name, args) {
      // As in the PostgreSQL adapter, pg would otherwise encode a JS array as a SQL array.
      return db.rpc(name, args.p_components ? { ...args, p_components: JSON.stringify(args.p_components) } : args);
    },
  });
}

async function apply(writer: AdminBundleWritePort, actor: string, request: BundleCommand, currency: string, key?: string) {
  const command = { code: request.bundleCode, ...(key ? { mode: 'commit' as const, idempotencyKey: key }
    : { mode: 'dry_run' as const }) };
  switch (request.action) {
    case 'create': return writer.upsertDraft(actor, { ...command,
      bundle: { code: command.code, title: request.title, fulfillmentMode: 'virtual' } });
    case 'clone': return writer.cloneDraft(actor, { ...command, sourceCode: command.code, code: request.newCode });
    case 'set_choice': {
      const groups = [{ skus: request.options.map(item => item.sku), quantity: request.quantity }];
      const components = request.options.map((option, sortOrder) => ({ ...option, sortOrder, isAddon: false }));
      const updated = await writer.updateDraft(actor, { ...command, ...(key && { idempotencyKey: key + ':constraint' }),
        updates: { compositionConstraint: { kind: 'choice', version: 1, data: { groups, pricing: 'fixed', editable: true } } } });
      if (updated.idempotent || updated.dryRun !== !key) throw new BundleRpcError('P0001', 'bundle_constraint_conflict');
      return writer.setComposition(actor, { ...command, components });
    }
    case 'set_target_price': return writer.setTargetPrice(actor, { ...command,
      price: { mode: 'any', targetPriceMinor: request.amountMinor, currency, amountKind: 'gross' } });
    case 'activate': case 'deactivate': case 'archive': case 'restore': return writer[request.action](actor, command);
    default: throw new BundleRpcError('P0001', 'bundle_choice_required');
  }
}

type Components = Awaited<ReturnType<typeof boxComponents>>['components'];

export function boxReady(components: Components, quantity: number, targetPriceMinor: number, card: BundleCard) {
  if (components.reduce((total, item) => total + Math.min(item.quantity, item.stock ?? 0), 0) < quantity) return false;
  return card.permittedPurchaseModes.every(mode => {
    const units = components.map(item => ({ sku: item.sku, quantity: item.quantity,
      unitPriceMinor: (mode === 'one_time' ? item.oneTimeMinor : item.subscriptionMinor) ?? 0 }));
    if (units.some(item => !item.unitPriceMinor)) return false;
    // The least expensive permitted basket is the upper bound for a fixed target.
    let remaining = quantity;
    const cheapest = units.sort((a, b) => a.unitPriceMinor - b.unitPriceMinor).flatMap(item => {
      const count = Math.min(remaining, item.quantity);
      remaining -= count;
      return count ? [{ ...item, quantity: count }] : [];
    });
    return !remaining && allocateBundleTargetPrice({ components: cheapest, targetPriceMinor }).ok;
  });
}

export async function reviewedBox(db: PgGatewayClient, context: ActionContext, request: BundleCommand, card: BundleCard) {
  const { config, actor: { operatorRef: actor, sessionToken } } = context;
  const { mode, confirmed: _confirmed, review, locale: _locale, ...intent } = request;
  const versions = card.nativeVersions;
  if (!actor || !sessionToken) return refused('operator_required');
  if (!versions?.includes(request.bundleCode) || (request.action === 'clone' && !versions.includes(request.newCode))
    || !mode || request.action === 'set_composition') return refused('bundle_review_required');
  const code = request.action === 'clone' ? request.newCode : request.bundleCode;
  const currency = config.market.currency;
  const writer = transactionalWriter(db);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`starter-box:${card.code}`]);
  const key = mode === 'commit' ? context.commandKey + ':' + createHash('sha256')
    .update(JSON.stringify([actor, intent, review])).digest('hex') : undefined;
  if (key) {
    // The existing event identifies a lost reply even after the reviewed facts changed.
    const { rows } = await db.query(`SELECT 1 FROM public.catalog_bundle_write_events
      WHERE principal_id=$1 AND bundle_code=$2 AND idempotency_key=$3`, [actor, code, key]);
    if (rows.length) return { ok: true as const, replayed: true, value: { code, dryRun: false, idempotent: true } };
  }
  const { rows: family } = await db.query(`SELECT b.id, b.code, b.status, b.updated_at::text AS revision,
    EXISTS (SELECT 1 FROM public.catalog_bundle_write_events e
      WHERE e.bundle_code=b.code AND e.action='bundle_activate') AS published
    FROM public.catalog_bundles b WHERE b.code=ANY($1::text[]) ORDER BY b.code FOR UPDATE`, [versions]);
  const member = family.find(row => row.code === request.bundleCode);
  if (request.action === 'create' ? member : !member) return refused('bundle_rule_conflict');
  if ((request.action === 'set_choice' || request.action === 'set_target_price')
    && (member?.status !== 'draft' || member.published)) return refused('bundle_clone_required');
  if (request.action === 'activate' && (member?.status !== 'draft' || family.some(row => row.status === 'active')))
    return refused('bundle_withdraw_first');
  const atTime = new Date().toISOString();
  const reading = createPostgresBundleCatalogStore(db, { priceAuthority: 'effective' });
  const detail = member && await reading.getBundle({ code: request.bundleCode, currency, regionCode: config.market.country, atTime });
  const current = fixedChoice.safeParse(detail?.compositionConstraint).data?.data.groups[0];
  const options = request.action === 'set_choice' ? request.options : detail?.components ?? [];
  const quantity = request.action === 'set_choice' ? request.quantity : current?.quantity ?? null;
  if (request.action === 'set_choice' && (request.quantity > config.offer.maxUnits || request.quantity < config.offer.minUnits
    || options.some(option => !config.offer.products.some(product => product.sku === option.sku
      && card.permittedPurchaseModes.every(mode => product.permittedPurchaseModes.includes(mode))))))
    return refused('starter_input_invalid');
  const targetPriceMinor = request.action === 'clone' ? null : request.action === 'set_target_price'
    ? request.amountMinor : detail?.resolvedTargetPrice?.targetPriceMinor ?? null;
  const facts = await boxComponents(db, config, options, atTime);
  const digest = createHmac('sha256', sessionToken)
    .update(JSON.stringify([actor, config.id, card, intent, family, detail, facts])).digest('hex');
  if (key && review !== digest) return refused('bundle_review_stale');
  if (request.action === 'activate' && (!quantity || !targetPriceMinor || detail?.resolvedTargetPrice?.mode !== 'any'
    || !boxReady(facts.components, quantity, targetPriceMinor, card))) return refused('bundle_not_ready');
  const value = await apply(writer, actor, request, currency, key);
  if (!key) return { ok: true as const, value: { ...value, review: digest, quantity, targetPriceMinor, components: facts.components } };
  if (request.action === 'activate') {
    const resolved = await resolveBundleCards(db, config, atTime);
    const live = resolved.offer.bundleOffers?.find(item => item.code === code);
    if (!live || !card.permittedPurchaseModes.every(mode => live.permittedPurchaseModes.includes(mode)))
      throw new BundleCatalogReadError('bundle_not_ready');
  }
  return { ok: true as const, value };
}
