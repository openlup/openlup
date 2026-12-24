/**
 * The starter's headless checkout and payment-status flow: review, assent, order placement and resume, completion
 * reads, payment commands and card return. Views supply buyer input and render the snapshot; the flow chooses every
 * request, key and credential. It holds no DOM or framework types. The native host still admits every command.
 */
import {
  createPurchaseContinuation, storefrontAnchor, type PurchaseContinuationSnapshot, type StatusReading,
} from '@openlup/platform/storefront';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing/contracts';
import type { ActionInput, ActionResult, Operation } from './api.ts';
import type { Locale, StoreConfig } from './config.ts';
import { checkoutContinuationCopy, operationLimits } from './limits.ts';
import { isRecord, type Cart, type CheckoutSelection, type OfferQuote } from './offer.ts';
import { selectionMode } from './cart-draft.ts';
import { buyerExplanation, createCheckoutReview } from './checkout-review.ts';
import { MAX_DISCLOSURE_BYTES, type RoscaDisclosure } from './rosca-disclosure.ts';
import {
  CheckoutAnswerUncertain, CheckoutStorageUnavailable, canRecreateCheckout, cardReturnMemory, checkoutRecordKey,
  classifyCheckoutAnswer, createCheckoutBindings, storageAvailable, type CheckoutAct, type CheckoutPayload,
  type CheckoutRequest, type CheckoutStorage,
} from './storefront-bindings.ts';
import { visiblePurchase, type CheckoutCredentialStore, type PurchaseCredential } from './checkout-credentials.ts';
import { browserIdentifierUnavailable, uncertainAction } from './transport.ts';
import {
  createStatusReread, pendingAttemptReadBudgetMs, pendingAttemptRereadGapMs, pendingAttemptRereadLimit,
  type StatusReading as RereadAnswer, type StatusReadKind, type StatusReread, type StatusRereadBudget,
  type StatusRereadEvents, type StatusRereadTimers,
} from './status-reread.ts';

export type { PurchaseCredential } from './checkout-credentials.ts';
/** The attribute a view puts on each sandbox outcome control. */
export { sandboxOutcomeAttribute } from './storefront-bindings.ts';
export type CheckoutContinuationText = keyof typeof checkoutContinuationCopy;
export type StateAnchor = (typeof storefrontAnchor.state)[keyof typeof storefrontAnchor.state];
export type ActionAnchor = (typeof storefrontAnchor.action)[keyof typeof storefrontAnchor.action];
export type CheckoutStatus = PurchaseContinuationSnapshot['status'];
export type PaymentMethodKey = 'primary' | 'secondary';
export type SimulatedOutcome = 'captured' | 'refused' | 'expired' | 'indeterminate';
export const paymentMethodKeys: readonly PaymentMethodKey[] = Object.freeze(['primary', 'secondary']);
export const simulatedOutcomes: readonly SimulatedOutcome[] = Object.freeze(['captured', 'refused', 'expired', 'indeterminate']);

// ---------------------------------------------------------------------------------------------------------------
// State tables. Moved from the managed pages, which re-export them.
// ---------------------------------------------------------------------------------------------------------------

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

/** Pre-checkout state anchors rendered by quote and selection surfaces. */
export const quoteStateAnchors = Object.freeze({
  quote_ready: storefrontAnchor.state.quote_ready,
  quote_expired: storefrontAnchor.state.quote_expired,
  quote_price_changed: storefrontAnchor.state.quote_price_changed,
  quote_unavailable: storefrontAnchor.state.quote_unavailable,
  consent_required: storefrontAnchor.state.consent_required,
  sign_in_required: storefrontAnchor.state.sign_in_required,
  selection_empty: storefrontAnchor.state.selection_empty,
  selection_unsellable: storefrontAnchor.state.selection_unsellable,
  mode_switch_conflict: storefrontAnchor.state.mode_switch_conflict,
} as const satisfies Record<string, StateAnchor>);

/** A status this version does not know reads as `unknown`. */
export const knownStatus = (status: string): CheckoutStatus =>
  Object.hasOwn(checkoutStateAnchors, status) ? status as CheckoutStatus : 'unknown';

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
  return named(paidStatuses.includes(value.status) ? 'starter_checkout_paid' : 'starter_checkout_not_payable');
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

export interface OrderAmount { readonly amountMinor: number; readonly currency: string }

/** A safe nonnegative minor-unit integer in a three-letter uppercase currency, or `null`. */
export function orderAmount(value: unknown): OrderAmount | null {
  if (!isRecord(value) || typeof value.amountMinor !== 'number' || !Number.isSafeInteger(value.amountMinor) || value.amountMinor < 0
    || typeof value.currency !== 'string' || !/^[A-Z]{3}$/u.test(value.currency)) return null;
  return { amountMinor: value.amountMinor, currency: value.currency };
}

export function cardOrderTotal(order: Record<string, unknown>): OrderAmount | null {
  return orderAmount(order.total);
}

/** The order's frozen total and, only beside a usable total in the same currency, its frozen tax. */
export function frozenOrderAmounts(order: Record<string, unknown>): { total?: OrderAmount; tax?: OrderAmount } {
  const total = cardOrderTotal(order);
  if (!total) return {};
  const tax = orderAmount(order.tax);
  return { total, ...(tax?.currency === total.currency ? { tax } : {}) };
}

/** Per-order confirmation of a sent buyer link, kept for the document; it never suppresses the send-again control. */
export function createBuyerLinkConfirmation() {
  const sentOrders = new Set<string>();
  return { wasSent: (orderRef: string) => sentOrders.has(orderRef), markSent: (orderRef: string) => { sentOrders.add(orderRef); } };
}
const buyerLinkConfirmation = createBuyerLinkConfirmation();

const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Native order references compare as UUIDs, ignoring case; fixture digests compare exactly. */
export function sameOrderRef(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  return uuidShape.test(left) && uuidShape.test(right) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function matchesLatestOrderRef(candidate: unknown, latest: string): boolean {
  return sameOrderRef(candidate, latest) || (typeof candidate === 'string' && candidate.startsWith('order_') && sameOrderRef(candidate.slice(6), latest));
}

/**
 * The authorized lineage of a recovery success. A value that names no order and no terminal status (the fixture's
 * `{ recoverable: false }`) has none and falls through. Any other value must name its original and latest orders; a
 * pinned origin must be the original; a recreated execution, `order`, and `paidOrder` must match the latest order
 * (accepting `'order_' + latest` on `orderRef` to match PostgreSQL recovery snapshots).
 */
export function recoveryLineage(value: Record<string, unknown>, pinnedOrigin: string | undefined):
  { kind: 'none' } | { kind: 'valid'; original: string; latest: string } | { kind: 'invalid' } {
  const bearing = value.terminalStatus !== undefined || value.recoverable === true || 'latestOrderRef' in value
    || 'originalOrderRef' in value || 'recreatedExecution' in value;
  if (!bearing) return { kind: 'none' };
  const { originalOrderRef: original, latestOrderRef: latest } = value;
  if (typeof original !== 'string' || typeof latest !== 'string') return { kind: 'invalid' };
  if (pinnedOrigin !== undefined && !sameOrderRef(original, pinnedOrigin)) return { kind: 'invalid' };
  if (value.recreatedExecution !== undefined
    && (!isRecord(value.recreatedExecution) || !sameOrderRef(value.recreatedExecution.latestOrderRef, latest))) return { kind: 'invalid' };
  for (const snapshot of [value.order, value.paidOrder]) {
    if (snapshot === undefined) continue;
    if (!isRecord(snapshot)
      || (snapshot.orderId !== undefined && !sameOrderRef(snapshot.orderId, latest))
      || (snapshot.orderRef !== undefined && !matchesLatestOrderRef(snapshot.orderRef, latest))) return { kind: 'invalid' };
  }
  return { kind: 'valid', original, latest };
}

/**
 * The provider address an answer names for the buyer's next payment step: an absolute `https:` or `http:` address from a
 * `redirect` action, or null.
 */
export function providerDestination(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.action) || value.action.kind !== 'redirect' || typeof value.action.url !== 'string') return null;
  let url: URL;
  try { url = new URL(value.action.url); } catch { return null; }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
}

/**
 * Whether a recovery payment's answer continues the inspected lineage: it names the inspected original order and a
 * latest order that is neither the original nor the inspected latest order, because recreation starts a new order.
 */
export function continuesRecovery(answer: unknown, inspected: ReturnType<typeof recoveryLineage>, inspectedLatest: unknown): boolean {
  if (inspected.kind !== 'valid' || !isRecord(answer)) return false;
  const lineage = recoveryLineage(answer, inspected.original);
  return lineage.kind === 'valid' && !sameOrderRef(lineage.latest, lineage.original) && !sameOrderRef(lineage.latest, inspectedLatest);
}

/** A `checkout.payment` success must name the requested order; `{ methodKey: null }` carries no attempt facts. */
export function paymentReplyMatches(answer: ActionResult, orderRef: unknown): boolean {
  if (!answer.ok || !isRecord(answer.value)) return true;
  const value = answer.value;
  if ('orderRef' in value) return sameOrderRef(value.orderRef, orderRef);
  return typeof value.attemptRef !== 'string';
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot types.
// ---------------------------------------------------------------------------------------------------------------

/** The safe summary of an order: no credential and no provider payload. */
export interface SafeOrder {
  readonly orderRef?: string;
  readonly status?: string;
  readonly total?: OrderAmount;
  readonly tax?: OrderAmount;
  readonly mode?: string;
  readonly cadenceDays?: number;
  readonly activationPending?: true;
}

export function safeOrder(value: Record<string, unknown>): SafeOrder {
  const source = isRecord(value.order) ? value.order : value;
  const orderRef = typeof value.orderRef === 'string' ? value.orderRef
    : typeof value.latestOrderRef === 'string' ? value.latestOrderRef
    : typeof source.orderRef === 'string' ? source.orderRef
    : undefined;
  return {
    ...(orderRef !== undefined ? { orderRef } : {}),
    ...(typeof source.status === 'string' ? { status: source.status } : {}),
    ...frozenOrderAmounts(source),
    ...(typeof source.mode === 'string' ? { mode: source.mode } : {}),
    ...(typeof source.cadenceDays === 'number' ? { cadenceDays: source.cadenceDays } : {}),
    ...(source.activationPending === true ? { activationPending: true as const } : {}),
  };
}

/** The lines an order answer shows: its code, managed or owned text, and the safe order. */
export interface AnswerLines {
  readonly code?: string;
  readonly text?: CheckoutContinuationText;
  readonly copy?: 'recoveryPaid' | 'recoveryCancelled';
  readonly uncertain?: true;
  readonly order?: SafeOrder;
}

export type Issues = Extract<ActionResult, { ok: false }>['issues'];

/** The output under a form: nothing, loading, a refusal, an order answer or the answer's visible fields. */
export type FormOutput =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'refusal'; readonly code: string; readonly text?: CheckoutContinuationText; readonly explanation?: string; readonly issues?: Issues }
  | { readonly kind: 'answer'; readonly lines: AnswerLines; readonly issues?: Issues }
  /** Nothing was sent because tab storage refused a write: a refusal heading with the managed code and its text. */
  | { readonly kind: 'storage_refused'; readonly code: 'starter_checkout_storage_unavailable'; readonly text: 'starter_checkout_storage_unavailable' }
  | { readonly kind: 'result'; readonly details: unknown; readonly issues?: Issues };

export type PanelStatus =
  | { readonly kind: 'none' | 'loading' | 'different_started' | 'cancelled' }
  | { readonly kind: 'answer'; readonly lines: AnswerLines; readonly withLink: boolean };

/**
 * A mountable card. `recordReturn` is passed directly to `attachPaymentElement`; it is bound to this mount, so a
 * duplicate, replaced or disposed callback answers `accepted: false` and schedules nothing.
 */
export interface CardView {
  readonly id: number;
  readonly orderRef?: string;
  readonly attemptRef?: string;
  /** The verified frozen total, or `null`: `starter_card_total_unverified`. */
  readonly amount: OrderAmount | null;
  readonly tax?: OrderAmount;
  /** Opaque, in memory only, and dropped once a return was recorded. */
  readonly payload: string | null;
  readonly recordReturn: () => { readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<unknown> };
}

export type LinksContent =
  | { readonly kind: 'none' | 'link' }
  | { readonly kind: 'card'; readonly card: CardView }
  | { readonly kind: 'answer'; readonly lines: AnswerLines };

export interface PaymentActionOutput { readonly busy: boolean; readonly output: FormOutput }

export type PaymentAction =
  | { readonly id: string; readonly kind: 'retry_card' | 'recreate'; readonly anchor?: ActionAnchor; readonly state: PaymentActionOutput }
  | { readonly id: string; readonly kind: 'pay' | 'retry_token' | 'retry_inline'; readonly methods: readonly PaymentMethodKey[];
    readonly anchor?: ActionAnchor; readonly state: PaymentActionOutput }
  | { readonly id: string; readonly kind: 'retry_inline_unavailable'; readonly code: string }
  | { readonly id: string; readonly kind: 'simulate'; readonly outcomes: readonly SimulatedOutcome[];
    readonly states: Readonly<Record<SimulatedOutcome, PaymentActionOutput>> }
  | { readonly id: string; readonly kind: 'buyer_link'; readonly sent: boolean; readonly status: 'none' | 'sent' | 'failed'; readonly busy: boolean };

export interface SafeAttempt { readonly orderRef?: unknown; readonly attemptRef: string; readonly state: unknown; readonly guidance: boolean }

/**
 * The payment state. `details` is the order answer the managed page already shows, never a credential added by the
 * flow. Each variant names the state anchor of its status line, or `null`.
 */
export type PaymentSnapshot =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly anchor: null }
  | { readonly kind: 'card'; readonly anchor: StateAnchor | null; readonly view: 'card'; readonly card: CardView }
  | { readonly kind: 'awaiting_authority'; readonly anchor: StateAnchor; readonly view: 'card'; readonly card: CardView }
  | { readonly kind: 'awaiting_authority'; readonly anchor: StateAnchor; readonly view: 'simulator'; readonly code: string; readonly order: SafeOrder }
  | { readonly kind: 'awaiting_payment'; readonly anchor: StateAnchor | null; readonly view: 'form' | 'redirect' | 'recreate' | 'link';
    readonly order?: SafeOrder; readonly details?: unknown; readonly guidance: boolean; readonly actions: readonly PaymentAction[];
    /** For a `redirect` view: the provider address the host named for this order, which the view links with `continue_payment`. */
    readonly destination?: string }
  | { readonly kind: 'attempt'; readonly anchor: StateAnchor | null; readonly view: 'customer' | 'attempt' | 'recreated' | 'confirming';
    readonly attempt: SafeAttempt; readonly order?: SafeOrder; readonly details: unknown; readonly actions: readonly PaymentAction[] }
  | { readonly kind: 'paid' | 'paid_pending_activation'; readonly anchor: StateAnchor; readonly copy: boolean; readonly details: unknown; readonly order?: SafeOrder }
  | { readonly kind: 'closed'; readonly anchor: null; readonly copy: 'recoveryCancelled' | 'recoveryChanged' | 'recoveryExpired' | 'recoveryUnavailable';
    readonly details: unknown; readonly next: 'builder' | 'cart' | null; readonly order?: SafeOrder }
  | { readonly kind: 'refused'; readonly anchor: null; readonly copy: 'recoveryCancelled' | 'recoveryChanged' | 'recoveryExpired' | 'recoveryUnavailable';
    readonly code?: string; readonly details?: unknown; readonly next: 'sign_in' | 'builder' | null };

export type ReviewKind = 'idle' | 'loading' | 'estimate' | 'ready' | 'refresh_required' | 'unavailable';

export interface ReviewSnapshot {
  readonly kind: ReviewKind;
  /** Increases with every presented review; assent applies to that revision. */
  readonly revision: number;
  /** The display quote of `estimate` and `ready`. */
  readonly quote?: OfferQuote & Record<string, unknown>;
  /** The safe refusal code of `unavailable`. */
  readonly code?: string;
  /** What the buyer can correct about `unavailable`, in the page's language. */
  readonly explanation?: string;
  /** The disclosure rendered and sent, or `null`. */
  readonly disclosure: RoscaDisclosure | null;
  readonly presented: boolean;
  readonly consent: boolean;
  readonly canPlaceOrder: boolean;
  /** Increases with each render of the review; `notice` renders append the refresh notice to the shown review. */
  readonly render: number;
  readonly notice: boolean;
  /** Increases whenever assent was withdrawn; the view clears its consent control. */
  readonly clears: number;
  /** A display-only estimate: no create and no consent control. */
  readonly previewOnly: boolean;
}

export interface CheckoutEntryView {
  /** No tab storage: the purchase lives in this page's memory, or the stored record could not be read. */
  readonly storageNotice: 'none' | 'starter_storage_unavailable' | 'starter_checkout_storage_unreadable';
  readonly panel: {
    readonly shown: boolean; readonly status: PanelStatus;
    /** Increases each time the panel takes focus. */
    readonly focus: number;
  };
  readonly links: { readonly hidden: boolean; readonly content: LinksContent };
  readonly output: FormOutput;
  readonly stateAnchor: StateAnchor | null;
  /** Place order takes no command. A stale review (`refresh_required`) leaves it enabled: placing reads a fresh review. */
  readonly submitDisabled: boolean;
  /** Hide the current form, quote and renewal disclosure while showing the earlier order's card or result. */
  readonly resumedPayment: boolean;
  readonly formBusy: boolean;
  /** The continuation controls take no command while the controller is busy. */
  readonly controlsBusy: boolean;
}

export interface CheckoutFlowSnapshot {
  readonly entry: 'checkout' | 'completion';
  readonly busy: boolean;
  readonly status: CheckoutStatus;
  readonly continuation: { readonly choices: 'none' | 'resume' | 'both'; readonly separate: boolean | 'check' };
  readonly refusal?: { readonly code: string; readonly text?: CheckoutContinuationText };
  readonly review: ReviewSnapshot;
  readonly payment: PaymentSnapshot;
  /** Increases whenever the payment view is replaced; action results update the same view. */
  readonly paymentView: number;
  /** The managed checkout's presentation of the entry; absent on completion. */
  readonly checkout?: CheckoutEntryView;
}

export interface ReviewBuyer {
  promoCode?: string;
  firstName: string; lastName: string; email: string; phone: string; line1: string; line2?: string; city: string;
  subdivisionCode?: string; postalCode: string;
}
export interface ReviewInput { cart: CheckoutSelection; buyer: ReviewBuyer }

export type PerformPaymentAction =
  | { id: string; kind: 'retry_card' | 'recreate' | 'buyer_link' }
  | { id: string; kind: 'pay' | 'retry_token' | 'retry_inline'; methodKey: PaymentMethodKey }
  | { id: string; kind: 'simulate'; outcome: SimulatedOutcome };

export interface CheckoutFlowOptions {
  config: StoreConfig;
  locale: Locale;
  /** The formatter the disclosure renders amounts with. */
  money(amountMinor: number): string;
  /** The account path where a subscription is cancelled, named in the disclosure. */
  cancelPath: string;
  /** Null mode allows the original order and its verified card, without a new review or purchase. */
  entry: { kind: 'checkout'; mode: Cart['mode'] | null } | { kind: 'completion'; credential?: PurchaseCredential };
  /** The bound action transport: `act`. */
  transport: CheckoutAct;
  /** The document's credential store. */
  credentials: CheckoutCredentialStore;
  /** Tab storage for the continuation record; it may throw. */
  tabStorage(): CheckoutStorage;
  /** A version 4 UUID, or undefined when secure entropy is unavailable. */
  nextId(): string | undefined;
  timers: StatusRereadTimers;
  events: StatusRereadEvents;
  embeddedBrowser: boolean;
  /** Whether the view offers the sandbox outcome controls. The host still admits each one. */
  sandboxPayments: boolean;
  /**
   * `answer`: the owned client's gate. The controls also show when the host's answer marks the payment sandbox-eligible,
   * and a recovery's replacement shows them only then. Without it `sandboxPayments` alone decides, as on the managed pages.
   */
  sandboxEligibility?: 'answer';
  /** The quote predicate of the review. */
  isQuote(value: unknown): value is OfferQuote & Record<string, unknown>;
  /** A one-time checkout reads its quote again right before create, as a subscription does. */
  revalidateOneTime?: boolean;
  /** The view's live consent control; without it the flow keeps the assent `setConsent` recorded. */
  readConsent?(): boolean;
  /**
   * The order placed from this tab reads as paid: `cart` is the one it was placed from. A view that keeps a cart
   * empties it here only if it still holds that selection.
   */
  onPaid?(cart: CheckoutSelection): void;
}

export interface CheckoutFlow {
  getSnapshot(): CheckoutFlowSnapshot;
  subscribe(listener: () => void): () => void;
  begin(): void;
  dispose(): void;
  /**
   * Records the buyer's input; `refresh: false` records it without reading the quote again. `complete: false` says that
   * the form cannot be ordered yet: a tax calculated for another address then leaves the total, without a quote read.
   */
  updateReview(input: ReviewInput, options?: { refresh?: boolean; complete?: boolean }): Promise<void>;
  placeOrder(): Promise<void>;
  resume(): Promise<void>;
  startOver(): Promise<void>;
  startDifferent(): Promise<void>;
  /** Starts the purchase again after a storage notice, with the same finality rule as starting over. */
  resetCheckout(): void;
  checkStatus(): Promise<void>;
  performPaymentAction(input: PerformPaymentAction): Promise<void>;
  /** Forgets an action form's command key, so its next send is a new command. */
  forgetPaymentAction(input: { id: string; outcome?: SimulatedOutcome }): void;
  /** Records a buyer edit of an action form: the answer to a send that started before it applies nothing. */
  editPaymentAction(input: { id: string; outcome?: SimulatedOutcome }): void;
  markReviewPresented(revision: number): void;
  setConsent(revision: number, checked: boolean): void;
}

const none = Object.freeze({ kind: 'none' }) as FormOutput & { kind: 'none' };
const loadingOutput = Object.freeze({ kind: 'loading' }) as FormOutput;
const idleAction: PaymentActionOutput = Object.freeze({ busy: false, output: none });

type Controller = ReturnType<typeof createPurchaseContinuation<CheckoutPayload, CheckoutRequest, ActionResult>>;

/** The one flow of a mounted checkout or payment-status surface. */
export function createCheckoutFlow(options: CheckoutFlowOptions): CheckoutFlow {
  const { config } = options;
  const configuration = config.id;
  const listeners = new Set<() => void>();
  let disposed = false;
  let begun = false;
  const disposers: Array<() => void> = [];
  const actWithNewKey = async (operation: Operation, input: ActionInput, timeoutMs?: number): Promise<ActionResult> => {
    const key = options.nextId();
    return key === undefined ? { ok: false, code: browserIdentifierUnavailable }
      : timeoutMs === undefined ? observed(operation, input, key) : observed(operation, input, key, timeoutMs);
  };
  // The cart an order was placed from, kept in the tab. It is recorded only from the answer to the request that carried
  // it, so no order can ever be tied to a cart it was not placed from. Without that answer the cart simply stays.
  const orderedCartName = `neutral-store:ordered-cart:v1:${configuration}`;
  function rememberOrderedCart(body: ActionInput, answer: ActionResult) {
    const { cart } = body as { cart?: CheckoutSelection };
    const value = answer.ok && isRecord(answer.value) ? answer.value : null;
    if (!cart || typeof value?.orderRef !== 'string') return;
    try { options.tabStorage().setItem(orderedCartName, JSON.stringify({ orderRef: value.orderRef, cart })); }
    catch { /* The cart stays. */ }
    releaseOrderedCart(answer);
  }
  /** Releases the recorded cart when an answer reads its order as paid. */
  function releaseOrderedCart(answer: ActionResult) {
    const value = answer.ok && isRecord(answer.value) ? answer.value : null;
    if (!value || ![value.status, value.terminalStatus].some(status => paidStatuses.includes(status))) return;
    try {
      const storage = options.tabStorage();
      const stored: unknown = JSON.parse(storage.getItem(orderedCartName) ?? 'null');
      if (!isRecord(stored) || !isRecord(stored.cart)
        || !(sameOrderRef(stored.orderRef, value.orderRef) || sameOrderRef(stored.orderRef, value.originalOrderRef))) return;
      storage.removeItem(orderedCartName);
      options.onPaid?.(stored.cart as unknown as CheckoutSelection);
    } catch { /* Damaged or unavailable tab storage never empties a cart. */ }
  }
  // Set while a resume choice runs: it can read the order through `checkout.read` too.
  let choosing = false;
  const observed: CheckoutAct = async (...args) => {
    const answer = await options.transport(...args);
    // A resume or start-over choice that reads the order paid offers another purchase on the same page: keep its cart.
    if (!disposed && !choosing && args[0] !== 'checkout.continuation') releaseOrderedCart(answer);
    return answer;
  };
  const bindingsOver = (storage: CheckoutStorage, onContinuationAnswer?: (answer: ActionResult, reading: StatusReading | null) => void) =>
    createCheckoutBindings({
      configuration, storage, act: observed, onCreated: rememberOrderedCart, now: () => options.timers.now(), nextId: () => options.nextId(),
      token: () => options.credentials.current(configuration)?.token ?? null, locale: () => options.locale,
      ...(onContinuationAnswer ? { onContinuationAnswer } : {}),
    });
  const tabStorage = (): CheckoutStorage | null => { try { return rememberedTabStorage(options.tabStorage()); } catch { return null; } };
  const cardStorage: CheckoutStorage = {
    getItem: key => options.tabStorage().getItem(key),
    setItem: (key, value) => options.tabStorage().setItem(key, value),
    removeItem: key => options.tabStorage().removeItem(key),
  };

  let snapshot: CheckoutFlowSnapshot;
  const publish = () => {
    if (disposed) return;
    snapshot = build();
    for (const listener of [...listeners]) listener();
  };

  // -------------------------------------------------------------------------------------------------------------
  // Card return: one mount of the provider element, its return and its authoritative re-read.
  // -------------------------------------------------------------------------------------------------------------
  let cardIds = 0;
  interface CardMount { view: CardView; start(): void; dispose(): void }
  function startCard(order: Record<string, unknown>, handoff: EmbeddedHandoff,
    controller: Pick<Controller, 'recordReturn' | 'getSnapshot'>, effects: {
      update(card: CardView): void;
      answer(answer: ActionResult): void;
      terminal(value: Record<string, unknown>, paid: boolean): void;
    }): CardMount {
    const id = ++cardIds;
    const total = cardOrderTotal(order);
    const orderRef = order.orderRef;
    const attemptRef = handoff.attemptRef ?? 'card';
    const returned = cardReturnMemory(cardStorage, configuration);
    let payload: string | null = typeof orderRef === 'string' && returned.has(orderRef, attemptRef) ? null : handoff.payload;
    const token = typeof order.token === 'string' ? order.token : undefined;
    const attemptKey = JSON.stringify([orderRef, handoff.attemptRef ?? 'card']);
    let ended = false;
    let submitted = false;
    const view = (): CardView => ({
      id, ...(typeof orderRef === 'string' ? { orderRef } : {}), ...(handoff.attemptRef ? { attemptRef: handoff.attemptRef } : {}),
      amount: total, ...(total ? frozenOrderAmounts(order) : {}), payload, recordReturn,
    });
    /**
     * The provider's return for this mount: recorded once, then one authoritative re-read. A duplicate, or a callback of
     * a replaced or disposed mount, records nothing and schedules nothing.
     */
    function recordReturn() {
      if (ended || disposed || submitted || payload === null) return { accepted: false, snapshot: controller.getSnapshot() };
      submitted = true;
      const result = controller.recordReturn();
      if (typeof orderRef === 'string') returned.record(orderRef, attemptRef);
      awaitAuthority();
      return result;
    }
    const reread = createStatusReread({
      read: async ({ budget }) => {
        if (ended || disposed || !budget.current()) return noAnswer;
        const timeoutMs = budget.remaining();
        if (timeoutMs === null) return noAnswer;
        const answer = await actWithNewKey('checkout.read', { orderRef: orderRef as string, ...(token ? { token } : {}) }, timeoutMs);
        if (ended || disposed || !budget.current()) return noAnswer;
        if (!answer.ok) return noHostAnswer.has(answer.code) ? noAnswer : refusedAnswer;
        const value = isRecord(answer.value) ? answer.value : null;
        if (!value || value.orderRef !== orderRef) return noAnswer;
        effects.answer(answer);
        const paid = paidStatuses.includes(value.status);
        if (paid || value.status === 'cancelled' || value.status === 'expired' || value.status === 'refunded') {
          ended = true;
          reread.dispose();
          effects.terminal(value, paid);
          return finalAnswer;
        }
        return { kind: 'pending', attempt: attemptKey };
      },
      gapMs: 250,
      budgetMs: pendingAttemptReadBudgetMs,
      limit: pendingAttemptRereadLimit,
      timers: options.timers,
      events: options.events,
    });
    function awaitAuthority() {
      payload = null;
      mount.view = view();
      effects.update(mount.view);
      reread.start();
    }
    const mount: CardMount = {
      view: view(),
      // A return recorded earlier in this tab goes straight to the authoritative read.
      start() { if (total && payload === null && !ended) awaitAuthority(); },
      dispose() { ended = true; payload = null; reread.dispose(); },
    };
    if (!total) reread.dispose();
    return mount;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Review.
  // -------------------------------------------------------------------------------------------------------------
  const checkoutEntry = options.entry.kind === 'checkout' ? options.entry : null;
  let reviewInput: ReviewInput | null = null;
  let formGeneration = 0;
  let reviewView: Omit<ReviewSnapshot, 'presented' | 'consent' | 'canPlaceOrder' | 'clears' | 'disclosure'> = {
    kind: 'idle', revision: 0, render: 0, notice: false, previewOnly: false,
  };
  let reviewDisclosure: RoscaDisclosure | null = null;
  let reviewState = { quoteRendered: false, consentChecked: false, disclosure: null as RoscaDisclosure | null };
  let clears = 0;
  let recordedConsent = false;
  let presentedRevision: number | undefined;
  // Only a checkout reads the market and purchase settings; a payment-status page needs the configuration id alone.
  const regionField = () => config.market.country === 'US' || config.purchase.taxBasis === 'tax_exclusive';
  const baseInput = (cart: CheckoutSelection, code?: string) => ({ cart, configuration, country: config.market.country,
    ...(code?.trim() ? { promoCodes: [code.trim()] } : {}),
    termsRevision: config.legal.revision, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY });
  /** The review's form values: the buyer's details in field order with the base fields; the review normalizes them. */
  const reviewValues = (): ActionInput => {
    const input = reviewInput;
    if (!input) return {};
    const { buyer } = input;
    return { firstName: buyer.firstName, lastName: buyer.lastName, email: buyer.email, phone: buyer.phone, line1: buyer.line1,
      line2: buyer.line2 ?? '', city: buyer.city, ...(regionField() ? { subdivisionCode: buyer.subdivisionCode ?? '' } : {}),
      postalCode: buyer.postalCode, ...baseInput(input.cart, buyer.promoCode) } as unknown as ActionInput;
  };
  const currentMode = () => reviewInput ? selectionMode(reviewInput.cart) : checkoutEntry?.mode;
  // While this buyer's own order is open it may hold the last units, so the page names no shortage.
  const shownQuote = (quote: OfferQuote & Record<string, unknown>) => {
    if (!quote.stock || !instance?.checkout.pending()) return quote;
    const { stock: _held, ...rest } = quote;
    return rest as typeof quote;
  };
  const review = checkoutEntry?.mode ? createCheckoutReview({
    currency: config.market.currency,
    bindCheckoutScope: true,
    revalidateOneTime: Boolean(options.revalidateOneTime),
    requireDisclosure: true,
    disclosure: { locale: options.locale, legalRevision: config.legal.revision, money: options.money, cancelPath: options.cancelPath },
    validate: input => actWithNewKey('offer.validate', input),
    isQuote: options.isQuote,
    isActive: () => !disposed,
    readConsent: () => options.readConsent?.() ?? recordedConsent,
    onClear() {
      presentedRevision = undefined;
      recordedConsent = false;
      clears += 1;
      reviewDisclosure = null;
      publish();
    },
    onWithdraw() {
      recordedConsent = false;
      clears += 1;
      publish();
    },
    onStateChange(state) {
      reviewState = { ...state };
      onReviewState();
      publish();
    },
    render(view) {
      const render = reviewView.render + 1;
      switch (view.kind) {
        case 'loading': reviewView = { kind: 'loading', revision: reviewView.revision, render, notice: false, previewOnly: reviewView.previewOnly }; break;
        case 'refresh': reviewView = { kind: 'refresh_required', revision: reviewView.revision, render, notice: false, previewOnly: reviewView.previewOnly }; break;
        case 'refresh_notice': reviewView = { ...reviewView, render, notice: true }; break;
        case 'unavailable': reviewView = { kind: 'unavailable', revision: reviewView.revision, render, notice: false, previewOnly: false,
          ...(view.code === undefined ? {} : { code: view.code }), ...(view.explanation && { explanation: view.explanation }) }; break;
        case 'estimate': reviewView = { kind: 'estimate', revision: reviewView.revision, render, notice: false, previewOnly: true,
          quote: shownQuote(view.quote as OfferQuote & Record<string, unknown>) }; break;
        case 'ready':
          reviewView = { kind: 'ready', revision: view.revision, render, notice: false, previewOnly: false, quote: shownQuote(view.quote) };
          reviewDisclosure = view.disclosure;
          presentedRevision = view.revision;
          break;
      }
      publish();
    },
  }) : null;
  const addressOf = ({ buyer }: ReviewInput) => JSON.stringify([buyer.line1, buyer.line2 ?? '', buyer.city, buyer.subdivisionCode ?? '', buyer.postalCode].map(part => part.trim()));
  let taxedAddress: string | undefined;
  let incomplete = false;
  /** An incomplete form asks for no quote, so the tax of an earlier address must not stay in its total. */
  function withdrawTax(): void {
    const { kind, quote, revision, render } = reviewView;
    if (disposed || !incomplete || !reviewInput || addressOf(reviewInput) === taxedAddress
      || kind !== 'ready' || quote?.taxIncluded !== false || quote.taxMinor === undefined) return;
    const { taxMinor, ...rest } = quote;
    review?.reset();
    reviewView = { kind: 'estimate', revision, render: render + 1, notice: false, previewOnly: true, quote: { ...rest, totalMinor: quote.totalMinor - taxMinor } };
    publish();
  }
  const consentReady = () => checkoutEntry?.mode === 'one_time' || (reviewState.quoteRendered && reviewState.consentChecked
    && reviewState.disclosure !== null && reviewState.disclosure.byteLength >= 1 && reviewState.disclosure.byteLength <= MAX_DISCLOSURE_BYTES);
  let onReviewState = () => {};

  // -------------------------------------------------------------------------------------------------------------
  // Checkout entry: review, create, continuation and card payment.
  // -------------------------------------------------------------------------------------------------------------
  interface Instance {
    storage: CheckoutStorage;
    checkout: ReturnType<typeof bindingsOver>;
    controller: Controller;
    unsubscribe(): void;
    createKey?: string;
    answer: { answer: ActionResult; reading: StatusReading | null } | null;
    read: ActionResult | null;
  }
  let instance: Instance | undefined;
  let storageNotice: CheckoutEntryView['storageNotice'] = 'none';
  let panel = { shown: false, choices: 'none' as ContinuationView['choices'], different: false as ContinuationView['different'],
    status: { kind: 'none' } as PanelStatus, focus: 0 };
  let links: CheckoutEntryView['links'] = { hidden: checkoutEntry?.mode === 'subscription', content: { kind: 'none' } };
  let output: FormOutput = none;
  let stateAnchor: StateAnchor | null = null;
  let submitDisabled = false;
  let formBusy = false;
  let activeCard: CardMount | null = null;
  // A resumed card and its final answer belong to the earlier order, independent of the current form.
  let resumedPayment = false;
  let uncertain: { input: string; prepared: ActionInput; key: string | undefined } | undefined;
  let createView: (() => FormOutput | null | undefined) | null = null;
  let tab: CheckoutStorage | null = null;
  let unknownStorage = false;
  let differentMode: ContinuationView['different'] = false;
  let differentKey: string | undefined;
  const name = checkoutRecordKey(configuration);
  const stateName = orderStateName(configuration);
  const current = (): Instance => instance!;
  const continuationKey = () => current().checkout.bindings.storage.read()?.continuationId;
  const live = (own: Instance) => own === instance && !disposed;
  const knownState = (storage: CheckoutStorage) => knownOrderState(storage, configuration);
  const noteState = (storage: CheckoutStorage, answer: ActionResult | null) => { rememberOrderState(storage, configuration, answer); };
  const tokenKnown = (orderRef: unknown) => typeof orderRef === 'string' && options.credentials.current(configuration)?.orderRef === orderRef
    && typeof options.credentials.current(configuration)?.token === 'string';

  function mount(storage: CheckoutStorage): void {
    instance?.unsubscribe();
    const own = { storage, answer: null, read: null } as unknown as Instance;
    own.checkout = bindingsOver(storage, (answer, reading) => { own.answer = { answer, reading }; });
    const { transport } = own.checkout.bindings;
    own.controller = createPurchaseContinuation({ ...own.checkout.bindings, transport: { ...transport,
      submit: (request, submitOptions) => { own.createKey = request.key; return transport.submit(request, submitOptions); },
      read: async purchase => { own.read = null; const answer = await transport.read(purchase); own.read = answer; return answer; } } });
    own.unsubscribe = own.controller.subscribe(() => { if (own === instance) reflect(); });
    instance = own;
    void own.controller.begin();
    reflect();
  }

  function noticeStorage(): void {
    storageNotice = unknownStorage ? 'starter_checkout_storage_unreadable' : 'starter_storage_unavailable';
  }

  /** Tab storage failed after load: the purchase moves to page memory under the same key, when the record can still be read. */
  function toMemory(): boolean {
    if (!tab) return false;
    let seed: string | null, state: string | null = null;
    try { seed = tab.getItem(name); } catch {
      unknownStorage = true;
      noticeStorage();
      return false;
    }
    try { state = tab.getItem(stateName); } catch { state = null; }
    tab = null;
    const memory = memoryStorage(name, seed);
    if (state !== null) memory.setItem(stateName, state);
    mount(memory);
    noticeStorage();
    return true;
  }

  /** Whether the stored record had recorded an order, read before a command that may clear it. */
  function ordered(storage: CheckoutStorage): boolean {
    try {
      const record: unknown = JSON.parse(storage.getItem(name) ?? 'null');
      return isRecord(record) && record.ordered === true;
    } catch { return false; }
  }

  /** What every snapshot carries: the state line and busy controls. */
  function reflect(): void {
    const status = current().controller.getSnapshot();
    stateAnchor = checkoutStateAnchors[knownStatus(status.status)];
    submitDisabled = status.busy || !consentReady() || unknownStorage;
    publish();
  }

  const lines = (view: Pick<ContinuationView, 'code' | 'text' | 'copy' | 'uncertain' | 'value'>): AnswerLines => ({
    ...(view.code !== undefined ? { code: view.code } : {}), ...(view.text !== undefined ? { text: view.text } : {}),
    ...(view.copy !== undefined ? { copy: view.copy } : {}), ...(view.uncertain ? { uncertain: true as const } : {}),
    ...(view.value ? { order: safeOrder(view.value) } : {}),
  });
  const answerOutput = (view: Pick<ContinuationView, 'code' | 'text' | 'copy' | 'uncertain' | 'value'>): FormOutput => ({ kind: 'answer', lines: lines(view) });
  const refusalOutput = (code: string): FormOutput => ({ kind: 'refusal', code, ...(managed(code) ? { text: managed(code)! } : {}) });

  /** Opens the panel with the choices a view leaves, offered only while a record is stored. */
  function openPanel(view: Pick<ContinuationView, 'choices' | 'different'>, focus: boolean, status: PanelStatus = { kind: 'none' }): void {
    differentMode = view.different;
    differentKey = continuationKey();
    panel = { shown: true, choices: current().controller.getSnapshot().hasContinuation ? view.choices : 'none', different: view.different,
      status, focus: panel.focus + (focus ? 1 : 0) };
    publish();
  }
  const say = (status: PanelStatus) => { panel = { ...panel, status }; publish(); };
  const hidePanel = () => { panel = { ...panel, shown: false }; };
  const focusPanel = () => { panel = { ...panel, focus: panel.focus + 1 }; };

  const clearPaymentElement = () => {
    activeCard?.dispose();
    activeCard = null;
  };
  const replacePaymentLinks = (content: LinksContent = { kind: 'none' }) => {
    clearPaymentElement();
    if (content.kind !== 'answer') resumedPayment = false;
    links = { ...links, content };
    publish();
  };
  const paymentLink: LinksContent = { kind: 'link' };

  onReviewState = () => {
    if (!checkoutEntry || checkoutEntry.mode !== 'subscription' || !instance) return;
    if (!consentReady() && !resumedPayment) {
      if (activeCard) openPanel({ choices: 'both', different: false }, false);
      replacePaymentLinks();
      links = { ...links, hidden: true };
    }
    submitDisabled = current().controller.getSnapshot().busy || !consentReady() || unknownStorage;
  };

  function mountCardPaymentElement(orderValue: Record<string, unknown>, handoff: EmbeddedHandoff, originalReviewAccepted = false): void {
    if (!originalReviewAccepted && !consentReady()) return;
    if (!cardOrderTotal(orderValue)) {
      replacePaymentLinks();
      const code = 'starter_card_total_unverified';
      openPanel({ choices: 'resume', different: false }, true, { kind: 'answer', lines: lines({ code, text: code }), withLink: false });
      return;
    }
    hidePanel();
    clearPaymentElement();
    links = { ...links, hidden: false };
    const owner = current();
    const card = startCard(orderValue, handoff, owner.controller, {
      update(view) {
        if (activeCard !== card) return;
        links = { ...links, content: { kind: 'card', card: view } };
        stateAnchor = storefrontAnchor.state.awaiting_authority;
        publish();
      },
      answer: answer => noteState(owner.storage, answer),
      terminal: (value, paid) => {
        if (activeCard !== card) return;
        owner.checkout.completed(value);
        stateAnchor = paid ? storefrontAnchor.state.paid : null;
        replacePaymentLinks({ kind: 'answer', lines: lines({ copy: paid ? 'recoveryPaid' : 'recoveryCancelled', value }) });
      },
    });
    activeCard = card;
    resumedPayment = originalReviewAccepted;
    links = { ...links, content: { kind: 'card', card: card.view } };
    card.start();
    publish();
  }

  /** A payable order: remembered, and its payment link shown where this answer belongs. */
  function payable(value: Record<string, unknown>, inPanel: boolean, focus: boolean): void {
    options.credentials.remember(configuration, value);
    const token = typeof value.token === 'string';
    const show = tokenKnown(value.orderRef);
    const handoff = extractCardHandoff(value);
    if (handoff) {
      mountCardPaymentElement(value, handoff);
      return;
    }
    if (!inPanel) {
      hidePanel();
      if (show) { links = { ...links, hidden: false }; replacePaymentLinks(paymentLink); }
      else replacePaymentLinks();
      return;
    }
    openPanel({ choices: 'both', different: false }, focus,
      { kind: 'answer', lines: lines({ ...(token ? {} : { text: 'limited' as const }), value }), withLink: show });
  }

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
    const { accepted, snapshot: after } = submitted;
    const error = after.error;
    const applied = accepted && (after.source === 'submit' || after.source === 'replay') && after.result !== null
      && after.result !== before;
    const answer = !accepted ? null : error instanceof CheckoutAnswerUncertain ? error.answer : applied ? after.result : null;
    noteState(own.storage, answer);
    if (!live(own) || (error instanceof CheckoutAnswerUncertain && own.createKey !== continuationKey())) return null;
    const status = knownStatus(after.status);
    if (error instanceof CheckoutStorageUnavailable || status === 'storage_unavailable') {
      // Nothing was sent: tab storage refused a write. The purchase moves to page memory under the same key.
      toMemory();
      createView = () => ({ kind: 'storage_refused', code: 'starter_checkout_storage_unavailable', text: 'starter_checkout_storage_unavailable' });
      return null;
    }
    if (!accepted) {
      // A paid purchase takes no further submit until the buyer starts a different purchase.
      if (after.outcome === 'settled' && !after.busy) {
        createView = () => {
          replacePaymentLinks();
          openPanel({ choices: 'none', different: true }, true);
          return answerOutput({ code: 'starter_checkout_paid', text: 'starter_checkout_paid' });
        };
      }
      return null;
    }
    const value = answer?.ok && isRecord(answer.value) ? answer.value : null;
    const views: Record<CheckoutStatus, () => FormOutput | null | undefined> = {
      idle: () => undefined,
      details_changed: () => {
        const view = changedDetailsView(known);
        openPanel(view, true);
        return answerOutput(view);
      },
      awaiting_payment: () => {
        if (!value) return undefined;
        const token = typeof value.token === 'string';
        if (after.source === 'submit' && token) {
          payable(value, false, false);
          return undefined;
        }
        if (token) { payable(value, true, true); return undefined; }
        // Without a token the order is shown with the request-limit text; the link stays only for a known token.
        options.credentials.remember(configuration, value);
        if (tokenKnown(value.orderRef)) replacePaymentLinks(paymentLink);
        else replacePaymentLinks();
        openPanel({ choices: 'both', different: false }, true);
        return answerOutput({ text: 'limited', value });
      },
      awaiting_authority: () => views.awaiting_payment(),
      declined: () => views.awaiting_payment(),
      paid: () => {
        replacePaymentLinks();
        openPanel({ choices: 'none', different: true }, true);
        return answerOutput({ copy: 'recoveryPaid', ...(value ? { value } : {}) });
      },
      paid_pending_activation: () => views.paid(),
      closed: () => {
        replacePaymentLinks();
        openPanel({ choices: 'none', different: false }, true, { kind: 'cancelled' });
        return undefined;
      },
      refused: () => answer && !answer.ok ? refusalOutput(answer.code) : undefined,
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
          return answerOutput(view);
        }
        if (!answer.ok) return refusalOutput(answer.code);
        return undefined;
      },
    };
    createView = views[status];
    return answer;
  }

  /** The view of the last create, applied only while the form's view is current. */
  function answerView(): FormOutput | null | undefined {
    const view = createView;
    createView = null;
    const shown = view?.();
    reflect();
    return shown;
  }

  function setForm(busy: boolean, next?: FormOutput): void {
    formBusy = busy;
    submitDisabled = busy;
    if (next !== undefined) output = next;
    publish();
  }

  /** The create body in the managed form's field order; `reviewed` is its JSON without `locale`. */
  function orderBody(): ActionInput | null {
    const input = reviewInput;
    if (!input) return null;
    const { buyer } = input;
    const trim = (value: string | undefined) => (value ?? '').trim();
    return {
      firstName: trim(buyer.firstName), lastName: trim(buyer.lastName), email: trim(buyer.email), phone: trim(buyer.phone),
      line1: trim(buyer.line1), line2: trim(buyer.line2), city: trim(buyer.city),
      ...(regionField() ? { subdivisionCode: trim(buyer.subdivisionCode) } : {}),
      postalCode: trim(buyer.postalCode), termsAccepted: options.readConsent?.() ?? recordedConsent,
      ...baseInput(input.cart, buyer.promoCode), locale: options.locale,
    } as unknown as ActionInput;
  }

  /**
   * A review that expired or that a create refused for a refresh: placing the order reads a fresh review of the same
   * details instead, which the buyer accepts again before any create.
   */
  const reviewStale = () => checkoutEntry !== null && reviewView.kind === 'refresh_required' && !formBusy && !unknownStorage
    && !instance?.controller.getSnapshot().busy;

  async function placeOrder(): Promise<void> {
    const mode = currentMode();
    if (!mode || !review || disposed || !begun) return;
    if (resumedPayment || formBusy || (submitDisabled && !reviewStale()) || reviewView.previewOnly) return;
    const requestGeneration = ++formGeneration;
    const isCurrent = () => !disposed && formGeneration === requestGeneration;
    let values = orderBody();
    if (values === null) { output = refusalOutput('starter_input_invalid'); publish(); return; }
    const input = JSON.stringify(values);
    const { locale: _locale, ...reviewed } = values;
    const keyBefore = continuationKey();
    if (uncertain && uncertain.key !== keyBefore) uncertain = undefined;
    if (uncertain?.input === input) values = uncertain.prepared;
    else {
      setForm(true);
      try {
        const prepared = await review.prepare(values, mode);
        if (!isCurrent() || !prepared) return;
        values = prepared;
      } catch {
        if (isCurrent()) output = { kind: 'refusal', code: 'starter_transport_unavailable' };
        return;
      } finally { setForm(false); }
    }
    if (!isCurrent() || continuationKey() !== keyBefore) return;
    setForm(true, loadingOutput);
    try {
      const result = await send({ reviewed: JSON.stringify(reviewed), body: values });
      if (result === null) {
        if (isCurrent()) output = answerView() ?? none;
        return;
      }
      const key = continuationKey();
      uncertain = uncertainAction(result) && !disposed && key !== undefined ? { input, prepared: values, key } : undefined;
      // Every definite refusal of the command, or of its automatic repeat, runs the refusal hook.
      if (!result.ok && !uncertain) review.refused(result.code, mode, reviewValues);
      if (!isCurrent()) return;
      const custom = answerView();
      if (custom === null) { output = none; return; }
      const issues = !result.ok && result.issues?.length ? { issues: result.issues } : {};
      const explanation = buyerExplanation(result);
      const shown = custom ?? (result.ok ? { kind: 'result', details: visiblePurchase(result.value) } as const
        : { kind: 'refusal', code: result.code } as const);
      output = { ...shown, ...(explanation && shown.kind === 'refusal' && !shown.text && { explanation }), ...issues } as FormOutput;
    } catch {
      if (isCurrent()) output = { kind: 'refusal', code: 'starter_transport_unavailable' };
    } finally {
      setForm(false);
    }
  }

  async function choose(action: 'resume' | 'abandon'): Promise<void> {
    const own = current();
    const before = own.controller.getSnapshot();
    if (before.busy) return;
    own.answer = null;
    const keyBefore = continuationKey();
    const hadOrder = ordered(own.storage);
    say({ kind: 'loading' });
    let after: PurchaseContinuationSnapshot<ActionResult>;
    let moved = false;
    try {
      choosing = true;
      after = (action === 'resume' ? await own.controller.resume() : await own.controller.startOver()).snapshot;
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
      after = before;
    } finally {
      choosing = false;
    }
    if (disposed || (!moved && own !== instance)) return;
    const received = own.answer as Instance['answer'];
    let view: ContinuationView;
    const applied = action === 'resume' && after.source === 'read' && after.result !== null && after.result !== before.result;
    if (applied) {
      const answer = after.result!;
      const value = answer.ok && isRecord(answer.value) ? answer.value : undefined;
      const status = knownStatus(after.status);
      const payableView = () => {
        if (!value) return continuationView(answer, null, 'resume', hadOrder);
        options.credentials.remember(configuration, value);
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
        && typeof received.answer.value.orderRef === 'string') options.credentials.forget(configuration, received.answer.value.orderRef);
    } else {
      say({ kind: 'none' });
      reflect();
      return;
    }
    noteState(current().storage, applied ? after.result : received?.answer ?? null);
    if (view.link === 'remove') replacePaymentLinks();
    // Only the controller's applied read includes the inspection. The raw continuation can precede a refusal.
    const order = view.value;
    const handoff = applied && order?.status === 'pending_payment' && typeof order.orderRef === 'string' && typeof order.token === 'string'
      && !order.paymentBlocked && ['awaiting_payment', 'awaiting_authority', 'declined'].includes(after.status)
      ? extractCardHandoff(order) : null;
    const originalReviewAccepted = !!handoff?.attemptRef && order?.originalReviewAccepted === true;
    if (handoff && order && (originalReviewAccepted || consentReady())) {
      mountCardPaymentElement(order, handoff, originalReviewAccepted);
      reflect();
      return;
    }
    const withLink = view.link !== 'remove' && view.value !== undefined && tokenKnown(view.value.orderRef);
    openPanel(view, false, { kind: 'answer', lines: lines(view), withLink });
    // The pressed button may be gone; focus stays in the panel that holds the answer.
    focusPanel();
    reflect();
  }

  /** "Start a different purchase": the record of the earlier purchase is cleared, and the next submit places a new order. */
  async function startDifferent(): Promise<void> {
    if (!checkoutEntry || !instance || disposed) return;
    const own = current();
    const status = own.controller.getSnapshot();
    if (status.busy || unknownStorage || !differentMode || differentKey !== continuationKey()) return;
    if (differentMode === 'check') { await choose('abandon'); return; }
    if (status.outcome === 'settled') {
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
    panel = { ...panel, choices: 'none', different: false, status: { kind: 'different_started' } };
    focusPanel();
    reflect();
  }

  /** A storage reset has the same finality requirement as starting over in the panel. */
  function resetCheckout(): void {
    if (!checkoutEntry || !instance || disposed) return;
    const own = current();
    if (own.controller.getSnapshot().busy || unknownStorage) return;
    if (own.checkout.pending()) { void choose('abandon'); return; }
    own.checkout.clearLocally();
    mount(own.storage);
    replacePaymentLinks();
    hidePanel();
    output = none;
    publish();
  }

  function beginCheckout(): void {
    try { tab = rememberedTabStorage(options.tabStorage()); }
    catch { unknownStorage = true; }
    if (!tab) {
      mount(memoryStorage(name, null));
      noticeStorage();
    } else if (storageAvailable(tab)) {
      // Capture the existing record before a later read failure can obscure its presence.
      try { tab.getItem(name); }
      catch { unknownStorage = true; noticeStorage(); }
      mount(tab);
    } else if (!toMemory()) mount(tab);
    // Opens the panel on load, without moving focus, when the record shows an order or an uncertain create.
    if (current().checkout.pending()) openPanel({ choices: 'both', different: false }, false);
    reflect();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Completion: authoritative reads and payment actions.
  // -------------------------------------------------------------------------------------------------------------
  const completionEntry = options.entry.kind === 'completion' ? options.entry : null;
  const credential: PurchaseCredential = Object.freeze({ ...(completionEntry
    ? completionEntry.credential ?? options.credentials.current(configuration) ?? {} : {}) });
  let payment: PaymentSnapshot = completionEntry ? { kind: 'loading', anchor: null } : { kind: 'none' };
  let viewEpoch = 0;
  let actionIds = 0;
  /** The attempt view on screen, so a re-read naming the same attempt and state keeps it. */
  let shownAttempt: { key: string; epoch: number } | null = null;
  /** A refusing payment answer. The payment may just have settled, so an order read made after it decides whether it is shown. */
  let doubt: { readonly orderRef: unknown; readonly read: ActionResult; readonly loop?: boolean } | null = null;
  const doubts = (orderRef: unknown) => doubt !== null && sameOrderRef(orderRef, doubt.orderRef);
  let completionCard: CardMount | null = null;
  // Per action form: its key, the input it was sent with, its busy state and output.
  interface ActionSlot {
    key?: string | undefined; prior?: string | null; busy: boolean; output: FormOutput; generation: number;
    operation: Operation; input: (extra: ActionInput) => ActionInput; display?: (value: unknown) => unknown;
    onSuccess?: (value: unknown) => void; onFailure?: (code: string) => void; epoch: number;
  }
  const slots = new Map<string, ActionSlot>();
  const buyerLinks = new Map<string, { orderRef: string; epoch: number }>();
  const slotKey = (id: string, outcome?: SimulatedOutcome) => outcome === undefined ? id : `${id}:${outcome}`;

  const learned = (value: unknown) => {
    const storage = tabStorage();
    if (storage) rememberOrderState(storage, configuration, { ok: true, value });
  };
  const settled = (value: unknown) => {
    const storage = tabStorage();
    if (storage) bindingsOver(storage).completed(value);
  };
  const showState = (next: PaymentSnapshot) => {
    viewEpoch += 1;
    payment = next;
    publish();
  };
  const loadingState = (): PaymentSnapshot => ({ kind: 'loading', anchor: null });
  const outputOf = (slot: ActionSlot | undefined): PaymentActionOutput => slot ? { busy: slot.busy, output: slot.output } : idleAction;

  function formAction(slot: Omit<ActionSlot, 'busy' | 'output' | 'generation' | 'epoch'>, id = `a${++actionIds}`, outcome?: SimulatedOutcome): string {
    slots.set(slotKey(id, outcome), { ...slot, busy: false, output: none, generation: 0, epoch: viewEpoch + 1 });
    return id;
  }
  const actionState = (id: string, outcome?: SimulatedOutcome) => outputOf(slots.get(slotKey(id, outcome)));

  /** The four sandbox outcome forms of one operation, under one descriptor. */
  function simulateAction(operation: Operation, input: (outcome: SimulatedOutcome) => ActionInput,
    eligibility: { answer: unknown; replacement: boolean }, after: {
    onSuccess?: () => void; onFailure?: (code: string) => void;
  }): PaymentAction | null {
    if (!sandboxOffered(eligibility)) return null;
    const id = `a${++actionIds}`;
    for (const outcome of simulatedOutcomes) {
      formAction({ operation, input: () => input(outcome), ...(after.onSuccess ? { onSuccess: after.onSuccess } : {}),
        ...(after.onFailure ? { onFailure: after.onFailure } : {}) }, id, outcome);
    }
    return simulateDescriptor(id);
  }
  function sandboxOffered({ answer, replacement }: { answer: unknown; replacement: boolean }): boolean {
    if (options.sandboxEligibility !== 'answer') return options.sandboxPayments;
    return isRecord(answer) && answer.sandboxPayment === true || !replacement && options.sandboxPayments;
  }
  const simulateDescriptor = (id: string): PaymentAction => ({
    id, kind: 'simulate', outcomes: simulatedOutcomes,
    states: Object.fromEntries(simulatedOutcomes.map(outcome => [outcome, actionState(id, outcome)])) as Record<SimulatedOutcome, PaymentActionOutput>,
  });

  function buyerLinkAction(orderRef: string): PaymentAction {
    const id = `a${++actionIds}`;
    buyerLinks.set(id, { orderRef, epoch: viewEpoch + 1 });
    const sent = buyerLinkConfirmation.wasSent(orderRef);
    return { id, kind: 'buyer_link', sent, status: sent ? 'sent' : 'none', busy: false };
  }
  const offersBuyerLink = (value: Record<string, unknown> | null, orderRef: unknown): orderRef is string =>
    value?.continuationAvailable === true && typeof orderRef === 'string' && options.embeddedBrowser;

  /**
   * After a refused attempt, paying again is the buyer's retry; the first payment is not. The payment runs on the sandbox
   * rail, so a provider address in its answer is ignored and the page reads the payment again.
   */
  const freshPay = (inspected: { orderRef?: unknown; token?: string | undefined }, kind: 'pay' | 'retry_token', anchor?: ActionAnchor): PaymentAction => {
    const id = formAction({ operation: 'checkout.tokenPay', input: extra => ({ ...extra, token: inspected.token, executionRail: 'sandbox' }),
      onSuccess: () => { showState(loadingState()); reread.action(); } });
    return { id, kind, methods: paymentMethodKeys, ...(anchor ? { anchor } : {}), state: actionState(id) };
  };

  /** An action of the shown view waits for its answer, which applies to that view alone. */
  const actionInFlight = () => [...slots.values()].some(slot => slot.busy && slot.epoch === viewEpoch);
  const raiseDoubt = (orderRef: unknown, read: ActionResult, loop = false): RereadAnswer => { doubt = { orderRef, read, loop }; return noAnswer; };
  const pendingAttempt = (orderRef: unknown, attemptRef: string, state: unknown): RereadAnswer | null =>
    state === 'dispatched' || state === 'indeterminate' ? { kind: 'pending', attempt: JSON.stringify([orderRef, attemptRef]) } : null;

  /**
   * The attempt a recovery payment started. `keep`: a re-read, which keeps the shown view of the same attempt and state.
   * `eligible`: the answer that marks it sandbox-eligible, the recovery inspection or the payment's own answer.
   */
  const showStarted = (result: unknown, keep = false, eligible: unknown = result): RereadAnswer => {
    if (!isRecord(result) || typeof result.latestOrderRef !== 'string' || typeof result.attemptRef !== 'string') return finalAnswer;
    if (result.state === 'captured') { showState(loadingState()); reread.action(); return finalAnswer; }
    const answer = pendingAttempt(result.latestOrderRef, result.attemptRef, result.state) ?? finalAnswer;
    const key = JSON.stringify(['started', result.latestOrderRef, result.attemptRef, result.state]);
    if (keep && shownAttempt?.key === key && shownAttempt.epoch === viewEpoch) return answer;
    const started = Object.freeze({ token: credential.token, orderRef: result.latestOrderRef, attemptRef: result.attemptRef });
    const actions: PaymentAction[] = [];
    if (result.state === 'refused' && result.canTokenPay === true) {
      actions.push(freshPay({ orderRef: result.latestOrderRef, token: credential.token }, 'retry_token', storefrontAnchor.action.retry_payment));
    }
    const simulate = simulateAction('checkout.recoverySimulate', outcome => ({ ...started, outcome }), { answer: eligible, replacement: true },
      { onSuccess: () => { reread.action(); } });
    if (simulate) actions.push(simulate);
    const orderSource = isRecord(eligible) ? (isRecord(eligible.order) ? eligible.order : eligible) : null;
    const startedOrder = orderSource && cardOrderTotal(orderSource) ? { order: safeOrder(eligible as Record<string, unknown>) } : {};
    const view: PaymentSnapshot = { kind: 'attempt', anchor: paymentAttemptAnchor(result.state), view: 'recreated',
      attempt: { orderRef: result.latestOrderRef, attemptRef: result.attemptRef, state: result.state, guidance: false },
      ...startedOrder, details: result, actions };
    showState(view);
    shownAttempt = { key, epoch: viewEpoch };
    return answer;
  };

  const renderExecution = (inspected: { orderRef?: unknown; token?: string | undefined }, value: Record<string, unknown> | null,
    eligibility: { answer: unknown; replacement: boolean }, keep: boolean): RereadAnswer | null => {
    // The signed-in client's own read, first: a pending attempt is shown waiting with no control, because settling it needs
    // the token or the continuation; a captured one is being confirmed, as for any buyer; any other such answer is read as
    // no payment answer, so the page keeps its form.
    if (value?.readerAuthority === 'customer') {
      if (value.paymentBlocked === true && value.state === 'captured') return renderExecution(inspected, { ...value, readerAuthority: undefined }, eligibility, keep);
      const attemptRef = value.attemptRef;
      const answer = value.paymentBlocked === false && typeof attemptRef === 'string' ? pendingAttempt(inspected.orderRef, attemptRef, value.state) : null;
      if (!answer) return null;
      // The authority is part of the key: a continuation view of the same attempt and state, with its controls, is replaced.
      const key = JSON.stringify(['customer', inspected.orderRef, attemptRef, value.state]);
      if (keep && shownAttempt?.key === key && shownAttempt.epoch === viewEpoch) return answer;
      const view: PaymentSnapshot = { kind: 'attempt', anchor: paymentAttemptAnchor(value.state), view: 'customer',
        attempt: { orderRef: inspected.orderRef, attemptRef: attemptRef as string, state: value.state, guidance: false },
        details: { orderRef: inspected.orderRef, attemptRef, state: value.state }, actions: [] };
      showState(view);
      shownAttempt = { key, epoch: viewEpoch };
      return answer;
    }
    if (value?.paymentBlocked === true) {
      const { attemptRef, state } = value, captured = state === 'captured';
      if (typeof attemptRef !== 'string' || !captured && !pendingAttempt(inspected.orderRef, attemptRef, state)) {
        if (!doubts(inspected.orderRef)) return raiseDoubt(inspected.orderRef, { ok: true, value });
        showState({ kind: 'refused', anchor: null, copy: 'recoveryUnavailable', details: { orderRef: inspected.orderRef }, next: null });
        return finalAnswer;
      }
      // The payment is on its way to the order, so the page waits. A shown attempt view stays; for a captured payment, only
      // while an action of that view is in flight, whose answer applies to that view alone.
      const key = JSON.stringify(['blocked', inspected.orderRef, attemptRef, captured]);
      if (!keep || shownAttempt?.epoch !== viewEpoch
        || captured && shownAttempt.key !== key && !actionInFlight()) {
        showState({ kind: 'attempt', anchor: storefrontAnchor.state.awaiting_authority, view: captured ? 'confirming' : 'customer',
          attempt: { orderRef: inspected.orderRef, attemptRef, state, guidance: false },
          details: { orderRef: inspected.orderRef, attemptRef, state }, actions: [] });
        shownAttempt = { key, epoch: viewEpoch };
      }
      return { kind: 'pending', attempt: JSON.stringify([inspected.orderRef, attemptRef]) };
    }
    // A provider action continues the payment. The host's answer decides the rail, in managed and owned pages alike; the
    // sandbox display setting never does. Where the answer admits the sandbox rail the address is ignored and the sandbox
    // payment continues it. On a provider rail the address is the buyer's continuation, shown only from an answer bound
    // to this order and its attempt. An unbound answer, or one whose address is not a provider address, is refused like
    // a read of another order, so the buyer never waits on a payment section with nothing to do.
    if (inspected.token && isRecord(value?.action) && value.action.kind === 'redirect') {
      const answerOrder = isRecord(eligibility.answer) ? { order: safeOrder(eligibility.answer) } : {};
      if (isRecord(eligibility.answer) && eligibility.answer.sandboxPayment === true) {
        showState({ kind: 'awaiting_payment', anchor: storefrontAnchor.state.awaiting_payment, view: 'redirect', guidance: false,
          ...answerOrder, actions: [freshPay(inspected, 'pay', storefrontAnchor.action.continue_payment)] });
        return finalAnswer;
      }
      if (!sameOrderRef(value.orderRef, inspected.orderRef) || typeof value.attemptRef !== 'string') return unauthorized();
      const destination = providerDestination(value);
      if (!destination) return unauthorized();
      showState({ kind: 'awaiting_payment', anchor: storefrontAnchor.state.awaiting_payment, view: 'redirect', guidance: false,
        ...answerOrder, destination, actions: [] });
      return finalAnswer;
    }
    if (value && paymentStatusView(value, inspected.token) === 'attempt' && typeof value.attemptRef === 'string') {
      const attemptRef = value.attemptRef;
      const answer = pendingAttempt(inspected.orderRef, attemptRef, value.state) ?? finalAnswer;
      const key = JSON.stringify([inspected.orderRef, attemptRef, value.state]);
      // A re-read that names the shown attempt and state does not re-render, so a control the buyer is about to press stays.
      if (keep && shownAttempt?.key === key && shownAttempt.epoch === viewEpoch) return answer;
      const actions: PaymentAction[] = [];
      if (value.state === 'refused') {
        if (value.canCardRetry === true && inspected.token) {
          const id = formAction({ operation: 'checkout.tokenPay', input: extra => ({ ...extra, ...inspected, expectedAttemptRef: attemptRef }),
            display: visiblePurchase, onSuccess: () => { reread.action(); } });
          actions.push({ id, kind: 'retry_card', anchor: storefrontAnchor.action.retry_payment, state: actionState(id) });
        } else if (value.canInlineRetry === true) {
          const retryRequestId = options.nextId();
          if (retryRequestId === undefined) actions.push({ id: `a${++actionIds}`, kind: 'retry_inline_unavailable', code: browserIdentifierUnavailable });
          else {
            const id = formAction({ operation: 'checkout.inlineRetry',
              input: extra => ({ ...extra, orderRef: inspected.orderRef, expectedAttemptRef: attemptRef, retryRequestId, executionRail: 'sandbox' }),
              onSuccess: () => { reread.action(); }, onFailure: code => { if (code !== 'starter_transport_unavailable') reread.action(); } });
            actions.push({ id, kind: 'retry_inline', methods: paymentMethodKeys, anchor: storefrontAnchor.action.retry_payment, state: actionState(id) });
          }
        } else if (inspected.token) actions.push(freshPay(inspected, 'retry_token', storefrontAnchor.action.retry_payment));
      } else if (['dispatched', 'indeterminate'].includes(String(value.state))) {
        const simulate = simulateAction('checkout.paymentSimulate', outcome => ({ ...inspected, attemptRef, outcome }), eligibility,
          { onSuccess: () => { reread.action(); } });
        if (simulate) actions.push(simulate);
      }
      if (offersBuyerLink(value, inspected.orderRef)) actions.push(buyerLinkAction(inspected.orderRef));
      const answerOrder = isRecord(eligibility.answer) ? { order: safeOrder(eligibility.answer) } : {};
      const view: PaymentSnapshot = { kind: 'attempt', anchor: paymentAttemptAnchor(value.state), view: 'attempt',
        attempt: { orderRef: inspected.orderRef, attemptRef, state: value.state, guidance: isRecord(value.recoveryGuidance) },
        ...answerOrder, details: { orderRef: inspected.orderRef, attemptRef, state: value.state }, actions };
      showState(view);
      shownAttempt = { key, epoch: viewEpoch };
      return answer;
    }
    return null;
  };

  /** A status read refusal, shown with its code. */
  const refuseRead = (code: string): RereadAnswer => {
    showState({ kind: 'refused', anchor: null, copy: code === 'starter_recovery_expired' ? 'recoveryExpired'
      : code === 'starter_recovery_cancelled' ? 'recoveryCancelled' : 'recoveryUnavailable', code,
    next: code === 'starter_recovery_expired' ? 'sign_in' : null });
    return refusedAnswer;
  };
  /** An answer whose order identity or recovery lineage the request did not authorize: nothing from it is kept. */
  const unauthorized = () => refuseRead('starter_recovery_unavailable');

  /**
   * One status read. Only the machine below calls it, once at a time. A loop reading ends at any definite refusal; the
   * first load, an action's answer and a return fall back from the recovery read to the order read. A loop reading or a
   * return keeps a view whose attempt and state are unchanged. A read with no host answer never re-renders.
   * A doubt raised here reads the order anew within the same budget; cut short, the next reading does it. While an action
   * of the shown view is in flight, a refused payment read raises one on every kind of reading, and only the order can
   * replace the view.
   */
  const inspect = async (kind: StatusReadKind, reading: StatusRereadBudget): Promise<RereadAnswer> => {
    if (kind === 'action') doubt = null;
    const earlier = doubt;
    let answer = await readStatus(kind, reading);
    if (doubt && doubt !== earlier) answer = await readStatus(kind, reading);
    if (answer.kind !== 'no_answer') doubt = null;
    return answer;
  };
  /** The order, then its payment. A doubt about that order answers for its payment, with no second request. */
  const readStatus = async (kind: StatusReadKind, reading: StatusRereadBudget): Promise<RereadAnswer> => {
    if (!reading.current() || disposed) return noAnswer;
    if (completionCard) return noAnswer;
    // Settling a loop reading's refusal is still a loop reading.
    const loop = kind === 'loop' || doubt?.loop === true;
    const keep = kind === 'loop' || kind === 'return';
    // Every request takes what remains of the read's budget once, as its explicit timeout; null: spent or no longer current.
    const ask = async ({ operation, input }: { operation: Operation; input: ActionInput }): Promise<ActionResult | null> => {
      if (operation === 'checkout.payment' && doubt && doubts(input.orderRef)) return actionInFlight() ? null : doubt.read;
      const timeoutMs = reading.remaining();
      if (timeoutMs === null) return null;
      const result = await actWithNewKey(operation, input, timeoutMs);
      return !disposed && reading.current() && !(!result.ok && noHostAnswer.has(result.code)) ? result : null;
    };
    let origin = credential.orderRef;
    const recovered = credential.token ? await ask({ operation: 'checkout.recovery', input: { token: credential.token, action: 'inspect' } }) : undefined;
    if (recovered === null) return noAnswer;
    if (recovered && !recovered.ok && (loop || recovered.code === 'starter_recovery_payment_unresolved')) return refuseRead(recovered.code);
    if (recovered?.ok && isRecord(recovered.value)) {
      const value = recovered.value;
      const lineage = recoveryLineage(value, credential.orderRef);
      if (lineage.kind === 'invalid') return unauthorized();
      if (lineage.kind === 'valid') origin ??= lineage.original;
      learned(value);
      if (value.terminalStatus === 'paid') {
        settled(value);
        const pending = value.activationPending === true;
        showState({ kind: pending ? 'paid_pending_activation' : 'paid',
          anchor: pending ? storefrontAnchor.state.paid_pending_activation : storefrontAnchor.state.paid,
          copy: !pending, details: value });
        return finalAnswer;
      }
      let execution: Record<string, unknown> | null = null;
      if (!value.terminalStatus && typeof value.latestOrderRef === 'string') {
        const open = value.recoverable === true || isRecord(value.recreatedExecution);
        // A refusal in doubt of an order not named open leaves the answer to the order read below, also during an action.
        const read = !open && doubt?.read.ok === false && doubts(value.latestOrderRef) ? doubt.read
          : await ask({ operation: 'checkout.payment', input: { action: 'inspect', orderRef: value.latestOrderRef, token: credential.token } });
        if (read === null) return noAnswer;
        if (!paymentReplyMatches(read, value.latestOrderRef)) return unauthorized();
        // An expired order that can be recreated is offered below at once. An order not named open is left to the read below.
        if (!read.ok && (loop && !canRecreateCheckout(value) || actionInFlight())) {
          if (!doubts(value.latestOrderRef)) return raiseDoubt(value.latestOrderRef, read, loop);
          if (open) return refuseRead(read.code);
        }
        execution = read.ok && isRecord(read.value) ? read.value : null;
        const admittedExecution = value.recoverable === true && value.recoveryKind !== 'recreate_expired'
          || isRecord(value.recreatedExecution) || execution?.continuationAvailable === true;
        // The attempt a recovery payment started, without a method, is shown below with the recovery controls that settle it.
        // A provider action on a provider rail is the buyer's continuation instead, with or without a method, but only from a
        // reply naming the order and attempt this recovery names. Any other reply leaves the named attempt waiting.
        const named = isRecord(value.recreatedExecution) ? value.recreatedExecution : null;
        const redirectAction = isRecord(execution?.action) && execution.action.kind === 'redirect';
        // Attempt references are compared like order references: UUIDs in any letter case, anything else exactly.
        const matchesNamed = named !== null && execution !== null
          && sameOrderRef(execution.orderRef, named.latestOrderRef) && sameOrderRef(execution.attemptRef, named.attemptRef);
        const providerAction = redirectAction && value.sandboxPayment !== true && (named === null || matchesNamed);
        const recreatedAttempt = named !== null && execution?.paymentBlocked !== true
          && (redirectAction ? !providerAction : (!matchesNamed || execution?.methodKey === null));
        const shown = admittedExecution && !recreatedAttempt
          ? renderExecution({ orderRef: value.latestOrderRef, token: credential.token }, execution,
            { answer: value, replacement: isRecord(value.recreatedExecution) }, keep) : null;
        if (shown) return shown;
      }
      if (!value.terminalStatus && isRecord(value.recreatedExecution) && value.recreatedExecution.state !== 'captured') {
        return showStarted({ ...value.recreatedExecution, canTokenPay: execution?.canTokenPay === true }, keep, value);
      }
      if (canRecreateCheckout(value)) {
        const id = formAction({ operation: 'checkout.recovery', input: extra => ({ ...extra, token: credential.token, action: 'pay' }),
          // The host recreates only with sandbox writes enabled, so the attempt the recovery payment started is sandbox-eligible.
          onSuccess: result => {
            // The answer continues the inspected lineage: the same original order and a new latest order. Any other answer
            // is refused like a mismatched read, before it shows an attempt or a control.
            if (!continuesRecovery(result, lineage, value.latestOrderRef)) { unauthorized(); return; }
            const answer = showStarted(result, false, {
              ...(isRecord(value.order) ? { order: value.order } : {}),
              sandboxPayment: true,
            });
            if (answer.kind === 'pending') reread.recreated(answer.attempt);
          },
          onFailure: code => {
            showState({ kind: 'refused', anchor: null, copy: code === 'starter_recovery_order_changed' ? 'recoveryChanged' : 'recoveryUnavailable', next: 'builder' });
          } });
        showState({ kind: 'awaiting_payment', anchor: null, view: 'recreate', order: safeOrder(value), details: value, guidance: false,
          actions: [{ id, kind: 'recreate', state: actionState(id) }] });
        return finalAnswer;
      }
      if (value.terminalStatus === 'order_changed' || value.terminalStatus === 'cancelled') {
        if (value.terminalStatus === 'cancelled') settled(value);
        showState({ kind: 'closed', anchor: null, copy: value.terminalStatus === 'cancelled' ? 'recoveryCancelled' : 'recoveryChanged',
          details: value, next: 'builder' });
        return finalAnswer;
      }
    }
    const result = await ask({ operation: 'checkout.read', input: credential as ActionInput });
    // Behind a payment read in doubt, a refused order read keeps the view of an action in flight as well.
    if (result === null || !result.ok && doubt && actionInFlight()) return noAnswer;
    if (!result.ok || !isRecord(result.value)) return refuseRead(result.ok ? 'starter_recovery_unavailable' : result.code);
    // An order-bearing read must name the requested order; a token-only read names the order its token established.
    if (typeof result.value.orderRef !== 'string' || (origin !== undefined ? !sameOrderRef(result.value.orderRef, origin) : !credential.token)) {
      return unauthorized();
    }
    learned(result.value);
    if (paidStatuses.includes(result.value.status)) {
      settled(result.value);
      const awaitingActivation = result.value.activationPending === true;
      showState({ kind: awaitingActivation ? 'paid_pending_activation' : 'paid',
        anchor: awaitingActivation ? storefrontAnchor.state.paid_pending_activation : storefrontAnchor.state.paid,
        copy: !awaitingActivation, details: result.value, order: safeOrder(result.value) });
      return finalAnswer;
    }
    if (result.value.status !== 'pending_payment') {
      if (result.value.status === 'cancelled' || result.value.status === 'expired') settled(result.value);
      const expired = result.value.status === 'expired';
      showState({ kind: 'closed', anchor: null, copy: result.value.status === 'cancelled' ? 'recoveryCancelled' : expired ? 'recoveryExpired' : 'recoveryUnavailable',
        details: { orderRef: result.value.orderRef, status: result.value.status }, next: expired ? 'cart' : null, order: safeOrder(result.value) });
      return finalAnswer;
    }
    const inspected = Object.freeze({ ...credential, orderRef: result.value.orderRef });
    options.credentials.remember(configuration, inspected);
    const handoff = extractCardHandoff(result.value);
    if (handoff) {
      const storage = tabStorage() ?? memoryStorage(checkoutRecordKey(configuration), null);
      const continuation = createPurchaseContinuation(bindingsOver(storage).bindings);
      const order = { ...result.value, ...inspected };
      const card = startCard(order, handoff, continuation, {
        update(view) {
          if (completionCard !== card) return;
          showState({ kind: 'awaiting_authority', anchor: storefrontAnchor.state.awaiting_authority, view: 'card', card: view });
        },
        answer: answer => { if (answer.ok) learned(answer.value); },
        terminal: (value, paid) => {
          if (completionCard !== card) return;
          settled(value);
          const details = visiblePurchase(value);
          showState(paid ? { kind: 'paid', anchor: storefrontAnchor.state.paid, copy: true, details, order: safeOrder(value) }
            : { kind: 'closed', anchor: null, copy: 'recoveryCancelled', details, next: null, order: safeOrder(value) });
        },
      });
      completionCard = card;
      showState({ kind: 'card', anchor: null, view: 'card', card: card.view });
      card.start();
      return finalAnswer;
    }
    const execution = await ask({ operation: 'checkout.payment', input: { action: 'inspect', ...inspected } });
    if (execution === null) return noAnswer;
    if (!paymentReplyMatches(execution, inspected.orderRef)) return unauthorized();
    // Without a token the reader is the signed-in customer, whose read is refused once the order is paid.
    if (!execution.ok && (loop || !inspected.token || actionInFlight()) && !doubts(inspected.orderRef)) return raiseDoubt(inspected.orderRef, execution, loop);
    // A loop reading of a pending attempt already shown ends at a definite refusal of the payment read, and never shows
    // the form below. Elsewhere the refusal keeps the form, and the host refuses a second attempt while one is pending.
    if (!execution.ok && loop && shownAttempt !== null) return refuseRead(execution.code);
    const value = execution.ok && isRecord(execution.value) ? execution.value : null;
    const shown = renderExecution(inspected, value, { answer: result.value, replacement: false }, keep);
    if (shown) return shown;
    // A declined attempt without a method keeps the payment form; the state line names the decline and paying again is the retry.
    const declined = paymentStatusView(value, inspected.token) === 'declined';
    const actions: PaymentAction[] = [];
    if (inspected.token) actions.push(freshPay(inspected, declined ? 'retry_token' : 'pay', declined ? storefrontAnchor.action.retry_payment : undefined));
    if (offersBuyerLink(value, inspected.orderRef)) actions.push(buyerLinkAction(inspected.orderRef));
    const simulate = simulateAction('payment.simulate', outcome => ({ ...inspected, outcome }), { answer: result.value, replacement: false }, {
      onSuccess: () => { reread.action(); },
      // An attempt whose outcome is not known yet refused this one: the payment is still waiting for its outcome, and
      // the page reads the status once more through the machine.
      onFailure: code => {
        if (!paymentOutcomePending.has(code)) return;
        showState({ kind: 'awaiting_authority', anchor: storefrontAnchor.state.awaiting_authority, view: 'simulator', code,
          order: { orderRef: inspected.orderRef } });
        reread.action();
      },
    });
    if (simulate) actions.push(simulate);
    showState({ kind: 'awaiting_payment', anchor: declined ? storefrontAnchor.state.declined : storefrontAnchor.state.awaiting_payment,
      view: 'form', order: safeOrder(result.value), details: result.value, guidance: isRecord(result.value.recoveryGuidance), actions });
    return finalAnswer;
  };
  // Every status read of the payment-status page starts in this machine: the first load, each action's answer, a return and the loop.
  const reread: Pick<StatusReread, 'start' | 'action' | 'recreated' | 'dispose'> = completionEntry ? createStatusReread({
    read: ({ kind, budget }) => inspect(kind, budget),
    gapMs: pendingAttemptRereadGapMs, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit,
    timers: options.timers, events: options.events,
  }) : { start() {}, action() {}, recreated() {}, dispose() {} };

  /** Refreshes the action descriptors of the shown view with their current form state. */
  function refreshActions(view: PaymentSnapshot): PaymentSnapshot {
    if (view.kind !== 'attempt' && view.kind !== 'awaiting_payment') return view;
    const actions = view.actions.map((action): PaymentAction => {
      switch (action.kind) {
        case 'simulate': return simulateDescriptor(action.id);
        case 'buyer_link': return action;
        case 'retry_inline_unavailable': return action;
        default: return { ...action, state: actionState(action.id) };
      }
    });
    return { ...view, actions };
  }

  function findAction(id: string): PaymentAction | undefined {
    if (payment.kind !== 'attempt' && payment.kind !== 'awaiting_payment') return undefined;
    return payment.actions.find(action => action.id === id);
  }

  /** One send of an action form: the same input reuses its key, a changed input is a new command. */
  async function sendForm(id: string, outcome: SimulatedOutcome | undefined, fields: ActionInput): Promise<void> {
    const key = slotKey(id, outcome);
    const slot = slots.get(key);
    if (!slot || slot.busy) return;
    const requestGeneration = ++slot.generation;
    const shownView = viewEpoch;
    const isCurrent = () => !disposed && viewEpoch === shownView && slot.generation === requestGeneration;
    const values = { ...slot.input(fields), locale: options.locale };
    const input = JSON.stringify(values);
    const update = (change: Partial<Pick<ActionSlot, 'busy' | 'output'>>) => {
      Object.assign(slot, change);
      if (viewEpoch === shownView) payment = refreshActions(payment);
      publish();
    };
    update({ busy: true, output: loadingOutput });
    try {
      const commandKey = (slot.prior === input ? slot.key : undefined) ?? options.nextId();
      if (commandKey === undefined) { update({ output: { kind: 'refusal', code: browserIdentifierUnavailable } }); return; }
      slot.key = commandKey;
      slot.prior = input;
      const result = await options.transport(slot.operation, values, commandKey);
      if (!isCurrent()) return;
      const limit = operationLimits[slot.operation];
      update({ output: result.ok ? { kind: 'result', details: slot.display ? slot.display(result.value) : result.value }
        : { kind: 'refusal', code: result.code, ...(limit?.code === result.code ? { explanation: limit.explanation[options.locale] } : {}),
          ...(result.issues?.length ? { issues: result.issues } : {}) } });
      if (result.ok) slot.onSuccess?.(result.value);
      else slot.onFailure?.(result.code);
    } catch {
      if (isCurrent()) update({ output: { kind: 'refusal', code: 'starter_transport_unavailable' } });
    } finally {
      doubt = null; // The action may have started a new payment, also when its answer was lost.
      slot.busy = false;
      if (viewEpoch === shownView) { payment = refreshActions(payment); publish(); }
    }
  }

  async function performPaymentAction(input: PerformPaymentAction): Promise<void> {
    if (disposed || !completionEntry) return;
    const action = findAction(input.id);
    // A stale, busy or ineligible invocation dispatches nothing.
    if (!action || action.kind !== input.kind) return;
    switch (action.kind) {
      case 'buyer_link': {
        const link = buyerLinks.get(action.id);
        if (!link || action.busy) return;
        const shownView = viewEpoch;
        const setLink = (change: Partial<{ sent: boolean; status: 'none' | 'sent' | 'failed'; busy: boolean }>) => {
          if (viewEpoch !== shownView) return;
          const view = payment as Extract<PaymentSnapshot, { actions: readonly PaymentAction[] }>;
          payment = { ...view, actions: view.actions.map(item => item.id === action.id ? { ...item, ...change } as PaymentAction : item) };
          publish();
        };
        setLink({ busy: true });
        // A fresh key on every send, the first and each later one.
        const result = await actWithNewKey('checkout.paymentLink', {});
        if (disposed || viewEpoch !== shownView) return;
        if (result.ok) { buyerLinkConfirmation.markSent(link.orderRef); setLink({ busy: false, sent: true, status: 'sent' }); }
        else setLink({ busy: false, status: 'failed' });
        return;
      }
      case 'simulate': {
        if (input.kind !== 'simulate' || !action.outcomes.includes(input.outcome)) return;
        await sendForm(action.id, input.outcome, {});
        return;
      }
      case 'pay': case 'retry_token': case 'retry_inline': {
        if (!('methodKey' in input) || !action.methods.includes(input.methodKey)) return;
        await sendForm(action.id, undefined, { methodKey: input.methodKey });
        return;
      }
      default:
        await sendForm(action.id, undefined, {});
    }
  }

  function forgetPaymentAction(input: { id: string; outcome?: SimulatedOutcome }): void {
    const slot = slots.get(slotKey(input.id, input.outcome));
    if (!slot || slot.busy || !findAction(input.id)) return;
    slot.generation += 1;
    slot.key = undefined;
    slot.prior = null;
    slot.output = none;
    payment = refreshActions(payment);
    publish();
  }

  function editPaymentAction(input: { id: string; outcome?: SimulatedOutcome }): void {
    // The send in flight is no longer current: its answer renders nothing and runs no follow-up read.
    const slot = slots.get(slotKey(input.id, input.outcome));
    if (slot) slot.generation += 1;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Snapshot.
  // -------------------------------------------------------------------------------------------------------------
  function checkoutPayment(): PaymentSnapshot {
    const content = links.content;
    if (content.kind === 'card') {
      return content.card.payload === null && content.card.amount !== null
        ? { kind: 'awaiting_authority', anchor: storefrontAnchor.state.awaiting_authority, view: 'card', card: content.card }
        : { kind: 'card', anchor: stateAnchor, view: 'card', card: content.card };
    }
    if (content.kind === 'link') return { kind: 'awaiting_payment', anchor: stateAnchor, view: 'link', guidance: false, actions: [] };
    if (content.kind === 'answer') {
      return content.lines.copy === 'recoveryPaid'
        ? { kind: 'paid', anchor: stateAnchor ?? storefrontAnchor.state.paid, copy: true, details: content.lines.order ?? null }
        : { kind: 'closed', anchor: null, copy: 'recoveryCancelled', details: content.lines.order ?? null, next: null };
    }
    return { kind: 'none' };
  }

  function build(): CheckoutFlowSnapshot {
    const controller = instance?.controller.getSnapshot();
    const reviewSnapshot: ReviewSnapshot = {
      ...reviewView,
      disclosure: reviewDisclosure,
      presented: reviewState.quoteRendered,
      consent: reviewState.consentChecked,
      canPlaceOrder: !resumedPayment && reviewView.kind === 'ready' && reviewState.quoteRendered && reviewState.consentChecked
        && (currentMode() !== 'subscription' || consentReady()),
      clears,
    };
    const lastRefusal = output.kind === 'refusal' ? output : null;
    if (completionEntry) {
      return { entry: 'completion', busy: false, status: 'idle', continuation: { choices: 'none', separate: false },
        ...(payment.kind === 'refused' && payment.code ? { refusal: { code: payment.code } } : {}),
        review: reviewSnapshot, payment, paymentView: viewEpoch };
    }
    return {
      entry: 'checkout',
      busy: Boolean(controller?.busy) || formBusy,
      status: controller ? knownStatus(controller.status) : 'idle',
      continuation: { choices: panel.shown ? panel.choices : 'none', separate: panel.shown ? panel.different : false },
      ...(lastRefusal ? { refusal: { code: lastRefusal.code, ...(lastRefusal.text ? { text: lastRefusal.text } : {}) } } : {}),
      review: reviewSnapshot,
      payment: checkoutPayment(),
      paymentView: 0,
      checkout: {
        storageNotice,
        panel: { shown: panel.shown, status: panel.status, focus: panel.focus },
        links,
        output,
        stateAnchor,
        resumedPayment,
        submitDisabled: resumedPayment || (submitDisabled && !reviewStale()),
        formBusy,
        controlsBusy: Boolean(controller?.busy),
      },
    };
  }
  snapshot = build();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    begin() {
      if (begun || disposed) return;
      begun = true;
      if (checkoutEntry) beginCheckout();
      else reread.start();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      review?.dispose();
      reread.dispose();
      completionCard?.dispose();
      completionCard = null;
      clearPaymentElement();
      instance?.unsubscribe();
      for (const dispose of disposers.splice(0)) dispose();
      listeners.clear();
    },
    async updateReview(input, updateOptions) {
      if (!review || disposed) return;
      reviewInput = input;
      ++formGeneration;
      incomplete = updateOptions?.complete === false;
      if (updateOptions?.refresh !== false) {
        taxedAddress = addressOf(input);
        await review.refresh(reviewValues());
      }
      withdrawTax();
    },
    placeOrder,
    resume: async () => { if (checkoutEntry && instance && !disposed) await choose('resume'); },
    startOver: async () => { if (checkoutEntry && instance && !disposed) await choose('abandon'); },
    startDifferent,
    resetCheckout,
    async checkStatus() { if (completionEntry && !disposed) reread.action(); },
    performPaymentAction,
    forgetPaymentAction,
    editPaymentAction,
    markReviewPresented(revision) {
      if (resumedPayment || !review || disposed || revision !== presentedRevision) return;
      review.markPresented(revision);
    },
    setConsent(revision, checked) {
      if (!review || disposed) return;
      ++formGeneration;
      if (revision !== presentedRevision) return;
      recordedConsent = checked;
      review.setConsent(revision, checked);
    },
  };
}

