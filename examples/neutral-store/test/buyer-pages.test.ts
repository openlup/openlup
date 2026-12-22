import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { copy } from '../owned/copy.ts';
import { fragments } from '../owned/fragments.ts';
import { assertConfig } from '../shared/config.ts';
import type { Locale } from '../shared/locales.ts';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { ORDER_STATUSES } from '@openlup/platform/commerce';
import { CANONICAL_LOCAL_FULFILLMENT_STATUSES } from '@openlup/core/fulfillment';
import { SUBSCRIPTION_RECORD_STATUSES } from '@openlup/core/subscription';

type Listener = (event: { preventDefault(): void; target: unknown }) => void;
/** A document small enough to read: it keeps text, attributes, controls and listeners of what the pages build. */
class FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  children: FakeNode[] = [];
  text = ''; className = ''; value = ''; disabled = false; hidden = false; checked = false; tabIndex = 0; title = ''; open = false;
  /** Only a page that a test shows is a root, so a replaced form is no longer connected. */
  root = false; parent: FakeNode | null = null;
  readonly listeners = new Map<string, Listener[]>();
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  set textContent(value: string) { this.replaceChildren(); this.text = value; }
  get valueAsNumber() { return Number(this.value); }
  get parentElement(): FakeNode | null { return this.parent; }
  get isConnected(): boolean { return this.root || this.parent?.isConnected === true; }
  get childElementCount() { return this.children.filter(child => child.tagName !== '#TEXT').length; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); if (name === 'value') this.value = value; }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  toggleAttribute() {}
  appendChild(child: FakeNode) { child.remove(); child.parent = this; this.children.push(child); return child; }
  append(...nodes: Array<FakeNode | string>) { for (const node of nodes) this.appendChild(typeof node === 'string' ? textNode(node) : node); }
  replaceChildren(...nodes: Array<FakeNode | string>) { for (const child of [...this.children]) child.remove(); this.text = ''; this.append(...nodes); }
  insertBefore(child: FakeNode) { return this.appendChild(child); }
  addEventListener(type: string, run: Listener) { this.listeners.set(type, [...this.listeners.get(type) ?? [], run]); }
  removeEventListener() {}
  fire(type: string) { for (const run of this.listeners.get(type) ?? []) run({ preventDefault() {}, target: this }); }
  reportValidity() { return true; }
  setCustomValidity() {}
  contains(node: FakeNode | null) { return node !== null && this.all().includes(node); }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  replaceWith(node: FakeNode) {
    if (!this.parent) return;
    this.parent.children = this.parent.children.map(child => child === this ? node : child);
    node.parent = this.parent; this.parent = null;
  }
  showModal() {} close() {} before() {} focus() {} scrollIntoView() {} click() {}
  all(): FakeNode[] { return [this, ...this.children.flatMap(child => child.all())]; }
}
const textNode = (text: string) => Object.assign(new FakeNode('#text'), { text });

const orderRef = '00000000-0000-4000-8000-0000000000a1', documentRef = '00000000-0000-4000-8000-0000000000a2';
const addressId = '00000000-0000-4000-8000-0000000000a3', profileId = '00000000-0000-4000-8000-0000000000a4';
const subscriptionId = '00000000-0000-4000-8000-0000000000a5', attemptRef = '00000000-0000-4000-8000-0000000000a6';
const correctionRef = '00000000-0000-4000-8000-0000000000a7';
const store = Object.values(configurations)[0]!;
const currency = store.market.currency, total = { amountMinor: 12345, currency };
const answers: Record<string, unknown> = {
  'account.read': { profile: { clientId: 'client-1', email: 'buyer@example.test', firstName: 'Ada', lastName: 'Buyer', phone: null, lifecycleStage: 'customer' },
    accountEvents: [{ eventType: 'customer.invoice_correction_requested', entityId: documentRef, eventId: correctionRef }], subscriptionControl: null, renewal: { subscriptions: [{ subscriptionId, status: 'paused', nextCycleAt: null, editCutoffAt: null,
      blocker: null, action: { blockedReason: 'payment_blocked', failureCause: 'method_dead' }, payment: { healthState: 'blocked' },
      nextCharge: { source: 'frozen_obligation', currency, amountMinor: 12345, chargeAt: '2030-01-09T12:00:00Z' },
      pause: { pausePreset: '1_month', pauseStartedAt: '2030-01-01T12:00:00Z', pauseEndsAt: '2030-02-01T12:00:00Z' },
      winback: { status: 'refused', refusal: 'consent_missing' } }] } },
  'account.orders': { orders: [{ orderId: orderRef, status: 'failed', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false,
    refunds: [{ status: 'pending', amountMinor: 500, currency, positions: [] }] }] },
  'account.orderDetail': { order: { orderId: orderRef, orderRef, status: 'paid', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false,
    lines: [{ lineId: 'line-1', skuId: null, title: 'Item', quantity: 1, unitPrice: total, total }], fulfillment: { fulfillmentOrderId: null, status: 'label_created',
      trackingNumber: 'TRACK-1', trackingTimeline: [{ eventType: 'handed_over', label: 'handed over', occurredAt: '2030-01-05T12:00:00Z' }] } } },
  'account.addresses': { addresses: [{ addressId, kind: 'shipping', label: 'Home', recipientName: 'Ada Buyer', line1: 'Example Street 1',
    postalCode: '00-001', city: 'Exampletown', country: store.market.country, isDefault: false, createdAt: '2030-01-01T12:00:00Z', updatedAt: '2030-01-01T12:00:00Z' }] },
  'account.billing': { ordererProfiles: [{ profileId, fullName: 'Ada Buyer', email: 'buyer@example.test', companyIdentitySource: 'registry_x' }] },
  'account.paymentPreference': { preferences: [{ scope: 'any', methodKind: 'demo-card', lastSelectedAt: '2030-01-01T12:00:00Z' }] },
  'account.deliveryPreference': { preferences: [] },
  'account.defaults': { version: 'commerce.customer_defaults_snapshot.v1', clientId: 'client-1',
    payment: { available: true, scope: 'any', methodKind: 'demo-card', source: 'customer_payment_preferences', applied: false },
    addresses: { hasDefaultShippingAddress: true, defaultShippingAddressId: addressId, hasDefaultBillingAddress: false, defaultBillingAddressId: null,
      hasDefaultOrdererProfile: false, defaultOrdererProfileId: null, hasDeliveryNotes: false, hasCourierInstructions: false, source: 'customer_address_profiles', applied: false },
    redactedFields: ['contact'] },
  'account.support': { next: null, requests: [{ kind: 'export', requestId: addressId, entityId: null, status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] },
  'account.consent': { marketingNewsletter: { state: 'unknown' } },
  'account.invoice': { kind: 'found', accountRef: 'account-1', orderId: orderRef,
    documents: [{ documentRef, invoiceRef: 'INV-1', parentDocumentRef: null, role: 'original', status: 'issued', issuedAt: '2030-01-03 12:00:00+00', clearance: null,
      documentKind: null, artifact: 'invoice', providerDocumentNumber: null, totalGrossMinor: 12345, currency, emailState: 'pending',
      isCurrent: false, createdAt: '2030-01-02T12:00:00Z', downloadAvailable: true }],
    buyerSnapshot: { name: 'Ada Buyer', email: 'buyer@example.test', taxId: null, companyName: null, source: 'legacy_x',
      addressSource: 'legacy_y', ordererProfileId: null, billingAddressId: null, legacyFallback: true, address: { line1: 'Example Street 1', postalCode: '00-001', city: 'Exampletown', country: store.market.country } } },
  'review.read': { review: { rating: 4, comment: 'Good', reviewId: 'review-1' }, media: [] },
  'review.submit': { reviewRef: 'review-1', state: 'recorded' },
  'auth.request': { accepted: true },
  'auth.signOut': { signedOut: true },
  'unsubscribe.apply': { applied: true, permissionRef: 'permission-1' },
  'acquisition.submit': { caseRef: 'case-1' }, 'partners.submit': { caseRef: 'case-1' },
  'return.request': { returnRequestId: documentRef, status: 'requested', replayed: false },
  'checkout.read': { orderRef, status: 'pending_payment' },
  'checkout.payment': { orderRef, attemptRef, state: 'indeterminate', methodKey: 'primary', paymentBlocked: false },
};

const settle = async () => { for (let turn = 0; turn < 30; turn++) await new Promise(resolve => setImmediate(resolve)); };

function install(t: TestContext, changed: Record<string, unknown> = {}) {
  const remembered = new Map([[`neutral-store:purchase:v2:${store.id}`, JSON.stringify({ orderRef })]]);
  const listeners = { addEventListener() {}, removeEventListener() {} };
  const globals: Record<string, unknown> = {
    Node: FakeNode,
    document: { createElement: (tag: string) => new FakeNode(tag), createTextNode: textNode, querySelector: () => null, activeElement: null,
      visibilityState: 'visible', body: new FakeNode('body'), ...listeners },
    window: { setTimeout: () => 0, clearTimeout() {}, dispatchEvent() {}, ...listeners },
    location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' }, history: { replaceState() {} },
    sessionStorage: { getItem: (key: string) => remembered.get(key) ?? null, setItem() {}, removeItem() {} },
    fetch: async (url: string, init?: { body?: string }) => {
      const operation = decodeURIComponent(String(url)).split('/').at(-1)!;
      const answer = Object.hasOwn(changed, operation) ? changed[operation] : undefined;
      if (typeof answer === 'function') return answer(JSON.parse(init?.body ?? '{}')) as Promise<Response>;
      const value = Object.hasOwn(changed, operation) ? changed[operation] : answers[operation];
      if (value instanceof Promise) return value as Promise<Response>;
      return Response.json(value ? { ok: true, value } : { ok: false, code: 'starter_example_refused', issues: [{ path: 'email', code: 'raw_issue_code' }] });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
}

type Page = { config: typeof store; locale: Locale; key: string; query?: string; onDispose?: (run: () => void) => void };
const pageContext = ({ config, locale, key, query = '', onDispose = () => {} }: Page) => ({ config, locale, route: { key, locale }, query: new URLSearchParams(query), fragments,
  catalogueProducts: config.offer.products, t: (name: keyof typeof copy[Locale]) => copy[locale][name], money: (minor: number) => String(minor / 100),
  getCart: () => ({ schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] }),
  setCart() {}, navigate() {}, onDispose }) as never;
const show = (page: unknown) => Object.assign(page as FakeNode, { root: true });

/** Every buyer page, drawn, with each of its forms sent and each read button pressed. Text by page name. */
async function shown(locale: Locale, demoDiagnostics?: boolean, extraQuery = '') {
  const pages = { ...await import('../client/pages/account.ts'), ...await import('../client/pages/destinations.ts'),
    ...await import('../client/pages/participation.ts'), ...await import('../client/pages/checkout.ts') };
  const config = { ...structuredClone(store), ...(demoDiagnostics === undefined ? {} : { demoDiagnostics }) };
  assertConfig(config);
  const text: Record<string, string> = {}, disposers: Array<() => void> = [];
  const nodes: Record<string, FakeNode> = {};
  const context = (key: string, query = '') => pageContext({ config, locale, key, query: query + '&' + extraQuery, onDispose: run => { disposers.push(run); } });
  const builds: Array<[string, () => unknown]> = [
    ['account', () => pages.accountPage(context('account', 'order=' + orderRef))],
    ['preferences', () => pages.invoicesPage(context('invoices', 'preferences='))],
    ['invoices', () => pages.invoicesPage(context('invoices'))],
    ['auth', () => pages.authPage(context('auth'))],
    ['checkout', () => pages.checkoutPage(context('checkout'))],
    ['completion', () => pages.completionPage(context('completion'))],
    ['repair', () => pages.repairPage(context('repair'))],
    ['returns', () => pages.returnsPage(context('returns'))],
    ['review', () => pages.reviewPage(context('review', 'grant=g'))],
    ['unsubscribe', () => pages.unsubscribePage(context('unsubscribe', 'token=t'))],
    ['legacyUnsubscribe', () => pages.unsubscribePage(context('legacyUnsubscribe'))],
    ['support', () => pages.supportPage(context('support'))],
    ['tracking', () => pages.trackingPage(context('tracking'))],
    ['acquisition', () => pages.acquisitionPage(context('acquisition'))],
    ['partners', () => pages.partnersPage(context('partners'))],
  ];
  for (const [name, build] of builds) {
    const page = show(build());
    await settle();
    const presses = [copy[locale].readStatus, { en: 'Show saved details', pl: 'Pokaż zapisane dane' }[locale]];
    for (const node of page.all()) if (node.tagName === 'BUTTON' && presses.includes(node.textContent)) node.fire('click');
    // The checkout and completion pages show their own flow; the other forms are sent as they stand.
    if (!['checkout', 'completion'].includes(name)) for (const node of page.all()) if (node.tagName === 'FORM') {
      const reference = node.all().find(item => item.getAttribute('name') === 'orderRef');
      for (const item of node.all()) if (['orderRef', 'orderItemId'].includes(item.getAttribute('name') ?? '')) item.value = orderRef;
      const reason = node.all().find(item => item.getAttribute('name') === 'reasonCode');
      if (reason) reason.value = store.returns.reasons[0]!.code;
      const quantity = node.all().find(item => item.getAttribute('name') === 'quantity');
      if (quantity) quantity.value = '1';
      if (reference || name !== 'preferences') node.fire('submit');
      else if (node.all().every(item => item.getAttribute('name') === null)) node.fire('submit');
    }
    await settle();
    nodes[name] = page;
    // A refusal keeps its own code in a `code` element. It is the existing refusal text, not an answer.
    text[name] = page.all().filter(node => !node.children.length && node.text
      && !page.all().some(parent => (parent.className === 'refusal' || parent.tagName === 'CODE') && parent.all().includes(node))).map(node => node.text).join('\n');
  }
  for (const dispose of disposers) dispose();
  return { text, nodes };
}

const rawKeys = ['orderRef', 'amountMinor', 'currency', 'clientId', 'lifecycleStage', 'renewal', 'subscriptionId', 'blockedReason', 'healthState',
  'pausePreset', 'refusal', 'orderId', 'recoverableCheckout', 'addressId', 'isDefault', 'profileId', 'methodKind', 'scope', 'lastSelectedAt', 'preferences',
  'accountRef', 'documents', 'legacyFallback', 'buyerSnapshot', 'accepted', 'applied', 'caseRef', 'returnRequestId', 'replayed', 'attemptRef', 'state', 'review', 'rating'];

for (const locale of store.market.locales) {
  test(`${locale}: buyer pages show no raw answer, field name, named limit or internal identifier`, async t => {
    install(t);
    const { text, nodes } = await shown(locale);
    for (const [page, value] of Object.entries(text)) {
      const lines = value.split('\n');
      assert.ok(!lines.includes(copy[locale].response), `${page}: response heading`);
      assert.ok(!lines.includes(copy[locale].limits), `${page}: limits panel`);
      assert.doesNotMatch(value, /starter_[a-z_]+|host_binding_required|raw_issue_code|12345/u, page);
      assert.deepEqual(rawKeys.filter(key => lines.includes(key)), [], page);
      for (const internal of [...(page === 'support' || page === 'account' ? [] : [addressId]), profileId, attemptRef, 'client-1', 'account-1', 'review-1', 'permission-1',
        'demo-card', 'legacy_x', 'method_dead', 'consent_missing', '1_month'])
        assert.ok(!value.includes(internal), `${page}: ${internal}`);
      assert.equal(nodes[page]!.all().filter(node => node.className === 'refused-action').length, 0, `${page}: inert buttons`);
    }
    const amount = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(123.45).replace(/\s/gu, ' ');
    const plain = (page: string) => text[page]!.replace(/[^\S\n]/gu, ' ');
    // What the answer means stays on the page, in the buyer's language.
    const pl = (locale as string) === 'pl';
    assert.ok(plain('account').includes(amount), 'the order total is formatted');
    const on = (day: string) => new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(day + 'T12:00:00Z'));
    assert.ok(plain('account').includes(pl ? 'Nieudane' : 'Failed'), 'a failed order says so');
    assert.ok(plain('account').includes(pl ? 'Zwrot w toku' : 'Refund pending'), 'the order names its refund');
    assert.ok(plain('account').includes(`${pl ? 'Data obciążenia' : 'Charge date'}: ${on('2030-01-09')}`), 'the charge date is not the pause date');
    for (const [page, value] of Object.entries(text)) assert.doesNotMatch(value, /\d{4}-\d{2}-\d{2}/u, `${page}: raw timestamp`);
    assert.match(plain('account'), pl ? /Gotowa do wysyłki — TRACK-1/u : /Ready to ship — TRACK-1/u);
    assert.match(plain('account'), pl ? /Przekazana przewoźnikowi · 5 stycznia 2030/u : /Handed to the carrier · (?:January 5|5 January),? 2030/u);
    assert.ok(nodes.account!.all().some(node => node.title === `${copy[locale].careUnavailable} payment_blocked`), 'a blocked action keeps its code');
    // The order history holds the only order date. A saved record names its own dates.
    assert.equal(plain('account').split('\n').filter(line => line === (pl ? 'Data zamówienia' : 'Ordered')).length, 1);
    assert.ok(!plain('preferences').includes(pl ? 'Data zamówienia' : 'Ordered'));
    assert.ok(plain('preferences').includes(`${pl ? 'Dodano' : 'Added'}\n${on('2030-01-01')}`));
    assert.ok(plain('support').includes(on('2030-01-04')) && plain('support').includes(addressId), 'a request keeps its reference');
    assert.match(plain('account'), pl ? /Wstrzymana do 1 lutego 2030/u : /Paused until (?:February 1, 2030|1 February 2030)/u);
    assert.ok(plain('preferences').includes('Example Street 1') && plain('preferences').includes('Exampletown'));
    assert.ok(plain('preferences').includes(copy[locale].preferenceCard), 'the saved method has its label');
    assert.ok(plain('preferences').includes(pl ? 'Nic jeszcze nie zapisano.' : 'Nothing is saved yet.'));
    assert.match(plain('invoices'), new RegExp(`INV-1\\s+·\\s+${pl ? 'Wystawiona' : 'Issued'}`, 'u'));
    assert.ok(plain('invoices').includes(`${pl ? 'Data wystawienia' : 'Issued on'}\n${on('2030-01-03')}`), 'the invoice has its date');
    assert.ok(plain('invoices').includes(correctionRef), 'a correction request keeps its reference');
    assert.ok(plain('invoices').split(pl ? 'Data wystawienia' : 'Issued on')[1]!.includes(amount), 'the invoice has its total');
    assert.ok(plain('invoices').includes('Example Street 1, 00-001 Exampletown, ' + store.market.country));
    assert.ok(plain('completion').split('\n').includes(orderRef), 'the buyer keeps the order reference');
    assert.ok(nodes.completion!.all().some(node => node.getAttribute('data-payment-attempt') === attemptRef));
    assert.ok(plain('returns').includes(documentRef), 'the page asks the buyer to keep the return reference');
    // The host sends a code, and none at all for an unknown address or a repeated request.
    assert.match(plain('auth'), pl ? /Sprawdź, czy w skrzynce jest kod logowania\. Jeśli go nie ma/u : /Check your email for a sign-in code\. If none arrives/u);
    for (const page of ['acquisition', 'partners']) assert.ok(plain(page).split('\n').includes('case-1'), `${page}: case reference`);
    assert.match(plain('review'), pl ? /Dziękujemy za opinię/u : /Thank you for your review/u);
    assert.ok(plain('review').includes(pl ? 'Ocena\n4\nKomentarz\nGood' : 'Rating\n4\nComment\nGood'), 'the saved review has its labels');
    assert.ok(plain('completion').includes(copy[locale].sandboxOnly), 'the page says that the payment is a sandbox payment');
  });
}

test('demo diagnostics restore the raw answers and the named limits', async t => {
  install(t);
  const locale = store.market.defaultLocale;
  const { text, nodes } = await shown(locale, true);
  for (const page of ['account', 'invoices', 'auth', 'returns', 'review', 'unsubscribe', 'acquisition', 'partners'])
    assert.ok(text[page]!.split('\n').includes(copy[locale].response), page);
  for (const page of ['account', 'auth', 'checkout', 'repair']) assert.ok(text[page]!.split('\n').includes(copy[locale].limits), page);
  for (const page of ['account', 'auth', 'checkout', 'repair', 'returns', 'review', 'legacyUnsubscribe'])
    assert.ok(nodes[page]!.all().some(node => node.className === 'refused-action'), page);
  for (const key of ['amountMinor', 'clientId', 'blockedReason', 'pausePreset']) assert.ok(text.account!.split('\n').includes(key), key);
  assert.ok(text.completion!.split('\n').includes('attemptRef') && text.completion!.includes(attemptRef));
  assert.ok(text.preferences!.includes('demo-card') && text.preferences!.includes('2030-01-01T12:00:00Z'));
  assert.ok(text.account!.includes('label created') && text.account!.includes('2030-01-05T12:00:00Z'));
  assert.ok(text.support!.includes('2030-01-04T12:00:00Z') && text.invoices!.includes(correctionRef) && text.invoices!.includes('· \nissued'));
});

test('demo diagnostics are off unless the store configuration says true, and accept only a boolean', () => {
  assert.equal(store.demoDiagnostics, undefined);
  for (const demoDiagnostics of [true, false]) assert.doesNotThrow(() => assertConfig({ ...structuredClone(store), demoDiagnostics }));
  for (const demoDiagnostics of ['true', 1, null])
    assert.throws(() => assertConfig({ ...structuredClone(store), demoDiagnostics } as never), /starter_configuration_invalid/u);
});

test('a payment attempt that no page state names still says what happened', async t => {
  install(t);
  const { orderView } = await import('../client/buyer-view.ts');
  const page = (value: unknown) => {
    const context = { config: store, locale: store.market.defaultLocale, route: { key: 'completion' } } as never;
    return (orderView(context, value) as unknown as FakeNode).all().filter(node => node.tagName === 'DD').map(node => node.textContent);
  };
  assert.deepEqual(page({ orderRef, attemptRef, state: 'expired' }), [orderRef, { en: 'Expired', pl: 'Wygasła' }[store.market.defaultLocale]]);
  // The terms and the date of an order that a recovery answer carries stay on the page.
  assert.equal(page({ orderRef, order: { mode: 'subscription_initial', cadenceDays: 28, createdAt: '2030-01-02T12:00:00Z', total } }).length, 4);
});

/** The values one `CHECK (column IN (...))` of the installed platform schema admits. */
function databaseStatuses(migration: string, constraint: string): string[] {
  const root = createRequire(import.meta.url).resolve('@openlup/platform/package.json').replace(/package\.json$/u, '');
  const check = readFileSync(`${root}sql/${migration}`, 'utf8').split(`CONSTRAINT ${constraint} CHECK`)[1]!;
  return [...check.slice(0, check.indexOf(')')).matchAll(/'([a-z_]+)'/gu)].map(match => match[1]!);
}

test('every status of the platform contracts has buyer text in every language', async () => {
  const { buyerStatuses, statusText } = await import('../client/buyer-view.ts');
  const contracts: Array<[keyof typeof buyerStatuses, readonly string[]]> = [
    ['order', ORDER_STATUSES], ['subscription', SUBSCRIPTION_RECORD_STATUSES], ['parcel', CANONICAL_LOCAL_FULFILLMENT_STATUSES],
    ['parcel', databaseStatuses('20260808210000_fulfillment_shipment_rail.sql', 'fulfillment_shipments_status_check')],
    ['invoice', databaseStatuses('20260809210000_accounting_document_rail.sql', 'accounting_documents_status_check')],
    ['return', databaseStatuses('20260813230000_post_order_control.sql', 'commerce_return_requests_status_check')],
    ['payment', databaseStatuses('20261101222000_sandbox_payment_attempts.sql', 'payment_simulator_attempts_state_check')],
  ];
  for (const locale of store.market.locales) {
    const context = { locale } as never;
    const unknown = statusText(context, 'order', 'a_later_status');
    assert.ok(unknown, 'a later status leaves no gap');
    for (const [kind, contract] of contracts) {
      assert.ok(contract.length > 2, kind);
      for (const status of contract) assert.ok(statusText(context, kind, status) && statusText(context, kind, status) !== unknown, `${kind}: ${status}`);
    }
  }
});

test('no buyer URL turns diagnostics on', async t => {
  install(t);
  const locale = store.market.defaultLocale;
  const { text: plain } = await shown(locale);
  for (const query of ['demoDiagnostics=true', 'demoDiagnostics', 'diagnostics=1&debug=true']) {
    Object.assign(location, { search: `?${query}`, hash: `#${query}` });
    assert.deepEqual((await shown(locale, undefined, query)).text, plain, query);
    assert.deepEqual((await shown(locale, false, query)).text, plain, query);
  }
});

test('a refusal keeps its codes on buyer pages without diagnostics', async t => {
  let submitted = false;
  install(t, {
    'checkout.read': { orderRef, status: 'pending_payment', total, sandboxPayment: true },
    'checkout.payment': { orderRef, attemptRef: null, state: null, methodKey: null, paymentBlocked: false },
    get 'payment.simulate'() { submitted = true; return Promise.resolve(Response.json({ ok: false, code: 'payment_simulator_attempt_unresolved' })); },
  });
  const { completionPage } = await import('../client/pages/checkout.ts');
  const { issuesView } = await import('../client/forms.ts');
  const locale = store.market.defaultLocale, disposers: Array<() => void> = [];
  const context = { config: structuredClone(store), locale, route: { key: 'completion', locale }, query: new URLSearchParams(), fragments,
    t: (name: keyof typeof copy[Locale]) => copy[locale][name], onDispose: (run: () => void) => { disposers.push(run); } } as never;
  const page = show(completionPage(context));
  await settle();
  const codes = () => page.all().filter(node => node.tagName === 'CODE').map(node => node.textContent);
  assert.ok(page.textContent.includes(copy[locale].sandboxOnly), 'a payment that has not started has the sandbox notice too');
  const form = page.all().find(node => node.tagName === 'FORM' && node.all().some(item => item.tagName === 'BUTTON' && item.textContent === copy[locale].simulatePaid));
  assert.ok(form, 'the sandbox payment form is shown');
  // The status read that follows the refusal is held, so the page shows the host's answer.
  fetchHold(t);
  form.fire('submit');
  await settle();
  assert.ok(submitted);
  assert.deepEqual(codes(), ['payment_simulator_attempt_unresolved']);
  for (const dispose of disposers) dispose();
  const issues = issuesView(context, [{ path: 'lines.0', code: 'cart_duplicate_sku', message: 'Combine the lines.' }]) as unknown as FakeNode;
  assert.match(issues.textContent, /cart_duplicate_sku\s+Combine the lines\./u);
  assert.doesNotMatch(issues.textContent, /path|lines\.0/u);
});

/** Every read stays unanswered from here; a payment is still answered. */
function fetchHold(t: TestContext) {
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: string) => String(url).includes('simulate') ? send(url) : new Promise(() => {}));
}

const within = (page: FakeNode, attribute: string, value?: string) => page.all().find(node => value === undefined ? node.hasAttribute(attribute) : node.getAttribute(attribute) === value)!;
const formOf = (page: FakeNode, submit: string) => page.all().find(node => node.tagName === 'FORM' && node.all().some(item => item.getAttribute('type') === 'submit' && item.textContent === submit))!;
/** What the live regions still on the page say. */
const announced = (page: FakeNode) => page.all().filter(node => node.getAttribute('role') === 'status').map(node => node.textContent.trim()).filter(Boolean);
const liveRow = { subscriptionId, status: 'active', nextCycleAt: '2099-01-20T12:00:00Z', editCutoffAt: '2099-01-10T12:00:00Z', cadenceDays: 28,
  blocker: null, action: null, payment: { healthState: 'healthy' }, nextCharge: null, pause: null, winback: null };
const accountWith = (subscriptions: unknown[]) => ({ ...answers['account.read'] as object, accountEvents: [], renewal: { subscriptions } });

for (const locale of store.market.locales) {
  const pl = (locale as string) === 'pl', done = pl ? 'Gotowe.' : 'Done.';

  test(`${locale}: a saved form that its own answer replaces leaves its confirmation on the page`, async t => {
    const changed: Record<string, unknown> = { 'account.profile': { profile: (answers['account.read'] as { profile: unknown }).profile } };
    install(t, changed);
    const { accountPreferences, billingProfiles, profileEditor } = await import('../client/pages/account-views.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    for (const [operation, build, load, record] of [
      ['account.addresses', () => accountPreferences(context), 'savedAddressLoad', 'data-saved-address'],
      ['account.billing', () => billingProfiles(context), 'billingLoad', 'data-billing-profile'],
      ['account.profile', () => profileEditor(context, readAccountData()), null, null],
    ] as const) {
      const section = show(build());
      await settle();
      if (load) { formOf(section, copy[locale][load]).fire('submit'); await settle(); }
      const edit = () => formOf(record ? within(section, record) : section, copy[locale].save);
      const form = edit();
      form.fire('submit');
      await settle();
      assert.equal(form.isConnected, false, `${operation}: the answer replaced the form`);
      assert.deepEqual(announced(section), [done], operation);
      // A refusal stays in the form it belongs to, and the earlier confirmation is gone.
      const answer = changed[operation];
      changed[operation] = null;
      edit().fire('submit');
      await settle();
      assert.ok(!announced(section).includes(done), `${operation}: a refused save is not confirmed`);
      assert.match(edit().textContent, /starter_example_refused/u, operation);
      if (answer) changed[operation] = answer; else delete changed[operation];
    }
  });

  test(`${locale}: a subscription card confirms a change after its forms are drawn again`, async t => {
    const applied = { subscriptionId, outcome: 'applied', eventId: correctionRef };
    const changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.command': applied,
      'subscription.savedAddress': { subscriptionId, status: 'applied', eventId: correctionRef },
      'subscription.address': { outcome: 'applied_from_next_parcel', appliesFrom: 'next_parcel', replayed: false } };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const card = within(section, 'data-subscription');
    const press = (label: string) => card.all().find(node => node.tagName === 'BUTTON' && node.textContent === label)!.fire('click');
    let day = 20;
    const confirms = async (form: FakeNode, message: string) => {
      changed['account.read'] = accountWith([{ ...liveRow, nextCycleAt: `2099-01-${++day}T12:00:00Z` }]);
      form.fire('submit');
      await settle();
      assert.equal(form.isConnected, false);
      assert.deepEqual(announced(card), [message]);
      assert.ok(!card.textContent.includes(correctionRef), 'an internal event is not a customer reference');
    };
    await confirms(formOf(card, copy[locale].save), copy[locale].addressNextParcel);
    press(copy[locale].savedAddressLoad);
    await settle();
    await confirms(formOf(card, copy[locale].savedAddressSelect), copy[locale].savedAddressSelected);
    press(copy[locale].carePause);
    await confirms(formOf(section, copy[locale].carePause), done);
  });

  test(`${locale}: a payment link shows the payment section of its subscription`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const payment = async (row: object, query: string) => {
      changed['account.read'] = accountWith([{ ...liveRow, ...row }]);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account', query }), readAccountData()));
      await settle();
      return section.all().find(node => node.getAttribute('aria-label') === copy[locale].carePayment)?.children.map(node => node.textContent);
    };
    const link = `sub=${subscriptionId}&sekcja=payments`, title = copy[locale].carePayment;
    assert.deepEqual(await payment({ payment: { healthState: 'method_missing' } }, link),
      [title, pl ? 'Sprawdź metodę płatności przed kontynuowaniem.' : 'Check your payment method before continuing.']);
    assert.deepEqual(await payment({}, link), [title, pl ? 'Metoda płatności jest gotowa do następnego odnowienia.' : 'Your payment method is ready for the next renewal.']);
    assert.deepEqual(await payment({ action: { blockedReason: 'payment_failed' } }, ''),
      [title, pl ? 'Ostatnia płatność za odnowienie nie powiodła się.' : 'The last renewal payment did not go through.']);
    assert.deepEqual(await payment({ action: { blockedReason: 'payment_expired' } }, ''),
      [title, pl ? 'Odnów zapisaną metodę płatności przed wznowieniem.' : 'Renew your saved payment method before continuing.']);
    assert.equal(await payment({}, 'sekcja=payments'), undefined, 'the link names one subscription');
    const none = [title, pl ? 'Ta subskrypcja nie ma zaplanowanej płatności za odnowienie.' : 'No renewal payment is scheduled for this subscription.'];
    for (const status of SUBSCRIPTION_RECORD_STATUSES) for (const healthState of ['healthy', 'method_missing']) {
      if (status !== 'active') assert.deepEqual(await payment({ status, payment: { healthState } }, link), none, `${status} ${healthState}`);
      assert.deepEqual(await payment({ status, nextCycleAt: null, payment: { healthState } }, link), none, `${status} ${healthState} without a date`);
    }
    const retry = await payment({ action: { blockedReason: 'payment_failed', nextRetryAt: '2030-01-09T12:00:00Z' } }, '');
    assert.match(retry!.at(-1)!, pl ? /^Następna próba płatności: 9 stycznia 2030$/u : /^Next payment attempt: (?:January 9|9 January),? 2030$/u);
  });

  test(`${locale}: an empty order or request list says so`, async t => {
    install(t, { 'account.orders': { orders: [] }, 'account.support': { next: null, requests: [] } });
    const { orderPortal } = await import('../client/pages/account-views.ts');
    const { requestPanel } = await import('../client/pages/support.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    const orders = show(orderPortal(context)), requests = show(requestPanel(context));
    await settle();
    orders.all().find(node => node.textContent === copy[locale].reload)!.fire('click');
    await settle();
    assert.ok(orders.textContent.includes(pl ? 'Nie masz jeszcze zamówień.' : 'You have no orders yet.'));
    assert.deepEqual(announced(requests), [pl ? 'Nie masz tu jeszcze zgłoszeń.' : 'You have no requests here yet.']);
  });

  test(`${locale}: an invoice keeps an ambiguous database date, and a correction shows its reference at once`, async t => {
    const history = answers['account.invoice'] as { documents: object[] };
    for (const issuedAt of ['03/04/2030 12:00:00 UTC', '01/02/2030 12:00:00 UTC', '03.04.2030 12:00:00 UTC']) {
      await t.test(issuedAt, async t => {
        install(t, { 'account.read': accountWith([]), 'account.invoiceCorrection': { contractVersion: 'customer.billing.v1', eventId: correctionRef },
          'account.invoice': { ...history, documents: [{ ...history.documents[0], issuedAt, isCurrent: true }] } });
        const { invoicesPage } = await import('../client/pages/account.ts');
        const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices' })));
        await settle();
        formOf(page, copy[locale].read).fire('submit');
        await settle();
        assert.ok(page.all().some(node => node.tagName === 'DD' && node.textContent === issuedAt), 'the database text is unchanged');
        const form = formOf(page, copy[locale].save);
        form.fire('submit');
        await settle();
        const [receipt] = announced(form);
        assert.ok(receipt?.includes(copy[locale].correctionRecorded) && receipt.includes(correctionRef), receipt);
      });
    }
  });
}

/** Each call of one operation waits until the test answers it. */
function held() {
  const calls: Array<{ body: Record<string, unknown>; answer(value: unknown): void; refuse(code?: string): void; lose(): void }> = [];
  return { calls, send: (body: Record<string, unknown>) => new Promise<Response>((resolve, reject) => {
    calls.push({ body, answer: value => { resolve(Response.json({ ok: true, value })); }, refuse: (code = 'starter_example_refused') => { resolve(Response.json({ ok: false, code })); },
      lose: () => { reject(new TypeError('lost')); } });
  }) };
}

for (const locale of store.market.locales) {
  const pl = (locale as string) === 'pl', done = pl ? 'Gotowe.' : 'Done.';

  test(`${locale}: an answer reaches the page after another answer replaced its form`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { accountPreferences, billingProfiles } = await import('../client/pages/account-views.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    for (const [operation, build, load, record, list, id, name] of [
      ['account.billing', billingProfiles, 'billingLoad', 'data-billing-profile', 'ordererProfiles', 'profileId', 'fullName'],
      ['account.addresses', accountPreferences, 'savedAddressLoad', 'data-saved-address', 'addresses', 'addressId', 'line1'],
    ] as const) {
      const first = { ...(answers[operation] as Record<string, object[]>)[list]![0], [id]: 'first' }, rows = [first, { ...first, [id]: 'second', [name]: 'Old text' }];
      const writes = held();
      const immediate = (body: Record<string, unknown>) => body.action === 'read' ? Promise.resolve(Response.json({ ok: true, value: { [list]: rows } })) : writes.send(body);
      changed[operation] = immediate;
      const open = async () => {
        const section = show(build(context));
        formOf(section, copy[locale][load]).fire('submit');
        await settle();
        return section;
      };
      const saves = (section: FakeNode) => ['first', 'second'].map(key => formOf(within(section, record, key), copy[locale].save));

      // Two saves wait. The first answer redraws the list, and the second still confirms and shows the new text.
      let section = await open();
      for (const form of saves(section)) form.fire('submit');
      await settle();
      const [one, two] = writes.calls.splice(0);
      one!.answer({ [list]: rows });
      await settle();
      rows[1] = { ...rows[1]!, [name]: 'New text' };
      two!.answer({ [list]: rows });
      await settle();
      assert.equal(announced(section).join(' ').split(done).length, 3, `${operation}: both saves are confirmed`);
      assert.ok(within(section, record, 'second').textContent.includes('New text'), `${operation}: the list is current`);

      // A reload redraws the list while a save waits. Its refusal or lost answer is still visible.
      for (const [end, code] of [['refuse', 'starter_example_refused'], ['lose', 'starter_transport_unavailable']] as const) {
        saves(section)[0]!.fire('submit');
        await settle();
        formOf(section, copy[locale][load]).fire('submit');
        await settle();
        for (const call of writes.calls.splice(0)) call[end]();
        await settle();
        for (const call of writes.calls.splice(0)) call[end]();
        await settle();
        assert.ok(section.textContent.includes(code), `${operation}: ${code}`);
      }

      // The newer request answers first. The older answer still confirms, never puts back its older list, and asks for one more read.
      const again = held();
      changed[operation] = (body: Record<string, unknown>) => body.action === 'read' ? again.send(body) : writes.send(body);
      for (const form of saves(section)) form.fire('submit');
      await settle();
      const [older, newer] = writes.calls.splice(0), record1 = () => within(section, record, 'first').textContent;
      newer!.answer({ [list]: [{ ...first, [name]: 'Newest text' }] });
      await settle();
      assert.ok(record1().includes('Newest text') && again.calls.length === 0, `${operation}: the write answer is enough`);
      older!.answer({ [list]: [first] });
      await settle();
      assert.ok(record1().includes('Newest text'), `${operation}: an older answer replaced a newer one`);
      assert.equal(again.calls.length, 1, operation);
      again.calls[0]!.answer({ [list]: [{ ...first, [name]: 'Both changes' }] });
      await settle();
      assert.ok(record1().includes('Both changes'), operation);
      changed[operation] = immediate;

      // A page that the buyer left takes no late answer.
      section = await open();
      saves(section)[0]!.fire('submit');
      await settle();
      section.root = false;
      const before = section.textContent;
      for (const call of writes.calls.splice(0)) call.answer({ [list]: [] });
      await settle();
      assert.equal(section.textContent, before, operation);
    }
  });

  for (const cancelling of [false, true]) test(`${locale}: a card keeps every late answer and an open shipment request through a redraw${cancelling ? ' while the buyer cancels' : ''}`, async t => {
    const row = { ...liveRow, saveOfferGeneration: 'generation-1' };
    const address = held(), command = held(), support = held();
    const changed: Record<string, unknown> = { 'account.read': accountWith([row]), 'subscription.address': address.send, 'subscription.command': command.send };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const card = within(section, 'data-subscription');
    const press = (node: FakeNode, label: string) => node.all().find(item => item.tagName === 'BUTTON' && item.textContent.trim() === label)!.fire('click');
    const help = within(card, 'data-shipment-requests');
    help.open = true;
    help.fire('toggle');
    await settle();
    changed['account.support'] = support.send;
    help.all().find(node => node.tagName === 'BUTTON')!.fire('click');
    const form = formOf(card, copy[locale].save);
    form.fire('submit');
    press(card, copy[locale].carePause);
    formOf(section, copy[locale].carePause).fire('submit');
    await settle();
    command.calls[0]!.answer({ outcome: 'applied', subscriptionId });
    changed['account.read'] = accountWith([{ ...row, editCutoffAt: '2099-01-11T12:00:00Z' }]);
    await settle();
    assert.equal(form.isConnected, false);
    // A buyer who has started to cancel still learns that the address was refused.
    if (cancelling) press(card, copy[locale].cancelSubscription);
    address.calls[0]!.refuse();
    support.calls[0]!.answer({ next: null, requests: [{ kind: 'shipment', topic: 'item', requestId: correctionRef, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] });
    await settle();
    assert.match(card.textContent, /starter_example_refused/u);
    assert.equal(announced(card).includes(done), !cancelling, 'the refusal does not remove the confirmation of the pause');
    assert.ok(help.isConnected && help.textContent.includes(correctionRef), 'the shipment request shows its reference');
  });

  test(`${locale}: a successful answer is shown without another read`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { accountPreferences, billingProfiles, profileEditor } = await import('../client/pages/account-views.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    const { profile } = answers['account.read'] as { profile: object };
    for (const [operation, build, load, list, name] of [
      ['account.addresses', () => accountPreferences(context), 'savedAddressLoad', 'addresses', 'line1'],
      ['account.billing', () => billingProfiles(context), 'billingLoad', 'ordererProfiles', 'fullName'],
      ['account.profile', () => profileEditor(context, readAccountData()), null, null, 'firstName'],
    ] as const) for (const end of ['refuse', 'lose', 'never'] as const) {
      const row = list ? (answers[operation] as Record<string, object[]>)[list]![0]! : profile;
      const answer = (text: string) => ({ ok: true, value: list ? { [list]: [{ ...row, [name]: text }] } : { profile: { ...row, [name]: text } } });
      const section = show(build());
      await settle();
      // One answer arrives. Every later request of this section fails or stays without an answer.
      const once = (text: string) => {
        let used = false;
        const respond = () => {
          if (!used) { used = true; return Promise.resolve(Response.json(answer(text))); }
          return end === 'refuse' ? Promise.resolve(Response.json({ ok: false, code: 'starter_example_refused' }))
            : end === 'lose' ? Promise.reject(new TypeError('lost')) : new Promise(() => {});
        };
        changed[operation] = respond;
        if (!list) changed['account.read'] = () => { used = true; return respond(); };
      };
      const shows = (text: string) => section.all().some(node => node.textContent === text || node.value === text);
      const check = (text: string) => {
        assert.ok(shows(text), `${operation} ${end}: ${text}`);
        assert.deepEqual(announced(section), [done], `${operation} ${end}`);
        assert.ok(!section.textContent.includes(copy[locale].notSubmitted), `${operation} ${end}`);
      };
      if (load) {
        once('Loaded text');
        formOf(section, copy[locale][load]).fire('submit');
        await settle();
        check('Loaded text');
      }
      once('Saved text');
      formOf(list ? within(section, list === 'addresses' ? 'data-saved-address' : 'data-billing-profile') : section, copy[locale].save).fire('submit');
      await settle();
      check('Saved text');
      delete changed['account.read'];
    }
  });

  test(`${locale}: a list keeps a saved change in every order of a save and a load`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { accountPreferences, billingProfiles } = await import('../client/pages/account-views.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    for (const [operation, build, load, list, name] of [
      ['account.addresses', accountPreferences, 'savedAddressLoad', 'addresses', 'line1'],
      ['account.billing', billingProfiles, 'billingLoad', 'ordererProfiles', 'fullName'],
    ] as const) for (const starts of ['write', 'read']) for (const answersFirst of ['write', 'read']) for (const followUp of ['refuse', 'lose', 'answer'] as const) {
      const order = `${operation}: ${starts} starts, ${answersFirst} answers, follow-up ${followUp}`;
      const requests = held(), row = (answers[operation] as Record<string, object[]>)[list]![0]!;
      const book = (text: string) => ({ [list]: [{ ...row, [name]: text }] });
      delete changed[operation];
      const section = show(build(context));
      const loads = formOf(section, copy[locale][load]);
      loads.fire('submit');
      await settle();
      changed[operation] = requests.send;
      const save = formOf(within(section, list === 'addresses' ? 'data-saved-address' : 'data-billing-profile'), copy[locale].save);
      for (const form of starts === 'write' ? [save, loads] : [loads, save]) form.fire('submit');
      await settle();
      const calls = requests.calls.splice(0), write = calls.find(call => call.body.action === 'upsert')!, read = calls.find(call => call.body.action === 'read')!;
      for (const call of answersFirst === 'write' ? [write, read] : [read, write]) {
        call.answer(book(call === write ? 'Saved text' : 'Old text'));
        await settle();
        for (const next of requests.calls.splice(0)) if (followUp === 'answer') next.answer(book(call === write || answersFirst === 'write' ? 'Refreshed text' : 'Old text')); else next[followUp]();
        await settle();
      }
      const text = section.textContent;
      assert.ok(text.includes(followUp === 'answer' ? 'Refreshed text' : 'Saved text') && !text.includes('Old text'), order);
      assert.ok(announced(section).join(' ').includes(done) && !text.includes(copy[locale].notSubmitted), order);
    }
  });

  test(`${locale}: a card names a charge date only for a scheduled charge or a pending payment`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const status of ['active', 'paused', 'cancelled']) for (const nextCycleAt of [liveRow.nextCycleAt, null])
      for (const source of ['retained_terms', 'frozen_claim', 'frozen_obligation']) for (const chargeAt of [liveRow.nextCycleAt, null]) {
        changed['account.read'] = accountWith([{ ...liveRow, status, nextCycleAt, nextCharge: { source, currency, amountMinor: 12345, chargeAt } }]);
        const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
        await settle();
        const named = section.textContent.includes(pl ? 'Data obciążenia' : 'Charge date');
        const expected = chargeAt !== null && (source === 'frozen_obligation' || source === 'retained_terms' && status === 'active' && nextCycleAt !== null);
        assert.equal(named, expected, [status, nextCycleAt, source, chargeAt].join(' '));
      }
  });

  test(`${locale}: a refusal in the receipt takes the focus that the replaced form lost`, async t => {
    const writes = held(), changed: Record<string, unknown> = {};
    install(t, changed);
    const { accountPreferences } = await import('../client/pages/account-views.ts');
    const page = document as unknown as { activeElement: FakeNode | null; body: FakeNode };
    for (const from of ['submit', 'field', 'elsewhere']) {
      delete changed['account.addresses'];
      const section = show(accountPreferences(pageContext({ config: store, locale, key: 'account' })));
      const load = formOf(section, copy[locale].savedAddressLoad);
      load.fire('submit');
      await settle();
      const form = formOf(within(section, 'data-saved-address'), copy[locale].save), focused: FakeNode[] = [];
      for (const node of section.all()) node.focus = () => { focused.push(node); };
      page.activeElement = from === 'elsewhere' ? section : form.all().find(node => from === 'submit' ? node.getAttribute('type') === 'submit' : node.getAttribute('name') === 'line1')!;
      changed['account.addresses'] = writes.send;
      form.fire('submit');
      delete changed['account.addresses'];
      load.fire('submit');
      page.activeElement = page.body;
      await settle();
      assert.equal(form.isConnected, false);
      writes.calls.splice(0)[0]!.refuse('starter_address_in_use');
      await settle();
      assert.deepEqual(focused.map(node => node.isConnected && node.textContent.includes('starter_address_in_use')), from === 'elsewhere' ? [] : [true], from);
    }
  });

  test(`${locale}: a shipment request answers on the page after its card changes`, async t => {
    const support = held(), changed: Record<string, unknown> = {};
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const answered = { next: null, requests: [{ kind: 'shipment', topic: 'item', requestId: correctionRef, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] };
    for (const [change, rows] of [
      ['a later cycle', [{ ...liveRow, nextCycleAt: '2099-02-20T12:00:00Z' }]], ['a pause', [{ ...liveRow, status: 'paused' }]],
      ['a cancellation', [{ ...liveRow, status: 'cancelled', nextCycleAt: null }]], ['no subscription', []],
    ] as const) for (const end of ['answer', 'refuse', 'lose'] as const) {
      changed['account.read'] = accountWith([liveRow]);
      delete changed['account.support'];
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      const help = within(section, 'data-shipment-requests');
      help.open = true;
      help.fire('toggle');
      await settle();
      changed['account.support'] = support.send;
      const ask = help.all().find(node => node.tagName === 'BUTTON')!;
      ask.fire('click');
      await settle();
      changed['account.read'] = accountWith([...rows]);
      section.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].careRead)!.fire('click');
      await settle();
      const call = support.calls.splice(0)[0]!;
      if (end === 'answer') call.answer(answered); else if (end === 'refuse') call.refuse('starter_shipment_review_unavailable'); else call.lose();
      await settle();
      const visible = (node: FakeNode | null): boolean => !node || !node.hidden && visible(node.parent);
      const text = end === 'answer' ? correctionRef : end === 'refuse' ? (pl ? 'Ta przesyłka jest niedostępna.' : 'This shipment is unavailable.')
        : (pl ? 'Ponów tę samą prośbę.' : 'Retry the same request.');
      assert.ok(section.all().some(node => node.textContent.includes(text) && !node.children.some(child => child.tagName !== '#TEXT') && visible(node)), `${change}: ${end}`);
      // The buyer can send the same request again after a lost answer.
      if (end === 'lose') assert.ok(ask.isConnected && !ask.disabled, change);
    }
  });

  test(`${locale}: a change is confirmed when its subscription leaves the account or cannot be read again`, async t => {
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const next of ['gone', 'unread'] as const) {
      const address = held(), changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.address': address.send };
      install(t, changed);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      formOf(section, copy[locale].save).fire('submit');
      await settle();
      changed['account.read'] = next === 'gone' ? accountWith([]) : null;
      address.calls[0]!.answer({ outcome: 'applied_from_next_parcel', appliesFrom: 'next_parcel', replayed: false });
      await settle();
      assert.ok(announced(section).includes(copy[locale].addressNextParcel), next);
      assert.ok(!section.textContent.includes(copy[locale].notSubmitted), next);
    }
  });

  test(`${locale}: a card replacement answers after its subscription leaves the account`, async t => {
    const setup = held(), changed: Record<string, unknown> = {
      'account.read': accountWith([{ ...liveRow, cardBinding: { kind: 'individual', methodId: addressId, unusable: false } }]), 'account.paymentMethodSetup': setup.send };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const press = (label: string) => section.all().find(node => node.tagName === 'BUTTON' && node.textContent === label)!.fire('click');
    press(pl ? 'Wymień kartę' : 'Replace card');
    await settle();
    changed['account.read'] = accountWith([]);
    press(copy[locale].careRead);
    await settle();
    setup.calls[0]!.answer({ status: 'replaced' });
    await settle();
    assert.ok(announced(section).includes(pl ? 'Karta została wymieniona.' : 'Card replaced.'), section.textContent);
  });

  test(`${locale}: an invoice or order form that a reload replaced still answers`, async t => {
    const correction = held(), recovery = held(), history = answers['account.invoice'] as { documents: object[] };
    const order = (answers['account.orders'] as { orders: object[] }).orders[0]!;
    install(t, { 'account.read': accountWith([]), 'account.invoiceCorrection': correction.send, 'checkout.recoveryStart': recovery.send,
      'account.orders': { orders: [{ ...order, recoverableCheckout: true }] }, 'account.invoice': { ...history, documents: [{ ...history.documents[0], isCurrent: true }] } });
    const { invoicesPage } = await import('../client/pages/account.ts');
    const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices' })));
    await settle();
    const read = async () => { formOf(page, copy[locale].read).fire('submit'); await settle(); };
    await read();
    const form = formOf(page, copy[locale].save), payment = formOf(page, copy[locale].completeOrderPayment);
    form.fire('submit');
    payment.fire('submit');
    await settle();
    await read();
    page.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].reload)!.fire('click');
    await settle();
    assert.ok(!form.isConnected && !payment.isConnected);
    correction.calls[0]!.answer({ contractVersion: 'customer.billing.v1', eventId: correctionRef });
    recovery.calls[0]!.refuse('starter_order_not_recoverable');
    await settle();
    assert.ok(page.textContent.includes(correctionRef), 'the correction shows its reference');
    assert.ok(page.textContent.includes('starter_order_not_recoverable'));
  });

  test(`${locale}: the default hints say which details are saved`, async t => {
    install(t);
    const { billingProfiles } = await import('../client/pages/account-views.ts');
    const section = show(billingProfiles(pageContext({ config: store, locale, key: 'account' })));
    formOf(section, copy[locale].defaultsRead).fire('submit');
    await settle();
    const list = section.all().find(node => node.tagName === 'DL')!;
    const saved = pl ? 'Zapisano' : 'Saved', missing = pl ? 'Nie zapisano' : 'Not saved';
    assert.deepEqual(list.children.map(node => node.textContent), pl
      ? ['Dotyczy', copy[locale].preferenceAny, 'Metoda płatności', copy[locale].preferenceCard, 'Domyślny adres dostawy', saved, 'Domyślny adres rozliczeniowy', missing,
        'Domyślny profil rozliczeniowy', missing, 'Uwagi do dostawy', missing, 'Wskazówki dla kuriera', missing]
      : ['Applies to', copy[locale].preferenceAny, 'Payment method', copy[locale].preferenceCard, 'Default delivery address', saved, 'Default billing address', missing,
        'Default billing profile', missing, 'Delivery notes', missing, 'Courier instructions', missing]);
  });
}

test('no order of two writes and two reads hides the write that started last, and a follow-up read shows both', async () => {
  const { answerOrder } = await import('../client/pages/account-views.ts');
  const names = ['a', 'b', 'read 1', 'read 2'], orders: number[][] = [];
  // Every request starts, reaches the server and answers, so each order holds its number three times. Equal requests start in turn.
  (function extend(order: number[], steps: number[]) {
    if (order.length === 12) { orders.push(order); return; }
    for (const [request, done] of steps.entries()) if (done < 3 && (done || request % 2 === 0 || steps[request - 1]! > 0))
      extend([...order, request], steps.map((step, index) => step + Number(index === request)));
  })([], [0, 0, 0, 0]);
  assert.equal(orders.length, 92_400);
  for (const followUp of ['fails', 'answers at once', 'answers last']) for (const order of orders) {
    let server = '', page = '', lastAnswered = '', lastRead = 0;
    const steps = [0, 0, 0, 0], snapshots: string[] = [], answers: Array<(value: unknown) => void> = [], waiting: Array<() => void> = [];
    const redraws = answerOrder(value => { page = String(value); }, () => ({ then(run: (result: unknown) => void) {
      const value = server;
      if (followUp === 'answers at once') run({ ok: true, value });
      else if (followUp === 'answers last') waiting.unshift(() => { run({ ok: true, value }); });
      else run({ ok: false, code: 'starter_example_refused' });
    } }) as never);
    for (const request of order) {
      const step = steps[request]!++, write = request < 2;
      if (step === 0) answers[request] = redraws(write ? 'write' : 'read')();
      else if (step === 1) { if (write) server += names[request]; snapshots[request] = server; }
      else {
        if (write && names[request]! > lastAnswered) lastAnswered = names[request]!;
        if (!write) lastRead = Math.max(lastRead, request);
        answers[request]!(snapshots[request]);
        // Before any write answers, the page shows the read that started last.
        if (!lastAnswered && followUp === 'fails') assert.equal(page, snapshots[lastRead], order.join());
      }
      if (!page.includes(lastAnswered)) assert.fail(`${followUp}: ${order.join()} hides ${lastAnswered}`);
    }
    for (const run of waiting) run();
    if (followUp !== 'fails' && page.length !== 2) assert.fail(`${followUp}: ${order.join()} ends with "${page}"`);
  }
});
