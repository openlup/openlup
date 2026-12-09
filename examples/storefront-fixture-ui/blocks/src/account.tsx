import { useEffect, useRef, useState } from 'react';
import { formatAmount, toDisplayAmount } from '@openlup/platform/storefront';
import {
  createCareWriteTracker, evaluateStarterSubscriptionAction, friendlyAccountError, needsUSAddressRegion, readAccountData,
  readOrderHistory, recoverSubscriptionPayment, recoveryStateText, requestAuthCode, requiresChargeTimingConfirmation,
  resolvePostAuthDestination, safeAccountReturn, shouldInvalidateSaveOffer, signOutSession, startOrderRecovery, submitCareCommand,
  timelineEventLabel, updateSubscriptionAddress, verifyAuthCallback, verifyAuthCode, type AccountOrderItem,
  type AccountReadValue, type AccountTimelineEvent, type CareWriteOp,
} from '@starter/shared/account-client';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { routes } from '@starter/shared/routes';

const pairs = {
  account: ['Account', 'Konto'], loading: ['Loading account details…', 'Wczytywanie danych konta…'], signIn: ['Sign in', 'Zaloguj się'], signOut: ['Sign out', 'Wyloguj się'],
  email: ['Email', 'Adres e-mail'], code: ['Sign-in token', 'Token logowania'], sendCode: ['Request a sandbox sign-in link', 'Poproś o testowy link logowania'], verify: ['Verify code', 'Sprawdź kod'],
  callbackBody: ['Confirming your sign-in session…', 'Potwierdzanie sesji logowania…'], continueLabel: ['Continue', 'Kontynuuj'],
  codeSent: ['Sign-in request accepted. Check your email for the sign-in token.', 'Żądanie logowania (accepted) wysłane — sprawdź skrzynkę e-mail.'], subscriptions: ['Subscriptions', 'Subskrypcje'],
  status: ['Status', 'Status'], nextDelivery: ['Next delivery', 'Kolejna dostawa'], cadenceDays: ['days', 'dni'],
  protectedCycle: ['Late delivery protection applied — next renewal shifted later monotonically.', 'Aktywna ochrona opóźnionej dostawy — kolejne odnowienie przesunięte później.'],
  paymentIssue: ['Action needed: update or confirm your payment method to keep renewals active.', 'Wymagane działanie: zaktualizuj metodę płatności, aby utrzymać odnowienia.'],
  repairLink: ['Resolve payment issue', 'Napraw płatność'], timeline: ['Subscription timeline', 'Oś czasu subskrypcji'], noEvents: ['No subscription events recorded yet.', 'Brak zapisanych zdarzeń subskrypcji.'],
  pause: ['Pause', 'Wstrzymaj'], skip: ['Skip delivery', 'Pomiń dostawę'], slide: ['Reschedule', 'Przesuń datę'], resume: ['Resume', 'Wznów'], order_now: ['Order now', 'Zamów teraz'],
  reactivate: ['Reactivate', 'Aktywuj ponownie'], cancel: ['Cancel subscription', 'Anuluj subskrypcję'], confirmTiming: ['I confirm the upcoming charge timing shown above.', 'Potwierdzam przedstawiony termin obciążenia.'],
  offerPrompt: ['Before cancelling, would you like to view an alternative option?', 'Czy przed anulowaniem chcesz zobaczyć alternatywną opcję?'], showOffer: ['View option', 'Pokaż opcję'],
  keepCancel: ['Proceed to cancel', 'Przejdź do anulowania'], acceptOffer: ['Apply option', 'Zastosuj opcję'], dismissOffer: ['Keep cancelling', 'Kontynuuj anulowanie'],
  feedbackPrompt: ['Optional: why are you cancelling?', 'Opcjonalnie: podaj powód rezygnacji'], sendFeedback: ['Send feedback', 'Wyślij opinię'], skipFeedback: ['Skip feedback', 'Pomiń'],
  retryAction: ['Retry pending action', 'Ponów oczekującą akcję'], uncertain: ['The result is uncertain. Retry this exact action without changing your selection.', 'Wynik operacji jest niepewny. Ponów dokładnie tę samą akcję.'],
  orders: ['Orders', 'Zamówienia'], completePayment: ['Complete payment for this order', 'Dokończ płatność za to zamówienie'], noOrders: ['No orders recorded yet.', 'Brak zapisanych zamówień.'], addressTitle: ['Update delivery address', 'Zmień adres dostawy'],
  recipient: ['Recipient name', 'Odbiorca'], line1: ['Street address', 'Ulica i numer'], postalCode: ['Postal code', 'Kod pocztowy'], city: ['City', 'Miasto'], state: ['State / region', 'Województwo / stan'],
  phone: ['Phone', 'Telefon'], saveAddress: ['Save address', 'Zapisz adres'], addressSaved: ['Delivery address updated.', 'Adres dostawy zaktualizowany.'], repairTitle: ['Payment recovery', 'Naprawa płatności'],
  authorizeRetry: ['Authorize payment retry', 'Zatwierdź ponowienie płatności'], refreshStatus: ['Refresh status', 'Odśwież status'], supportLink: ['Contact support', 'Pomoc'], termsTitle: ['Terms & Subscription Policy', 'Regulamin i zasady subskrypcji'],
  returnsLink: ['Returns policy', 'Zasady zwrotów'], limitsLink: ['Storefront limits', 'Ograniczenia sklepu'], privacyTitle: ['Privacy & Data', 'Prywatność i dane'],
  termsIntro: ['Purchases on this store follow transparent recurring terms and late-delivery protection.', 'Zakupy podlegają jawnym warunkom cyklicznym oraz ochronie przed opóźnionymi dostawami.'],
  privacyBody: ['Account, payment and order records remain scoped to your store customer session.', 'Dane konta, płatności i zamówień są przypisane do Twojej sesji klienta.'],
  invariantNote: ['If a shipment arrives late, the next subscription renewal shifts forward — renewals never stack earlier.', 'W razie opóźnionej dostawy kolejny cykl subskrypcji przesuwa się do przodu i nigdy nie przyspiesza.'],
  active: ['Active', 'Aktywna'], paused: ['Paused', 'Wstrzymana'], cancelled: ['Cancelled', 'Anulowana'], paid: ['Paid', 'Opłacone'], pending_payment: ['Payment pending', 'Oczekuje na płatność'],
} as const;
const tr = (locale: Locale, key: string) => ((pairs as Record<string, readonly [string, string]>)[key]?.[(locale as string) === 'pl' ? 1 : 0]) ?? key;
const fmtDate = (iso: string | null | undefined, locale: Locale) => iso ? new Date(iso).toLocaleDateString(locale) : '—';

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
    const seq = ++seqRef.current, [accRes, ordRes] = await Promise.all([readAccountData(), readOrderHistory()]);
    if (!active.current || seq !== seqRef.current) return;
    if (!accRes.ok) { if (accRes.code === 'customer_session_required') setSignedOut(true); else setMsg(friendlyAccountError(accRes.code, locale)); return; }
    setSignedOut(false); setAccount(accRes.value as AccountReadValue);
    if (ordRes.ok && Array.isArray((ordRes.value as { orders?: unknown }).orders)) setOrders((ordRes.value as { orders: AccountOrderItem[] }).orders);
  }
  useEffect(() => { const active = { current: true }; void reload(active); return () => { active.current = false; }; }, []);
  if (signedOut) return <main className="checkout-layout"><h1>{tr(locale, 'account')}</h1><section className="panel"><p>{friendlyAccountError('customer_session_required', locale)}</p><a className="button-link" href={`${routes.auth[locale]}?${new URLSearchParams({ returnTo: safeAccountReturn(locale, location.search) })}`}>{tr(locale, 'signIn')}</a></section></main>;
  if (!account) return <main className="checkout-layout"><h1>{tr(locale, 'account')}</h1><p>{msg ?? tr(locale, 'loading')}</p></main>;

  const tracker = trackerRef.current!, subs = account.renewal?.subscriptions ?? [];
  const events = [...((account.accountEvents ?? []) as AccountTimelineEvent[])].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

  return (
    <main className="checkout-layout">
      <div className="actions"><h1>{tr(locale, 'account')}</h1><button type="button" className="secondary" onClick={async () => {
        const res = await signOutSession(); if (res.ok) setSignedOut(true); else setMsg(friendlyAccountError(res.code, locale));
      }}>{tr(locale, 'signOut')}</button></div>
      {account.profile && <section className="panel"><p><strong>{tr(locale, 'email')}:</strong> {account.profile.email}</p></section>}
      {msg && <p className="refusal" role="alert">{msg}</p>}
      <section className="panel" id="subscriptions"><h2>{tr(locale, 'subscriptions')}</h2>
        {subs.map(sub => {
          const editor = account.subscriptionEditors.find(e => e.subscriptionId === sub.subscriptionId);
          const subEvents = subs.length > 1 ? events.filter(ev => !ev.entityId || ev.entityId === sub.subscriptionId) : events;
          return <SubscriptionCard key={sub.subscriptionId} config={config} locale={locale} sub={sub} editor={editor} events={subEvents} tracker={tracker} accountSeqRef={seqRef} onReload={() => reload()} onNotice={setMsg} />;
        })}
      </section>
      <section className="panel" data-account-orders=""><h2>{tr(locale, 'orders')}</h2>
        {orders.length ? <ul>{orders.map(o => <li key={o.orderId} data-order={o.orderId}><span>{fmtDate(o.createdAt, locale)} — {tr(locale, o.status)} — {formatAmount(toDisplayAmount(o.total.amountMinor, o.total.currency), { locale })}</span>
          {o.recoverableCheckout && <button type="button" onClick={async () => {
            const out = await startOrderRecovery(o.orderId, config.id, routes.completion[locale], p => location.assign(p));
            if (!out.handedOff && out.errorCode) setMsg(friendlyAccountError(out.errorCode, locale));
            else if (!out.handedOff && out.fallbackRoute === 'account') setMsg((locale as string) === 'pl' ? 'To zamówienie nie ma już oczekującej płatności.' : 'This order no longer has a pending payment.');
            else if (!out.handedOff && out.fallbackRoute === 'builder') onNavigate(routes.builder[locale]);
          }}>{tr(locale, 'completePayment')}</button>}</li>)}</ul> : <p className="small">{tr(locale, 'noOrders')}</p>}
      </section></main>
  );
}

function SubscriptionCard({ config, locale, sub, editor, events, tracker, accountSeqRef, onReload, onNotice }: {
  config: StoreConfig; locale: Locale; sub: NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
  editor: AccountReadValue['subscriptionEditors'][number] | undefined; events: readonly AccountTimelineEvent[];
  tracker: ReturnType<typeof createCareWriteTracker>; accountSeqRef: { current: number };
  onReload: () => Promise<void>; onNotice: (m: string | null) => void;
}) {
  const [offerStep, setOfferStep] = useState<'none' | 'ask' | 'ready' | 'offer'>('none'), [preset, setPreset] = useState('1_month');
  const [saveOffer, setSaveOffer] = useState<NonNullable<AccountReadValue['saveOffer']> | null>(null);
  const [cancelKey, setCancelKey] = useState(''), [reason, setReason] = useState(''), [confirmTiming, setConfirmTiming] = useState<string | null>(null), [timingOk, setTimingOk] = useState(false);
  const offerGenRef = useRef<string | null | undefined>(sub.saveOfferGeneration), care = config.renewal.subscriptionCare;
  useEffect(() => {
    if (shouldInvalidateSaveOffer(offerGenRef.current, sub.saveOfferGeneration, sub.status)) { setOfferStep('none'); setSaveOffer(null); }
    offerGenRef.current = sub.saveOfferGeneration;
    setConfirmTiming(null); setTimingOk(false);
  }, [sub.saveOfferGeneration, sub.status]);
  async function dispatchWrite(op: CareWriteOp, input: Record<string, unknown>, retry = false) {
    const res = retry ? await tracker.retry(op, (input as { subscriptionRef?: string }).subscriptionRef) : await tracker.submit(op, input);
    if (!res) return;
    if (!res.ok) { if (!res.busy && res.result) onNotice(friendlyAccountError(res.result.code, locale)); return; }
    if (res.uncertain) { onNotice(tr(locale, 'uncertain')); return; }
    if (!res.result.ok) { onNotice(friendlyAccountError(res.result.code, locale)); return; }
    if (op === 'subscription.cancelDirect') { setCancelKey(res.key); setOfferStep('none'); setSaveOffer(null); }
    if (op === 'subscription.cancelFeedback') { setCancelKey(''); setReason(''); }
    if (op === 'subscription.acceptSaveOffer') { setOfferStep('none'); setSaveOffer(null); }
    onNotice(null); await onReload();
  }
  async function runCare(action: (typeof care.actions.active)[number]) {
    if (requiresChargeTimingConfirmation(sub, action) && confirmTiming !== action) { setConfirmTiming(action); setTimingOk(false); return; }
    const res = await submitCareCommand(sub, action, { subscriptionRef: sub.subscriptionId, action,
      ...(action === 'pause' ? { pausePreset: care.pausePresets.default ?? '1_month', reason: `pause_duration=${care.pausePresets.default ?? '1_month'}` } : {}),
      ...(action === 'slide' ? { newNextCycleAt: new Date(Date.now() + care.terms.slideMinDays * 86_400_000).toISOString() } : {}) }, timingOk);
    if (!res.ok) onNotice(friendlyAccountError(res.code, locale)); else { setConfirmTiming(null); onNotice(null); await onReload(); }
  }
  return <>
    <p data-care-state={sub.status}><strong>{tr(locale, 'status')}:</strong> {tr(locale, sub.status)}</p>
    <p><strong>{tr(locale, 'nextDelivery')}:</strong> {fmtDate(sub.nextCycleAt, locale)}</p>
    {(sub as { deliveryAlignment?: { state?: string } | null }).deliveryAlignment?.state === 'protected' && <p className="notice">{tr(locale, 'protectedCycle')}</p>}
    {sub.action && <div className="refusal" role="alert"><p>{tr(locale, 'paymentIssue')}</p><a href={routes.repair[locale]}>{tr(locale, 'repairLink')}</a></div>}
    {editor && <div className="summary" data-testid="subscription-editor-entries"><ul>{editor.lines.map(l => <li key={l.lineId}>{l.title ?? ''} × {l.qty} ({editor.cadenceDays} {tr(locale, 'cadenceDays')})</li>)}</ul>{editor.recurringTotal && <p><strong>{formatAmount(toDisplayAmount(editor.recurringTotal.amountMinor, editor.recurringTotal.currency), { locale })}</strong></p>}</div>}
    <div className="actions">
      {(care.actions[sub.status as keyof typeof care.actions] ?? []).filter(a => a !== 'cancel').map(action => { const av = evaluateStarterSubscriptionAction(sub, editor, action, config); return av.visible ? <button key={action} type="button" disabled={!av.enabled} title={av.reason ? friendlyAccountError(av.reason, locale) : undefined} onClick={() => void runCare(action)}>{tr(locale, action)}</button> : null; })}
      {['active', 'paused'].includes(sub.status) && !tracker.has('subscription.cancelDirect', sub.subscriptionId) && <button type="button" className="secondary" onClick={() => { if (offerStep === 'none' && sub.saveOfferGeneration) setOfferStep('ask'); else void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId }); }}>{tr(locale, 'cancel')}</button>}
    </div>
    {confirmTiming && <div className="panel"><label className="consent"><input type="checkbox" checked={timingOk} onChange={e => setTimingOk(e.target.checked)} />
      <span>{tr(locale, 'confirmTiming')} ({confirmTiming === 'order_now' ? `${care.terms.orderNowDelayMinutes} min` : fmtDate(new Date(Date.now() + care.terms.reactivateDelayDays * 86_400_000).toISOString(), locale)})</span></label><button type="button" onClick={() => void runCare(confirmTiming as (typeof care.actions.active)[number])}>{tr(locale, confirmTiming)}</button></div>}
    {offerStep === 'ask' && ['active', 'paused'].includes(sub.status) && <div className="panel"><p>{tr(locale, 'offerPrompt')}</p><div className="actions">
      <button type="button" onClick={async () => { const seq = accountSeqRef.current, gen = sub.saveOfferGeneration, r = await readAccountData(sub.subscriptionId), so = r.ok ? (r.value as AccountReadValue).saveOffer : null; if (seq !== accountSeqRef.current || tracker.has('subscription.cancelDirect', sub.subscriptionId)) return; if (!r.ok) { onNotice(friendlyAccountError(r.code, locale)); return; } if (so && so.subscriptionRef === sub.subscriptionId && so.generation === gen) { if (so.kind === 'pause') setPreset(so.preselectedPausePreset); setSaveOffer(so); setOfferStep('offer'); } else setOfferStep('ready'); }}>{tr(locale, 'showOffer')}</button>
      <button type="button" className="secondary" onClick={() => void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId })}>{tr(locale, 'keepCancel')}</button>
    </div></div>}
    {offerStep === 'offer' && saveOffer && ['active', 'paused'].includes(sub.status) && <div className="panel">
      {saveOffer.kind === 'pause' && <select aria-label={tr(locale, 'pause')} disabled={tracker.has('subscription.acceptSaveOffer', sub.subscriptionId)} value={preset} onChange={e => setPreset(e.target.value)}>{saveOffer.pausePresets.map(o => <option key={o.pausePreset} value={o.pausePreset}>{o.pausePreset.replaceAll('_', ' ')}</option>)}</select>}
      <p data-save-offer="">{tr(locale, saveOffer.kind === 'reschedule' ? 'slide' : saveOffer.kind)}</p>
      <button type="button" onClick={() => { const terms = saveOffer.kind === 'pause' ? saveOffer.pausePresets.find(o => o.pausePreset === preset) : saveOffer.kind === 'reschedule' ? { newNextCycleAt: saveOffer.newNextCycleAt } : {}; if (terms) void dispatchWrite('subscription.acceptSaveOffer', { subscriptionRef: sub.subscriptionId, generation: saveOffer.generation, kind: saveOffer.kind, ...terms }); }}>{tr(locale, 'acceptOffer')}</button>
      <button type="button" className="secondary" onClick={() => void dispatchWrite('subscription.cancelDirect', { subscriptionRef: sub.subscriptionId })}>{tr(locale, 'dismissOffer')}</button>
    </div>}
    {cancelKey && <div className="panel"><p>{tr(locale, 'feedbackPrompt')}</p><select value={reason} onChange={e => setReason(e.target.value)}><option value="">—</option>{care.retentionReasons.map(r => <option key={r} value={r}>{r.replaceAll('_', ' ')}</option>)}</select>
      <div className="actions"><button type="button" onClick={() => reason ? void dispatchWrite('subscription.cancelFeedback', { subscriptionRef: sub.subscriptionId, cancelCommandKey: cancelKey, reasonCode: reason }) : setCancelKey('')}>{tr(locale, 'sendFeedback')}</button><button type="button" className="secondary" onClick={() => setCancelKey('')}>{tr(locale, 'skipFeedback')}</button></div></div>}
    {tracker.pending().filter(p => (p.input as { subscriptionRef?: string }).subscriptionRef === sub.subscriptionId).map(p => <button key={p.op} type="button" className="secondary" disabled={p.running} onClick={() => void dispatchWrite(p.op, p.input, true)}>{tr(locale, 'retryAction')}</button>)}
    <h3>{tr(locale, 'timeline')}</h3>
    {events.length ? <ol data-subscription-timeline="">{events.map(ev => <li key={ev.eventId}><strong>{timelineEventLabel(ev.eventType, locale)}</strong> — <time dateTime={ev.occurredAt}>{fmtDate(ev.occurredAt, locale)}</time></li>)}</ol> : <p className="small">{tr(locale, 'noEvents')}</p>}
    <AddressEditor config={config} locale={locale} subscriptionRef={sub.subscriptionId} onNotice={onNotice} />
  </>;
}

function AddressEditor({ config, locale, subscriptionRef, onNotice }: { config: StoreConfig; locale: Locale; subscriptionRef: string; onNotice: (m: string) => void }) {
  const us = needsUSAddressRegion(config), [f, setF] = useState({ recipientName: '', line1: '', postalCode: '', city: '', phone: '', subdivisionCode: '' });
  const textFields = [['recipient', 'recipientName'], ['line1', 'line1'], ['postalCode', 'postalCode'], ['city', 'city']] as const;
  return <details><summary>{tr(locale, 'addressTitle')}</summary><form className="fields" onSubmit={async e => {
    e.preventDefault(); const res = await updateSubscriptionAddress(subscriptionRef, f, config); onNotice(res.ok ? tr(locale, 'addressSaved') : friendlyAccountError(res.code, locale));
  }}>{textFields.map(([l, k]) => <label key={k}>{tr(locale, l)}<input required value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value })} /></label>)}{us && <label>{tr(locale, 'state')}<input required maxLength={16} value={f.subdivisionCode} onChange={e => setF({ ...f, subdivisionCode: e.target.value })} /></label>}<label>{tr(locale, 'phone')}<input required type="tel" value={f.phone} onChange={e => setF({ ...f, phone: e.target.value })} /></label><button type="submit">{tr(locale, 'saveAddress')}</button></form></details>;
}
export function AuthView({ locale, isCallback, onNavigate }: { config: StoreConfig; locale: Locale; isCallback: boolean; onNavigate: (p: string) => void }) {
  const [email, setEmail] = useState(''), [msg, setMsg] = useState<string | null>(null), [isErr, setIsErr] = useState(false);
  const finish = () => onNavigate(resolvePostAuthDestination(locale, new URLSearchParams(location.search).get('returnTo')));
  return <main className="checkout-layout"><h1>{tr(locale, 'signIn')}</h1>
    {msg && <p className={isErr ? 'refusal' : 'notice action-result'} role={isErr ? 'alert' : 'status'}>{msg}</p>}
    {isCallback ? <section className="panel"><p>{tr(locale, 'callbackBody')}</p><button type="button" onClick={async () => {
      const q = new URLSearchParams(location.search), r = await verifyAuthCallback(q.get('token') ?? '', q.get('state') ?? '', locale);
      if (r.ok) finish(); else { setIsErr(true); setMsg(friendlyAccountError(r.code, locale)); }
    }}>{tr(locale, 'continueLabel')}</button></section> : <>
      <form className="panel fields" onSubmit={async e => { e.preventDefault(); const r = await requestAuthCode(email, locale); setIsErr(!r.ok); setMsg(r.ok ? tr(locale, 'codeSent') : friendlyAccountError(r.code, locale)); }}><label>{tr(locale, 'email')}<input required type="email" value={email} onChange={e => setEmail(e.target.value)} /></label><button type="submit">{tr(locale, 'sendCode')}</button></form>
      <form className="panel fields" onSubmit={async e => { e.preventDefault(); const submitted = String(new FormData(e.currentTarget).get('token') ?? ''); const r = await verifyAuthCode(submitted, locale); if (r.ok) finish(); else { setIsErr(true); setMsg(friendlyAccountError(r.code, locale)); } }}><label>{tr(locale, 'code')}<input name="token" required type="password" maxLength={43} defaultValue="" /></label><button type="submit">{tr(locale, 'verify')}</button></form>
    </>}</main>;
}
export function PaymentRepairView({ config, locale }: { config: StoreConfig; locale: Locale }) {
  const [state, setState] = useState<Awaited<ReturnType<typeof recoverSubscriptionPayment>> | null>(null);
  const reqSeqRef = useRef(0), mountedRef = useRef(true);
  const run = (action: 'read' | 'authorize') => {
    const seq = ++reqSeqRef.current;
    void recoverSubscriptionPayment(action, locale, config).then(next => {
      if (mountedRef.current && seq === reqSeqRef.current) setState(next);
    });
  };
  useEffect(() => { mountedRef.current = true; run('read'); return () => { mountedRef.current = false; }; }, []);
  return <main className="checkout-layout"><h1>{tr(locale, 'repairTitle')}</h1><section className="panel" aria-live="polite">
    <p>{state ? recoveryStateText(config, state, locale) : tr(locale, 'loading')}</p><div className="actions">
      {state === 'login_required' && <a className="button-link" href={routes.auth[locale]}>{tr(locale, 'signIn')}</a>}
      {(state === 'awaiting_confirmation' || state === 'exhausted') && <button type="button" onClick={() => run('authorize')}>{tr(locale, 'authorizeRetry')}</button>}
      <button type="button" className="secondary" onClick={() => run('read')}>{tr(locale, 'refreshStatus')}</button><a href={routes.support[locale]}>{tr(locale, 'supportLink')}</a>
    </div></section><p className="notice">{tr(locale, 'invariantNote')}</p></main>;
}
export function TermsView({ locale, returnsDays }: { locale: Locale; returnsDays: number }) {
  return <main className="checkout-layout"><article className="panel prose"><h1>{tr(locale, 'termsTitle')}</h1><p>{tr(locale, 'termsIntro')}</p>
    <p className="notice">{tr(locale, 'invariantNote')}</p><h2>{tr(locale, 'privacyTitle')}</h2><p>{tr(locale, 'privacyBody')}</p>
    <p>{(locale as string) === 'pl' ? `Termin zwrotu: ${returnsDays} dni.` : `Returns window: ${returnsDays} days.`}</p>
    <div className="actions"><a href={routes.returns[locale]}>{tr(locale, 'returnsLink')}</a><a href={routes.limits[locale]}>{tr(locale, 'limitsLink')}</a></div></article></main>;
}
