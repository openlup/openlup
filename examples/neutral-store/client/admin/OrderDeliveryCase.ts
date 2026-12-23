import { createElement as h, useEffect, useRef, useState, type FormEvent } from 'react';
import { copy } from '../../owned/copy.ts';
import type { Locale } from '../../shared/locales.ts';
import { act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction, type OperationValue } from '../api.ts';
import { confirmCarrierCancellation } from '../forms.ts';
import type { OmsOrderDetailPayload } from './OrderDetailDrawer.ts';

type Parcel = OperationValue<'operator.shipment'>['order'];
type Action = 'label' | 'handoff' | 'delivery' | 'replacement' | 'cancelFulfillment';

export function OrderDeliveryCase({ detail, locale, disabled, lock, finish }: {
  detail: OmsOrderDetailPayload;
  locale: Locale;
  disabled: boolean;
  lock: (locked: boolean) => void;
  finish: (message: string) => Promise<void>;
}) {
  const [parcel, setParcel] = useState<Parcel>();
  const [action, setAction] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const retry = useRef<(() => ReturnType<typeof act>) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const pl = (locale as string) === 'pl';
  const t = copy[locale];
  const orderRef = detail.orderId;
  const shipmentRef = parcel?.id ?? detail.fulfillment.fulfillmentOrderId;
  const refunded = detail.status === 'refunded';
  if (!shipmentRef) return refunded || ['paid', 'fulfillment_pending'].includes(detail.status)
    ? h('section', { 'data-testid': 'oms-delivery-case' }, h('h4', null, t.shipments),
      h('a', { href: '?orderTools=' + orderRef + '#orders' }, refunded ? pl ? 'Zwolnij odnowienie' : 'Release its renewal'
        : pl ? 'Przygotuj pierwszą przesyłkę' : 'Prepare the first parcel')) : null;
  const held = detail.activeHoldCount > 0;
  const permissions = detail.actionEligibility;
  const choices: [Action, string, boolean][] = [
    ['label', t.label, !held && permissions.recordLabel.allowed],
    ['handoff', t.handoff, !held && permissions.handOff.allowed],
    ['delivery', t.delivery, permissions.recordTrackingEvent.allowed],
    ['replacement', t.requestReplacement, ['paid', 'fulfillment_pending', 'fulfilled'].includes(detail.status)
      && detail.activeHoldReasons.every(reason => reason === 'fulfillment_exception')
      && !((detail.replacementChain?.sequenceNo ?? 0) > 0 && ['created', 'label_pending'].includes(String(detail.fulfillment.status)))],
    ['cancelFulfillment', t.cancelFulfillment, Boolean(parcel?.cancellationScope)],
  ];

  async function review() {
    lock(true);
    setBusy(true);
    setMessage('');
    const result = await actWithNewKey('operator.shipment', { orderRef, locale });
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok || result.value.order.id !== shipmentRef || result.value.order.orderId !== orderRef
      || result.value.order.status !== detail.fulfillment.status) {
      lock(false);
      await finish(result.ok ? 'starter_fulfillment_stale_parcel' : result.code);
      return;
    }
    setParcel(result.value.order);
  }

  function close() {
    lock(false);
    setParcel(undefined);
    setAction(undefined);
    setConfirmed(false);
    setMessage('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled || !parcel || !action || !confirmed) return;
    if (!retry.current) {
      const key = createBrowserIdentifier();
      if (!key) { setMessage(browserIdentifierUnavailable); return; }
      const fields = new FormData(event.currentTarget);
      const text = (name: string) => String(fields.get(name) ?? '').trim();
      const target = { shipmentRef: parcel.id, confirmed: true as const, locale };
      const reason = text('reason');
      const status = text('status');
      const providerTrackingId = text('providerTrackingId');
      const providerKind = text('providerKind');
      const request = action === 'replacement' ? { orderRef, expectedShipmentRef: parcel.id, confirmed: true, reason, locale }
        : action === 'cancelFulfillment' ? { ...target, reason, scope: parcel.cancellationScope }
          : action === 'label' ? { ...target, providerKind, providerTrackingId }
            : action === 'delivery' ? { ...target, status, ...(parcel.providerTrackingId && { providerTrackingId: parcel.providerTrackingId }) }
              : target;
      // Preserve the reviewed target, body and key across a lost response and any same-order reread.
      retry.current = () => act(`operator.${action}`, request, key);
    }
    setBusy(true);
    const result = await retry.current();
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok && (uncertainAction(result) || result.code === 'starter_shipment_unavailable')) {
      setMessage(pl ? 'Wynik jest nieznany. Ponów to samo żądanie.' : 'The outcome is unknown. Retry the same request.');
      return;
    }
    retry.current = null;
    close();
    await finish(!result.ok ? result.code : pl ? 'Zapisano zmianę przesyłki.' : 'Parcel change recorded.');
  }

  const address = parcel?.deliveryContact?.effective ?? parcel?.shippingAddress;
  const actionTitle = choices.find(([name]) => name === action)?.[1];
  const locked = busy || disabled || Boolean(retry.current);
  return h('section', { 'data-testid': 'oms-delivery-case' },
    h('h4', null, t.shipments),
    h('p', null, pl ? 'Zmiana adresu subskrypcji dotyczy przyszłych dostaw. Przyjęta paczka zachowuje swój adres.'
      : 'Changing the subscription address affects future deliveries. The accepted parcel keeps its destination.'),
    !parcel ? h('button', { type: 'button', disabled: locked, onClick: review },
      pl ? 'Sprawdź bieżącą przesyłkę' : 'Review current parcel') : h('div', null,
      h('p', null, [parcel.id, parcel.status, parcel.providerKind, parcel.providerTrackingId].filter(Boolean).join(' · ')),
      h('p', null, [address?.line1, address?.line2, address?.postalCode, address?.city, address?.country].filter(Boolean).join(', ')),
      held ? h('p', null, pl ? 'Blokada wstrzymuje wysyłkę.' : 'An active hold blocks dispatch.') : null,
      h('div', { className: 'actions' }, choices.map(([name, label, allowed]) => h('button', {
        key: name, type: 'button', disabled: locked || !allowed, 'aria-pressed': name === action,
        onClick: () => { setAction(name); setConfirmed(false); },
      }, label)), h('button', { type: 'button', disabled: locked, onClick: close }, t.cancel)),
      action ? h('form', { key: action, onSubmit: submit, 'data-testid': 'oms-parcel-command' },
        h('fieldset', { disabled: locked, onChange: () => setConfirmed(false) },
          h('legend', null, actionTitle),
          action === 'label' ? h('div', null,
            h('label', null, t.shipmentProvider, h('input', { name: 'providerKind', required: true })),
            h('label', null, t.trackingNumber, h('input', { name: 'providerTrackingId', required: true }))) : null,
          action === 'replacement' ? h('label', null, t.replacementEffect, h('select', { name: 'reason', required: true, defaultValue: '' },
            h('option', { value: '' }, t.reason), h('option', { value: 'damaged' }, t.replacementDamaged),
            h('option', { value: 'lost' }, t.replacementLost), h('option', { value: 'returned_undelivered' }, t.replacementReturned),
            h('option', { value: 'other' }, t.careOther))) : null,
          action === 'cancelFulfillment' ? h('label', null, t.reason, h('input', { name: 'reason', maxLength: 240, required: true })) : null,
          action === 'delivery' ? h('label', null, t.status, h('select', { name: 'status', required: true, defaultValue: '' },
            h('option', { value: '' }, '—'), h('option', { value: 'in_transit' }, t.shipmentInTransit),
            h('option', { value: 'exception' }, t.shipmentException), h('option', { value: 'delivered' }, t.shipmentDelivered))) : null),
        h('label', null, h('input', { type: 'checkbox', disabled: locked, required: true, checked: confirmed,
          onChange: e => setConfirmed(e.currentTarget.checked) }),
        action === 'replacement' ? t.replacementConfirm : action === 'cancelFulfillment'
          ? parcel.cancellationScope === 'order' ? confirmCarrierCancellation(pl) : t.fulfillmentCancelConfirm
          : t.shipmentConfirm),
        h('button', { type: 'submit', disabled: busy || disabled || !confirmed }, retry.current ? t.retry : actionTitle),
      ) : null),
    message ? h('p', { role: 'alert' }, message) : null,
  );
}
