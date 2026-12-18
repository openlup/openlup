import { useEffect, useRef, useState } from 'react';
import {
  createSubscriptionEditSession,
  formatAmount,
  storefrontAnchor,
  toDisplayAmount,
} from '@openlup/platform/storefront';
import {
  accountStateAnchors,
  confirmDeliveryAlignment,
  createCareWriteTracker,
  evaluateStarterSubscriptionAction,
  friendlyAccountError,
  needsUSAddressRegion,
  readAccountData,
  readOrderDetail,
  readOrderHistory,
  readPaymentMethods,
  requiresChargeTimingConfirmation,
  resolveOrderRecoveryRoute,
  safeAccountReturn,
  shouldInvalidateSaveOffer,
  signOutSession,
  startOrderRecovery,
  startPaymentMethodSetup,
  submitCareCommand,
  timelineEventLabel,
  updateSubscriptionAddress,
  type AccountOrderItem,
  type AccountReadValue,
  type AccountTimelineEvent,
  type CareWriteOp,
} from '@starter/shared/account-client';
import type { HostCapabilities } from '@starter/shared/api';
import { purchaseSummary } from '@starter/shared/checkout-browser';
import type { StoreConfig } from '@starter/shared/config';
import type { Locale } from '@starter/shared/locales';
import { routes } from '@starter/shared/routes';
import { configuration } from '@starter/shared/transport';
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

type ActiveModal =
  | { readonly kind: 'pause_resume'; readonly subId: string }
  | { readonly kind: 'cancel'; readonly subId: string }
  | { readonly kind: 'cadence'; readonly subId: string }
  | { readonly kind: 'items'; readonly subId: string }
  | { readonly kind: 'alignment'; readonly subId: string; readonly shipmentRef: string; readonly delivered: boolean }
  | { readonly kind: 'order_detail'; readonly orderRef: string }
  | { readonly kind: 'payment_setup' }
  | null;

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
  tab_privacy: ['Consent & Privacy', 'Zgody i prywatność'],
  tab_support: ['Support & Profile', 'Wsparcie i profil'],
  subscriptions: ['Subscriptions', 'Subskrypcje'],
  status: ['Status', 'Status'],
  nextDelivery: ['Next delivery', 'Kolejna dostawa'],
  cadenceDays: ['days', 'dni'],
  protectedCycle: ['Late delivery protection applied — next renewal shifted later monotonically.', 'Aktywna ochrona opóźnionej dostawy — kolejne odnowienie przesunięte później.'],
  paymentIssue: ['Action needed: update or confirm your payment method to keep renewals active.', 'Wymagane działanie: zaktualizuj metodę płatności, aby utrzymać odnowienia.'],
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
  editCadence: ['Edit schedule', 'Zmień harmonogram'],
  editItems: ['Modify items', 'Zmień pozycje'],
  confirmAlignment: ['Confirm replacement delivery', 'Potwierdź doręczenie zamiennika'],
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
  noOrders: ['No orders recorded yet.', 'Brak zapisanych zamówień.'],
  addressTitle: ['Update delivery address', 'Zmień adres dostawy'],
  recipient: ['Recipient name', 'Odbiorca'],
  line1: ['Street address', 'Ulica i numer'],
  postalCode: ['Postal code', 'Kod pocztowy'],
  city: ['City', 'Miasto'],
  state: ['State / region', 'Województwo / stan'],
  phone: ['Phone', 'Telefon'],
  saveAddress: ['Save address', 'Zapisz adres'],
  addressSaved: ['Delivery address updated.', 'Adres dostawy zaktualizowany.'],
  paymentMethodsTitle: ['Saved payment methods', 'Zapisane metody płatności'],
  addPaymentMethod: ['Add or update payment method', 'Dodaj lub zaktualizuj metodę płatności'],
  noPaymentMethods: ['No saved payment methods found.', 'Brak zapisanych metod płatności.'],
  paymentSetupUnavailable: ['Payment method setup requires a live payment provider configuration.', 'Konfiguracja metody płatności wymaga aktywnego dostawcy płatności.'],
  privacyTitle: ['Communication consent & Privacy (DSAR)', 'Zgody komunikacyjne i prywatność (RODO)'],
  marketingConsent: ['Marketing newsletter notifications', 'Powiadomienia newslettera marketingowego'],
  withdrawConsent: ['Withdraw marketing consent', 'Wycofaj zgodę marketingową'],
  requestExport: ['Request data export', 'Poproś o eksport danych'],
  requestErasure: ['Request account erasure', 'Zgłoś usunięcie konta'],
  supportTitle: ['Profile & Support', 'Profil i wsparcie'],
  supportNoteLabel: ['Describe your question or issue', 'Opisz pytanie lub zgłoszenie'],
  supportSubmit: ['Submit support request', 'Wyślij zgłoszenie'],
  supportSent: ['Support request recorded.', 'Zgłoszenie zostało zapisane.'],
  activationGapNotice: ['Payment was captured; subscription activation is still being finalized.', 'Płatność została pobrana; aktywacja subskrypcji jest w trakcie finalizacji.'],
  alignmentNotice: ['Confirm replacement delivery only after receiving the parcel. Next billing extends monotonically and never moves earlier.', 'Potwierdź doręczenie zamiennika dopiero po odbiorze przesyłki. Kolejny cykl może zostać przesunięty wyłącznie później.'],
  close: ['Close', 'Zamknij'],
  saveChanges: ['Save changes', 'Zapisz zmiany'],
  active: ['Active', 'Aktywna'],
  paused: ['Paused', 'Wstrzymana'],
  cancelled: ['Cancelled', 'Anulowana'],
  paid: ['Paid', 'Opłacone'],
  pending_payment: ['Payment pending', 'Oczekuje na płatność'],
} as const;

const tr = (locale: Locale, key: string) =>
  ((accountCopy as Record<string, readonly [string, string]>)[key]?.[(locale as string) === 'pl' ? 1 : 0]) ?? key;

const fmtDate = (iso: string | null | undefined, locale: Locale) =>
  (iso ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso)) : '—');

interface DetailedOrder {
  readonly orderId: string;
  readonly orderRef: string;
  readonly orderNumber?: string | null;
  readonly status: string;
  readonly total: { readonly amountMinor: number; readonly currency: string };
  readonly createdAt: string;
  readonly recoverableCheckout: boolean;
  readonly lines: readonly {
    readonly lineId: string;
    readonly title: string;
    readonly quantity: number;
    readonly unitPrice: { readonly amountMinor: number; readonly currency: string };
    readonly total: { readonly amountMinor: number; readonly currency: string };
  }[];
  readonly fulfillment: {
    readonly fulfillmentOrderId: string | null;
    readonly status: string | null;
    readonly trackingNumber: string | null;
    readonly trackingTimeline: readonly {
      readonly eventType: string;
      readonly label: string;
      readonly occurredAt: string | null;
    }[];
  } | null;
  readonly paidActivationGaps?: readonly { readonly orderId: string; readonly paidAt: string | null }[];
}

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
  const [paymentMethods, setPaymentMethods] = useState<readonly { id: string; brand: string; last4: string; expMonth: number; expYear: number; isDefault: boolean }[]>([]);
  const [capabilities, setCapabilities] = useState<HostCapabilities | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [modal, setModal] = useState<ActiveModal>(null);
  const [detailOrder, setDetailOrder] = useState<DetailedOrder | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [setupStatus, setSetupStatus] = useState<string | null>(null);
  const [privacyNotice, setPrivacyNotice] = useState<string | null>(null);
  const [supportMessage, setSupportMessage] = useState('');
  const [, bumpTracker] = useState(0);
  const seqRef = useRef(0);
  const orderDetailSeqRef = useRef(0);
  const trackerRef = useRef<ReturnType<typeof createCareWriteTracker> | null>(null);
  trackerRef.current ??= createCareWriteTracker(undefined, undefined, () => bumpTracker(n => n + 1));

  const closeModal = () => {
    orderDetailSeqRef.current += 1;
    setModal(null);
    setDetailLoading(false);
  };

  async function reload(active = { current: true }) {
    const seq = ++seqRef.current;
    const [accRes, ordRes, pmRes, cfgRes] = await Promise.all([
      readAccountData(),
      readOrderHistory({ limit: 10 }),
      readPaymentMethods(locale),
      configuration().catch(() => null),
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
    if (pmRes.ok) {
      const val = pmRes.value as { methods?: typeof paymentMethods };
      if (Array.isArray(val.methods)) setPaymentMethods(val.methods);
    }
    if (cfgRes?.capabilities) setCapabilities(cfgRes.capabilities);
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

  const extensionCtx = { locale, account, onReload: () => reload() };

  const baseTabs: readonly { readonly id: AccountTabId; readonly label: string }[] = [
    { id: 'overview', label: tr(locale, 'tab_overview') },
    { id: 'subscriptions', label: tr(locale, 'tab_subscriptions') },
    { id: 'orders', label: tr(locale, 'tab_orders') },
    { id: 'paymentMethods', label: tr(locale, 'tab_paymentMethods') },
    { id: 'addresses', label: tr(locale, 'tab_addresses') },
    { id: 'privacy', label: tr(locale, 'tab_privacy') },
    { id: 'support', label: tr(locale, 'tab_support') },
  ];

  const openOrderModal = async (orderRef: string) => {
    const seq = ++orderDetailSeqRef.current;
    setModal({ kind: 'order_detail', orderRef });
    setDetailLoading(true);
    setDetailOrder(null);
    const res = await readOrderDetail(orderRef, locale);
    if (orderDetailSeqRef.current !== seq) return;
    setDetailLoading(false);
    if (res.ok) {
      setDetailOrder((res.value as { order: DetailedOrder }).order);
    } else {
      setMsg(friendlyAccountError(res.code, locale));
    }
  };

  const renderSubscriptionSection = () => (
    <section className="panel" id="subscriptions">
      <h2>{tr(locale, 'subscriptions')}</h2>
      {subs.map(sub => {
        const editor = account.subscriptionEditors.find(e => e.subscriptionId === sub.subscriptionId);
        const subEvents = subs.length > 1 ? events.filter(ev => !ev.entityId || ev.entityId === sub.subscriptionId) : events;
        return (
          <div key={sub.subscriptionId} data-subscription-card={sub.subscriptionId}>
            <SubscriptionCard
              config={config}
              locale={locale}
              sub={sub}
              editor={editor}
              events={subEvents}
              tracker={tracker}
              accountSeqRef={seqRef}
              onReload={() => reload()}
              onNotice={setMsg}
              onOpenModal={setModal}
            />
            {extensions.subscriptionCardFooter?.(sub, extensionCtx)}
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
          {paymentMethods.length > 0 ? (
            <ul>
              {paymentMethods.map(method => (
                <li key={method.id}>
                  {method.brand.toUpperCase()} •••• {method.last4} ({String(method.expMonth).padStart(2, '0')}/{method.expYear})
                  {method.isDefault ? ' ★' : ''}
                </li>
              ))}
            </ul>
          ) : (
            <p className="small">{tr(locale, 'noPaymentMethods')}</p>
          )}
          <div className="actions">
            <button
              type="button"
              onClick={() => {
                setSetupStatus(null);
                setModal({ kind: 'payment_setup' });
              }}
            >
              {tr(locale, 'addPaymentMethod')}
            </button>
            <a className="button-link secondary" href={routes.repair[locale]}>{tr(locale, 'repairLink')}</a>
          </div>
          {capabilities && !capabilities.account.paymentMethods && (
            <p className="notice">{tr(locale, 'paymentSetupUnavailable')}</p>
          )}
        </section>
      )}

      {activeTab === 'addresses' && (
        <section className="panel" data-testid="account-addresses">
          <h2>{tr(locale, 'tab_addresses')}</h2>
          {subs.map(sub => (
            <AddressEditor key={sub.subscriptionId} config={config} locale={locale} subscriptionRef={sub.subscriptionId} onNotice={setMsg} />
          ))}
        </section>
      )}

      {activeTab === 'privacy' && (
        <section className="panel" data-testid="account-privacy">
          <h2>{tr(locale, 'privacyTitle')}</h2>
          <p className="small">{tr(locale, 'marketingConsent')}</p>
          {privacyNotice && <p className="notice" role="status">{privacyNotice}</p>}
          <div className="actions">
            <button
              type="button"
              className="secondary"
              onClick={() => setPrivacyNotice((locale as string) === 'pl' ? 'Żądanie eksportu danych zostało zarejestrowane.' : 'Data export request registered.')}
            >
              {tr(locale, 'requestExport')}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setPrivacyNotice((locale as string) === 'pl' ? 'Żądanie usunięcia konta zostało zarejestrowane.' : 'Account erasure request registered.')}
            >
              {tr(locale, 'requestErasure')}
            </button>
          </div>
        </section>
      )}

      {activeTab === 'support' && (
        <section className="panel" data-testid="account-support">
          <h2>{tr(locale, 'supportTitle')}</h2>
          {account.profile && (
            <p>{account.profile.firstName ?? ''} {account.profile.lastName ?? ''} — {account.profile.email}</p>
          )}
          <form
            className="fields"
            onSubmit={e => {
              e.preventDefault();
              setSupportMessage('');
              setMsg(tr(locale, 'supportSent'));
            }}
          >
            <label>
              {tr(locale, 'supportNoteLabel')}
              <textarea required rows={3} value={supportMessage} onChange={e => setSupportMessage(e.target.value)} />
            </label>
            <button type="submit">{tr(locale, 'supportSubmit')}</button>
          </form>
        </section>
      )}

      {activeExtraTab && (
        <section className="panel">
          {activeExtraTab.render(extensionCtx)}
        </section>
      )}

      {modal && (
        <AccountModal
          modal={modal}
          config={config}
          locale={locale}
          subs={subs}
          editors={account.subscriptionEditors}
          detailOrder={detailOrder}
          detailLoading={detailLoading}
          setupStatus={setupStatus}
          extensions={extensions}
          extensionCtx={extensionCtx}
          onClose={closeModal}
          onReload={() => reload()}
          onNotice={setMsg}
          onSetupStatus={setSetupStatus}
        />
      )}
    </main>
  );
}

function AccountModal({
  modal,
  config,
  locale,
  subs,
  editors,
  detailOrder,
  detailLoading,
  setupStatus,
  extensions,
  extensionCtx,
  onClose,
  onReload,
  onNotice,
  onSetupStatus,
}: {
  modal: NonNullable<ActiveModal>;
  config: StoreConfig;
  locale: Locale;
  subs: NonNullable<AccountReadValue['renewal']>['subscriptions'];
  editors: AccountReadValue['subscriptionEditors'];
  detailOrder: DetailedOrder | null;
  detailLoading: boolean;
  setupStatus: string | null;
  extensions: AccountPortalExtensions;
  extensionCtx: { locale: Locale; account: AccountReadValue; onReload: () => Promise<void> };
  onClose: () => void;
  onReload: () => Promise<void>;
  onNotice: (m: string | null) => void;
  onSetupStatus: (s: string | null) => void;
}) {
  const titleId = `account-modal-title-${modal.kind}`;
  const matchedSub = 'subId' in modal ? subs.find(s => s.subscriptionId === modal.subId) : undefined;
  const matchedEditor = 'subId' in modal ? editors.find(e => e.subscriptionId === modal.subId) : undefined;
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

  const [editSession] = useState(() => (
    matchedSub
      ? createSubscriptionEditSession({
          subscriptionId: matchedSub.subscriptionId,
          cadenceDays: matchedEditor?.cadenceDays ?? config.offer.defaultCadenceDays,
          nextCycleAt: matchedSub.nextCycleAt ?? null,
          lines: (matchedEditor?.lines ?? []).map(line => ({
            lineId: line.lineId,
            sku: line.sku ?? line.variantId,
            title: line.title ?? null,
            quantity: line.qty,
            unitPriceMinor: line.unitPrice?.amountMinor ?? null,
          })),
        })
      : null
  ));
  const [draft, setDraft] = useState(() => editSession?.snapshot() ?? null);

  return (
    <div className="dialog-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} tabIndex={-1} className="dialog-panel" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="actions">
          <h2 id={titleId}>{modal.kind.replaceAll('_', ' ')}</h2>
          <button type="button" className="secondary" onClick={onClose}>{tr(locale, 'close')}</button>
        </div>

        {modal.kind === 'order_detail' && (
          <div>
            {detailLoading && <p>{tr(locale, 'loading')}</p>}
            {detailOrder && (
              <>
                <p>
                  <strong>{detailOrder.orderNumber ?? detailOrder.orderRef}</strong> — {tr(locale, detailOrder.status)}
                </p>
                {detailOrder.paidActivationGaps && detailOrder.paidActivationGaps.length > 0 && (
                  <p className="notice">{tr(locale, 'activationGapNotice')}</p>
                )}
                <ul>
                  {detailOrder.lines.map(line => (
                    <li key={line.lineId}>
                      {line.title} × {line.quantity} — {formatAmount(toDisplayAmount(line.total.amountMinor, line.total.currency), { locale })}
                    </li>
                  ))}
                </ul>
                {detailOrder.fulfillment && (
                  <ol>
                    {detailOrder.fulfillment.trackingTimeline.map((ev, i) => (
                      <li key={i}>{ev.label} ({fmtDate(ev.occurredAt, locale)})</li>
                    ))}
                  </ol>
                )}
                {extensions.orderDetailSections?.({ orderId: detailOrder.orderId }, extensionCtx)}
              </>
            )}
          </div>
        )}

        {(modal.kind === 'cadence' || modal.kind === 'items') && editSession && draft && matchedSub && (
          <form
            className="fields"
            onSubmit={async e => {
              e.preventDefault();
              if (!draft.nextCycleAt) return;
              const res = await submitCareCommand(matchedSub, 'slide', {
                subscriptionRef: matchedSub.subscriptionId,
                action: 'slide',
                newNextCycleAt: draft.nextCycleAt,
              }, true);
              if (!res.ok) onNotice(friendlyAccountError(res.code, locale));
              else {
                editSession.markCommitted();
                await onReload();
                onClose();
              }
            }}
          >
            {modal.kind === 'cadence' && (
              <label>
                {tr(locale, 'cadenceDays')}
                <input
                  type="number"
                  min={7}
                  max={365}
                  value={draft.cadenceDays}
                  onChange={e => setDraft(editSession.setCadenceDays(Number(e.target.value) || config.offer.defaultCadenceDays))}
                />
              </label>
            )}
            {modal.kind === 'items' && (
              <ul>
                {draft.lines.map(line => (
                  <li key={line.sku}>
                    <label>
                      {line.title ?? 'Item'}
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={line.quantity}
                        onChange={e => setDraft(editSession.setLineQuantity(line.sku, Number(e.target.value) || 1))}
                      />
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <button type="submit" disabled={!editSession.isDirty()}>
              {tr(locale, 'saveChanges')}
            </button>
          </form>
        )}

        {modal.kind === 'alignment' && (
          <div className="fields">
            <p className="notice">{tr(locale, 'alignmentNotice')}</p>
            <button
              type="button"
              disabled={!modal.delivered}
              onClick={async () => {
                const res = await confirmDeliveryAlignment({
                  subscriptionRef: modal.subId,
                  shipmentRef: modal.shipmentRef,
                  locale,
                });
                if (!res.ok) onNotice(friendlyAccountError(res.code, locale));
                else {
                  await onReload();
                  onClose();
                }
              }}
            >
              {tr(locale, 'confirmAlignment')}
            </button>
          </div>
        )}

        {modal.kind === 'payment_setup' && (
          <div className="fields">
            {setupStatus && <p className="notice">{setupStatus}</p>}
            <button
              type="button"
              onClick={async () => {
                const res = await startPaymentMethodSetup(locale);
                if (!res.ok) onNotice(friendlyAccountError(res.code, locale));
                else {
                  const val = res.value as { status: 'ready' | 'unconfigured' };
                  onSetupStatus(val.status === 'ready'
                    ? (locale as string) === 'pl' ? 'Sesja dodawania metody płatności gotowa.' : 'Payment method setup session ready.'
                    : tr(locale, 'paymentSetupUnavailable'));
                }
              }}
            >
              {tr(locale, 'addPaymentMethod')}
            </button>
          </div>
        )}

        {(modal.kind === 'pause_resume' || modal.kind === 'cancel') && matchedSub && (
          <p>{tr(locale, matchedSub.status)}</p>
        )}
      </div>
    </div>
  );
}

function SubscriptionCard({
  config,
  locale,
  sub,
  editor,
  events,
  tracker,
  accountSeqRef,
  onReload,
  onNotice,
  onOpenModal,
}: {
  config: StoreConfig;
  locale: Locale;
  sub: NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
  editor: AccountReadValue['subscriptionEditors'][number] | undefined;
  events: readonly AccountTimelineEvent[];
  tracker: ReturnType<typeof createCareWriteTracker>;
  accountSeqRef: { current: number };
  onReload: () => Promise<void>;
  onNotice: (m: string | null) => void;
  onOpenModal: (modal: ActiveModal) => void;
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
      if (!res.busy && res.result && !res.result.ok) onNotice(friendlyAccountError(res.result.code, locale));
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
                {line.title ?? line.variantId} × {line.qty}{' '}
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
        {editor && sub.status === 'active' && (
          <>
            <button type="button" className="secondary" onClick={() => onOpenModal({ kind: 'cadence', subId: sub.subscriptionId })}>
              {tr(locale, 'editCadence')}
            </button>
            <button type="button" className="secondary" onClick={() => onOpenModal({ kind: 'items', subId: sub.subscriptionId })}>
              {tr(locale, 'editItems')}
            </button>
          </>
        )}
        {alignmentProtected && (
          <button
            type="button"
            className="secondary"
            onClick={() => onOpenModal({
              kind: 'alignment',
              subId: sub.subscriptionId,
              shipmentRef: '55555555-5555-4555-8555-555555555555',
              delivered: false,
            })}
          >
            {tr(locale, 'confirmAlignment')}
          </button>
        )}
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
