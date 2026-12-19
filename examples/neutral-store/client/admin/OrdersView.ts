import { createElement as h, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { callAdminOp, formatMinorMoney, isAbortedResult } from './api.ts';
import { OrderDetailDrawer, type OmsOrderDetailPayload } from './OrderDetailDrawer.ts';

interface OrderSummaryItem {
  readonly orderId: string;
  readonly orderNumber: string | null;
  readonly status: string;
  readonly mode: string;
  readonly paymentStatus: string;
  readonly fulfillmentStatus: string | null;
  readonly activeHoldCount: number;
  readonly attentionReason: string;
  readonly customer: { readonly email: string } | null;
  readonly total: { readonly amountMinor: number; readonly currency: string };
  readonly createdAt: string;
}

interface SummaryCounts {
  readonly needsAttention: number;
  readonly activeHold: number;
  readonly readyForFulfillment: number;
  readonly paymentIssues: number;
}

export function OrdersView({
  locale,
  orderControls,
  extensions,
  onUnauthorized,
}: {
  readonly locale: Locale;
  readonly orderControls: StoreConfig['orderControls'];
  readonly extensions: AdminWorkspaceExtensions;
  readonly onUnauthorized: () => void;
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [orders, setOrders] = useState<readonly OrderSummaryItem[]>([]);
  const [summary, setSummary] = useState<SummaryCounts | null>(null);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [selectedDetail, setSelectedDetail] = useState<OmsOrderDetailPayload | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const mountedRef = useRef(true);
  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const activeOrderIdRef = useRef<string | null>(null);
  const triggerFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  const loadOrders = useCallback(async (targetPage = page) => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listSeqRef.current;
    setLoading(true);
    setMessage(null);
    const res = await callAdminOp('operator.omsListOrders', {
      page: targetPage,
      pageSize: 25,
      ...(search.trim() ? { search: search.trim() } : {}),
      ...(statusFilter ? { status: statusFilter as never } : {}),
      locale,
    }, { signal: controller.signal });
    if (!mountedRef.current || listSeqRef.current !== seq || isAbortedResult(res, controller.signal)) return;
    setLoading(false);
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMessage(res.code);
      return;
    }
    const val = res.value as { orders: OrderSummaryItem[]; summaryCounts: SummaryCounts; totalCount: number };
    setOrders(val.orders);
    setSummary(val.summaryCounts);
    setTotalCount(val.totalCount);
  }, [locale, onUnauthorized, page, search, statusFilter]);

  useEffect(() => {
    void loadOrders(page);
  }, [loadOrders, page]);

  async function openDetail(orderId: string, captureTrigger = true) {
    if (captureTrigger) {
      triggerFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    activeOrderIdRef.current = orderId;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const seq = ++detailSeqRef.current;
    setMessage(null);
    const res = await callAdminOp('operator.omsGetOrderDetail', { orderId, locale }, { signal: controller.signal });
    if (!mountedRef.current || detailSeqRef.current !== seq || activeOrderIdRef.current !== orderId || isAbortedResult(res, controller.signal)) return false;
    if (!res.ok) {
      if (res.code === 'operator_required') onUnauthorized();
      else setMessage(res.code);
      return false;
    }
    setSelectedDetail((res.value as { order: OmsOrderDetailPayload }).order);
    return true;
  }

  function closeDetail() {
    activeOrderIdRef.current = null;
    detailAbortRef.current?.abort();
    detailSeqRef.current += 1;
    setSelectedDetail(null);
  }

  async function exportCsv() {
    if (exporting) return;
    setExporting(true);
    setMessage(null);
    const res = await callAdminOp('operator.omsExportCsv', {
      page: 1,
      pageSize: 100,
      ...(search.trim() ? { search: search.trim() } : {}),
      ...(statusFilter ? { status: statusFilter as never } : {}),
      locale,
    });
    if (!mountedRef.current) return;
    setExporting(false);
    if (!res.ok) {
      if (res.code === 'operator_required') { onUnauthorized(); return; }
      setMessage(res.code === 'oms_export_row_limit_exceeded'
        ? ((locale as string) === 'pl' ? 'Przekroczono limit 5 000 wierszy eksportu CSV. Zawęź filtry.' : 'Export exceeds 5,000-row limit. Narrow your filters.')
        : res.code);
      return;
    }
    const payload = res.value as { filename: string; contentType: string; rowCount: number; csv: string };
    const blob = new Blob([payload.csv], { type: payload.contentType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = payload.filename;
    anchor.click();
    URL.revokeObjectURL(url);
    setMessage(`${(locale as string) === 'pl' ? 'Wyeksportowano CSV' : 'Exported CSV'}: ${payload.rowCount}`);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setPage(1);
    void loadOrders(1);
  }

  return h('section', { className: 'panel', 'data-testid': 'oms-orders-view' },
    h('h2', null, (locale as string) === 'pl' ? 'Zamówienia (OMS)' : 'Orders (OMS)'),
    summary
      ? h('p', { 'data-testid': 'oms-summary-strip' },
        `Attention: ${summary.needsAttention} · Holds: ${summary.activeHold} · Ready: ${summary.readyForFulfillment} · Payment issues: ${summary.paymentIssues} · Total: ${totalCount}`,
      )
      : null,
    h('form', { onSubmit: submitSearch, className: 'actions' },
      h('input', {
        type: 'search',
        value: search,
        onChange: (e: { target: { value: string } }) => setSearch(e.target.value),
        placeholder: (locale as string) === 'pl' ? 'Szukaj po numerze, ID lub e-mail…' : 'Search order #, ID, or email…',
      }),
      h('select', {
        value: statusFilter,
        onChange: (e: { target: { value: string } }) => { setStatusFilter(e.target.value); setPage(1); },
      },
        h('option', { value: '' }, (locale as string) === 'pl' ? 'Wszystkie statusy' : 'All statuses'),
        h('option', { value: 'pending_payment' }, 'pending_payment'),
        h('option', { value: 'paid' }, 'paid'),
        h('option', { value: 'fulfillment_pending' }, 'fulfillment_pending'),
        h('option', { value: 'fulfilled' }, 'fulfilled'),
        h('option', { value: 'cancelled' }, 'cancelled'),
        h('option', { value: 'refunded' }, 'refunded'),
      ),
      h('button', { type: 'submit', disabled: loading }, (locale as string) === 'pl' ? 'Filtruj' : 'Filter'),
      h('button', { type: 'button', disabled: exporting, 'data-testid': 'oms-export-csv', onClick: exportCsv }, (locale as string) === 'pl' ? 'Eksport CSV' : 'Export CSV'),
    ),
    message ? h('p', { role: 'status' }, message) : null,
    h('table', { 'data-testid': 'oms-orders-table' },
      h('thead', null,
        h('tr', null,
          h('th', null, 'Order'),
          h('th', null, 'Customer'),
          h('th', null, 'Status'),
          h('th', null, 'Payment'),
          h('th', null, 'Total'),
          h('th', null, 'Actions'),
        ),
      ),
      h('tbody', null,
        orders.map(order => h('tr', { key: order.orderId },
          h('td', null, order.orderNumber ?? order.orderId.slice(0, 8)),
          h('td', null, order.customer?.email ?? '—'),
          h('td', null, `${order.status}${order.activeHoldCount > 0 ? ` (${order.activeHoldCount} hold)` : ''}`),
          h('td', null, order.paymentStatus),
          h('td', null, formatMinorMoney(order.total.amountMinor, order.total.currency, locale)),
          h('td', null,
            h('button', {
              type: 'button',
              'data-testid': `oms-open-order-${order.orderId}`,
              onClick: () => void openDetail(order.orderId),
            }, (locale as string) === 'pl' ? 'Szczegóły' : 'Inspect'),
          ),
        )),
      ),
    ),
    selectedDetail
      ? h(OrderDetailDrawer, {
        key: selectedDetail.orderId,
        detail: selectedDetail,
        locale,
        orderControls,
        extensions,
        restoreFocusTo: () => triggerFocusRef.current,
        onClose: closeDetail,
        onMutated: async () => {
          const orderId = selectedDetail.orderId;
          await loadOrders(page);
          if (!mountedRef.current || activeOrderIdRef.current !== orderId) return false;
          return openDetail(orderId, false);
        },
      })
      : null,
  );
}
