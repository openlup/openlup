import type { DateSuggestion } from '../../shared/support.ts';
import { shipmentRequestPanel } from './support.ts';
import { act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from '../api.ts';
import { careAvailability, pauseOffered, type CareAction, type PortalSubscription } from '../../shared/renewal-config.ts';
import type { PageContext } from '../context.ts';
import type { CopyKey } from '../../owned/copy.ts';
import { isRecord } from '../../shared/offer.ts';
import { cardReplacement, type CardChange, addressBlocker, addressRemedy, careEffect, careTarget, chargeTimingDate, friendlyAccountError, needsUSAddressRegion, readAccountData, renewalFacts, watchAccountSession, renewalDateTarget, rescheduleDays, requiresChargeTimingConfirmation, savedShippingAddresses, type CareWriteOp } from '../../shared/account-client.ts';
import type { ActionInput, SubscriptionCancelFeedbackInput } from '../../shared/api.ts';
import type { SubscriptionSaveOfferPresentation } from '@openlup/platform/subscriptions/read-contracts';
import { isPolish, routes } from '../../shared/routes.ts';
import { el, link, append, button, renderValue } from '../dom.ts';
import { addressLine, buyerCopy, dateText, showsDiagnostics, statusText } from '../buyer-view.ts';
import { actionForm, field, lockGroup, nativeActions, oneAtATime, readPanel, refusal, type FieldSpec, type FormSend } from '../forms.ts';
import { subscriptionEditorEntries } from '../editors/entries.ts';
import { date } from '../editors/view.ts';
import {
  accountPreferences,
  accountReturn,
  addressForm,
  addressOutcomeMessage,
  billingProfiles,
  communicationChoices,
  orderPortal,
  profileEditor,
} from './account-views.ts';

export { accountReturn, addressForm, addressOutcomeMessage, authPage, callbackPage, invoicesPage } from './account-views.ts';

export function accountPage(context: PageContext): HTMLElement {
  const initialAccount = readAccountData();
  const limits = nativeActions(context, ['N5', 'N6', 'N8', 'N9']);
  if (limits) void initialAccount.then(result => {
    if (result.ok && result.value.renewal?.subscriptions.some(row => row.cardBinding?.kind === 'individual')) {
      limits.replaceWith(nativeActions(context, ['N5', 'N8', 'N9'])!);
    }
  });
  const signIn = link(context.t('signIn'), routes.auth[context.locale] + '?' + new URLSearchParams({ returnTo: accountReturn(context) }), 'button-link');
  const page = el('div', {}, el('h1', {}, context.t('account')),
    el('p', {}, context.t('accountBody')),
    el('div', { class: 'actions' }, signIn,
      link(context.t('invoices'), routes.invoices[context.locale], 'button-link secondary'),
      link(context.t('support'), routes.support[context.locale], 'button-link secondary')),
    ...(limits ? [readPanel(context, 'account', 'account.read')] : []),
    orderPortal(context),
    subscriptionPortal(context, initialAccount),
    subscriptionEditorEntries(context, initialAccount),
    profileEditor(context, initialAccount), accountPreferences(context), billingProfiles(context),
    communicationChoices(context),
    limits,
    actionForm(context, { operation: 'auth.signOut', submit: 'signOut' }));
  context.onDispose(watchAccountSession(() => page.isConnected));
  // Without a session every section can only refuse. One sentence and one button lead the buyer to the order.
  void initialAccount.then(result => {
    if (result.ok) signIn.remove();
    else if (result.code === 'customer_session_required') page.replaceChildren(el('h1', {}, context.t('account')),
      el('section', { class: 'panel', 'data-account-signed-out': '' }, el('p', {}, isPolish(context.locale)
        ? 'Zaloguj się adresem e-mail z zamówienia, aby zobaczyć zamówienia i zarządzać subskrypcją. Nie potrzebujesz hasła ani wcześniejszej rejestracji.'
        : 'Sign in with the e-mail address of your order to see your orders and manage your subscription. You need no password and no earlier registration.'),
        el('div', { class: 'actions' }, signIn, link(context.t('support'), routes.support[context.locale], 'button-link secondary'))));
  });
  return page;
}

const labels: Record<CareAction, CopyKey> = { skip: 'careSkip', slide: 'reschedule', pause: 'carePause', resume: 'careResume',
  cancel: 'cancelSubscription', order_now: 'careOrderNow', reactivate: 'careReactivate' };
const careRemedies = [
  ['starter_local_host_required starter_same_origin_required', 'Open the account on the configured store origin.', 'Otwórz konto pod skonfigurowanym adresem sklepu.'],
  ['starter_command_identity_required subscription_command_idempotency_conflict', 'Retry the original action with its original input and key.', 'Ponów pierwotną akcję z tymi samymi danymi i kluczem.'],
  ['subscription_lifecycle_invalid_slide', 'Choose a date inside the range that the form names.', 'Wybierz datę z zakresu podanego w formularzu.'],
  ['starter_input_invalid', 'Reload the card and request the offer again if you want to use it.', 'Odśwież kartę i poproś ponownie o ofertę, jeśli chcesz z niej skorzystać.'],
  ['customer_session_required starter_subscription_not_found', 'Sign in and choose one of your subscriptions.', 'Zaloguj się i wybierz jedną ze swoich subskrypcji.'],
  ['starter_cancel_feedback_invalid_reason starter_cancel_feedback_reason_not_offered', 'Choose a current reason or skip feedback.', 'Wybierz aktualny powód lub pomiń opinię.'],
  ['starter_cancel_feedback_cancel_not_found', 'Retry the original cancellation before sending feedback.', 'Ponów pierwotne anulowanie przed wysłaniem opinii.'],
  ['starter_cancel_feedback_conflict', 'Retry with your original feedback choice.', 'Ponów próbę, wybierając wcześniej podany powód.'],
  ['starter_cancel_feedback_setup_required', 'Ask the store to update the feedback installation, then retry feedback.', 'Poproś sklep o zaktualizowanie obsługi opinii, a następnie spróbuj ponownie.'],
  ['starter_save_offer_unavailable starter_save_offer_stale starter_save_offer_consumed', 'Refresh the card to check which offers are available.', 'Odśwież kartę, aby sprawdzić dostępne oferty.'],
  ['subscription_command_operation_busy subscription_command_payment_blocked subscription_lifecycle_payment_blocked',
    'Wait for the operation to finish or resolve the payment issue, then refresh.', 'Poczekaj na zakończenie operacji lub rozwiąż problem z płatnością, a następnie odśwież kartę.'],
] as const;
export function subscriptionPortal(context: PageContext, initialAccount: ReturnType<typeof readAccountData>): HTMLElement {
  const care = context.config.renewal.subscriptionCare;
  const output = el('div', { 'aria-live': 'polite' });
  const section = el('section', { class: 'panel', id: 'subscriptions' }, el('h2', {}, context.t('subscriptions')),
    el('p', {}, context.t('subscriptionInvariant')));
  const target = context.query.get('sub');
  const raw = showsDiagnostics(context);
  const cards = new Map<string, ReturnType<typeof makeCard>>();
  const notice = el('div', { role: 'status' }), sentHelp = el('div');
  let readSequence = 0, unread = false;
  type Row = PortalSubscription & { shippingSavedAddressId?: string };
  type Offer = SubscriptionSaveOfferPresentation;
  type Write = CareWriteOp;
  const retryAction: Record<Write, CopyKey> = {
    'subscription.command': 'subscriptions',
    'subscription.address': 'changeAddress',
    'subscription.savedAddress': 'savedAddressSelect',
    'subscription.cancelDirect': 'cancelSubscription',
    'subscription.cancelFeedback': 'careFeedbackSubmit',
    'subscription.acceptSaveOffer': 'careAccept',
  };
  type Pending = { operation: Write; input: ActionInput; key: string; running: boolean; interaction: Interaction | undefined };
  type Interaction = { generation: string | null; step: 'permission' | 'reading' | 'ready' | 'offer'; offer?: Offer; preset?: string };
  function makeCard(row: Row) {
    const evidence = el('div'), actions = el('div', { class: 'actions' }), slot = el('div'), receipt = el('div', { role: 'status' }), lock = lockGroup(evidence, actions, slot, receipt);
    evidence.addEventListener('input', () => { receipt.replaceChildren(); });
    const card = el('article', { class: 'panel', id: `subscription-${row.subscriptionId}`, tabindex: -1,
      'data-subscription': row.subscriptionId }, el('h3', {}, row.subscriptionId), lock);
    return { row, card, lock, evidence, actions, slot, change: undefined as CardChange | undefined, help: undefined as { cycle: string; panel: HTMLElement | null; sent: boolean; end?: () => void } | undefined, present: true, interaction: undefined as Interaction | undefined,
      pending: new Map<Write, Pending>(), cancelKey: '', reason: '', message: undefined as HTMLElement | undefined, receipt };
  }
  function cancellable(card: ReturnType<typeof makeCard>) {
    return card.present && ['active', 'paused'].includes(card.row.status);
  }
  function invalidateOffer(card: ReturnType<typeof makeCard>) {
    if (card.interaction?.step === 'reading' || card.interaction?.step === 'offer') card.interaction = undefined;
  }
  function careRefusal(code: string, operation?: Write) {
    const address = addressRemedy(operation, code, context.locale);
    if (address) return refusal(context, code, address);
    if (['starter_subscription_stale', 'subscription_edit_window_closed', 'payment_blocked'].includes(code)) {
      return refusal(context, code, friendlyAccountError(code, context.locale));
    }
    const remedy = careRemedies.find(([codes]) => codes.split(' ').includes(code));
    return refusal(context, code, remedy?.[isPolish(context.locale) ? 2 : 1] ?? context.t('careUnavailable'));
  }
  /** A help panel leaves the card with its shipment. One that sent a request stays in the section, with its answer and its retry. */
  function dropHelp(card: ReturnType<typeof makeCard>, cycle: string | null) {
    if (!card.help || card.help.cycle === cycle) return;
    if (card.help.sent) { card.help.end?.(); append(sentHelp, card.help.panel); }
    card.help = undefined;
  }
  async function refresh(account = readAccountData(), saved = false) {
    const sequence = ++readSequence; unread ||= saved;
    const result = await account;
    if (sequence !== readSequence || !output.isConnected) return;
    // Until a read shows a recorded change, the refusal of a read does not say that nothing was recorded.
    if (!result.ok) { const refused = careRefusal(result.code); if (unread) refused.lastElementChild!.textContent = buyerCopy.notRefreshed[context.locale]; notice.replaceChildren(refused); return; }
    unread = false;
    const data = isRecord(result.value) && isRecord(result.value.renewal) ? result.value.renewal.subscriptions : null;
    const unseen = new Set(cards.keys());
    for (const value of Array.isArray(data) ? data : []) {
      if (!isRecord(value) || typeof value.subscriptionId !== 'string') continue;
      const row = value as unknown as Row;
      const existing = cards.get(row.subscriptionId), card = existing ?? makeCard(row);
      unseen.delete(row.subscriptionId);
      const invalidate = card.row.saveOfferGeneration !== row.saveOfferGeneration || !['active','paused'].includes(row.status);
      if (!existing || !card.present || JSON.stringify(card.row) !== JSON.stringify(row)) {
        card.row = row; card.present = true;
        if (invalidate) invalidateOffer(card);
        patchCard(card);
      }
      if (existing) continue;
      cards.set(row.subscriptionId, card);
      append(output, card.card);
      if (target === row.subscriptionId) queueMicrotask(() => { card.card.focus(); card.card.scrollIntoView(); });
    }
    for (const id of unseen) {
      const card = cards.get(id)!;
      card.present = false; invalidateOffer(card);
      dropHelp(card, null);
      if (card.pending.size || card.cancelKey || card.message || card.receipt.textContent || card.lock.disabled) patchCard(card);
      else { card.card.remove(); cards.delete(id); }
    }
    notice.textContent = target && !cards.get(target)?.present ? context.t('careNotFound')
      : cards.size ? '' : context.t('careMissing');
    return true;
  }
  function paymentText({ action, payment, status, nextCycleAt, nextCharge }: Row): string {
    if (action?.blockedReason === 'payment_failed') return buyerCopy.paymentFailed[context.locale];
    if (action && ['active', 'paused'].includes(status)) return friendlyAccountError(action.blockedReason, context.locale);
    // A renewal under way counts whatever the status is now. A claim fixes the amount before any order or payment exists.
    const { source } = nextCharge ?? {}, pending = source === 'frozen_obligation' || source === 'frozen_claim' ? buyerCopy[source][context.locale] : '';
    if (status !== 'active' || !nextCycleAt) return pending || buyerCopy.noRenewal[context.locale];
    return `${pending} ${payment?.healthState === 'healthy' && payment.unattendedChargeAuthorizedAt ? buyerCopy.paymentNoProblem[context.locale] : friendlyAccountError('missing_payment_method', context.locale)}`.trim();
  }
  /** The card keeps a confirmation when a refresh redraws its forms. An edit in one of them removes it, unlike a refusal. */
  function confirm(card: ReturnType<typeof makeCard>, key?: CopyKey, value?: unknown) {
    card.receipt.replaceChildren(el('p', {}, key ? context.t(key) : buyerCopy.done[context.locale]),
      ...(raw && value !== undefined ? [el('h4', {}, context.t('response')), renderValue(value)] : []));
    card.message = undefined;
  }
  function patchCard(card: ReturnType<typeof makeCard>) {
    const { row, evidence, actions } = card, focused = card.card.contains(document.activeElement);
    evidence.hidden = actions.hidden = !card.present;
    evidence.replaceChildren(el('p', { 'data-care-state': row.status }, `${context.t('careStatus')}: ${statusText(context, 'subscription', row.status)}`));
    const cycle = card.present && row.status === 'active' ? row.nextCycleAt : null;
    dropHelp(card, cycle);
    if (cycle) {
      append(evidence, el('p', {}, `${context.t('careNext')}: ${date(context, cycle)}`));
      // A redraw keeps the open panel of the same shipment, and with it a request that still waits for its answer.
      const help = card.help ??= { cycle, sent: false, panel: null };
      append(evidence, help.panel ??= shipmentRequestPanel(context, row, suggestion => void reviewDate(card, suggestion), help));
    }
    // The charge has its own date. A pending payment keeps it, a claim has no payment yet, and other terms need a scheduled cycle.
    if (row.nextCharge?.chargeAt && (row.nextCharge.source === 'frozen_obligation' || cycle && row.nextCharge.source !== 'frozen_claim')) append(evidence, el('p', { 'data-next-charge': row.nextCharge.chargeAt },
      `${buyerCopy.nextCharge[context.locale]}: ${dateText(context, row.nextCharge.chargeAt)}`));
    for (const text of renewalFacts(row, context.locale, pauseOffered(care))) append(evidence, el('p', {}, text));
    const change = cardReplacement(row, context.locale, card.change, next => {
      card.change = next;
      // The answer stays when the subscription leaves the account or no longer offers the replacement.
      card.message = next?.message ? el('p', { role: 'status' }, next.message) : undefined;
      patchCard(card);
    }, saved => void refresh(undefined, saved));
    if (change) {
      append(evidence, el('p', {}, change.hint));
      if (change.link) append(evidence, el('a', { href: change.link.url, target: '_blank', rel: 'noopener noreferrer' }, change.link.text));
      if (change.run) {
        const { run } = change, submit = button(change.label, () => oneAtATime(submit, run));
        submit.disabled = !!change.busy;
        append(evidence, submit);
      }
      if (change.cancel) append(evidence, button(change.cancel.label, change.cancel.run));
    }
    if (row.pause && (raw || row.status === 'paused')) append(evidence, raw ? renderValue(row.pause) : el('p', {}, row.pause.pauseEndsAt
      ? `${buyerCopy.pausedUntil[context.locale]} ${date(context, row.pause.pauseEndsAt)}` : buyerCopy.pausedOpen[context.locale]));
    if (row.action || context.query.get('sekcja') === 'payments' && target === row.subscriptionId) {
      append(evidence, el('section', { 'aria-label': context.t('carePayment') }, el('h4', {}, context.t('carePayment')),
        ...(raw ? [renderValue(row.action), renderValue(row.payment)] : [el('p', {}, paymentText(row)),
          ['active', 'paused'].includes(row.status) && row.action?.nextRetryAt && el('p', {}, `${buyerCopy.nextRetry[context.locale]}: ${dateText(context, row.action.nextRetryAt)}`)])));
    }
    if (raw && row.winback) append(evidence, el('section', { 'data-winback': row.winback.status }, el('h4', {}, context.t('careWinback')),
      renderValue(row.winback), el('p', {}, context.t('careConsent'))));
    const choices = Object.hasOwn(care.actions, row.status) ? care.actions[row.status as keyof typeof care.actions] : [];
    actions.replaceChildren(...choices.filter(action => action !== 'cancel').map(action => {
      const reason = careAvailability(row, action, care), control = button(context.t(labels[action]), () => openAction(card, action));
      if (reason) { control.disabled = true; control.title = `${context.t('careUnavailable')} ${reason}`; }
      return control;
    }));
    if (cancellable(card)) {
      const blocked = addressBlocker(row);
      append(evidence, el('p', {}, careEffect(row, 'cancel', context.locale)));
      if (blocked) append(evidence, el('p', {}, context.t('changeAddress') + ' — ' + friendlyAccountError(blocked, context.locale)));
      else {
        append(evidence, el('p', {}, careEffect(row, 'address', context.locale)), addressForm(context, row, formSend(card, 'subscription.address')));
        if (!needsUSAddressRegion(context.config)) append(evidence, savedSelection(context, row, formSend(card, 'subscription.savedAddress')));
      }
    }
    renderCare(card);
    if (focused && document.activeElement === document.body) card.card.focus();
  }

  async function ask(card: ReturnType<typeof makeCard>, interaction: Interaction) {
    interaction.generation = card.row.saveOfferGeneration ?? null;
    interaction.step = 'reading'; renderCare(card);
    const result = await actWithNewKey('account.read', { saveOfferFor: card.row.subscriptionId });
    if (card.interaction !== interaction || card.row.saveOfferGeneration !== interaction.generation || !cancellable(card)) return;
    interaction.step = 'ready';
    if (result.ok && isRecord(result.value)) {
      const offer = result.value.saveOffer as Offer | null;
      if (offer?.subscriptionRef === card.row.subscriptionId && offer.generation === interaction.generation) {
        interaction.step = 'offer'; interaction.offer = offer;
        if (offer.kind === 'pause') interaction.preset = offer.preselectedPausePreset;
      }
    } else if (!result.ok) card.message = careRefusal(result.code);
    renderCare(card);
  }
  /** The card shows the success of a form `inside` it, because its refresh replaces that form. */
  function formSend(card: ReturnType<typeof makeCard>, operation: Write, inside = true): FormSend {
    return async ({ body }) => { const result = await write(card, operation, body); return !result || inside && result.ok ? null : result; };
  }
  async function write(card: ReturnType<typeof makeCard>, operation: Write, input: ActionInput) {
    if (card.pending.has(operation)) return;
    const key = createBrowserIdentifier();
    if (key === undefined) { card.receipt.replaceChildren(); card.message = careRefusal(browserIdentifierUnavailable); renderCare(card); return; }
    if (operation === 'subscription.cancelDirect') invalidateOffer(card);
    const pending = { operation, input, key, running: false, interaction: card.interaction };
    card.pending.set(operation, pending);
    // A form inside the card holds its lock already.
    return card.lock.disabled ? send(card, pending) : oneAtATime(card.lock, () => send(card, pending));
  }
  async function send(card: ReturnType<typeof makeCard>, pending: Pending) {
    if (pending.running) return;
    const ownsInteraction = () => card.interaction === pending.interaction;
    pending.running = true;
    card.receipt.replaceChildren();
    if (ownsInteraction()) card.message = undefined;
    renderCare(card);
    const result = await act(pending.operation, pending.input, pending.key);
    pending.running = false;
    const uncertain = uncertainAction(result);
    if (!uncertain) card.pending.delete(pending.operation);
    if (result.ok && pending.operation === 'subscription.cancelDirect' && (ownsInteraction() || !card.cancelKey)) {
      card.cancelKey = pending.key; card.reason = '';
    }
    if (result.ok && pending.operation === 'subscription.cancelFeedback' && card.cancelKey === pending.input.cancelCommandKey) {
      finishFeedback(card, 'careFeedbackRecorded', result.value);
    } else if (result.ok) confirm(card, pending.operation === 'subscription.savedAddress' ? 'savedAddressSelected'
      : pending.operation === 'subscription.address' ? addressOutcomeMessage(result.value) : undefined, result.value);
    // The buyer has moved on from a refused offer. Every other refusal is still theirs to read.
    if (!result.ok && !uncertain && (ownsInteraction() || pending.operation !== 'subscription.acceptSaveOffer')) card.message = careRefusal(result.code, pending.operation);
    if (ownsInteraction()) {
      if (uncertain) card.message = el('p', { role: 'status' }, isPolish(context.locale)
        ? 'Wynik jest nieznany. Ponów tę samą akcję.' : 'The result is uncertain. Retry this same action.');
      else if (pending.operation === 'subscription.acceptSaveOffer'
        || result.ok && pending.operation === 'subscription.cancelDirect') card.interaction = undefined;
    }
    renderCare(card);
    if (result.ok || uncertain || result.code === 'starter_subscription_stale') void refresh(undefined, result.ok && !(isRecord(result.value) && result.value.eventId === null));
    return result;
  }

  function finishFeedback(card: ReturnType<typeof makeCard>, key: 'careFeedbackSkipped' | 'careFeedbackRecorded', value?: unknown) {
    card.cancelKey = ''; card.reason = ''; confirm(card, key, value);
    renderCare(card);
  }
  function renderCare(card: ReturnType<typeof makeCard>) {
    const { row, slot, interaction, pending } = card, subscriptionRef = row.subscriptionId;
    slot.replaceChildren();
    if (card.cancelKey && !pending.has('subscription.cancelFeedback')) {
      const reasons: Record<string, CopyKey> = { too_much_product: 'careTooMuch', delivery_issue: 'careDelivery', too_expensive: 'carePrice', not_a_good_fit: 'careFit', other: 'careOther' };
      const { wrapper, control } = field(context, { name: 'reasonCode', label: 'cancelReason', type: 'select', value: card.reason, required: false,
        options: [{ value: '', text: context.t('careFeedbackSkipped') }, ...care.retentionReasons.map(value => ({ value, text: Object.hasOwn(reasons, value) ? context.t(reasons[value]!) : value.replaceAll('_', ' ') }))] });
      control.addEventListener('change', () => { card.reason = control.value; });
      append(slot, wrapper, button(context.t('careFeedbackSubmit'), () => {
        if (!card.reason) { finishFeedback(card, 'careFeedbackSkipped'); return; }
        const input: SubscriptionCancelFeedbackInput = { subscriptionRef, cancelCommandKey: card.cancelKey, reasonCode: card.reason };
        void write(card, 'subscription.cancelFeedback', input);
      }), button(context.t('careFeedbackSkipped'), () => finishFeedback(card, 'careFeedbackSkipped'), 'secondary'));
    }
    if (cancellable(card) && !pending.has('subscription.cancelDirect')) {
      append(slot, button(context.t('cancelSubscription'), () => {
        if (interaction || !row.saveOfferGeneration) return void write(card, 'subscription.cancelDirect', careTarget(row));
        card.message = undefined; card.receipt.replaceChildren();
        card.interaction = { generation: row.saveOfferGeneration, step: 'permission' };
        renderCare(card);
      }));
      if (interaction?.step === 'permission' && row.saveOfferGeneration) {
        append(slot, el('p', {}, context.t('careOfferPermission')), button(context.t('careOfferYes'), () => ask(card, interaction)),
          button(context.t('careOfferNo'), () => { interaction.step = 'ready'; renderCare(card); }, 'secondary'));
      }
      if (interaction?.step === 'reading') append(slot, el('p', {}, context.t('loading')));
      if (interaction?.step === 'reading' || interaction?.step === 'offer') {
        append(slot, button(context.t('careDismissOffer'), () => {
          card.interaction = { generation: interaction.generation, step: 'ready' }; renderCare(card);
        }, 'secondary'));
      }
      const offer = interaction?.offer;
      if (offer && interaction.step === 'offer') {
        const action = offer.kind === 'reschedule' ? 'slide' : offer.kind;
        append(slot, el('p', { 'data-save-offer': '' }, context.t(labels[action]),
          offer.kind === 'reschedule' ? ` — ${date(context, offer.newNextCycleAt)}` : ''));
        if (offer.kind === 'pause') {
          const accept = pending.get('subscription.acceptSaveOffer');
          const submittedPreset = accept?.interaction === interaction ? accept.input.pausePreset : undefined;
          const lockedPreset = typeof submittedPreset === 'string' ? submittedPreset : undefined;
          const { wrapper, control } = field(context, { name: 'pausePreset', label: 'careDuration', type: 'select',
            value: lockedPreset ?? interaction.preset ?? offer.preselectedPausePreset,
            options: offer.pausePresets.map(({ pausePreset, duration }) => ({ value: pausePreset, text: duration.unit === 'indefinite' ? context.t('careIndefinite')
              : new Intl.NumberFormat(context.locale, { style: 'unit', unit: duration.unit === 'days' ? 'day' : 'month', unitDisplay: 'long' }).format(duration.value) })) });
          control.disabled = lockedPreset !== undefined;
          if (!control.disabled) control.addEventListener('change', () => { interaction.preset = control.value; });
          append(slot, wrapper);
        }
        if (!pending.size) append(slot, button(context.t('careAccept'), () => {
          const terms = offer.kind === 'pause' ? offer.pausePresets.find(option => option.pausePreset === interaction.preset)
            : offer.kind === 'reschedule' ? { newNextCycleAt: offer.newNextCycleAt } : {};
          if (terms) void write(card, 'subscription.acceptSaveOffer', { subscriptionRef, generation: offer.generation, kind: offer.kind, ...terms });
        }));
      }
    }
    for (const operation of pending.values()) {
      const label = operation.operation === 'subscription.command'
        ? labels[operation.input.action as CareAction] : retryAction[operation.operation];
      append(slot, operation.running ? el('p', { role: 'status' }, context.t('loading'))
        : button(`${context.t('retry')} — ${context.t(label)}`, () => void oneAtATime(card.lock, () => send(card, operation)), 'secondary'));
    }
    if (card.message) append(slot, card.message);
  }

  function duration(): FieldSpec {
    const presets = care.pausePresets;
    const text = { '2_weeks': `${context.t('careTwoWeeks')} (${care.terms.pauseDays})`,
      '1_month': `${context.t('careMonth')} (${care.terms.pauseMonths})`,
      '2_months': new Intl.NumberFormat(context.locale, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(61), indefinite: context.t('careIndefinite') };
    return { name: 'pausePreset', label: 'careDuration', type: 'select', ...(presets.default && { value: presets.default }),
      options: presets.allowed.map(value => ({ value, text: text[value] })) };
  }
  async function reviewDate(card: ReturnType<typeof makeCard>, suggestion: DateSuggestion) {
    if (!await refresh() || !card.present) return;
    const { row } = card;
    if (row.subscriptionId !== suggestion.entityId || row.nextCycleAt !== suggestion.nextCycleAt
      || !row.careRevision || careAvailability(row, 'slide', care)) {
      card.receipt.replaceChildren(); card.message = careRefusal('starter_subscription_stale');
      renderCare(card);
      return;
    }
    openAction(card, 'slide', suggestion);
  }
  function openAction(card: ReturnType<typeof makeCard>, action: CareAction, suggestion?: DateSuggestion) {
    const { row } = card;
    // A date review can open this after its own read, while another change of the card is being saved.
    if (card.lock.disabled || card.pending.has('subscription.command') || section.querySelector('dialog')) return;
    const dialog = el('dialog', { 'aria-label': context.t(labels[action]) }, el('h2', {}, context.t(labels[action])));
    const now = Date.now();
    if (suggestion) {
      const { requestId, entityId, nextCycleAt, suggestedAt } = suggestion;
      append(dialog, el('p', {}, isPolish(context.locale)
        ? 'Przenieś najbliższe odnowienie. Dotychczasowe zamówienia i częstotliwość pozostają bez zmian.'
        : 'Move the next renewal. Existing orders and the renewal frequency stay the same.'),
        el('p', {}, entityId + ' · ' + requestId), el('p', {}, nextCycleAt + ' → ' + suggestedAt));
      for (const fact of renewalFacts(row, context.locale, pauseOffered(care))) append(dialog, el('p', {}, fact));
    } else append(dialog, el('p', {}, careEffect(row, action, context.locale, now)));
    const close = () => { dialog.close(); dialog.remove(); if (document.activeElement === document.body) card.card.focus(); };
    const fields: FieldSpec[] = [];
    if (requiresChargeTimingConfirmation(row, action)) {
      append(dialog, el('p', {}, action === 'order_now'
        ? `${context.t('careOrderTiming')} ${care.terms.orderNowDelayMinutes}`
        : `${context.t('careTiming')} ${chargeTimingDate(row, action, care.terms.reactivateDelayDays, context.locale, now)}`));
      fields.push({ name: 'confirmedChargeTiming', label: 'careConfirmed', type: 'checkbox' });
    }
    if (action === 'pause') fields.push(duration());
    if (action === 'slide' && !suggestion) {
      const { min, max } = rescheduleDays(care.terms, now);
      append(dialog, el('p', {}, isPolish(context.locale) ? `Wybierz datę od ${min} do ${max}.` : `Choose a date from ${min} to ${max}.`));
      fields.push({ name: 'newNextCycleAt', label: 'careNext', type: 'date', min, max });
    }
    const form = actionForm(context, { send: formSend(card, 'subscription.command', false), receipt: card.receipt, submit: labels[action], fields,
      answerView(result) {
        if (result && (result.ok || uncertainAction(result))) { close(); return null; }
        return result && !result.ok ? careRefusal(result.code) : null;
      },
      transform(values) {
        const common = { ...careTarget(row), action, ...values };
        if (suggestion) return { ...common, shipmentRequestId: suggestion.requestId, newNextCycleAt: suggestion.suggestedAt };
        if (action === 'slide') return { ...common, newNextCycleAt: renewalDateTarget(String(values.newNextCycleAt)) };
        if (action === 'pause') return { ...common, reason: `pause_duration=${String(values.pausePreset)}` };
        return common;
      },
    });
    append(dialog, form, button(context.t('cancel'), close, 'secondary'));
    section.append(dialog); dialog.showModal();
    dialog.addEventListener('cancel', () => dialog.remove());
  }
  append(section, button(context.t('careRead'), () => void refresh(), 'secondary'), notice, output, sentHelp);
  void refresh(initialAccount);
  return section;
}

function savedSelection(context: PageContext, subscription: PortalSubscription & { shippingSavedAddressId?: string }, send: FormSend): HTMLElement {
  const { subscriptionId: subscriptionRef, shippingSavedAddressId: initial } = subscription;
  const output = el('div', { 'aria-live': 'polite' });
  const raw = showsDiagnostics(context), used = initial ? raw ? initial : buyerCopy.savedAddress[context.locale] : context.t('savedAddressNone');
  const pointer = el('p', { 'data-saved-address-pointer': initial ?? '' }, used);
  const section = el('section', { 'data-saved-selection': subscriptionRef }, el('h4', {}, context.t('savedAddressSelect')), pointer);
  const load = button(context.t('savedAddressLoad'), () => oneAtATime(load, async () => {
    const result = await savedShippingAddresses();
    output.replaceChildren();
    if (!result.ok) { append(output, refusal(context, result.code)); return; }
    const rows = result.addresses, name = (row: typeof rows[number]) => [row.label, row.recipientName, row.companyName, addressLine(row)].filter(Boolean).join(', ');
    pointer.textContent = [used, ...raw ? [] : rows.filter(row => row.addressId === initial).map(name)].join(' ');
    if (!rows.length) { append(output, el('p', {}, context.t('savedAddressNone'))); return; }
    append(output, actionForm(context, { send, submit: 'savedAddressSelect',
      transform: values => ({ ...values, ...careTarget(subscription),
        savedUpdatedAt: rows.find(row => row.addressId === values.savedAddressId)?.updatedAt }), resultMessage: () => 'savedAddressSelected',
      fields: [{ name: 'savedAddressId', label: 'savedAddresses', type: 'select', value: initial ?? '',
        options: rows.map(row => ({ value: String(row.addressId), text: name(row) })) },
        { name: 'reason', label: 'reason', required: false }],
    }));
  }));
  append(section, el('p', {}, context.t('savedAddressEffect')), load, output);
  return section;
}
