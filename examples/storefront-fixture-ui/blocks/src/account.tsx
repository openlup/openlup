import { useEffect, useRef, useState } from 'react';
import { formatAmount, storefrontAnchor, toDisplayAmount } from '@openlup/platform/storefront';
import {
  accountStateAnchors, createCareWriteTracker, evaluateStarterSubscriptionAction, friendlyAccountError, needsUSAddressRegion,
  readAccountData, readOrderHistory, requiresChargeTimingConfirmation, safeAccountReturn, shouldInvalidateSaveOffer, signOutSession,
  startOrderRecovery, submitCareCommand, timelineEventLabel, updateSubscriptionAddress, type AccountOrderItem,
  type AccountReadValue, type AccountTimelineEvent, type CareWriteOp,
} from '@starter/shared/account-client';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { purchaseSummary } from '@starter/shared/checkout-browser';
import { routes } from '@starter/shared/routes';

const { attribute, action, state: anchorState, field, value } = storefrontAnchor;

const careActionAnchors: Partial<Record<string, string>> = {
  pause: action.pause_subscription,
  resume: action.resume_subscription,
  reactivate: action.resume_subscription,
  skip: action.skip_delivery,
  slide: action.reschedule_delivery,
};

function statusAnchor(status: string): string | undefined {
  if (status === 'active') return accountStateAnchors.subscription_active;
  if (status === 'paused') return accountStateAnchors.subscription_paused;
  if (status === 'cancelled') return accountStateAnchors.subscription_cancelled;
  return undefined;
}

const accountCopy = {
  account: ['Account', 'Konto'], loading: ['Loading account details…', 'Wczytywanie danych konta…'],
  signIn: ['Sign in', 'Zaloguj się'], signOut: ['Sign out', 'Wyloguj się'], email: ['Email', 'Adres e-mail'],
  subscriptions: ['Subscriptions', 'Subskrypcje'], status: ['Status', 'Status'],
  nextDelivery: ['Next delivery', 'Kolejna dostawa'], cadenceDays: ['days', 'dni'],
  protectedCycle: ['Late delivery protection applied — next renewal shifted later monotonically.', 'Aktywna ochrona opóźnionej dostawy — kolejne odnowienie przesunięte później.'],
  paymentIssue: ['Action needed: update or confirm your payment method to keep renewals active.', 'Wymagane działanie: zaktualizuj metodę płatności, aby utrzymać odnowienia.'],
  repairLink: ['Resolve payment issue', 'Napraw płatność'], timeline: ['Subscription timeline', 'Oś czasu subskrypcji'],
  noEvents: ['No subscription events recorded yet.', 'Brak zapisanych zdarzeń subskrypcji.'],
  pause: ['Pause', 'Wstrzymaj'], skip: ['Skip delivery', 'Pomiń dostawę'], slide: ['Reschedule', 'Przesuń datę'],
  resume: ['Resume', 'Wznów'], order_now: ['Order now', 'Zamów teraz'], reactivate: ['Reactivate', 'Aktywuj ponownie'],
  cancel: ['Cancel subscription', 'Anuluj subskrypcję'],
  confirmTiming: ['I confirm the upcoming charge timing shown above.', 'Potwierdzam przedstawiony termin obciążenia.'],
  offerPrompt: ['Before cancelling, would you like to view an alternative option?', 'Czy przed anulowaniem chcesz zobaczyć alternatywną opcję?'],
  showOffer: ['View option', 'Pokaż opcję'], keepCancel: ['Proceed to cancel', 'Przejdź do anulowania'],
  acceptOffer: ['Apply option', 'Zastosuj opcję'], dismissOffer: ['Keep cancelling', 'Kontynuuj anulowanie'],
  feedbackPrompt: ['Optional: why are you cancelling?', 'Opcjonalnie: podaj powód rezygnacji'],
  sendFeedback: ['Send feedback', 'Wyślij opinię'], skipFeedback: ['Skip feedback', 'Pomiń'],
  retryAction: ['Retry pending action', 'Ponów oczekującą akcję'],
  uncertain: ['The result is uncertain. Retry this exact action without changing your selection.', 'Wynik operacji jest niepewny. Ponów dokładnie tę samą akcję.'],
  orders: ['Orders', 'Zamówienia'], completePayment: ['Complete payment for this order', 'Dokończ płatność za to zamówienie'],
  noOrders: ['No orders recorded yet.', 'Brak zapisanych zamówień.'], addressTitle: ['Update delivery address', 'Zmień adres dostawy'],
  recipient: ['Recipient name', 'Odbiorca'], line1: ['Street address', 'Ulica i numer'],
  postalCode: ['Postal code', 'Kod pocztowy'], city: ['City', 'Miasto'], state: ['State / region', 'Województwo / stan'],
  phone: ['Phone', 'Telefon'], saveAddress: ['Save address', 'Zapisz adres'],
  addressSaved: ['Delivery address updated.', 'Adres dostawy zaktualizowany.'],
  active: ['Active', 'Aktywna'], paused: ['Paused', 'Wstrzymana'], cancelled: ['Cancelled', 'Anulowana'],
  paid: ['Paid', 'Opłacone'], pending_payment: ['Payment pending', 'Oczekuje na płatność'],
} as const;

const tr = (locale: Locale, key: string) =>
  ((accountCopy as Record<string, readonly [string, string]>)[key]?.[(locale as string) === 'pl' ? 1 : 0]) ?? key;
const fmtDate = (iso: string | null | undefined, locale: Locale) => (iso ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso)) : '—');

export function AccountView({ config, locale, onNavigate }: { config: StoreConfig; locale: Locale; onNavigate: (p: string) => void }) {
  const [account, setAccount] = useState<AccountReadValue | null>(null);
  const [orders, setOrders] = useState<AccountOrderItem[]>([]);
  const [signedOut, setSignedOut] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [, bumpTracker] = useState(0);
  const seqRef = useRef(0);
  const trackerRef = useRef<ReturnType<typeof createCareWriteTracker> | null>(null);
  trackerRef.current ??= createCareWriteTracker(undefined, undefined, () => bumpTracker(n => n + 1));

  async function reload(active = { current: true }) {
    const seq = ++seqRef.current;
    const [accRes, ordRes] = await Promise.all([readAccountData(), readOrderHistory()]);
    if (!active.current || seq !== seqRef.current) return;
    if (!accRes.ok) {
      if (accRes.code === 'customer_session_required') setSignedOut(true);
      else setMsg(friendlyAccountError(accRes.code, locale));
      return;
    }
    setSignedOut(false);
    setAccount(accRes.value as AccountReadValue);
    if (ordRes.ok && Array.isArray((ordRes.value as { orders?: unknown }).orders)) {
      setOrders((ordRes.value as { orders: AccountOrderItem[] }).orders);
    }
  }

  useEffect(() => {
    const active = { current: true };
    void reload(active);
    return () => { active.current = false; };
  }, []);

  if (signedOut) {
    const returnHref = `${routes.auth[locale]}?${new URLSearchParams({ returnTo: safeAccountReturn(locale, location.search) })}`;
    return (
      <main className="checkout-layout">
        <h1>{tr(locale, 'account')}</h1>
        <section className="panel" {...{ [attribute.state]: anchorState.sign_in_required }}>
          <p>{friendlyAccountError('customer_session_required', locale)}</p>
          <a className="button-link" {...{ [attribute.action]: action.sign_in }} href={returnHref}>
            {tr(locale, 'signIn')}
          </a>
        </section>
      </main>
    );
  }
  if (!account) {
    return <main className="checkout-layout"><h1>{tr(locale, 'account')}</h1><p>{msg ?? tr(locale, 'loading')}</p></main>;
  }

  const tracker = trackerRef.current!;
  const subs = account.renewal?.subscriptions ?? [];
  const events = [...((account.accountEvents ?? []) as AccountTimelineEvent[])]
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

  return (
    <main className="checkout-layout">
      <div className="actions">
        <h1>{tr(locale, 'account')}</h1>
        <button
          type="button"
          className="secondary"
          onClick={async () => {
            const res = await signOutSession();
            if (res.ok) setSignedOut(true);
            else setMsg(friendlyAccountError(res.code, locale));
          }}
        >
          {tr(locale, 'signOut')}
        </button>
      </div>
      {account.profile && (
        <section className="panel">
          <p><strong>{tr(locale, 'email')}:</strong> {account.profile.email}</p>
        </section>
      )}
      {msg && <p className="refusal" role="alert">{msg}</p>}
      <section className="panel" id="subscriptions">
        <h2>{tr(locale, 'subscriptions')}</h2>
        {subs.map(sub => {
          const editor = account.subscriptionEditors.find(e => e.subscriptionId === sub.subscriptionId);
          const subEvents = subs.length > 1 ? events.filter(ev => !ev.entityId || ev.entityId === sub.subscriptionId) : events;
          return (
            <SubscriptionCard
              key={sub.subscriptionId}
              config={config}
              locale={locale}
              sub={sub}
              editor={editor}
              events={subEvents}
              tracker={tracker}
              accountSeqRef={seqRef}
              onReload={() => reload()}
              onNotice={setMsg}
            />
          );
        })}
      </section>
      <section className="panel" data-account-orders="">
        <h2>{tr(locale, 'orders')}</h2>
        {orders.length ? (
          <ul>
            {orders.map(order => (
              <li key={order.orderId} data-order={order.orderId}>
                <span>
                  {fmtDate(order.createdAt, locale)} — {tr(locale, order.status)} —{' '}
                  {formatAmount(toDisplayAmount(order.total.amountMinor, order.total.currency), { locale })}
                </span>
                {purchaseSummary(order, locale).lines.map(line => <p key={line.key}>{line.text}</p>)}
                {order.recoverableCheckout && (
                  <button
                    type="button"
                    {...{ [attribute.action]: action.complete_order_payment }}
                    onClick={async () => {
                      const out = await startOrderRecovery(order.orderId, config.id, routes.completion[locale], p => location.assign(p));
                      if (!out.handedOff && out.errorCode) setMsg(friendlyAccountError(out.errorCode, locale));
                      else if (!out.handedOff && out.fallbackRoute === 'account') {
                        setMsg((locale as string) === 'pl'
                          ? 'To zamówienie nie ma już oczekującej płatności.'
                          : 'This order no longer has a pending payment.');
                      } else if (!out.handedOff && out.fallbackRoute === 'builder') {
                        onNavigate(routes.builder[locale]);
                      }
                    }}
                  >
                    {tr(locale, 'completePayment')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="small">{tr(locale, 'noOrders')}</p>}
      </section>
    </main>
  );
}

function SubscriptionCard({ config, locale, sub, editor, events, tracker, accountSeqRef, onReload, onNotice }: {
  config: StoreConfig; locale: Locale; sub: NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
  editor: AccountReadValue['subscriptionEditors'][number] | undefined; events: readonly AccountTimelineEvent[];
  tracker: ReturnType<typeof createCareWriteTracker>; accountSeqRef: { current: number };
  onReload: () => Promise<void>; onNotice: (m: string | null) => void;
}) {
  const [offerStep, setOfferStep] = useState<'none' | 'ask' | 'ready' | 'offer'>('none');
  const [preset, setPreset] = useState('1_month');
  const [saveOffer, setSaveOffer] = useState<NonNullable<AccountReadValue['saveOffer']> | null>(null);
  const [cancelKey, setCancelKey] = useState('');
  const [reason, setReason] = useState('');
  const [confirmTiming, setConfirmTiming] = useState<string | null>(null);
  const [timingOk, setTimingOk] = useState(false);
  const offerGenRef = useRef<string | null | undefined>(sub.saveOfferGeneration);
  const care = config.renewal.subscriptionCare;

  useEffect(() => {
    if (shouldInvalidateSaveOffer(offerGenRef.current, sub.saveOfferGeneration, sub.status)) {
      setOfferStep('none');
      setSaveOffer(null);
    }
    offerGenRef.current = sub.saveOfferGeneration;
    setConfirmTiming(null);
    setTimingOk(false);
  }, [sub.saveOfferGeneration, sub.status]);

  async function dispatchWrite(op: CareWriteOp, input: Record<string, unknown>, retry = false) {
    const res = retry
      ? await tracker.retry(op, (input as { subscriptionRef?: string }).subscriptionRef)
      : await tracker.submit(op, input);
    if (!res) return;
    if (!res.ok) {
      if (!res.busy && res.result) onNotice(friendlyAccountError(res.result.code, locale));
      return;
    }
    if (res.uncertain) { onNotice(tr(locale, 'uncertain')); return; }
    if (!res.result.ok) { onNotice(friendlyAccountError(res.result.code, locale)); return; }
    if (op === 'subscription.cancelDirect') { setCancelKey(res.key); setOfferStep('none'); setSaveOffer(null); }
    if (op === 'subscription.cancelFeedback') { setCancelKey(''); setReason(''); }
    if (op === 'subscription.acceptSaveOffer') { setOfferStep('none'); setSaveOffer(null); }
    onNotice(null);
    await onReload();
  }

  async function runCare(careAction: (typeof care.actions.active)[number]) {
    if (requiresChargeTimingConfirmation(sub, careAction) && confirmTiming !== careAction) {
      setConfirmTiming(careAction);
      setTimingOk(false);
      return;
    }
    const res = await submitCareCommand(sub, careAction, {
      subscriptionRef: sub.subscriptionId,
      action: careAction,
      ...(careAction === 'pause'
        ? { pausePreset: care.pausePresets.default ?? '1_month', reason: `pause_duration=${care.pausePresets.default ?? '1_month'}` }
        : {}),
      ...(careAction === 'slide'
        ? { newNextCycleAt: new Date(Date.now() + care.terms.slideMinDays * 86_400_000).toISOString() }
        : {}),
    }, timingOk);
    if (!res.ok) {
      onNotice(friendlyAccountError(res.code, locale));
    } else {
      setConfirmTiming(null);
      onNotice(null);
      await onReload();
    }
  }

  const careStateAnchor = statusAnchor(sub.status);
  const alignmentProtected = (sub as { deliveryAlignment?: { state?: string } | null }).deliveryAlignment?.state === 'protected';
  const cancelAnchor = { [attribute.action]: action.cancel_subscription };

  return (
    <>
      <p data-care-state={sub.status} {...(careStateAnchor ? { [attribute.state]: careStateAnchor } : {})}>
        <strong>{tr(locale, 'status')}:</strong> {tr(locale, sub.status)}
      </p>
      <p><strong>{tr(locale, 'nextDelivery')}:</strong> {fmtDate(sub.nextCycleAt, locale)}</p>
      {alignmentProtected && (
        <p className="notice" {...{ [attribute.state]: accountStateAnchors.delivery_protected }}>
          {tr(locale, 'protectedCycle')}
        </p>
      )}
      {sub.action && (
        <div className="refusal" role="alert" {...{ [attribute.state]: accountStateAnchors.subscription_payment_blocked }}>
          <p>{tr(locale, 'paymentIssue')}</p>
          <a {...{ [attribute.action]: action.repair_payment }} href={routes.repair[locale]}>{tr(locale, 'repairLink')}</a>
        </div>
      )}
      {editor && (
        <div className="summary" data-testid="subscription-editor-entries">
          <ul>
            {editor.lines.map(line => (
              <li key={line.lineId}>
                {line.title ?? line.sku ?? line.variantId} × {line.qty}{' '}
                (<span {...{ [attribute.value]: value.cadence }}>{editor.cadenceDays} {tr(locale, 'cadenceDays')}</span>)
              </li>
            ))}
          </ul>
          {editor.recurringTotal && (
            <p>
              <strong {...{ [attribute.value]: value.recurring_total }}>
                {formatAmount(toDisplayAmount(editor.recurringTotal.amountMinor, editor.recurringTotal.currency), { locale })}
              </strong>
            </p>
          )}
        </div>
      )}
      <div className="actions">
        {(care.actions[sub.status as keyof typeof care.actions] ?? []).filter(a => a !== 'cancel').map(careAction => {
          const av = evaluateStarterSubscriptionAction(sub, editor, careAction, config, new Date().toISOString());
          if (!av.visible) return null;
          const mappedAction = careActionAnchors[careAction];
          return (
            <button
              key={careAction}
              type="button"
              disabled={!av.enabled}
              title={av.reason ? friendlyAccountError(av.reason, locale) : undefined}
              {...(mappedAction ? { [attribute.action]: mappedAction } : {})}
              onClick={() => void runCare(careAction)}
            >
              {tr(locale, careAction)}
            </button>
          );
        })}
        {['active', 'paused'].includes(sub.status) && !tracker.has('subscription.cancelDirect', sub.subscriptionId) && (
          <button
            type="button"
            className="secondary"
            {...cancelAnchor}
            onClick={() => {
              if (offerStep === 'none' && sub.saveOfferGeneration) setOfferStep('ask');
              else void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId });
            }}
          >
            {tr(locale, 'cancel')}
          </button>
        )}
      </div>
      {confirmTiming && (
        <div className="panel">
          <label className="consent">
            <input type="checkbox" checked={timingOk} onChange={e => setTimingOk(e.target.checked)} />
            <span>
              {tr(locale, 'confirmTiming')} ({confirmTiming === 'order_now'
                ? `${care.terms.orderNowDelayMinutes} min`
                : fmtDate(new Date(Date.now() + care.terms.reactivateDelayDays * 86_400_000).toISOString(), locale)})
            </span>
          </label>
          <button type="button" onClick={() => void runCare(confirmTiming as (typeof care.actions.active)[number])}>
            {tr(locale, confirmTiming)}
          </button>
        </div>
      )}
      {offerStep === 'ask' && ['active', 'paused'].includes(sub.status) && (
        <div className="panel">
          <p>{tr(locale, 'offerPrompt')}</p>
          <div className="actions">
            <button
              type="button"
              onClick={async () => {
                const seq = accountSeqRef.current;
                const gen = sub.saveOfferGeneration;
                const r = await readAccountData(sub.subscriptionId);
                const so = r.ok ? (r.value as AccountReadValue).saveOffer : null;
                if (seq !== accountSeqRef.current || tracker.has('subscription.cancelDirect', sub.subscriptionId)) return;
                if (!r.ok) { onNotice(friendlyAccountError(r.code, locale)); return; }
                if (so && so.subscriptionRef === sub.subscriptionId && so.generation === gen) {
                  if (so.kind === 'pause') setPreset(so.preselectedPausePreset);
                  setSaveOffer(so);
                  setOfferStep('offer');
                } else {
                  setOfferStep('ready');
                }
              }}
            >
              {tr(locale, 'showOffer')}
            </button>
            <button
              type="button"
              className="secondary"
              {...cancelAnchor}
              onClick={() => void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId })}
            >
              {tr(locale, 'keepCancel')}
            </button>
          </div>
        </div>
      )}
      {offerStep === 'offer' && saveOffer && ['active', 'paused'].includes(sub.status) && (
        <div className="panel">
          {saveOffer.kind === 'pause' && (
            <select
              aria-label={tr(locale, 'pause')}
              disabled={tracker.has('subscription.acceptSaveOffer', sub.subscriptionId)}
              value={preset}
              onChange={e => setPreset(e.target.value)}
            >
              {saveOffer.pausePresets.map(option => (
                <option key={option.pausePreset} value={option.pausePreset}>{option.pausePreset.replaceAll('_', ' ')}</option>
              ))}
            </select>
          )}
          <p data-save-offer="" {...{ [attribute.state]: accountStateAnchors.save_offer_shown }}>
            {tr(locale, saveOffer.kind === 'reschedule' ? 'slide' : saveOffer.kind)}
          </p>
          <button
            type="button"
            {...{ [attribute.action]: action.accept_save_offer }}
            onClick={() => {
              const terms = saveOffer.kind === 'pause'
                ? saveOffer.pausePresets.find(option => option.pausePreset === preset)
                : saveOffer.kind === 'reschedule' ? { newNextCycleAt: saveOffer.newNextCycleAt } : {};
              if (terms) {
                void dispatchWrite('subscription.acceptSaveOffer', {
                  subscriptionRef: sub.subscriptionId, generation: saveOffer.generation, kind: saveOffer.kind, ...terms,
                });
              }
            }}
          >
            {tr(locale, 'acceptOffer')}
          </button>
          <button
            type="button"
            className="secondary"
            {...cancelAnchor}
            onClick={() => void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId })}
          >
            {tr(locale, 'dismissOffer')}
          </button>
        </div>
      )}
      {cancelKey && (
        <div className="panel">
          <p>{tr(locale, 'feedbackPrompt')}</p>
          <select value={reason} onChange={e => setReason(e.target.value)}>
            <option value="">—</option>
            {care.retentionReasons.map(item => <option key={item} value={item}>{item.replaceAll('_', ' ')}</option>)}
          </select>
          <div className="actions">
            <button
              type="button"
              onClick={() => reason
                ? void dispatchWrite('subscription.cancelFeedback', {
                    subscriptionRef: sub.subscriptionId, cancelCommandKey: cancelKey, reasonCode: reason,
                  })
                : setCancelKey('')}
            >
              {tr(locale, 'sendFeedback')}
            </button>
            <button type="button" className="secondary" onClick={() => setCancelKey('')}>
              {tr(locale, 'skipFeedback')}
            </button>
          </div>
        </div>
      )}
      {tracker.pending()
        .filter(p => (p.input as { subscriptionRef?: string }).subscriptionRef === sub.subscriptionId)
        .map(p => (
          <button
            key={p.op}
            type="button"
            className="secondary"
            disabled={p.running}
            onClick={() => void dispatchWrite(p.op, p.input, true)}
          >
            {tr(locale, 'retryAction')}
          </button>
        ))}
      <h3>{tr(locale, 'timeline')}</h3>
      {events.length ? (
        <ol data-subscription-timeline="">
          {events.map(ev => (
            <li key={ev.eventId}>
              <strong>{timelineEventLabel(ev.eventType, locale)}</strong> —{' '}
              <time dateTime={ev.occurredAt}>{fmtDate(ev.occurredAt, locale)}</time>
            </li>
          ))}
        </ol>
      ) : <p className="small">{tr(locale, 'noEvents')}</p>}
      <AddressEditor config={config} locale={locale} subscriptionRef={sub.subscriptionId} onNotice={onNotice} />
    </>
  );
}

function AddressEditor({ config, locale, subscriptionRef, onNotice }: {
  config: StoreConfig; locale: Locale; subscriptionRef: string; onNotice: (m: string) => void;
}) {
  const us = needsUSAddressRegion(config);
  const [f, setF] = useState({ recipientName: '', line1: '', postalCode: '', city: '', phone: '', subdivisionCode: '' });
  const textFields = [
    ['recipient', 'recipientName', undefined],
    ['line1', 'line1', field.address_line1],
    ['postalCode', 'postalCode', field.postal_code],
    ['city', 'city', field.city],
  ] as const;

  return (
    <details>
      <summary>{tr(locale, 'addressTitle')}</summary>
      <form
        className="fields"
        onSubmit={async e => {
          e.preventDefault();
          const res = await updateSubscriptionAddress(subscriptionRef, f, config);
          onNotice(res.ok ? tr(locale, 'addressSaved') : friendlyAccountError(res.code, locale));
        }}
      >
        {textFields.map(([labelKey, key, anchorField]) => (
          <label key={key}>
            {tr(locale, labelKey)}
            <input
              required
              {...(anchorField ? { [attribute.field]: anchorField } : {})}
              value={f[key]}
              onChange={e => setF({ ...f, [key]: e.target.value })}
            />
          </label>
        ))}
        {us && (
          <label>
            {tr(locale, 'state')}
            <input
              required
              maxLength={16}
              {...{ [attribute.field]: field.address_region }}
              value={f.subdivisionCode}
              onChange={e => setF({ ...f, subdivisionCode: e.target.value })}
            />
          </label>
        )}
        <label>
          {tr(locale, 'phone')}
          <input
            required
            type="tel"
            {...{ [attribute.field]: field.phone }}
            value={f.phone}
            onChange={e => setF({ ...f, phone: e.target.value })}
          />
        </label>
        <button type="submit">{tr(locale, 'saveAddress')}</button>
      </form>
    </details>
  );
}
