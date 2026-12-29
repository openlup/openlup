import type { Pool } from 'pg';
import type { PostgresProviderPaymentRail } from '@openlup/platform/payments';
import type { NativeRetryDriverOptions } from '@openlup/platform/subscriptions';
import type { RenewalExecutionRequest } from '@openlup/platform/subscriptions/contracts';
import { isDeepStrictEqual } from 'node:util';
import { saleDigest, type renewalSalePolicy } from './renewal-sale-policy.ts';

type Policy = NonNullable<ReturnType<typeof renewalSalePolicy>>;
type Candidate = {
  intent: string; subscription: string; operation: string; orderId: string; attempt: number;
  amount: string; customer: string; method: string; fingerprint: string; step: 'verify' | 'bound';
};
type RecordOfSale = {
  binding: { scope: Policy['enrollment']['paymentScope']; taxScope: Policy['enrollment']['taxScope'] };
  policy: Policy['enrollment']['policy']; held?: true; withdrawn?: true;
  claim?: { generation: string; taxDate: string; predecessor: string };
  versions: { generation: string; closeDigest: string }[];
};
type Checked = Candidate & { generation: string; closeDigest: string };

export async function createSaleRetry(db: Pool, rail: PostgresProviderPaymentRail, policy: Policy,
  skip: NativeRetryDriverOptions['skipSubscription']) {
  const { paymentScope, taxScope, policy: { digest } } = policy.enrollment;
  const { adapter } = rail;
  const read = adapter.readbackPort;
  const close = read.closeDeclinedRenewal?.bind(read), list = read.findPayments?.bind(read);
  function matches() {
    return rail.mode === 'test' && rail.provider === paymentScope.providerKey
      && adapter.accountScope?.mode === 'test' && adapter.accountScope.accountRef === paymentScope.accountRef;
  }
  if (!matches() || !close || !list || !(await db.query(`SELECT
    to_regprocedure('public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamptz)') IS NOT NULL AND
    to_regprocedure('public.renewal_sale_capture(uuid)') IS NOT NULL AS ready`)).rows[0]?.ready) return;
  const admitted = new Map<string, Checked>();
  const live = new Map<string, { generation: string; deadline: string }>();
  async function action(intent: string, name: string, args: object = {}) {
    const input = name === 'enroll' ? policy.enrollment : { digest, ...args };
    return (await db.query<{ sale: RecordOfSale | null }>(
      'SELECT public.renewal_sale_retry($1::uuid,$2::text,$3::jsonb) sale', [intent, name, input])).rows[0]?.sale;
  }
  async function current(row: Candidate, generation: string, checking: boolean) {
    if (!matches() || await skip?.(row.subscription) || !await policy.authorized()) return false;
    const sale = await action(row.intent, checking ? 'check' : 'read', { generation });
    return sale?.claim?.generation === generation && !sale.held && !sale.withdrawn
      && isDeepStrictEqual(sale.policy, policy.enrollment.policy) && isDeepStrictEqual(sale.binding.scope, paymentScope)
      && isDeepStrictEqual(sale.binding.taxScope, taxScope);
  }
  async function history(row: Candidate, generation: string, checking: boolean) {
    const { rows } = await db.query<{ id: string; failure: 'soft_retryable' | 'soft_retry_delayed' }>(
      `SELECT r.input->>'paymentAttemptId' id, r.input->>'failureClass' failure
       FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id
       WHERE o.settlement_intent_id=$1 AND r.kind='failure' ORDER BY r.attempt_sequence`, [row.intent]);
    if (rows.length !== row.attempt + 1 || !await current(row, generation, checking)) return;
    const payments: (typeof rows[number] & { ref: string })[] = [];
    for (const { id, failure } of rows) {
      const saved = await rail.readAttempt(row.intent, id);
      if (!saved || saved.paymentAttempt.id !== id || saved.paymentAttempt.status !== 'failed'
        || saved.paymentAttempt.provider !== rail.provider || saved.paymentAttempt.paymentIntentId !== row.intent
        || saved.orderId !== row.orderId || saved.currency !== 'USD' || saved.amountMinor !== Number(row.amount)
        || !isDeepStrictEqual(saved.requestPayload.paymentScope, paymentScope)
        || saved.requestPayload.providerRequestFingerprint !== row.fingerprint
        || saved.requestPayload.customerRef !== row.customer || saved.requestPayload.paymentMethodRef !== row.method) return;
      const ref = saved.paymentAttempt.providerAttemptId
        ?? (saved.responsePayload.providerDeclined === true ? saved.responsePayload.providerAttemptId : undefined);
      if (typeof ref !== 'string' || !ref.trim()) return;
      payments.push({ id, failure, ref });
    }
    const remote = await list!({ intentRef: row.intent, customerRef: row.customer });
    const ids = payments.map(p => p.ref);
    if (remote.complete !== true || new Set(ids).size !== ids.length
      || !isDeepStrictEqual([...remote.providerPaymentRefs].sort(), ids.sort())) return;
    for (const { id, failure, ref } of payments) {
      const closed = await close!({
        identity: { provider: rail.provider, intentRef: row.intent, attemptRef: id, providerPaymentRef: ref },
        expectedMoney: { amountMinor: Number(row.amount), currency: 'USD' }, accountRef: paymentScope.accountRef,
        orderRef: row.orderId, fingerprint: row.fingerprint, customerRef: row.customer, methodRef: row.method,
        failureClass: failure, stillAuthorized: async () => checking && await current(row, generation, true),
      });
      if (closed !== 'closed_zero') return;
    }
    return saleDigest({ payments, paymentScope, intent: row.intent, outcome: 'closed_zero' });
  }
  async function check(row: Candidate) {
    const sale = await action(row.intent, row.step === 'verify' ? 'claim' : 'read');
    if (!sale?.claim) return;
    const { generation, predecessor, taxDate } = sale.claim;
    const hold = async (code: string) => {
      await action(row.intent, 'hold', { generation, unconfirmed: code === 'starter_renewal_closure_unverified' });
      console.error(JSON.stringify({ renewalRetry: { operationId: row.operation, code } }));
    };
    const previous = await policy.original(row.intent, row.subscription);
    if (!previous) return hold('starter_renewal_tax_source_unverified');
    const closeDigest = await history(row, generation, row.step === 'verify').catch(() => undefined);
    if (!closeDigest) return hold('starter_renewal_closure_unverified');
    if (row.step === 'verify') {
      const checked = await policy.refresh(previous, taxDate, () => current(row, generation, true));
      if (!checked) return hold('starter_renewal_tax_proof_unverified');
      const proof = { ...checked, generation, predecessor, closeDigest };
      if (!await action(row.intent, 'bind', { generation, proof })) return;
    } else if (sale.versions.at(-1)?.generation !== generation || sale.versions.at(-1)?.closeDigest !== closeDigest) return hold('starter_renewal_closure_changed');
    if (await current(row, generation, false)) admitted.set(row.intent, { ...row, generation, closeDigest });
  }
  return {
    digest,
    async enroll(intent: string) {
      if (matches() && await policy.authorized()) await action(intent, 'enroll');
    },
    async refresh(fresh: Set<string>, limit: number, until: number) {
      admitted.clear();
      if (!matches() || !await policy.authorized()) return;
      const { rows } = await db.query<Candidate>(`SELECT o.settlement_intent_id intent, o.subscription_id subscription,
        o.renewal_operation_id operation, o.order_id "orderId", o.attempt_sequence attempt,
        o.cycle_snapshot->>'totalAmountMinor' amount, o.cycle_snapshot->>'payerAccountRef' customer,
        public.subscription_method_health_read(o.subscription_id)->>'provider_method_ref' method,
        o.operation_fingerprint fingerprint, decision#>>'{saleRetry,step}' step
        FROM public.subscription_retry_obligations o
        CROSS JOIN LATERAL public.subscription_retry_decision(o.id,clock_timestamp()) decision
        WHERE o.state='waiting' AND o.next_retry_at<=clock_timestamp()
          AND o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed'
          AND decision#>>'{saleRetry,policy}'=$1 AND decision#>>'{saleRetry,step}' IN ('verify','bound')
        ORDER BY o.next_retry_at,o.id`, [digest]);
      for (const row of rows) {
        if (admitted.size >= limit || performance.now() >= until) break;
        if (await skip?.(row.subscription)) continue;
        // An interrupted probe keeps the same fiscal instant on takeover.
        // Never translate an uncertain outcome into a new payment.
        try { await check(row); } catch {
          console.error(JSON.stringify({ renewalRetry: { operationId: row.operation, code: 'starter_renewal_verification_failed' } }));
          continue;
        }
        if (admitted.has(row.intent)) fresh.add(row.operation);
      }
    },
    async mandate(subscription: string) {
      const row = [...admitted.values()].find(r => r.subscription === subscription);
      return row && await current(row, row.generation, false) ? row.method : undefined;
    },
    request(intent: string) {
      const row = admitted.get(intent);
      if (!row) throw new Error('starter_renewal_retry_not_checked');
      return { key: 'sale-retry:' + row.generation, methodRef: row.method, customerRef: row.customer };
    },
    async execute(request: RenewalExecutionRequest, deadline: string, payments: NativeRetryDriverOptions['payments']) {
      const row = admitted.get(request.paymentIntentId);
      if (!row || request.executionIdempotencyKey !== 'sale-retry:' + row.generation || live.has(row.intent)
        || !await policy.original(row.intent, row.subscription)
        || await history(row, row.generation, false) !== row.closeDigest) throw new Error('starter_renewal_retry_not_checked');
      live.set(row.intent, { generation: row.generation, deadline });
      try { return await payments.execute(request); } finally { live.delete(row.intent); }
    },
    async lease(intent: string, generation: string) {
      const lease = live.get(intent), row = admitted.get(intent);
      if (!row || lease?.generation !== generation || row.generation !== generation) return null;
      live.delete(intent);
      if (!await policy.original(intent, row.subscription) || !await current(row, generation, false)) return null;
      return { digest, deadline: lease.deadline };
    },
  };
}
