import { supportsDiscountCode } from '../../shared/cart-draft.ts';
import { createReviewRenderer } from '../quote-acceptance.ts';
import type { PageContext } from '../context.ts';
import { validateCheckoutCart } from '../../shared/offer.ts';
import { isPolish, routes } from '../../shared/routes.ts';
import { append, el, link, button } from '../dom.ts';
import { buyerCopy, statusText } from '../buyer-view.ts';
import { field, issuesView, nativeActions, refusal, successView, type FieldSpec } from '../forms.ts';
import { offerIssues, selectionForPage } from './storefront.ts';
import { continuationMessage, type CheckoutContinuationText } from '../purchase.ts';
import { continuePaymentTarget, receiptAccountPath } from '../../shared/checkout-browser.ts';
import { storefrontAnchor } from '@openlup/platform/storefront';
import type {
  AnswerLines, CheckoutFlowSnapshot, FormOutput, LinksContent, PanelStatus, ReviewBuyer, ReviewSnapshot,
} from '../../shared/checkout-flow.ts';
import {
  cardTaxRow, checkoutFieldAnchors, continuationPanel, formatCardAmount, mountCardView, pageFlow, stateLine,
} from './checkout-continuation-view.ts';

/** The managed checkout: the form, review and continuation panel render the shared flow's snapshot. */
export function checkoutPage(context: PageContext): HTMLElement {
  const pl = isPolish(context.locale);
  const page = el('div', {}, el('h1', {}, context.t('checkout')),
    el('p', { class: 'notice' }, context.t('sandboxOnly')),
    el('p', {}, context.t('demoContact')));
  const cart = context.query.has('line') || context.query.has('mode') ? selectionForPage(context, page) : context.getCart();
  const result = cart && validateCheckoutCart(context.config, cart, context.catalogueProducts);
  const mode = result?.ok ? result.cart.mode : null;
  const isSubscription = mode === 'subscription';
  const text = (key: CheckoutContinuationText) => continuationMessage(key, context.locale, context.config.purchase.attemptLimits.windowMs);
  // The payment link or card Payment Element host of the purchase, strictly after disclosure and consent.
  const links = el('div', { 'aria-live': 'polite', 'data-payment-element-host': '', hidden: isSubscription });
  const summary = el('div', { 'aria-live': 'polite', 'data-checkout-quote-summary': '' });
  const disclosureBox = el('section', { class: 'panel rosca-disclosure', 'data-rosca-disclosure': '', hidden: true });
  const state = stateLine(context);
  const review = createReviewRenderer(context, summary, { disclosure: disclosureBox });
  const consent = () => review.consent();
  const flow = pageFlow(context, { kind: 'checkout', mode }, () => consent()?.checked === true);
  const panel = continuationPanel(text, {
    resume: () => { void flow.resume(); },
    abandon: () => { void flow.startOver(); },
    different: () => { void flow.startDifferent(); },
  });

  const paymentLink = () => link(context.t('completion'), routes.completion[context.locale], 'button-link');
  const drawn: {
    notice?: string; render: number; clears: number; output: FormOutput; status?: PanelStatus; focus: number;
    offered?: string; shown?: boolean; content?: LinksContent;
  } = { render: 0, clears: 0, output: { kind: 'none' }, focus: 0 };

  let card: ReturnType<typeof mountCardView> | null = null;
  const dropCard = () => { card?.dispose(); card = null; };
  // Disposal clears the review as its last answer did (consent unchecked, disclosure hidden) and unmounts any card.
  context.onDispose(() => { flow.dispose(); review.clear(); dropCard(); review.setCardConfirmation(false); });

  // The pending order belongs to this tab, even when its in-memory selection is gone.
  if (!result?.ok) {
    flow.begin();
    if (flow.getSnapshot().checkout?.panel.shown) {
      // Catalogue settlement redraws a checkout without a form. Offer actions only on the settled page.
      if (context.catalogueSettled === false) {
        append(page, el('p', { role: 'status' }, context.t('loading')));
        return page;
      }
      append(page, state.line, links, panel.node);
      const renderPanel = () => drawPanel(flow.getSnapshot());
      flow.subscribe(renderPanel);
      renderPanel();
    }
    if (result) {
      if (context.catalogueSettled === false && result.issues.some(issue => issue.code === 'unknown_sku')) {
        append(page, el('p', { role: 'status' }, context.t('loading')));
      } else append(page, offerIssues(context, result), link(context.t('builder'), routes.builder[context.locale]));
    }
    return page;
  }

  const notice = el('div', {});
  const form = el('form', { class: 'action-form' });
  const layout = el('div', { class: 'checkout-layout' }, form, summary);
  const output = el('div', { class: 'action-result', role: 'status', 'aria-live': 'polite' });
  const newAction = button(context.t('newAction'), () => { flow.resetCheckout(); }, 'secondary');
  const fields: FieldSpec[] = [
    { name: 'firstName', anchor: checkoutFieldAnchors.firstName, maxLength: context.config.purchase.inputLimits.name, label: 'firstName', demo: context.t('demoFirstName') },
    { name: 'lastName', anchor: checkoutFieldAnchors.lastName, maxLength: context.config.purchase.inputLimits.name, label: 'lastName', demo: context.t('demoCustomer') },
    { name: 'email', anchor: checkoutFieldAnchors.email, maxLength: context.config.purchase.inputLimits.email, label: 'email', type: 'email', demo: 'customer@example.test' },
    { name: 'phone', anchor: checkoutFieldAnchors.phone, maxLength: context.config.purchase.inputLimits.phone, label: 'phone', type: 'tel', demo: '+12025550143' },
    { name: 'line1', anchor: checkoutFieldAnchors.line1, maxLength: context.config.purchase.inputLimits.text, label: 'address', demo: context.t('demoStreet') },
    { name: 'line2', anchor: checkoutFieldAnchors.line2, maxLength: context.config.purchase.inputLimits.text, label: 'address2', required: false },
    { name: 'city', anchor: checkoutFieldAnchors.city, maxLength: context.config.purchase.inputLimits.text, label: 'city', demo: context.t('demoCity') },
    ...(context.config.market.country === 'US' || context.config.purchase.taxBasis === 'tax_exclusive'
      ? [{ name: 'subdivisionCode', anchor: checkoutFieldAnchors.subdivisionCode, label: { label: pl ? 'Stan / region' : 'State' },
          maxLength: 16, pattern: '^[A-Z0-9-]{1,16}$',
          demo: context.config.purchase.taxExclusive?.registeredSubdivisions[0] ?? 'NY',
          required: context.config.market.country === 'US' }]
      : []),
    { name: 'postalCode', anchor: checkoutFieldAnchors.postalCode, maxLength: context.config.purchase.inputLimits.postalCode, label: 'postalCode', demo: '10001' },
    ...(cart && supportsDiscountCode(cart, context.config)
      && !document.querySelector('[data-openlup-fixture-banner]') ? [{
      name: 'promoCode', label: { label: pl ? 'Kod rabatowy (opcjonalnie)' : 'Discount code (optional)' },
      required: false, maxLength: 64, autocomplete: 'off',
    }] : []),
    { name: 'termsAccepted', anchor: checkoutFieldAnchors.termsAccepted, label: isSubscription ? {
      label: pl ? 'Zgadzam się na automatyczne obciążenia według powyższych warunków.'
        : 'I authorize automatic renewal charges on the terms shown above.',
    } : 'termsAccept', type: 'checkbox', required: false },
  ];
  const controls = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  for (const spec of fields) {
    const item = field(context, spec);
    controls.set(spec.name, item.control);
    append(form, item.wrapper);
  }
  const submit = el('button', { type: 'submit' }, context.t('placeOrder'));
  submit.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.place_order);
  append(form, el('div', { class: 'actions' }, submit), output);
  const termsWrapper = controls.get('termsAccepted')?.closest('.field');
  if (termsWrapper) form.insertBefore(disclosureBox, termsWrapper);
  if (isSubscription) submit.parentElement?.before(el('p', { class: 'small' },
    pl ? 'Składając zamówienie, akceptujesz ' : 'By placing the order you agree to the ',
    link(pl ? 'regulamin sklepu' : 'store terms', routes.terms[context.locale])));
  review.attach(form);

  /** The buyer's details as the form holds them. */
  const buyer = (): ReviewBuyer => {
    const value = (name: string) => controls.get(name)?.value ?? '';
    return { firstName: value('firstName'), lastName: value('lastName'), email: value('email'), phone: value('phone'),
      line1: value('line1'), line2: value('line2'), city: value('city'),
      ...(controls.has('subdivisionCode') ? { subdivisionCode: value('subdivisionCode') } : {}), postalCode: value('postalCode'), promoCode: value('promoCode') };
  };
  const reviewInput = () => ({ cart: context.getCart(), buyer: buyer() });
  // Each price call counts, so the page asks once the details are complete, and not again for the same details.
  let priced: string | undefined;
  const askForPrice = () => {
    const input = reviewInput(), key = JSON.stringify(input), complete = form.checkValidity();
    const refresh = complete && !(key === priced && ['ready', 'loading'].includes(flow.getSnapshot().review.kind));
    if (refresh) priced = key;
    void flow.updateReview(input, { refresh, complete });
  };
  form.addEventListener('input', () => { if (drawn.output.kind === 'result') output.replaceChildren(); void flow.updateReview(reviewInput(), { refresh: false, complete: form.checkValidity() }); });
  form.addEventListener('change', event => {
    if ((event.target as HTMLInputElement).name === 'termsAccepted') {
      flow.setConsent(flow.getSnapshot().review.revision, consent()?.checked === true);
      return;
    }
    askForPrice();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled || submit.getAttribute('aria-disabled') === 'true' || !form.isConnected || !form.reportValidity()) return;
    void flow.updateReview(reviewInput(), { refresh: false });
    void flow.placeOrder();
  });

  /** Order-open and closed answers name their code and managed text, never "No success has been recorded." */
  function lines(view: AnswerLines, withLink: boolean): HTMLElement {
    if (view.uncertain || (view.code && !view.order && !view.text && !view.copy)) {
      // The panel's own status region announces it; no nested status and no "No success has been recorded."
      return el('div', { class: 'refusal' }, el('strong', {}, context.t('refusal')), el('code', {}, view.code ?? 'starter_response_invalid'),
        view.text ? el('p', {}, text(view.text)) : null);
    }
    const shown: HTMLElement[] = [];
    if (view.code) shown.push(el('code', {}, view.code));
    if (view.copy) shown.push(el('p', {}, context.t(view.copy)));
    if (view.text) shown.push(el('p', {}, text(view.text)));
    const order = view.order;
    if (order?.orderRef !== undefined) {
      shown.push(el('p', {}, context.t('orderRef'), ': ', el('span', { 'data-order-ref': '' }, order.orderRef)));
      if (order.status !== undefined) shown.push(el('p', {}, statusText(context, 'order', order.status)));
      const total = order.total;
      if (total) {
        const taxRow = cardTaxRow(context, order.tax);
        if (taxRow) shown.push(taxRow);
        shown.push(el('p', {}, buyerCopy.total[context.locale], ': ', el('span', { 'data-order-total': '' },
          total.currency === context.config.market.currency ? context.money(total.amountMinor) : formatCardAmount(context, total))));
      }
      // The order's own total comes before the way to pay it.
      if (withLink) shown.push(paymentLink());
      else if (view.copy === 'recoveryPaid' || order.status === 'paid') {
        shown.push(link(context.t('account'), receiptAccountPath(order, routes.account[context.locale])));
      }
    }
    return el('div', { class: 'continuation-answer' }, ...shown);
  }

  function panelStatus(status: PanelStatus): Array<Node | string> {
    switch (status.kind) {
      case 'none': return [];
      case 'loading': return [el('p', {}, context.t('loading'))];
      case 'different_started': return [el('p', {}, text('differentStarted'))];
      case 'cancelled': return [el('p', {}, context.t('recoveryCancelled'))];
      case 'answer': return [lines(status.lines, status.withLink)];
    }
  }

  function outputNodes(shown: FormOutput): Node[] {
    const issues = [issuesView(context, 'issues' in shown ? shown.issues : undefined)].filter(node => node !== null);
    switch (shown.kind) {
      case 'none': return [];
      case 'loading': return [el('p', {}, context.t('loading'))];
      case 'refusal': return [refusal(context, shown.code, shown.text ? text(shown.text) : issues.length ? undefined : shown.explanation), ...issues,
        ...('issues' in shown && shown.issues?.some(issue => issue.code === 'insufficient_stock') ? [link(context.t('cart'), routes.cart[context.locale])] : [])];
      case 'answer': return [lines(shown.lines, false), ...issues];
      case 'storage_refused':
        return [el('div', { class: 'refusal' }, el('strong', {}, context.t('refusal')), el('code', {}, shown.code), el('p', {}, text(shown.text)))];
      case 'result': return [successView(context, { success: 'orderSaved' }, shown.details), ...issues];
    }
  }

  /** At most one visible element carries the continue-payment action: the payment link when one is shown, else the resume button. */
  function placeContinue(): void {
    const below = links.querySelector('a');
    const candidates = [panel.link(), below, panel.resume];
    for (const candidate of candidates) candidate?.removeAttribute(storefrontAnchor.attribute.action);
    const target = continuePaymentTarget({
      hasPanelLink: panel.link() !== null,
      hasBodyLink: below !== null,
      hasResume: panel.resumeShown(),
    });
    const carrier = target === 'panel' ? panel.link() : target === 'link' ? below : target === 'resume' ? panel.resume : null;
    carrier?.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.continue_payment);
  }

  function drawReview(value: ReviewSnapshot): void {
    if (value.clears !== drawn.clears) { drawn.clears = value.clears; if (value.disclosure) review.withdraw(); else review.clear(); }
    if (value.render === drawn.render) return;
    drawn.render = value.render;
    if (value.notice) { review.show({ kind: 'refresh_notice' }); return; }
    switch (value.kind) {
      case 'loading': review.show({ kind: 'loading' }); break;
      case 'refresh_required': review.show({ kind: 'refresh' }); break;
      case 'unavailable': review.show({ kind: 'unavailable', ...(value.code === undefined ? {} : { code: value.code }),
        ...(value.explanation && { explanation: value.explanation }) }); break;
      case 'estimate': review.show({ kind: 'estimate', quote: value.quote! }); break;
      case 'ready':
        review.show({ kind: 'ready', revision: value.revision, quote: value.quote!, disclosure: value.disclosure });
        // The amount and any disclosure are on screen: assent may now apply to this revision.
        flow.markReviewPresented(value.revision);
        break;
      case 'idle': break;
    }
  }

  function drawLinks(content: LinksContent): void {
    if (content === drawn.content) return;
    const previous = drawn.content;
    drawn.content = content;
    if (content.kind === 'card' && previous?.kind === 'card' && previous.card.id === content.card.id && card) {
      card.update(content.card);
      return;
    }
    dropCard();
    switch (content.kind) {
      case 'none': links.replaceChildren(); break;
      case 'link': links.replaceChildren(paymentLink()); break;
      case 'answer': links.replaceChildren(lines(content.lines, false)); break;
      case 'card': card = mountCardView(context, links, content.card); break;
    }
  }

  function draw(snapshot: CheckoutFlowSnapshot): void {
    const view = snapshot.checkout!;
    if (view.storageNotice !== 'none' && view.storageNotice !== drawn.notice) {
      drawn.notice = view.storageNotice;
      const code = view.storageNotice;
      notice.replaceChildren(el('p', { class: 'notice', 'data-storage-notice': '' }, el('code', {}, code), ' ', text(code)),
        ...(code === 'starter_checkout_storage_unreadable' ? [] : [el('div', { class: 'actions' }, newAction)]));
    }
    layout.hidden = view.resumedPayment;
    drawReview(snapshot.review);
    review.setCardConfirmation(view.links.content.kind === 'card');
    submit.disabled = view.submitDisabled;
    if (view.formBusy) form.setAttribute('aria-busy', 'true'); else form.removeAttribute('aria-busy');
    if (view.output !== drawn.output) { drawn.output = view.output; output.replaceChildren(...outputNodes(view.output)); }
    newAction.disabled = view.controlsBusy;
    drawPanel(snapshot);
  }

  function drawPanel(snapshot: CheckoutFlowSnapshot): void {
    const view = snapshot.checkout!;
    links.hidden = view.links.hidden;
    drawLinks(view.links.content);
    state.set(view.stateAnchor);
    panel.busy(view.controlsBusy);
    if (view.panel.shown) {
      const offered = JSON.stringify([snapshot.continuation.choices, snapshot.continuation.separate]);
      if (offered !== drawn.offered || !drawn.shown) { drawn.offered = offered; panel.offer(snapshot.continuation.choices, snapshot.continuation.separate); }
      if (view.panel.status !== drawn.status) { drawn.status = view.panel.status; panel.say(...panelStatus(view.panel.status)); }
      panel.show(false);
    } else {
      panel.hide();
      if (view.panel.status !== drawn.status) { drawn.status = view.panel.status; panel.say(...panelStatus(view.panel.status)); }
    }
    drawn.shown = view.panel.shown;
    if (view.panel.focus !== drawn.focus) { drawn.focus = view.panel.focus; panel.section.focus(); }
    placeContinue();
  }

  let drawing = false;
  let again = false;
  const render = () => {
    if (drawing) { again = true; return; }
    drawing = true;
    try { do { again = false; draw(flow.getSnapshot()); } while (again); }
    finally { drawing = false; }
  };
  flow.subscribe(render);

  append(page, notice, layout,
    state.line, links, panel.node,
    el('section', { class: 'panel' }, link(context.t('terms'), routes.terms[context.locale])),
    nativeActions(context, ['N1', 'N6']));
  flow.begin();
  render();
  queueMicrotask(() => { if (form.isConnected) void flow.updateReview(reviewInput()); });
  return page;
}
