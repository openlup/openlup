import { storefrontAnchor } from '@openlup/platform/storefront';
import { accountPreferencePolicy } from '../../owned/renewal.config.ts';
import { documentCredentials } from '../purchase.ts';
import { handoffToCompletion } from '../../shared/checkout-credentials.ts';
import { requestPanel } from './support.ts';
import { act, createBrowserIdentifier, browserIdentifierUnavailable, actWithNewKey, isOperationValue, uncertainAction, type OperationValue } from '../api.ts';
import { currentRecoveryToken } from '../recovery-session.ts';
import type { PageContext } from '../context.ts';
import type { CopyKey } from '../../owned/copy.ts';
import { purchaseSummary } from '../../shared/checkout-browser.ts';
import { selectionEntryPath } from '../../shared/selection-entry.ts';
import { isRecord } from '../../shared/offer.ts';
import { careTarget, friendlyAccountError, orderFacts, refundFacts, orderTarget, readAccountData, readOrderDetail, requestCustomerOtp, resolvePostAuthDestination, safeAccountReturn, verifyCustomerOtp } from '../../shared/account-client.ts';
import type { PortalSubscription } from '../../shared/renewal-config.ts';
import { isPolish, routes } from '../../shared/routes.ts';
import { returnForm } from './destinations.ts';
import { downloadInvoice } from '../invoice-download.ts';
import { el, link, append, button } from '../dom.ts';
import { buyerCopy, buyerStatuses, dateText, invoiceView, orderView, recordView, showsDiagnostics, statusText } from '../buyer-view.ts';
import { actionForm, field, lockGroup, nativeActions, oneAtATime, readPanel, refusal, type FieldSpec, type FormSend } from '../forms.ts';

export function invoicesPage(context: PageContext): HTMLElement {
  const back = link(context.t('account'), routes.account[context.locale]);
  if (context.query.has('preferences')) return el('div', {}, el('h1', {}, context.t('accountPreferences')), back,
    profileEditor(context, readAccountData()), billingProfiles(context), communicationChoices(context), accountPreferences(context));
  const orderRef = context.query.get('orderRef');
  if (orderRef !== null) return el('div', {}, el('h1', {}, context.t('orders')), back, orderTasks(context, orderRef));
  const corrections = el('section', { 'data-invoice-corrections': '' });
  const buyer = el('section', { 'data-invoice-buyer': '' });
  // The buyer and the documents belong to one reference. Another one or a new lookup takes them off the page.
  const clear = () => { corrections.replaceChildren(); buyer.replaceChildren(); };
  return el('div', {}, el('h1', {}, context.t('orders')),
    showsDiagnostics(context) ? readPanel(context, 'orders', 'account.orders') : orderPortal(context),
    el('p', {}, context.t('sandboxInvoice')),
    lockGroup(actionForm(context, { operation: 'account.invoice', title: 'invoiceHistory', submit: 'read',
      fields: [{ name: 'orderRef', label: 'orderRef', onEdit: clear }], input: () => { clear(); return {}; }, async onSuccess(value) {
        if (!isOperationValue('account.invoice', value) || value.kind !== 'found') return;
        if (value.buyerSnapshot) append(buyer, el('h2', {}, context.t('invoiceBuyer')), recordView(context, value.buyerSnapshot));
        await showInvoiceActions(context, corrections, value.documents, value.orderId);
      } }), buyer, corrections),
    showsDiagnostics(context) && actionForm(context, {
      operation: 'account.invoice', title: 'invoices', submit: 'download',
      fields: [{ name: 'orderRef', label: 'orderRef' }, { name: 'documentRef', label: 'documentRef' }],
      onSuccess: value => { if (isRecord(value) && value.base64 !== undefined) downloadInvoice(value); },
      display: value => isRecord(value) ? { contentType: value.contentType, fileName: value.fileName } : value,
    }),
    link(context.t('account'), routes.account[context.locale]));
}

function correctionForm(context: PageContext, invoiceId: string): HTMLElement {
  const key = createBrowserIdentifier();
  const fieldset = el('fieldset');
  append(fieldset, actionForm(context, { title: 'invoiceCorrection', submit: 'save',
    fields: [{ name: 'reason', label: 'reason', type: 'textarea', maxLength: 500 },
      { name: 'requestedFields', label: 'correctionFields', required: false, maxLength: 500 },
      { name: 'note', label: 'note', type: 'textarea', required: false, maxLength: 500 }],
    async send({ body }) {
      fieldset.disabled = true;
      if (!key) { fieldset.disabled = false; return { ok: false, code: browserIdentifierUnavailable }; }
      const result = await act('account.invoiceCorrection', { invoiceId, reason: String(body.reason),
        requestedFields: String(body.requestedFields).split(',').map(value => value.trim()).filter(Boolean), note: String(body.note) || null }, key);
      fieldset.disabled = result.ok;
      return result;
    },
    answerView: result => result && uncertainAction(result) ? el('p', { role: 'status' }, isPolish(context.locale)
      ? 'Brak potwierdzenia. Ponów zgłoszenie bez zmiany danych.'
      : 'No confirmation. Retry with the same details.') : undefined,
    resultMessage: () => 'correctionRecorded',
    // The buyer quotes this reference to the store.
    display: value => showsDiagnostics(context) || !isRecord(value) ? value : { caseRef: value.eventId } }));
  return fieldset;
}

type SoldItem = NonNullable<NonNullable<OperationValue<'account.orders'>['order']>['items']>[number];

function orderTasks(context: PageContext, orderRef: string): HTMLElement {
  const section = el('section', { class: 'panel' }, context.t('loading'));
  const pl = isPolish(context.locale);
  async function load() {
    const result = await actWithNewKey('account.orders', { orderRef, includeItems: true });
    if (!section.isConnected) return;
    if (!result.ok || !isOperationValue('account.orders', result.value)
      || result.value.order?.orderId !== orderRef.toLowerCase()) {
      section.replaceChildren(refusal(context, result.ok ? 'starter_order_not_found' : result.code));
      return;
    }
    const { items, returns, status } = result.value.order;
    section.replaceChildren(el('h2', {}, orderRef), link(context.t('reload'), location.pathname + location.search));
    const documents = el('section', { 'data-order-documents': '' }, context.t('loading'));
    append(section, documents, requestPanel(context, orderRef), link(context.t('support'), routes.support[context.locale]));
    void showDocuments(context, orderRef, documents);
    if (!items || !returns) { append(section, refusal(context, 'host_binding_required')); return; }
    append(section, el('h2', {}, context.t('returns')), el('p', {}, context.t('returnIntentBody')));
    if (returns.length) {
      // The payment ledger belongs to the whole order. Do not assign a transfer
      // to a particular return just because its amount matches the request.
      const money = el('section', { 'data-return-settlement': '' }, context.t('loading'));
      append(section, money);
      void readOrderDetail(orderRef.toLowerCase(), context.locale).then(result => {
        if (!money.isConnected) return;
        const facts = result.ok ? refundFacts(result.value.order, context.locale) : [];
        money.replaceChildren(el('h3', {}, pl ? 'Rozliczenie zamówienia' : 'Order settlement'),
          ...facts.map(text => el('p', {}, text)));
        if (!facts.length) append(money, el('p', {}, pl ? 'Brak potwierdzenia refundacji.' : 'No refund confirmed.'));
      });
    }
    for (const request of returns) {
      const reason = context.config.returns.reasons.find(choice => choice.code === request.reasonCode);
      const next = request.receivedAt
        ? (pl ? 'Przyjęto towar. Sprawdź osobno status refundacji.' : 'Goods received. Check refund status separately.')
        : request.status === 'requested' ? (pl ? 'Poczekaj na decyzję sklepu.' : 'Wait for the store’s decision.')
        : request.status === 'approved' ? (pl ? 'Postępuj zgodnie z instrukcjami zwrotu od sklepu.' : 'Follow the store’s return instructions.')
        : (pl ? 'W razie pytań skontaktuj się ze sklepem.' : 'Contact the store with any questions.');
      append(section, el('article', { 'data-return-id': request.returnRequestId },
        el('p', { 'data-return-status': '' }, statusText(context, 'return', request.status), ' · ' + request.returnRequestId),
        el('p', {}, reason?.label[context.locale] ?? request.reasonCode),
        ...request.lines.map(line => el('p', {}, line.sku, ' × ', line.quantity, ' · ', context.t('orderItemRef'), ' ', line.orderItemId)),
        el('p', { 'data-return-next': '' }, next),
        request.receivedAt ? el('time', { datetime: request.receivedAt }, dateText(context, request.receivedAt, true)) : null));
    }
    if (!items.length) {
      append(section, ['paid', 'fulfilled'].includes(status) ? refusal(context, 'starter_order_items_unavailable')
        : el('p', {}, pl ? 'Zwrot i ponowny zakup wymagają opłaconego zamówienia.' : 'Returns and repeat purchases require a paid order.'));
      return;
    }
    for (const item of items) append(section, paidItem(context, orderRef, item));
    // The existing cart route revalidates the whole selection and asks before replacing a draft.
    const quantities = new Map<string, number>();
    for (const { sku, quantity } of items) {
      if (!sku) { append(section, refusal(context, 'starter_order_items_unavailable')); return; }
      quantities.set(sku, (quantities.get(sku) ?? 0) + quantity);
    }
    try {
      const path = selectionEntryPath(context.locale, { mode: 'one_time',
        lines: Array.from(quantities, ([sku, quantity]) => ({ sku, quantity })) });
      append(section, el('a', { href: path, 'data-order-again': '' }, pl
        ? 'Kup ponownie jako pojedyncze produkty · sprawdź koszyk' : 'Order again as individual one-time items · review cart'));
    } catch { append(section, refusal(context, 'starter_order_items_unavailable')); }
  }
  void load();
  return section;
}

function paidItem(context: PageContext, orderRef: string, item: SoldItem) {
  const { orderItemId, quantity, requestKey } = item;
  const section = el('article', { 'data-paid-item': orderItemId },
    el('h3', {}, item.sku ?? context.t('orderItemRef'), ' × ', quantity, item.box ? ' · ' + item.box : ''), el('p', {}, context.t('orderItemRef'), ' ', orderItemId));
  if (!requestKey || !context.config.returns.reasons.length) {
    append(section, el('p', {}, isPolish(context.locale) ? 'W sprawie dalszych zwrotów skontaktuj się ze sklepem.'
      : 'Contact the store about further returns.'), context.config.supportEmail ?? context.t('supportContactAbsent'));
    return section;
  }
  append(section, returnForm(context, { orderRef, orderItemId, quantity, requestKey }));
  return section;
}

async function showDocuments(context: PageContext, orderRef: string, section: HTMLElement) {
  const result = await actWithNewKey('account.invoice', { orderRef });
  if (!section.isConnected) return;
  if (!result.ok || !isOperationValue('account.invoice', result.value) || result.value.kind !== 'found'
    || result.value.orderId.toLowerCase() !== orderRef.toLowerCase()) {
    section.replaceChildren(refusal(context, result.ok ? 'starter_invoice_unknown' : result.code));
    return;
  }
  const { buyerSnapshot, documents } = result.value;
  section.replaceChildren(el('h2', {}, context.t('sandboxInvoice')));
  if (documents.length && buyerSnapshot) append(section, el('h3', {}, context.t('invoiceBuyer')), recordView(context, buyerSnapshot));
  await showInvoiceActions(context, section, documents, orderRef);
}

type InvoiceHistory = Extract<OperationValue<'account.invoice'>, { kind: 'found' }>;

async function showInvoiceActions(context: PageContext, section: HTMLElement, documents: InvoiceHistory['documents'], orderRef: string) {
  if (!documents.length) { append(section, el('p', {}, isPolish(context.locale) ? 'Brak dokumentów.' : 'No documents available.')); return; }
  const panels = documents.map(document => {
    const { documentRef, invoiceRef, downloadAvailable, isCurrent, status } = document;
    const panel = el('div', {}, el('h3', {}, invoiceRef, ' · ', statusText(context, 'invoice', status)), invoiceView(context, document));
    if (downloadAvailable) append(panel, actionForm(context, { submit: 'download', success: 'downloaded',
      send: () => actWithNewKey('account.invoice', { orderRef, documentRef }), onSuccess: downloadInvoice,
      display: value => isRecord(value) ? value.fileName : null }));
    append(section, panel);
    return { panel, documentRef, isCurrent };
  });
  const account = await readAccountData();
  if (!panels[0]?.panel.isConnected) return;
  const events = account.ok && account.value.accountEvents;
  if (!events) {
    append(section, refusal(context, account.ok ? 'starter_account_data_unavailable' : account.code));
    return;
  }
  for (const { panel, documentRef, isCurrent } of panels) {
    const receipt = events.find(event => event.eventType === 'customer.invoice_correction_requested'
      && event.entityId === documentRef && typeof event.eventId === 'string');
    if (receipt) append(panel, el('p', {}, context.t('correctionRecorded'), ' ', String(receipt.eventId)));
    else if (isCurrent) append(panel, correctionForm(context, documentRef));
  }
}

export function billingProfiles(context: PageContext): HTMLElement {
  const book = el('div', { 'data-billing-book': '', 'aria-live': 'polite' }), receipt = el('div', { role: 'status', 'aria-live': 'polite' });
  const list = { receipt, onSuccess: show };
  const section = el('section', { class: 'panel', 'data-billing-profiles': '' }, el('h2', {}, context.t('billing')),
    el('p', {}, context.t('billingEffect')), el('p', {}, context.t('billingCommitNote')));
  function show(value: unknown) {
    if (!section.isConnected || !isRecord(value) || !Array.isArray(value.ordererProfiles)) return;
    book.replaceChildren();
    for (const row of value.ordererProfiles) {
      if (!isRecord(row) || typeof row.profileId !== 'string') continue;
      append(book, el('article', { 'data-billing-profile': row.profileId }, el('h3', {}, String(row.label || row.fullName)), recordView(context, row),
        form(row), actionForm(context, { operation: 'account.billing', submit: 'billingDelete', ...list,
          input: () => ({ action: 'delete', profileId: row.profileId }) })));
    }
    if (!book.children.length) append(book, el('p', {}, buyerCopy.nothingSaved[context.locale]));
  }
  function form(row: Record<string, unknown> = {}) {
    const fields: FieldSpec[] = [
      ...(['label', 'fullName', 'email', 'phone', 'companyName', 'taxId', 'companyIdentitySource', 'companyIdentityEvidenceHash'] as const).map(name => ({ name,
        label: ({ label: 'savedAddressLabel', fullName: 'billingName', email: 'email', phone: 'phone', companyName: 'addressCompany', taxId: 'addressTaxId', companyIdentitySource: 'billingSource', companyIdentityEvidenceHash: 'billingEvidence' } as const)[name],
        type: name === 'email' ? 'email' as const : 'text' as const, value: typeof row[name] === 'string' ? String(row[name]) : '',
        required: ['fullName', 'email'].includes(name), maxLength: ({ label: 120, fullName: 200, email: 320, phone: 64, companyName: 200, taxId: 64, companyIdentitySource: 120, companyIdentityEvidenceHash: 160 } as const)[name] })),
      { name: 'companyVerificationLevel', label: 'billingVerification', type: 'select', required: false, value: String(row.companyVerificationLevel || ''), options: [
        ['', 'billingUnspecified'], ['registry_verified', 'billingRegistry'], ['provider_verified', 'billingProvider'], ['manual_unverified', 'billingManual'], ['invalid', 'billingInvalid'],
      ].map(([value, key]) => ({ value: value!, text: context.t(key as CopyKey) })) },
      { name: 'isDefault', label: 'addressDefault', type: 'checkbox', required: false },
    ];
    const result = actionForm(context, { operation: 'account.billing', title: row.profileId ? 'billingEdit' : 'billingAdd', submit: 'save', fields, ...list,
      input: () => ({ action: 'upsert', ...(row.profileId ? { profileId: row.profileId } : {}) }),
      transform: values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === '' && !['fullName', 'email'].includes(key) ? null : value])) });
    if (row.isDefault) result.querySelector<HTMLInputElement>('[name=isDefault]')!.checked = true;
    return result;
  }
  append(section, lockGroup(actionForm(context, { operation: 'account.billing', submit: 'billingLoad', ...list, input: () => ({ action: 'read' }) }), receipt, book, form()),
    el('p', {}, context.t('defaultsEffect')), actionForm(context, { operation: 'account.defaults', submit: 'defaultsRead', fields: [
      { name: 'checkoutKind', label: 'purchaseMode', type: 'select', options: [{ value: 'one_time', text: context.t('oneTime') }, { value: 'subscription_initial', text: context.t('subscription') }] },
    ] }));
  return section;
}

export function communicationChoices(context: PageContext): HTMLElement {
  const output = el('div', { role: 'status' }, context.t('loading'));
  const section = el('section', { class: 'panel', 'data-newsletter': '' }, el('h2', {}, context.t('communication')),
    el('h3', {}, context.t('newsletter')), output);
  const withdraw = button(context.t('withdraw'), () => refresh(true));
  async function refresh(submit = false) {
    withdraw.disabled = true;
    const result = await actWithNewKey('account.consent', submit ? { purpose: 'marketing_newsletter', granted: false } : {});
    if (!section.isConnected) return;
    if (!result.ok || !result.value) {
      output.replaceChildren(refusal(context, result.ok ? 'host_binding_required' : result.code));
    } else {
      const state = result.value.marketingNewsletter.state;
      const labels = { denied: ['Withdrawn', 'Wycofano'], suppressed: ['Blocked', 'Zablokowano'],
        unknown: ['No recorded choice', 'Brak zapisanej decyzji'], granted: ['Granted', 'Udzielono'] };
      output.replaceChildren(el('span', { 'data-consent-state': state }, labels[state][isPolish(context.locale) ? 1 : 0]));
    }
    withdraw.disabled = false;
  }
  append(section, withdraw, link(context.t('support'), routes.support[context.locale]));
  void refresh();
  return section;
}

export function addressForm(context: PageContext, row: PortalSubscription, send: FormSend): HTMLElement {
  const needsSubdivision = context.config.market.country === 'US' || context.config.purchase.taxBasis === 'tax_exclusive';
  return actionForm(context, {
    send, title: 'changeAddress', submit: 'save',
    resultMessage: addressOutcomeMessage,
    fields: [
      { name: 'recipientName', maxLength: context.config.purchase.inputLimits.text, label: 'firstName' },
      { name: 'line1', maxLength: context.config.purchase.inputLimits.text, label: 'address' },
      { name: 'line2', maxLength: context.config.purchase.inputLimits.text, label: 'address2', required: false },
      { name: 'postalCode', maxLength: context.config.purchase.inputLimits.postalCode, label: 'postalCode' },
      { name: 'city', maxLength: context.config.purchase.inputLimits.text, label: 'city' },
      ...(needsSubdivision
        ? [{ name: 'subdivisionCode', anchor: storefrontAnchor.field.address_region, label: { label: isPolish(context.locale) ? 'Stan / region' : 'State' }, maxLength: 16, required: true }]
        : []),
      { name: 'phone', maxLength: context.config.purchase.inputLimits.phone, label: 'phone', type: 'tel' },
    ], input: () => ({ ...careTarget(row), countryCode: context.config.market.country }),
  });
}

export function addressOutcomeMessage(value: unknown): CopyKey | undefined {
  if (!isRecord(value)) return undefined;
  return value.outcome === 'applied' ? 'addressApplied'
    : value.outcome === 'applied_from_next_parcel' ? 'addressNextParcel' : undefined;
}

export function authPage(context: PageContext): HTMLElement {
  const pl = isPolish(context.locale);
  const customerOtpEnabled = context.capabilities?.auth.customerOtp ?? true;
  const socialProviders = context.capabilities?.auth.socialProviders ?? [];
  const nextDestination = () => resolvePostAuthDestination(context.locale, context.query.get('returnTo'), currentRecoveryToken());
  const finish = () => { context.navigate(nextDestination()); };
  const sendOtpLabel = pl ? 'Wyślij 6-cyfrowy kod logowania' : 'Send 6-digit sign-in code';
  const otpSent = pl
    ? 'Jeśli istnieje konto dla tego adresu, wysłano 6-cyfrowy kod (ważny 10 minut).'
    : 'If an account exists for that email, a 6-digit code was sent (valid for 10 minutes).';
  const otpLocked = pl
    ? 'Zbyt wiele błędnych prób. Odczekaj przed wygenerowaniem nowego kodu.'
    : 'Too many incorrect attempts. Request a new code after waiting.';
  let primaryEmailInput: HTMLInputElement | undefined;
  const fallbackEmail = { current: undefined as HTMLInputElement | undefined };

  let otpSection: HTMLElement | null = null;
  if (customerOtpEnabled) {
    const otpStatus = el('p', { class: 'notice', 'data-otp-status': '', role: 'status', 'aria-live': 'polite' });
    otpStatus.hidden = true;
    const showOtpMessage = (text: string, isError: boolean) => {
      otpStatus.className = isError ? 'refusal' : 'notice';
      otpStatus.setAttribute('role', isError ? 'alert' : 'status');
      otpStatus.textContent = text;
      otpStatus.hidden = false;
    };
    const emailItem = field(context, {
      name: 'email', maxLength: context.config.purchase.inputLimits.email, label: 'email', type: 'email',
      autocomplete: 'email', anchor: storefrontAnchor.field.email, demo: 'customer@example.test',
      onEdit: value => { if (fallbackEmail.current) fallbackEmail.current.value = value; },
    });
    primaryEmailInput = emailItem.control as HTMLInputElement;
    const sendOtpButton = el('button', { type: 'submit', [storefrontAnchor.attribute.action]: storefrontAnchor.action.sign_in }, sendOtpLabel);
    let cooldownTimer: number | undefined;
    let cooldownLeft = 0;
    context.onDispose(() => { if (cooldownTimer !== undefined) window.clearTimeout(cooldownTimer); });
    const tickCooldown = () => {
      if (cooldownLeft <= 0) {
        sendOtpButton.disabled = false;
        sendOtpButton.textContent = sendOtpLabel;
        return;
      }
      sendOtpButton.disabled = true;
      sendOtpButton.textContent = `${pl ? 'Ponowne wysłanie za' : 'Send a new code in'} ${cooldownLeft}s`;
      cooldownLeft -= 1;
      cooldownTimer = window.setTimeout(tickCooldown, 1000);
    };
    const codeItem = field(context, {
      name: 'code', label: { label: pl ? 'Kod 6-cyfrowy' : '6-digit code' }, type: 'text',
      maxLength: 6, pattern: '\\d{6}', autocomplete: 'one-time-code',
    });
    const codeInput = codeItem.control as HTMLInputElement;
    codeInput.setAttribute('inputmode', 'numeric');
    codeInput.addEventListener('input', () => { codeInput.value = codeInput.value.replace(/\D/gu, '').slice(0, 6); });
    const verifyOtpButton = el('button', { type: 'submit' }, pl ? 'Zweryfikuj 6-cyfrowy kod' : 'Verify 6-digit code');
    const verifyOtpForm = el('form', { class: 'action-form', 'data-otp-verify-form': '' },
      codeItem.wrapper, el('div', { class: 'actions' }, verifyOtpButton));
    verifyOtpForm.hidden = true;
    const requestOtpForm = el('form', { class: 'action-form', 'data-otp-request-form': '' },
      emailItem.wrapper, el('div', { class: 'actions' }, sendOtpButton));
    otpSection = el('section', { class: 'panel', 'data-testid': 'customer-otp-auth' }, otpStatus, requestOtpForm, verifyOtpForm);
    requestOtpForm.addEventListener('submit', event => {
      event.preventDefault();
      if (sendOtpButton.disabled || !requestOtpForm.isConnected || !requestOtpForm.reportValidity()) return;
      sendOtpButton.disabled = true;
      void requestCustomerOtp(primaryEmailInput!.value.trim()).then(result => {
        if (!otpSection?.isConnected) return;
        if (result.ok) {
          showOtpMessage(otpSent, false);
          verifyOtpForm.hidden = false;
          sendOtpButton.removeAttribute(storefrontAnchor.attribute.action);
          verifyOtpButton.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.sign_in);
          if (cooldownTimer !== undefined) window.clearTimeout(cooldownTimer);
          cooldownLeft = 30;
          tickCooldown();
        } else {
          sendOtpButton.disabled = false;
          showOtpMessage(result.status === 429 && result.retryAfterSeconds
            ? `${otpLocked} (${result.retryAfterSeconds}s)`
            : friendlyAccountError(result.code, context.locale), true);
        }
      }).catch(() => {
        if (!otpSection?.isConnected) return;
        sendOtpButton.disabled = false;
        showOtpMessage(friendlyAccountError('starter_transport_unavailable', context.locale), true);
      });
    });
    verifyOtpForm.addEventListener('submit', event => {
      event.preventDefault();
      if (verifyOtpForm.hidden || verifyOtpButton.disabled || !verifyOtpForm.isConnected || !verifyOtpForm.reportValidity()) return;
      verifyOtpButton.disabled = true;
      void verifyCustomerOtp(primaryEmailInput!.value.trim(), codeInput.value.trim()).then(result => {
        if (!otpSection?.isConnected) return;
        if (result.ok) {
          finish();
        } else {
          verifyOtpButton.disabled = false;
          showOtpMessage(result.code === 'otp_locked' ? otpLocked : friendlyAccountError(result.code, context.locale), true);
        }
      }).catch(() => {
        if (!otpSection?.isConnected) return;
        verifyOtpButton.disabled = false;
        showOtpMessage(friendlyAccountError('starter_transport_unavailable', context.locale), true);
      });
    });
  }

  const socialSection = socialProviders.length > 0
    ? el('section', { class: 'panel', 'data-testid': 'customer-social-auth' },
      el('h2', {}, pl ? 'Kontynuuj z połączonym kontem' : 'Continue with a connected account'),
      el('div', { class: 'actions' }, ...socialProviders.map(provider => el('a', {
        class: 'button-link secondary',
        href: `/api/auth/oauth/${encodeURIComponent(provider.id)}/start?next=${encodeURIComponent(nextDestination())}`,
      }, provider.label))))
    : null;

  const fallbackRequestForm = actionForm(context, {
    operation: 'auth.request', submit: 'sendSignIn', success: 'codeRequested',
    fields: [{
      name: 'email', maxLength: context.config.purchase.inputLimits.email,
      label: customerOtpEnabled ? { label: pl ? 'Adres e-mail dla linku logowania' : 'Email for sign-in link' } : 'email',
      type: 'email',
      ...(customerOtpEnabled ? {} : { demo: 'customer@example.test', anchor: storefrontAnchor.field.email }),
      onEdit: value => { if (primaryEmailInput) primaryEmailInput.value = value; },
    }],
  });
  fallbackEmail.current = fallbackRequestForm.querySelector<HTMLInputElement>('input[name="email"]') ?? undefined;
  const fallbackVerifyForm = actionForm(context, {
    operation: 'auth.verify', submit: 'verifyOtp',
    ...(customerOtpEnabled ? {} : { submitAnchor: storefrontAnchor.action.sign_in }),
    onSuccess: finish,
    fields: [{ name: 'token', label: 'otp', type: 'password', maxLength: 43 }],
  });
  const tokenFallback = customerOtpEnabled
    ? el('details', { class: 'panel', open: true },
      el('summary', {}, pl ? 'Lub zaloguj się tokenem bezpośrednim' : 'Or sign in with a direct token'),
      fallbackRequestForm, fallbackVerifyForm)
    : el('div', {}, fallbackRequestForm, fallbackVerifyForm);

  return el('div', {},
    el('h1', {}, context.t('signIn')),
    el('p', {}, customerOtpEnabled
      ? (pl ? 'Wpisz swój adres e-mail, aby otrzymać 6-cyfrowy kod logowania.' : 'Enter your email address to receive a 6-digit sign-in code.')
      : (pl ? 'Wpisz swój adres e-mail, aby otrzymać kod logowania.' : 'Enter your email address to receive a sign-in code.')),
    otpSection,
    socialSection,
    tokenFallback,
    nativeActions(context, ['N10']));
}

export function callbackPage(context: PageContext): HTMLElement {
  return el('div', {}, el('h1', {}, context.t('authCallback')),
    el('p', {}, context.t('authCallbackBody')),
    actionForm(context, {
      operation: 'auth.callback', submit: 'continue',
      onSuccess: () => { if (currentRecoveryToken()) context.navigate(routes.repair[context.locale]);
        else { const path = context.query.get('returnTo'); context.navigate(path && (path === routes.account[context.locale] || path.startsWith(routes.account[context.locale] + '?')) ? path : routes.account[context.locale]); } },
      input: () => ({ token: context.query.get('token') ?? '', state: context.query.get('state') ?? '' }),
    }), link(context.t('account'), routes.account[context.locale]));
}

/** Only an application-local owned account path survives the sign-in trip. */
export function accountReturn(context: PageContext): string {
  return safeAccountReturn(context.locale, context.query.toString());
}

/** The owned pending order supplies the target; the actor port decides recoverability. */
export function orderPortal(context: PageContext): HTMLElement {
  const output = el('div', { 'aria-live': 'polite' });
  const tasks = (orderRef: string) => el('a', { 'data-order-tasks': '', href: routes.invoices[context.locale] + '?' + new URLSearchParams({ orderRef }) },
    isPolish(context.locale) ? 'Faktury, zwroty i ponowny zakup' : 'Invoices, returns and order again');
  const target = orderTarget(context.query);
  const detail = el('div', { 'aria-live': 'polite' });
  const refresh = () => oneAtATime(reload, read), reload = button(context.t('reload'), refresh);
  if (target) void readOrderDetail(target, context.locale).then(result => {
    if (!result.ok) { append(detail, refusal(context, result.code)); return; }
    append(detail, el('h3', {}, target), tasks(target), ...orderFacts(result.value.order, context.locale, showsDiagnostics(context) ? {} : {
      status: value => Object.hasOwn(buyerStatuses.parcel, value) ? statusText(context, 'parcel', value) : undefined, when: value => dateText(context, value, true) }).map(text => el('p', {}, text)));
  });
  const section = el('section', { class: 'panel', 'data-account-orders': '' }, el('h2', {}, context.t('orders')),
    detail, lockGroup(reload, output));
  async function read() {
    const result = await actWithNewKey('account.orders', {});
    output.replaceChildren();
    if (!result.ok) { append(output, refusal(context, result.code)); return; }
    if (!isRecord(result.value) || !Array.isArray(result.value.orders)) return;
    if (!result.value.orders.length) append(output, el('p', {}, buyerCopy.noOrders[context.locale]));
    for (const order of result.value.orders) {
      if (!isRecord(order) || typeof order.orderId !== 'string') continue;
      const orderRef = order.orderId;
      const summary = purchaseSummary(order, context.locale);
      const card = el('article', { class: 'panel', 'data-order': order.orderId }, el('h3', {}, link(orderRef, routes.account[context.locale] + '?order=' + encodeURIComponent(orderRef))),
        orderView(context, summary.details), ...summary.lines.map(line => el('p', {}, line.text)),
        ...refundFacts(order, context.locale).map(text => el('p', {}, text)));
      append(card, el('a', { 'data-order-detail': '', href: routes.account[context.locale] + '?' + new URLSearchParams({ order: orderRef }) },
        isPolish(context.locale) ? 'Szczegóły zamówienia i dostawa' : 'Order details and delivery'), ' · ', tasks(orderRef));
      if (order.recoverableCheckout === true) append(card, actionForm(context, { operation: 'checkout.recoveryStart', submit: 'completeOrderPayment',
        input: () => ({ orderRef: order.orderId }), onSuccess(value) {
          if (!isRecord(value)) return;
          const token = value.token;
          if (value.recoverable === true && typeof token === 'string') {
            handoffToCompletion(documentCredentials, context.config.id, { orderRef, token },
              routes.completion[context.locale], path => { location.assign(path); });
          } else context.navigate(value.fallback === 'fresh_checkout' ? routes.builder[context.locale] : routes.account[context.locale]);
        } }));
      append(output, card);
    }
  }
  void refresh(); return section;
}

export function profileEditor(context: PageContext, initialAccount: ReturnType<typeof readAccountData>): HTMLElement {
  const output = el('div', { 'aria-live': 'polite' }), receipt = el('div', { role: 'status', 'aria-live': 'polite' });
  const section = el('section', { class: 'panel', 'data-profile-editor': '' }, el('h2', {}, context.t('editProfile')), receipt, output);
  function show(value: unknown) {
    if (!section.isConnected || !isRecord(value) || !isRecord(value.profile)) return;
    const { profile } = value;
    output.replaceChildren();
    append(output, el('p', {}, `${context.t('email')}: ${String(profile.email ?? '')}`),
      actionForm(context, { operation: 'account.profile', submit: 'save', receipt, onSuccess: show, fields: [
        { name: 'firstName', label: 'firstName', required: false, maxLength: 80, value: String(profile.firstName ?? '') },
        { name: 'lastName', label: 'lastName', required: false, maxLength: 80, value: String(profile.lastName ?? '') },
        { name: 'phone', label: 'phone', required: false, type: 'tel', maxLength: 30, value: String(profile.phone ?? '') }] }));
  }
  void initialAccount.then(result => {
    if (result.ok && isRecord(result.value.profile)) show(result.value);
    else append(output, refusal(context, result.ok ? 'customer_session_required' : result.code));
  });
  return section;
}

export function accountPreferences(context: PageContext): HTMLElement {
  const book = el('div', { 'data-address-book': '', 'aria-live': 'polite' }), receipt = el('div', { role: 'status', 'aria-live': 'polite' });
  const list = { receipt, onSuccess: showBook };
  const section = el('section', { id: 'account-preferences', class: 'panel' }, el('h2', {}, context.t('accountPreferences')),
    el('p', {}, context.t('preferencesEffect')), el('p', {}, context.t('savedAddressCommitNote')));
  const addressFields = (row: Record<string, unknown> = {}): FieldSpec[] => {
    const text = (name: string) => typeof row[name] === 'string' ? String(row[name]) : '';
    return [{ name: 'kind', label: 'addressKind', type: 'select', value: text('kind') || 'shipping', options: [
      { value: 'shipping', text: context.t('addressShipping') }, { value: 'billing', text: context.t('addressBilling') }, { value: 'both', text: context.t('addressBoth') }] },
      ...(['label', 'recipientName', 'contactPhone', 'companyName', 'taxId', 'line1', 'line2', 'city', 'postalCode', 'country', 'deliveryNotes', 'courierInstructions'] as const).map(name => ({ name,
        label: ({ label: 'savedAddressLabel', recipientName: 'savedRecipientName', contactPhone: 'phone', companyName: 'addressCompany', taxId: 'addressTaxId', line1: 'address', line2: 'address2',
          city: 'city', postalCode: 'postalCode', country: 'country', deliveryNotes: 'deliveryNotes', courierInstructions: 'courierInstructions' } as const)[name],
        value: text(name) || (name === 'country' ? context.config.market.country : ''), maxLength: ['deliveryNotes', 'courierInstructions'].includes(name) ? 500 : 240,
        required: ['line1', 'city', 'postalCode', 'country'].includes(name) })),
      { name: 'isDefault', label: 'addressDefault', type: 'checkbox', required: false, value: row.isDefault ? 'true' : '' }];
  };
  function showBook(value: unknown) {
    if (!section.isConnected || !isRecord(value) || !Array.isArray(value.addresses)) return;
    book.replaceChildren();
    for (const row of value.addresses) {
      if (!isRecord(row) || typeof row.addressId !== 'string') continue;
      const article = el('article', { 'data-saved-address': row.addressId }, el('h3', {}, String(row.label || row.line1)), recordView(context, row));
      append(article, addressFormFor(row), actionForm(context, { operation: 'account.addresses', submit: 'deleteSavedAddress', ...list,
        input: () => ({ action: 'delete', addressId: row.addressId }) }));
      append(book, article);
    }
    if (!book.children.length) append(book, el('p', {}, context.t('savedAddressNone')));
  }
  function addressFormFor(row?: Record<string, unknown>) {
    const form = actionForm(context, { operation: 'account.addresses', title: row ? 'editSavedAddress' : 'addSavedAddress', submit: 'save', fields: addressFields(row), ...list,
      transform: values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === '' && !['kind', 'line1', 'city', 'postalCode', 'country'].includes(key) ? null : value])),
      input: () => ({ action: 'upsert', ...(row ? { addressId: row.addressId } : {}) }) });
    if (row?.isDefault) form.querySelector<HTMLInputElement>('[name=isDefault]')!.checked = true;
    return form;
  }
  append(section, lockGroup(actionForm(context, { operation: 'account.addresses', submit: 'savedAddressLoad', ...list, input: () => ({ action: 'read' }) }), receipt, book, addressFormFor()));
  const scopes = [{ value: 'one_time', text: context.t('preferenceOneTime') }, { value: 'subscription', text: context.t('subscription') }, { value: 'any', text: context.t('preferenceAny') }];
  const payment = readPanel(context, 'paymentPreference', 'account.paymentPreference', { action: 'read' });
  const delivery = readPanel(context, 'deliveryPreference', 'account.deliveryPreference', { action: 'read' });
  // A saved change clears the details that were read before it.
  append(section, el('fieldset', { class: 'lock', 'data-payment-preferences': '' }, el('h3', {}, context.t('paymentPreference')),
    payment, actionForm(context, { operation: 'account.paymentPreference', submit: 'save', input: () => ({ action: 'save' }), onSuccess: () => payment.lastElementChild!.replaceChildren(), fields: [
      { name: 'scope', label: 'preferenceScope', type: 'select', options: scopes },
      { name: 'methodKind', label: 'payment', type: 'select', options: Object.entries(accountPreferencePolicy.methods).map(([key, value]) =>
        ({ value, text: context.t(key === 'card' ? 'preferenceCard' : key === 'instant' ? 'preferenceInstant' : 'preferenceTransfer') })) }] })),
    el('fieldset', { class: 'lock', 'data-delivery-preferences': '' }, el('h3', {}, context.t('deliveryPreference')), el('p', {}, context.t('lockerPreferenceEffect')),
      delivery, actionForm(context, { operation: 'account.deliveryPreference', submit: 'save', onSuccess: () => delivery.lastElementChild!.replaceChildren(), fields: [
        { name: 'scope', label: 'preferenceScope', type: 'select', options: scopes },
        { name: 'deliveryKind', label: 'deliveryPreference', type: 'select', options: [{ value: 'courier', text: context.t('preferenceCourier') }, { value: 'parcel-locker', text: context.t('preferenceLocker') }] },
        { name: 'providerKind', label: 'shipmentProvider', type: 'select', options: Object.entries(accountPreferencePolicy.providers).map(([key, value]) => ({ value, text: context.t(key === 'warehouse' ? 'preferenceWarehouse' : key === 'carrier' ? 'preferenceCarrier' : key === 'manual' ? 'preferenceManual' : 'preferenceSimulator') })) },
        { name: 'carrierKind', label: 'preferenceCarrierKind', value: 'demo-carrier' }, { name: 'carrierCode', label: 'preferenceCarrierCode', value: 'demo-courier' },
        { name: 'serviceCode', label: 'preferenceService', value: 'demo-standard' },
        ...(['pickupId', 'pickupName', 'pickupLine1', 'pickupPostalCode', 'pickupCity', 'pickupCountry'] as const).map(name => ({ name,
          label: ({ pickupId: 'pickupId', pickupName: 'pickupName', pickupLine1: 'address', pickupPostalCode: 'postalCode', pickupCity: 'city', pickupCountry: 'country' } as const)[name], required: false })),
      ], input: () => ({ action: 'save' }), transform: values => {
        const { pickupId, pickupName, pickupLine1, pickupPostalCode, pickupCity, pickupCountry, ...rest } = values;
        return { ...rest, pickupPoint: pickupId || pickupName ? { id: pickupId, name: pickupName,
          address: pickupLine1 || pickupPostalCode || pickupCity || pickupCountry ? { line1: pickupLine1, postalCode: pickupPostalCode, city: pickupCity, country: pickupCountry } : null } : null };
      } })));
  return section;
}
