import type { OutboxDispatchRunResult, OutboxStore } from '@openlup/outbox';
import type { Pool } from 'pg';
import { z } from 'zod';
import { configurations } from '../owned/store.config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { jobsHeldGuidance } from '../shared/refusals.ts';
import { demonstrationMarker, storeMarker } from './demonstration-marker.ts';

type Reader = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** `upkeep` keeps the shop ready and reaches no buyer, so a hold leaves it out. */
export type StoreWork = 'recurring' | 'upkeep';
export type StoreJobAdmission = { admitted: true }
  | { admitted: false; code: string; observed: string; fix: string };

const stockSource = (id: string) => `starter-demo:${id}`;

/** The other demos of the owned registry. Only demos share the marker of a database. A renamed or removed one stays with this store. */
export function otherStores(config: StoreConfig): string[] {
  return storeMarker(config) === demonstrationMarker
    ? Object.keys(configurations).filter(id => id !== config.id).map(stockSource) : [];
}

const admittedBy = (order: string) => `${order}.metadata#>>'{catalogAdmissionSubmit,ownerNamespace}'`;

/** One question. A database that another demo never used needs no other. Its stock can be gone while its sales stay. */
async function usedBy(db: Reader, others: readonly string[]): Promise<boolean> {
  return others.length > 0 && (await db.query(
    `SELECT EXISTS (SELECT 1 FROM public.fulfillment_stock_current WHERE source_key=ANY($1::text[]))
      OR EXISTS (SELECT 1 FROM public.subscription_renewal_terms WHERE stock_source_key=ANY($1::text[]))
      OR EXISTS (SELECT 1 FROM public.fulfillment_inventory_reservations WHERE source_key=ANY($1::text[]))
      OR EXISTS (SELECT 1 FROM public.commerce_orders WHERE ${admittedBy('commerce_orders')}=ANY($1::text[])) AS used`, [others])).rows[0]?.used === true;
}

/** Another demo that was installed in this database, when this one never was. */
export async function otherInstalledStore(db: Reader, config: StoreConfig): Promise<string | undefined> {
  const others = otherStores(config);
  if (!others.length) return;
  // Its stock can be gone while its sales stay. A table can be missing before the migrations.
  const traces = Object.entries({ fulfillment_stock_current: 'source_key', subscription_renewal_terms: 'stock_source_key',
    fulfillment_inventory_reservations: 'source_key', commerce_orders: admittedBy('commerce_orders') });
  const present = (await db.query('SELECT name FROM unnest($1::text[]) name WHERE to_regclass(\'public.\'||name) IS NOT NULL', [traces.map(([name]) => name)])).rows.map(row => row.name);
  const read = traces.filter(([name]) => present.includes(name)).map(([name, source]) => `SELECT ${source} AS source_key FROM public.${name} WHERE ${source}=ANY($1::text[])`);
  if (!read.length) return;
  const { rows } = await db.query(`${read.join(' UNION ')} ORDER BY 1`, [[stockSource(config.id), ...others]]);
  const found = rows.map(row => String(row.source_key));
  return found.length && !found.includes(stockSource(config.id)) ? found[0]!.slice(stockSource('').length) : undefined;
}

const purchaseOwner = (order: string) => `coalesce(${admittedBy(order)},
  (SELECT min(f.source_key) FROM public.fulfillment_inventory_reservations f WHERE f.purchase_order_id=${order}.id))`;
/** SQL for the stock source of the store that sold a subscription. Before its renewal terms exist, its first order names the store. */
const subscriptionOwner = (id: string) => `coalesce(
  (SELECT t.stock_source_key FROM public.subscription_renewal_terms t WHERE t.subscription_id=${id}),
  (SELECT ${purchaseOwner('bought')} FROM public.commerce_orders bought WHERE bought.id=coalesce(
    (SELECT a.order_id FROM public.subscription_activations a WHERE a.subscription_id=${id} LIMIT 1),
    (SELECT g.order_id FROM public.subscription_purchase_group_links(NULL,${id}) g LIMIT 1))))`;
/** SQL for the stock source of the store that owns an order. A renewal order belongs to the store of its subscription. */
export const orderOwner = (order: string) => `coalesce(
  (SELECT ${subscriptionOwner('op.subscription_id')} FROM public.subscription_renewal_operations op WHERE op.id=${order}.renewal_operation_id),
  ${purchaseOwner(order)})`;

/** What the restore writes. `paused` holds the time until which each job was paused before. */
export interface JobsHold { backupAt: string; heldAt: string; reason: 'restored' | 'replaced' | 'transfer'; paused: Record<string, string | null>; fenceWebhooks?: boolean | undefined }
export const jobsHoldKey = 'starter_jobs_hold';
/** They act on no buyer, so a hold leaves them out. */
export const upkeepJobs = ['promotion-claim-sweep', 'platform-watchdog'];
const holdRecord: z.ZodType<JobsHold> = z.object({ backupAt: z.iso.datetime(), heldAt: z.iso.datetime(), reason: z.enum(['restored', 'replaced', 'transfer']),
  // PostgreSQL would read a word such as `now` as a time, and the release would end the pause.
  paused: z.record(z.string(), z.string().refine(until => until === 'infinity' || Number.isFinite(Date.parse(until))).nullable()),
  fenceWebhooks: z.boolean().optional() });

export async function readJobsHold(db: Reader): Promise<JobsHold | 'unreadable' | undefined> {
  const { rows: [row] } = await db.query('SELECT value_text FROM public.commerce_settings WHERE key=$1', [jobsHoldKey]);
  if (!row) return undefined;
  try { return holdRecord.parse(JSON.parse(String(row.value_text))); } catch { return 'unreadable'; }
}

/** Every recurring job asks this before it acts. After a restore none runs until the operator has released them. Pass a
 * refusal on as it is, and never decide by its code. A repair that an operator starts does not ask. */
export async function admitStoreJobs(db: Reader, work: StoreWork): Promise<StoreJobAdmission> {
  if (work === 'upkeep') return { admitted: true };
  // An answer that does not come is no permission.
  const hold = await readJobsHold(db).catch(() => 'unreadable' as const);
  return hold ? { admitted: false, ...jobsHeldGuidance(hold) } : { admitted: true };
}

/** Provider webhooks are fenced during transfer/recovery holds and fail closed when hold state is unreadable. */
export async function admitStoreWebhook(db: Reader): Promise<StoreJobAdmission> {
  const hold = await readJobsHold(db).catch(() => 'unreadable' as const);
  if (!hold) return { admitted: true };
  if (hold === 'unreadable' || hold.fenceWebhooks === true || hold.reason === 'transfer') {
    return { admitted: false, ...jobsHeldGuidance(hold) };
  }
  return { admitted: true };
}

/** The result of a job that did not start. */
export const refusedJob = ({ code, observed, fix }: Extract<StoreJobAdmission, { admitted: false }>) =>
  ({ kind: 'refused' as const, code, observed, fix });

/** The mail result of a job that did not start: nothing was claimed. */
export const refusedMail = (reason: string): OutboxDispatchRunResult => ({ ok: true, skipped: true, reason, checked: 0, updated: 0, failures: 0,
  claimed: 0, processed: 0, retried: 0, snoozed: 0, discarded: 0, released: 0, duplicateInRun: 0, leaseLost: 0, batches: 0, runMs: 0,
  byEventType: {}, discardedEventIds: [] });

/** Tells whether another demo sold a subscription. Without another demo in the database there is nothing to ask. */
export async function otherStoreSubscriptions(db: Reader, config: StoreConfig) {
  const others = otherStores(config);
  if (!await usedBy(db, others)) return undefined;
  return async (subscriptionId: string) => (await db.query(
    `SELECT ${subscriptionOwner('$1::uuid')}=ANY($2::text[]) AS other`, [subscriptionId, others])).rows[0]?.other === true;
}

/** The order mail of another demo. The mail about a return names the return, so its order comes from there. */
const foreignMail = `FROM public.outbox_events e
  LEFT JOIN public.commerce_return_requests r ON e.aggregate_type='commerce_return' AND r.id=e.aggregate_id
  JOIN public.commerce_orders o ON o.id=CASE e.aggregate_type WHEN 'commerce_order' THEN e.aggregate_id ELSE r.order_id END
  WHERE ${orderOwner('o')}=ANY($2::text[])`;

/**
 * Leave the order mail of another demo out of the claim. The claim skips locked rows, so they are locked while it runs,
 * also those that are not due yet. Their state, their attempts and their time stay as they are, and their own store can
 * claim them right after.
 */
export function ownOrderMail(pool: Pool, store: OutboxStore, config: StoreConfig): OutboxStore {
  const others = otherStores(config);
  if (!others.length) return store;
  return { ...store, async claimBatch(input) {
    if (!await usedBy(pool, others)) return store.claimBatch(input);
    // The claim needs a second connection while this one holds the locks.
    if (pool.options.max === 1) throw new Error('starter_mail_pool_too_small');
    const db = await pool.connect();
    let broken: Error | undefined, rows: Awaited<ReturnType<OutboxStore['claimBatch']>>;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // One such claim at a time, because a row that another one holds could be free again before the claim below. This one
      // does not wait: it would hold a connection that the other one can need. The next pass claims the mail.
      if ((await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('starter-order-mail',0)) AS free")).rows[0]?.free !== true) return [];
      await db.query(`SELECT e.id ${foreignMail} AND e.event_type=ANY($1::text[]) AND e.status IN ('pending','failed','processing')
        ORDER BY e.id FOR UPDATE OF e`, [input.eventTypes, others]);
      rows = await store.claimBatch(input);
      if (!rows.length) return rows;
      // One can be written between the lock and the claim. Give it back unsent, with its attempt, before the next such claim.
      const giveBack = (back: typeof rows) => store.releaseUnprocessed(back.map(row => ({ eventId: row.id, claimToken: String(row.metadata.claimToken) })), 0);
      let late: Set<string>;
      try {
        late = new Set((await db.query(`SELECT e.id ${foreignMail} AND e.id=ANY($1::uuid[])`, [rows.map(row => row.id), others])).rows.map(row => String(row.id)));
      } catch (error) {
        await giveBack(rows);
        throw error;
      }
      if (late.size) await giveBack(rows.filter(row => late.has(row.id)));
      return rows.filter(row => !late.has(row.id));
    } finally {
      await db.query('ROLLBACK').catch((error: Error) => { broken = error; });
      db.release(broken);
    }
  } };
}
