import type { createSaleRetry } from './renewal-sale-retry.ts';
import { starterDiagnostic, starterDiagnosticCode } from '../shared/refusals.ts';
import type { PostgresProviderPaymentRail } from '@openlup/platform/payments';
import type { NativeRetryDriverOptions, NativeRetryRow } from '@openlup/platform/subscriptions';
import type { RenewalExecutionRequest, RenewalFailureHandoffPort, RenewalFrozenSnapshot } from '@openlup/platform/subscriptions/contracts';

type Retry = Pick<NativeRetryDriverOptions, 'readFrozenMandate' | 'retryInput' | 'payments' | 'freshOperationIds' | 'saleRetry'>;
interface Due {
  operationId: string; subscriptionId: string; intentId: string; orderId: string; attemptSequence: number;
  amountMinor: string; currency: string; methodRef: string | null; customerRef: string | null;
  consent: boolean; chargeable: boolean; overdue: boolean; route: string | null; confirmed: boolean; methodUnavailable: boolean;
}

/** Why a due retry was not sent, and what helps. Nothing here ends the retry: the next run checks it again. */
const nextSteps = {
  retry_overdue: 'send_a_new_payment_link',
  renewal_consent_withdrawn: 'ask_customer_to_allow_renewal_charges',
  payment_method_unavailable: 'review_saved_payment_method',
  customer_confirmation_ended: 'send_a_new_payment_link',
  earlier_payment_unresolved: 'none_the_store_asks_the_provider_again',
  earlier_payment_account_unknown: 'agree_another_way_to_pay_with_the_customer',
  provider_close_unsupported: 'agree_another_way_to_pay_with_the_customer',
} as const;
type Reason = keyof typeof nextSteps;

/**
 * The retries of a mounted payment provider. SQL alone decides whether a retry may run, and its preparation has one winner.
 * This part answers what SQL cannot know: whether an earlier payment of the same renewal can still collect money.
 */
export function createProviderRetry(input: {
  executor: NativeRetryDriverOptions['executor'];
  rail: Pick<PostgresProviderPaymentRail, 'adapter' | 'provider' | 'readAttempt'>;
  payments: Retry['payments'];
  /** Opens the recovery case of a recorded decline and queues its one message. A repeat changes nothing. */
  failures: RenewalFailureHandoffPort;
  /** The simulator's retries, for subscriptions of the same store that it charges. */
  simulator: Retry;
  sale?: Awaited<ReturnType<typeof createSaleRetry>>;
  charge(snapshot: RenewalFrozenSnapshot, row: NativeRetryRow, method: { methodRef: string; customerRef: string | null }):
    Omit<RenewalExecutionRequest, 'executionIdempotencyKey' | 'externalIdempotencyKey'>;
  /** True for a subscription of another store in this database. Its own worker closes its payments. */
  skipSubscription: ((subscriptionId: string) => Promise<boolean>) | undefined;
  maxAgeHours: number; limit: number; leaseSeconds: number;
  now(): string;
}) {
  const { executor: db, rail: { adapter, provider } } = input;
  const cleared = new Map<string, Due & { methodRef: string; closed: string[] }>();
  const blocked = new Map<string, Reason>();
  const fresh = new Set<string>();

  /** Due retries, oldest first, or the one retry of a subscription that this run already took. */
  async function read(subscriptionId: string | null = null): Promise<Due[]> {
    return (await db.query(`SELECT op.id AS "operationId", s.id AS "subscriptionId", i.id AS "intentId", o.order_id AS "orderId",
        o.attempt_sequence AS "attemptSequence", i.amount_minor::text AS "amountMinor", i.currency_code AS currency,
        method->>'provider_method_ref' AS "methodRef", method->>'provider_customer_ref' AS "customerRef",
        coalesce(terms.authorization_ref=op.cycle_snapshot->>'authorizationRef' AND isfinite(terms.unattended_charge_authorized_at),false) AS consent,
        coalesce(method->>'provider_kind'=$2 AND public.subscription_method_has_recorded_ref(s.id)
          AND public.subscription_method_chargeable_unattended(s.id,$1::timestamptz),false) AS chargeable,
        coalesce(o.next_retry_at<$1::timestamptz-make_interval(hours=>$3::integer),false) AS overdue,
        decision->>'route' AS route,
        coalesce((confirmation->>'retry_attempt')::integer=o.retry_attempt,false) AS confirmed,
        coalesce(decision ? 'methodUnavailable',false) AS "methodUnavailable"
      FROM public.subscription_retry_obligations o
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id AND op.cycle_snapshot->>'settlementChannelKey'=$2
        AND op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed'
      JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
      JOIN public.subscription_cycles cycle ON cycle.id=o.cycle_id AND cycle.status='payment_pending'
      JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.status<>'settled'
      LEFT JOIN public.subscription_renewal_terms terms ON terms.subscription_id=s.id AND terms.settlement_channel_key=$2
      LEFT JOIN LATERAL public.subscription_method_health_read(s.id) method ON true
      LEFT JOIN LATERAL public.subscription_retry_decision(o.id,$1::timestamptz) decision ON true
      LEFT JOIN LATERAL public.payment_method_recovery_authority_read(o.method_recovery_authority_id) confirmation ON true
      WHERE CASE WHEN $4::uuid IS NOT NULL THEN s.id=$4::uuid AND o.state<>'recovered'
        ELSE o.state='waiting' AND o.next_retry_at<=$1::timestamptz AND coalesce(o.renewal_quarantined_until<=$1::timestamptz,true) END
      ORDER BY o.next_retry_at,o.id`, [input.now(), provider, input.maxAgeHours, subscriptionId])).rows as unknown as Due[];
  }
  /** A run can stop after it recorded a decline and before it opened the case that tells the customer. Open the missing cases. */
  async function openCases(until: number) {
    const missing = (await db.query(`SELECT op.id AS "operationId", o.subscription_id AS "subscriptionId", s.client_id AS "clientId", o.cycle_id AS "cycleId",
        o.order_id AS "orderId", i.id AS "paymentIntentId", o.retry_attempt AS "retryAttempt", o.failure_class AS "failureClass",
        o.failure_reason AS "failureReason", o.next_retry_at::text AS "nextRetryAt", o.failed_at::text AS "occurredAt",
        i.amount_minor::text AS "amountMinor", i.currency_code AS currency
      FROM public.subscription_retry_obligations o
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id AND op.cycle_snapshot->>'settlementChannelKey'=$2
        AND op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed'
      JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
      JOIN public.subscription_cycles cycle ON cycle.id=o.cycle_id AND cycle.status='payment_pending'
      JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.status<>'settled'
      LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id
      WHERE o.state='waiting' AND o.retry_attempt>0 AND coalesce(c.retry_attempt<o.retry_attempt,true)
        AND coalesce(o.renewal_quarantined_until<=$1::timestamptz,true)
      ORDER BY o.failed_at,o.id`, [input.now(), provider])).rows as unknown as
      (Omit<Parameters<RenewalFailureHandoffPort['handoffFailure']>[0], 'idempotencyKey' | 'amountMinor'> & { operationId: string; amountMinor: string })[];
    for (const { operationId, ...failure } of missing) {
      if (performance.now() > until) break;
      try {
        if (await input.skipSubscription?.(failure.subscriptionId)) continue;
        await input.failures.handoffFailure({ ...failure, idempotencyKey: `${operationId}:failure-handoff`, amountMinor: Number(failure.amountMinor) });
      } catch (error) {
        // One unreadable decline must not hold back the others. The next run tries it again.
        console.error(JSON.stringify({ renewalRetry: { operationId, code: starterDiagnosticCode(error) ?? 'starter_renewal_case_failed' } }));
      }
    }
  }
  /** Every payment attempt of the renewal, or none when the history is incomplete or already holds a payment. */
  async function attemptsOf(due: Due): Promise<string[]> {
    const history = (await db.query('SELECT public.commerce_checkout_payment_guidance_snapshot($1::uuid,$2::uuid,NULL::uuid) AS history',
      [due.orderId, due.intentId])).rows[0]?.history as { historyComplete?: boolean; observedSuccess?: boolean; attempts?: { id: string }[] } | undefined;
    return history?.historyComplete === true && history.observedSuccess === false ? (history.attempts ?? []).map(attempt => attempt.id) : [];
  }
  /** The references of every earlier payment. The provider's complete list stands in for a reference that the store lost. */
  async function paymentsOf(due: Due): Promise<{ references: string[] } | { reason: Reason }> {
    const attempts = await attemptsOf(due), references = new Set<string>(), customers = new Set<string>();
    if (attempts.length <= due.attemptSequence) return { reason: 'earlier_payment_unresolved' };
    // The customer confirmed this retry after the store said that nobody could find the earlier payment.
    const unconfirmed = new Set((await db.query(`SELECT input->>'paymentAttemptId' AS id FROM public.subscription_retry_receipts
      WHERE kind='failure' AND input->>'paymentIntentId'=$1 AND input->>'reason'='provider_payment_unconfirmed'`, [due.intentId])).rows.map(row => row.id));
    for (const id of attempts) {
      if (!adapter.readbackPort.findPayments && unconfirmed.has(id)) continue;
      const saved = await input.rail.readAttempt(due.intentId, id);
      const scope = adapter.accountScope, account = saved?.requestPayload.providerAccount as Partial<NonNullable<typeof scope>> | undefined;
      // Ask nothing and cancel nothing in an account that did not take the payment.
      if (!scope || account?.accountRef !== scope.accountRef || account.mode !== scope.mode) return { reason: 'earlier_payment_account_unknown' };
      if (saved?.paymentAttempt.provider !== provider) return { reason: 'earlier_payment_unresolved' };
      // A decline in the provider's reply is kept without the attempt's own reference, so that its later event stays without effect.
      const reference = saved.paymentAttempt.providerAttemptId
        ?? (saved.responsePayload.providerDeclined === true ? saved.responsePayload.providerAttemptId : null);
      if (typeof reference === 'string' && reference) references.add(reference);
      else if (typeof saved.requestPayload.customerRef === 'string') customers.add(saved.requestPayload.customerRef);
      else return { reason: 'earlier_payment_unresolved' };
    }
    for (const customerRef of customers) {
      const found = await adapter.readbackPort.findPayments?.({ intentRef: due.intentId, customerRef }).catch(() => null);
      if (!found?.complete) return { reason: 'earlier_payment_unresolved' };
      for (const reference of found.providerPaymentRefs) references.add(reference);
    }
    return { references: [...references] };
  }
  /** Cancel one earlier payment. Only the provider's own answer that it is cancelled with nothing collected clears it. */
  async function close(due: Due, reference: string): Promise<Reason | null> {
    const amountMinor = Number(due.amountMinor);
    const account = adapter.accountScope?.accountRef;
    const answer = await adapter.readbackPort.close!({ identity: { provider, intentRef: due.intentId, attemptRef: due.intentId, providerPaymentRef: reference },
      expectedMoney: { amountMinor, currency: due.currency }, purpose: 'recovery' }).catch(() => null);
    // A failed attempt can still collect money. Check the echoed request and any independent provider evidence.
    if (answer?.kind !== 'failed' || answer.unfinished === true
      || answer.identity.provider !== provider || answer.identity.providerPaymentRef !== reference
      || answer.identity.intentRef !== due.intentId || answer.identity.attemptRef !== due.intentId
      || (answer.intentRef !== undefined && answer.intentRef !== due.intentId)
      || (answer.providerAccountRef !== undefined && answer.providerAccountRef !== account)
      || answer.expectedMoney.amountMinor !== amountMinor || answer.expectedMoney.currency !== due.currency
      || answer.observedMoney.amountMinor !== amountMinor || answer.observedMoney.currency !== due.currency) {
      return 'earlier_payment_unresolved';
    }
    return null;
  }
  async function clear(due: Due): Promise<Reason | null> {
    if (!due.consent) return 'renewal_consent_withdrawn';
    const { methodRef } = due;
    if (!due.chargeable || !methodRef) return 'payment_method_unavailable';
    // The customer's confirmation renews an overdue retry. So first name what no confirmation can repair.
    const payments = await paymentsOf(due), nothingToClose = 'references' in payments && !payments.references.length;
    if (!nothingToClose && (adapter.capabilities.close !== 'supported' || !adapter.readbackPort.close)) return 'provider_close_unsupported';
    if ('reason' in payments) return payments.reason;
    if (due.overdue) return 'retry_overdue';
    for (const reference of payments.references) {
      const reason = await close(due, reference);
      if (reason) return reason;
    }
    cleared.set(due.intentId, { ...due, methodRef, closed: payments.references });
    return null;
  }
  /** The permission and the method can change after the check. The age is judged only once, by the check. */
  async function changed(due: Due): Promise<Reason | null> {
    const current = (await read(due.subscriptionId)).find(row => row.operationId === due.operationId);
    if (!current?.consent) return 'renewal_consent_withdrawn';
    return current.chargeable && current.methodRef === due.methodRef && current.customerRef === due.customerRef ? null : 'payment_method_unavailable';
  }

  return {
    /** Under the run's lease and after the simulator's own check: names the retries that this run may send. A blocked one takes no slot. */
    async refresh() {
      cleared.clear(); blocked.clear(); fresh.clear();
      for (const id of input.simulator.freshOperationIds ?? []) fresh.add(id);
      const until = performance.now() + input.leaseSeconds * 1000 / 3;
      await openCases(until);
      await input.sale?.refresh(fresh, input.limit, until);
      for (const due of await read()) {
        if (await input.skipSubscription?.(due.subscriptionId)) continue;
        // SQL holds the other retries for the customer or for a person.
        if (due.route !== 'retry' && due.route !== 'authorized') {
          if (due.route === 'customer' && due.confirmed) blocked.set(due.operationId, due.chargeable ? 'customer_confirmation_ended' : 'payment_method_unavailable');
          else if (due.methodUnavailable) blocked.set(due.operationId, 'payment_method_unavailable');
          continue;
        }
        if (cleared.size >= input.limit || performance.now() > until) break;
        // One unreadable retry must not hold back the others.
        const reason = await clear(due).catch(() => 'earlier_payment_unresolved' as const);
        if (reason) blocked.set(due.operationId, reason);
        else fresh.add(due.operationId);
      }
    },
    /** The rows of the retries that this run held back. */
    held: () => [...blocked].map(([operationId, reason]) => ({ operationId, status: 'deferred', reason, nextStep: nextSteps[reason] })),
    retry: {
      freshOperationIds: fresh,
      ...(input.sale ? { saleRetry: { digest: input.sale.digest,
        execute: (request: RenewalExecutionRequest, deadline: string) => input.sale!.execute(request, deadline, input.payments) } } : {}),
      async readFrozenMandate(snapshot) {
        if (snapshot.settlementChannelKey !== provider) return input.simulator.readFrozenMandate(snapshot);
        if (snapshot.pricingSnapshot.pricingMode === 'net_fixed') {
          const method = await input.sale?.mandate(snapshot.subscriptionId);
          return { authorized: Boolean(method), authorizationRef: snapshot.authorizationRef, paymentMethodRef: method ?? '' };
        }
        const due = [...cleared.values()].find(row => row.subscriptionId === snapshot.subscriptionId);
        const reason = due && await changed(due);
        if (due && reason) blocked.set(due.operationId, reason);
        return { authorized: due !== undefined && !reason, authorizationRef: snapshot.authorizationRef, paymentMethodRef: due?.methodRef ?? '' };
      },
      retryInput(snapshot, row) {
        if (snapshot.settlementChannelKey !== provider) return input.simulator.retryInput(snapshot, row);
        if (snapshot.pricingSnapshot.pricingMode === 'net_fixed' && input.sale) {
          const saved = input.sale.request(row.settlementIntentId);
          return { ...input.charge(snapshot, row, saved), executionIdempotencyKey: saved.key, externalIdempotencyKey: saved.key };
        }
        const due = cleared.get(row.settlementIntentId);
        if (!due) throw new Error('starter_renewal_retry_not_checked');
        return { ...input.charge(snapshot, row, due),
          executionIdempotencyKey: `${row.identityKey}:retry:${row.retryAttempt}`,
          externalIdempotencyKey: `${row.identityKey}:${provider}:retry:${row.retryAttempt}` };
      },
      payments: {
        async execute(request) {
          if (request.recurringModel === 'sandbox') return input.simulator.payments.execute(request);
          const due = cleared.get(request.paymentIntentId);
          try {
            // The preparation is committed. Ask the provider only about a payment that the check did not close:
            // a cancelled one is final, and a short outage must not strand this retry.
            if (!due || await changed(due)) throw starterDiagnostic('starter_renewal_retry_permission_changed');
            const payments = await paymentsOf(due);
            if ('reason' in payments || !due.closed.every(reference => payments.references.includes(reference))) throw starterDiagnostic('starter_renewal_retry_history_changed');
            for (const reference of payments.references) if (!due.closed.includes(reference) && await close(due, reference)) throw starterDiagnostic('starter_renewal_retry_history_changed');
            return await input.payments.execute(request);
          } catch (error) {
            // The retry owner reports only that the row failed. No text of the provider goes into the log.
            console.error(JSON.stringify({ renewalRetry: { operationId: due?.operationId, code: starterDiagnosticCode(error) ?? 'starter_renewal_retry_failed' } }));
            throw error;
          }
        },
        readOutcome: (prepared, snapshot) => (snapshot.settlementChannelKey === provider ? input.payments : input.simulator.payments).readOutcome(prepared, snapshot),
      },
    } satisfies Retry,
  };
}
