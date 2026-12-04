import { createQuoteAcceptance } from '../quote-acceptance.ts';
import { MAX_DISCLOSURE_BYTES } from '../../shared/rosca-disclosure.ts';
import type { PageContext } from '../context.ts';
import { validateCart, isRecord } from '../../shared/offer.ts';
import { routes } from '../../shared/routes.ts';
import type { ActionResult } from '../../shared/api.ts';
import { checkoutStateCopy } from '../../shared/limits.ts';
import {
  CheckoutAnswerUncertain, CheckoutStorageUnavailable, checkoutRecordKey, classifyCheckoutAnswer, storageAvailable,
  type CheckoutPayload, type CheckoutRequest, type CheckoutStorage,
} from '../../shared/storefront-bindings.ts';
import { append, el, link, button } from '../dom.ts';
import { actionForm, nativeActions, refusal } from '../forms.ts';
import { act, uncertainAction } from '../api.ts';
import { offerIssues, selectionForPage } from './storefront.ts';
import {
  continuationMessage, currentPurchase, forgetPurchase, rememberPurchase, visiblePurchase,
  type CheckoutContinuationText,
} from '../purchase.ts';
import { createPurchaseContinuation, storefrontAnchor, type PurchaseContinuationSnapshot, type StatusReading } from '@openlup/platform/storefront';
import { createStatusReread, pendingAttemptReadBudgetMs, pendingAttemptRereadLimit } from '../status-reread.ts';
import {
  cardOnlyPaymentElementOptions, changedDetailsView, checkoutFieldAnchors, checkoutStateAnchors, continuationPanel,
  continuationView, earlierOrder, finalAnswer, knownOrderState, knownStatus, managed, memoryStorage, noAnswer,
  noHostAnswer, orderStateName, pageBindings, paidStatuses, refusedAnswer, rememberedTabStorage, rememberOrderState,
  stateLine, type Checkout, type CheckoutStatus, type ContinuationView,
} from './checkout-continuation-view.ts';

type Controller = ReturnType<typeof createPurchaseContinuation<CheckoutPayload, CheckoutRequest, ActionResult>>;
interface Instance {
  storage: CheckoutStorage;
  checkout: Checkout;
  controller: Controller;
  unsubscribe(): void;
  /** The last continuation answer this instance received, with its abandon reading. */
  answer: { answer: ActionResult; reading: StatusReading | null } | null;
  /** The last read answer this instance received, kept when the controller could not apply it. */
  read: ActionResult | null;
}

function extractCardHandoff(value: Record<string, unknown> | undefined): { clientSecret: string; attemptRef?: string } | null {
  if (
    !value
    || !isRecord(value.paymentHandoff)
    || value.paymentHandoff.kind !== 'client-confirmed'
    || typeof value.paymentHandoff.clientSecret !== 'string'
    || value.paymentHandoff.clientSecret.length === 0
  ) {
    return null;
  }
  return {
    clientSecret: value.paymentHandoff.clientSecret,
    ...(typeof value.paymentHandoff.attemptRef === 'string' ? { attemptRef: value.paymentHandoff.attemptRef } : {}),
  };
}

export function checkoutPage(context: PageContext): HTMLElement {
  const page = el('div', {}, el('h1', {}, context.t('checkout')),
    el('p', { class: 'notice' }, context.t('sandboxOnly')),
    el('p', {}, context.t('demoContact')));
  const cart = context.query.has('line') || context.query.has('mode') ? selectionForPage(context, page) : context.getCart();
  if (cart === null) return page;
  const result = validateCart(context.config, cart, 'checkout', context.catalogueProducts);
  if (!result.ok) {
    if (context.catalogueSettled === false && result.issues.some(issue => issue.code === 'unknown_sku')) {
      append(page, el('p', { role: 'status' }, context.t('loading')));
      return page;
    }
    append(page, offerIssues(context, result), link(context.t('builder'), routes.builder[context.locale]));
    return page;
  }
  const configuration = context.config.id;
  const isSubscription = result.cart.mode === 'subscription';
  const name = checkoutRecordKey(configuration);
  const text = (key: CheckoutContinuationText) => continuationMessage(key, context.locale, context.config.purchase.attemptLimits.windowMs);
  // The payment link or card Payment Element host of the purchase, strictly after disclosure and consent.
  const links = el('div', { 'aria-live': 'polite', 'data-payment-element-host': '', hidden: isSubscription });
  const summary = el('div', { 'aria-live': 'polite' });
  const disclosureBox = el('section', { class: 'panel rosca-disclosure', 'data-rosca-disclosure': '', hidden: true });
  let subscriptionConsentReady = !isSubscription;
  const state = stateLine(context);
  const notice = el('div', {});
  let submitButton: HTMLButtonElement | null = null;
  let output: HTMLElement | null = null;
  const quote = createQuoteAcceptance(context, summary, {
    disclosure: disclosureBox,
    onStateChange({ quoteRendered, consentChecked, disclosure }) {
      if (!isSubscription) return;
      subscriptionConsentReady = quoteRendered && consentChecked
        && disclosure !== null && disclosure.byteLength >= 1 && disclosure.byteLength <= MAX_DISCLOSURE_BYTES;
      if (!subscriptionConsentReady) {
        clearPaymentElement();
        links.replaceChildren();
        links.hidden = true;
      }
      if (submitButton) {
        const busy = instance ? current().controller.getSnapshot().busy : false;
        submitButton.disabled = busy || !subscriptionConsentReady;
      }
    },
  });
  const newAction = button(context.t('newAction'), () => { void startNew(); }, 'secondary');
  const panel = continuationPanel(text, {
    resume: () => { void choose('resume'); },
    abandon: () => { void choose('abandon'); },
    different: () => { void startDifferent(); },
  });

  // One checkout key per purchase in this tab; without tab storage the page keeps the purchase in its own memory.
  let tab: CheckoutStorage | null = null;
  try { if (storageAvailable(sessionStorage)) tab = rememberedTabStorage(sessionStorage); } catch { tab = null; }
  let instance: Instance | undefined;
  const current = (): Instance => instance!;
  /** An answer renders only while it came from the current instance of a page still on screen. */
  const live = (own: Instance) => own === instance && page.isConnected;

  function mount(storage: CheckoutStorage): void {
    instance?.unsubscribe();
    const own = { storage, answer: null, read: null } as Instance;
    own.checkout = pageBindings(context, storage, (answer, reading) => { own.answer = { answer, reading }; });
    const { transport } = own.checkout.bindings;
    own.controller = createPurchaseContinuation({ ...own.checkout.bindings, transport: { ...transport,
      read: async purchase => { own.read = null; const answer = await transport.read(purchase); own.read = answer; return answer; } } });
    own.unsubscribe = own.controller.subscribe(() => { if (own === instance) reflect(); });
    instance = own;
    void own.controller.begin();
    reflect();
  }

  function storageNotice(): void {
    notice.replaceChildren(el('p', { class: 'notice', 'data-storage-notice': '' }, el('code', {}, 'starter_storage_unavailable'), ' ',
      text('starter_storage_unavailable')), el('div', { class: 'actions' }, newAction));
  }

  /** Tab storage failed after load: the purchase moves to page memory under the same key, when the record can still be read. */
  function toMemory(): void {
    if (!tab) return;
    let seed: string | null = null, state: string | null = null;
    try { seed = tab.getItem(name); } catch { seed = null; }
    try { state = tab.getItem(stateName); } catch { state = null; }
    tab = null;
    const memory = memoryStorage(name, seed);
    if (state !== null) memory.setItem(stateName, state);
    mount(memory);
    storageNotice();
  }

  const stateName = orderStateName(configuration);
  const knownState = (storage: CheckoutStorage) => knownOrderState(storage, configuration);
  const noteState = (storage: CheckoutStorage, answer: ActionResult | null) => { rememberOrderState(storage, configuration, answer); };

  /** Whether the stored record had recorded an order, read before a command that may clear it. */
  function ordered(storage: CheckoutStorage): boolean {
    try {
      const record: unknown = JSON.parse(storage.getItem(name) ?? 'null');
      return isRecord(record) && record.ordered === true;
    } catch { return false; }
  }

  /** At most one visible element carries the continue-payment action: the payment link when one is shown, else the resume button. */
  function placeContinue(): void {
    const below = links.querySelector('a');
    const candidates = [panel.link(), below, panel.resume];
    for (const candidate of candidates) candidate?.removeAttribute(storefrontAnchor.attribute.action);
    const carrier = panel.link() ?? below ?? (panel.resumeShown() ? panel.resume : null);
    carrier?.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.continue_payment);
  }

  /** Renders what every snapshot carries: the state line, and busy controls. */
  function reflect(): void {
    const snapshot = current().controller.getSnapshot();
    state.set(checkoutStateAnchors[knownStatus(snapshot.status)]);
    if (submitButton) submitButton.disabled = snapshot.busy || !subscriptionConsentReady;
    newAction.disabled = snapshot.busy;
    panel.busy(snapshot.busy);
    placeContinue();
  }

  const paymentLink = () => link(context.t('completion'), routes.completion[context.locale], 'button-link');
  const tokenKnown = (orderRef: unknown) => typeof orderRef === 'string' && currentPurchase(configuration)?.orderRef === orderRef
    && typeof currentPurchase(configuration)?.token === 'string';

  /** Order-open and closed answers name their code and managed text, never "No success has been recorded." */
  function lines(view: Pick<ContinuationView, 'code' | 'text' | 'copy' | 'uncertain' | 'value'>, withLink: boolean): HTMLElement {
    if (view.uncertain || (view.code && !view.value && !view.text && !view.copy)) {
      // The panel's own status region announces it; no nested status and no "No success has been recorded."
      return el('div', { class: 'refusal' }, el('strong', {}, context.t('refusal')), el('code', {}, view.code ?? 'starter_response_invalid'),
        view.text ? el('p', {}, text(view.text)) : null);
    }
    const shown: HTMLElement[] = [];
    if (view.code) shown.push(el('code', {}, view.code));
    if (view.copy) shown.push(el('p', {}, context.t(view.copy)));
    if (view.text) shown.push(el('p', {}, text(view.text)));
    const value = view.value;
    if (value && typeof value.orderRef === 'string') {
      shown.push(el('p', { 'data-order-ref': '' }, value.orderRef));
      if (typeof value.status === 'string') shown.push(el('p', {}, value.status));
      const total = isRecord(value.total) && typeof value.total.amountMinor === 'number' ? value.total.amountMinor : undefined;
      if (total !== undefined) shown.push(el('p', { 'data-order-total': '' }, context.money(total)));
      // The order's own total comes before the way to pay it.
      if (withLink) shown.push(paymentLink());
    }
    return el('div', { class: 'continuation-answer' }, ...shown);
  }

  /** Opens the panel with the choices a view leaves, offered only while a record is stored. */
  function openPanel(view: Pick<ContinuationView, 'choices' | 'different'>, focus: boolean, ...status: Array<Node | string>): void {
    panel.offer(current().controller.getSnapshot().hasContinuation ? view.choices : 'none', view.different);
    panel.say(...status);
    panel.show(focus);
  }

  let activeElementCleanup: (() => void) | null = null;
  const clearPaymentElement = () => {
    activeElementCleanup?.();
    activeElementCleanup = null;
  };
  context.onDispose(clearPaymentElement);

  /** Mount card-only Payment Element for a transient client-confirmed handoff; settlement truth comes only from webhook-backed `checkout.read`. */
  function mountCardPaymentElement(
    orderValue: Record<string, unknown>,
    handoff: { clientSecret: string; attemptRef?: string },
  ): void {
    if (isSubscription && !subscriptionConsentReady) return;
    clearPaymentElement();
    links.hidden = false;
    let transientSecret: string | null = handoff.clientSecret;
    const orderRef = typeof orderValue.orderRef === 'string' ? orderValue.orderRef : '';
    const token = typeof orderValue.token === 'string' ? orderValue.token : undefined;
    const mountTarget = el('div', { 'data-payment-element-mount': '' });
    const statusText = el('p', { role: 'status', 'data-payment-element-status': '' }, context.t('loading'));
    const confirmLabel = context.locale === 'pl' ? 'Zapłać kartą' : 'Pay with card';
    const confirmBtn = button(confirmLabel, () => { void confirm(); });
    confirmBtn.setAttribute('data-payment-element-confirm', '');
    confirmBtn.disabled = true;
    const section = el('section', { class: 'panel', 'data-card-payment-element': '' },
      el('h2', {}, context.t('payment')),
      mountTarget,
      statusText,
      el('div', { class: 'actions' }, confirmBtn),
    );
    links.replaceChildren(section);

    let disposed = false;
    let mountedClient: PaymentElementClient | null = null;
    let mountedElements: PaymentElementsGroup | null = null;
    let mountedElement: PaymentElementInstance | null = null;
    let elementReread: ReturnType<typeof createStatusReread> | null = null;

    activeElementCleanup = () => {
      disposed = true;
      transientSecret = null;
      elementReread?.dispose();
      elementReread = null;
      mountedElement?.unmount?.();
      mountedElement = null;
      mountedElements = null;
      mountedClient = null;
    };

    const initialize = async () => {
      const factory = window.__openlupPaymentElement;
      if (typeof factory !== 'function' || !transientSecret) {
        statusText.textContent = context.t('recoveryUnavailable');
        return;
      }
      try {
        const client = await factory();
        if (disposed || !section.isConnected || !transientSecret) return;
        const elements = client.elements({ clientSecret: transientSecret });
        const element = elements.create('payment', cardOnlyPaymentElementOptions);
        element.mount(mountTarget);
        mountedClient = client;
        mountedElements = elements;
        mountedElement = element;
        statusText.textContent = '';
        confirmBtn.disabled = false;
      } catch {
        if (!disposed && section.isConnected) {
          statusText.textContent = context.t('recoveryUnavailable');
        }
      }
    };

    const confirm = async () => {
      if (disposed || !mountedClient || !mountedElements || confirmBtn.disabled) return;
      confirmBtn.disabled = true;
      statusText.textContent = context.t('loading');
      try {
        const outcome = await mountedClient.confirmPayment({ elements: mountedElements, redirect: 'if_required' });
        if (disposed || !section.isConnected) return;
        if (outcome && isRecord(outcome.error)) {
          statusText.textContent = typeof outcome.error.message === 'string' && outcome.error.message
            ? outcome.error.message : context.t('refusal');
          confirmBtn.disabled = false;
          return;
        }
        // Clear transient secret once submitted; browser confirmation never establishes paid truth.
        transientSecret = null;
        state.set(storefrontAnchor.state.awaiting_authority);
        statusText.textContent = checkoutStateCopy[storefrontAnchor.state.awaiting_authority][context.locale];
        const rereadAttemptKey = JSON.stringify([orderRef, handoff.attemptRef ?? 'card']);
        elementReread = createStatusReread({
          read: async ({ budget }) => {
            if (disposed || !section.isConnected || !budget.current()) return noAnswer;
            const timeoutMs = budget.remaining();
            if (timeoutMs === null) return noAnswer;
            const answer = await act('checkout.read', { orderRef, ...(token ? { token } : {}) }, crypto.randomUUID(), timeoutMs);
            if (disposed || !section.isConnected || !budget.current()) return noAnswer;
            if (!answer.ok) return noHostAnswer.has(answer.code) ? noAnswer : refusedAnswer;
            const readValue = isRecord(answer.value) ? answer.value : null;
            if (!readValue) return noAnswer;
            noteState(current().storage, answer);
            if (paidStatuses.includes(readValue.status)) {
              current().checkout.completed(readValue);
              mountedElement?.unmount?.();
              mountedElement = null;
              state.set(storefrontAnchor.state.paid);
              links.replaceChildren(lines({ copy: 'recoveryPaid', value: readValue }, false));
              return finalAnswer;
            }
            if (readValue.status === 'cancelled' || readValue.status === 'expired' || readValue.status === 'refunded') {
              current().checkout.completed(readValue);
              mountedElement?.unmount?.();
              mountedElement = null;
              state.set(null);
              links.replaceChildren(lines({ copy: 'recoveryCancelled', value: readValue }, false));
              return finalAnswer;
            }
            return { kind: 'pending', attempt: rereadAttemptKey };
          },
          gapMs: 250,
          budgetMs: pendingAttemptReadBudgetMs,
          limit: pendingAttemptRereadLimit,
          timers: { setTimeout: (cb, ms) => window.setTimeout(cb, ms), clearTimeout: h => { window.clearTimeout(h as number); }, now: () => Date.now() },
          events: { document, window },
        });
        elementReread.start();
      } catch {
        if (!disposed && section.isConnected) {
          statusText.textContent = context.t('refusal');
          confirmBtn.disabled = false;
        }
      }
    };

    void initialize();
  }

  /** A payable order: remembered, and its payment link shown where this answer belongs. */
  function payable(value: Record<string, unknown>, inPanel: boolean, focus: boolean): void {
    rememberPurchase(configuration, value);
    const token = typeof value.token === 'string';
    const show = tokenKnown(value.orderRef);
    const handoff = extractCardHandoff(value);
    if (handoff) {
      panel.hide();
      mountCardPaymentElement(value, handoff);
      return;
    }
    if (!inPanel) {
      if (show) { links.hidden = false; links.replaceChildren(paymentLink()); }
      else links.replaceChildren();
      return;
    }
    openPanel({ choices: 'both', different: false }, focus, lines({ ...(token ? {} : { text: 'limited' as const }), value }, show));
  }

  // The view of the last create, applied only while the form's view is current.
  let createView: (() => HTMLElement | null | undefined) | null = null;

  async function send(payload: CheckoutPayload): Promise<ActionResult | null> {
    createView = null;
    let own = current();
    if (own.controller.getSnapshot().busy) return null;
    try { own.checkout.adoptFingerprint(payload.reviewed); }
    catch {
      toMemory();
      own = current();
      own.checkout.adoptFingerprint(payload.reviewed);
    }
    const before = own.controller.getSnapshot().result;
    const known = knownState(own.storage);
    const { accepted, snapshot } = await own.controller.submit({ payload });
    const error = snapshot.error;
    const applied = accepted && (snapshot.source === 'submit' || snapshot.source === 'replay') && snapshot.result !== null
      && snapshot.result !== before;
    const answer = !accepted ? null : error instanceof CheckoutAnswerUncertain ? error.answer : applied ? snapshot.result : null;
    noteState(own.storage, answer);
    if (!live(own)) return answer;
    const status = knownStatus(snapshot.status);
    if (error instanceof CheckoutStorageUnavailable || status === 'storage_unavailable') {
      // Nothing was sent: tab storage refused a write. The purchase moves to page memory under the same key.
      toMemory();
      createView = () => el('div', { class: 'refusal' }, el('strong', {}, context.t('refusal')),
        el('code', {}, 'starter_checkout_storage_unavailable'), el('p', {}, text('starter_checkout_storage_unavailable')));
      return null;
    }
    if (!accepted) {
      // A paid purchase takes no further submit until the buyer starts a different purchase.
      if (snapshot.outcome === 'settled' && !snapshot.busy) {
        createView = () => {
          links.replaceChildren();
          openPanel({ choices: 'none', different: true }, true);
          return lines({ code: 'starter_checkout_paid', text: 'starter_checkout_paid' }, false);
        };
      }
      return null;
    }
    const value = answer?.ok && isRecord(answer.value) ? answer.value : null;
    const views: Record<CheckoutStatus, () => HTMLElement | null | undefined> = {
      idle: () => undefined,
      details_changed: () => {
        const view = changedDetailsView(known);
        openPanel(view, true);
        return lines(view, false);
      },
      awaiting_payment: () => {
        if (!value) return undefined;
        const token = typeof value.token === 'string';
        if (snapshot.source === 'submit' && token) {
          payable(value, false, false);
          panel.hide();
          return undefined;
        }
        if (token) { payable(value, true, true); return undefined; }
        // Without a token the order is shown with the request-limit text; the link stays only for a known token.
        rememberPurchase(configuration, value);
        if (tokenKnown(value.orderRef)) links.replaceChildren(paymentLink());
        else links.replaceChildren();
        openPanel({ choices: 'both', different: false }, true);
        return lines({ text: 'limited', value }, false);
      },
      awaiting_authority: () => views.awaiting_payment(),
      declined: () => views.awaiting_payment(),
      paid: () => {
        links.replaceChildren();
        openPanel({ choices: 'none', different: true }, true);
        return lines({ copy: 'recoveryPaid', ...(value ? { value } : {}) }, false);
      },
      paid_pending_activation: () => views.paid(),
      closed: () => {
        links.replaceChildren();
        openPanel({ choices: 'none', different: false }, true, el('p', {}, context.t('recoveryCancelled')));
        return undefined;
      },
      refused: () => answer && !answer.ok ? refusal(context, answer.code, managed(answer.code) ? text(managed(answer.code)!) : undefined) : undefined,
      storage_unavailable: () => undefined,
      unknown: () => {
        if (!answer) return null;
        if (uncertainAction(answer)) {
          // No answer arrived and the one repeat failed too: the transport code, with the panel open.
          openPanel({ choices: 'both', different: false }, true);
          return undefined;
        }
        if (!answer.ok && earlierOrder.includes(answer.code)) {
          const view = continuationView(answer, null, 'create', false);
          if (view.link === 'remove') links.replaceChildren();
          openPanel(view, true);
          return lines(view, false);
        }
        if (!answer.ok) return refusal(context, answer.code, managed(answer.code) ? text(managed(answer.code)!) : undefined);
        return undefined;
      },
    };
    createView = views[status];
    return answer;
  }

  async function choose(action: 'resume' | 'abandon'): Promise<void> {
    const own = current();
    const before = own.controller.getSnapshot();
    if (before.busy) return;
    own.answer = null;
    const hadOrder = ordered(own.storage);
    panel.say(el('p', {}, context.t('loading')));
    let snapshot: PurchaseContinuationSnapshot<ActionResult>;
    let moved = false;
    try {
      snapshot = (action === 'resume' ? await own.controller.resume() : await own.controller.startOver()).snapshot;
    } catch {
      if (!live(own)) return;
      // Only a storage failure rejects a command here: the purchase moves to page memory, and the answer still shows.
      // A terminal start-over answer ended the purchase, so its record does not move with it.
      toMemory();
      moved = true;
      // So did a read answering the order paid or cancelled.
      const read = own.read as ActionResult | null;
      const terminal = (own.answer as Instance['answer'])?.reading?.kind === 'terminal'
        || (action === 'resume' && read !== null && ['settled', 'closed'].includes(classifyCheckoutAnswer(read)));
      if (terminal) { current().checkout.clearLocally(); mount(current().storage); }
      if (action === 'resume' && read !== null) own.answer = { answer: read, reading: null };
      snapshot = before;
    }
    if (!page.isConnected || (!moved && own !== instance)) return;
    const received = own.answer as Instance['answer'];
    let view: ContinuationView;
    const applied = action === 'resume' && snapshot.source === 'read' && snapshot.result !== null && snapshot.result !== before.result;
    if (applied) {
      const answer = snapshot.result!;
      const value = answer.ok && isRecord(answer.value) ? answer.value : undefined;
      const status = knownStatus(snapshot.status);
      const payableView = () => {
        if (!value) return continuationView(answer, null, 'resume', hadOrder);
        rememberPurchase(configuration, value);
        return { choices: 'both', different: false, link: 'keep', ...(typeof value.token === 'string' ? {} : { text: 'limited' }), value } as ContinuationView;
      };
      const byStatus: Record<CheckoutStatus, () => ContinuationView> = {
        awaiting_payment: payableView, awaiting_authority: payableView, declined: payableView,
        paid: () => ({ ...continuationView(answer, null, 'resume', hadOrder), ...(value ? { value } : {}) }),
        paid_pending_activation: () => byStatus.paid(),
        closed: () => ({ ...continuationView(answer, null, 'resume', hadOrder), ...(value ? { value } : {}) }),
        idle: () => continuationView(answer, null, 'resume', hadOrder),
        details_changed: () => continuationView(answer, null, 'resume', hadOrder),
        refused: () => continuationView(answer, null, 'resume', hadOrder),
        storage_unavailable: () => continuationView(answer, null, 'resume', hadOrder),
        unknown: () => continuationView(answer, null, 'resume', hadOrder),
      };
      view = byStatus[status]();
    } else if (received) {
      view = continuationView(received.answer, received.reading, action, hadOrder);
      if (received.answer.ok && isRecord(received.answer.value) && received.answer.value.abandoned === true
        && typeof received.answer.value.orderRef === 'string') forgetPurchase(configuration, received.answer.value.orderRef);
    } else {
      panel.say();
      reflect();
      return;
    }
    noteState(current().storage, applied ? snapshot.result : received?.answer ?? null);
    if (view.link === 'remove') links.replaceChildren();
    const resumeHandoff = action === 'resume' ? extractCardHandoff(view.value) : null;
    if (resumeHandoff && view.value && (!isSubscription || subscriptionConsentReady)) {
      panel.hide();
      mountCardPaymentElement(view.value, resumeHandoff);
      reflect();
      return;
    }
    const withLink = view.link !== 'remove' && view.value !== undefined && tokenKnown(view.value.orderRef);
    openPanel(view, false, lines(view, withLink));
    // The pressed button may be gone; focus stays in the panel that holds the answer.
    panel.section.focus();
    reflect();
  }

  /** "Start a different purchase": the record of the earlier purchase is cleared, and the next submit places a new order. */
  async function startDifferent(): Promise<void> {
    const own = current();
    const snapshot = own.controller.getSnapshot();
    if (snapshot.busy) return;
    if (snapshot.outcome === 'settled') {
      // A paid purchase already cleared its record: starting over sends nothing and readies the form.
      await own.controller.startOver();
      if (!live(own)) return;
    } else {
      try { own.checkout.clearLocally(); }
      catch { toMemory(); current().checkout.clearLocally(); }
      mount(current().storage);
    }
    clearPaymentElement();
    links.replaceChildren();
    panel.offer('none', false);
    panel.say(el('p', {}, text('differentStarted')));
    panel.section.focus();
    reflect();
  }

  /** "Start a new action" in the storage notice: a new purchase in page memory. */
  function startNew(): void {
    const own = current();
    if (own.controller.getSnapshot().busy) return;
    own.checkout.clearLocally();
    mount(own.storage);
    clearPaymentElement();
    links.replaceChildren();
    panel.hide();
    output?.replaceChildren();
  }

  mount(tab ?? memoryStorage(name, null));
  if (!tab) storageNotice();
  append(page, notice, el('div', { class: 'checkout-layout' },
    (() => { const form = actionForm(context, {
      send, submit: 'placeOrder', submitAnchor: storefrontAnchor.action.place_order,
      fields: [
        { name: 'firstName', anchor: checkoutFieldAnchors.firstName, maxLength: context.config.purchase.inputLimits.name, label: 'firstName', value: context.t('demoFirstName') },
        { name: 'lastName', anchor: checkoutFieldAnchors.lastName, maxLength: context.config.purchase.inputLimits.name, label: 'lastName', value: context.t('demoCustomer') },
        { name: 'email', anchor: checkoutFieldAnchors.email, maxLength: context.config.purchase.inputLimits.email, label: 'email', type: 'email', value: 'customer@example.test' },
        { name: 'phone', anchor: checkoutFieldAnchors.phone, maxLength: context.config.purchase.inputLimits.phone, label: 'phone', type: 'tel', value: '+48500100200' },
        { name: 'line1', anchor: checkoutFieldAnchors.line1, maxLength: context.config.purchase.inputLimits.text, label: 'address', value: context.t('demoStreet') },
        { name: 'line2', anchor: checkoutFieldAnchors.line2, maxLength: context.config.purchase.inputLimits.text, label: 'address2', required: false },
        { name: 'city', anchor: checkoutFieldAnchors.city, maxLength: context.config.purchase.inputLimits.text, label: 'city', value: context.t('demoCity') },
        ...(context.config.market.country === 'US' || context.config.purchase.taxBasis === 'tax_exclusive'
          ? [{ name: 'subdivisionCode', anchor: checkoutFieldAnchors.subdivisionCode, label: { label: context.locale === 'pl' ? 'Stan / region' : 'State' },
              maxLength: 16, pattern: '^[A-Z0-9-]{1,16}$',
              value: context.config.purchase.taxExclusive?.registeredSubdivisions[0] ?? 'NY',
              required: context.config.market.country === 'US' }]
          : []),
        { name: 'postalCode', anchor: checkoutFieldAnchors.postalCode, maxLength: context.config.purchase.inputLimits.postalCode, label: 'postalCode', value: context.config.market.country === 'US' ? '10001' : '00-001' },
        { name: 'termsAccepted', anchor: checkoutFieldAnchors.termsAccepted, label: 'termsAccept', type: 'checkbox', required: false },
      ],
      input: quote.input,
      prepare: quote.prepare,
      onRefusal: quote.refused,
      display: visiblePurchase,
      answerView: () => {
        const view = createView;
        createView = null;
        const shown = view?.();
        reflect();
        return shown;
      },
    });
    const termsWrapper = form.querySelector('input[name="termsAccepted"]')?.closest('.field');
    if (termsWrapper) form.insertBefore(disclosureBox, termsWrapper);
    quote.attach(form);
    submitButton = form.querySelector('button[type="submit"]');
    if (submitButton && !subscriptionConsentReady) submitButton.disabled = true;
    output = form.querySelector('.action-result');
    return form; })(), summary),
    state.line, links, panel.node,
    el('section', { class: 'panel' }, link(context.t('terms'), routes.terms[context.locale])),
    nativeActions(context, ['N1', 'N6']));
  // Opens the panel on load, without moving focus, when the record shows an order or an uncertain create.
  if (current().checkout.pending()) openPanel({ choices: 'both', different: false }, false);
  reflect();
  return page;
}
