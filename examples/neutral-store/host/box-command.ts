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
import { boxComponents, boxTargets, sharedTarget } from './box-preview.ts';

const refused = (code: string) => ({ ok: false as const, code });
const group = z.object({ quantity: z.int().min(1).max(99), skus: z.array(z.string()) });
const fixedChoice = z.object({ kind: z.literal('choice'), version: z.literal(1),
  data: z.object({ editable: z.literal(true), pricing: z.literal('fixed'), groups: z.tuple([group]) }) });

// Use the same native port inside one transaction for constraint + cap replacement,
// and to let a failed checkout read roll back publication.
function transactionalWriter(db: PgGatewayClient, fingerprint?: string) {
  return createBundleAdminWriteStore({
    from: table => db.from(table),
    rpc(name, args) {
      // As in the PostgreSQL adapter, pg would otherwise encode a JS array as a SQL array.
      return db.rpc(name, { ...args, ...(args.p_components ? { p_components: JSON.stringify(args.p_components) } : {}),
        ...(fingerprint && { p_request_id: fingerprint }) });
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
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`starter-box:${card.code}`]);
  // Raw HTTP keys exclude colons. Keep legacy writes in their original namespace.
  const key = mode === 'commit' ? `starter-box:${context.commandKey}` : undefined;
  const fingerprint = key && createHash('sha256').update(JSON.stringify([actor, config.id, intent, review])).digest('hex');
  if (key) {
    // The native key is global across routines and versions. Bind it to the
    // reviewed request before checking facts that may have changed since commit.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`starter-box-command:${key}`]);
    const { rows: [prior] } = await db.query(`SELECT after_state->>'requestId' AS fingerprint
      FROM public.catalog_bundle_write_events WHERE idempotency_key=$1`, [key]);
    if (prior) return prior.fingerprint === fingerprint
      ? { ok: true as const, replayed: true, value: { code, dryRun: false, idempotent: true } }
      : refused('starter_command_conflict');
  }
  const { rows: family } = await db.query(`SELECT b.id, b.code, b.status, b.updated_at::text AS revision,
    EXISTS (SELECT 1 FROM public.catalog_bundle_write_events e
      WHERE e.bundle_code=b.code AND e.action='bundle_activate') AS published
    FROM public.catalog_bundles b WHERE b.code=ANY($1::text[]) ORDER BY b.code FOR UPDATE`, [versions]);
  const member = family.find(row => row.code === request.bundleCode);
  if (request.action === 'create' ? member : !member) return refused('bundle_rule_conflict');
  if ((request.action === 'set_choice' || request.action === 'set_target_price')
    && (member?.status !== 'draft' || member.published)) return refused('bundle_clone_required');
  if (request.action === 'activate') {
    if (member?.status === 'archived') return refused('bundle_restore_first');
    if (member?.status === 'active') return refused('bundle_already_active');
    if (family.some(row => row.status === 'active')) return refused('bundle_withdraw_first');
  }
  // Use the price writer's clock after the locks, preserving sub-millisecond windows.
  const { rows: [instant] } = await db.query(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of`);
  if (typeof instant?.as_of !== 'string') throw new BundleCatalogReadError('bundle_not_ready');
  const atTime = instant.as_of;
  // Structural detail includes raw prices even when no sale can be resolved.
  // Withdrawal, archival and cloning must remain possible in that state.
  const detail = member && await createPostgresBundleCatalogStore(db).getBundle({ code: request.bundleCode, currency, atTime });
  const current = fixedChoice.safeParse(detail?.compositionConstraint).data?.data.groups[0];
  const options = request.action === 'set_choice' ? request.options : detail?.components ?? [];
  const quantity = request.action === 'set_choice' ? request.quantity : current?.quantity ?? null;
  if (request.action === 'set_choice' && (request.quantity > config.offer.maxUnits || request.quantity < config.offer.minUnits
    || options.some(option => !config.offer.products.some(product => product.sku === option.sku
      && card.permittedPurchaseModes.every(mode => product.permittedPurchaseModes.includes(mode))))))
    return refused('starter_input_invalid');
  const facts = await boxComponents(db, config, options, atTime);
  const targets = member ? await boxTargets(db, [member.id], facts.list, atTime) : [];
  const target = sharedTarget(targets, member?.id, card);
  const targetPriceMinor = request.action === 'clone' ? null : request.action === 'set_target_price'
    ? request.amountMinor : target?.target_price_minor ?? null;
  const digest = createHmac('sha256', sessionToken)
    .update(JSON.stringify([actor, config.id, card, intent, family, detail, facts, targets])).digest('hex');
  if (key && review !== digest) return refused('bundle_review_stale');
  if (request.action === 'set_target_price' && !facts.list) return refused('bundle_price_list_required');
  if (request.action === 'set_target_price' && targets.some(row => row.mode !== 'any' && card.permittedPurchaseModes.includes(row.mode)))
    return refused('bundle_not_ready');
  if (request.action === 'activate' && (!quantity || !targetPriceMinor || !target
    || !boxReady(facts.components, quantity, targetPriceMinor, card))) return refused('bundle_not_ready');
  const value = await apply(transactionalWriter(db, fingerprint), actor, request, currency, key);
  if (!key) return { ok: true as const, value: { ...value, review: digest, quantity, targetPriceMinor, components: facts.components } };
  if (value.idempotent) throw new BundleRpcError('P0001', 'bundle_command_conflict');
  if (request.action === 'set_target_price') {
    // The RPC selects by currency and omits the list from its receipt. Check this transaction's
    // new row, since an older target on the reviewed list may already have the same amount.
    const { rows } = await db.query(`SELECT price_list_id FROM public.catalog_bundle_prices
      WHERE bundle_id=$1 AND active AND mode='any' AND amount_kind='gross' AND target_price_minor=$2
        AND xmin=pg_current_xact_id()::xid`, [member?.id, request.amountMinor]);
    if (rows.length !== 1 || rows[0]?.price_list_id !== facts.list) throw new BundleCatalogReadError('bundle_not_ready');
  }
  if (request.action === 'activate') {
    const resolved = await resolveBundleCards(db, config, atTime, undefined, target);
    const live = resolved.offer.bundleOffers?.find(item => item.code === code);
    if (!live || !card.permittedPurchaseModes.every(mode => live.permittedPurchaseModes.includes(mode)))
      throw new BundleCatalogReadError('bundle_not_ready');
  }
  return { ok: true as const, value };
}
