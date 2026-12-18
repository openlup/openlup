import { createElement as h, useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { callAdminOp, formatMinorMoney } from './api.ts';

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

  const loadCustomers = useCallback(async () => {
    const res = await callAdminOp('operator.customersList', {
      ...(query.trim() ? { query: query.trim() } : {}),
      page: 1,
      pageSize: 25,
      locale,
    });
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setStatusMsg(res.code);
      return;
    }
    setRows((res.value as { customers: CustomerListRow[] }).customers);
  }, [locale, onUnauthorized, query]);

  useEffect(() => { void loadCustomers(); }, [loadCustomers]);

  async function inspectCustomer(customerId: string, clearStatus = true) {
    if (clearStatus) setStatusMsg(null);
    const res = await callAdminOp('operator.customerDetail', { customerId, locale });
    if (!res.ok) { setStatusMsg(res.code); return; }
    const val = res.value as CustomerDetailPayload;
    setDetail(val);
    setNewEmail(val.customer.email);
  }

  async function submitEmailCorrection(event: FormEvent) {
    event.preventDefault();
    if (!detail) return;
    const res = await callAdminOp('operator.customerCorrectEmail', {
      customerId: detail.customer.customerId,
      newEmail: newEmail.trim(),
      reason: emailReason.trim() || 'correction',
      locale,
    });
    if (!res.ok) { setStatusMsg(res.code); return; }
    const val = res.value as { email: string; sessionsRevoked: boolean };
    setStatusMsg(`Email updated to ${val.email} (sessions revoked: ${String(val.sessionsRevoked)})`);
    await loadCustomers();
    await inspectCustomer(detail.customer.customerId, false);
  }

  async function runSubMutation(
    op: 'operator.subscriptionPause' | 'operator.subscriptionResume' | 'operator.subscriptionCancel' | 'operator.subscriptionNextDate',
    subscriptionId: string,
  ) {
    setStatusMsg(null);
    const res = op === 'operator.subscriptionNextDate'
      ? await callAdminOp(op, { subscriptionId, nextCycleAt: nextDateIso, reason: 'Operator schedule shift', locale })
      : await callAdminOp(op, { subscriptionId, reason: 'Operator support action', locale });
    if (!res.ok) { setStatusMsg(res.code); return; }
    setStatusMsg((locale as string) === 'pl' ? 'Subskrypcja zaktualizowana.' : 'Subscription updated.');
    if (detail) await inspectCustomer(detail.customer.customerId, false);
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
      ? h('aside', { className: 'panel', 'data-testid': 'admin-customer-drawer' },
        h('div', { className: 'actions' },
          h('h3', null, detail.customer.email),
          h('button', { type: 'button', className: 'button secondary', onClick: () => setDetail(null) }, (locale as string) === 'pl' ? 'Zamknij' : 'Close'),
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
          h('button', { type: 'submit' }, (locale as string) === 'pl' ? 'Zapisz e-mail i unieważnij sesje' : 'Correct email & revoke sessions'),
        ),
        h('h4', null, (locale as string) === 'pl' ? 'Subskrypcje' : 'Subscriptions'),
        detail.subscriptions.map(sub => h('div', { key: sub.subscriptionId, className: 'panel' },
          h('p', null, `${sub.subscriptionId} · ${sub.status} · cadence ${sub.cadenceDays}d · next: ${sub.nextCycleAt ?? '—'}`),
          h('div', { className: 'actions' },
            h('button', { type: 'button', onClick: () => void runSubMutation('operator.subscriptionPause', sub.subscriptionId) }, 'Pause'),
            h('button', { type: 'button', onClick: () => void runSubMutation('operator.subscriptionResume', sub.subscriptionId) }, 'Resume'),
            h('button', { type: 'button', onClick: () => void runSubMutation('operator.subscriptionCancel', sub.subscriptionId) }, 'Cancel'),
            h('input', {
              type: 'text',
              value: nextDateIso,
              onChange: (e: { target: { value: string } }) => setNextDateIso(e.target.value),
            }),
            h('button', { type: 'button', onClick: () => void runSubMutation('operator.subscriptionNextDate', sub.subscriptionId) }, 'Shift next date'),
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
