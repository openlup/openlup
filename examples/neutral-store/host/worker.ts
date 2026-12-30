import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getSystemErrorMap } from 'node:util';
import pg from 'pg';
import type { InvoiceFacts, InvoiceLine } from '@openlup/platform/invoicing/contracts';
import type { StoreConfig } from '../shared/config.ts';
import { starterDiagnostic, starterDiagnosticCode } from '../shared/refusals.ts';
import { workerLock, type WorkerStart } from './background-work.ts';
import { createPrivateCapture } from './private-capture.ts';

/** `run` is one pass of an existing command. It returns the result of that command. */
export interface WorkerJob {
  name: string; everySeconds: number; run(): Promise<object>;
  /** A pass that runs longer than this is named once. Nothing stops it. */
  stuckAfterSeconds: number;
  /** Read after each pass: the renewals without a final payment result. */
  unconfirmed?(): Promise<number>;
}

/** The line of one pass. `ended` says only that the pass ended, `failed` that it threw or that the command reported
 * a failure as a whole. The code of a result is a fixed word of the command or of
 * the job ledger. The text of an error can be private, so only the code that the starter gave the error is shown, without
 * the configuration text that can follow it. */
async function pass({ name: job, run, unconfirmed: count }: WorkerJob): Promise<string> {
  const open = async () => count && { unconfirmed: await count().catch(() => 'unknown') || undefined };
  try {
    const result: { kind?: unknown; code?: unknown; enqueued?: { reason?: unknown } } = await run();
    const code = result.kind === 'refused' ? result.code : result.enqueued?.reason;
    return JSON.stringify({ job, state: 'ended', code, ...await open() });
  } catch (error) {
    return JSON.stringify({ job, state: 'failed', code: starterDiagnosticCode(error)?.split(':')[0] ?? 'starter_worker_job_failed', ...await open() });
  }
}

async function waitUntil(at: number, signal: AbortSignal) {
  // One timer holds at most 2^31-1 ms, which is less than the longest permitted cadence.
  for (let left = at - performance.now(); left > 0 && !signal.aborted; left = at - performance.now()) {
    await wait(Math.min(left, 2 ** 31 - 1), undefined, { signal }).catch(() => {});
  }
}

/**
 * Hold one session lock and run each job in its own loop, so that a stalled job delays neither another job nor the check
 * of the lock. The lock lets one worker act for a store. Another one waits and takes over when the first one ends. The
 * lock only saves work: the claim of each renewal and message is what keeps a payment or a message from happening twice.
 */
export async function runWorker(input: {
  connectionString: string;
  /** The owned configuration that these jobs serve. Each one has its own lock. */
  configuration: string;
  jobs: readonly WorkerJob[];
  signal: AbortSignal;
  /** Called when this worker stands by, and when it holds the lock. */
  ready(): void;
  /** Gets the line of a job when it differs from the job's previous one, and each plain message. */
  print(line: string): void;
  /** Called when the lock can no longer be trusted. The process must end at once. */
  lost(): void;
  pollMs?: number;
}): Promise<void> {
  const { signal } = input, pollMs = input.pollMs ?? 5000;
  const lock = new pg.Client({ connectionString: input.connectionString, application_name: 'starter-worker',
    keepAlive: true, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  const finished = new AbortController();
  const lost = () => { if (!finished.signal.aborted) input.lost(); };
  const acquire = async () => (await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',
    [workerLock(input.configuration)])).rows[0]?.held === true;
  async function checkLock() {
    while (!finished.signal.aborted) {
      await waitUntil(performance.now() + pollMs, finished.signal);
      await lock.query('SELECT 1');
    }
  }
  /** The next start is one interval after the previous one. A run that takes longer delays it, and missed starts are not made up. */
  async function repeat(job: WorkerJob) {
    let shown = '';
    while (!signal.aborted) {
      const next = performance.now() + job.everySeconds * 1000;
      const since = new Date().toISOString(), ended = new AbortController();
      void waitUntil(performance.now() + job.stuckAfterSeconds * 1000, ended.signal).then(() => {
        if (ended.signal.aborted) return;
        input.print(`the job ${job.name} still runs since ${since}. Nothing stops it, and its next pass waits for its end.`);
        shown = '';
      });
      const line = await pass(job);
      ended.abort();
      if (line !== shown) input.print(line);
      shown = line;
      await waitUntil(next, signal);
    }
  }
  try {
    await lock.connect();
    lock.on('error', lost);
    lock.on('end', lost);
    for (let waiting = false; !signal.aborted && !await acquire(); waiting = true) {
      if (!waiting) input.ready();
      await waitUntil(performance.now() + pollMs, signal);
    }
    if (signal.aborted) return;
    input.ready();
    void checkLock().catch(lost);
    await Promise.all(input.jobs.map(repeat));
  } finally {
    finished.abort();
    await lock.end().catch(() => {});
  }
}

async function hasExternalInvoiceProvider(): Promise<boolean> {
  const ownedInvoice = new URL('../owned/invoice-provider.ts', import.meta.url);
  if (!existsSync(ownedInvoice)) return false;
  const loaded = await import(ownedInvoice.href) as {
    createOwnedInvoiceProvider?: () => { mode?: string; provider?: unknown };
  };
  const composed = loaded.createOwnedInvoiceProvider?.();
  return composed?.mode === 'provider' || composed?.provider != null;
}

function sandboxInvoiceLines(
  items: readonly { description: string; quantity: number; lineAmountMinor: number }[],
  money: { totalGrossMinor: number; taxMinor: number; shippingGrossMinor: number; shippingDiscountMinor: number },
  tax: { exclusive: boolean; vatRateBps: number },
  allocate: (totals: number[], target: number) => number[],
): { lines: InvoiceLine[]; totalNetMinor: number; totalTaxMinor: number } {
  const effectiveShipping = Math.max(0, money.shippingGrossMinor - money.shippingDiscountMinor);
  const toLine = (
    description: string, quantity: number, net: number, lineTax: number, rateBps: number,
    positionKind: 'item' | 'delivery', shipping?: { gross: number; discount: number },
  ): InvoiceLine => {
    const gross = net + lineTax;
    return {
      description, quantity, unitNetMinor: Math.round(net / quantity), unitGrossMinor: Math.round(gross / quantity),
      totalNetMinor: net, totalTaxMinor: lineTax, totalGrossMinor: gross, taxRateBps: rateBps,
      positionKind, catalogTotalGrossMinor: null, discountAllocatedMinor: null,
      shippingGrossMinor: shipping ? shipping.gross : null,
      shippingDiscountMinor: shipping ? shipping.discount : null,
    };
  };
  const lines: InvoiceLine[] = [];
  if (tax.exclusive) {
    const orderNetTotal = money.totalGrossMinor - money.taxMinor;
    const itemNetTarget = orderNetTotal - effectiveShipping;
    const itemBaseSum = items.reduce((sum, item) => sum + item.lineAmountMinor, 0);
    const preTax: { description: string; quantity: number; net: number; kind: 'item' | 'delivery'; shipping?: { gross: number; discount: number } }[] = [];
    if (!items.length || itemNetTarget < 0 || itemBaseSum < itemNetTarget) {
      preTax.push({ description: 'Order total', quantity: 1, net: Math.max(0, orderNetTotal), kind: 'item' });
    } else {
      const itemNets = itemBaseSum > itemNetTarget
        ? allocate(items.map(item => item.lineAmountMinor), itemNetTarget)
        : items.map(item => item.lineAmountMinor);
      items.forEach((item, index) => preTax.push({ description: item.description, quantity: item.quantity, net: itemNets[index]!, kind: 'item' }));
      if (effectiveShipping > 0) {
        preTax.push({ description: 'Shipping', quantity: 1, net: effectiveShipping, kind: 'delivery',
          shipping: { gross: money.shippingGrossMinor, discount: money.shippingDiscountMinor } });
      }
    }
    const preTaxSum = preTax.reduce((sum, entry) => sum + entry.net, 0);
    const taxShares = money.taxMinor > 0 && money.taxMinor <= preTaxSum
      ? allocate(preTax.map(entry => entry.net), money.taxMinor)
      : preTax.map((_, index) => index === 0 ? money.taxMinor : 0);
    preTax.forEach((entry, index) => {
      const lineTax = taxShares[index]!;
      const rateBps = entry.net > 0 ? Math.min(10_000, Math.round((lineTax * 10_000) / entry.net)) : 0;
      lines.push(toLine(entry.description, entry.quantity, entry.net, lineTax, rateBps, entry.kind, entry.shipping));
    });
  } else {
    const pushInclusive = (
      description: string, quantity: number, gross: number, kind: 'item' | 'delivery',
      shipping?: { gross: number; discount: number },
    ) => {
      const net = Math.round((gross * 10_000) / (10_000 + tax.vatRateBps));
      lines.push(toLine(description, quantity, net, gross - net, tax.vatRateBps, kind, shipping));
    };
    const itemGrossTarget = money.totalGrossMinor - effectiveShipping;
    const itemBaseSum = items.reduce((sum, item) => sum + item.lineAmountMinor, 0);
    if (!items.length || itemGrossTarget < 0 || itemBaseSum < itemGrossTarget) {
      pushInclusive('Order total', 1, money.totalGrossMinor, 'item');
    } else {
      const itemGrosses = itemBaseSum > itemGrossTarget
        ? allocate(items.map(item => item.lineAmountMinor), itemGrossTarget)
        : items.map(item => item.lineAmountMinor);
      items.forEach((item, index) => pushInclusive(item.description, item.quantity, itemGrosses[index]!, 'item'));
      if (effectiveShipping > 0) {
        pushInclusive('Shipping', 1, effectiveShipping, 'delivery',
          { gross: money.shippingGrossMinor, discount: money.shippingDiscountMinor });
      }
    }
  }
  return {
    lines,
    totalNetMinor: lines.reduce((sum, line) => sum + line.totalNetMinor, 0),
    totalTaxMinor: lines.reduce((sum, line) => sum + line.totalTaxMinor, 0),
  };
}

/** Issue owed sandbox documents through the native invoice store when no external invoice provider is mounted. */
export async function runSandboxInvoices(
  connectionString: string,
  config: StoreConfig,
  options?: { hasExternalProvider?: () => Promise<boolean> },
) {
  if (!config.documents.sandbox.enabled) return { kind: 'skipped' as const, reason: 'sandbox_disabled' as const };
  if (await (options?.hasExternalProvider ?? hasExternalInvoiceProvider)()) {
    return { kind: 'skipped' as const, reason: 'external_provider_mounted' as const };
  }
  const { allocateDiscountedGrossTotals, createPostgresBillingInvoiceStore, runNativeInvoiceIssueJob } = await import('@openlup/platform/invoicing');
  const { createCapturedPostgresInvoiceProvider } = await import('@openlup/platform/invoicing/postgres');
  const { assertStoreDatabase } = await import('./demonstration-marker.ts');
  const { admitStoreJobs, orderOwner, otherStores, refusedJob } = await import('./job-admission.ts');
  const pool = new pg.Pool({ connectionString });
  try {
    await assertStoreDatabase(pool, config);
    const admission = await admitStoreJobs(pool, 'recurring');
    if (!admission.admitted) return refusedJob(admission);
    const others = otherStores(config);
    const ownOrderClause = others.length ? ` AND coalesce(${orderOwner('o')}, '') <> ALL($2::text[])` : '';
    const brand = config.brand.name.trim();
    const seller = {
      name: brand,
      address: { line1: brand, postalCode: '00000', city: config.market.country },
      taxIdentifier: { scheme: 'sandbox', value: config.id },
      bankAccount: null,
      routingRef: null,
    };
    const store = createPostgresBillingInvoiceStore(pool, {
      seller: { read: async () => ({ kind: 'found', seller, revisionRef: `starter-sandbox:${config.id}` }) },
    });
    const finishLeases = async () => {
      const swept = await store.sweep(25);
      if ('kind' in swept) return;
      for (const lease of swept.claims) {
        const prepared = await store.prepareFacts(lease);
        if (!('kind' in prepared) && prepared.status !== 'stale') {
          await store.finishFacts({ ...lease, result: { ...prepared, status: prepared.status } });
        }
      }
    };
    await finishLeases();
    const discovered = await store.discoverDuties(25);
    const taxExclusive = config.purchase.taxBasis === 'tax_exclusive';
    const vatRateBps = taxExclusive ? 0 : config.purchase.tax.vatRateBps;
    for (const { dutyId, orderId } of discovered) {
      try {
        const order = (await pool.query(
          `SELECT o.total_amount_minor, o.tax_minor, o.currency_code, o.paid_at::text, o.created_at::text,
            coalesce((SELECT sum(a.amount_minor) FROM public.commerce_order_adjustments a WHERE a.order_id = o.id AND a.kind = 'shipping_charge'), 0) AS shipping_gross_minor,
            coalesce((SELECT sum(a.amount_minor) FROM public.commerce_order_adjustments a WHERE a.order_id = o.id AND a.kind = 'promotion_discount' AND a.scope = 'shipping'), 0) AS shipping_discount_minor,
            i.id AS intent_id, i.external_ref, i.channel_key, i.settled_at::text
           FROM public.commerce_orders o
           JOIN LATERAL (
             SELECT id, external_ref, channel_key, settled_at FROM public.commerce_settlement_intents
             WHERE order_id = o.id AND status = 'settled' ORDER BY settled_at DESC, id DESC LIMIT 1
           ) i ON true WHERE o.id = $1::uuid AND o.paid_at IS NOT NULL${ownOrderClause}`,
          others.length ? [orderId, others] : [orderId],
        )).rows[0];
        const buyer = order ? await store.readCapturedBuyer(orderId) : null;
        if (!order || !buyer || !(buyer.name || buyer.companyName)) continue;
        const itemRows = (await pool.query(
          `SELECT oi.quantity, oi.line_amount_minor, coalesce(nullif(btrim(cs.title), ''), nullif(btrim(cs.sku), ''), 'Item') AS description
           FROM public.commerce_order_items oi LEFT JOIN public.catalog_skus cs ON cs.id = oi.sku_id
           WHERE oi.order_id = $1::uuid ORDER BY oi.line_ordinal, oi.id`, [orderId],
        )).rows;
        const total = Number(order.total_amount_minor), taxMinor = Number(order.tax_minor ?? 0);
        const shippingGrossMinor = Number(order.shipping_gross_minor ?? 0), shippingDiscountMinor = Number(order.shipping_discount_minor ?? 0);
        const currency = String(order.currency_code);
        const paidAt = String(order.paid_at ?? order.settled_at ?? order.created_at), date = paidAt.slice(0, 10);
        const { lines, totalNetMinor, totalTaxMinor } = sandboxInvoiceLines(
          itemRows.map(row => ({ description: String(row.description), quantity: Number(row.quantity), lineAmountMinor: Number(row.line_amount_minor) })),
          { totalGrossMinor: total, taxMinor, shippingGrossMinor, shippingDiscountMinor },
          { exclusive: taxExclusive, vatRateBps },
          allocateDiscountedGrossTotals,
        );
        const facts: InvoiceFacts = {
          factRevision: `starter-sandbox:${orderId}`, policyVersion: 'sandbox-v1',
          refs: { orderId, orderRef: orderId, invoiceRef: `SANDBOX/${orderId}` },
          dates: { issueDate: date, sellDate: date, handedOverAt: null, paymentCompletedAt: paidAt },
          documentKind: 'sandbox-document', clearanceRequired: false, currency,
          buyer: { ...buyer, name: (buyer.name || buyer.companyName)!, taxIdentifier: buyer.taxId ? { scheme: 'sandbox', value: buyer.taxId } : null },
          payment: { intentRef: String(order.intent_id), providerRef: order.channel_key ? String(order.channel_key) : null,
            providerPaymentRef: order.external_ref ? String(order.external_ref) : null,
            amountMinor: total, currency, localSettlementState: 'matched' },
          orderMoney: null, lines, totalNetMinor, totalTaxMinor, totalGrossMinor: total, chargedTotalGrossMinor: total,
        };
        await store.installFacts({ dutyId, facts });
      } catch {
        // Isolate malformed duties so the remaining batch still advances.
      }
    }
    if (discovered.length) await finishLeases();
    const readPayment = async (intentRef: string) => {
      const row = (await pool.query(
        'SELECT id, status, amount_minor, currency_code, updated_at::text FROM public.commerce_settlement_intents WHERE id = $1::uuid',
        [intentRef],
      )).rows[0];
      if (!row) return { kind: 'unavailable' as const, code: 'money_unavailable' as const };
      const observedAt = String(row.updated_at), amountMinor = Number(row.amount_minor), currency = String(row.currency_code);
      const status = row.status === 'settled' ? 'succeeded' as const : row.status === 'cancelled' || row.status === 'failed' ? 'failed' as const : 'pending' as const;
      return {
        kind: 'observed' as const, status, amountMinor, currency,
        proof: { evidenceRef: `starter-settlement:${row.id}`,
          fingerprint: createHash('sha256').update(`${row.id}:${row.status}:${amountMinor}:${currency}:${observedAt}`).digest('hex'),
          observedAt },
      };
    };
    const captured = createCapturedPostgresInvoiceProvider(pool, config.documents.sandbox);
    const issueArgs = {
      store, provider: captured.provider,
      money: { read: (input: { readonly intentRef: string }) => readPayment(input.intentRef) },
      readLocalPayment: (claim: { readonly facts: { readonly payment: { readonly intentRef: string } } }) => readPayment(claim.facts.payment.intentRef),
      providerRef: config.documents.sandbox.providerRef,
    };
    if (!others.length) return await runNativeInvoiceIssueJob(issueArgs);
    const ownReady = (await pool.query<{ order_id: string }>(
      `SELECT DISTINCT d.order_id FROM public.invoicing_duties d
       JOIN public.commerce_orders o ON o.id = d.order_id
       WHERE d.status IN ('ready', 'processing', 'unknown') AND d.available_at <= now()
         AND coalesce(${orderOwner('o')}, '') <> ALL($1::text[])
       ORDER BY d.order_id LIMIT 25`,
      [others],
    )).rows;
    let checked = 0, updated = 0, failures = 0;
    for (const { order_id: orderId } of ownReady) {
      const step = await runNativeInvoiceIssueJob({ ...issueArgs, orderId });
      if ('kind' in step) return step;
      checked += step.checked; updated += step.updated; failures += step.failures;
    }
    return { checked, updated, failures, ok: failures === 0 };
  } finally {
    await pool.end();
  }
}

export interface StoreWorkerJobOptions {
  readonly captureDirectory?: string;
  readonly renewalEverySeconds?: number;
}

/** The same jobs as the `renewal`, `care` and `checkout-recovery` commands. The worker posts pending tax and sandbox invoices in jobs of their own. */
export function storeWorkerJobs(connectionString: string, config: StoreConfig, publicOrigin: string, options?: StoreWorkerJobOptions): WorkerJob[] {
  if (options?.renewalEverySeconds !== undefined && (!Number.isInteger(options.renewalEverySeconds) || options.renewalEverySeconds < 1 || options.renewalEverySeconds > 86_400)) {
    throw starterDiagnostic('starter_worker_renewal_interval_invalid');
  }
  const capture = options?.captureDirectory ? createPrivateCapture(resolve(options.captureDirectory)) : undefined;
  const renewalEvery = options?.renewalEverySeconds ?? config.renewal.cadenceSeconds;
  const jobs: Omit<WorkerJob, 'stuckAfterSeconds'>[] = [
    { name: 'renewal', everySeconds: renewalEvery, async run() {
      const { runScheduledRenewal } = await import('./scheduled-renewal.ts');
      return runScheduledRenewal(connectionString, config, { publicOrigin, email: { env }, taxPosting: false, ...(capture ? { capture } : {}) });
    }, async unconfirmed() {
      const { countUnconfirmedRenewals } = await import('./support-exceptions.ts');
      const db = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
      db.on('error', () => {}); // The query reports a lost connection itself.
      try { await db.connect(); return await countUnconfirmedRenewals(db); } finally { await db.end(); }
    } },
    ...(config.purchase.taxBasis === 'tax_exclusive' ? [{ name: 'tax', everySeconds: renewalEvery, async run() {
      const { runScheduledTaxPosting } = await import('./scheduled-renewal.ts');
      return runScheduledTaxPosting(connectionString, config);
    } }] : []),
    ...(config.documents.sandbox.enabled ? [{ name: 'invoices', everySeconds: 15, async run() {
      return runSandboxInvoices(connectionString, config);
    } }] : []),
    { name: 'care', everySeconds: 300, async run() {
      const { runScheduledCare } = await import('./scheduled-renewal.ts');
      return runScheduledCare(connectionString, config, { publicOrigin, email: { env }, summary: false, ...(capture ? { capture } : {}) });
    } },
    { name: 'checkout-recovery', everySeconds: 300, async run() {
      const { runCheckoutRecovery } = await import('./paid-mail.ts');
      const { composeStoreEmail } = await import('./native-composition.ts');
      const { assertStoreDatabase } = await import('./demonstration-marker.ts');
      const pool = new pg.Pool({ connectionString });
      try {
        await assertStoreDatabase(pool, config);
        const delivery = await composeStoreEmail(connectionString, pool, config, { env });
        const result = await runCheckoutRecovery({ executor: pool, config, publicOrigin, delivery, ...(capture ? { capture } : {}) });
        // The command reports this failure in its result.
        if (!('kind' in result) && !result.enqueued.ok) throw new Error('checkout_recovery_enqueue_failed');
        return result;
      } finally { await pool.end(); }
    } },
  ];
  return jobs.map(job => ({ ...job, stuckAfterSeconds: Math.max(900, 2 * job.everySeconds) }));
}

export interface StandaloneWorkerOptions {
  readonly connectionString: string;
  readonly configuration?: string;
  readonly publicOrigin?: string;
  readonly captureDirectory?: string;
  readonly renewalEverySeconds?: number;
}

const standaloneValueFlags = new Set(['--database-url', '--database-url-file', '--configuration', '--public-origin', '--capture-directory', '--renewal-every-seconds']);
const nonEmpty = (value: string | undefined) => value?.trim() || undefined;

/** Parse CLI arguments and environment for standalone worker execution without parent IPC. */
export function parseStandaloneWorkerOptions(
  args: readonly string[],
  sourceEnv: Readonly<Record<string, string | undefined>> = env,
  readUrlFile: (path: string) => string = path => readFileSync(path, 'utf8'),
): StandaloneWorkerOptions {
  const seen = new Set<string>(), values = new Map<string, string>();
  for (let index = 0; index < args.length;) {
    const flag = args[index++]!;
    if (seen.has(flag)) throw starterDiagnostic('starter_worker_argument_duplicate');
    seen.add(flag);
    if (flag === '--standalone') continue;
    if (!standaloneValueFlags.has(flag)) throw starterDiagnostic('starter_worker_argument_unknown');
    const value = args[index++];
    const trimmed = value?.trim();
    if (!trimmed || trimmed.startsWith('--')) throw starterDiagnostic('starter_worker_argument_value_required');
    values.set(flag, trimmed);
  }
  const urlFlag = values.get('--database-url'), fileFlag = values.get('--database-url-file');
  if (urlFlag !== undefined && fileFlag !== undefined) throw starterDiagnostic('starter_worker_database_url_conflict');
  let connectionString: string | undefined;
  if (fileFlag !== undefined) {
    try { connectionString = readUrlFile(fileFlag).trim(); }
    catch { throw starterDiagnostic('starter_worker_database_url_unreadable'); }
  } else connectionString = nonEmpty(urlFlag) ?? nonEmpty(sourceEnv.DATABASE_URL);
  if (!connectionString) throw starterDiagnostic('starter_worker_database_url_missing');
  const parsedDb = URL.parse(connectionString);
  if (parsedDb?.protocol !== 'postgresql:' && parsedDb?.protocol !== 'postgres:') throw starterDiagnostic('starter_worker_database_url_invalid');
  const configuration = nonEmpty(values.get('--configuration')) ?? nonEmpty(sourceEnv.OPENLUP_CONFIGURATION);
  const rawOrigin = nonEmpty(values.get('--public-origin')) ?? nonEmpty(sourceEnv.OPENLUP_PUBLIC_ORIGIN);
  let publicOrigin: string | undefined;
  if (rawOrigin !== undefined) {
    const parsedOrigin = URL.parse(rawOrigin), normalized = rawOrigin.replace(/\/$/u, '');
    if (!parsedOrigin || (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')
      || parsedOrigin.origin !== normalized || parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash) {
      throw starterDiagnostic('starter_worker_public_origin_invalid');
    }
    publicOrigin = parsedOrigin.origin;
  }
  const envDataDir = nonEmpty(sourceEnv.OPENLUP_DATA_DIR);
  const captureDirectory = nonEmpty(values.get('--capture-directory')) ?? nonEmpty(sourceEnv.OPENLUP_CAPTURE_DIRECTORY)
    ?? (envDataDir ? resolve(envDataDir, 'captured-messages') : undefined);
  const rawRenewal = values.get('--renewal-every-seconds'), parsedRenewal = Number(rawRenewal);
  if (rawRenewal !== undefined && (!/^[1-9]\d*$/u.test(rawRenewal) || parsedRenewal < 1 || parsedRenewal > 86_400)) {
    throw starterDiagnostic('starter_worker_renewal_interval_invalid');
  }
  return {
    connectionString, ...(configuration ? { configuration } : {}), ...(publicOrigin ? { publicOrigin } : {}),
    ...(captureDirectory ? { captureDirectory } : {}), ...(rawRenewal !== undefined ? { renewalEverySeconds: parsedRenewal } : {}),
  };
}

/** Wrong password, login refused, no such database, too many connections, database still starting. */
const databaseCodes = ['28P01', '28000', '3D000', '53300', '57P03'];

/** The last line of a worker that cannot go on. An error can hold an address or a credential, also in its code, so only
 * the name of a system error or one of the database codes above goes with it. */
function fail(code: string, error?: unknown): never {
  const cause = (error as { code?: unknown } | null | undefined)?.code;
  const known = [...databaseCodes, ...[...getSystemErrorMap().values()].map(([name]) => name)].some(name => name === cause);
  process.stdout.write(`background work: ${JSON.stringify({ state: 'failed', code,
    ...(known ? { cause } : {}) })}\n`);
  process.exit(1);
}

async function main() {
  const cliArgs = process.argv.slice(2), standalone = cliArgs.includes('--standalone');
  if (!standalone && typeof process.send !== 'function') throw starterDiagnostic('starter_worker_standalone_required');
  const { selectConfiguration } = await import('../owned/store.config.ts');
  const { assertConfig, assertPublicOrigin, storeMode } = await import('../shared/config.ts');
  const parsed = standalone ? parseStandaloneWorkerOptions(cliArgs, env) : undefined;
  const start = parsed ? undefined : await new Promise<WorkerStart>(done => process.once('message', message => done(message as WorkerStart)));
  const config = selectConfiguration(parsed ? parsed.configuration : start!.configuration);
  assertConfig(config);
  const connectionString = parsed ? parsed.connectionString : start!.connectionString;
  let publicOrigin = parsed ? (parsed.publicOrigin ?? config.publicOrigin ?? 'http://127.0.0.1:4319') : start!.publicOrigin;
  if (parsed) {
    const allowInsecure = storeMode(config).mode !== 'test_store' && config.allowInsecurePublicOrigin === true;
    const checked = { publicOrigin, ...(allowInsecure ? { allowInsecurePublicOrigin: true } : {}) };
    assertPublicOrigin(checked);
    publicOrigin = checked.publicOrigin!;
  }
  const jobOptions = parsed ? { ...(parsed.captureDirectory ? { captureDirectory: parsed.captureDirectory } : {}),
    ...(parsed.renewalEverySeconds ? { renewalEverySeconds: parsed.renewalEverySeconds } : {}) } : undefined;
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort());
  process.on('SIGINT', () => stop.abort());
  if (!standalone) process.once('disconnect', () => process.exit(1));
  await runWorker({ connectionString, configuration: config.id, signal: stop.signal,
    jobs: storeWorkerJobs(connectionString, config, publicOrigin, jobOptions),
    lost: () => fail('starter_worker_lock_lost'),
    ready: standalone ? () => { process.stdout.write(`background work: ${JSON.stringify({ state: 'ready', configuration: config.id })}\n`); }
      : () => { process.send!('ready'); },
    print: line => { process.stdout.write(`background work: ${line}\n`); } });
  process.exit(0);
}

const canonicalEntryPath = (path: string): string => {
  try { return realpathSync(resolve(path)); }
  catch { return resolve(path); }
};
const workerModulePath = canonicalEntryPath(fileURLToPath(import.meta.url));

if (process.argv[1] && canonicalEntryPath(process.argv[1]) === workerModulePath) {
  const stopped = (error: unknown) => fail(starterDiagnosticCode(error)?.split(':')[0] ?? 'starter_worker_stopped', error);
  process.on('uncaughtException', stopped);
  process.on('unhandledRejection', stopped);
  await main().catch(stopped);
}
