import { useEffect, useRef, useState } from 'react';
import {
  formatAmount,
  storefrontAnchor,
  toDisplayAmount,
} from '@openlup/platform/storefront';
import {
  accountStateAnchors,
  orderFacts, orderTarget, renewalFacts, watchAccountSession,
  cardReplacement, savedMethodUsage, type CardChange,
  addressBlocker,
  addressRemedy,
  careEffect,
  careTarget,
  chargeTimingDate,
  createCareWriteTracker,
  evaluateStarterSubscriptionAction,
  friendlyAccountError,
  needsUSAddressRegion,
  readAccountData,
  readOrderDetail,
  readOrderHistory,
  readPaymentMethods,
  renewalDateTarget,
  requiresChargeTimingConfirmation,
  resolveOrderRecoveryRoute,
  safeAccountReturn,
  shouldInvalidateSaveOffer,
  signOutSession,
  startOrderRecovery,
  savedShippingAddresses,
  timelineEventLabel,
  type AccountOrderItem,
  type AccountReadValue,
  type AccountTimelineEvent,
  type CareWriteOp,
} from '@starter/shared/account-client';
import type { OperationValue } from '@starter/shared/api';
import { purchaseSummary } from '@starter/shared/checkout-browser';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { routes } from '@starter/shared/routes';
import { defaultAccountExtensions, type AccountPortalExtensions } from './extensions';

const { attribute, action, state: anchorState, field, value } = storefrontAnchor;

type AccountTabId =
  | 'overview'
  | 'subscriptions'
  | 'orders'
  | 'paymentMethods'
  | 'addresses'
  | 'privacy'
  | 'support';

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
  account: ['Account', 'Konto'],
  loading: ['Loading account details…', 'Wczytywanie danych konta…'],
  signIn: ['Sign in', 'Zaloguj się'],
  signOut: ['Sign out', 'Wyloguj się'],
  email: ['Email', 'Adres e-mail'],
  tab_overview: ['Overview', 'Przegląd'],
  tab_subscriptions: ['Subscriptions', 'Subskrypcje'],
  tab_orders: ['Orders', 'Zamówienia'],
  tab_paymentMethods: ['Payment methods', 'Metody płatności'],
  tab_addresses: ['Addresses', 'Adresy'],
  tab_privacy: ['Privacy', 'Prywatność'],
  tab_support: ['Support & Profile', 'Wsparcie i profil'],
  subscriptions: ['Subscriptions', 'Subskrypcje'],
  status: ['Status', 'Status'],
  nextRenewal: ['Next renewal', 'Kolejne odnowienie'],
  nextCharge: ['Next charge', 'Kolejne obciążenie'],
  pendingCharge: ['Pending renewal payment', 'Oczekująca płatność za odnowienie'],
  arrivalUnknown: ['No arrival date has been promised.', 'Termin doręczenia nie został potwierdzony.'],
  renewalDate: ['New renewal date', 'Nowa data odnowienia'],
  renewalDateRefused: ['Choose a different renewal date {range} days from now.', 'Wybierz inną datę odnowienia za {range} dni.'],
  cadenceDays: ['days', 'dni'],
  editPackage: ['Edit package', 'Edytuj pakiet'],
  protectedCycle: ['Late delivery protection applies to this renewal.', 'To odnowienie jest objęte ochroną w razie opóźnienia dostawy.'],
  paymentIssue: ['There is a problem with this renewal payment.', 'Wystąpił problem z płatnością za odnowienie.'],
  repairLink: ['Resolve payment issue', 'Napraw płatność'],
  timeline: ['Subscription timeline', 'Oś czasu subskrypcji'],
  noEvents: ['No subscription events recorded yet.', 'Brak zapisanych zdarzeń subskrypcji.'],
  pause: ['Pause', 'Wstrzymaj'],
  skip: ['Skip delivery', 'Pomiń dostawę'],
  slide: ['Reschedule', 'Przesuń datę'],
  resume: ['Resume', 'Wznów'],
  order_now: ['Order now', 'Zamów teraz'],
  reactivate: ['Reactivate', 'Aktywuj ponownie'],
  cancel: ['Cancel subscription', 'Anuluj subskrypcję'],
  confirmTiming: ['I confirm the upcoming charge timing shown above.', 'Potwierdzam przedstawiony termin obciążenia.'],
  offerPrompt: ['Before cancelling, would you like to view an alternative option?', 'Czy przed anulowaniem chcesz zobaczyć alternatywną opcję?'],
  showOffer: ['View option', 'Pokaż opcję'],
  keepCancel: ['Proceed to cancel', 'Przejdź do anulowania'],
  acceptOffer: ['Apply option', 'Zastosuj opcję'],
  dismissOffer: ['Keep cancelling', 'Kontynuuj anulowanie'],
  feedbackPrompt: ['Optional: why are you cancelling?', 'Opcjonalnie: podaj powód rezygnacji'],
  sendFeedback: ['Send feedback', 'Wyślij opinię'],
  skipFeedback: ['Skip feedback', 'Pomiń'],
  retryAction: ['Retry pending action', 'Ponów oczekującą akcję'],
  uncertain: ['The result is uncertain. Retry this exact action without changing your selection.', 'Wynik operacji jest niepewny. Ponów dokładnie tę samą akcję.'],
  orders: ['Orders', 'Zamówienia'],
  viewOrderDetail: ['View details & timeline', 'Szczegóły i śledzenie'],
  loadMoreOrders: ['Load more orders', 'Pokaż starsze zamówienia'],
  completePayment: ['Complete payment for this order', 'Dokończ płatność za to zamówienie'],
  tasks: ['Invoices, returns and order again', 'Faktury, zwroty i ponowny zakup'],
  preferences: ['Edit profile, billing and preferences', 'Edytuj profil, dane do faktur i preferencje'],
  noOrders: ['No orders recorded yet.', 'Brak zapisanych zamówień.'],
  addressTitle: ['Update delivery address', 'Zmień adres dostawy'],
  recipient: ['Recipient name', 'Odbiorca'],
  line1: ['Street address', 'Ulica i numer'],
  postalCode: ['Postal code', 'Kod pocztowy'],
  city: ['City', 'Miasto'],
  state: ['State / region', 'Województwo / stan'],
  phone: ['Phone', 'Telefon'],
  saveAddress: ['Save address', 'Zapisz adres'],
  savedLoad: ['Load saved addresses', 'Wczytaj zapisane adresy'],
  savedUse: ['Use this saved address', 'Użyj tego zapisanego adresu'],
  savedEmpty: ['No saved shipping addresses.', 'Brak zapisanych adresów dostawy.'],
  savedEffect: ['This subscription will use future edits to the selected address.', 'Ta subskrypcja uwzględni kolejne zmiany wybranego adresu.'],
  savedCurrent: ['Selected', 'Wybrano'],
  duration: ['Pause duration', 'Czas wstrzymania'],
  indefinite: ['Until I resume', 'Do wznowienia'],
  paymentMethodsTitle: ['Saved payment methods', 'Zapisane metody płatności'],
  paymentMethodsUnavailable: ['We could not load your saved payment methods.', 'Nie udało się wczytać zapisanych metod płatności.'],
  noPaymentMethods: ['No saved payment methods found.', 'Brak zapisanych metod płatności.'],
  paymentSetupUnavailable: ['This list does not identify a default. See each subscription for card changes. Contact support to revoke a method.',
    'Ta lista nie wskazuje domyślnej metody. Opcje wymiany karty znajdziesz przy subskrypcji. Aby wycofać metodę, skontaktuj się z obsługą.'],
  privacyTitle: ['Data export and account deletion', 'Eksport danych i usunięcie konta'],
  privacyUnavailable: ['You can’t request a data export or account deletion here.', 'Tutaj nie można zgłosić prośby o eksport danych ani usunięcie konta.'],
  supportRequests: ['Submit and track requests', 'Zgłoszenia i ich status'],
  supportTitle: ['Profile & Support', 'Profil i wsparcie'],
  supportUnavailable: ['You can’t send a support request here.', 'Tutaj nie można wysłać zgłoszenia do obsługi sklepu.'],
  contactStore: ['Contact the store by email', 'Skontaktuj się ze sklepem e-mailem'],
  activationGapNotice: ['Payment was captured; subscription activation is still being finalized.', 'Płatność została pobrana; aktywacja subskrypcji jest w trakcie finalizacji.'],
  close: ['Close', 'Zamknij'],
  active: ['Active', 'Aktywna'],
  paused: ['Paused', 'Wstrzymana'],
  cancelled: ['Cancelled', 'Anulowana'],
  paid: ['Paid', 'Opłacone'],
  pending_payment: ['Payment pending', 'Oczekuje na płatność'],
} as const;

const tr = (locale: Locale, key: string) =>
  ((accountCopy as Record<string, readonly [string, string]>)[key]?.[(locale as string) === 'pl' ? 1 : 0]) ?? key;

const retryLabels = {
  'subscription.address': 'addressTitle', 'subscription.savedAddress': 'savedUse',
  'subscription.cancelDirect': 'cancel', 'subscription.cancelFeedback': 'sendFeedback', 'subscription.acceptSaveOffer': 'acceptOffer',
} satisfies Record<Exclude<CareWriteOp, 'subscription.command'>, keyof typeof accountCopy>;

const fmtDate = (iso: string | null | undefined, locale: Locale) =>
  (iso ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso)) : '—');

type DetailedOrder = OperationValue<'account.orderDetail'>['order'];

export function AccountView({
  config,
  locale,
  onNavigate,
  extensions = defaultAccountExtensions,
}: {
  config: StoreConfig;
  locale: Locale;
  onNavigate: (p: string) => void;
  extensions?: AccountPortalExtensions;
}) {
  const [account, setAccount] = useState<AccountReadValue | null>(null);
  const [orders, setOrders] = useState<AccountOrderItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalOrders, setTotalOrders] = useState<number | null>(null);
  const [paymentMethods, setPaymentMethods] = useState<OperationValue<'account.paymentMethods'>['methods'] | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailOrder, setDetailOrder] = useState<DetailedOrder | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [, bumpTracker] = useState(0);
  const seqRef = useRef(0);
  const orderDetailSeqRef = useRef(0);
  const trackerRef = useRef<ReturnType<typeof createCareWriteTracker> | null>(null);
  trackerRef.current ??= createCareWriteTracker(undefined, undefined, () => bumpTracker(n => n + 1));

  const closeModal = () => {
    orderDetailSeqRef.current += 1;
    history.replaceState(history.state, '', routes.account[locale]);
    setDetailOpen(false);
    setDetailLoading(false);
  };

  async function reload(active = { current: true }) {
    const seq = ++seqRef.current;
    const [accRes, ordRes, pmRes] = await Promise.all([
      readAccountData(),
      readOrderHistory({ limit: 10 }),
      readPaymentMethods(locale),
    ]);
    if (!active.current || seq !== seqRef.current) return;
    if (!accRes.ok) {
      if (accRes.code === 'customer_session_required') setSignedOut(true);
      else setMsg(friendlyAccountError(accRes.code, locale));
      return;
    }
    setSignedOut(false);
    setAccount(accRes.value as AccountReadValue);
    if (ordRes.ok) {
      const val = ordRes.value as { orders?: AccountOrderItem[]; nextCursor?: string | null; totalCount?: number };
      if (Array.isArray(val.orders)) setOrders(val.orders);
      setNextCursor(val.nextCursor ?? null);
      if (typeof val.totalCount === 'number') setTotalOrders(val.totalCount);
    }
    setPaymentMethods(pmRes.ok && Array.isArray(pmRes.value?.methods) ? pmRes.value.methods : null);
    return true;
  }

  useEffect(() => {
    const active = { current: true };
    const stop = watchAccountSession(() => active.current);
    const target = orderTarget(new URLSearchParams(location.search));
    void reload(active).then(authorized => {
      if (!active.current || !authorized || !target) return;
      setActiveTab('orders');
      void openOrderModal(target);
    });
    return () => { active.current = false; stop(); orderDetailSeqRef.current += 1; };
  }, []);

  const loaded = account !== null;
  useEffect(() => {
    if (!loaded) return;
    const query = new URLSearchParams(location.search), id = query.get('sub');
    if (id && !orderTarget(query)) document.getElementById(`subscription-${id}`)?.focus();
  }, [loaded]);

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
    return (
      <main className="checkout-layout">
        <h1>{tr(locale, 'account')}</h1>
        <p>{msg ?? tr(locale, 'loading')}</p>
      </main>
    );
  }

  const tracker = trackerRef.current!;
  const subs = account.renewal?.subscriptions ?? [];
  const events = [...((account.accountEvents ?? []) as AccountTimelineEvent[])]
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

  const extensionCtx = { locale, account, onReload: async () => { await reload(); } };

  const baseTabs: readonly { readonly id: AccountTabId; readonly label: string }[] = [
    { id: 'overview', label: tr(locale, 'tab_overview') },
    { id: 'subscriptions', label: tr(locale, 'tab_subscriptions') },
    { id: 'orders', label: tr(locale, 'tab_orders') },
    { id: 'paymentMethods', label: tr(locale, 'tab_paymentMethods') },
    { id: 'addresses', label: tr(locale, 'tab_addresses') },
    { id: 'privacy', label: tr(locale, 'tab_privacy') },
    { id: 'support', label: tr(locale, 'tab_support') },
  ];

  async function openOrderModal(orderRef: string) {
    history.replaceState(history.state, '', routes.account[locale] + '?order=' + encodeURIComponent(orderRef));
    const seq = ++orderDetailSeqRef.current;
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailOrder(null);
    const res = await readOrderDetail(orderRef, locale);
    if (orderDetailSeqRef.current !== seq) return;
    setDetailLoading(false);
    if (res.ok) {
      setDetailOrder(res.value.order);
    } else {
      setDetailOpen(false);
      setMsg(friendlyAccountError(res.code, locale));
    }
  };

  const renderSubscriptionSection = (addressOnly = false) => (
    <section className="panel" id="subscriptions">
      {!addressOnly && <h2>{tr(locale, 'subscriptions')}</h2>}
      {subs.map(sub => {
        const editor = account.subscriptionEditors.find(e => e.subscriptionId === sub.subscriptionId);
        const subEvents = subs.length > 1 ? events.filter(ev => !ev.entityId || ev.entityId === sub.subscriptionId) : events;
        return (
          <div key={sub.subscriptionId} data-subscription-card={sub.subscriptionId} id={`subscription-${sub.subscriptionId}`} tabIndex={-1}>
            <h3>{sub.subscriptionId}</h3>
            <SubscriptionCard
              addressOnly={addressOnly}
              config={config}
              locale={locale}
              sub={sub}
              editor={editor}
              events={subEvents}
              tracker={tracker}
              accountSeqRef={seqRef}
              onReload={extensionCtx.onReload}
              onNotice={setMsg}
            />
            {!addressOnly && extensions.subscriptionCardFooter?.(sub, extensionCtx)}
          </div>
        );
      })}
    </section>
  );

  const renderOrdersSection = () => (
    <section className="panel" data-account-orders="">
      <h2>
        {tr(locale, 'orders')}
        {totalOrders !== null ? ` (${totalOrders})` : ''}
      </h2>
      {orders.length ? (
        <>
          <ul>
            {orders.map(order => {
              const recoveryRoute = resolveOrderRecoveryRoute(order, locale);
              return (
                <li key={order.orderId} data-order={order.orderId}>
                  <span>
                    {fmtDate(order.createdAt, locale)} — {tr(locale, order.status)} —{' '}
                    {formatAmount(toDisplayAmount(order.total.amountMinor, order.total.currency), { locale })}
                  </span>
                  {purchaseSummary(order, locale).lines.map(line => <p key={line.key}>{line.text}</p>)}
                  <div className="actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => void openOrderModal(order.orderId)}
                    >
                      {tr(locale, 'viewOrderDetail')}
                    </button>
                    <a data-order-tasks="" href={routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: order.orderId })}>
                      {tr(locale, 'tasks')}
                    </a>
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
                    {!order.recoverableCheckout && recoveryRoute && (
                      <a className="button-link secondary" href={recoveryRoute}>{tr(locale, 'repairLink')}</a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {nextCursor && (
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                const more = await readOrderHistory({ limit: 10, cursor: nextCursor });
                if (more.ok) {
                  const val = more.value as { orders: AccountOrderItem[]; nextCursor?: string | null };
                  setOrders(prev => [...prev, ...val.orders]);
                  setNextCursor(val.nextCursor ?? null);
                }
              }}
            >
              {tr(locale, 'loadMoreOrders')}
            </button>
          )}
        </>
      ) : (
        <p className="small">{tr(locale, 'noOrders')}</p>
      )}
    </section>
  );

  const activeExtraTab = extensions.extraTabs?.find(t => t.id === activeTab);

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
      <nav className="account-tabs" role="tablist" aria-label={tr(locale, 'account')}>
        {baseTabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            className="account-tab"
            aria-selected={activeTab === tab.id}
            data-testid={`account-tab-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        {extensions.extraTabs?.map(extra => (
          <button
            key={extra.id}
            type="button"
            role="tab"
            className="account-tab"
            aria-selected={activeTab === extra.id}
            onClick={() => setActiveTab(extra.id)}
          >
            {(locale as string) === 'pl' ? extra.label.pl : extra.label.en}
          </button>
        ))}
      </nav>
      {account.profile && (
        <section className="panel">
          <p><strong>{tr(locale, 'email')}:</strong> {account.profile.email}</p>
          <a href={routes.invoices[locale] + '?preferences'}>{tr(locale, 'preferences')}</a>
        </section>
      )}
      {msg && <p className="refusal" role="alert">{msg}</p>}

      {activeTab === 'overview' && (
        <>
          {extensions.overviewBanners?.(extensionCtx)}
          {renderSubscriptionSection()}
          {renderOrdersSection()}
        </>
      )}

      {activeTab === 'subscriptions' && renderSubscriptionSection()}
      {activeTab === 'orders' && renderOrdersSection()}

      {activeTab === 'paymentMethods' && (
        <section className="panel" data-testid="account-payment-methods">
          <h2>{tr(locale, 'paymentMethodsTitle')}</h2>
          {paymentMethods === null ? (
            <p role="alert">{tr(locale, 'paymentMethodsUnavailable')}</p>
          ) : paymentMethods.length > 0 ? (
            <ul>
              {paymentMethods.map(method => (
                <li key={method.id}>
                  {method.brand.toUpperCase()}
                  {method.last4 && ` •••• ${method.last4}`}
                  {method.expMonth && method.expYear && ` (${String(method.expMonth).padStart(2, '0')}/${method.expYear})`}
                  {method.isDefault ? ' ★' : ''}
                  {savedMethodUsage(method.id, subs, locale)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="small">{tr(locale, 'noPaymentMethods')}</p>
          )}
          <p className="notice">{tr(locale, 'paymentSetupUnavailable')}</p>
        </section>
      )}

      {activeTab === 'addresses' && (
        <section className="panel" data-testid="account-addresses">
          <h2>{tr(locale, 'tab_addresses')}</h2>
          {renderSubscriptionSection(true)}
        </section>
      )}

      {(activeTab === 'privacy' || activeTab === 'support') && (
        <section className="panel" data-testid={`account-${activeTab}`}>
          <h2>{tr(locale, activeTab === 'privacy' ? 'privacyTitle' : 'supportTitle')}</h2>
          {activeTab === 'support' && account.profile && (
            <p>{account.profile.firstName ?? ''} {account.profile.lastName ?? ''} — {account.profile.email}</p>
          )}
          <a href={routes.support[locale]}>{tr(locale, 'supportRequests')}</a>
          {config.supportEmail ? (
            <p>{tr(locale, 'contactStore')} <strong>{config.supportEmail}</strong></p>
          ) : (
            <p>{tr(locale, activeTab === 'privacy' ? 'privacyUnavailable' : 'supportUnavailable')}</p>
          )}
        </section>
      )}

      {activeExtraTab && (
        <section className="panel">
          {activeExtraTab.render(extensionCtx)}
        </section>
      )}

      {detailOpen && (
        <OrderDetailModal
          locale={locale}
          detailOrder={detailOrder}
          detailLoading={detailLoading}
          extensions={extensions}
          extensionCtx={extensionCtx}
          onClose={closeModal}
        />
      )}
    </main>
  );
}

function OrderDetailModal({
  locale,
  detailOrder,
  detailLoading,
  extensions,
  extensionCtx,
  onClose,
}: {
  locale: Locale;
  detailOrder: DetailedOrder | null;
  detailLoading: boolean;
  extensions: AccountPortalExtensions;
  extensionCtx: { locale: Locale; account: AccountReadValue; onReload: () => Promise<void> };
  onClose: () => void;
}) {
  const titleId = 'account-modal-title-order_detail';
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusablesOf = () => Array.from(dialog.querySelectorAll<HTMLElement>(
      'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
    )).filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
    (focusablesOf()[0] ?? dialog).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusables = focusablesOf();
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!active || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  return (
    <div className="dialog-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} tabIndex={-1} className="dialog-panel" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="actions">
          <h2 id={titleId}>{tr(locale, 'viewOrderDetail')}</h2>
          <button type="button" className="secondary" onClick={onClose}>{tr(locale, 'close')}</button>
        </div>

        {detailLoading && <p>{tr(locale, 'loading')}</p>}
        {detailOrder && (
          <>
            <p>
              <strong>{detailOrder.orderNumber ?? detailOrder.orderRef}</strong> — {tr(locale, detailOrder.status)}
            </p>
            <ul>{orderFacts(detailOrder, locale).map((text, i) => <li key={i}>{text}</li>)}</ul>
            <a href={routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: detailOrder.orderId })}>{tr(locale, 'tasks')}</a>
            {extensions.orderDetailSections?.({ orderId: detailOrder.orderId }, extensionCtx)}
          </>
        )}
      </div>
    </div>
  );
}

function SubscriptionCard({
  addressOnly,
  config,
  locale,
  sub,
  editor,
  events,
  tracker,
  accountSeqRef,
  onReload,
  onNotice,
}: {
  config: StoreConfig;
  locale: Locale;
  addressOnly: boolean;
  sub: NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
  editor: AccountReadValue['subscriptionEditors'][number] | undefined;
  events: readonly AccountTimelineEvent[];
  tracker: ReturnType<typeof createCareWriteTracker>;
  accountSeqRef: { current: number };
  onReload: () => Promise<void>;
  onNotice: (m: string | null) => void;
}) {
  const [cardChange, setCardChange] = useState<CardChange>();
  const change = cardReplacement(sub, locale, cardChange, setCardChange, onReload);
  const [offerStep, setOfferStep] = useState<'none' | 'ask' | 'ready' | 'offer'>('none');
  const [preset, setPreset] = useState('1_month');
  const [saveOffer, setSaveOffer] = useState<NonNullable<AccountReadValue['saveOffer']> | null>(null);
  const [cancelKey, setCancelKey] = useState('');
  const [reason, setReason] = useState('');
  const [renewalDate, setRenewalDate] = useState('');
  const [confirmTiming, setConfirmTiming] = useState<(typeof care.actions.active)[number] | null>(null);
  const [timingOk, setTimingOk] = useState(false);
  const offerGenRef = useRef<string | null | undefined>(sub.saveOfferGeneration);
  const care = config.renewal.subscriptionCare;
  const [pausePreset, setPausePreset] = useState(care.pausePresets.default ?? care.pausePresets.allowed[0]!);

  useEffect(() => {
    if (shouldInvalidateSaveOffer(offerGenRef.current, sub.saveOfferGeneration, sub.status)) {
      setOfferStep('none');
      setSaveOffer(null);
    }
    offerGenRef.current = sub.saveOfferGeneration;
    setConfirmTiming(null);
    setTimingOk(false);
  }, [sub.saveOfferGeneration, sub.status, sub.careRevision]);

  async function dispatchWrite(op: CareWriteOp, input: Record<string, unknown>, retry = false) {
    const res = retry
      ? await tracker.retry(op, (input as { subscriptionRef?: string }).subscriptionRef)
      : await tracker.submit(op, input);
    if (!res) return;
    if (!res.ok) {
      if (!res.busy && res.result && !res.result.ok) onNotice(friendlyAccountError(res.result.code, locale));
      return;
    }
    if (res.uncertain) { onNotice(tr(locale, 'uncertain')); return; }
    if (!res.result.ok) {
      onNotice(res.result.code === 'subscription_lifecycle_invalid_slide'
        ? tr(locale, 'renewalDateRefused').replace('{range}', `${care.terms.slideMinDays}–${care.terms.slideMaxDays}`)
        : addressRemedy(op, res.result.code, locale) ?? friendlyAccountError(res.result.code, locale));
      if (res.result.code === 'starter_subscription_stale') await onReload();
      return;
    }
    if (op === 'subscription.command') { setConfirmTiming(null); setRenewalDate(''); }
    if (op === 'subscription.cancelDirect') { setCancelKey(res.key); setOfferStep('none'); setSaveOffer(null); }
    if (op === 'subscription.cancelFeedback') { setCancelKey(''); setReason(''); }
    if (op === 'subscription.acceptSaveOffer') { setOfferStep('none'); setSaveOffer(null); }
    onNotice(null);
    await onReload();
  }

  async function runCare(careAction: (typeof care.actions.active)[number]) {
    if (careAction === 'slide' && !renewalDate) return;
    if (requiresChargeTimingConfirmation(sub, careAction) && confirmTiming !== careAction) {
      setConfirmTiming(careAction);
      setTimingOk(false);
      return;
    }
    const timing = requiresChargeTimingConfirmation(sub, careAction);
    if (timing && !timingOk) return;
    await dispatchWrite('subscription.command', {
      ...careTarget(sub), action: careAction,
      ...(timing && { confirmedChargeTiming: true }),
      ...(careAction === 'pause' && { pausePreset, reason: `pause_duration=${pausePreset}` }),
      ...(careAction === 'slide' && { newNextCycleAt: renewalDateTarget(renewalDate) }),
    });
  }

  const now = Date.now();
  const careStateAnchor = statusAnchor(sub.status);
  const scheduled = sub.status === 'active' && sub.nextCycleAt !== null;
  const pendingCharge = sub.nextCharge?.source === 'frozen_obligation' ? sub.nextCharge : null;
  const alignmentProtected = (sub as { deliveryAlignment?: { state?: string } | null }).deliveryAlignment?.state === 'protected';
  const cancelAnchor = { [attribute.action]: action.cancel_subscription };

  const pending = tracker.pending()
        .filter(p => (p.input as { subscriptionRef?: string }).subscriptionRef === sub.subscriptionId)
        .map(p => (
          <button
            key={p.op}
            type="button"
            className="secondary"
            disabled={p.running}
            onClick={() => void dispatchWrite(p.op, p.input, true)}
          >
            {tr(locale, 'retryAction')} — {tr(locale, p.op === 'subscription.command' ? String(p.input.action) : retryLabels[p.op])}
          </button>
        ));
  const address = <AddressEditor key={sub.careRevision} config={config} locale={locale} sub={sub}
    onNotice={onNotice} write={dispatchWrite} />;
  if (addressOnly) return <>{address}{pending}</>;

  return (
    <>
      <p data-care-state={sub.status} {...(careStateAnchor ? { [attribute.state]: careStateAnchor } : {})}>
        <strong>{tr(locale, 'status')}:</strong> {tr(locale, sub.status)}
      </p>
      {scheduled && <p><strong>{tr(locale, 'nextRenewal')}:</strong> {fmtDate(sub.nextCycleAt, locale)}</p>}
      {renewalFacts(sub, locale).map((text, i) => <p key={i}>{text}</p>)}
      {change && <div>
        <p>{change.hint}</p>
        {change.message && <p role="status">{change.message}</p>}
        {change.link && <a href={change.link.url} target="_blank" rel="noopener noreferrer">{change.link.text}</a>}
        {change.run && <button type="button" disabled={change.busy} onClick={change.run}>{change.label}</button>}
        {change.cancel && <button type="button" onClick={change.cancel.run}>{change.cancel.label}</button>}
      </div>}
      {pendingCharge && <p><strong>{tr(locale, 'pendingCharge')}:</strong> {fmtDate(pendingCharge.chargeAt, locale)}</p>}
      {scheduled && !pendingCharge && sub.nextCharge?.source !== 'frozen_claim' && sub.chargeAt && <p><strong>{tr(locale, 'nextCharge')}:</strong> {fmtDate(sub.chargeAt, locale)}</p>}
      {scheduled && !sub.promisedArrival.available && <p>{tr(locale, 'arrivalUnknown')}</p>}
      {scheduled && alignmentProtected && (
        <p className="notice" {...{ [attribute.state]: accountStateAnchors.delivery_protected }}>
          {tr(locale, 'protectedCycle')}
        </p>
      )}
      {sub.action && (
        <div className="refusal" role="alert" {...{ [attribute.state]: accountStateAnchors.subscription_payment_blocked }}>
          <p>{tr(locale, 'paymentIssue')}</p>
          {!sub.review?.netFixed && sub.review?.issue !== 'unresolved' && (
            <a {...{ [attribute.action]: action.repair_payment }}
              href={`${routes.repair[locale]}?subscriptionRef=${encodeURIComponent(sub.subscriptionId)}`}>{tr(locale, 'repairLink')}</a>
          )}
        </div>
      )}
      {editor && (
        <div className="summary" data-testid="subscription-editor-entries">
          <ul>
            {editor.lines.map(line => (
              <li key={line.lineId}>
                {line.title ?? line.variantId} × {line.qty}{' '}
                (<span {...{ [attribute.value]: value.cadence }}>{editor.cadenceDays} {tr(locale, 'cadenceDays')}</span>)
              </li>
            ))}
          </ul>
          {editor.canEditUpcomingPackage && (
            <a href={routes[editor.offerVersion === 'classic' ? 'classicEdit' : 'sizedEdit'][locale]
              + '?subscription=' + encodeURIComponent(editor.subscriptionId)}>
              {tr(locale, 'editPackage')}
            </a>
          )}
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
          const submit = (
            <button
              key={careAction}
              type="button"
              disabled={!av.enabled || tracker.has('subscription.command', sub.subscriptionId) || (careAction === 'slide' && !renewalDate)}
              title={av.reason ? friendlyAccountError(av.reason, locale) : undefined}
              {...(mappedAction ? { [attribute.action]: mappedAction } : {})}
              onClick={() => void runCare(careAction)}
            >
              {tr(locale, careAction)}
            </button>
          );
          if (!av.enabled) return submit;
          return (
            <div key={careAction}>
              {careAction === 'slide' && <label>
                {tr(locale, 'renewalDate')}
                <input type="date" value={renewalDate} onChange={event => setRenewalDate(event.target.value)} />
              </label>}
              {careAction === 'pause' && <label>
                {tr(locale, 'duration')}
                <select value={pausePreset} onChange={e => setPausePreset(e.target.value as typeof pausePreset)}>
                  {care.pausePresets.allowed.map(option => <option key={option} value={option}>
                    {option === 'indefinite' ? tr(locale, 'indefinite')
                      : new Intl.NumberFormat(locale, { style: 'unit', unit: option === '1_month' ? 'month' : 'day', unitDisplay: 'long' })
                        .format(option === '2_weeks' ? care.terms.pauseDays : option === '1_month' ? care.terms.pauseMonths : 61)}
                  </option>)}
                </select>
              </label>}
              <p className="small">{careEffect(sub, careAction, locale, now)}</p>
              {submit}
            </div>
          );
        })}
        {['active', 'paused'].includes(sub.status) && !tracker.has('subscription.cancelDirect', sub.subscriptionId) && (
          <div>
          <p className="small">{careEffect(sub, 'cancel', locale)}</p>
          <button
            type="button"
            className="secondary"
            {...cancelAnchor}
            onClick={() => {
              if (offerStep === 'none' && sub.saveOfferGeneration) setOfferStep('ask');
              else void dispatchWrite('subscription.cancelDirect', careTarget(sub));
            }}
          >
            {tr(locale, 'cancel')}
          </button>
          </div>
        )}
      </div>
      {confirmTiming && (
        <div className="panel">
          <label className="consent">
            <input type="checkbox" checked={timingOk} onChange={e => setTimingOk(e.target.checked)} />
            <span>
              {tr(locale, 'confirmTiming')} ({confirmTiming === 'order_now'
                ? `${care.terms.orderNowDelayMinutes} min`
                : chargeTimingDate(sub, confirmTiming, care.terms.reactivateDelayDays, locale, now)})
            </span>
          </label>
          <button type="button" onClick={() => void runCare(confirmTiming)}>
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
              onClick={() => void dispatchWrite('subscription.cancelDirect', careTarget(sub))}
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
            {saveOffer.kind === 'reschedule' && ` — ${fmtDate(saveOffer.newNextCycleAt, locale)}`}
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
            onClick={() => void dispatchWrite('subscription.cancelDirect', careTarget(sub))}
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
      {pending}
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
      {address}
    </>
  );
}

function AddressEditor({ config, locale, sub, onNotice, write }: {
  config: StoreConfig; locale: Locale; sub: NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
  onNotice: (m: string) => void; write: (op: CareWriteOp, input: Record<string, unknown>) => Promise<void>;
}) {
  const us = needsUSAddressRegion(config);
  const [f, setF] = useState({ recipientName: '', line1: '', postalCode: '', city: '', phone: '', subdivisionCode: '' });
  const [addresses, setAddresses] = useState<OperationValue<'account.addresses'>['addresses']>();
  const blocked = addressBlocker(sub);
  if (blocked === 'not_active') return null;
  if (blocked) return <p>{tr(locale, 'addressTitle')} — {friendlyAccountError(blocked, locale)}</p>;
  const textFields = [
    ['recipient', 'recipientName', undefined],
    ['line1', 'line1', field.address_line1],
    ['postalCode', 'postalCode', field.postal_code],
    ['city', 'city', field.city],
  ] as const;

  return (
    <details>
      <summary>{tr(locale, 'addressTitle')}</summary>
      <p>{careEffect(sub, 'address', locale)}</p>
      {!us && <>
        <button type="button" onClick={async () => {
          const result = await savedShippingAddresses();
          if (result.ok) setAddresses(result.addresses);
          else onNotice(friendlyAccountError(result.code, locale));
        }}>{tr(locale, 'savedLoad')}</button>
        {addresses && <p>{tr(locale, addresses.length ? 'savedEffect' : 'savedEmpty')}</p>}
        {addresses?.map(row => <div key={row.addressId}>
          <p>{row.label} {row.line1} · {row.city}</p>
          {row.addressId === sub.shippingSavedAddressId ? tr(locale, 'savedCurrent')
            : <button type="button" onClick={() => void write('subscription.savedAddress',
              { ...careTarget(sub), savedAddressId: row.addressId, savedUpdatedAt: row.updatedAt })}>{tr(locale, 'savedUse')}</button>}
        </div>)}
      </>}
      <form
        className="fields"
        onSubmit={async e => {
          e.preventDefault();
          await write('subscription.address', { ...careTarget(sub), ...f, countryCode: config.market.country,
            subdivisionCode: f.subdivisionCode || null });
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
