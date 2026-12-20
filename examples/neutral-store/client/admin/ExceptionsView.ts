import { createElement as h, useEffect, useState } from 'react';
import { isOperationValue, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import { callAdminOp, isAbortedResult } from './api.ts';

type Page = OperationValue<'operator.exceptionsList'>;
const labels = {
  payment: ['Payment uncertain', 'Niepewna płatność'],
  net_review: ['Review renewal tax and payment manually', 'Sprawdź ręcznie podatek i płatność odnowienia'],
  activation: ['Incomplete activation', 'Niepełna aktywacja'],
  delivery: ['Delivery failed', 'Nieudana dostawa'],
  stock: ['Waiting for stock', 'Brak towaru'],
  hold: ['Shipment on hold', 'Wstrzymana wysyłka'],
  refund: ['Refund discrepancy', 'Rozbieżność zwrotu płatności'],
  document: ['Document failure', 'Błąd dokumentu'],
  payments: ['Payments', 'Płatności'],
  subscriptions: ['Subscriptions', 'Subskrypcje'],
  fulfillment: ['Fulfillment', 'Realizacja'],
  accounting: ['Accounting', 'Księgowość'],
};

export function exceptionLink(kind: 'order' | 'customer' | 'subscription', id: string, pl: boolean) {
  return h('a', { href: '?exceptions=' + kind + '&caseId=' + encodeURIComponent(id) },
    pl ? 'Sprawdź wyjątki' : 'Review exceptions');
}

export function ExceptionsView({ locale, onUnauthorized }: { locale: Locale; onUnauthorized: () => void }) {
  const pl = (locale as string) === 'pl';
  const lang = pl ? 1 : 0;
  const [request, setRequest] = useState<{ after: Page['next'] }>({ after: null });
  const [page, setPage] = useState<Page | 'loading' | 'error'>('loading');
  const params = new URLSearchParams(location.search);
  const kind = params.get('exceptions') || null, id = params.get('caseId');
  useEffect(() => {
    const controller = new AbortController(); const { signal } = controller;
    const scope = kind === null ? undefined : { kind, id };
    void callAdminOp('operator.exceptionsList', { scope, after: request.after ?? undefined }, { signal }).then(res => {
      if (isAbortedResult(res, signal)) return;
      if (!res.ok && res.code === 'operator_required') return onUnauthorized();
      setPage(res.ok && isOperationValue('operator.exceptionsList', res.value) ? res.value : 'error');
    }).catch(() => { if (!signal.aborted) setPage('error'); });
    return () => controller.abort();
  }, [request, kind, id, onUnauthorized]);

  function load(after: Page['next']) {
    setPage('loading');
    setRequest({ after });
  }
  return h('section', { className: 'panel' },
    h('h2', null, pl ? 'Wyjątki do sprawdzenia' : 'Support exceptions'),
    kind && h('p', null, id, ' · ', h('a', { href: '?exceptions' }, pl ? 'Wszystkie wyjątki' : 'All exceptions')),
    h('button', { type: 'button', disabled: page === 'loading', onClick: () => load(null) }, pl ? 'Odśwież od początku' : 'Refresh from start'),
    page === 'loading' ? h('p', { role: 'status' }, pl ? 'Ładowanie…' : 'Loading…')
      : page === 'error' ? h('p', { role: 'alert' }, pl ? 'Kolejka jest niedostępna.' : 'Exception queue unavailable.')
      : h('div', null,
        !page.items.length && h('p', null, pl ? 'Brak wyjątków na tej stronie.' : 'No exceptions on this page.'),
        ...page.items.map(row => h('article', { key: row.reference },
          h('h3', null, row.priority, ' · ', labels[row.kind][lang]),
          h('p', null, labels[row.team][lang], pl ? ' · Termin ' : ' · Due ',
            h('time', { dateTime: row.dueAt }, new Date(row.dueAt).toLocaleString(locale))),
          h('p', null, h('code', null, row.reference)),
          row.subscriptionId && h('p', null, labels.subscriptions[lang], ' · ', row.subscriptionId),
          row.action === 'inspect_order'
            ? h('a', { href: '?order=' + row.orderId }, pl ? 'Zobacz zamówienie' : 'Inspect order')
            : h('a', { href: '?customer=' + row.customerId }, pl ? 'Zobacz klienta' : 'Inspect customer'))),
        page.next && h('button', { type: 'button', onClick: () => load(page.next) }, pl ? 'Dalej' : 'Next page')));
}
