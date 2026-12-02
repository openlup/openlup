import { createHash } from 'node:crypto';
import type { createFixtureBindings } from '@openlup/platform/storefront/testing';
import type { ActionBinding, ApplicationBindings } from './bindings.ts';
import { pendingBindings } from './bindings.ts';
import type { ActionResult } from '../shared/api.ts';
import type { StoreConfig } from '../shared/config.ts';
import { evaluateOffer, isRecord } from '../shared/offer.ts';

type Script = ReturnType<typeof createFixtureBindings>;
type Snapshot = Extract<Awaited<ReturnType<Script['status']>>, { ok: true }>['value'];
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const success = (value: unknown, replayed?: boolean): ActionResult => ({ ok: true, value, ...(replayed ? { replayed } : {}) });
const refused = (code: string): ActionResult => ({ ok: false, code });
const unavailable = () => refused('starter_recovery_unavailable');
const expired = () => refused('starter_recovery_expired');
const attemptState = (snapshot: Snapshot) =>
  snapshot.attemptStatus === 'failed' ? 'refused' : snapshot.attemptStatus === 'processing' ? 'indeterminate' : 'dispatched';

export function fixtureActions(script: Script, sessionId: string, config: StoreConfig, resumesHandoff: boolean) {
  const subjects = new Map<string, string>();
  const orders = new Map<string, { subject: string; orderId: string }>();
  const byToken = new Map<string, string>();
  const paymentCommands = new Map<string, string>();
  let priceChanged = false;
  const outcomes = new Map<string, { fingerprint: string; answer: Promise<ActionResult> }>();
  const actions: ApplicationBindings['actions'] = {};

  function present(snapshot: Snapshot, includeToken = false) {
    const orderRef = digest(snapshot.orderId);
    const token = 'rcv_' + createHash('sha256').update(JSON.stringify([sessionId, snapshot.orderId])).digest('base64url');
    orders.set(orderRef, { subject: snapshot.subject, orderId: snapshot.orderId });
    byToken.set(token, orderRef);
    return {
      orderRef, ...(includeToken ? { token } : {}), createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt,
      status: snapshot.state === 'paid' || snapshot.state === 'paid_pending_activation' ? 'paid'
        : snapshot.state === 'expired' ? 'expired' : 'pending_payment',
      ...(snapshot.state === 'paid_pending_activation' ? { activationPending: true } : {}),
      ...(snapshot.state === 'awaiting_authority' || snapshot.state === 'declined' ? { attemptState: attemptState(snapshot) } : {}),
    };
  }

  async function read(input: Record<string, unknown>) {
    const orderRef = typeof input.token === 'string' ? byToken.get(input.token) : undefined;
    if (orderRef === undefined || (input.orderRef !== undefined && orderRef !== input.orderRef)) return null;
    const result = await script.status(orders.get(orderRef)!);
    return result.ok ? result.value : null;
  }

  function quote(input: unknown) {
    const result = evaluateOffer(config, input);
    if (!result.ok) return result;
    // The price-change script changes one shipping unit so the buyer can see and review the new total.
    const adjustment = Number(priceChanged);
    const totalMinor = result.quote.totalMinor + adjustment;
    return { ok: true as const, quote: { ...result.quote, shippingMinor: result.quote.shippingMinor + adjustment, totalMinor,
      expectedTotal: { amountMinor: totalMinor, currency: result.quote.currency }, quoteAcceptance: null } };
  }
  actions['offer.validate'] = async input => {
    const result = quote(input.cart);
    return result.ok ? success(result.quote) : refused(result.issues[0]!.code);
  };
  actions['checkout.create'] = async (input, { commandKey }) => {
    const resultQuote = quote(input.cart);
    if (!resultQuote.ok) return refused(resultQuote.issues[0]!.code);
    if (typeof input.email !== 'string' || input.email.length > config.purchase.inputLimits.email
      || !/^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(input.email)) return refused('starter_email_invalid');
    if (input.termsAccepted !== true || input.termsRevision !== config.legal.revision) return refused('starter_terms_required');
    const subject = subjects.get(commandKey) ?? input.email.trim().toLowerCase();
    const fingerprint = digest(JSON.stringify(input, (_key, value: unknown) => isRecord(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value));
    const priceAccepted = priceChanged && isRecord(input.expectedTotal)
      && input.expectedTotal.amountMinor === resultQuote.quote.totalMinor && input.expectedTotal.currency === resultQuote.quote.currency;
    const result = await script.create({ subject, commandKey, fingerprint, consentAccepted: true, priceAccepted });
    if (!result.ok) {
      if (result.code === 'storefront_fixture_price_changed') {
        priceChanged = true;
        return refused('starter_quote_price_changed');
      }
      return refused(result.code === 'storefront_fixture_payload_changed' ? 'starter_checkout_changed' : result.code);
    }
    subjects.set(commandKey, subject);
    return success(present(result.value, true), result.replayed);
  };

  actions['checkout.continuation'] = async (input, { commandKey }) => {
    if (input.action !== 'resume' && input.action !== 'abandon') return refused('starter_input_invalid');
    const subject = subjects.get(commandKey);
    const order = subject === undefined ? null : await script.status({ subject, commandKey });
    if (!order?.ok) return input.action === 'resume' ? refused('starter_checkout_not_found') : success({ abandoned: false });
    const view = present(order.value, input.action === 'resume');
    if (input.action === 'resume') return view.status === 'expired'
      ? refused('starter_checkout_not_payable') : success(view, true);
    if (view.status === 'paid') return refused('starter_checkout_paid');
    return view.status === 'expired' ? success({ abandoned: false, orderRef: view.orderRef, status: view.status })
      : refused('starter_checkout_not_abandonable');
  };

  actions['checkout.read'] = async input => {
    const snapshot = await read(input);
    if (!snapshot) return unavailable();
    return snapshot.state === 'recovery_link_expired' ? expired() : success(present(snapshot));
  };
  actions['checkout.recovery'] = async input => {
    const snapshot = await read(input);
    return snapshot?.state === 'recovery_link_expired' ? expired() : unavailable();
  };
  actions['checkout.payment'] = async input => {
    const snapshot = input.action === 'inspect' ? await read(input) : null;
    if (!snapshot) return unavailable();
    if (snapshot.state === 'recovery_link_expired') return expired();
    if (snapshot.attemptId === null) return success({ methodKey: null });
    const canRetry = snapshot.attemptStatus === 'failed';
    const action = resumesHandoff && snapshot.attemptStatus === 'requires_action' ? snapshot.action : null;
    return success({ orderRef: digest(snapshot.orderId), attemptRef: digest(snapshot.attemptId),
      state: attemptState(snapshot), methodKey: 'primary', canInlineRetry: canRetry,
      ...(action ? { action } : {}) });
  };

  const pay: ActionBinding = async (input, { commandKey }) => {
    const snapshot = await read(input);
    if (!snapshot) return unavailable();
    const key = JSON.stringify([snapshot.orderId, commandKey]);
    const fingerprint = JSON.stringify([input.expectedAttemptRef, input.executionRail, input.methodKey, input.retryRequestId]);
    const prior = paymentCommands.get(key);
    if (prior !== undefined && prior !== fingerprint) return refused('starter_checkout_changed');
    if (prior === undefined) {
      if (present(snapshot).status !== 'pending_payment') return refused('starter_checkout_not_payable');
      if (input.expectedAttemptRef !== undefined && (!snapshot.attemptId || digest(snapshot.attemptId) !== input.expectedAttemptRef)) {
        return refused('starter_checkout_changed');
      }
      paymentCommands.set(key, fingerprint);
    }
    const result = await script.pay({ subject: snapshot.subject, orderId: snapshot.orderId, commandKey });
    return result.ok ? success({ ...present(result.value), action: result.value.action }, result.replayed) : refused(result.code);
  };
  actions['checkout.tokenPay'] = pay;
  actions['checkout.inlineRetry'] = pay;

  const simulate: ActionBinding = async (input, { commandKey }) => {
    const snapshot = await read(input);
    if (!snapshot) return unavailable();
    const supported = script.outcomes.capabilities;
    const outcome = input.outcome === 'refused' ? 'declined' : input.outcome === 'indeterminate' ? 'pending'
      : input.outcome === 'captured' ? supported.find(value => value === 'activation_pending'
        || value === (snapshot.attemptStatus === 'processing' ? 'settled_after_pending' : 'settled')) : undefined;
    const key = JSON.stringify([snapshot.orderId, commandKey]);
    const fingerprint = JSON.stringify([input.outcome, input.attemptRef]);
    const prior = outcomes.get(key);
    if (prior) return prior.fingerprint === fingerprint ? prior.answer : refused('starter_checkout_changed');
    if (present(snapshot).status !== 'pending_payment') return unavailable();
    if (!outcome || !supported.includes(outcome)) return refused('storefront_fixture_outcome_refused');
    if (input.attemptRef !== undefined && (!snapshot.attemptId || digest(snapshot.attemptId) !== input.attemptRef)) return unavailable();
    const answer = (async () => {
      if (snapshot.attemptId === null) await script.pay({ subject: snapshot.subject, orderId: snapshot.orderId, commandKey });
      try { await script.outcomes.produce(outcome, { subject: snapshot.subject }); }
      catch { return refused('storefront_fixture_outcome_refused'); }
      const current = await script.status(snapshot);
      return current.ok ? success(present(current.value)) : refused(current.code);
    })();
    outcomes.set(key, { fingerprint, answer });
    return answer;
  };
  actions['payment.simulate'] = simulate;
  actions['checkout.paymentSimulate'] = simulate;

  return {
    bindings: { ...pendingBindings(), actions },
    async stage(state: string) {
      const result = await script.create({ subject: 'address', commandKey: state, fingerprint: state });
      if (!result.ok) throw new Error(result.code);
      return present(result.value, true).token!;
    },
  };
}
