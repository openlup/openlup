import { purchaseSummary, receiptAccountPath } from '../../shared/checkout-browser.ts';
import { authenticatedRepairPage } from '../recovery-page.ts';
import type { PageContext } from '../context.ts';
import { paymentConfirmingCopy } from '../../shared/limits.ts';
import { routes } from '../../shared/routes.ts';
import { append, button, el, link } from '../dom.ts';
import { orderView } from '../buyer-view.ts';
import { field, issuesView, refusal, successView, type ActionAnchor } from '../forms.ts';
import { storefrontAnchor } from '@openlup/platform/storefront';
import type { CopyKey } from '../../owned/copy.ts';
import {
  sandboxOutcomeAttribute, type CheckoutFlow, type FormOutput, type PaymentAction, type PaymentActionOutput, type PaymentMethodKey,
  type PaymentSnapshot, type SimulatedOutcome,
} from '../../shared/checkout-flow.ts';
import { buyerLinkControl, mountCardView, pageFlow, stateLine } from './checkout-continuation-view.ts';

const simulateLabels: Record<SimulatedOutcome, CopyKey> = {
  captured: 'simulatePaid', refused: 'simulateDeclined', expired: 'simulateExpired', indeterminate: 'simulateIndeterminate',
};

/** One action form of the payment-status page: its fields, submit, reset and output, dispatched through the flow. */
function actionView(context: PageContext, options: {
  submit: CopyKey; anchor?: ActionAnchor; outcome?: SimulatedOutcome; methods?: readonly PaymentMethodKey[];
  send(methodKey: PaymentMethodKey | undefined): void; reset(): void; edit(): void;
}) {
  const form = el('form', { class: 'action-form' });
  const output = el('div', { class: 'action-result', role: 'status', 'aria-live': 'polite' });
  let select: HTMLSelectElement | undefined;
  if (options.methods) {
    const item = field(context, { name: 'methodKey', label: 'sandboxChoice', type: 'select', options: options.methods.map(method =>
      ({ value: method, text: context.t(method === 'primary' ? 'sandboxPrimary' : 'sandboxSecondary') })) });
    select = item.control as HTMLSelectElement;
    append(form, item.wrapper);
  }
  const submit = el('button', { type: 'submit' }, context.t(options.submit));
  if (options.anchor) submit.setAttribute(storefrontAnchor.attribute.action, options.anchor);
  if (options.outcome) submit.setAttribute(sandboxOutcomeAttribute, options.outcome);
  const reset = button(context.t('newAction'), () => { options.reset(); }, 'secondary');
  append(form, el('p', { class: 'muted small' }, context.t('idempotency')), el('div', { class: 'actions' }, submit, reset), output);
  // A buyer edit while a send is in flight makes its answer stale: the flow ignores it, with no follow-up read.
  form.addEventListener('input', () => { options.edit(); if (shown?.kind === 'result') output.replaceChildren(); });
  form.addEventListener('change', () => { options.edit(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled || !form.isConnected || !form.reportValidity()) return;
    options.send(select?.value as PaymentMethodKey | undefined);
  });
  let shown: FormOutput | undefined;
  return {
    form,
    update(state: PaymentActionOutput) {
      submit.disabled = state.busy;
      reset.disabled = state.busy;
      if (state.busy) form.setAttribute('aria-busy', 'true'); else form.removeAttribute('aria-busy');
      if (state.output === shown) return;
      shown = state.output;
      const issues = [issuesView(context, 'issues' in state.output ? state.output.issues : undefined)].filter(node => node !== null);
      output.replaceChildren(...(state.output.kind === 'none' ? []
        : state.output.kind === 'loading' ? [el('p', {}, context.t('loading'))]
          : state.output.kind === 'refusal' ? [refusal(context, state.output.code, state.output.explanation), ...issues]
            : state.output.kind === 'result' ? [successView(context, {}, state.output.details)]
              : []));
    },
  };
}

/** The controls of one payment action descriptor, and how each updates from the next snapshot. */
function actionControls(context: PageContext, flow: CheckoutFlow, action: PaymentAction): { nodes: HTMLElement[]; update(next: PaymentAction): void } {
  switch (action.kind) {
    case 'retry_inline_unavailable':
      return { nodes: [refusal(context, action.code)], update() {} };
    case 'buyer_link': {
      const control = buyerLinkControl(context, flow, action);
      return { nodes: [control.section], update: next => { if (next.kind === 'buyer_link') control.update(next); } };
    }
    case 'simulate': {
      const views = action.outcomes.map(outcome => [outcome, actionView(context, {
        submit: simulateLabels[outcome], outcome,
        send: () => { void flow.performPaymentAction({ id: action.id, kind: 'simulate', outcome }); },
        reset: () => { flow.forgetPaymentAction({ id: action.id, outcome }); },
        edit: () => { flow.editPaymentAction({ id: action.id, outcome }); },
      })] as const);
      const update = (next: PaymentAction) => {
        if (next.kind !== 'simulate') return;
        for (const [outcome, view] of views) view.update(next.states[outcome]);
      };
      update(action);
      return { nodes: views.map(([, view]) => view.form), update };
    }
    default: {
      const methods = 'methods' in action ? action.methods : undefined;
      const view = actionView(context, {
        submit: action.kind === 'retry_inline' ? 'inlineRetry' : 'recoveryPay', ...(action.anchor ? { anchor: action.anchor } : {}),
        ...(methods ? { methods } : {}),
        send: methodKey => {
          if (action.kind === 'pay' || action.kind === 'retry_token' || action.kind === 'retry_inline') {
            if (methodKey) void flow.performPaymentAction({ id: action.id, kind: action.kind, methodKey });
          } else void flow.performPaymentAction({ id: action.id, kind: action.kind });
        },
        reset: () => { flow.forgetPaymentAction({ id: action.id }); },
        edit: () => { flow.editPaymentAction({ id: action.id }); },
      });
      view.update(action.state);
      return { nodes: [view.form], update: next => { if ('state' in next) view.update(next.state); } };
    }
  }
}

export function completionPage(context: PageContext): HTMLElement {
  const state = el('section', { class: 'panel', 'aria-live': 'polite' }, el('p', {}, context.t('loading')));
  // The one element that names the payment state: a sibling of the section that holds the forms, never around a form.
  const line = stateLine(context);
  const page = el('div', {}, el('h1', {}, context.t('completion')), line.line, state,
    link(context.t('account'), routes.account[context.locale]));
  const flow = pageFlow(context, { kind: 'completion' });
  const guidance = () => el('section', { 'data-payment-guidance': '' }, el('h2', {}, context.t('guidanceTitle')), el('p', {}, context.t('guidanceBody')));
  let drawnView = -1;
  let controls: Array<{ id: string; update(next: PaymentAction): void }> = [];
  let card: ReturnType<typeof mountCardView> | null = null;
  let cardId: number | null = null;
  const dropCard = () => { card?.dispose(); card = null; cardId = null; };

  const order = (details: unknown) => [orderView(context, details)].filter(node => node !== null);
  function rebuild(payment: PaymentSnapshot): void {
    // The attempt is not buyer text. The attribute names it for a reader that must tell two attempts apart.
    const attempt = payment.kind === 'attempt' ? payment.attempt.attemptRef : null;
    if (attempt) state.setAttribute('data-payment-attempt', attempt); else state.removeAttribute('data-payment-attempt');
    controls = [];
    const actionNodes = (actions: readonly PaymentAction[]) => actions.flatMap(action => {
      const made = actionControls(context, flow, action);
      controls.push({ id: action.id, update: made.update });
      return made.nodes;
    });
    if ('card' in payment && card && cardId === payment.card.id) {
      line.set(payment.anchor);
      card.update(payment.card);
      return;
    }
    dropCard();
    line.set(payment.kind === 'none' ? null : payment.anchor);
    // A payment kind that is also a state is named by its storefront state anchor.
    switch (payment.kind) {
      case 'none': case 'loading':
        state.replaceChildren(el('p', {}, context.t('loading')));
        return;
      case 'card':
      case storefrontAnchor.state.awaiting_authority:
        if (payment.view === 'card') {
          state.replaceChildren();
          card = mountCardView(context, state, payment.card);
          cardId = payment.card.id;
          return;
        }
        state.replaceChildren(...order({ orderRef: payment.order.orderRef }), el('code', {}, payment.code));
        return;
      case storefrontAnchor.state.paid: case storefrontAnchor.state.paid_pending_activation: {
        const summary = purchaseSummary(payment.details, context.locale);
        const receiptPath = receiptAccountPath(payment.details, routes.account[context.locale]);
        state.replaceChildren(...(payment.copy ? [el('p', {}, context.t('recoveryPaid'))] : []),
          ...order(summary.details), ...summary.lines.map(line => el('p', {}, line.text)),
          ...(receiptPath !== routes.account[context.locale] ? [link(context.t('account'), receiptPath)] : []));
        return;
      }
      case 'closed':
        state.replaceChildren(el('p', {}, context.t(payment.copy)), ...order(payment.details),
          ...(payment.next === 'builder' ? [link(context.t('builder'), routes.builder[context.locale])]
            : payment.next === 'cart' ? [el('a', { href: routes.cart[context.locale], [storefrontAnchor.attribute.action]: storefrontAnchor.action.start_over },
              context.t('cart'))] : []));
        return;
      case 'refused':
        state.replaceChildren(el('p', {}, context.t(payment.copy)),
          ...(payment.details !== undefined ? order(payment.details) : []),
          ...(payment.code !== undefined ? [el('code', {}, payment.code)] : []),
          ...(payment.next === 'sign_in' ? [link(context.t('signIn'), routes.auth[context.locale])]
            : payment.next === 'builder' ? [link(context.t('builder'), routes.builder[context.locale])] : []));
        return;
      case storefrontAnchor.state.awaiting_payment:
        if (payment.view === 'redirect') {
          // The provider's address is the buyer's continuation; a sandbox payment, where the host admits one, follows it.
          state.replaceChildren(...(payment.destination ? [el('a', { href: payment.destination,
            [storefrontAnchor.attribute.action]: storefrontAnchor.action.continue_payment }, context.t('recoveryPay'))] : []),
          ...actionNodes(payment.actions));
          return;
        }
        if (payment.view === 'recreate') { state.replaceChildren(...order(payment.details), ...actionNodes(payment.actions)); return; }
        state.replaceChildren(el('p', {}, context.t('sandboxOnly')), ...order(payment.details),
          ...(payment.guidance ? [guidance()] : []), el('h2', {}, context.t('payment')), ...actionNodes(payment.actions));
        return;
      case 'attempt':
        if (payment.view === 'confirming') { state.replaceChildren(el('p', {}, paymentConfirmingCopy[context.locale]), ...order(payment.details)); return; }
        if (payment.view === 'recreated') { state.replaceChildren(...order(payment.details), ...actionNodes(payment.actions)); return; }
        state.replaceChildren(el('p', {}, context.t('sandboxOnly')), ...order(payment.details),
          ...(payment.attempt.guidance ? [guidance()] : []), ...actionNodes(payment.actions));
        return;
    }
  }

  const render = () => {
    const snapshot = flow.getSnapshot();
    if (snapshot.paymentView !== drawnView) {
      drawnView = snapshot.paymentView;
      rebuild(snapshot.payment);
      return;
    }
    const payment = snapshot.payment;
    if (!('actions' in payment)) return;
    for (const action of payment.actions) controls.find(item => item.id === action.id)?.update(action);
  };
  flow.subscribe(render);
  context.onDispose(() => { flow.dispose(); dropCard(); });
  flow.begin();
  return page;
}

export function repairPage(context: PageContext): HTMLElement {
  return authenticatedRepairPage(context);
}
