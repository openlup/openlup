import type { PageContext } from '../context.ts';
import { checkoutContinuationCopy, checkoutStateCopy } from '../../shared/limits.ts';
import { el, button } from '../dom.ts';
import { act, createBrowserIdentifier } from '../api.ts';
import { documentCredentials, type CheckoutContinuationText } from '../purchase.ts';
import { isOfferQuoteView } from '../live-quote.ts';
import { routes } from '../../shared/routes.ts';
import { embeddedCheckoutBrowserMarkers } from '../../owned/quote-copy.ts';
import {
  attachPaymentElement, storefrontAnchor, type PaymentElementBinding, type PaymentElementHandle, type PaymentElementView,
} from '@openlup/platform/storefront';
import {
  createCheckoutFlow, type CardView, type CheckoutFlow, type CheckoutFlowOptions, type OrderAmount, type PaymentAction,
  type StateAnchor,
} from '../../shared/checkout-flow.ts';

// The decisions moved to the shared flow; the managed pages and their tests keep these names.
export {
  changedDetailsView, checkoutStateAnchors, continuationView, createBuyerLinkConfirmation, earlierOrder, extractCardHandoff,
  cardOrderTotal, finalAnswer, knownOrderState, knownStatus, managed, memoryStorage, noAnswer, noHostAnswer, orderStateFor,
  orderStateName, orderStateOf, paidStatuses, paymentAttemptAnchor, paymentOutcomePending, paymentStatusView, refusedAnswer,
  rememberedTabStorage, rememberOrderState,
} from '../../shared/checkout-flow.ts';
export type {
  CheckoutStatus, ContinuationView, EmbeddedHandoff, KnownOrderState, StateAnchor,
} from '../../shared/checkout-flow.ts';

/** The checkout form's fields and the storefront field anchor each one carries. */
export const checkoutFieldAnchors = {
  firstName: storefrontAnchor.field.first_name,
  lastName: storefrontAnchor.field.last_name,
  email: storefrontAnchor.field.email,
  phone: storefrontAnchor.field.phone,
  line1: storefrontAnchor.field.address_line1,
  line2: storefrontAnchor.field.address_line2,
  city: storefrontAnchor.field.city,
  subdivisionCode: storefrontAnchor.field.address_region,
  postalCode: storefrontAnchor.field.postal_code,
  termsAccepted: storefrontAnchor.field.terms_accepted,
} as const satisfies Record<string, keyof typeof storefrontAnchor.field>;

/** The one element of a page that names its state, with visible text for each state, so a reader that measures it sees it. */
export function stateLine(context: PageContext) {
  const line = el('p', { role: 'status' });
  return {
    line,
    set(anchor: StateAnchor | null) {
      if (anchor) {
        line.setAttribute(storefrontAnchor.attribute.state, anchor);
        line.textContent = checkoutStateCopy[anchor][context.locale];
      } else {
        line.removeAttribute(storefrontAnchor.attribute.state);
        line.textContent = '';
      }
    },
  };
}

export function isEmbeddedCheckoutBrowser(userAgent = navigator.userAgent): boolean {
  return embeddedCheckoutBrowserMarkers.some(marker => userAgent.includes(marker));
}

/** The buyer-link control of the flow's descriptor. */
export function buyerLinkControl(context: PageContext, flow: CheckoutFlow, action: Extract<PaymentAction, { kind: 'buyer_link' }>) {
  const status = el('p', { role: 'status' });
  const control = button('', () => { void flow.performPaymentAction({ id: action.id, kind: 'buyer_link' }); });
  const section = el('section', { 'data-buyer-link': '', 'aria-label': context.t('buyerLinkPrompt') },
    el('p', {}, context.t('buyerLinkPrompt')), status, control);
  const update = (next: Extract<PaymentAction, { kind: 'buyer_link' }>) => {
    status.textContent = next.status === 'sent' ? context.t('buyerLinkSent') : next.status === 'failed' ? context.t('buyerLinkFailed') : '';
    control.textContent = context.t(next.sent ? 'buyerLinkResend' : 'buyerLinkSend');
    control.disabled = next.busy;
  };
  update(action);
  return { section, update };
}

let panelCounter = 0;

/** The earlier order of this purchase: complete its payment, cancel it, or (after some answers) start a different purchase. */
export function continuationPanel(text: (key: CheckoutContinuationText) => string,
  handlers: { resume(): void; abandon(): void; different(): void }) {
  const id = `continuation-${++panelCounter}`;
  const status = el('div', { role: 'status', 'aria-live': 'polite' });
  const resume = button(text('resume'), handlers.resume);
  const abandon = button(text('abandon'), handlers.abandon, 'secondary');
  abandon.setAttribute('aria-describedby', `${id}-abandon`);
  abandon.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.start_over);
  const different = button(text('different'), handlers.different, 'secondary');
  different.setAttribute('aria-describedby', `${id}-different`);
  const choices = el('div', {});
  const section = el('section', { class: 'panel', tabindex: -1, 'aria-labelledby': `${id}-heading`, 'data-checkout-continuation': '' },
    el('h2', { id: `${id}-heading` }, text('heading')), el('p', {}, text('intro')), choices, status);
  const host = el('div', {});
  const showing = () => section.parentNode === host;
  return {
    node: host, section, resume,
    /** Choices act on the stored key: the page offers them only while a record is stored. */
    offer(choice: 'both' | 'resume' | 'none', withDifferent: boolean | 'check') {
      choices.replaceChildren(...(choice === 'none' ? [] : [el('div', { class: 'actions' }, resume, choice === 'both' ? abandon : null),
        ...(choice === 'both' ? [el('p', { id: `${id}-abandon`, class: 'small' }, text('abandonDetail'))] : [])]),
      ...(withDifferent ? [different, el('p', { id: `${id}-different`, class: 'small' }, text(withDifferent === 'check' ? 'abandonDetail' : 'differentDetail'))] : []));
    },
    say(...nodes: Array<Node | string>) { status.replaceChildren(...nodes); },
    show(focus = false) {
      if (!showing()) host.replaceChildren(section);
      if (focus) section.focus();
    },
    hide() { host.replaceChildren(); },
    busy(value: boolean) {
      for (const control of [resume, abandon, different]) control.disabled = value;
      if (value) section.setAttribute('aria-busy', 'true');
      else section.removeAttribute('aria-busy');
    },
    /** The payment link the panel shows, if any. */
    link(): HTMLAnchorElement | null { return showing() ? status.querySelector('a') : null; },
    /** The resume button is on screen. */
    resumeShown(): boolean { return showing() && section.contains(resume); },
  };
}

/** The managed pages' flow: the shared `act`, tab storage, the document's credentials and the browser's clock. */
export function pageFlow(context: PageContext, entry: CheckoutFlowOptions['entry'], readConsent?: () => boolean): CheckoutFlow {
  const fixtureReview = entry.kind === 'checkout' && context.config.purchase.taxBasis === 'tax_exclusive'
    && Boolean(document.querySelector('[data-openlup-fixture-banner]'));
  return createCheckoutFlow({
    config: context.config, locale: context.locale, money: context.money,
    cancelPath: `${routes.account[context.locale]}#subscriptions`, entry,
    transport: act, credentials: documentCredentials, tabStorage: () => sessionStorage, nextId: createBrowserIdentifier,
    timers: { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => { window.clearTimeout(handle as number); }, now: () => Date.now() },
    events: { document, window },
    embeddedBrowser: isEmbeddedCheckoutBrowser(),
    // The managed pages show the sandbox outcome controls; the host admits or refuses each one.
    sandboxPayments: true,
    isQuote: isOfferQuoteView,
    revalidateOneTime: fixtureReview,
    ...(readConsent ? { readConsent } : {}),
  });
}

export function formatCardAmount(context: PageContext, amount: OrderAmount): string {
  return new Intl.NumberFormat(context.locale, { style: 'currency', currency: amount.currency, currencyDisplay: 'code',
    minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount.amountMinor / 100);
}

/** The frozen tax row of an order, shown only beside its usable total in the same currency. */
export function cardTaxRow(context: PageContext, tax: OrderAmount | undefined) {
  return tax ? el('p', { 'data-order-tax': '' }, context.locale === 'pl' ? 'Podatek ' : 'Sales tax ', formatCardAmount(context, tax)) : null;
}

export const paymentElementAnchors = {
  unavailable: storefrontAnchor.state.payment_form_unavailable,
  loading: storefrontAnchor.state.payment_form_loading,
  ready: storefrontAnchor.state.payment_form_ready,
  load_failed: storefrontAnchor.state.payment_form_failed,
} as const satisfies Record<PaymentElementView, StateAnchor>;

/**
 * Mounts the host card form of the flow's card into `target`. The provider's return goes straight to the card's
 * `recordReturn`; the view only cleans up. `update` shows the same card after its return; `dispose` unmounts it.
 */
export function mountCardView(context: PageContext, target: HTMLElement, initial: CardView): { update(card: CardView): void; dispose(): void } {
  if (!initial.amount) {
    target.replaceChildren(el('section', { class: 'panel', 'data-card-payment-element': '' },
      el('h2', {}, context.t('payment')),
      el('p', { role: 'status', [storefrontAnchor.attribute.state]: paymentElementAnchors.unavailable },
        el('code', {}, 'starter_card_total_unverified'), ' ', checkoutContinuationCopy.starter_card_total_unverified[context.locale])));
    return { update() {}, dispose() {} };
  }
  let card = initial;
  let disposed = false;
  let handle: PaymentElementHandle | undefined;
  const mountPoint = el('div', {});
  const status = el('p', { role: 'status', 'data-payment-element-status': '' });
  const remount = button(context.locale === 'pl' ? 'Wczytaj płatność ponownie' : 'Reload payment form', mount);
  remount.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.reload_payment_form);
  const section = el('section', { class: 'panel', 'data-card-payment-element': '' },
    el('h2', {}, context.t('payment')),
    cardTaxRow(context, initial.tax),
    el('p', { 'data-card-payment-total': '' }, context.locale === 'pl' ? 'Kwota do zapłaty ' : 'Amount to pay ', formatCardAmount(context, initial.amount)),
    mountPoint, status, remount);
  target.replaceChildren(section);

  const binding: PaymentElementBinding = {
    async mount(input) {
      const { paymentElement } = await import('openlup-store-payment-element');
      if (disposed || !section.isConnected) return { unmount() {} };
      if (!paymentElement || typeof paymentElement.mount !== 'function') {
        input.onView('unavailable');
        return { unmount() {} };
      }
      return await paymentElement.mount({
        ...input,
        onResult(result) { if (!disposed && section.isConnected) input.onResult(result); },
      });
    },
  };

  function mount(): void {
    const payload = card.payload;
    if (disposed || payload === null) return;
    handle?.unmount();
    const container = el('div', { 'data-payment-element-mount': '' });
    mountPoint.replaceChildren(container);
    handle = attachPaymentElement({ recordReturn: card.recordReturn }, binding, {
      container, payload,
      onView(view) {
        const anchor = paymentElementAnchors[view];
        status.setAttribute(storefrontAnchor.attribute.state, anchor);
        status.textContent = checkoutStateCopy[anchor][context.locale];
        mountPoint.hidden = view === 'load_failed' || view === 'unavailable';
        remount.hidden = view !== 'load_failed';
      },
      onSubmitted() { awaitingView(); },
      classifyFailure() {
        status.textContent = context.t('refusal');
      },
    });
  }
  function awaitingView() {
    remount.hidden = true;
    status.removeAttribute(storefrontAnchor.attribute.state);
    status.textContent = checkoutStateCopy.awaiting_authority[context.locale];
  }
  if (card.payload === null) awaitingView();
  else mount();
  return {
    update(next) {
      card = next;
      if (next.payload === null) awaitingView();
    },
    dispose() {
      disposed = true;
      handle?.unmount();
    },
  };
}
