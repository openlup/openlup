import { requestPanel } from './support.ts';
import type { PageContext } from '../context.ts';
import type { CopyKey } from '../../owned/copy.ts';
import { act, isOperationValue, uncertainAction } from '../api.ts';
import { returnInput } from '../../shared/account-operation-schemas.ts';
import { isPolish, messageDestinations, routes } from '../../shared/routes.ts';
import { nativeLimits, otherLimits, releaseLimits } from '../../shared/limits.ts';
import { append, el, link } from '../dom.ts';
import { showsDiagnostics, statusText } from '../buyer-view.ts';
import { actionForm, lockGroup, bundleOfferStatus, otherRefusal, readPanel, refusedAction, type FieldSpec } from '../forms.ts';

export function returnsPage(context: PageContext): HTMLElement {
  return el('div', {}, el('h1', {}, context.t('returns')),
    el('p', {}, context.t('returnsBody')),
    el('p', {}, context.t('returnIntentBody')),
    el('p', {}, `${context.t('returnDays')}: ${context.config.legal.returnsDays}`),
    returnForm(context),
    showsDiagnostics(context) && el('section', { class: 'panel' },
      otherRefusal(context, 'restockReturn')),
    link(context.t('terms'), routes.terms[context.locale]));
}

export function returnForm(context: PageContext, position?: { orderRef: string; orderItemId: string; quantity: number; requestKey: string }): HTMLElement {
  const references: FieldSpec[] = position ? [] : [
    { name: 'orderRef', label: 'orderRef' }, { name: 'orderItemId', label: 'orderItemRef' },
  ];
  const form = actionForm(context, { submit: 'requestReturn', success: 'returnSent', keep: true,
    fields: [...references, { name: 'reasonCode', label: 'reasonCode', type: 'select', options: context.config.returns.reasons.map(choice =>
      ({ value: choice.code, text: choice.label[context.locale] })) },
    { name: 'quantity', label: 'quantity', type: 'number', min: 1, ...(position ? { max: position.quantity, value: '1' } : {}) },
    { name: 'note', label: 'note', type: 'textarea', required: false }],
    async send({ body }) {
      const orderItemId = position?.orderItemId ?? String(body.orderItemId).toLowerCase();
      const input = returnInput.safeParse({ orderRef: position?.orderRef ?? body.orderRef, reasonCode: body.reasonCode,
        customerNote: body.note, lines: [{ orderItemId, quantity: body.quantity }] });
      if (!input.success) return { ok: false, code: 'starter_input_invalid' };
      // Keep the submitted values available for an unchanged retry after a lost reply.
      const fields = form.querySelectorAll('input, select, textarea');
      for (const field of fields) field.toggleAttribute('disabled', true);
      const result = await act('return.request', input.data, position?.requestKey ?? 'return-item-' + orderItemId);
      if (!uncertainAction(result)) for (const field of fields) field.toggleAttribute('disabled', false);
      return result;
    },
    answerView: result => result && !result.ok && uncertainAction(result) ? el('p', { role: 'status' }, result.code, ' ', isPolish(context.locale)
      ? 'Nie znamy wyniku. Ponów bez zmiany danych lub sprawdź stan.' : 'Outcome unknown. Retry unchanged or check current state.') : undefined,
    onSuccess(value) {
      if (position && isOperationValue('return.request', value)) {
        const pl = isPolish(context.locale);
        form.replaceWith(el('p', { role: 'status' }, statusText(context, 'return', value.status), ' · ', value.returnRequestId, ' · ',
          pl ? 'Sprawdź decyzję w historii zamówienia.' : 'Check the order history for the store’s decision.'));
      }
    },
  });
  return form;
}

export function termsPage(context: PageContext): HTMLElement {
  return el('article', { class: 'prose' }, el('h1', {}, context.t('terms')),
    el('p', {}, context.t('termsBody')),
    el('p', {}, context.t('termsOwn')),
    el('h2', {}, context.t('privacy')),
    el('p', {}, context.t('privacyBody')),
    el('h2', {}, context.t('subscription')),
    el('p', {}, context.t('subscriptionInvariant')),
    el('p', {}, context.t('sandboxOnly')),
    el('h2', {}, context.t('returns')),
    link(context.t('returns'), routes.returns[context.locale]));
}

export function reviewPage(context: PageContext): HTMLElement {
  const reference = { grant: context.query.get('grant') ?? '' };
  const saved = readPanel(context, 'review', 'review.read', reference), clear = () => { saved.lastElementChild!.replaceChildren(); };
  return el('div', {}, el('h1', {}, context.t('review')),
    el('p', {}, context.t('reviewBody')),
    lockGroup(saved, actionForm(context, {
      operation: 'review.submit', submit: 'submitReview', success: 'reviewSent',
      onSuccess: clear, // The form shows the new review. What was read before it is older.
      fields: [
        { name: 'grant', label: 'reviewGrant', value: reference.grant, maxLength: 1024, onEdit: value => { reference.grant = value; clear(); } },
        { name: 'rating', label: 'rating', type: 'number', min: 1, max: 5, value: '5' },
        { name: 'comment', label: 'comment', type: 'textarea', required: false },
      ],
    })), otherRefusal(context, 'reviewMedia'));
}

export function unsubscribePage(context: PageContext): HTMLElement {
  if (context.route.key === 'legacyUnsubscribe') {
    return el('div', {}, el('h1', {}, context.t('legacyUnsubscribe')),
      el('p', {}, context.t('legacyBody')), otherRefusal(context, 'legacyUnsubscribe'));
  }
  return el('div', {}, el('h1', {}, context.t('unsubscribe')),
    el('p', {}, context.t('unsubscribeBody')),
    actionForm(context, {
      operation: 'unsubscribe.apply', submit: 'unsubscribeAction', success: 'unsubscribed',
      input: () => ({ token: context.query.get('token') ?? '' }),
    }));
}

export function supportPage(context: PageContext): HTMLElement {
  return el('div', {}, el('h1', {}, context.t('support')),
    el('p', {}, context.t('supportBody')),
    el('p', {}, isPolish(context.locale) ? 'Sam kontakt nie rejestruje zgłoszenia.' : 'Contact details alone do not submit a request.'),
    requestPanel(context),
    el('p', { 'data-support-contact': '' }, context.config.supportEmail ?? context.t('supportContactAbsent')),
    link(context.t('account'), routes.account[context.locale]));
}

export function trackingPage(context: PageContext): HTMLElement {
  return el('div', {}, el('h1', {}, context.t('tracking')),
    el('p', {}, context.t('trackingBody')),
    actionForm(context, {
      operation: 'tracking.read', submit: 'lookup',
      fields: [{ name: 'shipmentRef', label: 'shipmentRef', value: context.query.get('shipment') ?? '' }],
      input: () => ({ grant: context.query.get('grant') ?? '' }),
    }));
}

const destinationLabels: Record<string, CopyKey> = {
  builder: 'builder', account: 'account', repair: 'repair', completion: 'completion',
  returns: 'returns', terms: 'terms', invoices: 'invoices', admin: 'admin',
  unsubscribe: 'unsubscribe', legacyUnsubscribe: 'legacyUnsubscribe', auth: 'signIn',
  support: 'support', tracking: 'tracking', review: 'review',
};

export function destinationsPage(context: PageContext): HTMLElement {
  const list = el('table', {}, el('thead', {}, el('tr', {},
    el('th', { scope: 'col' }, context.t('actionRef')),
    ...context.config.market.locales.map(locale => el('th', { scope: 'col' }, context.t(({ en: 'languageEnglish', pl: 'languagePolish' } as const)[locale]))))));
  const body = el('tbody');
  for (const destination of messageDestinations) {
    append(body, el('tr', {}, el('th', { scope: 'row' }, destination.id),
      ...context.config.market.locales.map(locale => el('td', {},
        link(context.t(destinationLabels[destination.route] ?? 'open'),
          routes[destination.route][locale] + (destination.query ? `?${destination.query}` : '') + (destination.hash ? `#${destination.hash}` : ''))))));
  }
  append(list, body);
  return el('div', {}, el('h1', {}, context.t('destinations')),
    el('p', {}, context.t('destinationsBody')), el('div', { class: 'table-wrap' }, list));
}

export function limitsPage(context: PageContext): HTMLElement {
  const table = el('table', {}, el('thead', {}, el('tr', {},
    el('th', { scope: 'col' }, context.t('limitAction')),
    el('th', { scope: 'col' }, context.t('limitCode')),
    el('th', { scope: 'col' }, context.t('limitReason')))));
  const body = el('tbody');
  for (const limit of nativeLimits) {
    append(body, el('tr', {},
      el('th', { scope: 'row' }, limit.id, ...limit.actions.map(action => refusedAction(context, action))),
      el('td', {}, el('code', {}, limit.code)), el('td', {}, limit.explanation[context.locale])));
  }
  for (const [key, code] of Object.entries(otherLimits)) {
    append(body, el('tr', {}, el('th', { scope: 'row' }, context.t(key as CopyKey)),
      el('td', {}, el('code', {}, code)), el('td', {}, context.t('notSubmitted'))));
  }
  append(table, body);
  return el('div', {}, el('h1', {}, context.t('limits')),
    el('p', { class: 'notice' }, context.t('sandboxOnly')),
    bundleOfferStatus(context),
    ...releaseLimits.map(key => el('p', {}, context.t(key))),
    el('div', { class: 'table-wrap' }, table),
    readPanel(context, 'bindingStatus', 'application.status'));
}
