import { authenticatedRepairPage } from '../recovery-page.ts';
import type { PageContext } from '../context.ts';
import { isRecord } from '../../shared/offer.ts';
import { routes } from '../../shared/routes.ts';
import type { ActionInput, ActionResult, Operation } from '../../shared/api.ts';
import { checkoutRecordKey, type CheckoutStorage } from '../../shared/storefront-bindings.ts';
import { el, link, renderValue } from '../dom.ts';
import { actionForm, refusal, type ActionAnchor } from '../forms.ts';
import { actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier } from '../api.ts';
import { currentPurchase, rememberPurchase, visiblePurchase } from '../purchase.ts';
import { createPurchaseContinuation, storefrontAnchor } from '@openlup/platform/storefront';
import {
  createStatusReread, pendingAttemptReadBudgetMs, pendingAttemptRereadGapMs, pendingAttemptRereadLimit,
  type StatusReading as RereadAnswer, type StatusReadKind, type StatusRereadBudget,
} from '../status-reread.ts';
import {
  buyerLinkControl, extractCardHandoff, finalAnswer, isEmbeddedCheckoutBrowser, memoryStorage, mountManagedPaymentElement,
  noAnswer, noHostAnswer, pageBindings, paymentAttemptAnchor, paymentOutcomePending, paymentStatusView, refusedAnswer,
  rememberedTabStorage, rememberOrderState, stateLine, type StateAnchor,
} from './checkout-continuation-view.ts';

export function completionPage(context: PageContext): HTMLElement {
  const state = el('section', { class: 'panel', 'aria-live': 'polite' }, el('p', {}, context.t('loading')));
  // The one element that names the payment state: a sibling of the section that holds the forms, never around a form.
  const line = stateLine(context);
  const page = el('div', {}, el('h1', {}, context.t('completion')), line.line, state,
    link(context.t('account'), routes.account[context.locale]));
  const showState = (anchor: StateAnchor | null, ...nodes: Array<Node | string>) => {
    line.set(anchor);
    state.replaceChildren(...nodes);
  };
  const credential = Object.freeze({ ...currentPurchase(context.config.id) });
  // Only a host status naming the order under the checkout key as paid or cancelled ends that key; an expired order
  // keeps it, because a payment under it may still settle. A browser return settles nothing.
  const tabStorage = (): CheckoutStorage | null => { try { return rememberedTabStorage(sessionStorage); } catch { return null; } };
  const settled = (value: unknown) => {
    const storage = tabStorage();
    if (storage) pageBindings(context, storage).completed(value);
  };
  // Every order state this page reads is kept for the checkout page, through the same helper as its own answers.
  const learned = (value: unknown) => {
    const storage = tabStorage();
    if (storage) rememberOrderState(storage, context.config.id, { ok: true, value });
  };
  // The attempt view on screen and the node that starts it, so a re-read naming the same attempt and state keeps it.
  let shownAttempt: { key: string; node: Node } | null = null;
  let disposeElement: (() => void) | undefined;
  const pendingAttempt = (orderRef: unknown, attemptRef: string, state: unknown): RereadAnswer | null =>
    state === 'dispatched' || state === 'indeterminate' ? { kind: 'pending', attempt: JSON.stringify([orderRef, attemptRef]) } : null;
  /** The attempt a recovery payment started. `keep`: a re-read, which keeps the shown view of the same attempt and state. */
  const showStarted = (result: unknown, keep = false): RereadAnswer => {
    if (!isRecord(result) || typeof result.latestOrderRef !== 'string' || typeof result.attemptRef !== 'string') return finalAnswer;
    if (result.state === 'captured') { showState(null, el('p', {}, context.t('loading'))); reread.action(); return finalAnswer; }
    const answer = pendingAttempt(result.latestOrderRef, result.attemptRef, result.state) ?? finalAnswer;
    const key = JSON.stringify(['started', result.latestOrderRef, result.attemptRef, result.state]);
    if (keep && shownAttempt?.key === key && shownAttempt.node.parentNode === state) return answer;
    const started = Object.freeze({ token: credential.token, orderRef: result.latestOrderRef, attemptRef: result.attemptRef });
    const first = renderValue(result);
    showState(paymentAttemptAnchor(result.state), first, ...(result.state==='refused' && result.canTokenPay===true ? [freshPay({orderRef:result.latestOrderRef,token:credential.token}, storefrontAnchor.action.retry_payment)] : []), ...(['captured', 'refused', 'expired', 'indeterminate'] as const).map(outcome =>
      actionForm(context, { operation: 'checkout.recoverySimulate', sandboxOutcome: outcome,
        submit: outcome === 'captured' ? 'simulatePaid' : outcome === 'refused' ? 'simulateDeclined' : outcome === 'expired' ? 'simulateExpired' : 'simulateIndeterminate',
        input: () => ({ ...started, outcome }), onSuccess: () => { reread.action(); } })));
    shownAttempt = { key, node: first };
    return answer;
  };
  // After a refused attempt, paying again is the buyer's retry; the first payment is not.
  const freshPay = (inspected: {orderRef?: unknown;token?: string | undefined}, anchor?: ActionAnchor) => actionForm(context, {
      operation: 'checkout.tokenPay', submit: 'recoveryPay', ...(anchor ? { submitAnchor: anchor } : {}),
      fields: [{ name: 'methodKey', label: 'sandboxChoice', type: 'select', options: [
        { value: 'primary', text: context.t('sandboxPrimary') }, { value: 'secondary', text: context.t('sandboxSecondary') }] }],
      input: () => ({ token: inspected.token, executionRail: 'sandbox' }), onSuccess: () => { showState(null, el('p', {}, context.t('loading'))); reread.action(); } });
  const renderExecution = (inspected: {orderRef?: unknown;token?: string | undefined}, value: Record<string,unknown> | null,
    keep: boolean): RereadAnswer | null => {
    // The signed-in client's own read, first: a pending attempt is shown waiting with no control, because settling it needs
    // the token or the continuation; any other such answer is read as no payment answer, so the page keeps its form.
    if (value?.readerAuthority === 'customer') {
      const attemptRef = value.attemptRef;
      const answer = value.paymentBlocked === false && typeof attemptRef === 'string' ? pendingAttempt(inspected.orderRef, attemptRef, value.state) : null;
      if (!answer) return null;
      // The authority is part of the key: a continuation view of the same attempt and state, with its controls, is replaced.
      const key = JSON.stringify(['customer', inspected.orderRef, attemptRef, value.state]);
      if (keep && shownAttempt?.key === key && shownAttempt.node.parentNode === state) return answer;
      const first = el('p', {}, context.t('sandboxOnly'));
      showState(paymentAttemptAnchor(value.state), first, renderValue({ orderRef: inspected.orderRef, attemptRef, state: value.state }));
      shownAttempt = { key, node: first };
      return answer;
    }
    if (value?.paymentBlocked === true) { showState(null, el('p', {}, context.t('recoveryUnavailable')),renderValue({orderRef:inspected.orderRef})); return finalAnswer; }
    if (inspected.token && isRecord(value?.action) && value.action.kind === 'redirect') {
      showState(storefrontAnchor.state.awaiting_payment, freshPay(inspected, storefrontAnchor.action.continue_payment));
      return finalAnswer;
    }
    if (value && paymentStatusView(value, inspected.token) === 'attempt' && typeof value.attemptRef === 'string') {
      const attemptRef = value.attemptRef;
      const answer = pendingAttempt(inspected.orderRef, attemptRef, value.state) ?? finalAnswer;
      const key = JSON.stringify([inspected.orderRef, attemptRef, value.state]);
      // A re-read that names the shown attempt and state does not re-render, so a control the buyer is about to press stays.
      if (keep && shownAttempt?.key === key && shownAttempt.node.parentNode === state) return answer;
      const forms: HTMLElement[] = [];
      if (value.state === 'refused') {
        if (value.canCardRetry === true && inspected.token) {
          forms.push(actionForm(context, { operation: 'checkout.tokenPay', submit: 'recoveryPay',
            submitAnchor: storefrontAnchor.action.retry_payment,
            input: () => ({ ...inspected, expectedAttemptRef: attemptRef }),
            display: visiblePurchase, onSuccess: () => { reread.action(); } }));
        } else if (value.canInlineRetry === true) {
          const retryRequestId = createBrowserIdentifier();
          forms.push(retryRequestId === undefined ? refusal(context, browserIdentifierUnavailable)
            : actionForm(context, { operation: 'checkout.inlineRetry', submit: 'inlineRetry', submitAnchor: storefrontAnchor.action.retry_payment,
              fields: [{ name: 'methodKey', label: 'sandboxChoice', type: 'select', options: [
                { value: 'primary', text: context.t('sandboxPrimary') }, { value: 'secondary', text: context.t('sandboxSecondary') }] }],
              input: () => ({ orderRef: inspected.orderRef, expectedAttemptRef: attemptRef, retryRequestId, executionRail: 'sandbox' }),
              onSuccess: () => { reread.action(); }, onFailure: code => { if (code !== 'starter_transport_unavailable') reread.action(); } }));
        } else if (inspected.token) forms.push(freshPay(inspected, storefrontAnchor.action.retry_payment));
      } else if (['dispatched','indeterminate'].includes(String(value.state))) {
        forms.push(...(['captured','refused','expired','indeterminate'] as const).map(outcome => actionForm(context, {
          operation: 'checkout.paymentSimulate', sandboxOutcome: outcome, submit: outcome === 'captured' ? 'simulatePaid' : outcome === 'refused' ? 'simulateDeclined' : outcome === 'expired' ? 'simulateExpired' : 'simulateIndeterminate',
          input: () => ({ ...inspected, attemptRef, outcome }), onSuccess: () => { reread.action(); } })));
      }
      const first = el('p', {}, context.t('sandboxOnly'));
      showState(paymentAttemptAnchor(value.state), first, renderValue({ orderRef: inspected.orderRef, attemptRef, state: value.state }),
        ...(isRecord(value.recoveryGuidance) ? [el('section', { 'data-payment-guidance': '' }, el('h2', {}, context.t('guidanceTitle')), el('p', {}, context.t('guidanceBody')))] : []),
        ...forms, ...(value.continuationAvailable === true && typeof inspected.orderRef === 'string' && isEmbeddedCheckoutBrowser() ? [buyerLinkControl(context, inspected.orderRef)] : []));
      shownAttempt = { key, node: first };
      return answer;
    }

    return null;
  };
  /** A status read refusal, shown with its code. */
  const refuseRead = (code: string): RereadAnswer => {
    showState(null, el('p', {}, context.t(code === 'starter_recovery_expired' ? 'recoveryExpired'
      : code === 'starter_recovery_cancelled' ? 'recoveryCancelled' : 'recoveryUnavailable')), el('code', {}, code),
      ...(code === 'starter_recovery_expired' ? [link(context.t('signIn'), routes.auth[context.locale])] : []));
    return refusedAnswer;
  };
  /**
   * One status read. Only the machine below calls it, once at a time. A loop reading ends at any definite refusal; the
   * first load, an action's answer and a return fall back from the recovery read to the order read. A loop reading or a
   * return keeps a view whose attempt and state are unchanged. A read with no host answer never re-renders.
   */
  const inspect = async (kind: StatusReadKind, reading: StatusRereadBudget): Promise<RereadAnswer> => {
    if (!reading.current()) return noAnswer;
    if (disposeElement) return noAnswer;
    // A page detached without its disposer is disposed here; the first load runs before the page is attached.
    if (kind !== 'initial' && !page.isConnected) { reread.dispose(); return noAnswer; }
    const loop = kind === 'loop';
    const keep = kind === 'loop' || kind === 'return';
    // Every request takes what remains of the read's budget once, as its explicit timeout; null: spent or no longer current.
    const ask = async ({ operation, input }: { operation: Operation; input: ActionInput }): Promise<ActionResult | null> => {
      const timeoutMs = reading.remaining();
      if (timeoutMs === null) return null;
      const result = await actWithNewKey(operation, input, timeoutMs);
      return page.isConnected && reading.current() && !(!result.ok && noHostAnswer.has(result.code)) ? result : null;
    };
    const recovered = credential.token ? await ask({ operation: 'checkout.recovery', input: { token: credential.token, action: 'inspect' } }) : undefined;
    if (recovered === null) return noAnswer;
    if (recovered && !recovered.ok && loop) return refuseRead(recovered.code);
    if (recovered?.ok && isRecord(recovered.value)) {
      const value = recovered.value;
      learned(value);
      if (value.terminalStatus === 'paid') {
        settled(value);
        showState(storefrontAnchor.state.paid, el('p', {}, context.t('recoveryPaid')), renderValue(value)); return finalAnswer;
      }
      let execution: Record<string,unknown> | null = null;
      if (!value.terminalStatus && typeof value.latestOrderRef === 'string') {
        const read = await ask({ operation: 'checkout.payment', input: { action: 'inspect', orderRef: value.latestOrderRef, token: credential.token } });
        if (read === null) return noAnswer;
        if (!read.ok && loop) return refuseRead(read.code);
        execution=read.ok&&isRecord(read.value)?read.value:null;
        const admittedExecution = value.recoverable === true && value.recoveryKind !== 'recreate_expired'
          || isRecord(value.recreatedExecution) || execution?.continuationAvailable === true;
        // The attempt a recovery payment started, without a method, is shown below with the recovery controls that settle it.
        const recreatedAttempt = isRecord(value.recreatedExecution) && execution?.methodKey === null && execution.paymentBlocked !== true;
        const shown = admittedExecution && !recreatedAttempt ? renderExecution({orderRef:value.latestOrderRef,token:credential.token},execution,keep) : null;
        if (shown) return shown;
      }
      if (!value.terminalStatus && isRecord(value.recreatedExecution) && value.recreatedExecution.state !== 'captured') return showStarted({...value.recreatedExecution,canTokenPay:execution?.canTokenPay===true}, keep);
      if (value.recoverable === true && value.recoveryKind === 'recreate_expired') {
        const pay = actionForm(context, { operation: 'checkout.recovery', submit: 'recoveryPay',
          input: () => ({ token: credential.token, action: 'pay' }),
          onSuccess: result => { const answer = showStarted(result); if (answer.kind === 'pending') reread.recreated(answer.attempt); },
          onFailure: code => { showState(null, el('p', {}, context.t(code === 'starter_recovery_order_changed' ? 'recoveryChanged' : 'recoveryUnavailable')), link(context.t('builder'), routes.builder[context.locale])); },
        });
        showState(null, renderValue(value), pay); return finalAnswer;
      }
      if (value.terminalStatus === 'order_changed' || value.terminalStatus === 'cancelled') {
        if (value.terminalStatus === 'cancelled') settled(value);
        showState(null, el('p', {}, context.t(value.terminalStatus === 'cancelled' ? 'recoveryCancelled' : 'recoveryChanged')), renderValue(value),
          link(context.t('builder'), routes.builder[context.locale])); return finalAnswer;
      }
    }
    const result = await ask({ operation: 'checkout.read', input: credential });
    if (result === null) return noAnswer;
    if (!result.ok || !isRecord(result.value)) return refuseRead(result.ok ? 'starter_recovery_unavailable' : result.code);
    learned(result.value);
    if (result.value.status === 'paid') {
      settled(result.value);
      const awaitingActivation = result.value.activationPending === true;
      showState(awaitingActivation ? storefrontAnchor.state.paid_pending_activation : storefrontAnchor.state.paid,
        ...(awaitingActivation ? [] : [el('p', {}, context.t('recoveryPaid'))]), renderValue(result.value));
      return finalAnswer;
    }
    if (result.value.status !== 'pending_payment') {
      if (result.value.status === 'cancelled' || result.value.status === 'expired') settled(result.value);
      const expired = result.value.status === 'expired';
      showState(null, el('p', {}, context.t(result.value.status === 'cancelled' ? 'recoveryCancelled' : expired ? 'recoveryExpired' : 'recoveryUnavailable')),
        renderValue({ orderRef: result.value.orderRef, status: result.value.status }),
        ...(expired ? [el('a', { href: routes.cart[context.locale], [storefrontAnchor.attribute.action]: storefrontAnchor.action.start_over },
          context.t('cart'))] : []));
      return finalAnswer;
    }
    const inspected = Object.freeze({ ...credential, orderRef: result.value.orderRef });
    rememberPurchase(context.config.id, inspected);
    const handoff = extractCardHandoff(result.value);
    if (handoff) {
      const storage = tabStorage() ?? memoryStorage(checkoutRecordKey(context.config.id), null);
      const continuation = createPurchaseContinuation(pageBindings(context, storage).bindings);
      showState(null);
      disposeElement = mountManagedPaymentElement(context, state, continuation, { ...result.value, ...inspected }, handoff, {
        awaiting: () => line.set(storefrontAnchor.state.awaiting_authority),
        answer: answer => { if (answer.ok) learned(answer.value); },
        terminal: (value, paid) => {
          settled(value);
          showState(paid ? storefrontAnchor.state.paid : null,
            el('p', {}, context.t(paid ? 'recoveryPaid' : 'recoveryCancelled')), renderValue(visiblePurchase(value)));
        },
      });
      return finalAnswer;
    }
    const execution = await ask({ operation: 'checkout.payment', input: { action: 'inspect', ...inspected } });
    if (execution === null) return noAnswer;
    // A loop reading of a pending attempt already shown ends at a definite refusal of the payment read, and never shows
    // the form below. Elsewhere the refusal keeps the form, and the host refuses a second attempt while one is pending.
    if (!execution.ok && loop && shownAttempt !== null) return refuseRead(execution.code);
    const value = execution.ok && isRecord(execution.value) ? execution.value : null;
    const shown = renderExecution(inspected, value, keep);
    if (shown) return shown;
    // A declined attempt without a method keeps the payment form; the state line names the decline and paying again is the retry.
    const declined = paymentStatusView(value, inspected.token) === 'declined';
    showState(declined ? storefrontAnchor.state.declined : storefrontAnchor.state.awaiting_payment, el('p', {}, context.t('sandboxOnly')), renderValue(result.value),
      ...(isRecord(result.value.recoveryGuidance) ? [el('section', { 'data-payment-guidance': '' },
        el('h2', {}, context.t('guidanceTitle')), el('p', {}, context.t('guidanceBody')))] : []),
      el('h2', {}, context.t('payment')),
      ...(inspected.token ? [freshPay(inspected, declined ? storefrontAnchor.action.retry_payment : undefined)] : []),
      ...(value?.continuationAvailable === true && typeof inspected.orderRef === 'string' && isEmbeddedCheckoutBrowser() ? [buyerLinkControl(context, inspected.orderRef)] : []),
      ...(['captured', 'refused', 'expired', 'indeterminate'] as const).map(outcome => actionForm(context, {
        operation: 'payment.simulate', sandboxOutcome: outcome,
        submit: outcome === 'captured' ? 'simulatePaid' : outcome === 'refused' ? 'simulateDeclined' : outcome === 'expired' ? 'simulateExpired' : 'simulateIndeterminate',
        input: () => ({ ...inspected, outcome }),
        onSuccess: () => { reread.action(); },
        // An attempt whose outcome is not known yet refused this one: the payment is still waiting for its outcome, and
        // the page reads the status once more through the machine.
        onFailure: code => {
          if (!paymentOutcomePending.has(code)) return;
          showState(storefrontAnchor.state.awaiting_authority, renderValue({ orderRef: inspected.orderRef }), el('code', {}, code));
          reread.action();
        },
      })));
    return finalAnswer;
  };
  // Every status read of this page starts in this machine: the first load, each action's answer, a return and the loop.
  const reread = createStatusReread({
    read: ({ kind, budget }) => inspect(kind, budget),
    gapMs: pendingAttemptRereadGapMs, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit,
    timers: { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => { window.clearTimeout(handle as number); }, now: () => Date.now() },
    events: { document, window },
  });
  context.onDispose(() => { reread.dispose(); });
  context.onDispose(() => { disposeElement?.(); });
  reread.start();
  return page;
}

export function repairPage(context: PageContext): HTMLElement {
  return authenticatedRepairPage(context);
}
