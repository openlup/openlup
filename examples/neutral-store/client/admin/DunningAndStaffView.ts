import { createElement as h, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { isOperationValue, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import { adminTarget, callAdminOp, formatMinorMoney, isAbortedResult } from './api.ts';

type DunningItem = OperationValue<'operator.dunningList'>['items'][number];
type StaffItem = OperationValue<'operator.adminList'>['operators'][number];

export function DunningView({
  locale,
  onUnauthorized,
  canRetry,
}: {
  readonly locale: Locale;
  readonly canRetry: boolean;
  readonly onUnauthorized: () => void;
}) {
  const pl = (locale as string) === 'pl';
  const supportFor = adminTarget('renewal');
  const [items, setItems] = useState<readonly DunningItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const queuedAttempts = useRef(new Map<string, number>());
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? null : new AbortController();
    const effective = signal ?? controller!.signal;
    if (controller) {
      abortRef.current?.abort();
      abortRef.current = controller;
    }
    setFailed(false);
    setItems(null);
    if (!supportFor && new URLSearchParams(location.search).has('renewal')) return setFailed(true);
    const res = await callAdminOp('operator.dunningList', {
      page, pageSize: 25, includePayment: true, locale, ...(supportFor && { supportFor }),
    }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    if (!res.ok || !isOperationValue('operator.dunningList', res.value)) return setFailed(true);
    if (supportFor && (res.value.items.length > 1 || res.value.items.some(item =>
      item.operationId !== supportFor || !item.support || !item.originalPayment))) return setFailed(true);
    setTotal(res.value.totalCount);
    setItems(res.value.items.map(item => {
      // Only a stale offer to retry the same attempt needs masking. Keep fresh evidence visible.
      if (queuedAttempts.current.get(item.operationId) === item.attemptCount
        && item.retryEligible && item.state === 'retry_scheduled' && !item.netFixed)
        return { ...item, state: 'retry_queued', issue: 'unresolved' as const, retryEligible: false, nextRetryAt: null };
      queuedAttempts.current.delete(item.operationId);
      return item;
    }));
  }, [locale, onUnauthorized, page, supportFor]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function queueLink({ operationId, subscriptionId, attemptCount, originalPayment, support }: DunningItem) {
    if (busy || !originalPayment || !attemptCount || support?.link !== 'eligible') return;
    setBusy(true);
    const res = await callAdminOp('operator.recovery', {
      customerRef: support.customerRef, caseRef: support.caseRef, locale,
      renewal: { operationId, subscriptionId, orderId: originalPayment.orderId, expectedAttempt: attemptCount },
    });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok && isOperationValue('operator.recovery', res.value)
      ? (pl ? 'Zlecono wysyłkę. Sprawdź doręczenie i płatność osobno.' : 'Link queued. Verify delivery and payment separately.')
      : (pl ? 'Nie potwierdzono wysyłki. Sprawdź sprawę i płatność.' : 'Queue result unconfirmed. Check the case and payment.'));
    await load();
  }

  async function retry({ operationId, attemptCount }: DunningItem) {
    if (busy || !canRetry || !attemptCount) return;
    setBusy(true);
    const res = await callAdminOp('operator.dunningRetry', { operationId, locale, expectedAttempt: attemptCount });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    if (!res.ok) {
      setMsg(pl ? 'Sprawdź aktualny stan odnowienia przed kolejną próbą.' : 'Review the current renewal status before retrying.');
      await load();
      return;
    }
    if (!isOperationValue('operator.dunningRetry', res.value) || res.value.operationId !== operationId) {
      setMsg(pl ? 'Nie udało się potwierdzić wyniku.' : 'Could not confirm the retry outcome.');
    } else {
      if (res.value.queued) queuedAttempts.current.set(operationId, attemptCount);
      setMsg(res.value.queued ? (pl ? 'Próbę zlecono. Sprawdź wynik na zamówieniu.' : 'Retry queued. Verify the result on the order.') : res.value.status);
    }
    await load();
  }

  const loading = !failed && !items;
  const unknown = pl ? 'brak danych' : 'unknown';
  const states: Record<string, string> = {
    delivery_hold: pl ? 'Sprawdź poprzednią dostawę' : 'Review prior delivery',
    retry_scheduled: pl ? 'Próba zaplanowana' : 'Retry scheduled',
    retry_processing: pl ? 'Weryfikacja płatności' : 'Payment under review',
    retry_queued: pl ? 'Płatność oczekuje' : 'Payment pending',
    refused: pl ? 'Odmowa' : 'Refused',
    review_required: pl ? 'Wymaga weryfikacji' : 'Review required',
  };
  function guidance(item: DunningItem) {
    if (item.sale?.collection === 'received') return pl ? 'Płatność przyjęta. Sprawdź księgowanie podatku. Nie ponawiaj płatności.'
      : 'Payment received, tax review pending. Check the tax posting. Do not retry payment.';
    if (item.escalation || item.failureCode === 'prepared_timeout_escalated') {
      return pl
        ? 'Automatyczne sprawdzanie zatrzymane po przekroczeniu limitu czasu. Sprawdź płatność u dostawcy i nie ponawiaj.'
        : 'Automatic polling stopped after timeout. Reconcile the payment at the provider and do not retry.';
    }
    if (item.sale?.action === 'reconcile') return pl
      ? 'Sprawdź tę próbę na pierwotnym koncie dostawcy. Nie ponawiaj płatności.'
      : 'Reconcile this attempt on the original provider account. Do not retry payment.';
    if (item.sale?.action === 'verify') return pl ? 'Przed ewentualną próbą system sprawdzi płatność i podatek. Nie pobieraj płatności ręcznie.'
      : 'The job must verify payment and tax before any attempt. Do not collect manually.';
    if (item.issue === 'unresolved') return pl ? 'Sklep sam pyta dostawcę płatności o wynik. Nie ponawiaj.' : 'The store asks the payment provider for the result. Do not retry.';
    if (item.sale && ['verification_failed', 'evidence_unverified'].includes(item.sale.reason)) return pl
      ? 'Sprawdź płatność i dowody podatkowe. Nie pobieraj płatności ręcznie.'
      : 'Check payment and tax evidence. Do not collect manually.';
    if (item.netFixed) return pl ? 'Ręcznie sprawdź zamówienie, podatek i płatność. Bez automatycznej próby.' : 'Manually review the order, tax and payment. Automatic retry excluded.';
    if (item.nextRetryAt) return (pl ? 'Najbliższa możliwa próba' : 'Next eligible attempt') + ' ' + new Date(item.nextRetryAt).toLocaleString(locale, { timeZoneName: 'short' });
    return {
      confirmation: pl ? 'Klient musi potwierdzić płatność.' : 'Ask the customer to confirm payment.',
      method: pl ? 'Poproś klienta o aktualizację metody płatności.' : 'Ask the customer to update the payment method.',
      final: pl ? 'Nie ponawiaj tą metodą.' : 'Do not retry this payment method.',
      delivery: pl ? 'Sprawdź wynik poprzedniej dostawy.' : 'Verify the previous delivery.',
      stock: pl ? 'Sprawdź dostępność towaru.' : 'Check stock availability.',
      tax: pl ? 'Sprawdź wyliczenie podatku.' : 'Check the tax calculation.',
      transient: pl ? 'Sprawdź historię prób.' : 'Review the retry history.',
      unclassified: pl ? 'Sprawdź powód odmowy.' : 'Review the refusal reason.',
    }[item.issue];
  }
  return h('section', { className: 'panel', 'data-testid': 'admin-dunning-view' },
    h('h2', null, pl ? 'Windykacja i ponawianie płatności' : 'Dunning & Failed Renewals'),
    supportFor && h('a', { href: '?dunning' }, pl ? 'Wszystkie odnowienia' : 'All renewals'),
    !supportFor && !canRetry ? h('p', null, pl ? 'Nie skonfigurowano ręcznego ponawiania.' : 'Manual retry is not connected.') : null,
    msg ? h('p', { role: 'status' }, msg) : null,
    loading ? h('p', { role: 'status' }, pl ? 'Wczytywanie odnowień…' : 'Loading renewals…') : null,
    failed ? h('div', null,
      h('p', { role: 'alert' }, supportFor
        ? (pl ? 'Nie udało się otworzyć sprawy. Sprawdź uprawnienia do komunikacji.' : 'Cannot open case. Check communications access.')
        : (pl ? 'Nie udało się pobrać odnowień.' : 'Could not load renewals.')),
      h('button', { type: 'button', onClick: () => void load() }, pl ? 'Spróbuj ponownie' : 'Try again')) : null,
    items ? h('button', { type: 'button', disabled: busy, onClick: () => { setMsg(null); void load(); } },
      pl ? 'Odśwież odnowienia' : 'Refresh renewals') : null,
    items?.length === 0 ? h('p', null, supportFor
      ? (pl ? 'Sprawa jest już niedostępna. Sprawdź płatność.' : 'Case no longer available. Check the payment.')
      : (pl ? 'Brak odnowień do sprawdzenia.' : 'No renewals need attention.')) : null,
    h('ul', null,
      items?.map(item => h('li', { key: item.operationId },
        `${item.customerEmail ?? item.subscriptionId} · ${states[item.state] ?? item.state} · ${item.failureCode ?? unknown} · `,
        `${pl ? 'próby' : 'attempts'}: ${item.attemptCount ?? unknown} · `,
        h('p', null, `${pl ? 'Numer odnowienia' : 'Renewal reference'} ${item.operationId}`),
        item.originalPayment ? h('p', null,
          pl ? 'Pierwotna kwota odnowienia' : 'Original renewal amount', ' · ',
          formatMinorMoney(item.originalPayment.amountMinor, item.originalPayment.currency, locale), ' · ',
          h('a', { href: '?order=' + item.originalPayment.orderId },
            pl ? 'Sprawdź płatność w zamówieniu' : 'Inspect payment on the order')) : null,
        item.automaticRetryLimit && !item.netFixed && item.attemptCount
          ? h('p', null, pl ? `Limit automatycznych ponowień: ${item.automaticRetryLimit}.` : `Automatic retry limit: ${item.automaticRetryLimit}.`) : null,
        h('p', null, guidance(item)),
        item.sale ? h('details', null,
          h('summary', null, pl ? 'Szczegóły decyzji' : 'Decision details'),
          h('p', null, pl ? 'Powód' : 'Reason', ' · ', h('code', null, item.sale.reason)),
          h('p', null, pl ? 'Kto i co robi' : 'Actor and action', ' · ', h('code', null, item.sale.actor), ' · ', h('code', null, item.sale.action)),
          h('p', null, pl ? 'Płatność i podatek' : 'Payment and tax', ' · ', h('code', null, item.sale.collection), ' · ', h('code', null, item.sale.tax)),
          h('p', null, pl ? 'Zobowiązanie' : 'Obligation', ' · ', h('code', null, item.sale.obligationId)),
          h('p', null, pl ? 'Wersja decyzji' : 'Decision revision', ' · ', h('code', { style: { overflowWrap: 'anywhere' } }, item.sale.revision))) : null,
        item.escalation ? h('p', null,
          `${pl ? 'Eskalowano' : 'Escalated'} ${new Date(item.escalation.escalatedAt).toLocaleString(locale, { timeZoneName: 'short' })} · ${item.escalation.reason}`) : null,
        !supportFor && item.originalPayment && item.attemptCount && !item.netFixed
          ? h('a', { href: '?renewal=' + item.operationId }, pl ? 'Otwórz sprawę płatności' : 'Open payment case') : null,
        supportFor && item.support && h('div', null,
          h('p', null, pl ? 'Sprawa ' : 'Case ', item.support.caseRef, ' · ',
            h('a', { href: '?customer=' + item.support.customerRef }, pl ? 'Subskrypcja ' : 'Subscription ', item.subscriptionId)),
          item.support.link === 'eligible' ? h('div', null,
            h('p', null, pl ? 'Klient decyduje o ponowieniu płatności. Link nie pobiera pieniędzy.'
              : 'The buyer decides whether to retry. Sending a link does not charge the buyer.'),
            h('button', { type: 'button', disabled: busy, onClick: () => void queueLink(item) },
              pl ? 'Zleć wysłanie linku' : 'Queue recovery link'))
            : h('p', null, item.support.link === 'existing'
              ? (pl ? 'Link już istnieje. Sprawdź doręczenie.' : 'A link already exists. Verify delivery.')
              : item.support.link === 'confirmed' ? (pl ? 'Klient już potwierdził płatność. Spróbuje ją pobrać najbliższe uruchomienie odnowień.' : 'The customer has already confirmed. The next run tries to charge.')
              : (pl ? 'Nie można wystawić linku. Sprawdź sprawę i płatność.' : 'Link unavailable. Review the case and payment.'))),
        !supportFor && canRetry && item.retryEligible && !item.netFixed && item.issue !== 'unresolved' ? h('button', {
          type: 'button',
          disabled: busy,
          'data-testid': `dunning-retry-${item.operationId}`,
          onClick: () => void retry(item),
        }, pl ? 'Ponów próbę' : 'Retry renewal') : null,
      )),
    ),
    page > 1 ? h('button', { type: 'button', disabled: busy || loading, onClick: () => setPage(page - 1) }, pl ? 'Poprzednia' : 'Previous') : null,
    page * 25 < total ? h('button', { type: 'button', disabled: busy || loading, onClick: () => setPage(page + 1) }, pl ? 'Następna' : 'Next') : null,
  );
}

export function StaffAccessView({
  locale,
  onUnauthorized,
  canInvite,
  canRemove,
  principalId,
}: {
  readonly locale: Locale;
  readonly canInvite: boolean;
  readonly canRemove: boolean;
  readonly principalId: string;
  readonly onUnauthorized: () => void;
}) {
  const [operators, setOperators] = useState<readonly StaffItem[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'distributor'>('admin');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? null : new AbortController();
    const effective = signal ?? controller!.signal;
    if (controller) {
      abortRef.current?.abort();
      abortRef.current = controller;
    }
    const res = await callAdminOp('operator.adminList', { locale }, { signal: effective });
    if (!mountedRef.current || isAbortedResult(res, effective)) return;
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMsg(res.code);
      return;
    }
    setOperators((res.value as { operators: StaffItem[] }).operators);
  }, [locale, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function submitInvite(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.adminInvite', { email: inviteEmail.trim(), role: inviteRole, locale });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok ? `Invited ${inviteEmail.trim()} (${inviteRole})` : res.code);
    if (res.ok) { setInviteEmail(''); await load(); }
  }

  async function removeOperator(principalId: string) {
    if (busy) return;
    setBusy(true);
    const res = await callAdminOp('operator.adminRemove', { principalId, reason: 'Revoked from Staff Access panel', locale });
    if (!mountedRef.current) return;
    setBusy(false);
    if (!res.ok && res.code === 'operator_required') return onUnauthorized();
    setMsg(res.ok ? `Operator revoked & sessions invalidated` : res.code);
    if (res.ok) await load();
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-staff-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Personel i uprawnienia' : 'Staff & Access'),
    !canRemove ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano odbierania dostępu.' : 'Access revocation is not connected.') : null,
    !canInvite ? h('p', null, (locale as string) === 'pl' ? 'Nie skonfigurowano zaproszeń.' : 'Invitations are not connected.') :
    h('form', { onSubmit: submitInvite, className: 'actions', 'data-testid': 'admin-invite-form' },
      h('input', {
        type: 'email',
        required: true,
        value: inviteEmail,
        onChange: (e: { target: { value: string } }) => setInviteEmail(e.target.value),
        placeholder: 'teammate@example.test',
      }),
      h('select', {
        value: inviteRole,
        onChange: (e: { target: { value: string } }) => setInviteRole(e.target.value as 'admin' | 'distributor'),
      },
        h('option', { value: 'admin' }, 'admin'),
        h('option', { value: 'distributor' }, 'distributor'),
      ),
      h('button', { type: 'submit', disabled: busy }, (locale as string) === 'pl' ? 'Zaproś operatora' : 'Invite operator'),
    ),
    msg ? h('p', { role: 'status' }, msg) : null,
    h('ul', null,
      operators.map(op => h('li', { key: op.principalId },
        `${op.email} · ${op.role} · ${op.membershipState} `,
        canRemove && op.principalId !== principalId && op.membershipState !== 'revoked'
          ? h('button', {
            type: 'button',
            disabled: busy,
            onClick: () => void removeOperator(op.principalId),
          }, (locale as string) === 'pl' ? 'Odbierz dostęp' : 'Revoke')
          : null,
      )),
    ),
  );
}
