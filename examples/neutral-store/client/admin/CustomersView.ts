import { SupportRequests } from './SupportRequests.ts';
import { exceptionLink } from './ExceptionsView.ts';
import { createElement as h, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { act, createBrowserIdentifier, browserIdentifierUnavailable, uncertainAction, type OperationInput, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { adminTarget, clearAdminTarget, attachDialogFocusTrap, callAdminOp, focusFirstInDialog, formatMinorMoney, isAbortedResult } from './api.ts';

type CustomerListRow = OperationValue<'operator.customersList'>['customers'][number];
type CustomerDetailPayload = OperationValue<'operator.customerDetail'>;

type Subscription = CustomerDetailPayload['subscriptions'][number];
type ChangeOperation = 'operator.subscriptionPause' | 'operator.subscriptionResume' | 'operator.subscriptionCancel' | 'operator.subscriptionNextDate';
type Change = { [K in ChangeOperation]: { operation: K; input: OperationInput<K> } }[ChangeOperation];

type PendingAction = 'busy' | (Change & { key: string });

function retryLabel(change: Change, pl: boolean) {
  switch (change.operation) {
    case 'operator.subscriptionPause': return pl ? 'Wstrzymaj' : 'Pause';
    case 'operator.subscriptionResume': return pl ? 'Wznów' : 'Resume';
    case 'operator.subscriptionCancel': return pl ? 'Anuluj subskrypcję' : 'Cancel subscription';
    case 'operator.subscriptionNextDate': return (pl ? 'Przesuń termin na ' : 'Shift next date to ') + change.input.nextCycleAt;
  }
}

function SubscriptionControls({ sub, busy, locale, send, onUnauthorized }: {
  onUnauthorized: () => void;
  sub: Subscription; busy: boolean; locale: Locale; send: (change: Change) => void;
}) {
  const pl = (locale as string) === 'pl';
  const [showRequests, setShowRequests] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [reason, setReason] = useState('');
  const [nextDate, setNextDate] = useState('');
  const target = new Date(nextDate + 'Z');
  const [confirmed, setConfirmed] = useState(false);
  const input = { subscriptionId: sub.subscriptionId, revision: sub.revision, reason: reason.trim(), locale };
  const disabled = busy || !input.reason;
  const active = sub.status === 'active';
  return h('div', { className: 'panel', 'data-agreement': sub.subscriptionId },
    exceptionLink('subscription', sub.subscriptionId, pl),
    h('p', null, `${sub.subscriptionId} · ${sub.status} · ${sub.cadenceDays} d · ${pl ? 'Następny cykl' : 'Next cycle'}: ${active && sub.nextCycleAt ? sub.nextCycleAt : '—'}`),
    active && h('button', { type: 'button', 'aria-expanded': showRequests, disabled: busy || reviewing,
      onClick: () => setShowRequests(!showRequests) }, pl ? 'Prośby o zmianę terminu' : 'Shipment date requests'),
    active && showRequests && h(SupportRequests, { dateFor: sub.subscriptionId, pl, onUnauthorized,
      busy: busy || reviewing, setBusy: setReviewing }),
    active || sub.status === 'paused' ? h('fieldset', { disabled: busy || reviewing },
      h('legend', null, pl ? 'Zmień subskrypcję' : 'Change subscription'),
      h('label', null, pl ? 'Powód zmiany' : 'Reason for change', h('input', {
        required: true, maxLength: 500, value: reason,
        onChange: (e: { target: { value: string } }) => { setReason(e.target.value); setConfirmed(false); },
      })),
      h('div', { className: 'actions' },
        h('button', { type: 'button', disabled,
          onClick: () => send({ operation: active ? 'operator.subscriptionPause' : 'operator.subscriptionResume', input }),
        }, active ? (pl ? 'Wstrzymaj' : 'Pause') : (pl ? 'Wznów' : 'Resume')),
        active ? h('label', null, pl ? 'Nowa data i godzina (UTC)' : 'New date and time (UTC)', h('input', {
          type: 'datetime-local', value: nextDate, onChange: (e: { target: { value: string } }) => setNextDate(e.target.value),
        })) : null,
        active ? h('button', { type: 'button', disabled: disabled || !Number.isFinite(target.getTime()),
          onClick: () => send({ operation: 'operator.subscriptionNextDate', input: { ...input, nextCycleAt: target.toISOString() } }),
        }, pl ? 'Przesuń termin' : 'Shift next date') : null,
      ),
      h('label', null, h('input', { type: 'checkbox', checked: confirmed,
        onChange: (e: { target: { checked: boolean } }) => setConfirmed(e.target.checked),
      }), pl ? 'Potwierdzam zakończenie kolejnych odnowień tej subskrypcji' : 'I confirm stopping future renewals for this subscription'),
      h('button', { type: 'button', disabled: disabled || !confirmed,
        onClick: () => send({ operation: 'operator.subscriptionCancel', input: { ...input, confirmed: true } }),
      }, pl ? 'Anuluj subskrypcję' : 'Cancel subscription'),
    ) : null,
  );
}

export function CustomersView({
  locale,
  extensions,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly extensions: AdminWorkspaceExtensions;
  readonly onUnauthorized: () => void;
}) {
  const pl = (locale as string) === 'pl';
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<readonly CustomerListRow[]>([]);
  const [detail, setDetail] = useState<CustomerDetailPayload | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [emailReason, setEmailReason] = useState('Customer requested correction');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  // A drawer can close or switch customers before an action returns.
  const [pending, setPending] = useState<ReadonlyMap<string, PendingAction>>(new Map());
  const action = detail ? pending.get(detail.customer.customerId) : undefined;
  const busy = action === 'busy';
  const retry = busy ? undefined : action;

  function setCustomerAction(customerId: string, value?: PendingAction) {
    setPending(current => {
      const next = new Map(current);
      if (value) next.set(customerId, value);
      else next.delete(customerId);
      return next;
    });
  }
  const mountedRef = useRef(true);
  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const activeCustomerIdRef = useRef<string | null>(null);
  const triggerFocusRef = useRef<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const target = adminTarget('customer');
    if (target) void inspectCustomer(target);
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  const closeDrawer = useCallback(() => {
    detailAbortRef.current?.abort();
    detailSeqRef.current += 1;
    activeCustomerIdRef.current = null;
    clearAdminTarget();
    setDetail(null);
    setStatusMsg(null);
  }, []);

  const isDrawerOpen = Boolean(detail);
  useEffect(() => {
    if (!isDrawerOpen || !drawerRef.current) return;
    return attachDialogFocusTrap(drawerRef.current, closeDrawer, {
      restoreFocusTo: () => triggerFocusRef.current,
    });
  }, [isDrawerOpen, closeDrawer]);

  const activeDetailId = detail?.customer.customerId ?? null;
  useEffect(() => {
    if (!activeDetailId || !drawerRef.current) return;
    focusFirstInDialog(drawerRef.current);
  }, [activeDetailId]);

  const loadCustomers = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listSeqRef.current;
    const res = await callAdminOp('operator.customersList', {
      ...(query.trim() ? { query: query.trim() } : {}),
      page: 1,
      pageSize: 25,
      locale,
    }, { signal: controller.signal });
    if (!mountedRef.current || listSeqRef.current !== seq || isAbortedResult(res, controller.signal)) return;
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setRows([]);
      setStatusMsg(res.code);
      return;
    }
    setRows((res.value as { customers: CustomerListRow[] }).customers);
  }, [locale, onUnauthorized, query]);

  useEffect(() => { void loadCustomers(); }, [loadCustomers]);

  async function inspectCustomer(customerId: string, clearStatus = true) {
    if (clearStatus) {
      triggerFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setStatusMsg(null);
      if (activeCustomerIdRef.current !== customerId) {
        activeCustomerIdRef.current = null;
        setDetail(null);
      }
    }
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const seq = ++detailSeqRef.current;
    const res = await callAdminOp('operator.customerDetail', { customerId, locale }, { signal: controller.signal });
    if (!mountedRef.current || detailSeqRef.current !== seq || isAbortedResult(res, controller.signal)) return;
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setStatusMsg(res.code);
      return;
    }
    const val = res.value as CustomerDetailPayload;
    if (val.customer.customerId !== customerId) { setStatusMsg('starter_response_invalid'); return; }
    activeCustomerIdRef.current = val.customer.customerId;
    setDetail(val);
    setNewEmail(val.customer.email);
  }

  async function submitEmailCorrection(event: FormEvent) {
    event.preventDefault();
    if (!detail || busy) return;
    const customerId = detail.customer.customerId;
    setCustomerAction(customerId, 'busy');
    try {
      const res = await callAdminOp('operator.customerCorrectEmail', {
        customerId,
        newEmail: newEmail.trim(),
        reason: emailReason.trim() || 'correction',
        locale,
      });
      if (!mountedRef.current || activeCustomerIdRef.current !== customerId) return;
      if (!res.ok) {
        if (res.code === 'operator_required') { onUnauthorized(); return; }
        setStatusMsg(res.code);
        return;
      }
      const val = res.value as { email: string; sessionsRevoked: boolean };
      setStatusMsg(`Email updated to ${val.email} (sessions revoked: ${String(val.sessionsRevoked)})`);
      await loadCustomers();
      if (mountedRef.current && activeCustomerIdRef.current === customerId) {
        await inspectCustomer(customerId, false);
      }
    } finally {
      if (mountedRef.current) setCustomerAction(customerId, retry);
    }
  }

  async function runSubMutation(change: Change, key = createBrowserIdentifier()) {
    if (!detail || busy) return;
    if (!key) { setStatusMsg(browserIdentifierUnavailable); return; }
    const customerId = detail.customer.customerId;
    setCustomerAction(customerId, 'busy');
    setStatusMsg(null);
    let unresolved: PendingAction | undefined;
    try {
      const res = await act(change.operation, change.input, key);
      if (uncertainAction(res)) {
        unresolved = { ...change, key };
        return;
      }
      if (!mountedRef.current || activeCustomerIdRef.current !== customerId) return;
      if (!res.ok) {
        if (res.code === 'operator_required') { onUnauthorized(); return; }
        const stale = res.code === 'starter_subscription_stale';
        const payment = ['subscription_command_payment_blocked', 'subscription_lifecycle_payment_blocked', 'subscription_command_operation_busy'].includes(res.code);
        const advice = stale ? (pl ? 'Sprawdź aktualny stan.' : 'Review the latest subscription.')
          : payment ? (pl ? 'Sprawdź płatność oraz metodę płatności.' : 'Check the payment and saved method.')
            : (pl ? 'Sprawdź stan i termin odnowienia.' : 'Check the status and renewal date.');
        setStatusMsg(`${advice} (${res.code})`);
        if (stale) await inspectCustomer(customerId, false);
        return;
      }
      setStatusMsg(res.value.updated ? (pl ? 'Subskrypcja zaktualizowana.' : 'Subscription updated.')
        : (pl ? 'Termin bez zmian.' : 'Date unchanged.'));
      await inspectCustomer(customerId, false);
    } finally {
      if (mountedRef.current) setCustomerAction(customerId, unresolved);
    }
  }

  return h('section', { className: 'panel', 'data-testid': 'admin-customers-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Klienci i subskrypcje' : 'Customers & Subscriptions'),
    h('form', {
      className: 'actions',
      onSubmit: (e: FormEvent) => { e.preventDefault(); void loadCustomers(); },
    },
      h('input', {
        type: 'search',
        value: query,
        onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
        placeholder: (locale as string) === 'pl' ? 'Szukaj po e-mail lub imieniu…' : 'Search email or name…',
      }),
      h('button', { type: 'submit' }, (locale as string) === 'pl' ? 'Szukaj' : 'Search'),
    ),
    !detail && statusMsg ? h('p', { role: 'status' }, statusMsg) : null,
    h('ul', { 'data-testid': 'admin-customers-list' },
      rows.map(row => h('li', { key: row.customerId },
        `${row.email} (${row.firstName ?? ''} ${row.lastName ?? ''}) · subs: ${row.subscriptionCount} · orders: ${row.orderCount} `,
        h('button', {
          type: 'button',
          'data-testid': `inspect-customer-${row.customerId}`,
          onClick: () => void inspectCustomer(row.customerId),
        }, (locale as string) === 'pl' ? 'Otwórz' : 'Inspect'),
      )),
    ),
    detail
      ? h('aside', {
        ref: drawerRef,
        className: 'panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': `Customer ${detail.customer.email}`,
        'data-testid': 'admin-customer-drawer',
      },
        h('div', { className: 'actions' },
          h('h3', null, detail.customer.email),
          h('button', { type: 'button', className: 'button secondary', onClick: closeDrawer }, (locale as string) === 'pl' ? 'Zamknij' : 'Close'),
        ),
        h('p', null, (pl ? 'Zgoda na e-mail marketingowy' : 'Marketing email consent') + ' · ',
          detail.consent.marketingEmail === null ? (pl ? 'Nieznana' : 'Unknown')
            : detail.consent.marketingEmail ? (pl ? 'Tak' : 'Yes') : (pl ? 'Nie' : 'No')),
        exceptionLink('customer', detail.customer.customerId, pl),
        h('a', { href: '?support=' + detail.customer.customerId + '#customers' }, pl ? 'Obsługa klienta' : 'Customer support'),
        h('form', { onSubmit: submitEmailCorrection, 'data-testid': 'customer-email-correction-form' },
          h('label', null,
            (locale as string) === 'pl' ? 'Korekta adresu e-mail' : 'Correct customer email',
            h('input', {
              type: 'email',
              required: true,
              value: newEmail,
              onChange: (e: { target: { value: string } }) => setNewEmail(e.target.value),
            }),
          ),
          h('input', {
            type: 'text',
            required: true,
            value: emailReason,
            onChange: (e: { target: { value: string } }) => setEmailReason(e.target.value),
          }),
          h('button', { type: 'submit', disabled: busy }, (locale as string) === 'pl' ? 'Zapisz e-mail i unieważnij sesje' : 'Correct email & revoke sessions'),
        ),
        h('h4', null, (locale as string) === 'pl' ? 'Subskrypcje' : 'Subscriptions'),
        statusMsg ? h('p', { role: 'status' }, statusMsg) : null,
        retry ? h('div', null,
          h('p', { role: 'status' }, pl ? 'Brak potwierdzenia. ' : 'No confirmation received. ',
            retryLabel(retry, pl), ' · ', retry.input.subscriptionId, ' · ', retry.input.reason),
          h('button', { type: 'button', onClick: () => void runSubMutation(retry, retry.key) },
            pl ? 'Ponów to samo żądanie' : 'Retry same request'),
        ) : null,
        detail.subscriptions.map(sub => h(SubscriptionControls, {
          key: sub.subscriptionId + sub.revision, sub, busy: busy || Boolean(retry), locale, onUnauthorized,
          send: change => void runSubMutation(change),
        })),
        h('h4', null, (locale as string) === 'pl' ? 'Zamówienia' : 'Recent orders'),
        h('ul', null,
          detail.orders.map(o => h('li', { key: o.orderId },
            h('a', { href: '?order=' + o.orderId }, o.orderNumber ?? o.orderId),
            ` · ${o.status} · ${formatMinorMoney(o.totalMinor, o.currency, locale)}`,
          )),
        ),
        extensions.customerDetailSlot?.({ customerId: detail.customer.customerId, locale }) ?? null,
      )
      : null,
  );
}
