import { createQuoteAcceptance } from '../quote-acceptance.ts';
import { MAX_DISCLOSURE_BYTES } from '../../shared/rosca-disclosure.ts';
import type { PageContext } from '../context.ts';
import { validateCart, isRecord } from '../../shared/offer.ts';
import { routes } from '../../shared/routes.ts';
import type { ActionResult } from '../../shared/api.ts';
import {
  CheckoutAnswerUncertain, CheckoutStorageUnavailable, checkoutRecordKey, classifyCheckoutAnswer, storageAvailable,
  type CheckoutPayload, type CheckoutRequest, type CheckoutStorage,
} from '../../shared/storefront-bindings.ts';
import { append, el, link, button } from '../dom.ts';
import { actionForm, nativeActions, refusal } from '../forms.ts';
import { browserIdentifierUnavailable, uncertainAction } from '../api.ts';
import { offerIssues, selectionForPage } from './storefront.ts';
import {
  continuationMessage, currentPurchase, forgetPurchase, rememberPurchase, visiblePurchase,
  type CheckoutContinuationText,
} from '../purchase.ts';
import { createPurchaseContinuation, storefrontAnchor, type PurchaseContinuationSnapshot, type StatusReading } from '@openlup/platform/storefront';
import {
  cardOrderTotal, cardTaxRow, formatCardAmount, changedDetailsView, checkoutFieldAnchors, checkoutStateAnchors, continuationPanel, continuationView, earlierOrder,
  extractCardHandoff, knownOrderState, knownStatus, managed, memoryStorage, mountManagedPaymentElement, orderStateName,
  pageBindings, rememberedTabStorage, rememberOrderState, stateLine, type Checkout, type CheckoutStatus,
  type ContinuationView, type EmbeddedHandoff,
} from './checkout-continuation-view.ts';

type Controller = ReturnType<typeof createPurchaseContinuation<CheckoutPayload, CheckoutRequest, ActionResult>>;
interface Instance {
  storage: CheckoutStorage;
  checkout: Checkout;
  controller: Controller;
  unsubscribe(): void;
  createKey?: string;
  /** The last continuation answer this instance received, with its abandon reading. */
  answer: { answer: ActionResult; reading: StatusReading | null } | null;
  /** The last read answer this instance received, kept when the controller could not apply it. */
  read: ActionResult | null;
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
  const summary = el('div', { 'aria-live': 'polite', 'data-checkout-quote-summary': '' });
  const disclosureBox = el('section', { class: 'panel rosca-disclosure', 'data-rosca-disclosure': '', hidden: true });
  let subscriptionConsentReady = !isSubscription;
  const state = stateLine(context);
  const notice = el('div', {});
  let submitButton: HTMLButtonElement | null = null;
  let output: HTMLElement | null = null;
  const quote = createQuoteAcceptance(context, summary, {
    disclosure: disclosureBox,
    bindCheckoutScope: true,
    onStateChange({ quoteRendered, consentChecked, disclosure }) {
      if (!isSubscription) return;
      subscriptionConsentReady = quoteRendered && consentChecked
        && disclosure !== null && disclosure.byteLength >= 1 && disclosure.byteLength <= MAX_DISCLOSURE_BYTES;
      if (!subscriptionConsentReady) {
        if (activeElementCleanup) openPanel({ choices: 'both', different: false }, false);
        replacePaymentLinks();
        links.hidden = true;
      }
      if (submitButton) {
        const busy = instance ? current().controller.getSnapshot().busy : false;
        submitButton.disabled = busy || !subscriptionConsentReady || unknownStorage;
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
  let unknownStorage = false;
  let differentMode: ContinuationView['different'] = false;
  let differentKey: string | undefined;
  let instance: Instance | undefined;
  const current = (): Instance => instance!;
  const continuationKey = () => current().checkout.bindings.storage.read()?.continuationId;
  /** An answer renders only while it came from the current instance of a page still on screen. */
  const live = (own: Instance) => own === instance && page.isConnected;

  function mount(storage: CheckoutStorage): void {
    instance?.unsubscribe();
    const own = { storage, answer: null, read: null } as Instance;
    own.checkout = pageBindings(context, storage, (answer, reading) => { own.answer = { answer, reading }; });
    const { transport } = own.checkout.bindings;
    own.controller = createPurchaseContinuation({ ...own.checkout.bindings, transport: { ...transport,
      submit: (request, options) => { own.createKey = request.key; return transport.submit(request, options); },
      read: async purchase => { own.read = null; const answer = await transport.read(purchase); own.read = answer; return answer; } } });
    own.unsubscribe = own.controller.subscribe(() => { if (own === instance) reflect(); });
    instance = own;
    void own.controller.begin();
    reflect();
  }

  function storageNotice(): void {
    const code = unknownStorage ? 'starter_checkout_storage_unreadable' : 'starter_storage_unavailable';
    notice.replaceChildren(el('p', { class: 'notice', 'data-storage-notice': '' }, el('code', {}, code), ' ', text(code)),
      ...(unknownStorage ? [] : [el('div', { class: 'actions' }, newAction)]));
  }

  /** Tab storage failed after load: the purchase moves to page memory under the same key, when the record can still be read. */
  function toMemory(): boolean {
    if (!tab) return false;
    let seed: string | null, state: string | null = null;
    try { seed = tab.getItem(name); } catch {
      unknownStorage = true;
      storageNotice();
      return false;
    }
    try { state = tab.getItem(stateName); } catch { state = null; }
    tab = null;
    const memory = memoryStorage(name, seed);
    if (state !== null) memory.setItem(stateName, state);
    mount(memory);
    storageNotice();
    return true;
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
    if (submitButton) submitButton.disabled = snapshot.busy || !subscriptionConsentReady || unknownStorage;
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
      const total = cardOrderTotal(value);
      if (total) {
        const taxRow = cardTaxRow(context, value, total);
        if (taxRow) shown.push(taxRow);
        shown.push(el('p', { 'data-order-total': '' },
          total.currency === context.config.market.currency ? context.money(total.amountMinor) : formatCardAmount(context, total)));
      }
      // The order's own total comes before the way to pay it.
      if (withLink) shown.push(paymentLink());
    }
    return el('div', { class: 'continuation-answer' }, ...shown);
  }

  /** Opens the panel with the choices a view leaves, offered only while a record is stored. */
  function openPanel(view: Pick<ContinuationView, 'choices' | 'different'>, focus: boolean, ...status: Array<Node | string>): void {
    differentMode = view.different;
    differentKey = continuationKey();
    panel.offer(current().controller.getSnapshot().hasContinuation ? view.choices : 'none', view.different);
    panel.say(...status);
    panel.show(focus);
  }

  let activeElementCleanup: (() => void) | null = null;
  const clearPaymentElement = () => {
    activeElementCleanup?.();
    activeElementCleanup = null;
    quote.setCardConfirmation(false);
  };
  const replacePaymentLinks = (...nodes: HTMLElement[]) => {
    clearPaymentElement();
    links.replaceChildren(...nodes);
  };
  context.onDispose(clearPaymentElement);

  function mountCardPaymentElement(orderValue: Record<string, unknown>, handoff: EmbeddedHandoff): void {
    if (isSubscription && !subscriptionConsentReady) return;
    if (!cardOrderTotal(orderValue)) {
      replacePaymentLinks();
      const code = 'starter_card_total_unverified';
      openPanel({ choices: 'resume', different: false }, true, lines({ code, text: code }, false));
      return;
    }
    panel.hide();
    clearPaymentElement();
    links.hidden = false;
    const owner = current();
    quote.setCardConfirmation(true);
    activeElementCleanup = mountManagedPaymentElement(context, links, owner.controller, orderValue, handoff, {
      awaiting: () => state.set(storefrontAnchor.state.awaiting_authority),
      answer: answer => noteState(owner.storage, answer),
      terminal: (value, paid) => {
        owner.checkout.completed(value);
        state.set(paid ? storefrontAnchor.state.paid : null);
        replacePaymentLinks(lines({ copy: paid ? 'recoveryPaid' : 'recoveryCancelled', value }, false));
      },
    });
  }

  /** A payable order: remembered, and its payment link shown where this answer belongs. */
  function payable(value: Record<string, unknown>, inPanel: boolean, focus: boolean): void {
    rememberPurchase(configuration, value);
    const token = typeof value.token === 'string';
    const show = tokenKnown(value.orderRef);
    const handoff = extractCardHandoff(value);
    if (handoff) {
      mountCardPaymentElement(value, handoff);
      return;
    }
    if (!inPanel) {
      panel.hide();
      if (show) { links.hidden = false; replacePaymentLinks(paymentLink()); }
      else replacePaymentLinks();
      return;
    }
    openPanel({ choices: 'both', different: false }, focus, lines({ ...(token ? {} : { text: 'limited' as const }), value }, show));
  }

  // The view of the last create, applied only while the form's view is current.
  let createView: (() => HTMLElement | null | undefined) | null = null;

  async function send(payload: CheckoutPayload): Promise<ActionResult | null> {
    createView = null;
    let own = current();
    if (unknownStorage || own.controller.getSnapshot().busy) return null;
    try { own.checkout.adoptFingerprint(payload.reviewed); }
    catch {
      if (!toMemory()) return null;
      own = current();
      own.checkout.adoptFingerprint(payload.reviewed);
    }
    const before = own.controller.getSnapshot().result;
    const known = knownState(own.storage);
    const submitted = await own.controller.submit({ payload }).catch(error => {
      if (error instanceof Error && error.message === browserIdentifierUnavailable) return null;
      throw error;
    });
    if (submitted === null) return { ok: false, code: browserIdentifierUnavailable };
    const { accepted, snapshot } = submitted;
    const error = snapshot.error;
    const applied = accepted && (snapshot.source === 'submit' || snapshot.source === 'replay') && snapshot.result !== null
      && snapshot.result !== before;
    const answer = !accepted ? null : error instanceof CheckoutAnswerUncertain ? error.answer : applied ? snapshot.result : null;
    noteState(own.storage, answer);
    if (!live(own) || (error instanceof CheckoutAnswerUncertain && own.createKey !== continuationKey())) return null;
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
          replacePaymentLinks();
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
          return undefined;
        }
        if (token) { payable(value, true, true); return undefined; }
        // Without a token the order is shown with the request-limit text; the link stays only for a known token.
        rememberPurchase(configuration, value);
        if (tokenKnown(value.orderRef)) replacePaymentLinks(paymentLink());
        else replacePaymentLinks();
        openPanel({ choices: 'both', different: false }, true);
        return lines({ text: 'limited', value }, false);
      },
      awaiting_authority: () => views.awaiting_payment(),
      declined: () => views.awaiting_payment(),
      paid: () => {
        replacePaymentLinks();
        openPanel({ choices: 'none', different: true }, true);
        return lines({ copy: 'recoveryPaid', ...(value ? { value } : {}) }, false);
      },
      paid_pending_activation: () => views.paid(),
      closed: () => {
        replacePaymentLinks();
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
          if (view.link === 'remove') replacePaymentLinks();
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
    const keyBefore = continuationKey();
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
      if (!toMemory()) { reflect(); return; }
      moved = true;
      // So did a read answering the order paid or cancelled.
      const read = own.read as ActionResult | null;
      const terminal = (own.answer as Instance['answer'])?.reading?.kind === 'terminal'
        || (action === 'resume' && read !== null && ['settled', 'closed'].includes(classifyCheckoutAnswer(read)));
      if (terminal && continuationKey() === keyBefore) { current().checkout.clearLocally(); mount(current().storage); }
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
    if (view.link === 'remove') replacePaymentLinks();
    const resumeHandoff = action === 'resume' ? extractCardHandoff(view.value) : null;
    if (resumeHandoff && view.value && (!isSubscription || subscriptionConsentReady)) {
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
    if (snapshot.busy || unknownStorage || !differentMode || differentKey !== continuationKey()) return;
    if (differentMode === 'check') { await choose('abandon'); return; }
    if (snapshot.outcome === 'settled') {
      // A paid purchase already cleared its record: starting over sends nothing and readies the form.
      await own.controller.startOver();
      if (!live(own)) return;
    } else {
      try { own.checkout.clearLocally(); }
      catch {
        if (!toMemory()) { reflect(); return; }
        current().checkout.clearLocally();
      }
      mount(current().storage);
    }
    replacePaymentLinks();
    panel.offer('none', false);
    panel.say(el('p', {}, text('differentStarted')));
    panel.section.focus();
    reflect();
  }

  /** A storage reset has the same finality requirement as starting over in the panel. */
  function startNew(): void {
    const own = current();
    if (own.controller.getSnapshot().busy || unknownStorage) return;
    if (own.checkout.pending()) { void choose('abandon'); return; }
    own.checkout.clearLocally();
    mount(own.storage);
    replacePaymentLinks();
    panel.hide();
    output?.replaceChildren();
  }

  try { tab = rememberedTabStorage(sessionStorage); }
  catch { unknownStorage = true; }
  if (!tab) {
    mount(memoryStorage(name, null));
    storageNotice();
  } else if (storageAvailable(tab)) {
    // Capture the existing record before a later read failure can obscure its presence.
    try { tab.getItem(name); }
    catch { unknownStorage = true; storageNotice(); }
    mount(tab);
  } else if (!toMemory()) mount(tab);
  append(page, notice, el('div', { class: 'checkout-layout' },
    (() => { const form = actionForm(context, {
      send, continuationKey, submit: 'placeOrder', submitAnchor: storefrontAnchor.action.place_order,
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
