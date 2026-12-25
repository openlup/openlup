import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import { z } from 'zod';
import { demonstrationMarkerQuery, storeMarker, storeMarkerRefusal } from '../host/demonstration-marker.ts';
import type { StoreConfig } from '../shared/config.ts';

const mode = z.enum(['off', 'shadow', 'protect', 'auto_align']);
const effects = {
  off: 'Do not open new delivery protection.',
  shadow: 'Observe delays without blocking renewal.',
  protect: 'Block renewal for outstanding delivery without moving the date automatically.',
  auto_align: 'Block renewal for outstanding delivery and extend the next cycle after eligible arrival.',
};
const historyKey = 'starter_delivery_mode_changes';
const receipts = z.array(z.strictObject({
  from: mode, to: mode, at: z.string().datetime(),
})).max(50);

export function deliveryRequest(args: string[]) {
  const [action, target, revision] = args;
  const offset = action === 'preview' ? 2 : action === 'apply' ? 3 : 0;
  if (offset && !mode.safeParse(target).success) return;
  if (action === 'apply' && !revision?.match(/^[0-9a-f]{64}$/u)) return;
  if (args[offset] !== '--configuration' || !args[offset + 1] || args[offset + 1]!.startsWith('--') || args.length !== offset + 2) return;
  return { configuration: args[offset + 1]!, target: offset ? mode.parse(target) : undefined,
    revision: action === 'apply' ? revision : undefined };
}

type Request = NonNullable<ReturnType<typeof deliveryRequest>>;

/** Installer only. The history is a receipt, never an input to renewal or checkout. */
export async function configureDelivery(db: ClientBase, configs: StoreConfig[], request: Request) {
  const config = configs.find(item => item.id === request.configuration);
  if (!config) throw new Error('starter_configuration_unknown');
  const apply = request.revision !== undefined;
  await db.query(apply ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const marker = (await db.query(demonstrationMarkerQuery)).rows[0]?.marker;
    const refusal = storeMarkerRefusal(marker, config);
    if (refusal) throw refusal;
    const requiredBy = configs.filter(item => storeMarker(item) === marker && item.purchase.deliveryAlignment === 'auto_align')
      .map(item => item.id).sort();
    const control = await db.query(`SELECT mode, extract(epoch FROM updated_at)::text AS changed
      FROM public.subscription_delivery_alignment_control WHERE singleton ${apply ? 'FOR UPDATE' : ''}`);
    const current = mode.parse(control.rows[0]?.mode);
    const target = request.target ?? current;
    const enforcing = target === 'auto_align' || target === 'protect';
    const lockReadiness = apply && enforcing;
    if (lockReadiness) {
      // Exclude trigger changes until commit without blocking ordinary inserts.
      await db.query('LOCK TABLE public.subscription_cycles, public.fulfillment_shipments IN ROW EXCLUSIVE MODE NOWAIT');
    }
    const { rows: [readiness] } = await db.query(`SELECT
      EXISTS (SELECT FROM public.fulfillment_ports WHERE routable ${lockReadiness ? 'ORDER BY port_key LIMIT 1 FOR SHARE' : ''}) AS routable,
      to_regprocedure('public.subscription_delivery_alignment_admit_renewal(uuid,timestamptz,timestamptz)') IS NOT NULL
      AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.subscription_cycles'::regclass
        AND tgname='trg_subscription_delivery_alignment_guard_cycle_insert' AND tgenabled IN ('O','A')) AS admission,
      EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.fulfillment_shipments'::regclass
        AND tgname='trg_subscription_delivery_alignment_on_delivery' AND tgenabled IN ('O','A')) AS arrival,
      (SELECT count(*)::int FROM public.subscription_delivery_alignment_cases
        WHERE state IN ('protected','manual_review')) AS open_cases`);
    const stored = await db.query('SELECT value_text::jsonb AS changes FROM public.commerce_settings WHERE key=$1',[historyKey]);
    const history = receipts.parse(stored.rowCount ? stored.rows[0].changes : []);
    const blocked = requiredBy.length && target !== 'auto_align'
      ? 'This database serves a configuration requiring auto_align. Review purchase.deliveryAlignment first.'
      : enforcing && !(readiness.routable && readiness.admission && readiness.arrival)
        ? 'Restore a routable fulfillment port, renewal admission and delivery triggers, then preview again.'
        : null;
    const revision = createHash('sha256').update(JSON.stringify([marker, config.id, control.rows[0], target, requiredBy, readiness])).digest('hex');
    const info = { configuration: config.id, scope: 'database', requiredBy, effective: current, requested: target,
      effects, readiness, history, review: 'Check paid history and outstanding deliveries. Existing cases retain their captured mode.' };
    let result;
    if (apply && revision !== request.revision) {
      result = { ...info, kind: 'refused', fix: 'Preview this mode again and use its current revision.' };
    } else if (blocked && request.target) {
      result = { ...info, kind: 'refused', fix: blocked };
    } else if (!apply) {
      result = { ...info, kind: request.target ? 'preview' : 'current', blocked,
        revision: request.target ? revision : undefined,
        apply: request.target ? `./lifecycle delivery apply ${target} ${revision} --configuration ${config.id}` : undefined };
    } else if (current === target) {
      result = { ...info, kind: 'unchanged' };
    } else {
      await db.query('SELECT public.subscription_delivery_alignment_set_mode($1)',[target]);
      const updated = await db.query('SELECT public.subscription_delivery_alignment_get_mode() AS mode, clock_timestamp() AS at');
      if (updated.rows[0]?.mode !== target) throw new Error('delivery_mode_unverified');
      const changes = [{ from: current, to: target, at: new Date(updated.rows[0].at).toISOString() }, ...history].slice(0,50);
      await db.query(`INSERT INTO public.commerce_settings(key,value_text) VALUES ($1,$2)
        ON CONFLICT(key) DO UPDATE SET value_text=excluded.value_text,updated_at=now()`,[historyKey,JSON.stringify(changes)]);
      result = { ...info, kind: 'updated', effective: target, history: changes };
    }
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
