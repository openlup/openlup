import { createElement as h, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { attachDialogFocusTrap, callAdminOp, formatMinorMoney } from './api.ts';

export interface OmsOrderDetailPayload {
  readonly orderId: string;
  readonly orderNumber: string | null;
  readonly status: string;
  readonly paymentStatus: string;
  readonly fulfillmentStatus: string | null;
  readonly customer: { readonly email: string; readonly firstName: string | null; readonly lastName: string | null } | null;
  readonly total: { readonly amountMinor: number; readonly currency: string };
  readonly shippingAddress: {
    readonly recipientName: string | null;
    readonly line1: string | null;
    readonly city: string | null;
    readonly postalCode: string | null;
    readonly country: string | null;
  } | null;
  readonly lines: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly sku: string | null;
    readonly quantity: number;
    readonly effectiveTotal: { readonly amountMinor: number; readonly currency: string };
  }>;
  readonly holds: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly reason: string;
    readonly note: string | null;
  }>;
  readonly operations: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly occurredAt: string;
    readonly payload: Record<string, unknown>;
  }>;
  readonly actionEligibility: {
    readonly addNote: { readonly allowed: boolean; readonly reason: string | null };
    readonly createHold: { readonly allowed: boolean; readonly reason: string | null };
    readonly releaseHold: { readonly allowed: boolean; readonly reason: string | null };
    readonly cancelOrder: { readonly allowed: boolean; readonly reason: string | null };
    readonly markRefunded: { readonly allowed: boolean; readonly reason: string | null };
  };
}

export function OrderDetailDrawer({
  detail,
  locale,
  extensions,
  restoreFocusTo,
  onClose,
  onMutated,
}: {
  readonly detail: OmsOrderDetailPayload;
  readonly locale: Locale;
  readonly extensions: AdminWorkspaceExtensions;
  readonly restoreFocusTo?: () => HTMLElement | null;
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
}) {
  const [noteText, setNoteText] = useState('');
  const [visibility, setVisibility] = useState<'internal' | 'customer'>('internal');
  const [holdNote, setHoldNote] = useState('');
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const drawerRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const activeOrderIdRef = useRef(detail.orderId);
  const onCloseRef = useRef(onClose);
  const restoreFocusToRef = useRef(restoreFocusTo);
  onCloseRef.current = onClose;
  restoreFocusToRef.current = restoreFocusTo;

  useEffect(() => {
    activeOrderIdRef.current = detail.orderId;
  }, [detail.orderId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const node = drawerRef.current;
    if (!node) return;
    return attachDialogFocusTrap(
      node,
      () => onCloseRef.current(),
      restoreFocusToRef.current ? { restoreFocusTo: () => restoreFocusToRef.current?.() ?? null } : undefined,
    );
  }, []);

  const activeHold = detail.holds.find(item => item.status === 'active') ?? null;

  async function submitNote(event: FormEvent) {
    event.preventDefault();
    if (busy || !noteText.trim()) return;
    const orderId = detail.orderId;
    setBusy(true);
    setActionStatus(null);
    const res = await callAdminOp('operator.omsAddNote', {
      orderId,
      note: noteText.trim(),
      visibility,
      locale,
    });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    setBusy(false);
    if (!res.ok) {
      setActionStatus(res.code);
      return;
    }
    setNoteText('');
    setActionStatus((locale as string) === 'pl' ? 'Notatka zapisana.' : 'Note added.');
    await onMutated();
  }

  async function handleHold() {
    if (busy) return;
    const orderId = detail.orderId;
    setBusy(true);
    setActionStatus(null);
    const res = await callAdminOp('operator.hold', {
      orderRef: orderId,
      reason: 'manual_support',
      ...(holdNote.trim() ? { note: holdNote.trim() } : {}),
      locale,
    });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    setBusy(false);
    setActionStatus(res.ok ? ((locale as string) === 'pl' ? 'Blokada nałożona.' : 'Hold created.') : res.code);
    if (res.ok) { setHoldNote(''); await onMutated(); }
  }

  async function handleRelease() {
    if (busy || !activeHold) return;
    const orderId = detail.orderId;
    setBusy(true);
    setActionStatus(null);
    const res = await callAdminOp('operator.release', { holdRef: activeHold.id, locale });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    setBusy(false);
    setActionStatus(res.ok ? ((locale as string) === 'pl' ? 'Blokada zwolniona.' : 'Hold released.') : res.code);
    if (res.ok) await onMutated();
  }

  async function handleTransition(op: 'operator.cancelUnpaid' | 'operator.externalRefund') {
    if (busy) return;
    const orderId = detail.orderId;
    setBusy(true);
    setActionStatus(null);
    const res = await callAdminOp(op, {
      orderRef: orderId,
      confirmed: true,
      reason: op === 'operator.cancelUnpaid' ? 'Cancelled by operator' : 'Refund recorded by operator',
      locale,
    });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    setBusy(false);
    setActionStatus(res.ok ? ((locale as string) === 'pl' ? 'Status zaktualizowany.' : 'Order updated.') : res.code);
    if (res.ok) await onMutated();
  }

  return h('aside', {
    ref: drawerRef,
    className: 'panel',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': `Order ${detail.orderNumber ?? detail.orderId}`,
    'data-testid': 'oms-order-drawer',
  },
    h('div', { className: 'actions' },
      h('h3', null, `${detail.orderNumber ?? detail.orderId.slice(0, 8)} (${detail.status})`),
      h('button', { type: 'button', className: 'button secondary', onClick: onClose }, (locale as string) === 'pl' ? 'Zamknij' : 'Close'),
    ),
    h('p', null,
      `${detail.customer?.email ?? '—'} · ${formatMinorMoney(detail.total.amountMinor, detail.total.currency, locale)} · payment: ${detail.paymentStatus} · fulfillment: ${detail.fulfillmentStatus ?? 'none'}`,
    ),
    detail.shippingAddress
      ? h('p', null,
        `${detail.shippingAddress.recipientName ?? ''}, ${detail.shippingAddress.line1 ?? ''}, ${detail.shippingAddress.postalCode ?? ''} ${detail.shippingAddress.city ?? ''}`,
      )
      : null,
    h('h4', null, (locale as string) === 'pl' ? 'Pozycje zamówienia' : 'Order lines'),
    h('ul', null,
      detail.lines.map(line => h('li', { key: line.id },
        `${line.title ?? line.sku ?? line.id} × ${line.quantity} — ${formatMinorMoney(line.effectiveTotal.amountMinor, line.effectiveTotal.currency, locale)}`,
      )),
    ),
    h('h4', null, (locale as string) === 'pl' ? 'Akcje OMS' : 'OMS actions'),
    h('div', { className: 'actions' },
      h('input', {
        type: 'text',
        placeholder: (locale as string) === 'pl' ? 'Powód blokady (opcjonalnie)' : 'Hold note (optional)',
        value: holdNote,
        onChange: (e: { target: { value: string } }) => setHoldNote(e.target.value),
      }),
      h('button', {
        type: 'button',
        disabled: busy || !detail.actionEligibility.createHold.allowed,
        title: detail.actionEligibility.createHold.reason ?? undefined,
        onClick: handleHold,
      }, (locale as string) === 'pl' ? 'Nałóż blokadę' : 'Create hold'),
      h('button', {
        type: 'button',
        disabled: busy || !detail.actionEligibility.releaseHold.allowed || !activeHold,
        title: detail.actionEligibility.releaseHold.reason ?? undefined,
        onClick: handleRelease,
      }, (locale as string) === 'pl' ? 'Zwolnij blokadę' : 'Release hold'),
      h('button', {
        type: 'button',
        disabled: busy || !detail.actionEligibility.cancelOrder.allowed,
        title: detail.actionEligibility.cancelOrder.reason ?? undefined,
        onClick: () => handleTransition('operator.cancelUnpaid'),
      }, (locale as string) === 'pl' ? 'Anuluj nieopłacone' : 'Cancel unpaid'),
      h('button', {
        type: 'button',
        disabled: busy || !detail.actionEligibility.markRefunded.allowed,
        title: detail.actionEligibility.markRefunded.reason ?? undefined,
        onClick: () => handleTransition('operator.externalRefund'),
      }, (locale as string) === 'pl' ? 'Oznacz jako zwrócone' : 'Mark refunded'),
    ),
    h('h4', null, (locale as string) === 'pl' ? 'Notatki i oś czasu' : 'Notes & timeline'),
    h('form', { onSubmit: submitNote, 'data-testid': 'oms-note-form' },
      h('select', {
        value: visibility,
        onChange: (e: { target: { value: string } }) => setVisibility(e.target.value === 'customer' ? 'customer' : 'internal'),
      },
        h('option', { value: 'internal' }, (locale as string) === 'pl' ? 'Wewnętrzna' : 'Internal'),
        h('option', { value: 'customer' }, (locale as string) === 'pl' ? 'Widoczna dla klienta' : 'Customer-visible'),
      ),
      h('input', {
        type: 'text',
        required: true,
        value: noteText,
        onChange: (e: { target: { value: string } }) => setNoteText(e.target.value),
        placeholder: (locale as string) === 'pl' ? 'Dodaj notatkę operacyjną…' : 'Add operational note…',
      }),
      h('button', { type: 'submit', disabled: busy || !detail.actionEligibility.addNote.allowed }, (locale as string) === 'pl' ? 'Zapisz notatkę' : 'Save note'),
    ),
    h('ul', { 'data-testid': 'oms-timeline' },
      detail.operations.map(op => h('li', { key: op.id },
        `${op.occurredAt} · ${op.type}${typeof op.payload.note === 'string' ? `: ${op.payload.note}` : ''}`,
      )),
    ),
    extensions.orderDetailSlot?.({ orderId: detail.orderId, locale }) ?? null,
    actionStatus ? h('p', { role: 'status' }, actionStatus) : null,
  );
}
