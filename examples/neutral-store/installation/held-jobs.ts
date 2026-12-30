import { createPostgresCheckoutRecoveryWaves } from '@openlup/platform/commerce/server';
import { createPostgresGatewayTypeOverrides } from '@openlup/platform/data';
import { createNativeRenewalCodec, createPostgresRenewalStore } from '@openlup/platform/subscriptions';
import pg from 'pg';
import { jobsHoldKey, otherStores, otherStoreSubscriptions, readJobsHold, upkeepJobs, type JobsHold } from '../host/job-admission.ts';
import { subjects } from '../host/post-purchase-mail.ts';
import { sandboxRetryMethod } from '../host/renewal-review.ts';
import { postPendingSales } from '../host/tax-transactions.ts';
import { checkoutWavePolicy } from '../owned/acquisition-policy.ts';
import type { StoreConfig } from '../shared/config.ts';
import { jobsHeldGuidance, jobsReleaseGuidance } from '../shared/refusals.ts';
import { retryMaxAgeHours } from '../shared/renewal-config.ts';

/** The installer login of the local store. The runtime login can neither delete a setting nor open a previous database. */
export async function connectInstaller(database: string, address: pg.ClientConfig = { host: '/var/run/postgresql', user: 'starter_install', database }) {
  // The renewal reader compares times in microseconds, which the default of the driver cuts off.
  const client = new pg.Client({ ...address, types: createPostgresGatewayTypeOverrides(pg.TypeOverrides) });
  client.on('error', () => {});
  await client.connect();
  return client;
}

/** The pause of a held job. The release knows its own pauses by it. It has microseconds, because the pause options of the
 * job command write whole milliseconds, so no operator chooses it by chance. */
const forever = '9999-12-30T23:59:58.417233Z';
type Db = pg.ClientBase;
type Row = Record<string, unknown>;

/** What was there before a hold: the record as it was, and the pause of every job. It is plain JSON. */
export interface JobsHoldState { record: { value_minor: number | null; value_text: string | null; updated_at: string } | null;
  pauses: Record<string, string | null> }

/** One change of the hold at a time. The reminder functions refuse a stricter isolation, which a server can have as its default. */
async function change<T>(db: Db, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [jobsHoldKey]);
    const value = await work();
    await db.query('COMMIT');
    return value;
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
}
const write = (db: Db, { value_minor, value_text, updated_at }: NonNullable<JobsHoldState['record']>) => db.query(
  `INSERT INTO public.commerce_settings (key,value_minor,value_text,updated_at) VALUES ($1,$2,$3,$4)
   ON CONFLICT (key) DO UPDATE SET (value_minor,value_text,updated_at)=(EXCLUDED.value_minor,EXCLUDED.value_text,EXCLUDED.updated_at)`,
  [jobsHoldKey, value_minor, value_text, updated_at]);

/** Hold every recurring job of the store. It returns what was there before, for `putBackStoreJobs`. A second hold keeps
 * the older backup time and the pauses from before the first one, except those that an operator has changed since. */
export async function holdStoreJobs(db: Db, config: StoreConfig,
  { reason, backupAt, fenceWebhooks }: Pick<JobsHold, 'reason' | 'backupAt' | 'fenceWebhooks'>): Promise<JobsHoldState> {
  const since = new Date(backupAt).toISOString();
  return change(db, async () => {
    const { rows: [record = null] } = await db.query('SELECT value_minor,value_text,updated_at::text FROM public.commerce_settings WHERE key=$1', [jobsHoldKey]);
    const before = await readJobsHold(db);
    // A job that never ran has no row yet, and its first run would create one without a pause.
    if (before !== 'unreadable') await db.query(`INSERT INTO public.platform_job_controls (job_name,active_driver) SELECT unnest($1::text[]),'scheduler' ON CONFLICT DO NOTHING`,
      [[`subscription-renewal:${config.renewal.population}`, `subscription-care:${config.id}`, `starter-checkout:${config.id}`]]);
    // One reading serves the record and the undo. The rows stay locked, so that no pause which an operator sets meanwhile is lost.
    const jobs = (await db.query(`SELECT job_name AS name,paused_until::text AS until,paused_until IS NOT DISTINCT FROM $1::timestamptz AS held
      FROM public.platform_job_controls ORDER BY job_name FOR UPDATE`, [forever])).rows as { name: string; until: string | null; held: boolean }[];
    const pauses = Object.fromEntries(jobs.map(job => [job.name, job.until]));
    // The store is held already. A new record would lose the earlier pauses, which only the damaged one names.
    if (before === 'unreadable') return { record, pauses };
    const paused = Object.fromEntries(jobs.filter(job => !upkeepJobs.includes(job.name))
      .map(job => [job.name, job.held ? before?.paused[job.name] ?? null : job.until]));
    await db.query('UPDATE public.platform_job_controls SET paused_until=$1 WHERE job_name=ANY($2::text[])', [forever, Object.keys(paused)]);
    const fence = fenceWebhooks ?? (reason === 'transfer' || before?.fenceWebhooks || before?.reason === 'transfer' ? true : undefined);
    const hold: JobsHold = { backupAt: before && Date.parse(before.backupAt) < Date.parse(since) ? before.backupAt : since,
      heldAt: new Date().toISOString(), reason, paused, ...(fence ? { fenceWebhooks: true } : {}) };
    await write(db, { value_minor: null, value_text: JSON.stringify(hold), updated_at: hold.heldAt });
    return { record, pauses };
  });
}

/** Undo `holdStoreJobs`: a store that was held before stays held. A pause that an operator has set since the hold stays too. */
export async function putBackStoreJobs(db: Db, state: JobsHoldState): Promise<void> {
  await change(db, async () => {
    if (state.record) await write(db, state.record);
    else await db.query('DELETE FROM public.commerce_settings WHERE key=$1', [jobsHoldKey]);
    await db.query('UPDATE public.platform_job_controls SET paused_until=($1::jsonb->>job_name)::timestamptz WHERE paused_until=$2',
      [JSON.stringify(state.pauses), forever]);
  });
}

const iso = (time: string) => `to_char(${time} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
interface Subscription { id: string; customer: string; status: string; next: string | null; resumes: string | null; after: string | null; event: string | null; at: string | null }
interface Renewal { id: string; renewal: string; date: string; paid: boolean; pending: boolean; attempts: number; retried: boolean }

/** The facts of one database that decide who is charged next. */
async function readStore(db: Db) {
  const subscriptions = (await db.query(`SELECT s.id,c.email AS customer,s.status,${iso('s.next_cycle_at')} AS next,${iso('w.ends_at')} AS resumes,
      ${iso('greatest(s.next_cycle_at+(w.ends_at-w.starts_at),w.ends_at)')} AS after,v.event_type AS event,${iso('v.occurred_at')} AS at
    FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id LEFT JOIN LATERAL (SELECT p.starts_at,p.ends_at FROM public.subscription_pause_windows p
      WHERE p.subscription_id=s.id AND s.status='paused' AND public.subscription_pause_window_is_current(p) ORDER BY p.starts_at DESC LIMIT 1) w ON true
      LEFT JOIN LATERAL (SELECT e.event_type,e.occurred_at FROM public.subscription_events e WHERE e.subscription_id=s.id ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) v ON true
    ORDER BY c.email,s.id`)).rows as Subscription[];
  // `received` is a payment that the provider confirmed or that
  // needs a review: an event is stored before it is applied, so the renewal can still look declined.
  const renewals = (await db.query(`SELECT op.subscription_id AS id,op.identity_key AS renewal,${iso('op.scheduled_at')} AS date,
      op.state='succeeded' OR coalesce(r.state='recovered',false) OR coalesce(m.settled OR m.received,false) AS paid,
      op.state='attempt_prepared' OR coalesce(r.state='prepared',false) OR coalesce(m.received AND NOT m.settled,false) AS pending,
      (op.attempt_prepared_at IS NOT NULL)::int+coalesce(r.attempt_sequence,0) AS attempts,
      coalesce(r.state='waiting' AND (SELECT c.status='payment_pending' FROM public.subscription_cycles c WHERE c.id=r.cycle_id),false) AS retried
    FROM public.subscription_renewal_operations op LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id=op.id LEFT JOIN LATERAL (
      SELECT bool_or(i.status='settled') AS settled,bool_or(EXISTS (SELECT 1 FROM public.payment_provider_attempt_evidence e
          WHERE e.settlement_intent_id=i.id AND e.signature_verified AND e.event_type='payment.succeeded')
        OR EXISTS (SELECT 1 FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id
          AND public.payment_provider_capture_review_required(i.id,a.id))) AS received
      FROM public.commerce_settlement_intents i WHERE i.renewal_operation_id=op.id) m ON true ORDER BY op.scheduled_at,op.id`)).rows as Renewal[];
  const erased = (await db.query(`SELECT e.client_id AS customer,${iso('e.completed_at')} AS at FROM public.identity_privacy_erasures e
    WHERE e.client_id IS NOT NULL ORDER BY e.completed_at`)).rows as { customer: string; at: string }[];
  const customers = new Set((await db.query('SELECT id FROM public.clients')).rows.map(row => String(row.id)));
  return { subscriptions: new Map(subscriptions.map(row => [row.id, row])), renewals: new Map(renewals.map(row => [row.renewal, row])), customers, erased };
}
type Store = Awaited<ReturnType<typeof readStore>>;

/** What a previous database knows and this one does not. `stopsRelease` says why the next run would charge wrongly. */
function compareStores(here: Store, there: Store) {
  const side = ({ status, next, resumes, after }: Subscription) => ({ status, nextDate: next, ...(resumes ? { resumesAt: resumes, nextDateAfterPause: after } : {}) });
  const unknown = new Map<string, Renewal[]>();
  for (const renewal of there.renewals.values()) {
    const known = here.renewals.get(renewal.renewal);
    if ((renewal.paid || renewal.pending) && (!known || !known.paid && (renewal.paid || renewal.attempts > known.attempts)))
      unknown.set(renewal.id, [...unknown.get(renewal.id) ?? [], renewal]);
  }
  const subscriptions = [...there.subscriptions.values()].flatMap(theirs => {
    const ours = here.subscriptions.get(theirs.id), stopsRelease: string[] = [];
    // A pause with an end is over by itself, so the jobs charge that customer again too.
    const charges = ours && (ours.status === 'active' || ours.resumes !== null);
    // Right are only the same facts in both, or two active ones with a next date here that is not before the one there. A pause
    // moves the date when it ends, so two pauses that differ at all are not compared any further.
    const active = ours?.status === 'active' && theirs.status === 'active', same = ours && JSON.stringify(side(ours)) === JSON.stringify(side(theirs));
    const right = same || active && (ours.next ?? '') >= (theirs.next ?? '');
    if (charges && !right) stopsRelease.push(active ? `the next date there is ${theirs.next}`
      : `${theirs.status} there${theirs.resumes ? ` until ${theirs.resumes}` : ''}${ours.resumes ? `, paused here until ${ours.resumes}` : ''}`);
    const payments = unknown.get(theirs.id) ?? [];
    for (const { renewal, date, paid, pending } of payments) {
      const known = here.renewals.get(renewal);
      // A renewal that this store does not know: a settled payment has moved the date there, so the dates tell. One without a
      // result has moved nothing, so it always stops. A renewal that it knows: an attempt that waits for its result here can
      // still be declined and tried again, although this or a later attempt was paid there.
      if (charges && (known ? known.retried || !known.attempts || known.pending : pending || !right))
        stopsRelease.push(`the renewal of ${date} ${paid ? 'is paid' : 'was sent to the provider'} there${pending && !paid ? ', without a result' : ''}`);
    }
    if (same && !payments.length) return [];
    return [{ subscription: theirs.id, customer: theirs.customer, here: ours ? side(ours) : null, there: { ...side(theirs), lastEvent: theirs.event, lastEventAt: theirs.at },
      ...(payments.length ? { renewalsWithPaymentThere: payments.map(({ date, paid }) => ({ date, state: paid ? 'paid' : 'sent to the provider' })) } : {}), stopsRelease }];
  });
  const erased = new Set(here.erased.map(row => row.customer));
  // Nobody can erase a customer here whom this store never knew.
  return { subscriptions, erasures: there.erased.filter(row => here.customers.has(row.customer) && !erased.has(row.customer))
    .map(row => ({ ...row, stopsRelease: ['this customer was erased there. Repeat the erasure here'] })) };
}

/** Compare with every database that a restore put aside since the backup. */
async function compareWithPrevious(db: Db, hold: JobsHold, connect: typeof connectInstaller | null) {
  if (!connect) return [];
  const here = await readStore(db), compared: ({ database: string; unreadable: string } | { database: string } & ReturnType<typeof compareStores>)[] = [];
  const { rows } = await db.query(String.raw`SELECT datname AS name FROM pg_database WHERE datname ~ '^neutral_store_before_\d{8}_\d{6}$' ORDER BY datname`);
  for (const name of rows.map(row => String(row.name))) {
    // The name holds the time in UTC, in whole seconds.
    const time = name.slice(-15).replace(/(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)/u, '$1-$2-$3T$4:$5:$6.999Z');
    if (Date.parse(time) < Date.parse(hold.backupAt)) continue;
    let other: pg.Client | undefined;
    try {
      other = await connect(name);
      compared.push({ database: name, ...compareStores(here, await readStore(other)) });
    } catch { compared.push({ database: name, unreadable: 'This database could not be read. Run `./lifecycle up` once and repeat the command. If it still cannot be read, follow the guide for the release of held jobs.' }); }
    finally { await other?.end().catch(() => {}); }
  }
  return compared;
}

type RenewalAmount = { amountMinor: number | null; currency: string | null; withoutTax?: true };

/** The frozen amount of a declined renewal, read from its saved cycle snapshot without touching live pricing. */
function frozenAmount(snapshot: unknown): RenewalAmount {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return { amountMinor: null, currency: null };
  try {
    const { pricingSnapshot: price } = createNativeRenewalCodec().decode(snapshot as Record<string, unknown>);
    return { amountMinor: price.totalAmountMinor, currency: price.currency, ...(price.pricingMode === 'net_fixed' && price.taxAmountMinor === undefined ? { withoutTax: true } : {}) };
  } catch { return { amountMinor: null, currency: null }; }
}

/** The amount that the renewal job would freeze now. The job's own reader can write, so its transaction never commits. */
async function amountOf(db: Db, subscriptionId: string, scheduledAt: string): Promise<RenewalAmount> {
  await db.query('BEGIN');
  try {
    const { pricingSnapshot: price } = await createPostgresRenewalStore(db, createNativeRenewalCodec(), work => work(db)).buildCycleSnapshots({ subscriptionId, scheduledAt, scheduledInstant: Date.parse(scheduledAt) });
    return { amountMinor: price.totalAmountMinor, currency: price.currency, ...(price.pricingMode === 'net_fixed' && price.taxAmountMinor === undefined ? { withoutTax: true } : {}) };
  } catch { return { amountMinor: null, currency: null }; } finally { await db.query('ROLLBACK'); }
}

/** The renewal payments without a final result. The running store asks the provider about them, also while it is held.
 * `stopsRelease`: an answer can still come. Not every connection answers, so a payment that nobody could ask about stops for a day.
 * An `unconfirmed` one has tax on top and is never charged again, so it stops nothing. */
async function openPayments(db: Db, config: StoreConfig, hold: JobsHold) {
  const { rows } = await db.query(`SELECT d.subscription_id AS subscription,c.email AS customer,${iso('d.since')} AS "sentAt",${iso('d.asked')} AS "askedAt",d.answer,
      CASE WHEN d.asked>=$1::timestamptz AND d.answer<>'not_recorded' THEN d.answer NOT IN ('unreachable','unclear','unconfirmed') ELSE $1::timestamptz>now()-interval '1 day' END AS "stopsRelease",
      decision->>'reconcileReason' AS "reconcileReason",
      CASE WHEN decision->>'escalatedAt' IS NOT NULL THEN ${iso("(decision->>'escalatedAt')::timestamptz")} END AS "escalatedAt",
      decision->>'escalationReason' AS "escalationReason"
    FROM public.subscription_renewal_payments_due(now(),NULL,2147483647,'infinity') d JOIN public.subscriptions s ON s.id=d.subscription_id
      JOIN public.clients c ON c.id=s.client_id
      LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id=d.operation_id AND r.state='prepared'
      LEFT JOIN LATERAL public.subscription_retry_decision(r.id,now()) decision ON r.id IS NOT NULL
    WHERE d.phase='open'
    UNION ALL
    SELECT r.subscription_id AS subscription,c.email AS customer,${iso('r.updated_at')} AS "sentAt",NULL::text AS "askedAt",NULL::text AS answer,
      false AS "stopsRelease",
      decision->>'reconcileReason' AS "reconcileReason",
      CASE WHEN decision->>'escalatedAt' IS NOT NULL THEN ${iso("(decision->>'escalatedAt')::timestamptz")} END AS "escalatedAt",
      decision->>'escalationReason' AS "escalationReason"
    FROM public.subscription_retry_obligations r
    JOIN public.subscription_renewal_operations op ON op.id=r.renewal_operation_id AND op.cycle_snapshot->>'settlementChannelKey'='sandbox'
    JOIN public.commerce_settlement_intents i ON i.id=r.settlement_intent_id AND i.status NOT IN ('settled','cancelled')
    JOIN public.commerce_orders o ON o.id=r.order_id AND o.status NOT IN ('cancelled','expired')
    JOIN public.subscriptions s ON s.id=r.subscription_id
    JOIN public.clients c ON c.id=s.client_id
    CROSS JOIN LATERAL public.subscription_retry_decision(r.id,now()) decision
    WHERE r.state='prepared'
    ORDER BY 3,1`, [hold.heldAt]);
  const other = await otherStoreSubscriptions(db, config), own: Row[] = [];
  for (const { reconcileReason, escalatedAt, escalationReason, ...row } of rows) {
    if (await other?.(String(row.subscription))) continue;
    own.push({
      ...row,
      ...(reconcileReason ? { reconcileReason } : {}),
      ...(escalatedAt ? { escalatedAt } : {}),
      ...(escalationReason ? { escalationReason } : {}),
    });
  }
  return own;
}

/** `./lifecycle jobs`: everything that a person needs before the release. It changes nothing. */
export async function readHeldJobs(db: Db, config: StoreConfig, connect: typeof connectInstaller | null = connectInstaller) {
  const hold = await readJobsHold(db);
  if (!hold) return { held: false as const, observed: 'Nothing is held.' };
  if (hold === 'unreadable') return { held: true as const, ...jobsHeldGuidance(hold) };
  const list = async (text: string, values: unknown[] = []): Promise<Row[]> => (await db.query(text, values)).rows;
  // The same choice as the renewal job, and the declined renewals whose next attempt is due and eligible for automatic retry.
  // One that waits for the result of its payment is only read back. One that waits for stock is charged if the stock is back.
  const maxAgeHours = retryMaxAgeHours(config.renewal);
  const due = await list(`SELECT s.id AS subscription,c.email AS customer,${iso('coalesce(r.scheduled_at,s.next_cycle_at)')} AS date,
      r.id IS NOT NULL AS "retryOfDeclined",r.id IS NULL AND EXISTS (SELECT 1 FROM public.subscription_renewal_operations o
        WHERE o.subscription_id=s.id AND o.scheduled_at=s.next_cycle_at AND o.state='refused') AS "waitsForStock",EXISTS (SELECT 1 FROM public.subscription_reminder_ledger n JOIN public.transactional_delivery_receipts d
        ON d.idempotency_key='subscription-notice:reminder:'||n.id AND d.state='accepted'
        WHERE n.subscription_id=s.id AND n.reminder_kind='renewal_due_soon' AND n.renewal_at=coalesce(r.scheduled_at,s.next_cycle_at)) AS "noticeSent",
      r.cycle_snapshot AS "cycleSnapshot"
    FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
    LEFT JOIN LATERAL (
      SELECT r.id,r.scheduled_at,r.cycle_snapshot
      FROM public.subscription_retry_obligations r
      JOIN public.subscription_renewal_operations op ON op.id=r.renewal_operation_id
      JOIN public.subscription_cycles y ON y.id=r.cycle_id AND y.status='payment_pending'
      JOIN public.commerce_settlement_intents i ON i.id=r.settlement_intent_id AND i.status='failed'
      LEFT JOIN public.subscription_renewal_terms terms ON terms.subscription_id=s.id
        AND terms.settlement_channel_key=op.cycle_snapshot->>'settlementChannelKey'
      LEFT JOIN LATERAL public.subscription_method_health_read(s.id) method ON true
      LEFT JOIN LATERAL public.subscription_retry_decision(r.id,now()) decision ON true
      LEFT JOIN LATERAL public.commerce_checkout_payment_guidance_snapshot(r.order_id,i.id,NULL::uuid) history
        ON op.cycle_snapshot->>'settlementChannelKey'<>'sandbox'
      WHERE r.subscription_id=s.id AND r.state='waiting' AND r.next_retry_at<=now()
        AND coalesce(r.renewal_quarantined_until<=now(),true)
        AND coalesce(op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}','gross_fixed')<>'net_fixed'
        AND coalesce(r.cycle_snapshot#>>'{pricingSnapshot,pricingMode}','gross_fixed')<>'net_fixed'
        AND (CASE decision->>'route'
          WHEN 'retry' THEN r.failure_class IN ('soft_retryable','soft_retry_delayed') AND r.retry_attempt BETWEEN 1 AND 3
          WHEN 'authorized' THEN coalesce(r.failure_class,'') NOT IN ('sca_required','fix_and_retry_customer_action')
          ELSE false END)
        AND CASE
          WHEN op.cycle_snapshot->>'settlementChannelKey'='sandbox' THEN EXISTS (${sandboxRetryMethod('op')})
          ELSE r.next_retry_at>=now()-make_interval(hours=>$1::integer)
            AND (decision->>'route'='authorized'
              OR coalesce((public.payment_method_recovery_authority_read(r.method_recovery_authority_id)->>'retry_attempt')::integer=r.retry_attempt,false)
              OR NOT EXISTS (SELECT 1 FROM public.subscription_retry_receipts f
                WHERE f.obligation_id=r.id AND f.kind='failure' AND f.created_at>$2::timestamptz))
            AND coalesce(terms.authorization_ref=op.cycle_snapshot->>'authorizationRef'
              AND isfinite(terms.unattended_charge_authorized_at),false)
            AND public.subscription_method_has_recorded_ref(s.id)
            AND public.subscription_method_chargeable_unattended(s.id,now())
            AND method->>'provider_kind'=op.cycle_snapshot->>'settlementChannelKey'
            AND nullif(btrim(method->>'provider_method_ref'),'') IS NOT NULL
            AND history->>'historyComplete'='true' AND history->>'observedSuccess'='false'
            AND (SELECT count(*)>r.attempt_sequence AND coalesce(bool_and(coalesce(
                EXISTS (SELECT 1 FROM public.subscription_retry_receipts u
                  WHERE u.obligation_id=r.id AND u.kind='failure'
                    AND u.input->>'paymentIntentId'=i.id::text
                    AND u.input->>'reason'='provider_payment_unconfirmed'
                    AND u.input->>'paymentAttemptId'=a.id::text)
                OR (a.provider=op.cycle_snapshot->>'settlementChannelKey'
                  AND nullif(btrim(a.request_payload#>>'{providerAccount,accountRef}'),'') IS NOT NULL
                  AND a.request_payload#>>'{providerAccount,mode}' IN ('test','live')
                  AND (nullif(btrim(coalesce(a.provider_attempt_id,
                    CASE WHEN a.response_payload->>'providerDeclined'='true' THEN a.response_payload->>'providerAttemptId' END)),'') IS NOT NULL
                    OR nullif(btrim(a.request_payload->>'customerRef'),'') IS NOT NULL)),
                false)),false)
              FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id)
        END
    ) r ON true
    WHERE s.status='active' AND (r.id IS NOT NULL OR s.next_cycle_at<=now() AND NOT EXISTS (SELECT 1 FROM public.subscription_renewal_operations o
      WHERE o.subscription_id=s.id AND o.scheduled_at=s.next_cycle_at AND (o.state IN ('succeeded','attempt_prepared')
        OR o.state='refused' AND coalesce(o.terminal_reason,'') NOT IN ('inventory_unavailable','reservation_expired')))) ORDER BY 3,1`, [maxAgeHours, hold.backupAt]);
  const dueRenewals: (Row & RenewalAmount)[] = [];
  const other = await otherStoreSubscriptions(db, config);
  let ofOtherStore = 0;
  for (const { cycleSnapshot, ...row } of due) {
    if (await other?.(String(row.subscription))) ofOtherStore++;
    else if (config.renewal.enabled) {
      const amount = row.retryOfDeclined ? frozenAmount(cycleSnapshot) : await amountOf(db, String(row.subscription), String(row.date));
      dueRenewals.push({ ...row, ...amount });
    }
  }
  const totals: Record<string, number> = {};
  for (const { currency, amountMinor } of dueRenewals) if (currency) totals[currency] = (totals[currency] ?? 0) + amountMinor!;
  const openOrders = await list(`SELECT o.id AS "order",c.email AS customer,o.status,${iso('o.created_at')} AS "createdAt",o.total_amount_minor AS "amountMinor",
      o.currency_code AS currency,coalesce((SELECT jsonb_agg(DISTINCT coalesce(a.provider_attempt_id,a.provider_session_id)) FROM public.payment_provider_attempts a
        JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=o.id
          AND coalesce(a.provider_attempt_id,a.provider_session_id) IS NOT NULL),'[]') AS "providerReferences"
    FROM public.commerce_orders o LEFT JOIN public.clients c ON c.id=o.client_id WHERE o.created_at<=$1 AND (o.status='pending_payment'
      OR o.updated_at>$1 AND (o.paid_at IS NULL OR o.paid_at>$1)) ORDER BY o.created_at,o.id`, [hold.backupAt]);
  const mails = await list(`SELECT count(*)::int AS waiting FROM public.outbox_events WHERE status IN ('pending','failed','processing') AND event_type=ANY($1::text[])`,
    [['commerce.order.paid.email', 'commerce.order.cancelled', 'commerce.checkout.expired', 'commerce.payment.failed', ...Object.keys(subjects)]]);
  const tax = config.purchase.taxBasis === 'tax_exclusive' ? await postPendingSales(db as unknown as pg.Pool, async () => undefined, otherStores(config)) : undefined;
  const previous = await compareWithPrevious(db, hold, connect);
  const { backupAt, heldAt, reason, fenceWebhooks } = hold;
  return { held: true as const, backupAt, heldAt, reason, ...(fenceWebhooks ? { fenceWebhooks: true } : {}), ...jobsHeldGuidance(hold),
    release: { command: `./lifecycle jobs release ${heldAt}`, renewalsChargedAtOnce: dueRenewals.length, ...(ofOtherStore ? { dueRenewalsOfOtherStore: ofOtherStore } : {}), totalMinor: totals,
      ...(config.renewal.enabled ? {} : { renewalsAreOff: true }), renewalsWithoutSentNotice: dueRenewals.filter(row => !row.noticeSent).length,
      waitingMails: mails[0]!.waiting, waitingTaxPostings: tax ? tax.unposted.length + tax.uncorrected.length : 0 },
    dueRenewals, paymentsWithoutResult: await openPayments(db, config, hold), openOrdersAtBackup: openOrders,
    previousDatabases: previous.length ? previous : 'No source for changes after the backup.',
    note: 'These lists show only what the databases know. A renewal that was charged after the backup is not in them without a previous database.' };
}

/** `./lifecycle jobs release <heldAt>`. It releases in one transaction, so a failed step leaves the store held. */
export async function releaseStoreJobs(db: Db, config: StoreConfig, heldAt: string, connect: typeof connectInstaller | null = connectInstaller) {
  return change(db, async () => {
    const hold = await readJobsHold(db);
    if (!hold) return { released: false as const, observed: 'Nothing is held.' };
    if (hold === 'unreadable') return { released: false as const, kind: 'refused' as const, ...jobsHeldGuidance(hold) };
    if (hold.heldAt !== heldAt) return { released: false as const, kind: 'refused' as const, ...jobsReleaseGuidance.time(hold.heldAt) };
    // Nobody resumes or moves a subscription between the comparison and the release.
    await db.query('LOCK TABLE public.subscriptions IN SHARE ROW EXCLUSIVE MODE');
    const previous = await compareWithPrevious(db, hold, connect);
    const cases = previous.flatMap((other): { database: string; subscription?: string; customer?: string; stopsRelease?: string[]; unreadable?: string }[] => 'unreadable' in other ? [other]
      : [...other.subscriptions, ...other.erasures].filter(row => row.stopsRelease.length).map(row => ({ database: other.database, ...row })));
    if (cases.length)
      return { released: false as const, kind: 'refused' as const, ...jobsReleaseGuidance.differences(cases.length), cases };
    const payments = (await openPayments(db, config, hold)).filter(payment => payment.stopsRelease);
    if (payments.length) return { released: false as const, kind: 'refused' as const, ...jobsReleaseGuidance.payments(payments.length), payments };
    // The backup does not know why a payment was declined after it, nor whether the customer left since. Only the customer
    // allows the next charge of such a renewal, with the link in the mail. The mark is for this one charge.
    await db.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
      SELECT d.subscription_id,'subscription.renewal_payment_held','renewal-payment-held:'||d.operation_id||':'||coalesce((SELECT attempt_sequence FROM public.subscription_retry_obligations WHERE renewal_operation_id=d.operation_id),0),jsonb_build_object('renewalOperationId',d.operation_id,'backupAt',$1::text),now()
      FROM public.subscription_renewal_payments_due(now(),NULL,2147483647,'infinity') d WHERE d.phase='open' OR d.phase='refused' AND EXISTS (SELECT FROM public.subscription_retry_receipts f
        JOIN public.subscription_retry_obligations r ON r.id=f.obligation_id WHERE r.renewal_operation_id=d.operation_id AND f.kind='failure' AND f.created_at>$1::timestamptz)
      ON CONFLICT DO NOTHING`, [hold.backupAt]);
    // An order that is open here can be paid already, so no reminder that is due now goes out. An order never gets the same
    // reminder twice, so a discarded one does not come back. One call reads the 1,000 oldest open orders of a day, and the
    // orders from before the backup are the oldest. A second call would read the same ones.
    const profiles = await db.query(`SELECT DISTINCT metadata->>'deliveryProfile' AS profile FROM public.outbox_events
      WHERE event_type='commerce.checkout_recovery' AND metadata->>'source'='checkout_recovery_waves' AND metadata->>'deliveryProfile' IS NOT NULL`);
    for (const profile of new Set([checkoutWavePolicy.profile, ...profiles.rows.map(row => String(row.profile))]))
      await createPostgresCheckoutRecoveryWaves(db, { ...checkoutWavePolicy, profile }).enqueue(1000, new Date().toISOString());
    const discarded = await db.query(`UPDATE public.outbox_events SET status='discarded',error='starter_jobs_released',
        metadata=metadata||jsonb_build_object('discardReason','starter_jobs_released','discardedAt',now())
      WHERE event_type='commerce.checkout_recovery' AND metadata->>'source'='checkout_recovery_waves' AND status IN ('pending','failed','processing')`);
    await db.query('UPDATE public.platform_job_controls SET paused_until=($1::jsonb->>job_name)::timestamptz WHERE paused_until=$2',
      [JSON.stringify(hold.paused), forever]);
    await db.query('DELETE FROM public.commerce_settings WHERE key=$1', [jobsHoldKey]);
    return { released: true as const, discardedReminders: discarded.rowCount,
      observed: `The recurring jobs run again. ${previous.length ? `Compared with ${previous.map(other => other.database).join(', ')}.` : 'No source for changes after the backup, so nothing was compared.'}` };
  });
}
