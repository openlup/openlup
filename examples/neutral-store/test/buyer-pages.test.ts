import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { copy } from '../owned/copy.ts';
import { fragments } from '../owned/fragments.ts';
import { assertConfig } from '../shared/config.ts';
import type { Locale } from '../shared/locales.ts';

type Listener = (event: { preventDefault(): void; target: unknown }) => void;
/** A document small enough to read: it keeps text, attributes, controls and listeners of what the pages build. */
class FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  children: FakeNode[] = [];
  text = ''; className = ''; value = ''; disabled = false; hidden = false; checked = false; tabIndex = 0; title = ''; isConnected = true;
  readonly listeners = new Map<string, Listener[]>();
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(' '); }
  set textContent(value: string) { this.children = []; this.text = value; }
  get valueAsNumber() { return Number(this.value); }
  get parentElement() { return null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); if (name === 'value') this.value = value; }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  toggleAttribute() {}
  appendChild(child: FakeNode) { this.children.push(child); return child; }
  append(...nodes: Array<FakeNode | string>) { for (const node of nodes) this.children.push(typeof node === 'string' ? textNode(node) : node); }
  replaceChildren(...nodes: Array<FakeNode | string>) { this.children = []; this.text = ''; this.append(...nodes); }
  insertBefore(child: FakeNode) { this.children.push(child); return child; }
  addEventListener(type: string, run: Listener) { this.listeners.set(type, [...this.listeners.get(type) ?? [], run]); }
  removeEventListener() {}
  fire(type: string) { for (const run of this.listeners.get(type) ?? []) run({ preventDefault() {}, target: this }); }
  reportValidity() { return true; }
  setCustomValidity() {}
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  before() {} remove() {} replaceWith() {} focus() {} scrollIntoView() {} click() {}
  all(): FakeNode[] { return [this, ...this.children.flatMap(child => child.all())]; }
}
const textNode = (text: string) => Object.assign(new FakeNode('#text'), { text });

const orderRef = '00000000-0000-4000-8000-0000000000a1', documentRef = '00000000-0000-4000-8000-0000000000a2';
const addressId = '00000000-0000-4000-8000-0000000000a3', profileId = '00000000-0000-4000-8000-0000000000a4';
const subscriptionId = '00000000-0000-4000-8000-0000000000a5', attemptRef = '00000000-0000-4000-8000-0000000000a6';
const store = Object.values(configurations)[0]!;
const currency = store.market.currency, total = { amountMinor: 12345, currency };
const answers: Record<string, unknown> = {
  'account.read': { profile: { clientId: 'client-1', email: 'buyer@example.test', firstName: 'Ada', lastName: 'Buyer', phone: null, lifecycleStage: 'customer' },
    accountEvents: [], subscriptionControl: null, renewal: { subscriptions: [{ subscriptionId, status: 'paused', nextCycleAt: null, editCutoffAt: null,
      blocker: null, action: { blockedReason: 'payment_blocked', failureCause: 'method_dead' }, payment: { healthState: 'blocked' },
      pause: { pausePreset: '1_month', pauseStartedAt: '2030-01-01T12:00:00Z', pauseEndsAt: '2030-02-01T12:00:00Z' },
      winback: { status: 'refused', refusal: 'consent_missing' } }] } },
  'account.orders': { orders: [{ orderId: orderRef, status: 'paid', total, createdAt: '2030-01-02T12:00:00Z', recoverableCheckout: false }] },
  'account.addresses': { addresses: [{ addressId, kind: 'shipping', label: 'Home', recipientName: 'Ada Buyer', line1: 'Example Street 1',
    postalCode: '00-001', city: 'Exampletown', country: 'PL', isDefault: false, createdAt: '2030-01-01T12:00:00Z', updatedAt: '2030-01-01T12:00:00Z' }] },
  'account.billing': { ordererProfiles: [{ profileId, fullName: 'Ada Buyer', email: 'buyer@example.test', companyIdentitySource: 'registry_x' }] },
  'account.paymentPreference': { preferences: [{ scope: 'any', methodKind: 'demo-card', lastSelectedAt: '2030-01-01T12:00:00Z' }] },
  'account.deliveryPreference': { preferences: [] },
  'account.consent': { marketingNewsletter: { state: 'unknown' } },
  'account.invoice': { kind: 'found', accountRef: 'account-1', orderId: orderRef,
    documents: [{ documentRef, invoiceRef: 'INV-1', parentDocumentRef: null, role: 'original', status: 'issued', issuedAt: null, clearance: null,
      documentKind: null, artifact: 'invoice', providerDocumentNumber: null, totalGrossMinor: 12345, currency, emailState: 'pending',
      isCurrent: false, createdAt: '2030-01-02T12:00:00Z', downloadAvailable: true }],
    buyerSnapshot: { name: 'Ada Buyer', email: 'buyer@example.test', taxId: null, companyName: null, source: 'legacy_x',
      addressSource: 'legacy_y', ordererProfileId: null, billingAddressId: null, legacyFallback: true, address: { line1: 'Example Street 1', postalCode: '00-001', city: 'Exampletown', country: 'PL' } } },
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

function install(t: TestContext) {
  const remembered = new Map([[`neutral-store:purchase:v2:${store.id}`, JSON.stringify({ orderRef })]]);
  const listeners = { addEventListener() {}, removeEventListener() {} };
  const globals: Record<string, unknown> = {
    Node: FakeNode,
    document: { createElement: (tag: string) => new FakeNode(tag), createTextNode: textNode, querySelector: () => null, activeElement: null,
      visibilityState: 'visible', body: new FakeNode('body'), ...listeners },
    window: { setTimeout: () => 0, clearTimeout() {}, dispatchEvent() {}, ...listeners },
    location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' }, history: { replaceState() {} },
    sessionStorage: { getItem: (key: string) => remembered.get(key) ?? null, setItem() {}, removeItem() {} },
    fetch: async (url: string) => {
      const value = answers[decodeURIComponent(String(url)).split('/').at(-1)!];
      return Response.json(value ? { ok: true, value } : { ok: false, code: 'starter_example_refused', issues: [{ path: 'email', code: 'raw_issue_code' }] });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
}

/** Every buyer page, drawn, with each of its forms sent and each read button pressed. Text by page name. */
async function shown(locale: Locale, demoDiagnostics?: boolean) {
  const pages = { ...await import('../client/pages/account.ts'), ...await import('../client/pages/destinations.ts'),
    ...await import('../client/pages/participation.ts'), ...await import('../client/pages/checkout.ts') };
  const config = { ...structuredClone(store), ...(demoDiagnostics === undefined ? {} : { demoDiagnostics }) };
  assertConfig(config);
  const text: Record<string, string> = {}, disposers: Array<() => void> = [];
  const nodes: Record<string, FakeNode> = {};
  const context = (key: string, query = '') => ({ config, locale, route: { key, locale }, query: new URLSearchParams(query), fragments,
    catalogueProducts: config.offer.products, t: (name: keyof typeof copy[Locale]) => copy[locale][name], money: (minor: number) => String(minor / 100),
    getCart: () => ({ schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] }),
    setCart() {}, navigate() {}, onDispose: (run: () => void) => { disposers.push(run); } }) as never;
  const builds: Array<[string, () => unknown]> = [
    ['account', () => pages.accountPage(context('account'))],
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
    const page = build() as FakeNode;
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
      for (const internal of [addressId, profileId, attemptRef, 'client-1', 'account-1', 'case-1', 'review-1', 'permission-1',
        'demo-card', 'legacy_x', 'method_dead', 'consent_missing', '1_month'])
        assert.ok(!value.includes(internal), `${page}: ${internal}`);
      assert.equal(nodes[page]!.all().filter(node => node.className === 'refused-action').length, 0, `${page}: inert buttons`);
    }
    const amount = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(123.45).replace(/\s/gu, ' ');
    const plain = (page: string) => text[page]!.replace(/[^\S\n]/gu, ' ');
    // What the answer means stays on the page, in the buyer's language.
    const pl = (locale as string) === 'pl';
    assert.ok(plain('account').includes(amount), 'the order total is formatted');
    assert.ok(plain('account').includes(pl ? 'Opłacone' : 'Paid'));
    assert.match(plain('account'), pl ? /Wstrzymana do 1 lutego 2030/u : /Paused until (?:February 1, 2030|1 February 2030)/u);
    assert.ok(plain('preferences').includes('Example Street 1') && plain('preferences').includes('Exampletown'));
    assert.ok(plain('preferences').includes(copy[locale].preferenceCard), 'the saved method has its label');
    assert.ok(plain('preferences').includes(pl ? 'Nic jeszcze nie zapisano.' : 'Nothing is saved yet.'));
    assert.ok(plain('invoices').includes(`INV-1 · ${pl ? 'Wystawiona' : 'Issued'}`));
    assert.ok(plain('invoices').includes('Example Street 1, 00-001 Exampletown, PL'));
    assert.ok(plain('completion').split('\n').includes(orderRef), 'the buyer keeps the order reference');
    assert.ok(nodes.completion!.all().some(node => node.getAttribute('data-payment-attempt') === attemptRef));
    assert.ok(plain('returns').includes(documentRef), 'the page asks the buyer to keep the return reference');
    assert.match(plain('auth'), pl ? /wysłaliśmy na niego link/u : /we sent a sign-in link/u);
    assert.match(plain('review'), pl ? /Dziękujemy za opinię/u : /Thank you for your review/u);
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
  assert.ok(text.preferences!.includes('demo-card'));
});

test('demo diagnostics are off unless the store configuration says true, and accept only a boolean', () => {
  assert.equal(store.demoDiagnostics, undefined);
  for (const demoDiagnostics of [true, false]) assert.doesNotThrow(() => assertConfig({ ...structuredClone(store), demoDiagnostics }));
  for (const demoDiagnostics of ['true', 1, null])
    assert.throws(() => assertConfig({ ...structuredClone(store), demoDiagnostics } as never), /starter_configuration_invalid/u);
});
