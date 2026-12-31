import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { copy } from '../owned/copy.ts';
import { fragments } from '../owned/fragments.ts';
import { assertConfig, type StoreConfig } from '../shared/config.ts';
import { paymentConfirmingCopy } from '../shared/limits.ts';
import type { ReturnStatus } from '@openlup/platform/fulfillment/contracts';
import { localTime, type Locale, type Localized } from '../shared/locales.ts';
import { purchaseLabel } from '../shared/offer.ts';
import { minimumCart } from '../shared/subscription-offer.ts';
import { price } from '../client/buyer-view.ts';
import { managedOperations } from '../shared/operation-types.ts';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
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
  get name() { return this.getAttribute('name'); }
  get valueAsNumber() { return Number(this.value); }
  get parentElement(): FakeNode | null { return this.parent; }
  get lastElementChild(): FakeNode | null { return this.children.filter(child => child.tagName !== '#TEXT').at(-1) ?? null; }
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
  /** A control that is off by itself or through a fieldset around it. */
  get off(): boolean { return ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(this.tagName) && (this.disabled || this.parent?.offInside === true); }
  get offInside(): boolean { return this.tagName === 'FIELDSET' && this.disabled || this.parent?.offInside === true; }
  /** An edit reaches the elements around the control, as in a browser. */
  fire(type: string, target: FakeNode = this) {
    if (type === 'click' && this.off) return;
    for (const run of this.listeners.get(type) ?? []) run({ preventDefault() {}, target });
    if (type === 'input' || type === 'change') this.parent?.fire(type, target);
  }
  reportValidity() { return true; }
  /** Every required input has a value. */
  checkValidity() { return this.all().every(node => node.tagName !== 'INPUT' || !node.hasAttribute('required') || node.value !== ''); }
  setCustomValidity() {}
  contains(node: FakeNode | null) { return node !== null && this.all().includes(node); }
  closest(): FakeNode | null { return this.tagName === 'FIELDSET' && this.className === 'lock' ? this : this.parent?.closest() ?? null; }
  matches() { return this.off; }
  /** Only a named input is found, which is how the checkout reads the consent. */
  querySelector(selector?: string): FakeNode | null { return this.all().find(node => node.name !== null && selector === `input[name="${node.name}"]`) ?? null; }
  querySelectorAll() { return []; }
  /** The focus of a removed element falls to the page. */
  remove() {
    const page = (globalThis as unknown as { document?: { activeElement: FakeNode | null; body: FakeNode } }).document;
    if (this.parent && page?.activeElement && this.contains(page.activeElement)) page.activeElement = page.body;
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  replaceWith(node: FakeNode) {
    if (!this.parent) return;
    this.parent.children = this.parent.children.map(child => child === this ? node : child);
    node.parent = this.parent; this.parent = null;
  }
  showModal() {} close() {} before() {} focus() { if (this.isConnected && !this.off) (document as unknown as { activeElement: FakeNode }).activeElement = this; } scrollIntoView() {} click() {}
  all(): FakeNode[] { return [this, ...this.children.flatMap(child => child.all())]; }
}
const textNode = (text: string) => Object.assign(new FakeNode('#text'), { text });

const orderRef = '00000000-0000-4000-8000-0000000000a1', documentRef = '00000000-0000-4000-8000-0000000000a2';
const addressId = '00000000-0000-4000-8000-0000000000a3', profileId = '00000000-0000-4000-8000-0000000000a4';
const subscriptionId = '00000000-0000-4000-8000-0000000000a5', attemptRef = '00000000-0000-4000-8000-0000000000a6';
const correctionRef = '00000000-0000-4000-8000-0000000000a7';
// A store has its own currency and time zone and may opt in to the diagnostics. These tests set all three themselves.
const inCurrency = (code: string): StoreConfig => JSON.parse(JSON.stringify(Object.values(configurations)[0]!, (key, value: unknown) =>
  key === 'currency' ? code : key === 'timezone' ? 'Europe/Berlin' : key === 'demoDiagnostics' ? undefined : value)) as StoreConfig;
const store = inCurrency('EUR');
/** A store in the US offers no saved address for a subscription. A generated store changes `store`, so each case sets its own country. */
const choosing = { ...store, market: { ...store.market, country: 'DE' }, purchase: { ...store.purchase, taxBasis: 'tax_inclusive' } } as typeof store;
const salesTax = { ...store, market: { ...store.market, country: 'US' } } as typeof store;
const currency = store.market.currency, total = { amountMinor: 12345, currency };
const clientId = '00000000-0000-4000-8000-0000000000a8', caseRef = 'acquisition-case:00000000-0000-4000-8000-0000000000a9';
const review = { contractVersion: 'commerce.order-review.v1', reviewRef: 'order-review:00000000-0000-4000-8000-0000000000aa', rating: 4, comment: 'Good', moderation: 'pending', createdAt: '2030-01-06T12:00:00Z' };
/** A subscription as the account read sends it, before a test changes some of its fields. */
const plainRow = { subscriptionId, nextCycleAt: null, editCutoffAt: null, shippingSavedAddressId: null, blocker: null, pause: null, winback: null, chargeAt: null, nextCharge: null,
  promisedArrival: { available: false }, action: null, payment: { healthState: 'healthy', unattendedChargeAuthorizedAt: '2030-01-01T12:00:00Z', stockWaitState: null }, deliveryAlignment: null, effectiveAddress: null, saveOfferGeneration: null };
const blockedAction = { subscriptionId, orderId: null, blockedReason: 'payment_blocked', failureCause: 'method_dead', recoveryEligible: false, dueAt: null, nextRetryAt: null };
const invoiceHistory = { kind: 'found', accountRef: 'account-1', orderId: orderRef,
  documents: [{ documentRef, invoiceRef: 'INV-1', parentDocumentRef: null, role: 'original', status: 'issued', issuedAt: '2030-01-03 12:00:00+00', clearance: null,
    documentKind: null, artifact: 'invoice', providerDocumentNumber: null, totalGrossMinor: 12345, currency, emailState: 'pending',
    isCurrent: false, createdAt: '2030-01-02T12:00:00Z', downloadAvailable: true }],
  buyerSnapshot: { name: 'Ada Buyer', email: 'buyer@example.test', taxId: null, companyName: null, source: 'legacy_x',
    addressSource: 'legacy_y', ordererProfileId: null, billingAddressId: null, legacyFallback: true, address: { line1: 'Example Street 1', postalCode: '00-001', city: 'Exampletown', country: store.market.country } } };
const answers: Record<string, unknown> = {
  'account.read': { profile: { clientId, email: 'buyer@example.test', firstName: 'Ada', lastName: 'Buyer', phone: null, lifecycleStage: 'customer' }, subscriptionControl: null, subscriptionEditors: [],
    fullProjection: { ok: false, code: 'starter_account_projection_binding_required' },
    accountEvents: [{ eventType: 'customer.invoice_correction_requested', entityType: 'invoice', entityId: documentRef, eventId: correctionRef, occurredAt: '2030-01-04T12:00:00Z' }],
    renewal: { subscriptions: [{ ...plainRow, status: 'paused', action: blockedAction, payment: { ...plainRow.payment, healthState: 'blocked' },
      nextCharge: { source: 'frozen_obligation', currency, amountMinor: 12345, chargeAt: '2030-01-09T12:00:00Z' },
      pause: { pausePreset: '1_month', pauseStartedAt: '2030-01-01T12:00:00Z', pauseEndsAt: '2030-02-01T12:00:00Z' },
      winback: { subscription_id: subscriptionId, status: 'refused', refusal: 'consent_missing', delivery_reference: null } }] } },
  'account.orders': { orders: [{ orderId: orderRef, status: 'failed', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false,
    refunds: [{ status: 'pending', amountMinor: 500, currency, positions: [{ sourceOrdinal: 0, lineKey: 'line-1', quantity: 1, amountMinor: 500, vatRateBps: 0, netDeltaMinor: -500, taxDeltaMinor: 0 }] }] }] },
  'account.orderDetail': { order: { orderId: orderRef, orderRef, status: 'paid', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false,
    lines: [{ lineId: 'line-1', skuId: null, title: 'Item', quantity: 1, unitPrice: total, total }], fulfillment: { fulfillmentOrderId: null, status: 'label_created',
      trackingNumber: 'TRACK-1', trackingTimeline: [{ eventType: 'handed_over', label: 'handed over', occurredAt: '2030-01-05T12:00:00Z' }] } } },
  'account.profile': { contractVersion: 'customer.self_service.v1', profile: { clientId, email: 'buyer@example.test', firstName: 'Ada', lastName: 'Buyer', phone: null, lifecycleStage: 'customer' } },
  'account.addresses': { contractVersion: 'customer.addresses.v1', ordererProfiles: [], billingProfilesAvailable: true, addresses: [{ addressId, kind: 'shipping', label: 'Home', recipientName: 'Ada Buyer',
    contactPhone: null, companyName: null, taxId: null, line1: 'Example Street 1', line2: null, postalCode: '00-001', city: 'Exampletown', country: store.market.country, isDefault: false,
    deliveryNotes: null, courierInstructions: null, lastUsedAt: null, createdAt: '2030-01-01T12:00:00Z', updatedAt: '2030-01-01T12:00:00Z' }] },
  'account.billing': { contractVersion: 'customer.billing.v1', ordererProfiles: [{ profileId, label: null, fullName: 'Ada Buyer', email: 'buyer@example.test', phone: null, companyName: null, taxId: null,
    companyIdentitySource: 'registry_x', isDefault: false, createdAt: '2030-01-01T12:00:00Z', updatedAt: '2030-01-01T12:00:00Z' }] },
  'account.paymentPreference': ({ action }: { action?: string }) => { const preference = { scope: 'any', methodKind: 'demo-card', lastSelectedAt: '2030-01-01T12:00:00Z' }; return action === 'save' ? { preference } : { preferences: [preference] }; },
  'account.deliveryPreference': ({ action }: { action?: string }) => action === 'save' ? { preference: { scope: 'any', deliveryKind: 'courier', providerKind: 'demo-warehouse', carrierKind: 'demo-carrier',
    carrierCode: 'demo', serviceCode: 'demo-standard', pickupPoint: null, lastSelectedAt: '2030-01-01T12:00:00Z' } } : { preferences: [] },
  'account.defaults': { version: 'commerce.customer_defaults_snapshot.v1', clientId,
    payment: { available: true, scope: 'any', methodKind: 'demo-card', source: 'customer_payment_preferences', applied: false },
    addresses: { hasDefaultShippingAddress: true, defaultShippingAddressId: addressId, hasDefaultBillingAddress: false, defaultBillingAddressId: null,
      hasDefaultOrdererProfile: false, defaultOrdererProfileId: null, hasDeliveryNotes: false, hasCourierInstructions: false, source: 'customer_address_profiles', applied: false },
    redactedFields: ['contact'] },
  'account.support': { next: null, requests: [{ kind: 'export', requestId: addressId, entityId: null, status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] },
  'account.consent': { contractVersion: 'customer.communication_preferences.v1', contact: null,
    marketingNewsletter: { purpose: 'marketing_newsletter', state: 'unknown', granted: false, source: null, reason: null, capturedAt: null, updatedAt: null } },
  'account.invoice': ({ documentRef: one }: { documentRef?: string }) => one !== undefined ? { contentType: 'text/plain', fileName: 'INV-1.txt', base64: 'QQ==' } : invoiceHistory,
  'account.invoiceCorrection': { contractVersion: 'customer.billing.v1', eventId: correctionRef },
  'review.read': { review, media: [] },
  'review.submit': { ...review, rating: 5, comment: 'Better' },
  'auth.request': { accepted: true },
  'auth.signOut': { signedOut: true },
  'unsubscribe.apply': { applied: true, permissionRef: 'permission-1' },
  'acquisition.submit': { caseRef }, 'partners.submit': { caseRef },
  'return.request': { returnRequestId: documentRef, status: 'requested', replayed: false },
  'checkout.read': { orderRef, status: 'pending_payment', total },
  'checkout.payment': { orderRef, attemptRef, state: 'indeterminate', methodKey: 'primary', paymentBlocked: false, canTokenPay: false, continuationAvailable: false, canInlineRetry: false },
};
/** What the host answers after a change of a subscription. */
const changedAddress = { outcome: 'applied_from_next_parcel', appliesFrom: 'next_parcel', futureDestinationId: addressId, replayed: false,
  currentParcel: { outcome: 'skipped', reason: null, orderId: null, shipmentId: null, destinationId: null } };
const changedSelection = { status: 'applied', subscriptionId, shippingAddressId: addressId, subscriptionStatus: 'active', nextCycleAt: null, templateVersion: 1, eventId: correctionRef };
const changedCycle = { outcome: 'applied', actorId: clientId, idempotencyKey: 'key-1', commandFingerprint: 'c'.repeat(64), subscriptionId, originalState: 'active', nextCycleAt: null, revision: 'r1', eventId: correctionRef };

const settle = async () => { for (let turn = 0; turn < 30; turn++) await new Promise(resolve => setImmediate(resolve)); };

/** What is wrong with an answer that the host would refuse to send, and `undefined` for a good one. */
function answerProblem(operation: string, value: unknown, input: Record<string, unknown> = {}): string | undefined {
  type Contract = { wire: { safeParse(value: unknown): { success: boolean; error?: Error } }; select?: (input: Record<string, unknown>) => Contract['wire'] };
  const contract = (managedOperations as unknown as Record<string, Contract>)[operation];
  if (!contract) return `${operation}: the host has no such operation`;
  const { success, error } = (contract.select?.(input) ?? contract.wire).safeParse(JSON.parse(JSON.stringify(value)));
  return success ? undefined : `${operation}: ${error?.message}`;
}
/** An answer that a test gives to a view itself, checked like one that a page fetches. */
function hostAnswer<Value>(operation: string, value: Value, input?: Record<string, unknown>): Value {
  assert.equal(answerProblem(operation, value, input), undefined);
  return value;
}

/** A store page host. Each answer has to satisfy the response schema of its operation, or the test fails. */
function install(t: TestContext, changed: Record<string, unknown> = {}) {
  const remembered = new Map([[`neutral-store:purchase:v2:${store.id}`, JSON.stringify({ orderRef })]]);
  const listeners = { addEventListener() {}, removeEventListener() {} };
  const problems: string[] = [];
  const check = async (operation: string, input: Record<string, unknown>, response: Response) => {
    const body = await response.clone().json() as { ok: boolean; value?: unknown };
    const problem = body.ok ? answerProblem(operation, body.value, input) : undefined;
    if (problem) problems.push(problem);
    return response;
  };
  t.after(() => assert.deepEqual([...new Set(problems)], [], 'a fixture has a shape that the host never sends'));
  const globals: Record<string, unknown> = {
    Node: FakeNode,
    document: { createElement: (tag: string) => new FakeNode(tag), createTextNode: textNode, querySelector: () => null, activeElement: null,
      visibilityState: 'visible', body: new FakeNode('body'), ...listeners },
    window: { setTimeout: () => 0, clearTimeout() {}, dispatchEvent() {}, ...listeners },
    location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' }, history: { replaceState() {} },
    sessionStorage: { getItem: (key: string) => remembered.get(key) ?? null, setItem() {}, removeItem() {} },
    fetch: async (url: string, init?: { body?: string }) => {
      const operation = decodeURIComponent(String(url)).split('/').at(-1)!, input = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      const answer = Object.hasOwn(changed, operation) ? changed[operation] : undefined;
      if (typeof answer === 'function') return check(operation, input, await (answer(input) as Promise<Response>));
      const known = answers[operation], stored = typeof known === 'function' ? known(input) as unknown : known;
      const value = Object.hasOwn(changed, operation) ? changed[operation] : stored;
      if (value instanceof Promise) return check(operation, input, await (value as Promise<Response>));
      return check(operation, input, Response.json(value ? { ok: true, value } : { ok: false, code: 'starter_example_refused', issues: [{ path: 'email', code: 'raw_issue_code' }] }));
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
}

/** The smallest cart that this store sells. A store can sell one purchase mode, or need several products for its minimum. */
function smallestCart(config: StoreConfig) {
  for (const mode of ['one_time', 'subscription'] as const) {
    const cart = minimumCart(config.offer, config.subscriptionOffers.classic, mode);
    if (cart) return { schemaVersion: 1, configuration: config.id, mode, cadenceDays: cart.cadence, lines: cart.lines } as const;
  }
  throw new Error('This store sells no cart.');
}

type Page = {
  config: typeof store; locale: Locale; key: string; query?: string; onDispose?: (run: () => void) => void;
  capabilities?: unknown; navigate?: (path: string) => void;
};
const pageContext = ({ config, locale, key, query = '', onDispose = () => {}, capabilities, navigate = () => {} }: Page) => ({ config, locale, route: { key, locale }, query: new URLSearchParams(query), fragments,
  catalogueProducts: config.offer.products, t: (name: keyof typeof copy[Locale]) => copy[locale][name], money: (amountMinor: number) => price({ locale }, { amountMinor, currency: config.market.currency }),
  ...(capabilities ? { capabilities } : {}),
  getCart: () => smallestCart(config),
  setCart() {}, navigate, onDispose }) as never;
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
    await settle();
    // The checkout and completion pages show their own flow; the other forms are sent as they stand.
    if (!['checkout', 'completion'].includes(name)) for (const node of page.all()) if (node.tagName === 'FORM') {
      await settle();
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
      for (const internal of [...(page === 'support' || page === 'account' ? [] : [addressId]), profileId, attemptRef, clientId, 'account-1', review.reviewRef, 'permission-1',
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
    assert.ok(within(nodes.preferences!, 'data-billing-profile').textContent.includes('buyer@example.test'), 'a billing profile shows its details');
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
    for (const page of ['acquisition', 'partners']) assert.ok(plain(page).split('\n').includes(caseRef), `${page}: case reference`);
    assert.match(plain('review'), pl ? /Dziękujemy za opinię/u : /Thank you for your review/u);
    assert.ok(plain('review').includes(pl ? 'Ocena\n5\nKomentarz\nBetter' : 'Rating\n5\nComment\nBetter'), 'the page shows the review that was just saved');
    assert.ok(!plain('review').includes('Good') && !plain('review').includes(pl ? 'Nic jeszcze nie zapisano.' : 'Nothing is saved yet.'), 'the earlier answer is gone');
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
  assert.doesNotThrow(() => assertConfig(structuredClone(store)));
  for (const demoDiagnostics of [true, false]) assert.doesNotThrow(() => assertConfig({ ...structuredClone(store), demoDiagnostics }));
  for (const demoDiagnostics of ['true', 1, null])
    assert.throws(() => assertConfig({ ...structuredClone(store), demoDiagnostics } as never), /starter_configuration_invalid/u);
});

test('an amount follows the decimals of its currency on every buyer page', async t => {
  install(t);
  const { formatCardAmount } = await import('../client/pages/checkout-continuation-view.ts');
  const context = { locale: 'en' } as never;
  for (const [code, digits] of [['JPY', '12,345'], ['EUR', '123.45'], ['KWD', '12.345']] as const) for (const format of [price, formatCardAmount])
    assert.equal(format(context, { amountMinor: 12345, currency: code }).replace(/[^\d.,]/gu, ''), digits, code);
  const { quoteRows } = await import('../client/editors/view.ts');
  for (const [code, digits] of [['JPY', '+1,000'], ['EUR', '+10.00'], ['KWD', '+1.000']] as const) for (const [change, sign] of [[1000, '+'], [0, '+'], [-1000, '-']] as const) {
    const money = (amountMinor: number) => ({ amountMinor, currency: code });
    const cells = (quoteRows(pageContext({ config: store, locale: 'en' as Locale, key: 'account' }), money(12345), money(12345 + change), money(change)) as unknown as FakeNode).children.map(node => node.textContent);
    assert.equal(cells[1]!.replace(/[^\d.,]/gu, ''), price(context, money(12345)).replace(/[^\d.,]/gu, ''));
    assert.equal(cells[3], price(context, money(12345 + change)));
    assert.ok(cells[5]!.startsWith(sign), cells[5]);
    if (change) assert.equal(cells[5]!.replace(/[^\d.,]/gu, ''), digits.slice(1), code);
  }
  const { subscriptionEditorEntries } = await import('../client/editors/entries.ts');
  const editor = { ...liveRow, templateVersion: 1, compositionConstraint: null, offerVersion: 'classic', canEditUpcomingPackage: true, editBlockedReason: null, lines: [], recurringTotal: { amountMinor: 12345, currency: 'JPY' } };
  const entries = show(subscriptionEditorEntries(pageContext({ config: inCurrency('JPY'), locale: 'en' as Locale, key: 'account' }), Promise.resolve({ ok: true, value: { subscriptionEditors: [editor] } }) as never));
  await settle();
  assert.ok(entries.textContent.includes('¥12,345'), entries.textContent);
  // No page of this client divides an amount itself. The operator console in `client/admin` is another client.
  for (const file of readdirSync(new URL('../client/', import.meta.url), { recursive: true }) as string[]) if (file.endsWith('.ts') && !file.startsWith('admin'))
    assert.doesNotMatch(readFileSync(new URL(`../client/${file}`, import.meta.url), 'utf8'), /(?:minor|amount|price|total)\)?\s*\/\s*100\b/iu, file);
  // The page context of the store formats with the same function.
  assert.match(readFileSync(new URL('../client/main.ts', import.meta.url), 'utf8'), /money: amountMinor => price\(/u);
});

test('an order answer shows each of its details under its own label', async t => {
  install(t);
  const { orderView } = await import('../client/buyer-view.ts');
  for (const locale of store.market.locales) {
    const pl = (locale as string) === 'pl', context = pageContext({ config: store, locale, key: 'completion' });
    const rows = (operation: string, value: unknown, input?: Record<string, unknown>) => {
      const cells = (orderView(context, hostAnswer(operation, value, input)) as unknown as FakeNode).children.map(node => node.textContent.replace(/\s/gu, ' '));
      return Object.fromEntries(cells.flatMap((cell, at) => at % 2 ? [] : [[cell, cells[at + 1]!]]));
    };
    const amount = (minor: number) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(minor / 100).replace(/\s/gu, ' ');
    const ref = { [copy[locale].orderRef]: orderRef }, sum = { [pl ? 'Razem' : 'Total']: amount(12345) }, waiting = { [copy[locale].status]: pl ? 'Oczekuje na płatność' : 'Waiting for payment' };
    assert.deepEqual(rows('checkout.payment', { orderRef, attemptRef, state: 'expired', paymentBlocked: false, readerAuthority: 'customer' }, { action: 'inspect' }),
      { ...ref, [copy[locale].payment]: pl ? 'Wygasła' : 'Expired' });
    // The terms and the date of an order that a recovery answer carries stay on the page.
    const order = { orderId: orderRef, orderRef, orderNumber: '1', clientId, paymentIntentId: null, mode: 'subscription_cycle', cadenceDays: 28, createdAt: '2030-01-02T12:00:00Z', total };
    assert.deepEqual(rows('checkout.recovery', { originalOrderRef: orderRef, latestOrderRef: orderRef, recoverable: true, order }, { action: 'inspect' }),
      { ...ref, [pl ? 'Data zamówienia' : 'Ordered']: dayText('2030-01-02T12:00:00Z', locale), [copy[locale].purchaseMode]: purchaseLabel('subscription', locale, 28), ...sum });
    // The host names an order without a subscription `one_time_order`.
    assert.deepEqual(rows('checkout.read', { orderRef, status: 'pending_payment', total, tax: { amountMinor: 2345, currency }, mode: 'one_time_order' }),
      { ...ref, ...waiting, [copy[locale].purchaseMode]: purchaseLabel('one_time', locale), [pl ? 'Podatek' : 'Tax']: amount(2345), ...sum });
    // A fixture host names the latest payment attempt on the order.
    assert.deepEqual(rows('checkout.read', { orderRef: 'a'.repeat(64), status: 'pending_payment', attemptState: 'refused', createdAt: '2030-01-02T12:00:00Z', updatedAt: '2030-01-02T12:00:00Z' }),
      { [copy[locale].orderRef]: 'a'.repeat(64), [pl ? 'Data zamówienia' : 'Ordered']: dayText('2030-01-02T12:00:00Z', locale), ...waiting, [copy[locale].payment]: pl ? 'Odrzucona' : 'Declined' });
  }
});

/** The values one `CHECK (column IN (...))` of the installed platform schema admits. */
function databaseStatuses(migration: string, constraint: string): string[] {
  const root = createRequire(import.meta.url).resolve('@openlup/platform/package.json').replace(/package\.json$/u, '');
  const check = readFileSync(`${root}sql/${migration}`, 'utf8').split(`CONSTRAINT ${constraint} CHECK`)[1]!;
  return [...check.slice(0, check.indexOf(')')).matchAll(/'([a-z_]+)'/gu)].map(match => match[1]!);
}

test('every status of the platform contracts has buyer text in every language', async () => {
  const { buyerStatuses, statusText } = await import('../client/buyer-view.ts');
  buyerStatuses.return satisfies Record<ReturnStatus, Localized>
    & Partial<Record<Exclude<keyof typeof buyerStatuses.return, ReturnStatus>, never>>;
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
    'checkout.read': { orderRef, status: 'pending_payment', total },
    'checkout.payment': { orderRef, attemptRef: null, state: null, methodKey: null, paymentBlocked: false, canTokenPay: false, continuationAvailable: false, canInlineRetry: false },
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
  assert.ok(page.textContent.includes(orderRef), 'the page still names the order');
  for (const dispose of disposers) dispose();
  const issues = issuesView(context, [{ path: 'lines.0', code: 'cart_duplicate_sku', message: 'Combine the lines.' }]) as unknown as FakeNode;
  assert.match(issues.textContent, /cart_duplicate_sku\s+Combine the lines\./u);
  assert.doesNotMatch(issues.textContent, /path|lines\.0/u);
});

for (const locale of store.market.locales) test(`${locale}: a captured payment whose order does not read paid yet says that it is being confirmed, also after the last reading`, async t => {
  install(t, { 'checkout.payment': { orderRef, attemptRef, state: 'captured', methodKey: 'primary', paymentBlocked: true, canTokenPay: false, continuationAvailable: false, canInlineRetry: false } });
  const loop: Array<() => void> = [], disposers: Array<() => void> = [];
  (window as unknown as { setTimeout: unknown }).setTimeout = (run: () => void) => loop.push(run);
  const { completionPage } = await import('../client/pages/checkout.ts');
  const page = show(completionPage(pageContext({ config: store, locale, key: 'completion', onDispose: run => { disposers.push(run); } })));
  await settle();
  let readings = 0;
  for (; loop.length > 0; readings++) { loop.shift()!(); await settle(); }
  assert.equal(readings, 60);
  assert.ok(page.textContent.includes(paymentConfirmingCopy[locale]));
  assert.match(page.textContent, (locale as string) === 'pl' ? /Potwierdzamy.*e-mailem/u : /being confirmed.*by e-mail/u);
  assert.ok(!page.textContent.includes(copy[locale].recoveryUnavailable));
  assert.equal(page.all().filter(node => node.tagName === 'FORM').length, 0);
  for (const dispose of disposers) dispose();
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
const liveRow = { ...plainRow, status: 'active', nextCycleAt: '2099-01-20T12:00:00Z', editCutoffAt: '2099-01-10T12:00:00Z', cadenceDays: 28 };
const dayText = (iso: string, locale: Locale) => new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(iso));
const accountWith = (subscriptions: unknown[]) => ({ ...answers['account.read'] as object, accountEvents: [], renewal: { subscriptions } });

for (const locale of store.market.locales) {
  const pl = (locale as string) === 'pl', done = pl ? 'Gotowe.' : 'Done.';

  test(`${locale}: a saved form that its own answer replaces leaves its confirmation on the page`, async t => {
    const changed: Record<string, unknown> = {};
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
      // An edit of the new form is not saved, so the confirmation goes. The next save brings it back.
      edit().fire('input');
      assert.ok(!announced(section).includes(done), `${operation}: an edit is not confirmed`);
      edit().fire('submit');
      await settle();
      assert.deepEqual(announced(section), [done], operation);
      edit().all().find(node => node.textContent === copy[locale].newAction)!.fire('click');
      assert.ok(!announced(section).includes(done), `${operation}: a new action starts without the last answer`);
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
    const changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.command': changedCycle,
      'subscription.savedAddress': changedSelection, 'subscription.address': changedAddress };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: choosing, locale, key: 'account' }), readAccountData()));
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
    const pause = formOf(section, copy[locale].carePause), dom = document as unknown as { activeElement: FakeNode | null };
    dom.activeElement = pause.all().find(node => node.getAttribute('type') === 'submit')!;
    await confirms(pause, done);
    assert.equal(dom.activeElement, card, 'the focus leaves the closed dialog for its card');
    changed['account.read'] = null;
    formOf(card, copy[locale].save).fire('submit');
    await settle();
    assert.deepEqual(announced(card), [copy[locale].addressNextParcel], 'a form that no refresh replaces does not confirm the change again');
  });

  test(`${locale}: a store with US sales tax confirms an address change and offers no saved address`, async t => {
    const changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.address': changedAddress };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: salesTax, locale, key: 'account' }), readAccountData()));
    await settle();
    const card = within(section, 'data-subscription');
    assert.ok(!card.all().some(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].savedAddressLoad));
    changed['account.read'] = accountWith([{ ...liveRow, nextCycleAt: '2099-01-21T12:00:00Z' }]);
    formOf(card, copy[locale].save).fire('submit');
    await settle();
    assert.deepEqual(announced(card), [copy[locale].addressNextParcel]);
  });

  test(`${locale}: an edit removes the confirmation of a subscription card and keeps a refusal or an unknown outcome`, async t => {
    const row = { ...liveRow, careRevision: 'a'.repeat(64) }, sent = held();
    const changed: Record<string, unknown> = { 'account.read': accountWith([row]), 'subscription.command': sent.send, 'subscription.savedAddress': sent.send, 'subscription.address': sent.send };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const unknown = pl ? 'Wynik jest nieznany. Ponów tę samą akcję.' : 'The result is uncertain. Retry this same action.';
    const forms = {
      address: { value: changedAddress, message: copy[locale].addressNextParcel, async open(card: FakeNode) { await settle(); return formOf(card, copy[locale].save); } },
      savedAddress: { value: changedSelection, message: copy[locale].savedAddressSelected, async open(card: FakeNode) {
        card.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].savedAddressLoad)!.fire('click');
        await settle();
        return formOf(card, copy[locale].savedAddressSelect);
      } },
      command: { value: changedCycle, message: done, async open(card: FakeNode) {
        card.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].carePause)!.fire('click');
        await settle();
        return formOf(card.parent!.parent!, copy[locale].carePause);
      } },
    };
    let day = 20;
    for (const [name, { value, message, open }] of Object.entries(forms)) for (const end of ['answer', 'refuse', 'lose'] as const) {
      const section = show(subscriptionPortal(pageContext({ config: choosing, locale, key: 'account' }), readAccountData()));
      await settle();
      const card = within(section, 'data-subscription'), form = await open(card);
      form.fire('submit');
      await settle();
      changed['account.read'] = accountWith([{ ...row, nextCycleAt: `2099-01-${++day}T12:00:00Z` }]);
      if (end === 'answer') sent.calls.at(-1)!.answer(value);
      else if (end === 'refuse') sent.calls.at(-1)!.refuse('subscription_edit_window_closed');
      else for (let tries = 0; tries < sent.calls.length; await settle()) { tries = sent.calls.length; sent.calls.at(-1)!.lose(); }
      await settle();
      const said = () => announced(card).join('\n') + (card.textContent.includes('subscription_edit_window_closed') ? 'refused' : '');
      const before = said();
      assert.ok(end === 'answer' ? before === message : before.includes(end === 'lose' ? unknown : 'refused'), `${name} ${end}: ${before}`);
      if (end === 'lose' && name === 'command') continue; // The dialog stays away while its outcome is unknown.
      const again = form.isConnected ? form : await open(card);
      assert.equal(said(), before);
      again.all().find(node => ['INPUT', 'SELECT'].includes(node.tagName))!.fire('input');
      assert.equal(said(), end === 'answer' ? '' : before, `${name} ${end}`);
      changed['account.read'] = accountWith([]);
      section.all().find(node => node.textContent === copy[locale].careRead)!.fire('click');
      await settle();
      assert.equal(card.isConnected, end !== 'answer', 'a card without a subscription stays only while it has something to say');
      changed['account.read'] = accountWith([row]);
    }
  });

  test(`${locale}: a payment or an order that was sent loses its confirmation at the next edit`, async t => {
    const changed: Record<string, unknown> = {}, now = Date.now(), { mode, cadenceDays, lines } = smallestCart(store);
    const quantity = lines.reduce((sum, line) => sum + line.quantity, 0);
    install(t, changed);
    const { completionPage, checkoutPage } = await import('../client/pages/checkout.ts'), { rememberPurchase } = await import('../shared/checkout-credentials.ts');
    rememberPurchase(store.id, {}); rememberPurchase(store.id, { orderRef });
    t.after(() => { rememberPurchase(store.id, {}); rememberPurchase(store.id, { orderRef }); });
    const result = (form: FakeNode) => form.all().find(node => node.className === 'action-result')!.textContent.trim();
    changed['checkout.payment'] = { orderRef, attemptRef: null, state: null, methodKey: null, paymentBlocked: false, canTokenPay: false, continuationAvailable: false, canInlineRetry: false };
    for (const refused of [false, true]) {
      changed['payment.simulate'] = refused ? undefined : { orderRef, status: 'paid', total };
      const page = show(completionPage(pageContext({ config: store, locale, key: 'completion' })));
      await settle();
      fetchHold(t);
      const form = formOf(page, copy[locale].simulatePaid);
      form.fire('submit');
      await settle();
      assert.match(result(form), refused ? /starter_example_refused/u : new RegExp(done, 'u'));
      form.fire('input');
      assert.equal(result(form) !== '', refused, 'a refusal stays');
      t.mock.restoreAll();
    }
    const quote = { contractVersion: 'commerce.v1', schemaVersion: 2, quoteId: 'quote-1', quoteDigest: 'digest-1', status: 'ready', payableMinor: 100 * quantity, currency, lines: [] };
    changed['offer.validate'] = { quote, mode, cadenceDays, currency, lines: lines.map(line => ({ ...line, unitMinor: 100, lineMinor: 100 * line.quantity, baseUnitMinor: 100 })),
      subtotalMinor: 100 * quantity, discountMinor: 0, modeDiscountMinor: 0, shippingMinor: 0, totalMinor: 100 * quantity, expectedTotal: { amountMinor: 100 * quantity, currency },
      observedAt: new Date(now).toISOString(), validUntil: new Date(now + 600_000).toISOString(), quoteAcceptance: null };
    changed['checkout.create'] = { orderRef, status: 'pending_payment', total, token: `rcv_${'a'.repeat(43)}` };
    const kept = new Map<string, string>();
    Object.assign(globalThis.sessionStorage, { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } });
    // The quote expires on a timer, which the page drops with its flow.
    const page = show(checkoutPage(pageContext({ config: store, locale, key: 'checkout', onDispose: run => { t.after(run); } })));
    await settle();
    const form = formOf(page, copy[locale].placeOrder), consent = form.querySelector('input[name="termsAccepted"]')!;
    consent.checked = true;
    consent.fire('change');
    form.fire('submit');
    await settle();
    assert.match(result(form), new RegExp(pl ? 'Zamówienie zostało zapisane' : 'Your order is saved', 'u'), page.textContent);
    form.fire('input');
    assert.equal(result(form), '');
  });

  test(`${locale}: a payment link shows the payment section of its subscription`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { friendlyAccountError, readAccountData } = await import('../shared/account-client.ts');
    const payment = async (row: object, query: string) => {
      changed['account.read'] = accountWith([{ ...liveRow, ...row }]);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account', query }), readAccountData()));
      await settle();
      return section.all().find(node => node.getAttribute('aria-label') === copy[locale].carePayment)?.children.map(node => node.textContent);
    };
    const link = `sub=${subscriptionId}&sekcja=payments`, title = copy[locale].carePayment;
    assert.deepEqual(await payment({ payment: { ...plainRow.payment, healthState: 'method_missing' } }, link),
      [title, pl ? 'Sprawdź metodę płatności przed kontynuowaniem.' : 'Check your payment method before continuing.']);
    // Without the consent to charge it, the next renewal does not charge a working method.
    assert.deepEqual(await payment({ payment: { ...plainRow.payment, unattendedChargeAuthorizedAt: null } }, link),
      [title, pl ? 'Sprawdź metodę płatności przed kontynuowaniem.' : 'Check your payment method before continuing.']);
    assert.deepEqual(await payment({}, link), [title, pl ? 'Nie ma znanych problemów z metodą płatności.' : 'No problem is known with your payment method.']);
    assert.deepEqual(await payment({ action: { ...blockedAction, blockedReason: 'payment_failed' } }, ''),
      [title, pl ? 'Ostatnia płatność za odnowienie nie powiodła się.' : 'The last renewal payment did not go through.']);
    assert.deepEqual(await payment({ action: { ...blockedAction, blockedReason: 'payment_expired' } }, ''),
      [title, pl ? 'Odnów zapisaną metodę płatności przed wznowieniem.' : 'Renew your saved payment method before continuing.']);
    assert.equal(await payment({}, 'sekcja=payments'), undefined, 'the link names one subscription');
    const none = [title, pl ? 'Ta subskrypcja nie ma zaplanowanej płatności za odnowienie.' : 'No renewal payment is scheduled for this subscription.'];
    const pending = pl ? 'Odnowienie trwa, a jego płatność czeka na realizację.' : 'A renewal has started and its payment is pending.';
    const preparing = pl ? 'Przygotowujemy odnowienie, a jego kwota jest ustalona.' : 'Your renewal is being prepared and its amount is fixed.';
    const reasons = { payment_failed: pl ? 'Ostatnia płatność za odnowienie nie powiodła się.' : 'The last renewal payment did not go through.',
      payment_blocked: friendlyAccountError('payment_blocked', locale), payment_expired: friendlyAccountError('payment_expired', locale) };
    const method = { healthy: pl ? 'Nie ma znanych problemów z metodą płatności.' : 'No problem is known with your payment method.',
      method_missing: pl ? 'Sprawdź metodę płatności przed kontynuowaniem.' : 'Check your payment method before continuing.' };
    for (const status of SUBSCRIPTION_RECORD_STATUSES) for (const nextCycleAt of [liveRow.nextCycleAt, null])
      for (const source of [null, 'retained_terms', 'frozen_claim', 'frozen_obligation']) for (const blockedReason of [null, 'payment_failed', 'payment_blocked', 'payment_expired'] as const)
        for (const healthState of ['healthy', 'method_missing'] as const) {
          const text = (await payment({ status, nextCycleAt, payment: { ...plainRow.payment, healthState }, action: blockedReason && { ...blockedAction, blockedReason },
            nextCharge: source && { source, currency, amountMinor: 12345, chargeAt: null } }, link))![1];
          const live = ['active', 'paused'].includes(status), ready = status === 'active' && nextCycleAt ? method[healthState] : '';
          const started = source === 'frozen_obligation' ? pending : source === 'frozen_claim' ? preparing : '';
          assert.equal(text, blockedReason && (live || blockedReason === 'payment_failed') ? reasons[blockedReason]
            : [started, ready].filter(Boolean).join(' ') || none[1], [status, nextCycleAt, source, blockedReason, healthState].join(' '));
        }
    const retry = await payment({ action: { ...blockedAction, blockedReason: 'payment_failed', nextRetryAt: '2030-01-09T12:00:00Z' } }, '');
    assert.match(retry!.at(-1)!, pl ? /^Następna próba płatności: 9 stycznia 2030$/u : /^Next payment attempt: (?:January 9|9 January),? 2030$/u);
  });

  test(`${locale}: the address choice names the saved address that the subscription uses now`, async t => {
    // The addresses have the same label and city. The last one has only another recipient.
    const book = answers['account.addresses'] as { addresses: object[] }, home = book.addresses[0]!, changed: Record<string, unknown> = {
      'account.addresses': { ...book, addresses: [home, { ...home, addressId: profileId, line1: 'Second Street 88', postalCode: '00-002' }, { ...home, addressId: attemptRef, recipientName: 'Bo Buyer' }] } };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const [used, name] of [[profileId, `Home, Ada Buyer, Second Street 88, 00-002 Exampletown, ${store.market.country}`],
      [addressId, `Home, Ada Buyer, Example Street 1, 00-001 Exampletown, ${store.market.country}`], [documentRef, '']] as const) {
      changed['account.read'] = accountWith([{ ...liveRow, shippingSavedAddressId: used }]);
      const section = show(subscriptionPortal(pageContext({ config: choosing, locale, key: 'account' }), readAccountData()));
      await settle();
      const load = async () => { section.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].savedAddressLoad)!.fire('click'); await settle(); };
      await load();
      const options = section.all().filter(node => node.tagName === 'OPTION' && node.parent!.getAttribute('name') === 'savedAddressId');
      assert.equal(new Set(options.map(node => node.textContent)).size, 3, 'the buyer can tell the addresses apart');
      if (name) assert.equal(options.find(node => node.getAttribute('value') === used)!.textContent, name);
      assert.deepEqual(options.filter(node => node.hasAttribute('selected')).map(node => node.getAttribute('value')), name ? [used] : []);
      const text = pl ? 'Ta subskrypcja używa zapisanego adresu.' : 'This subscription uses one of your saved addresses.';
      assert.equal(within(section, 'data-saved-address-pointer').textContent, name ? `${text} ${name}` : text, 'an address that is no longer saved has no name');
      const saved = changed['account.addresses'];
      changed['account.addresses'] = { ...book, addresses: [] };
      await load();
      assert.equal(within(section, 'data-saved-address-pointer').textContent, text, 'the name goes with the address');
      changed['account.addresses'] = saved;
    }
  });

  test(`${locale}: an existing review shows its details until another grant or a new review`, async t => {
    const read: unknown[] = [], changed: Record<string, unknown> = { 'review.read': ({ grant }: { grant: string }) => {
      read.push(grant);
      return Promise.resolve(Response.json({ ok: true, value: { review: { ...review, comment: `About ${grant}` }, media: [] } }));
    } };
    install(t, changed);
    const { reviewPage } = await import('../client/pages/destinations.ts');
    const page = show(reviewPage(pageContext({ config: store, locale, key: 'review', query: 'grant=first' })));
    const details = () => page.all().filter(node => ['DT', 'DD'].includes(node.tagName)).map(node => node.textContent);
    const reload = page.all().find(node => node.tagName === 'BUTTON' && node.textContent === (pl ? 'Pokaż zapisane dane' : 'Show saved details'))!;
    const shows = async (comment: string) => {
      reload.fire('click');
      await settle();
      assert.deepEqual(details(), pl ? ['Ocena', '4', copy[locale].comment, comment, 'Status', 'Czeka na zatwierdzenie', 'Dodano', dayText('2030-01-06T12:00:00Z', locale)]
        : ['Rating', '4', copy[locale].comment, comment, 'Status', 'Waiting for approval', 'Added', dayText('2030-01-06T12:00:00Z', locale)]);
    };
    await shows('About first');
    const grant = page.all().find(node => node.getAttribute('name') === 'grant')!;
    grant.value = 'second';
    grant.fire('input');
    assert.deepEqual(details(), [], 'the details belong to the earlier grant');
    await shows('About second');
    assert.deepEqual(read, ['first', 'second']);
    // A refused review keeps the details. They belong to the same grant.
    changed['review.submit'] = null;
    formOf(page, copy[locale].submitReview).fire('submit');
    await settle();
    assert.ok(details().includes('About second'));
    // A refusal stays while the buyer corrects the form.
    formOf(page, copy[locale].submitReview).fire('input');
    assert.ok(page.textContent.includes('starter_example_refused') && page.textContent.includes('raw_issue_code'));
    // A sent review also belongs to its grant, and so does its message.
    delete changed['review.submit'];
    formOf(page, copy[locale].submitReview).fire('submit');
    await settle();
    const thanks = pl ? 'Dziękujemy za opinię.' : 'Thank you for your review.';
    assert.ok(details().length && page.textContent.includes(thanks), page.textContent);
    grant.value = 'third';
    grant.fire('input');
    formOf(page, copy[locale].submitReview).fire('input');
    assert.deepEqual(details(), []);
    assert.ok(!page.textContent.includes(thanks));
  });

  test(`${locale}: a reference stays on the page while the buyer edits or sends the form again`, async t => {
    const pages = { ...await import('../client/pages/destinations.ts'), ...await import('../client/pages/participation.ts') };
    const changed: Record<string, unknown> = {};
    install(t, changed);
    for (const [name, build, operation, first, next, failed] of [
      ['returns', pages.returnsPage, 'return.request', { returnRequestId: documentRef, status: 'requested', replayed: false }, { returnRequestId: correctionRef, status: 'requested', replayed: false }, 'Outcome unknown|Nie znamy wyniku'],
      ['partners', pages.partnersPage, 'partners.submit', { caseRef }, { caseRef: 'acquisition-case:00000000-0000-4000-8000-0000000000a2' }, 'starter_transport_unavailable'],
    ] as const) {
      const page = show(build(pageContext({ config: store, locale, key: name }))), sent = held();
      changed[operation] = sent.send;
      const form = page.all().find(node => node.tagName === 'FORM')!, reference = Object.values(first)[0]!, later = Object.values(next)[0]!;
      for (const item of form.all()) if (['orderRef', 'orderItemId'].includes(item.getAttribute('name') ?? '')) item.value = orderRef;
      for (const item of form.all()) if (item.getAttribute('name') === 'reasonCode') item.value = store.returns.reasons[0]!.code;
      for (const item of form.all()) if (item.getAttribute('name') === 'quantity') item.value = '1';
      const send = async (end: (call: typeof sent.calls[number]) => void) => { form.fire('submit'); await settle(); end(sent.calls.at(-1)!); await settle(); };
      await send(call => call.answer(first));
      assert.ok(page.textContent.includes(reference), `${name}: ${page.textContent}`);
      form.fire('input');
      assert.ok(page.textContent.includes(reference), `${name}: an edit`);
      await send(call => call.answer(first));
      assert.equal(page.textContent.split(reference).length, 2, `${name}: a repeated answer is shown once`);
      await send(call => call.lose());
      assert.ok(page.textContent.includes(reference) && new RegExp(failed, 'u').test(page.textContent), `${name}: ${page.textContent}`);
      await send(call => call.answer(next));
      assert.ok(page.textContent.includes(reference) && page.textContent.includes(later) && !new RegExp(failed, 'u').test(page.textContent), `${name}: ${page.textContent}`);
    }
  });

  test(`${locale}: a download is confirmed only when it starts`, async t => {
    const pdf = held(), changed: Record<string, unknown> = {}, clicked: string[] = [];
    install(t, changed);
    t.mock.method(FakeNode.prototype, 'click', function (this: FakeNode) { clicked.push((this as unknown as { download: string }).download); });
    const { invoicesPage } = await import('../client/pages/account.ts'), { buyerCopy } = await import('../client/buyer-view.ts');
    const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices' })));
    const lookup = formOf(page, copy[locale].read);
    lookup.all().find(node => node.getAttribute('name') === 'orderRef')!.value = orderRef;
    lookup.fire('submit');
    await settle();
    changed['account.invoice'] = pdf.send;
    const form = formOf(within(page, 'data-invoice-corrections'), copy[locale].download);
    for (const [contentType, starts] of [['application/pdf', true], ['Application/PDF; charset=binary', true], ['text/html', false]] as const) {
      clicked.length = 0;
      form.fire('submit');
      await settle();
      pdf.calls.at(-1)!.answer({ contentType, fileName: 'INV-1.pdf', base64: 'JVBERi0=' });
      await settle();
      assert.deepEqual(clicked, starts ? ['INV-1.pdf'] : [], contentType);
      assert.equal(form.textContent.includes(buyerCopy.downloaded[locale]), starts, contentType);
      assert.equal(form.all().some(node => node.tagName === 'CODE'), !starts, contentType);
    }
  });

  test(`${locale}: an invoice lookup leaves nothing of the earlier order`, async t => {
    const lookup = held(), changed: Record<string, unknown> = {}, other = '00000000-0000-4000-8000-0000000000bb';
    install(t, changed);
    const { invoicesPage } = await import('../client/pages/account.ts');
    for (const edited of [true, false]) for (const end of ['wait', 'refuse', 'lose'] as const) {
      delete changed['account.invoice'];
      const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices' })));
      await settle();
      const form = formOf(page, copy[locale].read), field = form.all().find(node => node.getAttribute('name') === 'orderRef')!;
      const buyer = within(page, 'data-invoice-buyer'), documents = within(page, 'data-invoice-corrections'), order = `${edited} ${end}`;
      const empty = () => !buyer.children.length && !documents.children.length;
      field.value = orderRef;
      form.fire('submit');
      await settle();
      assert.ok(buyer.textContent.includes('Ada Buyer') && formOf(documents, copy[locale].download), order);
      if (edited) {
        field.value = other;
        field.fire('input');
        assert.ok(empty(), `${order}: another reference has other documents`);
      }
      changed['account.invoice'] = lookup.send;
      form.fire('submit');
      await settle();
      assert.ok(empty(), `${order}: the lookup has no answer yet`);
      const call = lookup.calls.pop()!;
      if (end === 'refuse') call.refuse('starter_invoice_unknown'); else if (end === 'lose') call.lose();
      await settle();
      assert.ok(empty(), order);
      if (end === 'refuse') assert.match(form.textContent, /starter_invoice_unknown/u);
    }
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

  test(`${locale}: an invoice document names its type, its own number and a known total`, async t => {
    install(t);
    const { invoiceView } = await import('../client/buyer-view.ts');
    type Document = Parameters<typeof invoiceView>[1];
    const base = invoiceHistory.documents[0] as Document;
    const context = pageContext({ config: store, locale, key: 'invoices' });
    const rows = (changed: Partial<Document>) => (invoiceView(context, { ...base, ...changed }) as unknown as FakeNode).all()
      .filter(node => node.tagName === 'DT' || node.tagName === 'DD').map(node => node.textContent);
    const [issued, created, total] = pl ? ['Data wystawienia', 'Data utworzenia', 'Razem'] : ['Issued on', 'Created on', 'Total'];
    const day = (iso: string) => new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(iso));
    const known = { invoiceRef: 'INV-1', issuedAt: '2030-01-03T12:00:00Z', createdAt: '2030-01-02T12:00:00Z', totalGrossMinor: 12345, currency: 'JPY' };
    const money = pl ? '12 345 JPY' : '¥12,345';
    assert.deepEqual(rows({ ...known, role: 'correction', providerDocumentNumber: 'P-7' }).map(text => text.replace(/\s/gu, ' ')),
      [pl ? 'Rodzaj dokumentu' : 'Document type', pl ? 'Korekta' : 'Correction', pl ? 'Numer dokumentu' : 'Document number', 'P-7', issued, day(known.issuedAt), total, money]);
    assert.deepEqual(rows({ ...known, role: 'replacement', providerDocumentNumber: 'INV-1' })[1], pl ? 'Dokument zastępczy' : 'Replacement');
    // A draft has no issue date and no total yet, and a number that repeats the reference is not shown twice.
    for (const providerDocumentNumber of ['INV-1', '   ', null])
      assert.deepEqual(rows({ ...known, role: base.role, providerDocumentNumber, issuedAt: null, totalGrossMinor: null }), [created, day(known.createdAt)]);
    assert.deepEqual(rows({ ...known, invoiceRef: ' INV-1 ', role: base.role, providerDocumentNumber: ' INV-1 ', issuedAt: null, totalGrossMinor: null }), [created, day(known.createdAt)]);
    // Zero is a known total. A date that the browser cannot hold, or whose era the text would lose, stays as received.
    for (const issuedAt of ['275760-09-13 00:00:00-01', '0000-01-03T12:00:00Z'])
      assert.deepEqual(rows({ ...known, role: base.role, providerDocumentNumber: null, issuedAt, totalGrossMinor: 0 })
        .map(text => text.replace(/\s/gu, ' ')), [issued, issuedAt, total, pl ? '0 JPY' : '¥0']);
    assert.deepEqual(rows({ ...known, role: base.role, providerDocumentNumber: null, issuedAt: '2030-01-03T12:00:00+20:00', totalGrossMinor: null }), [issued, day('2030-01-02T16:00:00Z')]);
    // PostgreSQL also writes the offset of a fixed zone, which can be longer than a day.
    for (const [issuedAt, instant] of [['2030-02-04 12:00:00+25', '2030-02-03T11:00:00Z'], ['2030-02-04 12:00:00-100:30', '2030-02-08T16:30:00Z']] as const)
      assert.deepEqual(rows({ ...known, role: base.role, providerDocumentNumber: null, issuedAt, totalGrossMinor: null }), [issued, day(instant)]);
    // The diagnostics of a developer keep the received text.
    const diagnostics = pageContext({ config: { ...store, demoDiagnostics: true } as typeof store, locale, key: 'invoices' });
    assert.ok((invoiceView(diagnostics, { ...base, ...known }) as unknown as FakeNode).all().some(node => node.tagName === 'DD' && node.textContent === known.issuedAt));
    // The first day of our era depends on the time zone of the store.
    for (const [timezone, issuedAt, text] of [['UTC', '0001-01-01T00:00:00Z', pl ? '1 stycznia 1' : 'January 1, 1'],
      ['America/New_York', '0001-01-01T00:00:00Z', '0001-01-01T00:00:00Z'], ['America/New_York', '0001-01-01T12:00:00Z', pl ? '1 stycznia 1' : 'January 1, 1']] as const) {
      const zoned = pageContext({ config: { ...store, market: { ...store.market, timezone } } as typeof store, locale, key: 'invoices' });
      const shown = (invoiceView(zoned, { ...base, ...known, role: base.role, providerDocumentNumber: null, issuedAt }) as unknown as FakeNode).all().filter(node => node.tagName === 'DD');
      assert.equal(shown[0]!.textContent, text, `${timezone} ${issuedAt}`);
    }
  });

  for (const entry of ['', `orderRef=${orderRef}`]) test(`${locale}: each invoice document shows its own details ${entry ? 'in the tasks of an order' : 'after a search'}`, async t => {
    const documents = [
      { role: 'original', invoiceRef: 'INV-1', providerDocumentNumber: null, issuedAt: '2030-01-03T12:00:00Z', totalGrossMinor: 10000, currency: 'USD' },
      { role: 'correction', invoiceRef: 'INV-2', providerDocumentNumber: 'P-2', issuedAt: '2030-02-04T12:00:00Z', totalGrossMinor: -20000, currency: 'EUR' },
      { role: 'replacement', invoiceRef: 'INV-3', providerDocumentNumber: 'P-3', issuedAt: null, createdAt: '2030-03-05T12:00:00Z', totalGrossMinor: 300, currency: 'JPY' },
    ].map((document, index) => ({ ...invoiceHistory.documents[0]!, ...document, documentRef: `document-${index}` }));
    install(t, { 'account.read': accountWith([]), 'account.invoice': { ...invoiceHistory, documents }, ...entry && { 'account.orders':
      { order: { orderId: orderRef, status: 'paid', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false, returns: [], items: [] } } } });
    const { invoicesPage } = await import('../client/pages/account.ts');
    const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices', query: entry })));
    await settle();
    if (!entry) formOf(page, copy[locale].read).fire('submit');
    await settle();
    const day = (iso: string) => new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(iso));
    const money = (amount: number, currency: string) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount);
    const panels = page.all().filter(node => node.tagName === 'DIV' && node.children[0]?.tagName === 'H3' && node.children[0].textContent.startsWith('INV-'));
    assert.deepEqual(panels.map(panel => [panel.children[0]!.textContent.slice(0, 5), ...panel.all().filter(node => node.tagName === 'DD').map(node => node.textContent)]), [
      ['INV-1', day('2030-01-03T12:00:00Z'), money(100, 'USD')],
      ['INV-2', pl ? 'Korekta' : 'Correction', 'P-2', day('2030-02-04T12:00:00Z'), money(-200, 'EUR')],
      ['INV-3', pl ? 'Dokument zastępczy' : 'Replacement', 'P-3', day('2030-03-05T12:00:00Z'), money(300, 'JPY')],
    ]);
  });

  test(`${locale}: an invoice keeps an ambiguous database date, and a correction shows its reference at once`, async t => {
    for (const issuedAt of ['03/04/2030 12:00:00 UTC', '01/02/2030 12:00:00 UTC', '03.04.2030 12:00:00 UTC', 'Thu Jan 03 12:00:00 2030 UTC', 'Mon Feb 04 12:00:00 2030 UTC']) {
      await t.test(issuedAt, async t => {
        install(t, { 'account.read': accountWith([]), 'account.invoice': { ...invoiceHistory, documents: [{ ...invoiceHistory.documents[0], issuedAt, isCurrent: true }] } });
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

  test(`${locale}: a section runs one request at a time and gives its controls back`, async t => {
    const changed: Record<string, unknown> = {};
    install(t, changed);
    const { accountPreferences, billingProfiles, profileEditor } = await import('../client/pages/account-views.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const { actionRequestTimeoutMs } = await import('../shared/api.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    const dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode };
    const limits: Array<{ ms: number; end: AbortController }> = [];
    t.mock.method(AbortSignal, 'timeout', (ms: number) => { const end = new AbortController(); limits.push({ ms, end }); return end.signal; });
    const { profile } = answers['account.read'] as { profile: object };
    const other = show(billingProfiles(context));
    for (const [operation, build, load, list, name] of [
      ['account.addresses', () => accountPreferences(context), 'savedAddressLoad', 'addresses', 'line1'],
      ['account.billing', () => billingProfiles(context), 'billingLoad', 'ordererProfiles', 'fullName'],
      ['account.profile', () => profileEditor(context, readAccountData()), null, null, 'firstName'],
    ] as const) for (const from of ['submit', 'field', 'elsewhere', 'nowhere'] as const) {
      delete changed[operation];
      const section = show(build()), order = `${operation} ${from}`;
      await settle();
      if (load) { formOf(section, copy[locale][load]).fire('submit'); await settle(); }
      const edit = () => formOf(list ? within(section, list === 'addresses' ? 'data-saved-address' : 'data-billing-profile') : section, copy[locale].save);
      const input = (form: FakeNode) => form.all().find(node => node.getAttribute('name') === name)!;
      const button = (form: FakeNode) => form.all().find(node => node.getAttribute('type') === 'submit')!;
      const answer = (text: string) => list ? { ...answers[operation] as object, [list]: [{ ...(answers[operation] as Record<string, object[]>)[list]![0]!, [name]: text }] } : { ...answers['account.profile'] as object, profile: { ...profile, [name]: text } };
      const outside = Object.assign(new FakeNode('a'), { root: true });
      for (const end of ['refuse', 'lose', 'answer'] as const) {
        const calls = held(), form = edit(), start = from === 'submit' ? button(form) : from === 'field' ? input(form) : from === 'elsewhere' ? outside : dom.body;
        changed[operation] = calls.send;
        input(form).value = 'Typed text';
        dom.activeElement = start;
        form.fire('submit');
        // A browser moves the focus to the page when a focused control goes off.
        if (from !== 'elsewhere') dom.activeElement = dom.body;
        await settle();
        assert.ok(input(form).off && button(form).off, `${order}: nobody can edit a value while it is being saved`);
        for (const every of load ? section.all().filter(node => node.tagName === 'FORM' && node.all().some(item => [copy[locale][load], copy[locale].save].includes(item.textContent)) && node.parent?.offInside) : [form]) every.fire('submit');
        await settle();
        assert.equal(calls.calls.length, 1, `${order}: a second request waits`);
        assert.ok(!other.all().some(node => node.off), 'another section stays usable');
        if (end === 'answer') calls.calls[0]!.answer(answer('Server text')); else calls.calls[0]![end]();
        await settle();
        assert.ok(!section.all().some(node => node.off), `${order} ${end}: the controls work again`);
        const focused = dom.activeElement as FakeNode;
        if (end === 'answer') {
          assert.equal(input(edit()).value, 'Server text', order);
          assert.ok(!form.contains(start) && start !== form ? focused === start : focused.isConnected && focused.textContent.trim() === done, `${order}: the focus is on the answer`);
        } else {
          assert.ok(form.isConnected && input(form).value === 'Typed text', `${order} ${end}: the typed value stays`);
          assert.ok(from === 'submit' ? focused.className === 'action-result' : focused === start, `${order} ${end}: ${focused.tagName}`);
        }
      }
      // A request that never ends: the transport stops it, and the section opens again.
      let signal: AbortSignal | undefined;
      const send = globalThis.fetch;
      globalThis.fetch = ((_url: string, init: RequestInit) => { signal = init.signal!; return new Promise((_, reject) => { signal!.addEventListener('abort', () => { reject(signal!.reason as Error); }); }); }) as never;
      edit().fire('submit');
      await settle();
      assert.ok(input(edit()).off, order);
      assert.equal(limits.at(-1)!.ms, actionRequestTimeoutMs);
      limits.at(-1)!.end.abort(new DOMException('late', 'TimeoutError'));
      await settle();
      globalThis.fetch = send;
      assert.ok(!input(edit()).off && section.textContent.includes('starter_transport_unavailable'), `${order}: the time limit opens the section`);
    }
  });

  test(`${locale}: orders and invoices run one request at a time`, async t => {
    const orders = held(), invoices = held(), correction = held(), account = held(), history = invoiceHistory;
    const order = (answers['account.orders'] as { orders: object[] }).orders[0]!;
    const found = (invoiceRef: string) => ({ ...history, documents: [{ ...history.documents[0], invoiceRef, isCurrent: true }] });
    install(t, { 'account.orders': orders.send, 'account.invoice': invoices.send, 'account.invoiceCorrection': correction.send, 'account.read': account.send });
    const { invoicesPage } = await import('../client/pages/account.ts');
    const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices' })));
    await settle();
    // The first load and a reload cannot overlap, so an older list never replaces a newer one.
    const reload = page.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].reload)!;
    reload.fire('click');
    await settle();
    assert.equal(orders.calls.length, 1);
    orders.calls[0]!.refuse();
    await settle();
    reload.fire('click');
    await settle();
    orders.calls[1]!.answer({ orders: [{ ...order, recoverableCheckout: true }] });
    await settle();
    assert.ok(formOf(page, copy[locale].completeOrderPayment) && !reload.off);
    // The invoice section stays off until its documents are complete.
    const read = formOf(page, copy[locale].read);
    read.fire('submit');
    await settle();
    invoices.calls[0]!.answer(found('INV-A'));
    await settle();
    read.fire('submit');
    await settle();
    assert.ok(invoices.calls.length === 1 && !reload.off, 'the documents of two orders never mix');
    account.calls[0]!.answer(accountWith([]));
    await settle();
    const form = formOf(page, copy[locale].save);
    form.fire('submit');
    read.fire('submit');
    await settle();
    assert.equal(invoices.calls.length, 1, 'a correction is not replaced before its answer');
    correction.calls[0]!.answer({ contractVersion: 'customer.billing.v1', eventId: correctionRef });
    await settle();
    assert.ok(form.isConnected && form.textContent.includes(correctionRef));
    read.fire('submit');
    await settle();
    assert.equal(invoices.calls.length, 2);
  });

  test(`${locale}: a subscription card runs one change at a time and keeps an open shipment request`, async t => {
    const second = '00000000-0000-4000-8000-0000000000b5', address = held(), command = held(), support = held(), saved = held();
    const changed: Record<string, unknown> = { 'account.read': accountWith([liveRow, { ...liveRow, subscriptionId: second }]), 'subscription.address': address.send, 'subscription.command': command.send };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: choosing, locale, key: 'account' }), readAccountData()));
    await settle();
    const card = within(section, 'data-subscription', subscriptionId), neighbour = within(section, 'data-subscription', second);
    const dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode };
    const button = (label: string) => card.all().find(item => item.tagName === 'BUTTON' && item.textContent.trim() === label)!;
    const help = within(card, 'data-shipment-requests');
    help.open = true;
    help.fire('toggle');
    await settle();
    changed['account.support'] = support.send;
    help.all().find(node => node.tagName === 'BUTTON')!.fire('click');
    const form = formOf(card, copy[locale].save), submit = form.all().find(node => node.getAttribute('type') === 'submit')!;
    for (const end of ['refuse', 'answer'] as const) {
      dom.activeElement = submit;
      form.fire('submit');
      dom.activeElement = dom.body;
      await settle();
      changed['account.addresses'] = saved.send;
      for (const label of [copy[locale].carePause, copy[locale].savedAddressLoad, copy[locale].cancelSubscription]) button(label).fire('click');
      await settle();
      assert.ok(submit.off && address.calls.length === 1 && !saved.calls.length && !section.all().some(node => node.tagName === 'DIALOG'), end);
      assert.ok(!formOf(neighbour, copy[locale].save).all().some(node => node.off), 'the other card stays usable');
      assert.ok(!section.all().find(node => node.textContent === copy[locale].careRead)!.off, 'the buyer can still read the account again');
      changed['account.read'] = accountWith([{ ...liveRow, editCutoffAt: '2099-01-11T12:00:00Z' }, { ...liveRow, subscriptionId: second }]);
      const [call] = address.calls.splice(0);
      if (end === 'refuse') call!.refuse(); else call!.answer(changedAddress);
      await settle();
      assert.ok(card.textContent.includes(end === 'refuse' ? 'starter_example_refused' : copy[locale].addressNextParcel), end);
      assert.ok(form.isConnected === (end === 'refuse') && !button(copy[locale].carePause).off, end);
      if (end === 'refuse') assert.ok(form.contains(dom.activeElement), 'the focus stays in the form'); else assert.equal(dom.activeElement, card);
    }
    // The buttons of the card take the same turn as its forms.
    const cancel = held();
    changed['subscription.cancelDirect'] = cancel.send;
    for (const [label, calls] of [[copy[locale].savedAddressLoad, saved], [copy[locale].cancelSubscription, cancel]] as const) {
      button(label).fire('click');
      await settle();
      assert.ok(calls.calls.length === 1 && button(copy[locale].carePause).off, label);
      calls.calls[0]!.refuse();
      await settle();
      assert.ok(!button(copy[locale].carePause).off, label);
    }
    support.calls[0]!.answer({ next: null, requests: [{ kind: 'shipment', topic: 'item', requestId: correctionRef, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] });
    await settle();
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
      const answer = (text: string) => ({ ok: true, value: { ...answers[operation] as object, ...list ? { [list]: [{ ...row, [name]: text }] } : { profile: { ...row, [name]: text } } } });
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

  test(`${locale}: a date that names no single day keeps its text`, async t => {
    install(t);
    const { chargeTimingDate, recoveryDetail } = await import('../shared/account-client.ts');
    // An unknown day and month order, a day over 12, no end, and a day that February does not have.
    const texts = ['03/04/2099 12:00:00 UTC', '23/04/2099 12:00:00 UTC', 'infinity', '2099-02-30 12:00:00+00'], text = texts[0]!;
    // The host refuses such text in these two answers. The functions still guess no day.
    assert.equal(chargeTimingDate({ ...liveRow, nextCycleAt: text } as never, 'resume', 2, locale), '—');
    const renewal = { orderRef, subscriptionRef: subscriptionId, total, nextRetryAt: text };
    assert.ok(recoveryDetail({ state: 'recoverable', renewal } as never, locale).includes(text));
    const { date } = await import('../client/editors/view.ts');
    const context = pageContext({ config: store, locale, key: 'account' });
    for (const value of [...texts, '-infinity', 'nothing']) assert.equal(date(context, value), value);
    assert.deepEqual([date(context, null), date(context, ' ')], ['—', '—']);
  });

  test(`${locale}: each date of a subscription card shows its own day`, async t => {
    const changed: Record<string, unknown> = {}, at = '2099-03-04T12:00:00Z', day = new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(at)), moment = localTime(at, locale);
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const [row, label, text = day] of [
      [{ status: 'paused', nextCycleAt: null, pause: { pausePreset: '1_month', pauseStartedAt: '2099-01-01T12:00:00Z', pauseEndsAt: at } }, pl ? 'Wstrzymana do' : 'Paused until'],
      [{ nextCycleAt: at }, `${copy[locale].careNext}:`], [{ editCutoffAt: at }, pl ? 'Termin zmian' : 'Edit deadline', moment],
      [{ nextCharge: { source: 'retained_terms', currency, amountMinor: 1, chargeAt: at } }, pl ? 'Data obciążenia:' : 'Charge date:'],
      [{ action: { ...blockedAction, blockedReason: 'payment_failed', nextRetryAt: at } }, pl ? 'Następna próba płatności:' : 'Next payment attempt:'],
      [{ review: { issue: 'transient', operationId: orderRef, netFixed: false, nextRetryAt: at } }, pl ? 'Najbliższa możliwa próba' : 'Next eligible attempt', moment],
    ] as const) {
      changed['account.read'] = accountWith([{ ...liveRow, ...row }]);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account', query: `sub=${subscriptionId}&sekcja=payments` }), readAccountData()));
      await settle();
      assert.ok(section.textContent.includes(`${label} ${text}`), `${label}: ${section.textContent}`);
      const status = 'status' in row ? pl ? 'Wstrzymana' : 'Paused' : pl ? 'Aktywna' : 'Active';
      assert.equal(within(section, 'data-care-state').textContent, `${copy[locale].careStatus}: ${status}`);
    }
    const { describeRequest } = await import('../shared/support.ts');
    const request = { kind: 'shipment', requestId: orderRef, entityId: subscriptionId, status: 'forwarded', topic: 'date', actor: 'operator', requestedAt: 'asked', nextCycleAt: 'cycle', suggestedAt: 'suggested' };
    const words = describeRequest(request as never, pl, value => `<${value}>`);
    for (const value of [`${pl ? 'Odnowienie' : 'Renewal'} <cycle>`, '· <asked> ·', `${pl ? 'Proponowany termin' : 'Suggested date'} <suggested>`]) assert.ok(words.includes(value), words);
  });

  test(`${locale}: the tasks of an order show its buyer and its returns`, async t => {
    const orderItemId = correctionRef, returned = { returnRequestId: documentRef, status: 'approved', reasonCode: store.returns.reasons[0]!.code, lines: [{ orderItemId, quantity: 1, sku: 'sku-1' }], receivedAt: '2030-01-07T12:00:00Z' };
    install(t, { 'account.orders': { order: { orderId: orderRef, status: 'paid', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false, returns: [returned],
      items: [{ orderItemId, quantity: 1, sku: store.offer.products[0]!.sku, box: null, requestKey: 'return-1' }] } } });
    const { invoicesPage } = await import('../client/pages/account.ts');
    const page = show(invoicesPage(pageContext({ config: store, locale, key: 'invoices', query: `orderRef=${orderRef}` })));
    await settle();
    assert.ok(within(page, 'data-order-documents').textContent.includes('Ada Buyer'));
    assert.ok(within(page, 'data-return-status').textContent.startsWith(`${pl ? 'Zatwierdzono' : 'Approved'}  · ${documentRef}`), within(page, 'data-return-status').textContent);
    assert.equal(within(page, 'data-return-id').children.at(-1)!.textContent,
      new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long', timeStyle: 'short' }).format(new Date(returned.receivedAt)));
    const form = formOf(page, copy[locale].requestReturn), item = form.parent!;
    form.all().find(node => node.getAttribute('name') === 'reasonCode')!.value = returned.reasonCode;
    form.fire('submit');
    await settle();
    assert.ok(!item.contains(form) && item.textContent.includes(`${pl ? 'Zgłoszono' : 'Requested'}  ·  ${documentRef}`), item.textContent);
  });

  test(`${locale}: each payment page names its order`, async t => {
    const changed: Record<string, unknown> = {}, latest = documentRef, execution = { latestOrderRef: latest, attemptRef, state: 'indeterminate' };
    install(t, changed);
    const { completionPage, checkoutPage } = await import('../client/pages/checkout.ts'), { rememberPurchase } = await import('../shared/checkout-credentials.ts');
    // The document keeps one credential. An empty one first drops the token of the last page.
    const remember = (purchase: object) => { rememberPurchase(store.id, {}); rememberPurchase(store.id, purchase); };
    t.after(() => { remember({ orderRef }); });
    const tab = globalThis.sessionStorage as unknown as { getItem(key: string): string | null };
    const recovery = { originalOrderRef: orderRef, latestOrderRef: latest, recoverable: true, recoveryKind: 'recreate_expired',
      order: { orderId: latest, orderRef: latest, orderNumber: '1', clientId, paymentIntentId: null, mode: 'one_time_order', cadenceDays: null, createdAt: '2030-01-02T12:00:00Z', total } };
    const idle = { orderRef, attemptRef: null, state: null, methodKey: null, paymentBlocked: false, canTokenPay: false, continuationAvailable: false, canInlineRetry: false };
    const open = async (purchase: object, answers: Record<string, unknown>) => {
      for (const key of Object.keys(changed)) delete changed[key];
      Object.assign(changed, answers);
      remember(purchase);
      const page = show(completionPage(pageContext({ config: store, locale, key: 'completion' })));
      await settle();
      return page;
    };
    const token = `rcv_${'a'.repeat(43)}`, values = (page: FakeNode) => page.all().filter(node => node.tagName === 'DD').map(node => node.textContent);
    for (const [name, purchase, reply, shown, copied] of [
      ['paid', { orderRef }, { 'checkout.read': { orderRef, status: 'paid', total } }, orderRef, copy[locale].recoveryPaid],
      ['closed', { orderRef }, { 'checkout.read': { orderRef, status: 'cancelled', total } }, orderRef, copy[locale].recoveryCancelled],
      ['blocked', { orderRef }, { 'checkout.payment': { ...idle, paymentBlocked: true } }, orderRef, copy[locale].recoveryUnavailable],
      ['waiting', { orderRef }, { 'checkout.payment': idle }, orderRef, copy[locale].sandboxOnly],
      ['expired', { orderRef, token }, { 'checkout.recovery': recovery, 'checkout.payment': { ...idle, orderRef: latest } }, latest, copy[locale].recoveryPay],
      ['started again', { orderRef, token }, { 'checkout.recovery': { ...recovery, recoveryKind: 'retry_existing', recreatedExecution: execution }, 'checkout.payment': { ...idle, orderRef: latest, attemptRef, state: 'indeterminate' } }, latest, copy[locale].simulatePaid],
    ] as const) {
      const page = await open(purchase, reply);
      assert.ok(page.textContent.includes(copied), `${name}: ${page.textContent}`);
      assert.ok(values(page).includes(shown), `${name}: ${page.textContent}`);
      assert.ok(!page.textContent.includes('amountMinor'), `${name}: ${page.textContent}`);
      if (name === 'paid') assert.match(page.textContent.replace(/\s/gu, ' '), pl ? /Razem\D*123,45/u : /Total\D*123\.45/u);
    }
    // The answer of a payment action stays under its form until the next status read.
    const page = await open({ orderRef }, { 'checkout.payment': idle, 'payment.simulate': { orderRef, status: 'paid', total } });
    fetchHold(t);
    formOf(page, copy[locale].simulatePaid).fire('submit');
    await settle();
    assert.ok(formOf(page, copy[locale].simulatePaid).textContent.includes(pl ? 'Opłacone' : 'Paid'), page.textContent);
    t.mock.restoreAll();
    // The checkout page answers a check of an earlier order in its own panel.
    for (const [one, amount] of [[store, { en: '€123.45', pl: '123,45 €' }], [inCurrency('JPY'), { en: '¥12,345', pl: '12 345 JPY' }]] as const) {
      changed['checkout.continuation'] = { orderRef, status: 'pending_payment', total: { amountMinor: 12345, currency: one.market.currency } };
      tab.getItem = key => key === `neutral-store:checkout-continuation:v1:${one.id}` ? JSON.stringify({ v: 1, id: clientId, ordered: true, orderRef }) : null;
      const checkout = show(checkoutPage(pageContext({ config: one, locale, key: 'checkout' })));
      await settle();
      for (const node of checkout.all()) if (node.tagName === 'BUTTON' && node.textContent === (pl ? 'Dokończ płatność za wcześniejsze zamówienie' : 'Complete payment for the earlier order')) node.fire('click');
      await settle();
      const earlier = checkout.all().find(node => node.className === 'continuation-answer')!;
      assert.ok(earlier.textContent.includes(pl ? 'Oczekuje na płatność' : 'Waiting for payment'), checkout.textContent);
      assert.ok(earlier.textContent.replace(/\s+/gu, ' ').includes(`${copy[locale].orderRef} : ${orderRef}`), earlier.textContent);
      assert.ok(earlier.textContent.replace(/\s+/gu, ' ').includes(`${pl ? 'Razem' : 'Total'} : ${amount[locale as 'en' | 'pl']}`), earlier.textContent);
    }
  });

  test(`${locale}: ISO and PostgreSQL ISO dates show the day that is written`, async () => {
    const { date } = await import('../client/editors/view.ts'), { dateText } = await import('../client/buyer-view.ts'), { readDate } = await import('../shared/locales.ts');
    const context = pageContext({ config: { ...store, market: { ...store.market, timezone: 'UTC' } }, locale, key: 'account' });
    const on = (iso: string) => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'long' }).format(new Date(iso));
    for (const [value, iso] of [['2030-01-03', '2030-01-03T00:00:00.000Z'], ['2030-01-03T12:00:00Z', '2030-01-03T12:00:00.000Z'], ['2030-01-03 12:00:00+00', '2030-01-03T12:00:00.000Z'],
      ['2030-01-03 12:00:00.123456-0530', '2030-01-03T17:30:00.123Z'], ['2030-01-03T12:00+02:00', '2030-01-03T10:00:00.000Z'],
      ['1900-01-03 12:00:00+01:24:30', '1900-01-03T10:35:30.000Z'], ['0001-12-31 12:00:00+00', '0001-12-31T12:00:00.000Z'],
      ['+010000-01-01T00:00:00Z', '+010000-01-01T00:00:00.000Z'],
      ['10000-01-01 00:00:00+00', '+010000-01-01T00:00:00.000Z'], ['10000-01-20T12:00:00.000000Z', '+010000-01-20T12:00:00.000Z'], ['275760-01-01 02:00:00+02', '+275760-01-01T00:00:00.000Z']] as const) {
      assert.equal(readDate(value)?.toISOString(), iso, value);
      assert.deepEqual([date(context, value), dateText(context, value)], [on(iso), on(iso)], value);
    }
    for (const value of ['', 'infinity', '23/04/2099', '03/04/2099', '2030-13-01', '2030-02-29', '2030-01-03 24:00:00+00', '2030-01-03 12:00:00+00 BC', '2030-01-03 noon', ' 2030-01-03', '10000-02-30', '300000-01-01', '1000000-01-01'])
      assert.equal(readDate(value), undefined, value);
  });

  test(`${locale}: a saved preference replaces the details that the page showed before`, async t => {
    const saved = (value: object) => ({ preferences: [{ scope: 'any', lastSelectedAt: '2030-01-01T12:00:00Z', ...value }] }), changed: Record<string, unknown> = {
      'account.paymentPreference': saved({ methodKind: 'demo-card' }),
      'account.deliveryPreference': saved({ deliveryKind: 'parcel-locker', providerKind: 'demo-warehouse', carrierKind: 'demo-carrier', carrierCode: 'old-code', serviceCode: 'demo-standard', pickupPoint: { id: 'LOCKER-1', name: 'Station', address: null } }) };
    install(t, changed);
    const { accountPreferences } = await import('../client/pages/account-views.ts');
    const section = show(accountPreferences(pageContext({ config: store, locale, key: 'account' })));
    for (const [block, operation, old] of [['data-payment-preferences', 'account.paymentPreference', copy[locale].preferenceCard], ['data-delivery-preferences', 'account.deliveryPreference', 'old-code']] as const) {
      const area = within(section, block), panel = area.all().find(node => node.className === 'panel')!, form = area.all().find(node => node.tagName === 'FORM')!, read = changed[operation];
      panel.all().find(node => node.tagName === 'BUTTON')!.fire('click');
      await settle();
      assert.ok(panel.textContent.includes(old), operation);
      changed[operation] = null;
      form.fire('submit');
      await settle();
      assert.ok(panel.textContent.includes(old), `${operation}: a refused change keeps the details`);
      changed[operation] = { preference: { ...operation === 'account.paymentPreference' ? { scope: 'any', methodKind: 'demo-transfer' }
        : { scope: 'any', deliveryKind: 'courier', providerKind: 'demo-warehouse', carrierKind: 'demo-carrier', carrierCode: 'new-code', serviceCode: 'demo-standard', pickupPoint: null }, lastSelectedAt: '2030-01-02T12:00:00Z' } };
      form.fire('submit');
      await settle();
      assert.ok(!panel.textContent.includes(old), `${operation}: the older details are gone`);
      assert.ok(form.textContent.includes(operation === 'account.paymentPreference' ? copy[locale].preferenceTransfer : 'new-code'), 'the form shows the saved choice');
      changed[operation] = read;
    }
  });

  test(`${locale}: a saved record names a choice the store no longer has and the reference of a pickup point`, async t => {
    install(t);
    const { buyerAnswer } = await import('../client/buyer-view.ts'), context = pageContext({ config: store, locale, key: 'account' });
    const parcel = { deliveryKind: 'parcel-locker', providerKind: 'demo-warehouse', carrierKind: 'demo-carrier', carrierCode: 'demo', serviceCode: 'demo-standard', pickupPoint: { id: 'LOCKER-1', name: 'Station', address: null } };
    const saved = (preference: object) => (buyerAnswer(context, hostAnswer('methodKind' in preference ? 'account.paymentPreference' : 'account.deliveryPreference',
      { preferences: [{ scope: 'any', lastSelectedAt: '2030-01-01T12:00:00Z', ...'methodKind' in preference ? preference : { ...parcel, ...preference } }] }, { action: 'read' })) as unknown as FakeNode).textContent;
    const other = pl ? 'Inna opcja' : 'Another option';
    assert.ok(saved({ methodKind: 'legacy_bank_transfer' }).includes(`${pl ? 'Metoda płatności' : 'Payment method'} ${other}`));
    assert.ok(!saved({ methodKind: 'legacy_bank_transfer' }).includes('legacy_bank_transfer'));
    assert.ok(saved({ providerKind: 'old_provider' }).includes(other));
    assert.ok(saved({ pickupPoint: { id: 'LOCKER-1', name: 'Station', address: null } }).includes('Station, LOCKER-1'));
    assert.ok(saved({ pickupPoint: { id: 'LOCKER-2', name: 'Station', address: { line1: 'Example Street 1', postalCode: '00-001', city: 'Exampletown', country: 'XX' } } })
      .includes('Station, LOCKER-2, Example Street 1, 00-001 Exampletown, XX'));
  });

  test(`${locale}: the focus stays in a card that a refresh redraws during a save`, async t => {
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const refreshed of ['by the buyer', 'after an earlier save'] as const) for (const end of ['refuse', 'lose', 'answer'] as const) {
      const address = held(), changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.address': address.send };
      install(t, changed);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      const card = within(section, 'data-subscription'), form = formOf(card, copy[locale].save), dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode };
      const submit = form.all().find(node => node.getAttribute('type') === 'submit')!, reads = held();
      const save = async () => { dom.activeElement = submit; form.fire('submit'); dom.activeElement = dom.body; await settle(); };
      changed['account.read'] = reads.send;
      if (refreshed === 'after an earlier save') {
        await save();
        address.calls.shift()!.answer(changedAddress);
        await settle();
        assert.ok(form.isConnected, 'the read after the first save still waits');
      }
      await save();
      if (refreshed === 'by the buyer') section.all().find(node => node.textContent === copy[locale].careRead)!.fire('click');
      await settle();
      reads.calls.shift()!.answer(accountWith([{ ...liveRow, editCutoffAt: '2099-01-11T12:00:00Z' }]));
      await settle();
      assert.ok(!form.isConnected && address.calls.length === 1);
      if (end === 'answer') address.calls[0]!.answer(changedAddress); else address.calls[0]![end]();
      await settle();
      assert.equal(dom.activeElement, card, `${refreshed} ${end}`);
      assert.ok(card.isConnected && !card.all().some(node => node.tagName === 'FIELDSET' && node.disabled));
    }
  });

  test(`${locale}: a date review opens no dialog while its card saves another change`, async t => {
    const row = { ...liveRow, careRevision: 'a'.repeat(64) }, address = held(), reads = held();
    const suggestion = { kind: 'shipment', topic: 'date', requestId: correctionRef, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'forwarded', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z', suggestedAt: '2099-01-25T12:00:00.000Z' };
    const changed: Record<string, unknown> = { 'account.read': accountWith([row]), 'subscription.address': address.send, 'account.support': { next: null, requests: [suggestion] } };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const help = within(section, 'data-shipment-requests');
    help.open = true;
    help.fire('toggle');
    await settle();
    const dialogs = () => section.all().filter(node => node.tagName === 'DIALOG').length;
    for (const saving of [true, false]) {
      changed['account.read'] = reads.send;
      help.all().find(node => node.tagName === 'BUTTON' && node.textContent === (pl ? 'Sprawdź proponowany termin' : 'Review suggested date'))!.fire('click');
      if (saving) formOf(section, copy[locale].save).fire('submit');
      await settle();
      reads.calls.shift()!.answer(accountWith([row]));
      await settle();
      assert.equal(dialogs(), saving ? 0 : 1);
      if (saving) address.calls[0]!.refuse();
      await settle();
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
      // The store refuses a new request for the earlier shipment, so none can replace this answer.
      const requests = () => help.all().filter(node => node.tagName === 'FIELDSET').flatMap(node => node.children).filter(node => node.tagName === 'BUTTON');
      assert.deepEqual(requests(), [ask], `${change}: ${end}`);
    }
  });

  test(`${locale}: a later request keeps the references of the earlier ones`, async t => {
    const changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'account.support': { next: null, requests: [] } };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const help = within(section, 'data-shipment-requests'), empty = pl ? 'Nie masz tu jeszcze zgłoszeń.' : 'You have no requests here yet.';
    help.open = true;
    help.fire('toggle');
    await settle();
    assert.ok(help.textContent.includes(empty));
    const ask = async (index: number, end: (call: ReturnType<typeof held>['calls'][number]) => void) => {
      const support = held();
      changed['account.support'] = support.send;
      help.all().filter(node => node.tagName === 'FIELDSET').flatMap(node => node.children)[index]!.fire('click');
      await settle();
      end(support.calls[0]!);
      await settle();
      return help.textContent;
    };
    const receipt = (requestId: string, topic: string) => ({ next: null, requests: [{ kind: 'shipment', topic, requestId, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] });
    const retry = pl ? 'Ponów tę samą prośbę.' : 'Retry the same request.', unavailable = pl ? 'Ta przesyłka jest niedostępna.' : 'This shipment is unavailable.';
    let text = await ask(0, call => call.answer(receipt(correctionRef, 'item')));
    assert.ok(text.includes(correctionRef) && !text.includes(empty), text);
    text = await ask(1, call => call.lose());
    assert.ok(text.includes(correctionRef) && text.includes(retry), text);
    text = await ask(1, call => call.refuse('starter_shipment_review_unavailable'));
    assert.ok(text.includes(correctionRef) && text.includes(unavailable) && !text.includes(retry), text);
    text = await ask(1, call => call.answer(receipt(documentRef, 'quantity')));
    assert.ok(text.includes(correctionRef) && text.includes(documentRef) && !text.includes(unavailable), text);
  });

  for (const end of ['answer', 'lose'] as const) test(`${locale}: a request list that ends after its shipment (${end}) offers no new request and keeps the reference`, async t => {
    const support = held(), changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]) };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const help = within(section, 'data-shipment-requests');
    help.open = true;
    help.fire('toggle');
    await settle();
    const requests = () => help.all().filter(node => node.tagName === 'FIELDSET').flatMap(node => node.children);
    const list = { next: null, requests: [{ kind: 'shipment', topic: 'item', requestId: correctionRef, entityId: subscriptionId, nextCycleAt: liveRow.nextCycleAt,
      status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] };
    changed['account.support'] = list;
    requests()[0]!.fire('click');
    await settle();
    changed['account.support'] = support.send;
    requests().at(-1)!.fire('click');
    await settle();
    changed['account.read'] = accountWith([{ ...liveRow, nextCycleAt: '2099-02-20T12:00:00Z' }]);
    section.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].careRead)!.fire('click');
    await settle();
    if (end === 'answer') support.calls[0]!.answer(list); else support.calls[0]!.lose();
    await settle();
    assert.ok(help.isConnected && help.textContent.includes(correctionRef), help.textContent);
    assert.deepEqual(requests().map(node => node.textContent), []);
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
      const regions = section.all().filter(node => node.getAttribute('role') === 'status');
      const read = held();
      changed['account.read'] = next === 'gone' ? accountWith([]) : read.send;
      address.calls[0]!.answer(changedAddress);
      await settle();
      // A refresh that the buyer starts takes over from the automatic one, before or after its answer.
      const press = async () => { section.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].careRead)!.fire('click'); await settle(); };
      if (next === 'unread') { await press(); assert.equal(read.calls.length, 2, 'both reads wait'); }
      for (const call of next === 'unread' ? read.calls : []) call.refuse('customer_session_required');
      await settle();
      assert.ok(announced(section).includes(copy[locale].addressNextParcel), next);
      // A screen reader announces a change in a region that the page already had.
      assert.ok(regions.some(node => node.isConnected && node.textContent.includes(copy[locale].addressNextParcel)), next);
      assert.ok(!section.textContent.includes(copy[locale].notSubmitted), next);
      if (next === 'gone') continue;
      const refused = section.all().find(node => node.className === 'refusal')!;
      assert.ok(refused.all().some(node => node.tagName === 'CODE' && node.textContent === 'customer_session_required'), 'the failed read keeps its code');
      assert.ok(refused.textContent.includes(pl ? 'Zaloguj się i wybierz' : 'Sign in and choose'), 'the failed read keeps its remedy');
      assert.ok(refused.textContent.includes(pl ? 'Nie udało się wczytać aktualnych danych.' : 'The page could not load the current details.'), 'the failed read says what it could not load');
      await press();
      read.calls.at(-1)!.refuse('customer_session_required');
      await settle();
      assert.ok(!section.textContent.includes(copy[locale].notSubmitted), 'the change is still recorded');
      changed['account.read'] = accountWith([liveRow]);
      await press();
      changed['account.read'] = null;
      await press();
      assert.ok(section.textContent.includes(copy[locale].notSubmitted), 'a later read has no recorded change to report');
    }
  });

  for (const order of ['before', 'after'] as const) test(`${locale}: a card replacement keeps its answer when its subscription leaves the account ${order} it`, async t => {
    const setup = held(), changed: Record<string, unknown> = {
      'account.read': accountWith([{ ...liveRow, cardBinding: { kind: 'individual', methodId: addressId } }]), 'account.paymentMethodSetup': setup.send };
    install(t, changed);
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
    await settle();
    const press = (label: string) => section.all().find(node => node.tagName === 'BUTTON' && node.textContent === label)!.fire('click');
    press(pl ? 'Wymień kartę' : 'Replace card');
    await settle();
    assert.ok(formOf(section, copy[locale].save).all().find(node => node.getAttribute('type') === 'submit')!.off, 'the other changes of the card wait');
    changed['account.read'] = accountWith([]);
    if (order === 'before') press(copy[locale].careRead);
    await settle();
    setup.calls[0]!.answer({ status: 'replaced' });
    await settle();
    assert.equal(section.all().filter(node => node.tagName === 'P' && node.textContent === (pl ? 'Karta została wymieniona.' : 'Card replaced.')).length, 1);
    assert.ok(announced(section).includes(pl ? 'Karta została wymieniona.' : 'Card replaced.'), section.textContent);
  });

  test(`${locale}: only a paused subscription shows its pause`, async t => {
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const status of ['paused', 'cancelled'] as const) {
      install(t, { 'account.read': accountWith([{ ...plainRow, status, nextCycleAt: null, pause: { pausePreset: '1_month', pauseStartedAt: '2099-01-01T12:00:00Z', pauseEndsAt: '2099-02-01T12:00:00Z' } }]) });
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      assert.equal(section.textContent.includes(pl ? 'Wstrzymana do' : 'Paused until'), status === 'paused', section.textContent);
    }
  });

  test(`${locale}: a change without an effect does not count as a recorded change`, async t => {
    const { subscriptionPortal } = await import('../client/pages/account.ts');
    const { readAccountData } = await import('../shared/account-client.ts');
    for (const [outcome, eventId] of [['noop', null], ['replayed', null], ['replayed', correctionRef], ['applied', correctionRef]] as const) {
      const read = held(), command = held(), changed: Record<string, unknown> = { 'account.read': accountWith([liveRow]), 'subscription.command': command.send };
      install(t, changed);
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      const press = async (label: string) => { section.all().find(node => node.tagName === 'BUTTON' && node.textContent === label)!.fire('click'); await settle(); };
      await press(copy[locale].carePause);
      formOf(section, copy[locale].carePause).fire('submit');
      await settle();
      changed['account.read'] = read.send;
      command.calls[0]!.answer({ ...changedCycle, outcome, eventId });
      await settle();
      read.calls[0]!.refuse('customer_session_required');
      await settle();
      assert.equal(section.textContent.includes(copy[locale].notSubmitted), eventId === null, outcome);
    }
  });

  test(`${locale}: an unavailable card replacement does not count as a recorded change`, async t => {
    for (const status of ['unavailable', 'replaced'] as const) {
      const setup = held(), read = held(), changed: Record<string, unknown> = {
        'account.read': accountWith([{ ...liveRow, cardBinding: { kind: 'individual', methodId: addressId } }]), 'account.paymentMethodSetup': setup.send };
      install(t, changed);
      const { subscriptionPortal } = await import('../client/pages/account.ts');
      const { readAccountData } = await import('../shared/account-client.ts');
      const section = show(subscriptionPortal(pageContext({ config: store, locale, key: 'account' }), readAccountData()));
      await settle();
      section.all().find(node => node.tagName === 'BUTTON' && node.textContent === (pl ? 'Wymień kartę' : 'Replace card'))!.fire('click');
      await settle();
      changed['account.read'] = read.send;
      setup.calls[0]!.answer({ status });
      await settle();
      read.calls[0]!.refuse('customer_session_required');
      await settle();
      assert.equal(section.textContent.includes(copy[locale].notSubmitted), status === 'unavailable', status);
    }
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
        'Domyślny profil rozliczeniowy', missing, copy[locale].deliveryNotes, missing, copy[locale].courierInstructions, missing]
      : ['Applies to', copy[locale].preferenceAny, 'Payment method', copy[locale].preferenceCard, 'Default delivery address', saved, 'Default billing address', missing,
        'Default billing profile', missing, 'Delivery notes', missing, 'Courier instructions', missing]);
  });
}

test('demo diagnostics keep the raw answer of a change after the card is drawn again', async t => {
  const locale = store.market.defaultLocale, changed: Record<string, unknown> = { 'subscription.address': changedAddress, 'subscription.savedAddress': changedSelection,
    'subscription.command': changedCycle, 'subscription.cancelDirect': changedCycle, 'subscription.cancelFeedback': { status: 'recorded' } };
  install(t, changed);
  const { subscriptionPortal } = await import('../client/pages/account.ts');
  const { readAccountData } = await import('../shared/account-client.ts');
  let day = 20;
  const again = () => { changed['account.read'] = accountWith([{ ...liveRow, nextCycleAt: `2099-01-${++day}T12:00:00Z` }]); };
  again();
  const section = show(subscriptionPortal(pageContext({ config: { ...choosing, demoDiagnostics: true }, locale, key: 'account' }), readAccountData()));
  await settle();
  const card = within(section, 'data-subscription');
  const press = async (label: string) => { section.all().find(node => node.tagName === 'BUTTON' && node.textContent === label)!.fire('click'); await settle(); };
  const send = async (label: string) => { again(); formOf(section, label).fire('submit'); await settle(); };
  for (const [name, run, value] of [
    ['address', () => send(copy[locale].save), 'applied_from_next_parcel'],
    ['saved address', async () => { await press(copy[locale].savedAddressLoad); await send(copy[locale].savedAddressSelect); }, correctionRef],
    ['pause', async () => { await press(copy[locale].carePause); await send(copy[locale].carePause); }, changedCycle.commandFingerprint],
    ['cancel', async () => { again(); await press(copy[locale].cancelSubscription); }, changedCycle.commandFingerprint],
    ['cancel reason', async () => {
      const reason = card.all().find(node => node.getAttribute('name') === 'reasonCode')!;
      reason.value = 'other';
      reason.fire('change');
      again();
      await press(copy[locale].careFeedbackSubmit);
    }, 'recorded'],
  ] as const) {
    await run();
    const lines = card.all().filter(node => !node.children.length).map(node => node.textContent);
    assert.ok(lines.includes(copy[locale].response) && lines.includes(value), `${name}: ${lines.join(' | ')}`);
    assert.ok(card.textContent.includes(new Intl.DateTimeFormat(locale, { timeZone: store.market.timezone, dateStyle: 'long' }).format(new Date(`2099-01-${day}T12:00:00Z`))), `${name}: the card is drawn again`);
  }
});

test('the note and the buttons of an operator form span both columns of the product draft', async t => {
  install(t);
  const { actionForm } = await import('../client/forms.ts');
  const form = actionForm(pageContext({ config: store, locale: store.market.defaultLocale, key: 'admin' }), { operation: 'operator.support', submit: 'save', fields: [{ name: 'email', label: 'email' }] }) as unknown as FakeNode;
  const lock = form.children.find(node => node.className === 'lock')!;
  assert.deepEqual(lock.children.map(node => node.className), ['muted small', 'actions']);
  const css = readFileSync(new URL('../client/style.css', import.meta.url), 'utf8'), [, selectors] = /([^{}]*)\{ grid-column: 1 \/ -1; \}/u.exec(css)!;
  // The lock has no box of its own, so its children are the cells of the grid.
  assert.match(css, /fieldset\.lock \{[^}]*display: contents;/u);
  assert.deepEqual(selectors!.split(',').map(item => item.trim()), ['#product-draft .form-grid > :not(.field)', '#product-draft .form-grid > .lock > :not(.field)']);
});

test('an operator form stays editable while its request runs, and an edit drops the late answer', async t => {
  const sent = held(), locale = store.market.defaultLocale;
  const requests = (requestId: string) => ({ next: null, requests: [{ kind: 'export', requestId, entityId: null, status: 'pending', actor: 'customer', requestedAt: '2030-01-04T12:00:00Z' }] });
  install(t, { 'operator.support': sent.send });
  const { actionForm, readPanel } = await import('../client/forms.ts');
  const dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode }, context = pageContext({ config: store, locale, key: 'admin' });
  let finish!: () => void;
  const form = show(actionForm(context, { operation: 'operator.support', submit: 'save', fields: [{ name: 'email', label: 'email' }],
    onSuccess: () => new Promise<void>(resolve => { finish = resolve; }) }));
  const field = form.all().find(node => node.getAttribute('name') === 'email')!, buttons = form.all().filter(node => node.tagName === 'BUTTON');
  const result = () => form.all().find(node => node.className === 'action-result')!.textContent;
  assert.equal(buttons.length, 2);
  for (const edit of [true, false]) {
    dom.activeElement = buttons[0]!;
    form.fire('submit');
    dom.activeElement = dom.body;
    await settle();
    assert.ok(!field.off && buttons.every(node => node.off), 'only the buttons wait');
    form.fire('submit');
    if (edit) form.fire('input');
    sent.calls.at(-1)!.answer(requests(correctionRef));
    await settle();
    assert.equal(result().includes(correctionRef), !edit);
    assert.ok(buttons.every(node => !node.off), 'the page does not wait for the work after a success');
    assert.equal(dom.activeElement, dom.body, 'a success leaves the focus alone');
  }
  form.fire('input');
  assert.ok(result().includes(correctionRef), 'an edit keeps the answer that is shown');
  assert.equal(sent.calls.length, 2);
  finish();
  dom.activeElement = buttons[0]!;
  form.fire('submit');
  dom.activeElement = dom.body;
  await settle();
  sent.calls[2]!.refuse();
  await settle();
  assert.equal((dom.activeElement as FakeNode).className, 'action-result');
  const panel = show(readPanel(context, 'orders', 'operator.support')), reload = panel.all().find(node => node.tagName === 'BUTTON')!;
  dom.activeElement = reload;
  reload.fire('click');
  dom.activeElement = dom.body;
  await settle();
  assert.ok(reload.off);
  sent.calls[3]!.answer(requests(addressId));
  await settle();
  assert.ok(!reload.off && panel.textContent.includes(addressId) && dom.activeElement === dom.body);
});

test('a wrong entry in a form is refused without turning its buttons off', async t => {
  install(t);
  const { actionForm } = await import('../client/forms.ts');
  const dom = document as unknown as { activeElement: FakeNode | null };
  for (const key of ['admin', 'account']) {
    const form = show(actionForm(pageContext({ config: store, locale: store.market.defaultLocale, key }), { operation: 'ingest.submit', submit: 'ingestAction',
      fields: [{ name: 'order', label: 'ingestJson', type: 'textarea' }], transform: () => { throw new Error('starter_input_invalid'); } }));
    const submit = form.all().find(node => node.tagName === 'BUTTON')!, lock = form.children.find(node => node.className === 'lock')!;
    let locked = 0;
    // A browser drops the focus as soon as the group around it is off.
    Object.defineProperty(lock, 'disabled', { get: () => false, set: () => { ++locked; } });
    dom.activeElement = submit;
    form.fire('submit');
    await settle();
    assert.ok(form.textContent.includes('starter_input_invalid') || key === 'account');
    assert.ok(form.all().find(node => node.className === 'action-result')!.textContent);
    assert.equal(locked, 0, key);
    assert.equal(dom.activeElement, submit, key);
  }
});

test('a buyer read gives the focus back when it is refused or lost', async t => {
  const locale = store.market.defaultLocale, sent = held();
  install(t, { 'review.read': sent.send });
  const { readPanel } = await import('../client/forms.ts');
  const panel = show(readPanel(pageContext({ config: store, locale, key: 'account' }), 'orders', 'review.read'));
  const dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode }, reload = panel.all().find(node => node.tagName === 'BUTTON')!;
  for (const end of ['refuse', 'lose'] as const) {
    dom.activeElement = reload;
    reload.fire('click');
    dom.activeElement = dom.body;
    await settle();
    sent.calls.at(-1)![end]();
    await settle();
    assert.ok(!reload.off && panel.all().some(node => node.tagName === 'CODE'), end);
    assert.equal(dom.activeElement, reload, end);
  }
});

test('the limits page reads the status with one button off and leaves the focus alone', async t => {
  const locale = store.market.defaultLocale, sent = held();
  install(t, { 'application.status': sent.send });
  const { limitsPage } = await import('../client/pages/destinations.ts');
  const page = show(limitsPage(pageContext({ config: store, locale, key: 'limits' })));
  const dom = document as unknown as { activeElement: FakeNode | null; body: FakeNode };
  const reload = page.all().find(node => node.tagName === 'BUTTON' && node.textContent === copy[locale].readStatus)!, others = page.all().filter(node => node.off).length;
  const output = reload.parent!.lastElementChild!;
  assert.deepEqual([output.getAttribute('role'), output.getAttribute('aria-live')], ['status', 'polite']);
  for (const end of ['refuse', 'lose'] as const) {
    dom.activeElement = reload;
    reload.fire('click');
    assert.ok(reload.off && page.all().filter(node => node.off).length === others + 1, 'only the pressed button waits');
    dom.activeElement = dom.body;
    await settle();
    sent.calls.at(-1)![end]();
    await settle();
    assert.ok(!reload.off && output.all().some(node => node.tagName === 'CODE'), end);
    assert.equal(dom.activeElement, dom.body, `${end}: the focus stays where the browser left it`);
  }
});

/** The fields that a saved record leaves out on purpose. The buyer reads neither the technical origin of a value nor an internal identifier. */
const omittedFields: Record<string, readonly string[]> = {
  // `label` is the heading of the record.
  'billing profile': ['profileId', 'label', 'companyVerificationLevel', 'companyIdentitySource', 'companyIdentityEvidenceHash'],
  'saved address': ['addressId', 'label'],
  'invoice buyer': ['source', 'addressSource', 'ordererProfileId', 'billingAddressId', 'legacyFallback', 'address.addressId', 'address.source'],
  'payment preference': [], 'delivery preference': [],
  'payment default': ['available', 'source', 'applied'],
  'address defaults': ['defaultShippingAddressId', 'defaultBillingAddressId', 'defaultOrdererProfileId', 'source', 'applied'],
  review: ['contractVersion', 'reviewRef'],
};

test('a saved record shows every field of its answer that is not left out on purpose', async t => {
  install(t);
  const { recordView } = await import('../client/buyer-view.ts'), accounts = await import('../shared/account-operation-schemas.ts');
  const { reviewResult } = await import('../shared/intake-operation-schemas.ts');
  type Schema = { shape?: Record<string, Schema>; options?: readonly unknown[]; def: { type: string }; unwrap?: () => Schema };
  /** Each field, a nested one after a dot, with the values that a record can have in it. */
  const leaves = (schema: Schema, path: string[] = []): Array<[string, unknown[]]> => {
    if (schema.shape) return Object.entries(schema.shape).flatMap(([key, field]) => leaves(field, [...path, key]));
    if (['nullable', 'optional'].includes(schema.def.type)) return leaves(schema.unwrap!(), path);
    const { type } = schema.def;
    return [[path.join('.'), type === 'enum' ? [...schema.options!] : type === 'boolean' ? [true] : type === 'number' ? [5] : ['2030-01-01T12:00:00Z']]];
  };
  const { paymentPreference, deliveryPreference, buyerSnapshot, billingResult, addressesResult, defaultsResult } = accounts;
  const records: Record<string, unknown> = { 'billing profile': billingResult.shape.ordererProfiles.element, 'saved address': addressesResult.shape.addresses.element,
    'invoice buyer': buyerSnapshot, 'payment preference': paymentPreference, 'delivery preference': deliveryPreference,
    'payment default': defaultsResult.shape.payment, 'address defaults': defaultsResult.shape.addresses, review: reviewResult };
  assert.deepEqual(Object.keys(records).sort(), Object.keys(omittedFields).sort());
  for (const locale of store.market.locales) for (const [name, schema] of Object.entries(records)) {
    const context = pageContext({ config: store, locale, key: 'account' }), missing = new Set<string>(), found = leaves(schema as Schema);
    assert.ok(found.length > 2, name);
    for (const [path, values] of found) for (const value of values)
      if (!recordView(context, path.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>)) missing.add(path);
    assert.deepEqual([...missing].sort(), [...omittedFields[name]!].sort(), `${name}: add a label to \`labels\` in client/buyer-view.ts, or name the field in \`omittedFields\``);
  }
});

for (const preview of [false, true]) test(`contact fields ${preview ? 'hold fictional values in the preview without a database' : 'start empty in a store'}`, async t => {
  install(t);
  if (preview) (globalThis.document as unknown as { querySelector(selector: string): unknown }).querySelector =
    selector => selector === '[data-openlup-fixture-banner]' ? {} : null;
  const { checkoutPage } = await import('../client/pages/checkout.ts'), { authPage } = await import('../client/pages/account.ts');
  const { acquisitionPage, partnersPage } = await import('../client/pages/participation.ts');
  const pages = { checkout: checkoutPage, auth: authPage, acquisition: acquisitionPage, partners: partnersPage };
  const typed = Object.fromEntries(Object.entries(pages).map(([key, build]) => {
    const page = show(build(pageContext({ config: salesTax, locale: store.market.defaultLocale, key, onDispose: run => { t.after(run); } })));
    return [key, page.all().filter(node => ['INPUT', 'TEXTAREA'].includes(node.tagName) && node.value).map(node => node.name)];
  }));
  await settle();
  assert.deepEqual(typed, preview ? {
    checkout: ['firstName', 'lastName', 'email', 'phone', 'line1', 'city', 'subdivisionCode', 'postalCode'],
    auth: ['email'], acquisition: ['email'], partners: ['company', 'firstName', 'lastName', 'email'],
  } : { checkout: [], auth: [], acquisition: [], partners: [] });
});

for (const locale of store.market.locales) test(`${locale}: a review without the buyer's address says that tax is not known yet`, async t => {
  install(t);
  const { createReviewRenderer } = await import('../client/quote-acceptance.ts');
  const { el } = await import('../client/dom.ts');
  const summary = el('div', {});
  const context = pageContext({ config: salesTax, locale, key: 'checkout' });
  const review = createReviewRenderer(context, summary);
  const quote = { mode: 'one_time', cadenceDays: null, currency: 'USD', lines: [], subtotalMinor: 1000, discountMinor: 0, shippingMinor: 500, totalMinor: 1500, taxIncluded: false };
  const shown = (more: { taxMinor?: number }) => {
    review.show(more.taxMinor === undefined ? { kind: 'estimate', quote: quote as never }
      : { kind: 'ready', revision: 1, quote: { ...quote, ...more } as never, disclosure: null });
    return (summary as unknown as FakeNode).all();
  };
  const row = (nodes: FakeNode[], name: string) => nodes.filter(node => node.getAttribute(name) !== null);
  const pending = shown({});
  assert.equal(row(pending, 'data-quote-tax').length, 0, 'no tax amount is invented');
  assert.ok(pending.some(node => node.tagName === 'DIV' && node.children[0]?.tagName === 'DT' && node.children[0].textContent === copy[locale].total
    && node.children[1]?.textContent === new Intl.NumberFormat(locale, { style: 'currency', currency }).format(15)), 'the estimated total is shown');
  assert.match(row(pending, 'data-tax-pending-address')[0]?.textContent ?? '', (locale as string) === 'pl' ? /Podatek obliczymy/u : /Tax is calculated after/u);
  for (const taxMinor of [0, 80]) {
    const known = shown({ taxMinor });
    assert.deepEqual(row(known, 'data-quote-tax').map(node => node.children.at(-1)!.textContent.replace(/\s/gu, ' ')),
      [new Intl.NumberFormat(locale, { style: 'currency', currency }).format(taxMinor / 100).replace(/\s/gu, ' ')]);
    assert.equal(row(known, 'data-tax-pending-address').length, 0, String(taxMinor));
  }
});

test('the built-in product page asks for the live price of the smallest quantity that the store sells', async t => {
  const config = structuredClone(store), product = config.offer.products[0]!, asked: number[] = [];
  product.permittedPurchaseModes = ['one_time'];
  Object.assign(config.offer, { minUnits: 1, maxUnits: 12 });
  install(t, { 'offer.validate': async (input: { cart: { lines: { quantity: number }[] } }) => {
    asked.push(input.cart.lines[0]!.quantity);
    return Response.json({ ok: false, code: 'starter_quote_unavailable' });
  } });
  const { nativeUnitPrice } = await import('../client/live-quote.ts');
  // The quote refuses a cart whose products cost less than this amount.
  for (const [minimum, quantity] of [[1, 1], [product.unitPrice.amountMinor * 2 + 1, 3], [product.unitPrice.amountMinor * 100, 1]] as const) {
    config.quote.acquisition.minimumProductPayableMinor = minimum;
    show(nativeUnitPrice(pageContext({ config, locale: config.market.defaultLocale, key: 'product' }), product));
    await settle();
    assert.equal(asked.at(-1), quantity, `minimum amount ${minimum}`);
  }
  assert.equal(asked.length, 3);
});

for (const locale of store.market.locales) test(`${locale}: checkout shows the host's estimate until the typed address is complete, and the order carries that address`, async t => {
  const { executeUsExclusiveQuote } = await import('../host/us-exclusive-tax.ts');
  const { createNativeQuoteService, projectQuote } = await import('../host/quote-composition.ts');
  const taxExclusive = { installationRef: 'starter-demo:example', accountRef: 'acct_test_example', mode: 'test', channelKey: 'sandbox', providerKey: 'sandbox',
    paymentAccountRef: 'acct_test_example', market: 'US', shipFromRef: 'origin-example', policyRevision: 'policy-v1', classMapRevision: 'class-map-v1',
    defaultTaxClassKey: 'standard', shippingTaxClassKey: 'shipping', carrierRef: 'carrier-example', serviceRef: 'ground', registeredSubdivisions: ['NY', 'CA'],
    origin: { line1: '1 Placeholder Way', city: 'San Francisco', postalCode: '94105', countryCode: 'US', subdivisionCode: 'CA' } };
  const config = { ...store, id: `${store.id}-us`, market: { ...store.market, country: 'US' },
    offer: { ...store.offer, products: store.offer.products.map(product => ({ ...product, permittedPurchaseModes: ['one_time'] })) },
    purchase: { ...store.purchase, taxBasis: 'tax_exclusive', taxExclusive } } as unknown as typeof store;
  const address = { subdivisionCode: 'NY', line1: '1 Example Lane', city: 'Example City', postalCode: '10001' };
  const reviews: Array<Record<string, unknown>> = [], orders: Array<Record<string, unknown>> = [];
  let held: Promise<void> | undefined;
  const price = { price_entry_id: addressId, price_list_id: profileId, unit_price_minor: 1000 };
  /** The answer of the real host. There is no tax adapter to ask, so the test adds the tax of the complete address. */
  const answer = async (payload: Record<string, unknown>, taxMinor?: number) => {
    const snapshot = await executeUsExclusiveQuote({ bindings: {} as never, config,
      db: { query: async () => ({ rows: (payload.cart as { lines: unknown[] }).lines.map((_line, index) => ({ ...price, line_key: `line-${index + 1}` })) }) } as never,
      cart: payload.cart as never, products: config.offer.products, payload, actor: { customerRef: null }, requestIdentity: 'a'.repeat(64), atTime: new Date().toISOString() });
    if (taxMinor !== undefined) {
      const { quote } = snapshot;
      Object.assign(quote, { taxTotal: { ...quote.taxTotal, amountMinor: taxMinor }, totalGross: { ...quote.totalGross, amountMinor: quote.totalGross.amountMinor + taxMinor },
        context: { ...quote.context, taxCalculationId: addressId, subdivisionCode: address.subdivisionCode } });
    }
    return createNativeQuoteService({} as never, {} as never).public({ snapshot, request: { promoCodes: [] }, token: null, terms: undefined,
      projection: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor), termsRevision: config.legal.revision, locale } as never);
  };
  // The page ends before its globals go, so no timer of its review stays behind.
  const disposers: Array<() => void> = [];
  t.after(() => { for (const dispose of disposers) dispose(); });
  install(t, {
    'offer.validate': async (input: Record<string, unknown>) => {
      reviews.push(input);
      await held;
      const { subdivisionCode: _state, ...rest } = input;
      if (input.postalCode === '1000') return Response.json({ ok: false, code: 'starter_input_invalid',
        issues: [{ path: 'postalCode', code: 'postal_code_invalid', message: 'The sentence of the host' }] });
      const complete = Object.entries(address).every(([name, value]) => input[name] === value);
      try {
        return Response.json({ ok: true, value: { ...await (complete ? answer(rest, 80) : answer(input)), checkoutScope: 'c'.repeat(64) } });
      } catch { return Response.json({ ok: false, code: 'starter_quote_unavailable' }); }
    },
    'checkout.create': async (input: Record<string, unknown>) => { orders.push(input); return Response.json({ ok: false, code: 'starter_example_refused' }); },
  });
  const tab = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => { tab.set(key, value); }, removeItem: (key: string) => { tab.delete(key); } } });
  const { checkoutPage } = await import('../client/pages/checkout.ts');
  const page = show(checkoutPage(pageContext({ config, locale, key: 'checkout', onDispose: run => { disposers.push(run); } })));
  const type = async (name: string, value: string) => {
    const control = page.all().find(node => node.tagName === 'INPUT' && node.name === name)!;
    control.value = value;
    control.fire('input');
    control.fire('change');
    await settle();
  };
  const shown = (attribute: string) => page.all().filter(node => node.hasAttribute(attribute)).length;
  await settle();
  for (const [name, value] of Object.entries({ firstName: 'Example', lastName: 'Buyer', email: 'buyer@example.test', phone: '2125550101' })) await type(name, value);
  for (const [name, value] of Object.entries(address)) {
    assert.deepEqual([shown('data-tax-pending-address'), shown('data-quote-tax')], [1, 0], `before ${name}`);
    assert.equal(reviews.length, 1, `no price call before ${name}`);
    await type(name, value);
  }
  assert.equal(reviews.length, 2, 'the complete address asks once');
  assert.partialDeepStrictEqual(reviews.at(-1), address);
  assert.deepEqual([shown('data-tax-pending-address'), shown('data-quote-tax')], [0, 1], 'the complete address has its tax');
  const shownState = () => [reviews.length, shown('data-tax-pending-address'), shown('data-quote-tax')];
  await type('email', '');
  assert.deepEqual(shownState(), [3, 0, 1], 'the tax belongs to the address, so it stays without an email');
  // Each part of the address decides the tax. The form is not complete, and a changed field still asks once.
  let calls = 3;
  for (const [name, other] of [['subdivisionCode', 'CA'], ['postalCode', ''], ['city', 'Other City'], ['line1', '2 Example Lane']] as const) {
    await type(name, other);
    assert.deepEqual([reviews.length, shown('data-quote-tax')], [++calls, 0], `the earlier tax is gone after ${name}`);
    await type(name, address[name]);
    assert.deepEqual(shownState(), [++calls, 0, 1], `${name} is back`);
  }
  const postalCode = page.all().find(node => node.name === 'postalCode')!;
  for (const typed of ['1', '10', '100', '1000', '10001']) { postalCode.value = typed; postalCode.fire('input'); await settle(); }
  assert.equal(reviews.length, calls, 'typing asks for no price');
  postalCode.fire('change');
  await settle();
  assert.equal(reviews.length, calls + 1, 'leaving the field asks once');
  await type('email', 'buyer@example.test');
  await type('postalCode', '1000');
  assert.equal(page.all().find(node => node.name === 'postalCode')!.hasAttribute('pattern'), false, 'the browser does not hide the reason');
  assert.match(page.textContent, /The sentence of the host/u);
  assert.equal(shown('data-quote-tax'), 0);
  await type('postalCode', address.postalCode);
  // The answer for the first state arrives after the buyer changed the state in a form without an email.
  let release = () => {};
  held = new Promise(resolve => { release = resolve; });
  await type('firstName', 'Other');
  await type('email', '');
  await type('subdivisionCode', 'CA');
  release();
  held = undefined;
  await settle();
  assert.equal(shown('data-quote-tax'), 0, 'a late answer brings no tax of another address');
  await type('subdivisionCode', address.subdivisionCode);
  await type('email', 'buyer@example.test');
  assert.deepEqual(shownState().slice(1), [0, 1]);
  const asked = reviews.length;
  const consent = page.all().find(node => node.name === 'termsAccepted')!;
  consent.checked = true;
  consent.fire('change');
  formOf(page, copy[locale].placeOrder).fire('submit');
  await settle();
  assert.equal(reviews.length, asked, 'a one-time order asks for no other price');
  assert.equal(orders.length, 1);
  assert.partialDeepStrictEqual(orders[0], address);
});

test('checkout subdivisionCode pattern compiles under Unicode Sets (/v) and validates region codes', async t => {
  install(t);
  const { checkoutPage } = await import('../client/pages/checkout.ts');
  const page = show(checkoutPage(pageContext({ config: salesTax, locale: store.market.defaultLocale, key: 'checkout', onDispose: run => { t.after(run); } })));
  const vanillaPattern = page.all().find(node => node.tagName === 'INPUT' && node.name === 'subdivisionCode')?.getAttribute('pattern');
  assert.ok(vanillaPattern, 'vanilla checkout renders a subdivisionCode pattern');
  const templateSource = readFileSync(new URL('../templates/owned-client/unit/src/checkout.tsx', import.meta.url), 'utf8');
  const templateMatch = /name:\s*'subdivisionCode'[\s\S]*?pattern:\s*'([^']+)'/u.exec(templateSource);
  assert.ok(templateMatch?.[1], 'owned client checkout template defines a subdivisionCode pattern');
  const templatePattern = templateMatch[1].replaceAll('\\\\', '\\');
  for (const [label, pattern] of [['vanilla', vanillaPattern], ['owned-client template', templatePattern]] as const) {
    const compiled = new RegExp(pattern, 'v');
    const html5 = new RegExp(`^(?:${pattern})$`, 'v');
    for (const valid of ['NY', 'CA', 'US-NY']) {
      assert.equal(compiled.test(valid), true, `${label} should accept ${valid}`);
      assert.equal(html5.test(valid), true, `${label} HTML5 pattern should accept ${valid}`);
    }
    for (const invalid of ['', 'ny', 'US_NY', 'A'.repeat(17)]) {
      assert.equal(compiled.test(invalid), false, `${label} should reject ${invalid}`);
      assert.equal(html5.test(invalid), false, `${label} HTML5 pattern should reject ${invalid}`);
    }
  }
});

test('authPage renders the 6-digit customer OTP flow with returnTo navigation and keeps the token fallback', async t => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const dispatched: string[] = [];
  let otpRequestReply: () => Response | Promise<Response> = () => Response.json({ ok: true });
  let otpVerifyReply: () => Response | Promise<Response> = () => Response.json({ ok: true });
  install(t);
  (globalThis.window as unknown as { dispatchEvent(event: Event): void }).dispatchEvent = event => {
    dispatched.push(event.type);
  };
  const baseFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (url: string, init?: { body?: string }) => {
      if (String(url).startsWith('/api/auth/customer/otp/')) {
        calls.push({ url: String(url), body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> });
        return String(url).endsWith('/request') ? otpRequestReply() : otpVerifyReply();
      }
      return baseFetch(url, init);
    },
  });
  const { authPage } = await import('../client/pages/account.ts');
  const { verifyCustomerOtp } = await import('../shared/account-client.ts');
  const locale = 'en' as Locale;
  const navigated: string[] = [];
  const page = show(authPage(pageContext({
    config: store, locale, key: 'auth', query: 'returnTo=%2Fcheckout%3Fstep%3D1',
    capabilities: { account: { paymentMethods: false, invoices: false, consentHistory: false, privacyDsar: false, deliveryAlignment: false, subscriptions: false }, auth: { customerOtp: true, operatorOtp: true, socialProviders: [] } },
    navigate: path => { navigated.push(path); },
    onDispose: run => { t.after(run); },
  })));
  assert.ok(page.all().some(node => node.getAttribute('data-testid') === 'customer-otp-auth'));
  assert.doesNotMatch(page.textContent, /lifecycle sign-in-code/u);

  const requestForm = page.all().find(node => node.tagName === 'FORM' && node.hasAttribute('data-otp-request-form'))!;
  const verifyForm = page.all().find(node => node.tagName === 'FORM' && node.hasAttribute('data-otp-verify-form'))!;
  assert.equal(verifyForm.hidden, true);
  const emailInputs = page.all().filter(node => node.tagName === 'INPUT' && node.name === 'email');
  assert.equal(emailInputs.length, 2);
  emailInputs[0]!.value = 'buyer@example.test';
  emailInputs[0]!.fire('input');
  assert.equal(emailInputs[1]!.value, 'buyer@example.test', 'typing primary email syncs token fallback email');

  // 429 rate-limit feedback stays visible without revealing verify form.
  otpRequestReply = () => Response.json({ ok: false, code: 'otp_rate_limited', retryAfterSeconds: 45 }, { status: 429 });
  requestForm.fire('submit');
  await settle();
  const status = page.all().find(node => node.hasAttribute('data-otp-status'))!;
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /45s/u);
  assert.equal(verifyForm.hidden, true);

  // Successful request reveals 6-digit code form, then locked error and successful verify navigate to returnTo.
  otpRequestReply = () => Response.json({ ok: true }, { status: 202 });
  requestForm.fire('submit');
  await settle();
  assert.equal(verifyForm.hidden, false);
  assert.deepEqual(dispatched, [], 'requesting an OTP does not invalidate the session');
  const codeInput = verifyForm.all().find(node => node.tagName === 'INPUT' && node.name === 'code')!;
  codeInput.value = '12ab34567';
  codeInput.fire('input');
  assert.equal(codeInput.value, '123456');

  otpVerifyReply = () => Response.json({ ok: false, code: 'otp_locked' }, { status: 429 });
  verifyForm.fire('submit');
  await settle();
  assert.equal(navigated.length, 0);
  assert.match(status.textContent, /Too many incorrect attempts/u);
  assert.deepEqual(dispatched, ['openlup:cart-session-changed']);

  otpVerifyReply = () => Response.json({ ok: true });
  verifyForm.fire('submit');
  await settle();
  assert.deepEqual(navigated, ['/checkout?step=1']);
  assert.deepEqual(dispatched, ['openlup:cart-session-changed', 'openlup:cart-session-changed']);
  assert.deepEqual(calls.map(call => call.url), [
    '/api/auth/customer/otp/request', '/api/auth/customer/otp/request',
    '/api/auth/customer/otp/verify', '/api/auth/customer/otp/verify',
  ]);
  assert.deepEqual(calls.at(-1)!.body, { email: 'buyer@example.test', code: '123456' });

  // Session invalidation still fires in finally if the verify response is lost after Set-Cookie.
  otpVerifyReply = () => Promise.reject(new Error('transport_lost'));
  await assert.rejects(() => verifyCustomerOtp('buyer@example.test', '123456'), /transport_lost/u);
  assert.deepEqual(dispatched, ['openlup:cart-session-changed', 'openlup:cart-session-changed', 'openlup:cart-session-changed']);

  // Direct-token fallback remains present and usable; disabling customerOtp hides the OTP section.
  assert.ok(page.all().some(node => node.tagName === 'INPUT' && node.name === 'token'));
  const tokenOnly = show(authPage(pageContext({
    config: store, locale, key: 'auth',
    capabilities: { account: { paymentMethods: false, invoices: false, consentHistory: false, privacyDsar: false, deliveryAlignment: false, subscriptions: false }, auth: { customerOtp: false, operatorOtp: false, socialProviders: [] } },
    onDispose: run => { t.after(run); },
  })));
  assert.equal(tokenOnly.all().some(node => node.getAttribute('data-testid') === 'customer-otp-auth'), false);
  assert.equal(tokenOnly.all().filter(node => node.tagName === 'INPUT' && node.name === 'email').length, 1);
  assert.ok(tokenOnly.all().some(node => node.tagName === 'BUTTON' && node.getAttribute('data-openlup-action') === 'sign_in'));
});

test('authPage keeps the customer OTP request button disabled for the full 60-second cooldown', async t => {
  for (const locale of store.market.locales) {
    const pl = (locale as string) === 'pl';
    const requests: string[] = [];
    const scheduled = new Map<number, { run: () => void; delay: number }>();
    const cleared: number[] = [];
    let nextTimerId = 1;
    install(t);
    (globalThis.window as unknown as {
      setTimeout: (run: () => void, delay: number) => number;
      clearTimeout: (id: number) => void;
    }).setTimeout = (run, delay) => {
      const id = nextTimerId++;
      scheduled.set(id, { run, delay });
      return id;
    };
    (globalThis.window as unknown as { clearTimeout: (id: number) => void }).clearTimeout = id => {
      cleared.push(id);
      scheduled.delete(id);
    };
    const baseFetch = globalThis.fetch;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (url: string, init?: { body?: string }) => {
        if (String(url) === '/api/auth/customer/otp/request') {
          requests.push(String(url));
          return Response.json({ ok: true }, { status: 202 });
        }
        return baseFetch(url, init);
      },
    });
    const { authPage } = await import('../client/pages/account.ts');
    const disposers: Array<() => void> = [];
    const page = show(authPage(pageContext({
      config: store, locale, key: 'auth',
      capabilities: { account: { paymentMethods: false, invoices: false, consentHistory: false, privacyDsar: false, deliveryAlignment: false, subscriptions: false }, auth: { customerOtp: true, operatorOtp: false, socialProviders: [] } },
      onDispose: run => { disposers.push(run); },
    })));
    const requestForm = page.all().find(node => node.tagName === 'FORM' && node.hasAttribute('data-otp-request-form'))!;
    const sendButton = requestForm.all().find(node => node.tagName === 'BUTTON')!;
    const emailInput = requestForm.all().find(node => node.tagName === 'INPUT' && node.name === 'email')!;
    const sendLabel = pl ? 'Wyślij 6-cyfrowy kod logowania' : 'Send 6-digit sign-in code';
    const retryPrefix = pl ? 'Ponowne wysłanie za' : 'Send a new code in';
    emailInput.value = 'buyer@example.test';
    requestForm.fire('submit');
    await settle();

    assert.equal(requests.length, 1);
    assert.equal(sendButton.disabled, true);
    assert.equal(sendButton.textContent, `${retryPrefix} 60s`);

    const advanceSeconds = (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        const entry = scheduled.entries().next().value as [number, { run: () => void; delay: number }] | undefined;
        assert.ok(entry, `expected cooldown timer at tick ${i + 1}`);
        const [id, timer] = entry;
        assert.equal(timer.delay, 1000);
        scheduled.delete(id);
        timer.run();
      }
    };

    // After 30 seconds the request button must remain disabled to match the 60-second backend cooldown.
    advanceSeconds(30);
    assert.equal(sendButton.disabled, true);
    assert.equal(sendButton.textContent, `${retryPrefix} 30s`);
    requestForm.fire('submit');
    await settle();
    assert.equal(requests.length, 1);

    // At 59 seconds the request button is still disabled with 1s remaining.
    advanceSeconds(29);
    assert.equal(sendButton.disabled, true);
    assert.equal(sendButton.textContent, `${retryPrefix} 1s`);
    requestForm.fire('submit');
    await settle();
    assert.equal(requests.length, 1);

    // Once all 60 seconds elapse, requesting a new code re-enables and restarts a 60s cooldown.
    advanceSeconds(1);
    assert.equal(sendButton.disabled, false);
    assert.equal(sendButton.textContent, sendLabel);
    assert.equal(scheduled.size, 0);

    requestForm.fire('submit');
    await settle();
    assert.equal(requests.length, 2);
    assert.equal(sendButton.disabled, true);
    assert.equal(sendButton.textContent, `${retryPrefix} 60s`);
    const activeTimerId = scheduled.keys().next().value as number;
    for (const dispose of disposers) dispose();
    assert.ok(cleared.includes(activeTimerId), 'disposing authPage clears the pending cooldown timer');
  }

  // The owned-client React auth template keeps the same 60-second retry cooldown.
  const ownedAuthSource = readFileSync(new URL('../templates/owned-client/unit/src/auth.tsx', import.meta.url), 'utf8');
  assert.match(ownedAuthSource, /\bsetCooldown\(60\)/u);
  assert.doesNotMatch(ownedAuthSource, /\bsetCooldown\(30\)/u);
});
