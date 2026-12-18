import { createElement as h, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { attachDialogFocusTrap, callAdminOp, focusFirstInDialog, formatMinorMoney, isAbortedResult } from './api.ts';

interface CustomerListRow {
  readonly customerId: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly lifecycleStage: string | null;
  readonly subscriptionCount: number;
  readonly orderCount: number;
}

interface CustomerDetailPayload {
  readonly customer: {
    readonly customerId: string;
    readonly principalId: string | null;
    readonly email: string;
    readonly firstName: string | null;
    readonly lastName: string | null;
    readonly lifecycleStage: string | null;
  };
  readonly subscriptions: ReadonlyArray<{
    readonly subscriptionId: string;
    readonly status: string;
    readonly cadenceDays: number;
    readonly nextCycleAt: string | null;
  }>;
  readonly orders: ReadonlyArray<{
    readonly orderId: string;
    readonly orderNumber: string | null;
    readonly status: string;
    readonly totalMinor: number;
    readonly currency: string;
  }>;
  readonly consent: { readonly marketingEmail: boolean };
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
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<readonly CustomerListRow[]>([]);
  const [detail, setDetail] = useState<CustomerDetailPayload | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [emailReason, setEmailReason] = useState('Customer requested correction');
  const [nextDateIso, setNextDateIso] = useState('2027-02-15T12:00:00.000Z');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busyCustomerId, setBusyCustomerId] = useState<string | null>(null);
  const busy = detail !== null && busyCustomerId === detail.customer.customerId;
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
    setDetail(null);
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
    activeCustomerIdRef.current = val.customer.customerId;
    setDetail(val);
    setNewEmail(val.customer.email);
  }

  async function submitEmailCorrection(event: FormEvent) {
    event.preventDefault();
    if (!detail || busyCustomerId === detail.customer.customerId) return;
    const customerId = detail.customer.customerId;
    setBusyCustomerId(customerId);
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
      if (mountedRef.current) {
        setBusyCustomerId(current => current === customerId ? null : current);
      }
    }
  }

  async function runSubMutation(
    op: 'operator.subscriptionPause' | 'operator.subscriptionResume' | 'operator.subscriptionCancel' | 'operator.subscriptionNextDate',
    subscriptionId: string,
  ) {
    if (!detail || busyCustomerId === detail.customer.customerId) return;
    const customerId = detail.customer.customerId;
    setBusyCustomerId(customerId);
    setStatusMsg(null);
    try {
      const res = op === 'operator.subscriptionNextDate'
        ? await callAdminOp(op, { subscriptionId, nextCycleAt: nextDateIso, reason: 'Operator schedule shift', locale })
        : await callAdminOp(op, { subscriptionId, reason: 'Operator support action', locale });
      if (!mountedRef.current || activeCustomerIdRef.current !== customerId) return;
      if (!res.ok) {
        if (res.code === 'operator_required') { onUnauthorized(); return; }
        setStatusMsg(res.code);
        return;
      }
      setStatusMsg((locale as string) === 'pl' ? 'Subskrypcja zaktualizowana.' : 'Subscription updated.');
      await inspectCustomer(customerId, false);
    } finally {
      if (mountedRef.current) {
        setBusyCustomerId(current => current === customerId ? null : current);
      }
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
    statusMsg ? h('p', { role: 'status' }, statusMsg) : null,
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
        detail.subscriptions.map(sub => h('div', { key: sub.subscriptionId, className: 'panel' },
          h('p', null, `${sub.subscriptionId} · ${sub.status} · cadence ${sub.cadenceDays}d · next: ${sub.nextCycleAt ?? '—'}`),
          h('div', { className: 'actions' },
            h('button', { type: 'button', disabled: busy, onClick: () => void runSubMutation('operator.subscriptionPause', sub.subscriptionId) }, 'Pause'),
            h('button', { type: 'button', disabled: busy, onClick: () => void runSubMutation('operator.subscriptionResume', sub.subscriptionId) }, 'Resume'),
            h('button', { type: 'button', disabled: busy, onClick: () => void runSubMutation('operator.subscriptionCancel', sub.subscriptionId) }, 'Cancel'),
            h('input', {
              type: 'text',
              value: nextDateIso,
              onChange: (e: { target: { value: string } }) => setNextDateIso(e.target.value),
            }),
            h('button', { type: 'button', disabled: busy, onClick: () => void runSubMutation('operator.subscriptionNextDate', sub.subscriptionId) }, 'Shift next date'),
          ),
        )),
        h('h4', null, (locale as string) === 'pl' ? 'Zamówienia' : 'Recent orders'),
        h('ul', null,
          detail.orders.map(o => h('li', { key: o.orderId },
            `${o.orderNumber ?? o.orderId} · ${o.status} · ${formatMinorMoney(o.totalMinor, o.currency, locale)}`,
          )),
        ),
        extensions.customerDetailSlot?.({ customerId: detail.customer.customerId, locale }) ?? null,
      )
      : null,
  );
}
