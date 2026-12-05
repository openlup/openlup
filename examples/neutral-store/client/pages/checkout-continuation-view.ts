import type { PageContext } from '../context.ts';
import { isRecord } from '../../shared/offer.ts';
import type { ActionResult } from '../../shared/api.ts';
import { checkoutContinuationCopy, checkoutStateCopy } from '../../shared/limits.ts';
import { cardReturnMemory, checkoutRecordKey, createCheckoutBindings, type CheckoutStorage } from '../../shared/storefront-bindings.ts';
import { el, button } from '../dom.ts';
import { act, actWithNewKey, createBrowserIdentifier, uncertainAction } from '../api.ts';
import { currentPurchase, type CheckoutContinuationText } from '../purchase.ts';
import { embeddedCheckoutBrowserMarkers } from '../../owned/quote-copy.ts';
import {
  attachPaymentElement, storefrontAnchor, type PaymentElementBinding, type PaymentElementHandle,
  type PaymentElementView, type PurchaseContinuation, type PurchaseContinuationSnapshot, type StatusReading,
} from '@openlup/platform/storefront';
import {
  createStatusReread, pendingAttemptReadBudgetMs, pendingAttemptRereadLimit, type StatusReading as RereadAnswer,
} from '../status-reread.ts';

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

export type StateAnchor = (typeof storefrontAnchor.state)[keyof typeof storefrontAnchor.state];
export type CheckoutStatus = PurchaseContinuationSnapshot['status'];
const attemptAnchors = new Map<unknown, StateAnchor>([
  ['refused', storefrontAnchor.state.declined],
  ['dispatched', storefrontAnchor.state.awaiting_authority], ['indeterminate', storefrontAnchor.state.awaiting_authority],
]);
/** The state anchor of the payment-status page for a payment attempt's state; other states name none. */
export function paymentAttemptAnchor(state: unknown): StateAnchor | null {
  return attemptAnchors.get(state) ?? null;
}

/**
 * The view the payment-status page shows for the latest payment attempt. `attempt`: the attempt itself, for an attempt
 * with a payment method (a recovery link reaches a declined one without the token) and for a pending attempt with or
 * without one, which offers only the controls that settle it: a payment form would begin a second attempt, which the
 * host refuses while one is open. `declined`: the payment form, named as a decline with its pay button as the retry,
 * for a declined attempt without a method (a sandbox decline records none) while the buyer holds the token the retry
 * pays with. `form`: the payment form, for anything else.
 */
export function paymentStatusView(value: Record<string, unknown> | null, token: string | undefined): 'attempt' | 'declined' | 'form' {
  if (value === null || typeof value.attemptRef !== 'string') return 'form';
  if (value.methodKey !== null || value.state === 'dispatched' || value.state === 'indeterminate') return 'attempt';
  return value.state === 'refused' && typeof token === 'string' && token !== '' ? 'declined' : 'form';
}

/** The state anchor the checkout page's status line carries for each controller status; `null` names none. */
export const checkoutStateAnchors = {
  idle: null,
  awaiting_payment: storefrontAnchor.state.awaiting_payment,
  awaiting_authority: storefrontAnchor.state.awaiting_authority,
  details_changed: storefrontAnchor.state.details_changed,
  declined: storefrontAnchor.state.declined,
  refused: null,
  closed: null,
  paid: storefrontAnchor.state.paid,
  paid_pending_activation: storefrontAnchor.state.paid_pending_activation,
  storage_unavailable: null,
  unknown: null,
} as const satisfies Record<CheckoutStatus, StateAnchor | null>;

/** A status this version does not know reads as `unknown`. */
export const knownStatus = (status: string): CheckoutStatus =>
  Object.hasOwn(checkoutStateAnchors, status) ? status as CheckoutStatus : 'unknown';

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

// Confirmation survives panel remounts; it never suppresses the send-again control.
export function createBuyerLinkConfirmation() {
  const sentOrders = new Set<string>();
  return { wasSent: (orderRef: string) => sentOrders.has(orderRef), markSent: (orderRef: string) => { sentOrders.add(orderRef); } };
}
const buyerLinkConfirmation = createBuyerLinkConfirmation();
export function isEmbeddedCheckoutBrowser(userAgent = navigator.userAgent): boolean {
  return embeddedCheckoutBrowserMarkers.some(marker => userAgent.includes(marker));
}
export function buyerLinkControl(context: PageContext, orderRef: string): HTMLElement {
  const buyerLinkSent = buyerLinkConfirmation.wasSent(orderRef);
  const status = el('p', { role: 'status' }, buyerLinkSent ? context.t('buyerLinkSent') : '');
  const control = button(context.t(buyerLinkSent ? 'buyerLinkResend' : 'buyerLinkSend'), async () => {
    if (control.disabled) return; control.disabled = true;
    const result = await actWithNewKey('checkout.paymentLink', {});
    control.disabled = false;
    if (!section.isConnected) return;
    if (result.ok) { buyerLinkConfirmation.markSent(orderRef); status.textContent = context.t('buyerLinkSent'); control.textContent = context.t('buyerLinkResend'); }
    else status.textContent = context.t('buyerLinkFailed');
  });
  const section = el('section', { 'data-buyer-link': '', 'aria-label': context.t('buyerLinkPrompt') },
    el('p', {}, context.t('buyerLinkPrompt')), status, control);
  return section;
}

let panelCounter = 0;
/** A status read with no host answer: the read keeps the view and the loop goes on. */
export const noHostAnswer: ReadonlySet<string> = new Set(['starter_transport_unavailable', 'starter_response_invalid']);
/** The sandbox simulator's refusals of a new attempt while an earlier one has no known outcome. */
export const paymentOutcomePending: ReadonlySet<string> = new Set(['payment_simulator_attempt_unresolved', 'payment_simulator_truth_unresolved']);
export const finalAnswer: RereadAnswer = { kind: 'final' };
export const refusedAnswer: RereadAnswer = { kind: 'refused' };
export const noAnswer: RereadAnswer = { kind: 'no_answer' };

/** What the page shows for one answer: its code and texts, the choices still offered and the payment link. */
export interface ContinuationView {
  code?: string;
  /** A managed text from `checkoutContinuationCopy`. */
  text?: CheckoutContinuationText;
  /** An owned order-state text. */
  copy?: 'recoveryPaid' | 'recoveryCancelled';
  /** Complete payment and start over, complete payment only, or neither. */
  choices: 'both' | 'resume' | 'none';
  /** A separate purchase, or a request to check whether the unresolved purchase can end. */
  different: boolean | 'check';
  /** Whether the payment link stays or goes. */
  link: 'keep' | 'remove';
  /** No answer arrived: the code is shown as a refusal. */
  uncertain?: true;
  value?: Record<string, unknown>;
}

export const managed = (code: string): CheckoutContinuationText | undefined =>
  Object.hasOwn(checkoutContinuationCopy, code) ? code as CheckoutContinuationText : undefined;
export const paidStatuses: readonly unknown[] = ['paid', 'fulfillment_pending', 'fulfilled'];
/** Refusals of a create that say an order exists under the key, or that the key belongs to another sign-in state. */
export const earlierOrder: readonly string[] = ['starter_checkout_changed', 'starter_checkout_in_progress', 'starter_checkout_not_abandonable',
  'starter_checkout_expired', 'starter_checkout_paid', 'starter_checkout_not_payable', 'starter_checkout_session_changed'];

/**
 * The answer table of the earlier-order panel: what a continuation answer, or a create refusal about the earlier
 * order, shows. `reading` is the abandon's reading; `ordered` is whether the record had recorded an order.
 */
export function continuationView(answer: ActionResult, reading: StatusReading | null, operation: 'create' | 'resume' | 'abandon',
  ordered: boolean): ContinuationView {
  const both = { choices: 'both', different: false, link: 'keep' } as const;
  const gone = { choices: 'none', different: false, link: 'remove' } as const;
  const notPayable = { choices: 'resume', different: true, link: 'keep', code: 'starter_checkout_not_payable', text: 'starter_checkout_not_payable' } as const;
  if (!answer.ok) {
    const code = answer.code, text = managed(code);
    const coded = { code, ...(text ? { text } : {}) };
    if (uncertainAction(answer)) return { ...both, ...coded, uncertain: true };
    if (operation === 'abandon' && code === 'starter_checkout_paid') return { ...gone, copy: 'recoveryPaid' };
    if (['starter_checkout_not_payable', 'starter_checkout_paid', 'starter_checkout_not_abandonable'].includes(code)) {
      return { choices: 'resume', different: true, link: 'keep', ...coded };
    }
    if (code === 'starter_checkout_expired') return { ...both, different: true, ...coded };
    // The record stays: the same details continue this purchase, other details need a different purchase.
    if (code === 'starter_checkout_not_found' && operation === 'resume' && !ordered) {
      return { choices: 'both', different: 'check', link: 'remove', code, text: 'resumeNotFound' };
    }
    return { ...both, ...coded };
  }
  const value = isRecord(answer.value) ? answer.value : undefined;
  if (!value) return both;
  if (operation === 'abandon' && typeof value.abandoned === 'boolean') {
    if (value.abandoned) return { ...gone, text: 'abandoned' };
    if (value.orderRef === undefined) {
      if (reading?.kind === 'terminal') return { ...gone, code: 'starter_checkout_not_found', text: 'starter_checkout_not_found' };
      const code = ordered ? 'starter_checkout_session_changed' : 'starter_checkout_in_progress';
      return { ...both, code, text: code };
    }
    if (paidStatuses.includes(value.status)) return { ...gone, copy: 'recoveryPaid' };
    if (value.status === 'cancelled' || value.status === 'refunded') return { ...gone, copy: 'recoveryCancelled' };
    if (value.status !== 'pending_payment') return notPayable;
    return { ...both, value };
  }
  // The pinned read behind a not payable continuation names the expired order.
  if (value.status === 'expired') return notPayable;
  // A paid or cancelled order ends the purchase: only a different purchase is left.
  if (paidStatuses.includes(value.status)) return { ...gone, different: true, copy: 'recoveryPaid' };
  if (value.status === 'cancelled' || value.status === 'refunded') return { ...gone, different: true, copy: 'recoveryCancelled' };
  if (value.status === 'pending_payment' && typeof value.token !== 'string') return { ...both, text: 'limited', value };
  return { ...both, value };
}

/** What the page last learned about the order under the record: payable, or the code that named it otherwise. */
export type KnownOrderState = 'payable' | 'starter_checkout_not_payable' | 'starter_checkout_paid' | 'starter_checkout_expired'
  | 'starter_checkout_not_abandonable';
const namedStates: readonly string[] = ['starter_checkout_not_payable', 'starter_checkout_paid', 'starter_checkout_expired', 'starter_checkout_not_abandonable'];

const paidOrder: readonly unknown[] = ['paid', 'fulfillment_pending', 'fulfilled'];

/**
 * The state an answer names for an order, with that order when the answer names it: a create, read or continuation
 * answer of the checkout page, or an answer the payment-status page reads. `null` when it names no state.
 */
export function orderStateOf(answer: ActionResult | null): { orderRef?: string; state: KnownOrderState } | null {
  if (!answer) return null;
  if (!answer.ok) {
    if (namedStates.includes(answer.code)) return { state: answer.code as KnownOrderState };
    return ['starter_checkout_changed', 'starter_checkout_in_progress'].includes(answer.code) ? { state: 'payable' } : null;
  }
  const value = isRecord(answer.value) ? answer.value : null;
  const orderRef = typeof value?.orderRef === 'string' ? value.orderRef : typeof value?.originalOrderRef === 'string' ? value.originalOrderRef : undefined;
  if (!value || orderRef === undefined) return null;
  const named = (state: KnownOrderState) => ({ orderRef, state });
  if (value.terminalStatus === 'paid') return named('starter_checkout_paid');
  if (value.terminalStatus === 'cancelled') return named('starter_checkout_not_payable');
  // The payment-status page offers a replacement only for an expired order.
  if (value.recoveryKind === 'recreate_expired') return named('starter_checkout_not_payable');
  if (typeof value.status !== 'string') return null;
  if (value.status === 'pending_payment') return named('payable');
  // An order in status `expired`, `cancelled` or `refunded` is closed: it reads as not payable, as a resume of it does.
  return named(paidOrder.includes(value.status) ? 'starter_checkout_paid' : 'starter_checkout_not_payable');
}

export const orderStateName = (configuration: string) => `neutral-store:checkout-order-state:v1:${configuration}`;
function storedRecord(storage: CheckoutStorage, configuration: string): { id: string; orderRef?: string } | null {
  try {
    const record: unknown = JSON.parse(storage.getItem(checkoutRecordKey(configuration)) ?? 'null');
    return isRecord(record) && typeof record.id === 'string'
      ? { id: record.id, ...(typeof record.orderRef === 'string' ? { orderRef: record.orderRef } : {}) } : null;
  } catch { return null; }
}
/** What the page last learned about the order under the stored record, kept beside it in the same storage. */
export function knownOrderState(storage: CheckoutStorage, configuration: string): KnownOrderState | null {
  const record = storedRecord(storage, configuration);
  try {
    const stored: unknown = JSON.parse(storage.getItem(orderStateName(configuration)) ?? 'null');
    return record && isRecord(stored) && stored.id === record.id && typeof stored.state === 'string' ? stored.state as KnownOrderState : null;
  } catch { return null; }
}
/**
 * The state `answer` sets for `record`. An answer that names an order sets it only when the record names that same
 * order, as the bindings' `completed` does; an answer that names none is a refusal of the record's own command.
 */
export function orderStateFor(record: { orderRef?: string }, answer: ActionResult | null): KnownOrderState | null {
  const learned = orderStateOf(answer);
  if (!learned) return null;
  return learned.orderRef === undefined || learned.orderRef === record.orderRef ? learned.state : null;
}

/**
 * Records the state an answer names for the order under the stored record; an answer about another order, or about
 * an order the record does not name, changes nothing. When the write fails, the stale state is removed, so the next read falls back to "unknown"; if the removal
 * fails too, a later read that also fails still reads "unknown".
 */
export function rememberOrderState(storage: CheckoutStorage, configuration: string, answer: ActionResult | null): void {
  const record = storedRecord(storage, configuration);
  const state = record && orderStateFor(record, answer);
  if (!record || !state) return;
  const key = orderStateName(configuration);
  try { storage.setItem(key, JSON.stringify({ id: record.id, state })); }
  catch {
    try { storage.removeItem(key); } catch { /* Only the changed-details text depends on it. */ }
  }
}

/**
 * Changed details name what is known about the recorded order: an unpaid order only when it is known payable, the
 * code that named it otherwise, and, when nothing is known, that an order may exist.
 */
export function changedDetailsView(state: KnownOrderState | null): ContinuationView {
  if (state === 'payable') return { choices: 'both', different: false, link: 'keep', code: 'starter_checkout_changed', text: 'starter_checkout_changed' };
  if (state) return continuationView({ ok: false, code: state }, null, 'create', true);
  return { choices: 'both', different: 'check', link: 'keep', code: 'starter_checkout_changed', text: 'changedUnconfirmed' };
}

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
    offer(choice: ContinuationView['choices'], withDifferent: ContinuationView['different']) {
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

/** In-memory storage of one checkout record, seeded with the record that tab storage held, if any. */
export function memoryStorage(name: string, seed: string | null): CheckoutStorage {
  const data = new Map<string, string>(seed === null ? [] : [[name, seed]]);
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
}

/** The last record text tab storage held in this document, per record name. */
const remembered = new Map<string, string | null>();
/**
 * Tab storage that serves the last record it read or wrote when a later read throws, so a read failing after load
 * keeps the purchase's key. Writes and removals still throw, so a refused write is never hidden.
 */
export function rememberedTabStorage(storage: CheckoutStorage): CheckoutStorage {
  return {
    getItem(key) {
      try { const value = storage.getItem(key); remembered.set(key, value); return value; }
      catch (error) { if (remembered.has(key)) return remembered.get(key)!; throw error; }
    },
    setItem(key, value) { storage.setItem(key, value); remembered.set(key, value); },
    removeItem(key) { storage.removeItem(key); remembered.set(key, null); },
  };
}

/** The managed page's bindings over `storage`; the payment-status page uses them only to settle the record. */
export function pageBindings(context: PageContext, storage: CheckoutStorage,
  onContinuationAnswer?: (answer: ActionResult, reading: StatusReading | null) => void) {
  return createCheckoutBindings({
    configuration: context.config.id, storage, act, now: () => Date.now(), nextId: createBrowserIdentifier,
    token: () => currentPurchase(context.config.id)?.token ?? null, locale: () => context.locale,
    ...(onContinuationAnswer ? { onContinuationAnswer } : {}),
  });
}

export type Checkout = ReturnType<typeof pageBindings>;

export type EmbeddedHandoff = {
  payload: string;
  attemptRef?: string;
};

export function extractCardHandoff(value: Record<string, unknown> | undefined): EmbeddedHandoff | null {
  const handoff = value?.paymentHandoff;
  if (!isRecord(handoff) || handoff.kind !== 'client-confirmed'
    || typeof handoff.clientSecret !== 'string' || handoff.clientSecret.length === 0) return null;
  return {
    payload: handoff.clientSecret,
    ...(typeof handoff.attemptRef === 'string' ? { attemptRef: handoff.attemptRef } : {}),
  };
}

export function cardOrderTotal(order: Record<string, unknown>): { amountMinor: number; currency: string } | null {
  return cardAmount(order.total);
}

function cardAmount(value: unknown): { amountMinor: number; currency: string } | null {
  if (!isRecord(value) || typeof value.amountMinor !== 'number' || !Number.isSafeInteger(value.amountMinor) || value.amountMinor < 0
    || typeof value.currency !== 'string' || !/^[A-Z]{3}$/u.test(value.currency)) return null;
  return { amountMinor: value.amountMinor, currency: value.currency };
}

export function formatCardAmount(context: PageContext, amount: NonNullable<ReturnType<typeof cardAmount>>): string {
  return new Intl.NumberFormat(context.locale, { style: 'currency', currency: amount.currency, currencyDisplay: 'code',
    minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount.amountMinor / 100);
}

export function cardTaxRow(context: PageContext, order: Record<string, unknown>, total: NonNullable<ReturnType<typeof cardAmount>>) {
  const tax = cardAmount(order.tax);
  return tax?.currency === total.currency
    ? el('p', { 'data-order-tax': '' }, context.locale === 'pl' ? 'Podatek ' : 'Sales tax ', formatCardAmount(context, tax))
    : null;
}

export const paymentElementAnchors = {
  unavailable: storefrontAnchor.state.payment_form_unavailable,
  loading: storefrontAnchor.state.payment_form_loading,
  ready: storefrontAnchor.state.payment_form_ready,
  load_failed: storefrontAnchor.state.payment_form_failed,
} as const satisfies Record<PaymentElementView, StateAnchor>;

/** Mount the host card form and read purchase status after a customer return. */
export function mountManagedPaymentElement(
  context: PageContext,
  target: HTMLElement,
  continuation: Pick<PurchaseContinuation<unknown, unknown>, 'recordReturn'>,
  order: Record<string, unknown>,
  handoff: EmbeddedHandoff,
  effects: {
    awaiting(): void;
    answer(answer: ActionResult): void;
    terminal(value: Record<string, unknown>, paid: boolean): void;
  },
): () => void {
  const total = cardOrderTotal(order);
  if (!total) {
    target.replaceChildren(el('section', { class: 'panel', 'data-card-payment-element': '' },
      el('h2', {}, context.t('payment')),
      el('p', { role: 'status', [storefrontAnchor.attribute.state]: paymentElementAnchors.unavailable },
        el('code', {}, 'starter_card_total_unverified'), ' ', checkoutContinuationCopy.starter_card_total_unverified[context.locale])));
    return () => {};
  }
  const amount = formatCardAmount(context, total);
  const orderRef = order.orderRef;
  const attemptRef = handoff.attemptRef ?? 'card';
  const returned = cardReturnMemory({
    getItem: key => sessionStorage.getItem(key),
    setItem: (key, value) => sessionStorage.setItem(key, value),
    removeItem: key => sessionStorage.removeItem(key),
  }, context.config.id);
  let payload = typeof orderRef === 'string' && returned.has(orderRef, attemptRef) ? null : handoff.payload;
  const token = typeof order.token === 'string' ? order.token : undefined;
  const attemptKey = JSON.stringify([orderRef, handoff.attemptRef ?? 'card']);
  let disposed = false;
  let handle: PaymentElementHandle | undefined;
  const mountPoint = el('div', {});
  const status = el('p', { role: 'status', 'data-payment-element-status': '' });
  const remount = button(context.locale === 'pl' ? 'Wczytaj płatność ponownie' : 'Reload payment form', mount);
  remount.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.reload_payment_form);
  const section = el('section', { class: 'panel', 'data-card-payment-element': '' },
    el('h2', {}, context.t('payment')),
    cardTaxRow(context, order, total),
    el('p', { 'data-card-payment-total': '' }, context.locale === 'pl' ? 'Kwota do zapłaty ' : 'Amount to pay ', amount),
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
  const reread = createStatusReread({
    read: async ({ budget }) => {
      if (disposed || !section.isConnected || !budget.current()) return noAnswer;
      const timeoutMs = budget.remaining();
      if (timeoutMs === null) return noAnswer;
      const answer = await actWithNewKey('checkout.read', { orderRef, ...(token ? { token } : {}) }, timeoutMs);
      if (disposed || !section.isConnected || !budget.current()) return noAnswer;
      if (!answer.ok) return noHostAnswer.has(answer.code) ? noAnswer : refusedAnswer;
      const value = isRecord(answer.value) ? answer.value : null;
      if (!value || value.orderRef !== orderRef) return noAnswer;
      effects.answer(answer);
      const paid = paidStatuses.includes(value.status);
      if (paid || value.status === 'cancelled' || value.status === 'expired' || value.status === 'refunded') {
        try { handle?.unmount(); }
        finally {
          reread.dispose();
          effects.terminal(value, paid);
        }
        return finalAnswer;
      }
      return { kind: 'pending', attempt: attemptKey };
    },
    gapMs: 250,
    budgetMs: pendingAttemptReadBudgetMs,
    limit: pendingAttemptRereadLimit,
    timers: { setTimeout: (cb, ms) => window.setTimeout(cb, ms), clearTimeout: h => { window.clearTimeout(h as number); }, now: () => Date.now() },
    events: { document, window },
  });

  function mount(): void {
    if (disposed || payload === null) return;
    handle?.unmount();
    const container = el('div', { 'data-payment-element-mount': '' });
    mountPoint.replaceChildren(container);
    handle = attachPaymentElement(continuation, binding, {
      container, payload,
      onView(view) {
        const anchor = paymentElementAnchors[view];
        status.setAttribute(storefrontAnchor.attribute.state, anchor);
        status.textContent = checkoutStateCopy[anchor][context.locale];
        mountPoint.hidden = view === 'load_failed' || view === 'unavailable';
        remount.hidden = view !== 'load_failed';
      },
      onSubmitted() {
        if (typeof orderRef === 'string') returned.record(orderRef, attemptRef);
        awaitAuthority();
      },
      classifyFailure() {
        status.textContent = context.t('refusal');
      },
    });
  }
  function awaitAuthority() {
    payload = null;
    remount.hidden = true;
    status.removeAttribute(storefrontAnchor.attribute.state);
    status.textContent = checkoutStateCopy.awaiting_authority[context.locale];
    effects.awaiting();
    reread.start();
  }
  if (payload === null) awaitAuthority();
  else mount();
  return () => {
    disposed = true;
    payload = null;
    reread.dispose();
    handle?.unmount();
  };
}
