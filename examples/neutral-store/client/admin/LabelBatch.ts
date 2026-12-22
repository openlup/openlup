import { createElement as h, useEffect, useRef, useState } from 'react';
import { actWithNewKey, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions, LabelReadResult, LabelReference } from './admin-extensions.ts';

type Reader = NonNullable<AdminWorkspaceExtensions['retrieveLabel']>;
type Row = { orderId: string; reference?: LabelReference; status: 'pending' | 'ready' | LabelReadResult };
type Orders = OperationValue<'operator.omsListOrders'>['orders'];

export function labelCandidates(orders: readonly Pick<Orders[number], 'orderId' | 'fulfillmentStatus'>[]): Row[] {
  const ids = new Set(orders.filter(order => order.fulfillmentStatus === 'label_created').map(order => order.orderId));
  return Array.from(ids, orderId => ({ orderId, status: 'pending' }));
}

// Review by order first. Reading by shipment ID could still find a superseded parcel.
export async function readLabelBatch(rows: readonly Row[], locale: Locale, retrieveLabel: Reader, signal: AbortSignal) {
  const next: Row[] = [];
  for (const row of rows) {
    if (signal.aborted) return;
    if (row.status !== 'pending' && row.status !== 'ready' && row.status !== 'retryable') {
      next.push(row);
      continue;
    }
    const { orderId, reference } = row;
    const result = await actWithNewKey('operator.shipment', { orderRef: orderId, locale }, undefined, signal);
    if (signal.aborted || (!result.ok && result.code === 'operator_required')) return;
    if (!result.ok) {
      const status = result.code === 'starter_shipment_not_found' ? 'stale'
        : reference && result.code === 'starter_transport_unavailable' ? 'retryable' : 'unavailable';
      next.push({ ...row, status });
      continue;
    }
    const parcel = result.value?.order;
    if (parcel?.orderId !== orderId || parcel.status !== 'label_created'
      || (reference && (reference.shipmentId !== parcel.id || reference.labelOperationId !== parcel.latestOperation?.id))) {
      next.push({ ...row, status: 'stale' });
    } else if (!parcel.id || parcel.latestOperation?.type !== 'label_created' || !parcel.latestOperation.id) {
      next.push({ ...row, status: 'unavailable' });
    } else if (!reference) {
      next.push({ orderId, reference: { orderId, shipmentId: parcel.id, labelOperationId: parcel.latestOperation.id }, status: 'ready' });
    } else {
      try {
        const status = await retrieveLabel(reference, signal);
        next.push({ ...row, status: ['retrieved', 'stale', 'retryable'].includes(status) ? status : 'unavailable' });
      } catch {
        next.push({ ...row, status: 'unavailable' });
      }
    }
  }
  return next;
}

export function LabelBatch({ orders, locale, retrieveLabel, onUnauthorized }: {
  orders: Orders; locale: Locale; retrieveLabel: Reader; onUnauthorized: () => void;
}) {
  const [rows, setRows] = useState(() => labelCandidates(orders));
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  if (!rows.length) return null;
  const pl = (locale as string) === 'pl';
  const labels = pl
    ? { pending: 'Do sprawdzenia', ready: 'Gotowa', retrieved: 'Pobrano', stale: 'Nieaktualna', unavailable: 'Niedostępna', retryable: 'Można ponowić' }
    : { pending: 'Unchecked', ready: 'Ready', retrieved: 'Retrieved', stale: 'Stale', unavailable: 'Unavailable', retryable: 'Safe to retry' };
  const reviewing = rows.some(row => row.status === 'pending');
  const action = reviewing ? (pl ? 'Sprawdź etykiety na tej stronie' : 'Review labels on this page')
    : rows.some(row => row.status === 'ready') ? (pl ? 'Pobierz gotowe etykiety' : 'Retrieve ready labels')
    : rows.some(row => row.status === 'retryable') ? (pl ? 'Ponów tylko bezpieczne odczyty' : 'Retry safe reads only') : null;

  async function run() {
    if (active.current) return;
    const controller = active.current = new AbortController();
    setBusy(true);
    const results = await readLabelBatch(rows, locale, retrieveLabel, controller.signal);
    if (controller.signal.aborted) return;
    active.current = null;
    setBusy(false);
    if (results) setRows(results);
    else onUnauthorized();
  }

  return h('section', { 'aria-busy': busy },
    action ? h('button', { type: 'button', disabled: busy, onClick: run }, action) : null,
    reviewing ? null : h('ul', { 'aria-live': 'polite' }, rows.map(row =>
      h('li', { key: row.orderId }, orders.find(order => order.orderId === row.orderId)?.orderNumber ?? row.orderId,
        ' · ', row.reference?.shipmentId ?? '—', ' · ', labels[row.status]))),
  );
}
