import { exceptionLink } from './ExceptionsView.ts';
import { createElement as h, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { refundFacts } from '../../shared/account-client.ts';
import { purchaseSummary } from '../../shared/checkout-browser.ts';
import { copy } from '../../owned/copy.ts';
import { act, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction, type OperationValue } from '../api.ts';
import type { StoreConfig } from '../../shared/config.ts';
import type { Locale } from '../../shared/locales.ts';
import type { AdminWorkspaceExtensions } from './admin-extensions.ts';
import { RefundForm } from './RefundForm.ts';
import { OrderDeliveryCase } from './OrderDeliveryCase.ts';
import { attachDialogFocusTrap, callAdminOp, formatMinorMoney } from './api.ts';

export type OmsOrderDetailPayload = OperationValue<'operator.omsGetOrderDetail'>['order'];

function OrderEvidence({ detail, locale }: { detail: OmsOrderDetailPayload; locale: Locale }) {
  const pl = (locale as string) === 'pl';
  const lines = purchaseSummary(detail, locale).lines;
  const { subscription, payment, fulfillment, replacementChain, dispatch } = detail;
  const guidance = {
    refresh: pl ? 'Nie można potwierdzić stanu. Odśwież przed decyzją.' : 'State unconfirmed. Refresh before deciding.',
    track: pl ? 'Sprawdź śledzenie. Nie ponawiaj wysyłki.' : 'Check tracking. Do not send again.',
    wait: pl ? 'Poczekaj na trwające przetwarzanie. Odśwież zamówienie.' : 'Wait for existing processing. Refresh the order.',
    reconcile: pl ? 'Sprawdź pierwotne zgłoszenie u przewoźnika. Nie wysyłaj ponownie.' : 'Reconcile the original dispatch with the carrier. Do not send again.',
    hold: pl ? 'Sprawdź blokadę przed wznowieniem.' : 'Resolve the hold before retrying.',
    local: pl ? 'Przekaż odrzucone zdarzenie płatności do ponowienia lokalnego. Nie twórz drugiej przesyłki.'
      : 'Refer the discarded order-paid event for local retry. Do not create another shipment.',
    inspect: pl ? 'Sprawdź zdarzenie płatności i zlecenie magazynowe. Brak potwierdzenia nadania. Nie wysyłaj ponownie.'
      : 'Check the order-paid event and warehouse work. No dispatch confirmed. Do not send again.',
  };
  const parcel = (id: string, status: string | null, tracking: { trackingNumber: string }[]) =>
    h('li', { key: id }, h('a', { href: '?shipment=' + id + '#shipments' }, id),
      ' · ', [status, ...tracking.map(ref => ref.trackingNumber)].filter(Boolean).join(' · '));
  return h('section', { 'data-testid': 'oms-evidence' },
    h('h4', null, pl ? 'Zakup' : 'Purchase'),
    lines.length ? h('ul', null, lines.map(line => {
      const part = detail.bundleComponents?.find(component => component.lineKey === line.key);
      return h('li', { key: line.key, 'data-line-key': line.key },
        part ? `${part.bundleCode} · ${part.bundleLineKey} #${part.bundleIndex} — ` : '', line.text);
    })) : null,
    lines.length ? h('h5', null, pl ? 'Kwoty pozycji zamówienia' : 'Order line totals') : null,
    h('ul', { 'data-testid': 'oms-line-totals' }, detail.lines.map(line => h('li', { key: line.id },
      `${line.title ?? line.sku ?? line.id} × ${line.quantity} — ${formatMinorMoney(line.effectiveTotal.amountMinor, line.effectiveTotal.currency, locale)}`))),
    detail.groups?.map(group => h('p', { key: group.cadenceDays },
      [pl ? `Co ${group.cadenceDays} dni` : `Every ${group.cadenceDays} days`,
        group.status && (pl ? 'Aktywacja · ' : 'Activation · ') + group.status,
        group.subscriptionStatus && (pl ? 'Subskrypcja · ' : 'Subscription · ') + group.subscriptionStatus,
        group.subscriptionId, group.cycleId,
        group.subscriptionStatus === 'active' && group.nextCycleAt && (pl ? 'Następny cykl · ' : 'Next cycle · ') + group.nextCycleAt]
        .filter(Boolean).join(' · '))),
    subscription.subscriptionCycleId ? h('p', null, [pl ? 'Cykl zamówienia' : 'Order cycle', subscription.subscriptionId,
      subscription.subscriptionCycleId, subscription.subscriptionCycleStatus].filter(Boolean).join(' · ')) : null,
    payment.intentId ? h('p', null, [pl ? 'Zlecenie płatności' : 'Payment intent', payment.status, payment.intentId, payment.providerPaymentId, payment.updatedAt]
      .filter(Boolean).join(' · ')) : null,
    detail.paymentEvents?.map(event => h('p', { key: event.outcome }, pl ? 'Zdarzenie płatności' : 'Payment event',
      ' · ', event.outcome, ' · ', event.occurredAt)),
    refundFacts(detail, locale).map((text, index) => h('p', { key: index }, text)),
    detail.returns?.map(r => h('p', { key: r.returnRequestId },
      h('a', { href: '?return=' + r.returnRequestId + '#returns' }, (pl ? 'Zwrot ' : 'Return ') + r.returnRequestId),
      ' · ', r.status, ' · ', r.requestedAt)),
    dispatch && detail.holds.filter(hold => hold.status === 'active').map(hold => h('p', { key: hold.id },
      pl ? 'Aktywna blokada' : 'Active hold', ' · ', hold.reason, ' · ', hold.id)),
    dispatch && h('p', { 'data-testid': 'dispatch-review' }, guidance[dispatch.route],
      dispatch.outboxEventId && ' · ' + (pl ? 'Zdarzenie ' : 'Event ') + dispatch.outboxEventId,
      dispatch.dispatchRefId && ' · ' + (pl ? 'Zlecenie ' : 'Dispatch ') + dispatch.dispatchRefId),
    fulfillment.fulfillmentOrderId ? h('section', null,
      h('h4', null, pl ? 'Przesyłki od najnowszej' : 'Parcels, newest first'),
      h('ul', null, parcel(fulfillment.fulfillmentOrderId, fulfillment.status, fulfillment.trackingReferences),
        replacementChain?.supersededParcels.map(row => parcel(row.fulfillmentOrderId, row.status, row.trackingReferences))),
      fulfillment.trackingTimeline.map((event, index) => h('p', { key: index }, event.occurredAt, ' · ', event.label)))
      : h('p', null, pl ? 'Brak przesyłki w tym zamówieniu. Status u przewoźnika jest nieznany.'
        : 'No shipment recorded for this order. Carrier status is unknown.'),
    exceptionLink('order', detail.orderId, pl),
    h('a', { href: '?orderTools=' + detail.orderId + '#orders' }, pl ? 'Faktura i odzyskiwanie płatności' : 'Invoice and payment recovery'),
  );
}

interface Decision {
  action: 'createHold' | 'releaseHold' | 'cancelOrder' | 'markRefunded';
  holdId: string;
  reason: string;
  note: string;
  confirmed: boolean;
  retryKey?: string;
}

export function OrderDetailDrawer({
  detail,
  locale,
  orderControls,
  extensions,
  restoreFocusTo,
  onClose,
  onMutated,
}: {
  readonly detail: OmsOrderDetailPayload;
  readonly locale: Locale;
  readonly orderControls: StoreConfig['orderControls'];
  readonly extensions: AdminWorkspaceExtensions;
  readonly restoreFocusTo?: () => HTMLElement | null;
  readonly onClose: () => void;
  readonly onMutated: () => Promise<boolean>;
}) {
  const [deliveryReview, setDeliveryReview] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [visibility, setVisibility] = useState<'internal' | 'customer'>('internal');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [mutation, setMutation] = useState<'ready' | 'busy' | 'stale'>('ready');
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

  const t = copy[locale];
  const pl = (locale as string) === 'pl';
  const amount = formatMinorMoney(detail.total.amountMinor, detail.total.currency, locale);
  const actions = {
    createHold: [t.hold, pl ? 'Blokada wstrzymuje realizację zamówienia.' : 'A hold blocks fulfillment of this order.'],
    releaseHold: [t.releaseHold, pl ? 'Usuwasz tylko wybraną blokadę. Realizacja może zostać wznowiona.' : 'Only the selected hold is released. Fulfillment may resume.'],
    cancelOrder: [t.cancelUnpaid, t.cancelOrderEffect],
    markRefunded: [t.externalRefund, t.manualRefundEffect],
  } as const;
  const activeHolds = detail.holds.filter(item => item.status === 'active');
  const busy = mutation === 'busy' || deliveryReview;
  const stale = mutation === 'stale';
  const noteBlocked = busy || stale || !detail.actionEligibility.addNote.allowed;
  const locked = busy || Boolean(decision?.retryKey);
  const selectedHoldActive = activeHolds.some(hold => hold.id === decision?.holdId);
  // An inspection may already show the effect. The host rechecks the actor on replay.
  const escalation = decision?.action === 'createHold' && decision.reason === 'manual_support';
  const canSubmit = decision && (!escalation || decision.note.trim().length > 0) && !busy && !stale && decision.reason.trim().length > 0
    && (Boolean(decision.retryKey) || (detail.actionEligibility[decision.action].allowed
      && (decision.action !== 'releaseHold' || selectedHoldActive)));

  function review(action: Decision['action']) {
    setActionStatus(null);
    setDecision({ action, reason: '', note: '', holdId: '', confirmed: false });
  }

  async function refreshAfterMutation() {
    const refreshed = await onMutated();
    setMutation(refreshed ? 'ready' : 'stale');
  }

  const activation = detail.activation;
  const activationLocked = busy || stale || Boolean(decision);
  async function requestActivation(cadenceDays?: number) {
    if (activationLocked || !activation) return;
    const { orderId } = detail;
    setMutation('busy');
    setActionStatus(null);
    const result = await callAdminOp('operator.omsGroupActivation', cadenceDays === undefined
      ? { orderId, action: 'repair' } : { orderId, action: 'hold', cadenceDays, confirmed: true });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    if (!result.ok) setActionStatus(pl
      ? 'Nie potwierdzono operacji. Sprawdź bieżący stan grup przed kolejną decyzją.'
      : 'Request unconfirmed. Check the refreshed groups before making another decision.');
    await refreshAfterMutation();
  }

  async function submitNote(event: FormEvent) {
    event.preventDefault();
    if (noteBlocked || decision || !noteText.trim()) return;
    const orderId = detail.orderId;
    setMutation('busy');
    setActionStatus(null);
    const res = await callAdminOp('operator.omsAddNote', {
      orderId,
      note: noteText.trim(),
      visibility,
      locale,
    });
    if (!mountedRef.current || activeOrderIdRef.current !== orderId) return;
    if (!res.ok) {
      setActionStatus(res.code);
      if (res.code === 'operator_required') await refreshAfterMutation();
      else setMutation('ready');
      return;
    }
    setNoteText('');
    setVisibility('internal');
    setActionStatus(pl ? 'Notatka zapisana.' : 'Note added.');
    await refreshAfterMutation();
  }

  async function submitDecision(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || !decision?.confirmed) return;
    const key = decision.retryKey ?? createBrowserIdentifier();
    if (!key) { setActionStatus(browserIdentifierUnavailable); return; }
    const { action } = decision;
    const orderRef = detail.orderId;
    const reason = decision.reason.trim();
    setMutation('busy');
    setActionStatus(null);
    const res = action === 'createHold'
      ? await act('operator.hold', { orderRef, reason, ...(decision.note.trim() ? { note: decision.note.trim() } : {}), locale }, key)
      : action === 'releaseHold'
        ? await act('operator.release', { holdRef: decision.holdId, note: reason, locale }, key)
        : await act(action === 'cancelOrder' ? 'operator.cancelUnpaid' : 'operator.externalRefund',
          { orderRef, reason, confirmed: decision.confirmed, locale }, key);
    if (!mountedRef.current || activeOrderIdRef.current !== orderRef) return;
    if (!res.ok && (uncertainAction(res) || res.code === 'starter_order_transition_unavailable')) {
      setDecision({ ...decision, retryKey: key });
      setMutation('ready');
      return;
    }
    if (res.ok) {
      // A replay can report a different current status. Show only what the owner returned.
      setActionStatus('hold' in res.value
        ? `${pl ? 'Stan blokady' : 'Hold status'} · ${res.value.hold.status}`
        : `${pl ? 'Stan zamówienia' : 'Order status'} · ${res.value.status}`);
    } else {
      setActionStatus(res.code);
    }
    setDecision(null);
    await refreshAfterMutation();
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
      h('button', { type: 'button', className: 'button secondary', onClick: onClose }, pl ? 'Zamknij' : 'Close'),
    ),
    h('p', null,
      detail.customer ? h('a', { href: '?customer=' + detail.customer.id }, detail.customer.email) : '—',
      ` · ${amount} · ${detail.paymentStatus} · ${detail.fulfillmentStatus ?? '—'}`,
    ),
    detail.shippingAddress
      ? h('p', null,
        `${detail.shippingAddress.recipientName ?? ''}, ${detail.shippingAddress.line1 ?? ''}, ${detail.shippingAddress.postalCode ?? ''} ${detail.shippingAddress.city ?? ''}`,
      )
      : null,
    detail.activationPending ? h('p', { role: 'status' }, detail.orderId, ' · ', pl
      ? 'Opłacono. Nie pobieraj płatności ponownie. Sprawdź aktywację i warunki odnowienia przez ./lifecycle activation-gaps. Naprawa przez repair-activation wymaga osobnej zgody.'
      : 'Already paid. Do not collect again. Check activation and renewal terms with ./lifecycle activation-gaps. A repair-activation action requires separate authorization.') : null,
    h(OrderEvidence, { detail, locale }),
    activation ? h('section', { 'data-testid': 'group-activation' },
      h('h4', null, pl ? 'Aktywacja subskrypcji' : 'Subscription activation'),
      h('p', null, pl ? 'Pierwsza płatność' : 'First payment', ' · ',
        formatMinorMoney(activation.payment.amountMinor, activation.payment.currency, locale),
        ' · ', activation.payment.settledAt, ' · ', activation.payment.intentId),
      activation.payment.events.map((event, index) => h('p', { key: index },
        pl ? 'Zdarzenie płatności' : 'Payment event', ' · ', event.occurredAt, ' · ', event.outcome)),
      activation.groups.map(group => h('div', { key: group.cadenceDays },
        h('p', null, group.cadenceDays, pl ? ' dni' : ' days', ' · ', group.status,
          ' · ', group.positions.map(p => `#${p.sourceOrdinal} × ${p.quantity}`).join(', '),
          group.failureCode ? ` · ${pl ? 'Ostatnia próba' : 'Last attempt'} · ${group.failureCode}` : ''),
        group.canHold ? h('form', { onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          event.currentTarget.reset();
          void requestActivation(group.cadenceDays);
        } },
        h('label', null, h('input', { type: 'checkbox', required: true, disabled: activationLocked }),
          pl ? 'Trwale zablokuj aktywację tej grupy. Zwrot wymaga osobnego rozliczenia.'
            : 'Permanently block activation of this group. Refund settlement is separate.'),
        h('button', { type: 'submit', disabled: activationLocked }, pl ? 'Zablokuj do zwrotu' : 'Hold for refund')) : null,
      )),
      activation.nextAction === 'repair' ? h('button', { type: 'button', disabled: activationLocked,
        onClick: () => void requestActivation() }, pl ? 'Ponów aktywację oczekujących grup' : 'Retry pending groups')
        : activation.nextAction === 'escalate' ? h('p', { role: 'status' },
          pl ? 'Przekaż do weryfikacji' : 'Escalate for review', ' · ', activation.blocker) : null,
    ) : null,
    h('h4', null, pl ? 'Akcje OMS' : 'OMS actions'),
    detail.actionEligibility.addNote.reason === 'commerce_operator_required'
      ? h('p', null, pl ? 'Brak uprawnień Commerce. Zamknij zamówienie i wybierz Diagnostyka.'
        : 'Commerce access is missing. Close this order and open Diagnostics.') : null,
    stale ? h('p', { role: 'alert' },
      pl ? 'Nie udało się odświeżyć zamówienia. Otwórz je ponownie.' : 'The order could not be refreshed. Reopen it before making another change.') : null,
    decision ? h('form', { onSubmit: submitDecision, 'data-testid': 'oms-decision' },
      h('h5', null, `${actions[decision.action][0]} · ${detail.orderNumber ?? detail.orderId} · ${amount}`),
      h('p', null, actions[decision.action][1]),
      decision.action === 'releaseHold' ? h('label', null, t.releaseHold, h('select', {
        required: true, disabled: locked, value: decision.holdId,
        onChange: (e: ChangeEvent<HTMLSelectElement>) => setDecision({ ...decision, holdId: e.currentTarget.value, confirmed: false }),
      }, h('option', { value: '' }, '—'),
      locked && !selectedHoldActive ? h('option', { value: decision.holdId }, decision.holdId) : null,
      activeHolds.map(hold =>
        h('option', { key: hold.id, value: hold.id }, `${hold.reason} · ${hold.note ?? ''} · ${hold.id}`)))) : null,
      h('label', null, t.reason, decision.action === 'createHold'
        ? h('select', {
          required: true, disabled: locked, value: decision.reason,
          onChange: (e: ChangeEvent<HTMLSelectElement>) => setDecision({ ...decision, reason: e.currentTarget.value, confirmed: false }),
        }, h('option', { value: '' }, '—'), orderControls.holdReasons.map(r => h('option', { key: r.code, value: r.code }, r.label[locale])))
        : h('input', {
          type: 'text', required: true, maxLength: decision.action === 'releaseHold' ? 1000 : 2000,
          disabled: locked, value: decision.reason,
          onChange: e => setDecision({ ...decision, reason: e.currentTarget.value, confirmed: false }),
        })),
      decision.action === 'createHold' ? h('label', null, escalation
        ? (pl ? 'Wewnętrzny powód eskalacji' : 'Internal escalation reason') : t.note, h('input', {
        required: escalation,
        type: 'text', maxLength: 1000, disabled: locked, value: decision.note,
        onChange: e => setDecision({ ...decision, note: e.currentTarget.value, confirmed: false }),
      })) : null,
      h('label', null, h('input', {
        type: 'checkbox', required: true, checked: decision.confirmed, disabled: locked || !canSubmit,
        onChange: e => setDecision({ ...decision, confirmed: e.currentTarget.checked }),
      }), decision.action === 'markRefunded' ? t.manualRefundConfirm : decision.action === 'cancelOrder' ? t.cancelOrderConfirm
        : pl ? 'Potwierdzam zmianę blokady.' : 'I confirm this hold change.'),
      decision.retryKey ? h('p', { role: 'alert' }, pl ? 'Wynik jest nieznany. Ponów to samo żądanie.' : 'The outcome is unknown. Retry the same request.') : null,
      h('div', { className: 'actions' },
        h('button', { type: 'submit', disabled: !canSubmit || !decision.confirmed }, decision.retryKey ? t.retry : actions[decision.action][0]),
        h('button', { type: 'button', disabled: locked, onClick: () => setDecision(null) }, t.cancel),
      ),
    ) : h('div', { className: 'actions' },
      orderControls.holdReasons.some(r => r.code === 'manual_support') ? h('button', {
        type: 'button', disabled: busy || stale || !detail.actionEligibility.createHold.allowed,
        onClick: () => { setActionStatus(null); setDecision({ action: 'createHold', reason: 'manual_support', note: '', holdId: '', confirmed: false }); },
      }, pl ? 'Wstrzymaj i przekaż do obsługi' : 'Hold and escalate to support') : null,
      (['createHold', 'releaseHold', 'cancelOrder', 'markRefunded'] as const).map(action => h('button', {
        key: action, type: 'button',
        disabled: busy || stale || !detail.actionEligibility[action].allowed || (action === 'releaseHold' && !activeHolds.length),
        title: detail.actionEligibility[action].reason ?? undefined,
        onClick: () => review(action),
      }, actions[action][0])),
    ),
    // The key repeats the read after every accepted order change.
    h(RefundForm, { key: detail.orderId + detail.status, orderId: detail.orderId, locale,
      disabled: busy || stale || Boolean(decision) || !detail.actionEligibility.addNote.allowed, onDone: onMutated }),
    h('h4', null, pl ? 'Notatki i oś czasu' : 'Notes & timeline'),
    h('form', { onSubmit: submitNote, 'data-testid': 'oms-note-form' },
      h('select', {
        value: visibility, disabled: noteBlocked, 'aria-label': pl ? 'Widoczność notatki' : 'Note visibility',
        onChange: (e: { target: { value: string } }) => setVisibility(e.target.value === 'customer' ? 'customer' : 'internal'),
      },
        h('option', { value: 'internal' }, pl ? 'Wewnętrzna' : 'Internal'),
        h('option', { value: 'customer' }, pl ? 'Dla klienta (bez wysyłki)' : 'Customer-visible (no message sent)'),
      ),
      h('input', {
        type: 'text',
        required: true,
        value: noteText, disabled: noteBlocked,
        onChange: (e: { target: { value: string } }) => setNoteText(e.target.value),
        placeholder: pl ? 'Dodaj notatkę operacyjną…' : 'Add operational note…',
      }),
      h('button', { type: 'submit', disabled: noteBlocked || Boolean(decision) }, pl ? 'Zapisz notatkę' : 'Save note'),
    ),
    h('ul', { 'data-testid': 'oms-timeline' },
      detail.operations.map(op => {
        const text = op.payload.redactedAt ? '[redacted]' : op.payload.note ?? op.payload.reason;
        const label = op.type !== 'support_note' ? op.type : op.payload.visibility === 'customer'
          ? (pl ? 'Dla klienta' : 'Customer-visible') : (pl ? 'Wewnętrzna' : 'Internal');
        return h('li', { key: op.id }, `${op.occurredAt} · ${label}${typeof text === 'string' ? `: ${text}` : ''}`);
      }),
    ),
    h(OrderDeliveryCase, {
      detail, locale, disabled: mutation !== 'ready' || Boolean(decision), lock: setDeliveryReview,
      finish: async message => {
        if (!mountedRef.current || activeOrderIdRef.current !== detail.orderId) return;
        setActionStatus(message);
        setMutation('busy');
        await refreshAfterMutation();
      },
    }),
    extensions.orderDetailSlot?.({ orderId: detail.orderId, locale }) ?? null,
    actionStatus ? h('p', { role: 'status' }, actionStatus) : null,
  );
}
