import { storefrontAnchor } from '@openlup/platform/storefront';
import { accountPreferencePolicy } from '../../owned/renewal.config.ts';
import { documentCredentials } from '../purchase.ts';
import { handoffToCompletion } from '../../shared/checkout-credentials.ts';
import { actWithNewKey } from '../api.ts';
import { currentRecoveryToken } from '../recovery-session.ts';
import type { PageContext } from '../context.ts';
import type { CopyKey } from '../../owned/copy.ts';
import { purchaseSummary } from '../../shared/checkout-browser.ts';
import { isRecord } from '../../shared/offer.ts';
import { careTarget, orderFacts, orderTarget, readAccountData, readOrderDetail, safeAccountReturn } from '../../shared/account-client.ts';
import type { PortalSubscription } from '../../shared/renewal-config.ts';
import { isPolish, routes } from '../../shared/routes.ts';
import { downloadInvoice } from '../invoice-download.ts';
import { el, link, append, button, renderValue } from '../dom.ts';
import { actionForm, nativeActions, readPanel, refusal, type FieldSpec, type FormSend } from '../forms.ts';

export function invoicesPage(context: PageContext): HTMLElement {
  const corrections = el('section', { 'data-invoice-corrections': '' });
  const buyer = el('section', { 'data-invoice-buyer': '' });
  return el('div', {}, el('h1', {}, context.t('orders')),
    readPanel(context, 'orders', 'account.orders'),
    el('p', {}, context.t('sandboxInvoice')),
    actionForm(context, { operation: 'account.invoice', title: 'invoiceHistory', submit: 'read',
      fields: [{ name: 'orderRef', label: 'orderRef' }], onSuccess(value) {
        corrections.replaceChildren(); buyer.replaceChildren();
        if (isRecord(value) && isRecord(value.buyerSnapshot)) append(buyer, el('h2', {}, context.t('invoiceBuyer')), renderValue(value.buyerSnapshot));
        if (!isRecord(value) || !Array.isArray(value.documents)) return;
        for (const document of value.documents) {
          if (!isRecord(document) || document.isCurrent !== true || typeof document.documentRef !== 'string') continue;
          append(corrections, actionForm(context, { operation: 'account.invoiceCorrection', title: 'invoiceCorrection', submit: 'save',
            fields: [{ name: 'reason', label: 'reason', type: 'textarea', maxLength: 500 },
              { name: 'requestedFields', label: 'correctionFields', required: false, maxLength: 500 },
              { name: 'note', label: 'note', type: 'textarea', required: false, maxLength: 500 }],
            transform: values => ({ invoiceId: document.documentRef, reason: values.reason,
              requestedFields: String(values.requestedFields).split(',').map(value => value.trim()).filter(Boolean), note: values.note || null }),
            resultMessage: () => 'correctionRecorded' }));
        }
      } }),
    buyer, corrections,
    actionForm(context, {
      operation: 'account.invoice', title: 'invoices', submit: 'download',
      fields: [{ name: 'orderRef', label: 'orderRef' }, { name: 'documentRef', label: 'documentRef' }],
      onSuccess: downloadInvoice,
      display: value => isRecord(value) ? { contentType: value.contentType, fileName: value.fileName } : value,
    }),
    link(context.t('account'), routes.account[context.locale]));
}

export function billingProfiles(context: PageContext): HTMLElement {
  const book = el('div', { 'data-billing-book': '', 'aria-live': 'polite' });
  const section = el('section', { class: 'panel', 'data-billing-profiles': '' }, el('h2', {}, context.t('billing')),
    el('p', {}, context.t('billingEffect')), el('p', {}, context.t('billingCommitNote')));
  function show(value: unknown) {
    if (!section.isConnected || !isRecord(value) || !Array.isArray(value.ordererProfiles)) return;
    book.replaceChildren();
    for (const row of value.ordererProfiles) {
      if (!isRecord(row) || typeof row.profileId !== 'string') continue;
      append(book, el('article', { 'data-billing-profile': row.profileId }, el('h3', {}, String(row.label || row.fullName)), renderValue(row),
        form(row), actionForm(context, { operation: 'account.billing', submit: 'billingDelete',
          input: () => ({ action: 'delete', profileId: row.profileId }), onSuccess: show })));
    }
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
    const result = actionForm(context, { operation: 'account.billing', title: row.profileId ? 'billingEdit' : 'billingAdd', submit: 'save', fields,
      input: () => ({ action: 'upsert', ...(row.profileId ? { profileId: row.profileId } : {}) }),
      transform: values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === '' && !['fullName', 'email'].includes(key) ? null : value])), onSuccess: show });
    if (row.isDefault) result.querySelector<HTMLInputElement>('[name=isDefault]')!.checked = true;
    return result;
  }
  append(section, actionForm(context, { operation: 'account.billing', submit: 'billingLoad', input: () => ({ action: 'read' }), onSuccess: show }), book, form(),
    el('p', {}, context.t('defaultsEffect')), actionForm(context, { operation: 'account.defaults', submit: 'defaultsRead', fields: [
      { name: 'checkoutKind', label: 'purchaseMode', type: 'select', options: [{ value: 'one_time', text: context.t('oneTime') }, { value: 'subscription_initial', text: context.t('subscription') }] },
    ] }));
  return section;
}

export function communicationChoices(context: PageContext): HTMLElement {
  return el('section', { class: 'panel' }, el('h2', {}, context.t('communication')),
    ...(['newsletter', 'offersConsent'] as const).map(purpose => el('section', {},
      el('h3', {}, context.t(purpose)),
      ...([true, false] as const).map(granted => actionForm(context, {
        operation: 'account.consent', submit: granted ? 'grant' : 'withdraw',
        input: () => ({ purpose: purpose === 'newsletter' ? 'marketing_newsletter' : 'marketing_launch_offer',
          granted, policyVersion: context.config.legal.revision }),
      })))));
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
  return el('div', {}, el('h1', {}, context.t('signIn')),
    el('p', {}, context.t('signInBody')),
    actionForm(context, {
      operation: 'auth.request', submit: 'sendSignIn',
      fields: [{ name: 'email', maxLength: context.config.purchase.inputLimits.email, label: 'email', type: 'email', value: 'customer@example.test' }],
    }),
    actionForm(context, {
      operation: 'auth.verify', submit: 'verifyOtp',
      onSuccess: () => { if (currentRecoveryToken()) context.navigate(routes.repair[context.locale]);
        else { const path = context.query.get('returnTo'); context.navigate(path && (path === routes.account[context.locale] || path.startsWith(routes.account[context.locale] + '?')) ? path : routes.account[context.locale]); } },
      fields: [{ name: 'token', label: 'otp', type: 'password', maxLength: 43 }],
    }),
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
  const target = orderTarget(context.query);
  const detail = el('div', { 'aria-live': 'polite' });
  if (target) void readOrderDetail(target, context.locale).then(result => {
    if (!result.ok) { append(detail, refusal(context, result.code)); return; }
    append(detail, el('h3', {}, target), ...orderFacts(result.value.order, context.locale).map(text => el('p', {}, text)));
  });
  const section = el('section', { class: 'panel', 'data-account-orders': '' }, el('h2', {}, context.t('orders')),
    detail, button(context.t('readStatus'), refresh), output);
  async function refresh() {
    const result = await actWithNewKey('account.orders', {});
    output.replaceChildren();
    if (!result.ok) { append(output, refusal(context, result.code)); return; }
    if (!isRecord(result.value) || !Array.isArray(result.value.orders)) return;
    for (const order of result.value.orders) {
      if (!isRecord(order) || typeof order.orderId !== 'string') continue;
      const orderRef = order.orderId;
      const summary = purchaseSummary(order, context.locale);
      const card = el('article', { class: 'panel', 'data-order': order.orderId }, el('h3', {}, link(orderRef, routes.account[context.locale] + '?order=' + encodeURIComponent(orderRef))),
        renderValue(summary.details), ...summary.lines.map(line => el('p', {}, line.text)));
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
  const output = el('div', { 'aria-live': 'polite' });
  const section = el('section', { class: 'panel', 'data-profile-editor': '' }, el('h2', {}, context.t('editProfile')), output);
  async function refresh(account = readAccountData()) {
    const result = await account;
    if (!section.isConnected) return;
    output.replaceChildren();
    if (!result.ok || !isRecord(result.value) || !isRecord(result.value.profile)) {
      append(output, refusal(context, result.ok ? 'customer_session_required' : result.code)); return;
    }
    const profile = result.value.profile;
    append(output, el('p', {}, `${context.t('email')}: ${String(profile.email ?? '')}`),
      actionForm(context, { operation: 'account.profile', submit: 'save', fields: [
        { name: 'firstName', label: 'firstName', required: false, maxLength: 80, value: String(profile.firstName ?? '') },
        { name: 'lastName', label: 'lastName', required: false, maxLength: 80, value: String(profile.lastName ?? '') },
        { name: 'phone', label: 'phone', required: false, type: 'tel', maxLength: 30, value: String(profile.phone ?? '') }],
      onSuccess: () => { void refresh(); } }));
  }
  void refresh(initialAccount); return section;
}

export function accountPreferences(context: PageContext): HTMLElement {
  const book = el('div', { 'data-address-book': '', 'aria-live': 'polite' });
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
      const article = el('article', { 'data-saved-address': row.addressId }, el('h3', {}, String(row.label || row.line1)), renderValue(row));
      append(article, addressFormFor(row), actionForm(context, { operation: 'account.addresses', submit: 'deleteSavedAddress',
        input: () => ({ action: 'delete', addressId: row.addressId }), onSuccess: showBook }));
      append(book, article);
    }
    if (!book.children.length) append(book, el('p', {}, context.t('savedAddressNone')));
  }
  function addressFormFor(row?: Record<string, unknown>) {
    const form = actionForm(context, { operation: 'account.addresses', title: row ? 'editSavedAddress' : 'addSavedAddress', submit: 'save', fields: addressFields(row),
      transform: values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === '' && !['kind', 'line1', 'city', 'postalCode', 'country'].includes(key) ? null : value])),
      input: () => ({ action: 'upsert', ...(row ? { addressId: row.addressId } : {}) }), onSuccess: showBook });
    if (row?.isDefault) form.querySelector<HTMLInputElement>('[name=isDefault]')!.checked = true;
    return form;
  }
  append(section, actionForm(context, { operation: 'account.addresses', submit: 'savedAddressLoad', input: () => ({ action: 'read' }), onSuccess: showBook }), book, addressFormFor());
  const scopes = [{ value: 'one_time', text: context.t('preferenceOneTime') }, { value: 'subscription', text: context.t('subscription') }, { value: 'any', text: context.t('preferenceAny') }];
  append(section, el('section', { 'data-payment-preferences': '' }, el('h3', {}, context.t('paymentPreference')),
    readPanel(context, 'paymentPreference', 'account.paymentPreference', { action: 'read' }),
    actionForm(context, { operation: 'account.paymentPreference', submit: 'save', input: () => ({ action: 'save' }), fields: [
      { name: 'scope', label: 'preferenceScope', type: 'select', options: scopes },
      { name: 'methodKind', label: 'payment', type: 'select', options: Object.entries(accountPreferencePolicy.methods).map(([key, value]) =>
        ({ value, text: context.t(key === 'card' ? 'preferenceCard' : key === 'instant' ? 'preferenceInstant' : 'preferenceTransfer') })) }] })),
    el('section', { 'data-delivery-preferences': '' }, el('h3', {}, context.t('deliveryPreference')), el('p', {}, context.t('lockerPreferenceEffect')),
      readPanel(context, 'deliveryPreference', 'account.deliveryPreference', { action: 'read' }),
      actionForm(context, { operation: 'account.deliveryPreference', submit: 'save', fields: [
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
