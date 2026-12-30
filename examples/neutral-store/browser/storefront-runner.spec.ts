// Both tiers drive the declared pages and run the catalogue's controls. The database tier retains one worker and
// resets its attempt quota. The fixture tier uses an independent scripted session for each clean and control run.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env, stderr } from 'node:process';
import pg from 'pg';
import { test, expect, type Frame, type APIRequestContext, type Page, type Request, type Response } from '@playwright/test';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { createPostgresOperatorIdentityStore } from '@openlup/platform/identity';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createPageHandle, readPostgresStorefrontPurchase, readPostgresStorefrontRenewal, runStorefrontScenario, storefrontScenarios, type StorefrontObserver } from '@openlup/platform/storefront/testing';
import { ACQUISITION_TERMS_CAPABILITY, commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { installExternalGateImportGuard } from './external-gate-guard.ts';
import {
  assertRunnerIsolates, checkoutProofFile, createStarterLateAnswer, createStarterOutcomeDriver, expectedStorefrontResult, formatStorefrontProofSummary, judgeStorefrontVerdict, proofFileWithState,
  explainNotRun, failedStorefrontVerdict, fixtureOutcomes, fixtureRecheck, fixtureScenarioSession, loadProofConfigurations, openStorefrontObserver, positiveStorefrontVerdict, proofOwnsCheckout, readStorefrontProof, recordStorefrontRun, scenarioCommand, shippedStorefrontProof, needsPurchaseProbe, postgresProofOutcomes, declaredProofConfigs, storefrontConfigDigest, storefrontProofWidths,
  starterStorefrontCommands, starterStorefrontKeyHeader, startFixtureHost, storefrontBuildIdentity, storefrontRunnerOptions, storefrontTestTimeoutMs, summaryClientDigest, writeStorefrontVerdict,
  storeScenario, unsoldModeCart, type CheckoutCreate, type StorefrontProof,
} from './storefront-proof-kit.ts';
import { sellsMode } from '../shared/subscription-offer.ts';
import { buildRoscaDisclosure, type RoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { matchesClientPrefix, ownedAssetPrefix } from '../client-unit.mjs';
import { fixtureScenarioAddress, fixtureStateList } from '../host/fixture-states.ts';
import { clientBuildHeader } from '../host/client-builds.ts';
import type { StoreConfig } from '../shared/config.ts';
import { checkoutScopeHeader, purchaseRecordKey, routes, sandboxOutcomeAttribute } from '../shared/route-table.ts';
import { actionPath } from '../shared/action-path.ts';
import type { ManagedOperation } from '../shared/api.ts';
import {
  assertFocusVisibleRing, assertHeadingFocusedWithoutRing, assertOrderTotalPresented, assertQuoteTermsPresented,
  assertServedScaffoldStyle, assertViewportReflow, tabToLocator,
} from './scaffold-buyer-ui.ts';

interface Material { id: string; baseURL: string; ownerUrl: string; state: string; runtimeUrl?: string }
const root = process.cwd();
const externalTarget = env.OPENLUP_STOREFRONT_TARGET_URL;
installExternalGateImportGuard(root, Boolean(externalTarget));

/**
 * Widths name the tests before any proof file is judged. A file that cannot be read here still names the shipped
 * widths; beforeAll then reads it with the kit and fails the suite with the four-part refusal.
 */
function declaredWidths(): readonly number[] {
  try {
    const widths: unknown = JSON.parse(readFileSync('owned/storefront-proof.json', 'utf8')).widths;
    if (Array.isArray(widths) && widths.length > 0 && widths.every(width => Number.isSafeInteger(width) && width > 0)) return widths;
  } catch { /* beforeAll refuses it with its four parts. */ }
  return shippedStorefrontProof.widths;
}

let proof: StorefrontProof;
let configurations: Record<string, StoreConfig>;
let identity: Awaited<ReturnType<typeof storefrontBuildIdentity>>;
let material: Material;
let observer: { observer: StorefrontObserver; close(): Promise<void> } | undefined;

/** A kit refusal carries its four parts as fields; the suite fails with all of them. */
function withFourParts(error: unknown): unknown {
  const { code, observed, causeText, fix, recheck } = (error ?? {}) as Record<string, unknown>;
  return typeof observed === 'string' ? new Error(`${String(code)}: observed ${observed} cause ${String(causeText)} fix ${String(fix)} recheck ${String(recheck)}`) : error;
}

test.beforeAll(async ({ baseURL, browser }, info) => {
  const fixture = info.project.metadata.dataMode === 'fixture';
  const tier = fixture ? 'fixture_preview' : 'postgres_sandbox';
  try {
    configurations = await loadProofConfigurations(root, externalTarget);
    const declared = await readStorefrontProof(root, tier, undefined, externalTarget);
    const profile = fixture ? info.project.metadata.configuration : info.project.name;
    proof = typeof profile === 'string' && declared.proofFile.configurations.includes(profile)
      ? { ...declared, configuration: profile } : declared;
  } catch (error) { throw withFourParts(error); }
  if (!fixture && info.project.name !== proof.configuration) return;
  identity = await storefrontBuildIdentity(root, proof, fixture ? undefined : env.OPENLUP_STOREFRONT_PROOF_STATIC_ROOT || undefined, tier);
  const probe = await browser.newPage();
  try { assertRunnerIsolates(createPageHandle(probe), identity.harness.runnerVersion); } catch (error) { throw withFourParts(error); } finally { await probe.close(); }
  if (fixture) return;
  if (externalTarget) {
    const ownerUrlFile = env.OPENLUP_STOREFRONT_OWNER_URL_FILE;
    const ownerUrl = ownerUrlFile ? (await readFile(ownerUrlFile, 'utf8')).trim() : '';
    if (!ownerUrl) throw new Error('starter_care_browser_fixture_required');
    material = { id: proof.configuration, baseURL: externalTarget, ownerUrl, state: root };
  } else {
    const entries: (Omit<Material, 'ownerUrl'> & { ownerUrl?: string; ownerUrlFile?: string })[] = JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
    const found = entries.find(row => row.id === proof.configuration);
    const ownerUrl = found?.ownerUrlFile ? (await readFile(found.ownerUrlFile, 'utf8')).trim() : found?.ownerUrl;
    if (!found || found.baseURL !== baseURL || !ownerUrl) throw new Error('starter_care_browser_fixture_required');
    material = { ...found, ownerUrl };
  }
  // No scenario depends on the quota that earlier specs left in this installation.
  const owner = new pg.Client({ connectionString: material.ownerUrl });
  await owner.connect();
  try { await owner.query('TRUNCATE public.commerce_checkout_attempt_ledger'); } finally { await owner.end(); }
  observer = await openStorefrontObserver(material.ownerUrl);
});
test.afterAll(async () => { await observer?.close(); observer = undefined; });

const fixtureProject = env.OPENLUP_STOREFRONT_FIXTURE_PROJECT === '1';
if (!fixtureProject && !externalTarget) test('storefront proof preserves native intake and operator authority', async ({ request }, info) => {
  const { expectNativeBindings } = await import('./native-intake-contract.ts');
  const { acquisitionAddresses } = await import('../owned/acquisition-addresses.ts');
  const { storeMode } = await import('../shared/config.ts');
  test.skip(info.project.name !== proof.configuration, `the storefront proof runs only in ${proof.configuration}`);
  const post = async (operation: ManagedOperation, data: Record<string, unknown> = {}, key = randomUUID()) => {
    const response = await request.post(new URL(actionPath(operation), material.baseURL).href, { data,
      headers: { Origin: material.baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': key } });
    return { status: response.status(), body: await response.json() };
  };
  expectNativeBindings((await post('application.status')).body.value.bindings);
  const config = configurations[proof.configuration]!;
  const intake = { consent: true, email: `tester-${randomUUID()}@example.test`,
    addressChoiceId: acquisitionAddresses[0]!.id, locale: config.market.defaultLocale };
  const partner = { company: 'Fictional Studio', country: 'ZZ', firstName: 'Alex', lastName: 'Example',
    email: `partner-${randomUUID()}@example.test` };
  for (const [operation, input] of [['acquisition.submit', { ...intake, consent: false }],
    ['partners.submit', { ...partner, phone: false }]] as const) {
    expect((await post(operation, input)).body).toMatchObject({ ok: false, code: 'starter_input_invalid' });
  }
  // A test store has no address list, so its acquisition form is closed.
  expect((await post('acquisition.submit', intake)).body).toMatchObject(storeMode(config).mode === 'test_store'
    ? { ok: false } : { ok: true, value: { caseRef: expect.any(String) } });
  expect((await post('operator.partners', { operatorRef: randomUUID() })).body).toEqual({ ok: false, code: 'operator_required' });
  expect((await post('review.read', { grant: '' })).body).toEqual({ ok: false, code: 'access_grant_unavailable' });
  expect((await post('review.submit', { grant: 'invalid', rating: 5 })).body).toEqual({ ok: false, code: 'order_review_invalid' });
  expect((await post('research.submit', { caseRef: randomUUID() })).body).toEqual({ ok: false, code: 'host_binding_required' });
  expect((await post('unsubscribe.apply', { token: 'example' })).body).toEqual({ ok: false, code: 'host_binding_required' });
  const key = randomUUID();
  const submission = await post('partners.submit', partner, key);
  expect(submission.status).toBe(200);
  expect(submission.body).toEqual({ ok: true, value: { caseRef: expect.any(String) } });
  expect((await post('partners.submit', partner, key)).body).toEqual({ ...submission.body, replayed: true });

  const owner = new pg.Client({ connectionString: material.ownerUrl });
  await owner.connect();
  let email: string;
  try {
    const root = (await owner.query(`SELECT p.email FROM public.platform_human_principals p
      JOIN public.platform_human_memberships m USING(principal_id) WHERE m.role='admin' AND m.membership_state='active' LIMIT 1`)).rows[0];
    email = root?.email ?? `intake-admin-${randomUUID()}@example.test`;
    if (!root) {
      const identity = createPostgresOperatorIdentityStore({ connectionString: material.ownerUrl });
      try { await identity.bootstrapFirstAdministrator({ email }); } finally { await identity.close(); }
    }
  } finally { await owner.end(); }
  const capture = resolve(material.state, '.context/captured-messages/identity.jsonl');
  const tokens = async () => (await readFile(capture, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { email?: string; token?: string }).filter(row => row.email === email).map(row => row.token);
  const previous = await tokens();
  expect((await post('auth.operator', { token: null, email })).body).toMatchObject({ ok: false, code: 'starter_input_invalid' });
  expect((await tokens()).length).toBe(previous.length);
  expect((await post('auth.operator', { email })).body).toEqual({ ok: true, value: { accepted: true } });
  let token: string | undefined;
  await expect.poll(async () => {
    token = (await tokens()).find(candidate => candidate && !previous.includes(candidate));
    return token !== undefined;
  }).toBe(true);
  expect((await post('auth.operator', { token })).status).toBe(200);
  const cases = (await post('operator.partners')).body;
  expect(cases.ok).toBe(true);
  const saved = cases.value.cases.find((entry: { caseRef: string }) => entry.caseRef === submission.body.value.caseRef);
  expect(saved).toBeDefined();
  const status = (await post('operator.partnerTransition', {
    id: submission.body.value.caseRef, expectedVersion: saved.version, status: 'contacted',
  })).body;
  expect(status).toMatchObject({ ok: true, value: { caseRef: submission.body.value.caseRef,
    status: 'contacted', version: saved.version + 1 } });
  expect((await post('operator.catalogDrafts')).body).toMatchObject({ ok: true, value: { outcome: 'listed', page: { items: expect.any(Array) } } });
  expect((await post('ingest.submit', { reference: randomUUID() })).body).toEqual({ ok: false, code: 'host_binding_required' });
});

for (const mode of fixtureProject || externalTarget ? [] : ['one_time', 'subscription'] as const) {
  test(`storefront proof price parity ${mode}`, async ({ baseURL, playwright }, info) => {
    test.skip(info.project.name !== proof.configuration, `the storefront proof runs only in ${proof.configuration}`);
    const config = configurations[proof.configuration]!;
    if (!sellsMode(config, mode)) {
      // Both hosts refuse the mode that the store does not sell, for the same reason.
      const host = await startFixtureHost(root, config.id);
      const [fixture, native] = [await playwright.request.newContext(), await playwright.request.newContext()];
      try {
        const browse = fixtureStateList().find(state => state.id === 'browse.default')!;
        expect((await fixture.get(host.origin + browse.address, { maxRedirects: 0 })).status()).toBe(303);
        const cart = unsoldModeCart(config, mode);
        const refuse = async (client: APIRequestContext, origin: string) => (await client.post(origin + actionPath('offer.validate'), {
          data: { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
        })).json();
        const refused = await refuse(native, baseURL!);
        expect(refused).toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
        expect(await refuse(fixture, host.origin)).toEqual(refused);
      } finally { await Promise.all([fixture.dispose(), native.dispose(), host.close()]); }
      return;
    }
    test.skip(config.purchase.taxBasis === 'tax_exclusive', 'needs_provider: exclusive fixture tax is fictional and has no native destination-tax parity');
    const entry = proof.proofFile.routes?.selectionEntry?.[mode];
    expect(entry, `Set routes.selectionEntry.${mode} in the store proof file`).toBeDefined();
    const parsed = (await import('../shared/selection-entry.ts'))
      .parseSelectionEntry(config, new URL(entry!, baseURL).searchParams);
    expect(parsed.kind === 'read' && parsed.candidate.mode, `The ${mode} selection entry must select ${mode} lines`).toBe(mode);
    if (parsed.kind !== 'read') return;
    const cart = parsed.candidate;
    const host = await startFixtureHost(root, config.id);
    const fixture = await playwright.request.newContext();
    const native = await playwright.request.newContext();
    try {
      const browse = fixtureStateList().find(state => state.id === 'browse.default');
      if (!browse) throw new Error('fixture browse state missing');
      const session = await fixture.get(host.origin + browse.address, { maxRedirects: 0 });
      expect(session.status()).toBe(303);
      const input = { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
      const quote = async (client: APIRequestContext, origin: string) => {
        const response = await client.post(origin + actionPath('offer.validate'), {
          data: input, headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
        });
        expect(response.status(), `${mode} quote for ${cart.lines.map(({ sku }) => sku).join(', ')}`).toBe(200);
        const answer = await response.json();
        expect(answer.ok).toBe(true);
        const { managedOperations } = await import('../shared/operation-types.ts');
        const parsed = managedOperations['offer.validate'].wire.options[0].parse(answer.value, { jitless: true });
        return { parsed, originalQuote: answer.value.quote as unknown };
      };
      const [fixtureAnswer, nativeAnswer] = await Promise.all([quote(fixture, host.origin), quote(native, baseURL!)]);
      const fixtureView = fixtureAnswer.parsed;
      const nativeView = nativeAnswer.parsed;
      expect(fixtureView.quote.contractVersion).toBe('commerce.v1');
      expect(nativeView.quote.contractVersion).toBe('commerce.v0');
      if (fixtureView.quote.contractVersion !== 'commerce.v1' || nativeView.quote.contractVersion !== 'commerce.v0') return;
      expect(fixtureView.quoteAcceptance).toBeNull();
      if (nativeView.acquisitionTerms) expect(nativeView.quoteAcceptance).toEqual(expect.any(String));
      else expect(nativeView.quoteAcceptance).toBeNull();
      const quoteV2 = commerceQuoteV2Schema.parse(fixtureAnswer.originalQuote);
      const snapshot = nativeView.quote.quote;
      expect(snapshot.lines).toHaveLength(cart.lines.length);
      expect(nativeView.lines).toHaveLength(cart.lines.length);
      expect(fixtureView.lines).toHaveLength(cart.lines.length);
      for (const { sku, quantity } of cart.lines) {
        const nativeLine = nativeView.lines.find(line => line.sku === sku);
        const fixtureLine = fixtureView.lines.find(line => line.sku === sku);
        expect(nativeLine?.quantity).toBe(quantity);
        expect(fixtureLine).toStrictEqual(nativeLine);
        expect(quoteV2.lines.find(line => line.sku === sku)).toMatchObject({
          quantity, unitBasisMinor: nativeLine!.unitMinor, preDiscountMinor: nativeLine!.lineMinor,
        });
      }
      for (const amount of ['subtotalMinor', 'discountMinor', 'modeDiscountMinor', 'shippingMinor', 'totalMinor', 'currency'] as const) {
        expect(fixtureView[amount], `${mode}: ${amount}`).toBe(nativeView[amount]);
      }
      expect(fixtureView.taxMinor, `${mode}: included VAT`).toBe(snapshot.taxTotal.amountMinor);
      expect(fixtureView.expectedTotal).toStrictEqual(nativeView.expectedTotal);
      expect({ amountMinor: quoteV2.payableMinor, currency: quoteV2.currency }).toStrictEqual(snapshot.totalGross);
    } finally {
      await Promise.all([fixture.dispose(), native.dispose(), host.close()]);
    }
  });
}

if (!fixtureProject && !externalTarget) test('storefront proof replays a historical checkout without a reviewed total', async ({ request, baseURL }, info) => {
  test.skip(info.project.name !== proof.configuration, `the storefront proof runs only in ${proof.configuration}`);
  const config = configurations[proof.configuration]!;
  const mode = sellsMode(config, 'one_time') ? 'one_time' : 'subscription';
  const entry = proof.proofFile.routes?.selectionEntry?.[mode];
  expect(entry).toBeDefined();
  const selection = (await import('../shared/selection-entry.ts'))
    .parseSelectionEntry(config, new URL(entry!, baseURL).searchParams);
  if (selection.kind !== 'read' || selection.candidate.mode !== mode) throw new Error(`invalid ${mode} proof selection`);
  const region = proofFileWithState(proof.proofFile, config).buyer?.address_region;
  const input = {
    cart: selection.candidate, locale: config.market.defaultLocale, configuration: config.id,
    firstName: 'Example', lastName: 'Buyer', email: `legacy-${randomUUID()}@example.test`,
    country: config.market.country, line1: '1 Example Lane',
    city: 'Example', postalCode: config.market.country === 'US' ? '10001' : '00-001', phone: '123456789', termsRevision: config.legal.revision,
    ...(region === undefined ? {} : { subdivisionCode: region }),
    ...(mode === 'subscription' ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
  };
  const post = async (operation: ManagedOperation, data: unknown, key: string = randomUUID()) => {
    const response = await request.post(baseURL! + actionPath(operation), {
      data, headers: { origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': key },
    });
    return { status: response.status(), answer: await response.json() };
  };
  const quote = await post('offer.validate', input);
  expect(quote.status).toBe(200);
  const expectedTotal = quote.answer.value.expectedTotal as { amountMinor: number; currency: string };
  // A subscription always carried its disclosure and its signed offer. Only the reviewed total came later.
  const { quoteAcceptance } = quote.answer.value;
  const { disclosureVersion, renderedDisclosure } = mode === 'one_time' ? {} as Partial<RoscaDisclosure>
    : quote.answer.value.renewalNotice as RoscaDisclosure | undefined ?? buildRoscaDisclosure({ quote: quote.answer.value,
      locale: config.market.defaultLocale, legalRevision: config.legal.revision, money: String,
      cancelPath: `${routes.account[config.market.defaultLocale]}#subscriptions` });
  const historical = { ...input, termsAccepted: true, ...(mode === 'subscription' ? { disclosureVersion, renderedDisclosure } : {}) };
  const accepted = mode === 'subscription' && quoteAcceptance ? { quoteAcceptance } : {};
  for (const [body, code] of [[historical, 'starter_expected_total_required'],
    [{ ...historical, expectedTotal: null }, 'starter_expected_total_required'],
    [{ ...historical, expectedTotal: { ...expectedTotal, amountMinor: expectedTotal.amountMinor + 1 } },
      // A signed offer carries its own total, so the host refuses the changed one while it checks the signature.
      quoteAcceptance && !String(quoteAcceptance).startsWith('us-order-v1.') ? 'starter_quote_refresh_required' : 'starter_quote_price_changed']] as const) {
    expect(await post('checkout.create', { ...body, ...accepted })).toEqual({ status: 409, answer: { ok: false, code } });
  }
  const key = randomUUID();
  const submitted = { ...historical, expectedTotal };
  const created = await post('checkout.create', { ...submitted, ...accepted }, key);
  expect(created.status).toBe(200);
  const { orderRef, token } = created.answer.value;
  const owner = new pg.Client({ connectionString: material.ownerUrl });
  await owner.connect();
  try {
    const readStamp = await owner.query<{ stamp: Record<string, unknown> }>(
      "SELECT metadata->'catalogAdmissionSubmit' AS stamp FROM public.commerce_orders WHERE id=$1", [orderRef]);
    const { submitDigest, legacyReviewEvidence: _reviewEvidence, ...scope } = readStamp.rows[0]!.stamp;
    expect(typeof submitDigest).toBe('string');
    const digest = (body: unknown) => createHash('sha256')
      .update(canonicalCatalogDraftJson(['catalog.checkout-submit.v1', scope, body])).digest('hex');
    expect(digest(submitted), 'the historical witness reproduces the scope of the modern stamp').toBe(submitDigest);
    // Seed the historical stamp as the owner of this disposable database. Restore the
    // immutable-header constraint in the same transaction, before the runtime replays it.
    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE public.commerce_orders DISABLE TRIGGER trg_commerce_orders_line_sum');
      expect((await owner.query(`UPDATE public.commerce_orders SET metadata=jsonb_set(metadata,
        '{catalogAdmissionSubmit,submitDigest}', to_jsonb($2::text)) WHERE id=$1`, [orderRef, digest(historical)])).rowCount).toBe(1);
      await owner.query('ALTER TABLE public.commerce_orders ENABLE TRIGGER trg_commerce_orders_line_sum');
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
    const effects = () => observer!.observer.ledger(input.email);
    const before = await effects();
    expect(before.orders).toBe(1);
    expect(before.holds).toBe(1);
    const replay = await post('checkout.create', { ...historical, ...accepted }, key);
    expect(replay.status).toBe(200);
    expect(replay.answer).toMatchObject({ ok: true, replayed: true, value: { orderRef, total: expectedTotal } });
    expect(await post('checkout.create', { ...submitted, ...accepted }, key))
      .toEqual({ status: 409, answer: { ok: false, code: 'starter_checkout_changed' } });
    expect((await post('checkout.read', { orderRef, token })).answer)
      .toMatchObject({ ok: true, value: { orderRef, total: expectedTotal } });
    expect(await effects()).toEqual(before);
  } finally { await owner.end(); }
});

/**
 * A harness check of the late answer against this database, before its first settle: inside a transaction that is
 * rolled back, the subject also owns an order without a settlement intent, and the late answer refuses before any request.
 */
async function lateAnswerRefusesAnotherOrder(subject: string, credential: () => Promise<unknown>): Promise<void> {
  const client = new pg.Client({ connectionString: material.ownerUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    const other = await client.query('INSERT INTO public.commerce_orders (client_id) SELECT c.id FROM public.clients c WHERE lower(c.email) = lower($1::text) RETURNING id', [subject]);
    expect(other.rowCount, 'one other order for the subject').toBe(1);
    const posts: string[] = [];
    const lateAnswer = createStarterLateAnswer({
      request: { async post(url) { posts.push(url); throw new Error('starter_storefront_late_answer_request_unexpected'); } },
      baseURL: material.baseURL, ownerUrl: material.ownerUrl, credential,
      query: async (text, values) => ({ rows: (await client.query(text, [...values])).rows as Record<string, unknown>[] }),
    });
    const refused = await lateAnswer(subject).then(() => null, (error: unknown) => error as Record<string, unknown>);
    expect(refused?.code, 'the late answer refuses a subject that owns another order').toBe('starter_storefront_late_answer_subject');
    expect(posts).toEqual([]);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

type PurchaseEvidence = NonNullable<import('@openlup/platform/lifecycle').StorefrontVerdict['purchaseEvidence']>;
type ObservedQuote = import('../shared/offer.ts').OfferQuote & {
  renewalNotice?: { disclosureVersion: string; renderedDisclosure: string };
  quoteView?: { notAcceptableReason?: string | null };
};
const checkoutProof = env.OPENLUP_STOREFRONT_PURCHASE_EVIDENCE === '1' && !externalTarget && !fixtureProject;

// Only disposable database proofs may move a price or settle a sandbox intent.
// No application route or fixture outcome can select this driver.
function purchaseProbe(page: Page, scenario: string, runId: string) {
  const clean = `storefront-${runId}-clean@example.test`;
  const config = configurations[proof.configuration]!;
  const pool = new pg.Pool({ connectionString: material.ownerUrl, max: 2 });
  let latest: Promise<ObservedQuote | undefined> = Promise.resolve(undefined);
  let submitted: { expectedTotal?: { amountMinor: number; currency: string }; termsAccepted?: boolean;
    disclosureVersion?: string; renderedDisclosure?: string } | undefined;
  let observed: PurchaseEvidence | undefined;
  let reviewed: ObservedQuote['renewalNotice'] | undefined;
  let schedule: ObservedQuote['renewalSchedule'];
  let repair: (() => Promise<void>) | undefined;
  const restore: (() => Promise<void>)[] = [];
  const answered = (response: Response) => {
    if (new URL(response.url()).pathname === actionPath('offer.validate')) {
      latest = response.json().then(body => body.ok ? body.value : undefined).catch(() => undefined);
    }
  };
  const sent = (request: Request) => {
    if (new URL(request.url()).pathname !== actionPath('checkout.create')) return;
    const { expectedTotal, termsAccepted, disclosureVersion, renderedDisclosure } = request.postDataJSON();
    submitted = { expectedTotal, termsAccepted, disclosureVersion, renderedDisclosure };
  };
  page.on('response', answered);
  page.on('request', sent);
  async function quote() {
    const value = await latest;
    if (!value || value.mode !== 'subscription' || !value.cadenceDays) throw new Error('proof_subscription_quote_required');
    // A store that adds tax to its prices has no final terms before the address, so its cart carries no renewal notice.
    if (!value.renewalNotice && (scenario === 'paid_pending_activation' || value.quoteView?.notAcceptableReason !== 'tax_calculated_at_address'))
      throw new Error('proof_renewal_notice_required');
    const currency = value.currency;
    const displayed = page.locator('[data-openlup-value="payable_total"] dd:visible, .summary dl > div:last-child dd:visible').first();
    await expect(displayed).toBeVisible();
    const expected = new Intl.NumberFormat(config.market.defaultLocale, { style: 'currency', currency }).format(value.totalMinor / 100);
    await expect(displayed).toHaveText(expected);
    const selection = value.purchaseSelection;
    if (config.offer.purchaseSelectionVersion === 2 && !selection) throw new Error('proof_purchase_selection_required');
    if (selection) {
      expect(selection.lines).toEqual(value.lines.map(({ sku, quantity, lineKey, mode }) => ({ sku, quantity, lineKey, mode })));
      for (const line of selection.lines) {
        const row = page.locator(`[data-line-key="${line.lineKey}"]:visible`).first();
        await expect(row).toBeVisible();
        if (scenario === 'paid_pending_activation') {
          await expect(row).toHaveAttribute('data-purchase-mode', line.mode);
        } else {
          await expect(row.locator('select[data-line-mode]')).toHaveValue(line.mode);
          await expect(row.locator('input[type="number"]')).toHaveValue(String(line.quantity));
        }
      }
    }
    const evidence: PurchaseEvidence = {
      client: proofOwnsCheckout(proof) ? 'owned' : 'managed', purchaseMode: 'subscription',
      ...(selection ? { schemaVersion: 2 as const } : {}),
      lines: value.lines.map(({ sku, quantity, lineKey, mode }) => ({ sku, quantity, ...(lineKey && mode ? { lineKey, mode } : {}) })), cadenceDays: value.cadenceDays,
      currency, quotedMinor: value.totalMinor, displayedMinor: value.totalMinor, consentRequired: true,
    };
    return { evidence, notice: value.renewalNotice, schedule: value.renewalSchedule };
  }
  async function changePrice(before: PurchaseEvidence) {
    const { demoIdentifier } = await import('../host/editor-catalogue.ts');
    const { storeMarker } = await import('../host/demonstration-marker.ts');
    const entry = demoIdentifier(config, 'price', `${before.lines[0]!.sku}:one_time`);
    const changed = await pool.query(`UPDATE public.price_entries SET unit_price_minor=unit_price_minor+137
      WHERE id=$1 AND active AND mode='one_time' AND min_qty=1
      AND shobj_description((SELECT oid FROM pg_database WHERE datname=current_database()),'pg_database')=$2
      RETURNING unit_price_minor`, [entry, storeMarker(config)]);
    if (changed.rowCount !== 1) throw new Error('proof_demo_price_required');
    restore.push(async () => {
      const result = await pool.query('UPDATE public.price_entries SET unit_price_minor=unit_price_minor-137 WHERE id=$1 AND unit_price_minor=$2',
        [entry, changed.rows[0].unit_price_minor]);
      if (result.rowCount !== 1) throw new Error('proof_demo_price_restore_failed');
    });
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === actionPath('offer.validate'));
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openlup:quote-sync')));
    await refreshed;
    await expect(page.locator('[data-openlup-state="quote_price_changed"]')).toBeVisible();
  }
  async function pending(subject: string) {
    const { createPostgresSandboxPaymentSimulator } = await import('@openlup/platform/payments');
    const { createInitialPurchaseActivation, repairPaidActivation } = await import('../host/acquisition-predecessors.ts');
    const selected = await pool.query(`SELECT o.id, o.metadata->'quoteSnapshot' AS quote,
      i.id AS intent FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
      JOIN public.commerce_settlement_intents i ON i.order_id=o.id
      WHERE lower(c.email)=lower($1) AND i.channel_key='sandbox' AND o.status='pending_payment'`, [subject]);
    if (selected.rowCount !== 1) throw new Error('proof_unique_sandbox_order_required');
    const order = selected.rows[0];
    const activation = createInitialPurchaseActivation(pool);
    activation.assertCaptureAvailable(order.quote);
    const simulator = createPostgresSandboxPaymentSimulator(pool, config.purchase.sandbox);
    const key = randomUUID();
    const attempt = await simulator.beginAttempt({ settlementIntentId: order.intent, idempotencyKey: key,
      requestFingerprint: createHash('sha256').update(key).digest('hex'), at: new Date().toISOString() });
    const event = await simulator.recordObservation({ attemptId: attempt.id, idempotencyKey: `${key}:capture`,
      outcome: 'captured', occurredAt: attempt.dispatchedAt });
    const receipt = await simulator.ingress.receive({ rawBody: new TextEncoder().encode(JSON.stringify({
      settlementIntentId: order.intent, attemptId: attempt.id, observationId: event.id })), headers: {}, receivedAt: attempt.dispatchedAt });
    if (receipt.status !== 200) throw new Error('proof_capture_refused');
    if (subject === clean) {
      const input = submitted;
      const evidence = observed;
      const reference = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? 'null') as
        { orderRef: string; token: string } | null, purchaseRecordKey(proof.configuration));
      if (!reference || reference.orderRef !== order.id || !reference.token) throw new Error('proof_purchase_record_required');
      if (!input?.termsAccepted || !input.disclosureVersion || !input.renderedDisclosure || !evidence
        || reviewed?.disclosureVersion !== input.disclosureVersion || reviewed.renderedDisclosure !== input.renderedDisclosure
        || !input.expectedTotal || input.expectedTotal.currency !== evidence.currency) throw new Error('proof_consent_required');
      const plan = schedule;
      if (evidence.schemaVersion === 2 && !plan) throw new Error('proof_purchase_schedule_required');
      const expected = { currency: evidence.currency, cadenceDays: evidence.cadenceDays,
        ...(evidence.schemaVersion === 2 && plan ? { selection: { lines: evidence.lines, scheduleRevision: plan.revision } } : {}),
        disclosureVersion: input.disclosureVersion, renderedDisclosure: input.renderedDisclosure };
      const inspect = async () => {
        const db = await pool.connect();
        try { return await readPostgresStorefrontPurchase(db, subject, expected); } finally { db.release(); }
      };
      const before = await inspect();
      if (before.attached || before.acceptances || before.activations || before.captures !== 1) throw new Error('proof_pending_required');
      evidence.pendingCaptures = before.captures;
      evidence.submittedMinor = input.expectedTotal.amountMinor;
      repair = async () => {
        const result = await repairPaidActivation(pool, config, reference.orderRef);
        if (result?.renewalAttachment !== 'complete') throw new Error('proof_activation_repair_failed');
        const current = await page.request.post(new URL(actionPath('checkout.read'), material.baseURL).href, {
          data: { orderRef: reference.orderRef, token: reference.token },
          headers: { Origin: material.baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
        });
        const status = await current.json();
        if (!status.ok || status.value.orderRef !== order.id || status.value.status !== 'paid' || status.value.activationPending) {
          throw new Error('proof_activation_readback_required');
        }
        const final = await inspect();
        Object.assign(evidence, { completedCaptures: final.captures, activations: final.activations,
          acceptances: final.acceptances, termsMatch: final.attached && final.termsMatch,
          orderMinor: final.orderMinor, settledMinor: final.settledMinor });
        if (evidence.schemaVersion === 2) {
          expect(status.value.purchaseLines).toEqual(evidence.lines);
          if (plan && evidence.lines.some(line => line.mode === 'one_time')) {
            if (!result.subscriptionId || !material.runtimeUrl) throw new Error('proof_purchase_runtime_required');
            const { runScheduledRenewal } = await import('../host/scheduled-renewal.ts');
            evidence.renewals = [];
            for (const cycle of [2, 3] as const) {
              const { rows: [sub] } = await pool.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [result.subscriptionId]);
              const at = new Date(sub.next_cycle_at.getTime() + 1000).toISOString();
              const job = await runScheduledRenewal(material.runtimeUrl, config, { now: () => at, diagnostics: true });
              if (!job.diagnostics || !('updated' in job.diagnostics) || job.diagnostics.updated !== 1) throw new Error('proof_renewal_not_processed');
              const quotedMinor = cycle === 2 ? plan.nextTotalMinor : plan.regularTotalMinor;
              const db = await pool.connect();
              try {
                const settled = await readPostgresStorefrontRenewal(db, subject, evidence.currency, cycle);
                evidence.termsMatch = evidence.termsMatch === true && settled.settledMinor === quotedMinor && settled.cadenceDays === evidence.cadenceDays;
                evidence.renewals.push({ cycle, quotedMinor, ...settled });
              } finally { db.release(); }
            }
          }
        }
      };
    }
    await page.reload();
  }
  return {
    async beforeSubmit() {
      if (scenario !== 'paid_pending_activation' || observed) return;
      const { evidence, notice, schedule: confirmedSchedule } = await quote();
      if (!notice) throw new Error('proof_renewal_notice_required');
      const consent = page.locator('[data-openlup-field="terms_accepted"]');
      await expect(consent).toBeChecked();
      const disclosure = page.locator('[data-rosca-disclosure-text]');
      await expect(disclosure).toBeVisible();
      await expect(disclosure).toHaveText(notice.renderedDisclosure);
      reviewed = notice;
      schedule = confirmedSchedule;
      observed = evidence;
    },
    async produce(outcome: string, subject: string) {
      if (outcome === 'activation_pending') return pending(subject);
      if (outcome === 'quote_disclosures' && subject !== clean) return; // Reads are blocked by the control.
      await expect(page.locator('[data-openlup-state="consent_required"]')).toBeVisible();
      const before = (await quote()).evidence;
      if (outcome === 'quote_disclosures') { observed = before; return; }
      const consent = page.locator('[data-openlup-field="terms_accepted"]');
      if (await consent.count() === 1) await consent.check();
      await changePrice(before);
      const after = (await quote()).evidence;
      if (subject === clean) observed = { ...after, previousQuotedMinor: before.quotedMinor, previousDisplayedMinor: before.displayedMinor };
    },
    async finish() {
      try {
        await repair?.();
        return observed;
      } finally {
        page.off('response', answered);
        page.off('request', sent);
        try { for (const reset of restore.reverse()) await reset(); } finally { await pool.end(); }
      }
    },
  };
}

function databaseSession(page: Page, handle: ReturnType<typeof createPageHandle>, probe?: ReturnType<typeof purchaseProbe>) {
  const credential = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? 'null') as { orderRef: string; token: string } | null,
    purchaseRecordKey(proof.configuration));
  const lateAnswer = createStarterLateAnswer({ request: page.request, baseURL: material.baseURL, ownerUrl: material.ownerUrl, credential });
  let lateAnswerChecked = false;
  const outcomes = createStarterOutcomeDriver(handle, { timeoutMs: 10_000, counter: page,
    ...(checkoutProof ? { purchase: async (outcome: string, subject: string) => {
      if (!probe) throw new Error('proof_purchase_probe_required');
      try { await probe.produce(outcome, subject); } catch (error) {
        // The verdict keeps only "Error". Name the failed check here, without values of the order.
        const message = error instanceof Error ? error.message : '';
        stderr.write(`storefront proof: ${outcome} stopped at ${/^proof_[a-z_]+$/u.test(message) ? message : 'a check of the page'}\n`);
        throw error;
      }
    } } : {}),
    async lateAnswer(subject) {
    if (!lateAnswerChecked) { lateAnswerChecked = true; await lateAnswerRefusesAnotherOrder(subject, credential); }
    await lateAnswer(subject);
  } });
  return { handle, observer: observer!.observer, outcomes };
}

/**
 * Observe the exact requests routed through the runner's interceptor. Keep a
 * serving digest only after the response's main-frame navigation commits.
 */
function measureCheckout(page: Page, origin: string, matchesCreate: typeof starterStorefrontCommands.create) {
  const storeOrigin = new URL(origin).origin;
  const creates: CheckoutCreate[] = [];
  let navigation: Request | undefined;
  let response: Response | undefined;
  let committedBuild: string | null = null;
  const mainFrame = (request: Request) => {
    try { return request.frame() === page.mainFrame(); } catch { return false; }
  };
  const started = (request: Request) => {
    if (!request.isNavigationRequest() || !mainFrame(request)) return;
    navigation = request;
    response = undefined;
    committedBuild = null;
  };
  const responded = (candidate: Response) => {
    if (candidate.request() === navigation) response = candidate;
  };
  const navigated = (frame: Frame) => {
    if (frame !== page.mainFrame() || !navigation) return;
    committedBuild = response?.url() === frame.url() ? response.headers()[clientBuildHeader] ?? null : null;
    navigation = undefined;
    response = undefined;
  };
  page.on('request', started);
  page.on('response', responded);
  page.on('framenavigated', navigated);

  type Handler = Parameters<Parameters<typeof createPageHandle>[0]['route']>[1];
  const routed = new Map<Handler, (route: Parameters<Parameters<Page['route']>[1]>[0]) => Promise<void>>();
  const handle = createPageHandle({
    goto: page.goto.bind(page), reload: page.reload.bind(page), url: page.url.bind(page), viewportSize: page.viewportSize.bind(page),
    waitForTimeout: page.waitForTimeout.bind(page), locator: page.locator.bind(page), context: page.context.bind(page),
    evaluate: page.evaluate.bind(page),
    on: page.on.bind(page), off: page.off.bind(page),
    route(url, handler) {
      const wrapped: NonNullable<ReturnType<typeof routed.get>> = route => {
        const request = route.request();
        const target = new URL(request.url());
        if (matchesCreate({ method: request.method(), path: target.pathname })) {
          const source = mainFrame(request) ? new URL(request.frame().url()) : undefined;
          const sameOrigin = source?.origin === storeOrigin && target.origin === storeOrigin;
          creates.push(sameOrigin ? { path: source.pathname, build: committedBuild } : { path: null, build: null });
        }
        return handler(route);
      };
      routed.set(handler, wrapped);
      return page.route(url, wrapped);
    },
    unroute(url, handler) {
      const wrapped = routed.get(handler);
      routed.delete(handler);
      return page.unroute(url, wrapped);
    },
  }, { origin });
  return { handle, creates, close() {
    page.off('request', started);
    page.off('response', responded);
    page.off('framenavigated', navigated);
  } };
}

for (const catalogued of storefrontScenarios) {
  const widths = declaredWidths();
  for (const width of storefrontProofWidths(fixtureProject ? 'fixture_preview' : 'postgres_sandbox', widths)) {
    test(`storefront proof ${catalogued.id} at ${String(width)}`, async ({ page, baseURL }, info) => {
      const fixture = info.project.metadata.dataMode === 'fixture';
      test.skip(!fixture && (!widths.includes(width) || info.project.name !== proof.configuration), `The database proof uses the declared configuration and widths.`);
      const scenario = storeScenario(catalogued, configurations[proof.configuration]) ?? catalogued;
      test.skip(!storeScenario(catalogued, configurations[proof.configuration]), `${proof.configuration} sells no ${catalogued.purchaseMode} purchases`);
      test.setTimeout(storefrontTestTimeoutMs(scenario));
      await page.setViewportSize({ width, height: 900 });
      const tier = fixture ? 'fixture_preview' : 'postgres_sandbox';
      const origin = fixture ? baseURL! : material.baseURL;
      const create = proof.createCommand ?? starterStorefrontCommands.create;
      const checkout = proofOwnsCheckout(proof) ? measureCheckout(page, origin, create) : undefined;
      const handle = checkout?.handle ?? createPageHandle(page, { origin });
      const runId = randomUUID();
      const probe = checkoutProof && needsPurchaseProbe(scenario.id)
        ? purchaseProbe(page, scenario.id, runId) : undefined;
      const session = fixture ? fixtureScenarioSession(page, origin, scenario.id, proof.configuration, handle) : databaseSession(page, handle, probe);
      let purchaseEvidence: PurchaseEvidence | undefined;
      const documentBuilds: { path: string; build: string | null }[] = [];
      let documentBuild: string | null = null;
      const rememberBuild = (response: Response) => {
        if (response.request().resourceType() === 'document' && response.frame() === page.mainFrame()
          && ![301, 302, 303, 307, 308].includes(response.status()))
          documentBuild = response.headers()[clientBuildHeader] ?? null;
      };
      page.on('response', rememberBuild);
      const measuredPage: typeof session.handle = { ...session.handle,
        async perform(target, options) {
          if ('attribute' in target && target.attribute === 'action' && target.value === 'place_order') await probe?.beforeSubmit();
          return session.handle.perform(target, options);
        }, path() {
        const path = session.handle.path();
        if (path !== null) documentBuilds.push({ path, build: documentBuild });
        return path;
      } };
      // An owned checkout names its own fields, so only its own proof file can declare a state.
      const buyerFile = proofOwnsCheckout(proof) ? proof.proofFile : proofFileWithState(proof.proofFile, configurations[proof.configuration]!);
      const read = scenario.budget.creates === 0
        ? (request: Parameters<typeof starterStorefrontCommands.read>[0]) =>
          starterStorefrontCommands.read(request) || (request.method === 'POST' && request.path === actionPath('offer.validate'))
        : starterStorefrontCommands.read;
      const result = await runStorefrontScenario({
        ...storefrontRunnerOptions(tier),
        scenario, profile: proof.configuration, width, page: measuredPage, observer: session.observer, tier,
        commands: { ...starterStorefrontCommands, create, read }, keyHeader: starterStorefrontKeyHeader,
        proofFile: fixture ? { ...proof.proofFile, recheck: fixtureRecheck(scenario.id, width) }
          : { ...(probe ? await checkoutProofFile(buyerFile, configurations[proof.configuration]!) : buyerFile),
            ...(scenarioCommand(scenario.id).includes('--checkout') ? { recheck: scenarioCommand(scenario.id) } : {}) },
        build: identity.build, harness: identity.harness,
        runId, clock: { now: () => Date.now() },
        outcomes: session.outcomes,
      }).finally(async () => {
        purchaseEvidence = await probe?.finish();
        page.off('response', rememberBuild);
        checkout?.close();
      });
      if (result.kind !== 'verdict') throw new Error('starter_storefront_run_stopped');
      // A guest buys in every purchase mode: no scenario on the database may depend on an account session.
      if (!fixture) expect((await page.context().cookies()).filter(cookie => cookie.name === 'starter_session'), 'the buyer stays a guest').toEqual([]);
      const observed = documentBuilds.values();
      const verdict = { ...explainNotRun(result.verdict), ...(purchaseEvidence ? { purchaseEvidence } : {}), ...(checkout ? { checkoutCreates: checkout.creates } : {}), steps: result.verdict.steps.map(step => {
        if (step.path === null) return { ...step, clientBuild: null };
        const document = observed.next().value;
        return { ...step, clientBuild: document?.path === step.path ? document.build : null };
      }) };
      const judgement = judgeStorefrontVerdict(expectedStorefrontResult(scenario, fixture ? fixtureOutcomes : postgresProofOutcomes(checkoutProof)), verdict,
        { runId, scenario: scenario.id, width, proof, identity, tier });
      const stored = !judgement.ok && (positiveStorefrontVerdict(verdict) || judgement.refusal || checkout && verdict.result === 'not_run')
        ? failedStorefrontVerdict(verdict, { run: null, step: null, ...(judgement.refusal ?? {
          code: judgement.reason, observed: judgement.detail,
          cause: 'The browser verdict did not satisfy the proof contract.',
          fix: 'Check the browser diagnostics and correct the proof settings or checkout flow.',
          recheck: fixture ? fixtureRecheck(scenario.id, width) : checkoutProof ? 'npm run proof:postgres -- --checkout'
            : scenarioCommand(scenario.id, width),
        }) })
        : verdict;
      await writeStorefrontVerdict(root, stored);
      const tag = env.OPENLUP_STOREFRONT_PROOF_RUN;
      const activeCfg = configurations[proof.configuration];
      const proofOrigin = externalTarget ?? activeCfg?.publicOrigin;
      const digestConfigs = declaredProofConfigs(proof, configurations);
      const configDigest = digestConfigs.length ? storefrontConfigDigest(digestConfigs, proof.digest) : proof.digest ?? undefined;
      if (tag) await recordStorefrontRun(root, tag, { runId, scenario: scenario.id, width, configuration: proof.configuration, tier, ...(proofOrigin ? { origin: proofOrigin } : {}), ...(configDigest ? { configDigest } : {}) });
      const summary = formatStorefrontProofSummary([{ verdict: stored, judgement }], { configuration: proof.configuration,
        clientDigest: summaryClientDigest(identity), ...(identity.ownedClientRoot ? { ownedRoot: identity.ownedClientRoot } : {}), tier, suppliedClient: !fixture && Boolean(env.OPENLUP_STOREFRONT_PROOF_STATIC_ROOT) });
      expect(judgement, summary).toEqual({ ok: true });
    });
  }
}

if (fixtureProject && env.OPENLUP_TEST_SCAFFOLD_BROWSER === '1' && !externalTarget) {
  test('scaffold sends a host-valid subscription create after displaying renewal terms', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
    const locales = configurations[proof.configuration]!.market.locales;
    const pathsFor = (...keys: (keyof typeof routes)[]) => keys.flatMap(key => locales.map(locale => routes[key][locale]));
    const checkoutPaths = pathsFor('checkout');
    const pathsByClient = {
      managed: pathsFor('admin', 'invoices', 'classicEdit', 'sizedEdit'),
      owned: [
        ...pathsFor('home', 'catalog', 'cart', 'builder'),
        ...checkoutPaths,
        ...checkoutPaths.map(path => `${path}/status`),
        ...pathsFor('completion', 'account', 'auth', 'callback', 'repair', 'terms'),
      ],
    };
    for (const [client, paths] of Object.entries(pathsByClient)) {
      const digest = identity.build.clients.find(entry => entry.name === client)?.digest;
      for (const path of paths) {
        const response = await page.request.get(baseURL! + path);
        expect(response.status(), path).toBe(200);
        expect(response.headers()[clientBuildHeader], path).toBe(`${client}:${digest}`);
        expect((await response.text()).match(/data-openlup-fixture-banner/gu), path).toHaveLength(1);
      }
    }
    const signedInAddress = fixtureStateList().find(item => item.id === 'account.signed_in')!.address;
    const accountRes = await page.goto(`${baseURL}${signedInAddress}?timeline=delivery_late`);
    expect(accountRes?.headers()[clientBuildHeader]).toContain('owned:');
    await expect(page.locator('[data-care-state="active"]')).toHaveCount(1);
    await expect(page.locator('[data-subscription-timeline] li')).toHaveCount(3);
    const { config: cfg } = await (await page.request.get(`${baseURL}/api/config`)).json() as { config: (typeof configurations)[keyof typeof configurations] };
    const subProduct = cfg.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'))!;
    await expect(page.locator('[data-testid="subscription-editor-entries"]')).toContainText(subProduct.name[cfg.market.defaultLocale]);
    const accountText = (await page.locator('main').innerText()) ?? '';
    expect(accountText).not.toContain(subProduct.sku);
    expect(accountText).not.toMatch(/\b(?:starter|host|customer)_[a-z_]+\b/u);
    const selection = await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
    const ownedClient = identity.build.clients.find(client => client.name === 'owned');
    expect(selection?.headers()[clientBuildHeader]).toBe(`owned:${ownedClient?.digest}`);
    await input(field.terms_accepted).check();
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    const quote = page.waitForRequest(request => request.url().endsWith(actionPath('offer.validate'))
      && request.postDataJSON().email === 'scaffold@example.test');
    await input(field.email).fill('scaffold@example.test');
    await input(field.first_name).fill('Example');
    await input(field.last_name).fill('Buyer');
    await input(field.phone).fill('555123456');
    await input(field.address_line1).fill('12 Main Street');
    await input(field.city).fill('Example City');
    await input(field.postal_code).fill('00-001');
    await expect(page.locator('[data-rosca-disclosure-text]')).toBeVisible();
    await input(field.terms_accepted).check();
    const create = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.create')));
    await page.locator(`[${attribute.action}="${action.place_order}"]`).click();
    const sent = await create;
    // The shared flow sends a quote without an acceptance as null, as the managed page does; the host's request admits it.
    const { quoteAcceptance, ...created } = sent.postDataJSON();
    expect(quoteAcceptance ?? null).toBeNull();
    const { operationTypes } = await import('../shared/operation-types.ts');
    const body = operationTypes['checkout.create'].input.parse(created);
    expect(body.cart.mode).toBe('subscription');
    expect(body.acquisitionCapability).toBe(ACQUISITION_TERMS_CAPABILITY);
    expect(body.disclosureVersion).toMatch(/^rosca-arl-v1:/u);
    expect(body.renderedDisclosure).toBe(await page.locator('[data-rosca-disclosure-text]').textContent());
    const quoted = await quote;
    const { checkoutScope, ...requested } = operationTypes['offer.validate'].input.parse(quoted.postDataJSON());
    expect(checkoutScope).toBe(true);
    expect(body).toMatchObject(requested);
    const reviewed = await (await quoted.response())!.json();
    expect(sent.headers()[checkoutScopeHeader]).toBe(reviewed.value.checkoutScope);
    expect(body).toMatchObject(reviewed.value.renewalNotice);
    const { acquisitionCapability: _absent, ...incomplete } = body;
    const refused = await page.request.post(`${baseURL}${actionPath('checkout.create')}`, {
      headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data: incomplete,
    });
    expect(await refused.json()).toMatchObject({ ok: false, code: 'acquisition_terms_capability_required' });
  });

  test('scaffold re-quotes a one-time checkout and revokes assent on buyer edits', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
    await page.goto(`${baseURL}/api/fixtures/state/checkout.consent_required`);
    const requested = page.waitForRequest(request => request.url().endsWith(actionPath('offer.validate')));
    for (const [name, value] of [
      [field.email, 'review@example.test'], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
      [field.phone, '555123456'], [field.address_line1, '12 Main Street'],
      [field.city, 'Example City'], [field.postal_code, '00-001'],
    ] as const) await input(name).fill(value);
    const reviewed = (await requested).postDataJSON();
    const consent = input(field.terms_accepted);
    const submit = page.locator(`[${attribute.action}="${action.place_order}"]`);
    await consent.check();
    await expect(submit).toBeEnabled();
    await input(field.postal_code).fill('00-002');
    await expect(consent).not.toBeChecked();
    await expect(submit).toBeDisabled();
    expect(reviewed).toMatchObject({ email: 'review@example.test', postalCode: '00-001', checkoutScope: true });
    const refreshed = page.waitForRequest(request => request.url().endsWith(actionPath('offer.validate'))
      && request.postDataJSON().postalCode === '00-003');
    await input(field.postal_code).fill('00-003');
    expect((await refreshed).postDataJSON()).toMatchObject({ email: 'review@example.test', checkoutScope: true });
  });

  test('scaffold recovery pins the submitted card order across reload', async ({ page, baseURL }) => {
    const { action, attribute, state } = storefrontAnchor;
    await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
    const card = page.locator(`[${attribute.state}="${state.payment_form_ready}"]`);
    await expect(card).toBeVisible();
    await page.locator(`[${attribute.action}="${action.submit_payment}"]`).click();
    await expect(page.locator(`[${attribute.state}="${state.awaiting_authority}"]`)).toBeVisible();
    const read = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.read')));
    await page.reload();
    expect((await read).postDataJSON()).toEqual({ token: expect.any(String), orderRef: expect.any(String) });
    await expect(page.locator(`[${attribute.state}="${state.awaiting_authority}"]`)).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page.locator(`[${attribute.action}="${action.continue_payment}"]`)).toHaveCount(0);
  });

  test('scaffold recovery uses the latest account selection after a link', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
    await expect(page.locator('main h1')).toHaveText('Complete payment');
    // Wait for the link's initial recovery/read/payment inspection to settle so it cannot race with the account write or reload.
    await expect(page.locator(`[${attribute.action}="${action.continue_payment}"]`)).toBeVisible();
    const saved = { orderRef: 'a'.repeat(64), token: 'rcv_' + 'b'.repeat(43) };
    // This is the account action's saved purchase followed by its query-free navigation.
    await page.evaluate(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)),
      { key: purchaseRecordKey(proof.configuration), saved });
    const read = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.read')));
    await page.reload();
    expect((await read).postDataJSON()).toEqual(saved);
  });

  // The host's answer decides the rail; the sandbox display setting never does.
  for (const host of ['sandbox', 'provider-only', 'provider-only with sandbox controls shown'] as const) {
    test(`scaffold recovery continues an existing provider action on a ${host} host`, async ({ page, baseURL }) => {
      const sandbox = host === 'sandbox';
      if (!sandbox) {
        // A provider-only host: no sandbox eligibility in its order answers, with or without sandbox controls shown.
        await page.route('**/api/config', async route => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...await response.json(), sandboxPayments: host !== 'provider-only' } });
        });
        await page.route(`**${actionPath('checkout.read')}`, async route => {
          const response = await route.fetch();
          const answer = await response.json();
          if (answer.ok) delete answer.value.sandboxPayment;
          await route.fulfill({ response, json: answer });
        });
      }
      const tokenPays: unknown[] = [];
      page.on('request', request => { if (request.url().endsWith(actionPath('checkout.tokenPay'))) tokenPays.push(request.postDataJSON()); });
      const inspection = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.payment')));
      await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
      const answer = await (await inspection).json();
      const destination: string = answer.value.action.url;
      expect(answer).toMatchObject({ ok: true, value: { action: { kind: 'redirect', url: expect.stringMatching(/^https:\/\//u) } } });
      const { action, attribute } = storefrontAnchor;
      const continuation = page.locator(`[${attribute.action}="${action.continue_payment}"]`);
      await expect(continuation).toHaveCount(1);
      await page.route(destination, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Provider</title>' }));
      if (sandbox) {
        // The sandbox rail ignores the provider's address: the sandbox payment continues, and the page reads the payment
        // again. This fixture answers each payment with a new provider action, so the continuation is offered again.
        await expect(page.locator(`a[href="${destination}"]`)).toHaveCount(0);
        await expect(continuation).toHaveText('Continue to payment');
        const reread = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.payment')) && tokenPays.length === 1);
        await continuation.click();
        await reread;
        expect(tokenPays).toEqual([expect.objectContaining({ token: expect.stringMatching(/^rcv_/u), executionRail: 'sandbox', methodKey: 'primary' })]);
        await expect(continuation).toHaveText('Continue to payment');
        await expect(page.locator('a[href^="https://"]')).toHaveCount(0);
        expect(page.url()).not.toBe(destination);
        return;
      }
      // A provider rail: the address of the bound answer is the buyer's continuation, with no sandbox payment.
      await expect(continuation).toHaveAttribute('href', destination);
      await expect(page.locator('button').filter({ hasText: /^Continue to payment$/u })).toHaveCount(0);
      await continuation.click();
      await expect(page).toHaveURL(destination);
      expect(tokenPays).toEqual([]);
    });
  }

  const recoveryOrderRef = '00000000-0000-4000-8000-000000000001';
  const recoveryAttempt = { latestOrderRef: '00000000-0000-4000-8000-000000000002',
    attemptRef: '00000000-0000-4000-8000-000000000003', state: 'dispatched' };
  // The host's inspection of a replacement's method-less attempt, as the native recovery answers it.
  const replacementInspection = { orderRef: recoveryAttempt.latestOrderRef, attemptRef: recoveryAttempt.attemptRef, state: 'dispatched',
    paymentBlocked: false, canTokenPay: false, continuationAvailable: false, methodKey: null, canInlineRetry: false };

  for (const [name, inspection, payment] of [
    ['expired checkout', { latestOrderRef: recoveryOrderRef, recoverable: true, recoveryKind: 'recreate_expired' },
      { ...replacementInspection, orderRef: recoveryOrderRef, attemptRef: null, state: null }],
    ['pending replacement', { latestOrderRef: recoveryAttempt.latestOrderRef, recoverable: false, recreatedExecution: recoveryAttempt },
      replacementInspection],
  ] as const) {
    test(`scaffold recovery hides sandbox outcomes for ${name} without sandbox eligibility`, async ({ page, baseURL }) => {
      const { attribute, state } = storefrontAnchor;
      // A replacement shows them only when the host marks it eligible, even under a sandbox configuration.
      const sandboxPayments = name === 'pending replacement';
      await page.route('**/api/config', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), sandboxPayments } });
      });
      await page.route(`**${actionPath('checkout.recovery')}`, route => route.fulfill({ json: { ok: true,
        value: { originalOrderRef: recoveryOrderRef, ...inspection } } }));
      await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({ json: { ok: true, value: payment } }));
      await page.route(`**${actionPath('checkout.read')}`, route => route.fulfill({ json: { ok: false, code: 'starter_recovery_expired' } }));
      await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
      if (name === 'expired checkout') {
        // Recreating the payment is the buyer's recovery, as on the managed page; the host admits or refuses it.
        await expect(page.locator('button').filter({ hasText: /^Continue to payment$/u })).toBeEnabled();
      } else await expect(page.locator(`[${attribute.state}="${state.awaiting_authority}"]`)).toBeVisible();
      await expect(page.locator(`[${sandboxOutcomeAttribute}]`)).toHaveCount(0);
      await expect(page.locator('button').filter({ hasText: /^Settle payment$/u })).toHaveCount(0);
    });
  }

  // A recovery payment's answer must continue the inspected lineage before it shows an attempt or a control.
  for (const [name, lineage] of [
    ['a foreign original order', { originalOrderRef: '00000000-0000-4000-8000-000000000007', latestOrderRef: '00000000-0000-4000-8000-000000000008' }],
    ['the expired order as its latest order', { originalOrderRef: recoveryOrderRef, latestOrderRef: recoveryOrderRef }],
  ] as const) {
    test(`scaffold recovery refuses a payment answer naming ${name}`, async ({ page, baseURL }) => {
      const { attribute, state } = storefrontAnchor;
      await page.route('**/api/config', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), sandboxPayments: true } });
      });
      await page.route(`**${actionPath('checkout.recovery')}`, route => route.fulfill({ json: route.request().postDataJSON().action === 'pay'
        ? { ok: true, value: { ...lineage, attemptRef: recoveryAttempt.attemptRef, state: 'refused', canTokenPay: true } }
        : { ok: true, value: { originalOrderRef: recoveryOrderRef, latestOrderRef: recoveryOrderRef, recoverable: true, recoveryKind: 'recreate_expired' } } }));
      await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({ json: { ok: true,
        value: { ...replacementInspection, orderRef: recoveryOrderRef, attemptRef: null, state: null } } }));
      await page.route(`**${actionPath('checkout.read')}`, route => route.fulfill({ json: { ok: false, code: 'starter_recovery_expired' } }));
      await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
      const pay = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.recovery')) && request.postDataJSON().action === 'pay');
      await page.locator('button').filter({ hasText: /^Continue to payment$/u }).click();
      await pay;
      await expect(page.locator('section.payment-status')).toContainText('This order cannot be paid here. Check your account for payment options.');
      await expect(page.locator('section.payment-status code')).toHaveCount(0);
      await expect(page.locator(`[${sandboxOutcomeAttribute}]`)).toHaveCount(0);
      await expect(page.locator(`[${attribute.state}="${state.declined}"], [${attribute.state}="${state.awaiting_authority}"]`)).toHaveCount(0);
      await expect(page.locator('button').filter({ hasText: /^Retry payment$/u })).toHaveCount(0);
    });
  }

  for (const sandboxPayment of [false, true]) {
    test(`scaffold recovery follows the host's ${sandboxPayment ? 'sandbox eligibility' : 'provider redirect'} for the replacement`, async ({ page, baseURL }) => {
      const { latestOrderRef, attemptRef } = recoveryAttempt;
      const redirect = 'https://provider.example.test/replacement';
      await page.route('**/api/config', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), sandboxPayments: true } });
      });
      await page.route(`**${actionPath('checkout.recovery')}`, route => route.fulfill({ json: { ok: true,
        value: { originalOrderRef: recoveryOrderRef, latestOrderRef, recoverable: false, recreatedExecution: recoveryAttempt,
          ...(sandboxPayment ? { sandboxPayment: true } : {}) } } }));
      await page.route(`**${actionPath('checkout.read')}`, route => route.fulfill({ json: { ok: false, code: 'starter_recovery_expired' } }));
      await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({ json: { ok: true, value: sandboxPayment
        ? replacementInspection
        : { ...replacementInspection, methodKey: 'primary', canTokenPay: true, action: { kind: 'redirect', url: redirect } } } }));
      await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
      const settle = page.locator('button').filter({ hasText: /^Settle payment$/u });
      if (sandboxPayment) {
        const simulation = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.recoverySimulate')));
        await page.route(`**${actionPath('checkout.recoverySimulate')}`, route => route.fulfill({ json: { ok: true,
          value: { originalOrderRef: recoveryOrderRef, latestOrderRef, state: 'captured' } } }));
        await settle.click();
        expect((await simulation).postDataJSON()).toMatchObject({ orderRef: latestOrderRef, attemptRef, outcome: 'captured' });
      } else {
        // The configuration alone does not make a replacement sandbox-eligible: the buyer continues at the provider's address.
        const { action, attribute } = storefrontAnchor;
        await expect(page.locator(`[${attribute.action}="${action.continue_payment}"]`)).toHaveAttribute('href', redirect);
        await expect(settle).toHaveCount(0);
      }
    });
  }

  // A replacement's provider action without a method still continues at the provider, as the earlier owned recovery did.
  test('scaffold recovery follows the provider redirect of a replacement without a method', async ({ page, baseURL }) => {
    const { latestOrderRef } = recoveryAttempt;
    const redirect = 'https://provider.example.test/replacement';
    await page.route(`**${actionPath('checkout.recovery')}`, route => route.fulfill({ json: { ok: true,
      value: { originalOrderRef: recoveryOrderRef, latestOrderRef, recoverable: false, recreatedExecution: recoveryAttempt } } }));
    await page.route(`**${actionPath('checkout.read')}`, route => route.fulfill({ json: { ok: false, code: 'starter_recovery_expired' } }));
    await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({ json: { ok: true,
      value: { ...replacementInspection, action: { kind: 'redirect', url: redirect } } } }));
    await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
    const { action, attribute } = storefrontAnchor;
    await expect(page.locator(`[${attribute.action}="${action.continue_payment}"]`)).toHaveAttribute('href', redirect);
  });

  // A provider continuation whose address is not a provider address is refused with its code, never an empty payment.
  test('scaffold recovery refuses a provider continuation without a provider address', async ({ page, baseURL }) => {
    await page.route('**/api/config', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), sandboxPayments: false } });
    });
    await page.route(`**${actionPath('checkout.read')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      if (answer.ok) delete answer.value.sandboxPayment;
      await route.fulfill({ response, json: answer });
    });
    await page.route(`**${actionPath('checkout.payment')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      // The provider's own address reduced to a path on this origin: not an absolute provider address.
      if (answer.ok && answer.value.action) answer.value.action.url = new URL(answer.value.action.url).pathname;
      await route.fulfill({ response, json: answer });
    });
    await page.goto(`${baseURL}/api/fixtures/state/checkout.handoff_resumed`);
    const { action, attribute } = storefrontAnchor;
    await expect(page.locator('section.payment-status')).toContainText('This order cannot be paid here. Check your account for payment options.');
    await expect(page.locator('section.payment-status code')).toHaveCount(0);
    await expect(page.locator(`[${attribute.action}="${action.continue_payment}"]`)).toHaveCount(0);
  });

  /** A one-time owned checkout of a non-card order: each order answer drops its card handoff. */
  async function nonCardOrder(page: Page, baseURL: string, { refuseTabWrites = false } = {}) {
    const { action, attribute, field } = storefrontAnchor;
    for (const operation of ['checkout.create', 'checkout.continuation'] as const) {
      await page.route(`**${actionPath(operation)}`, async route => {
        const response = await route.fetch();
        const answer = await response.json();
        if (answer.ok && answer.value) delete answer.value.paymentHandoff;
        await route.fulfill({ response, json: answer });
      });
    }
    await page.goto(`${baseURL}${fixtureScenarioAddress('client_action_pending_reload_return')}`);
    // From the owned checkout document on, tab storage reads but refuses every write.
    if (refuseTabWrites) await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        if (this === window.sessionStorage) throw new DOMException('The tab refused storage.', 'QuotaExceededError');
        write.call(this, key, value);
      };
    });
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
    const reviewed = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    for (const [name, value] of [
      [field.email, `non-card-${randomUUID()}@example.test`], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
      [field.phone, '555123456'], [field.address_line1, '12 Main Street'], [field.city, 'Example City'], [field.postal_code, '00-001'],
    ] as const) await input(name).fill(value);
    await input(field.postal_code).blur();
    await reviewed;
    await expect(page.locator(`[${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`)).toBeVisible();
    await input(field.terms_accepted).check();
    const submit = page.locator(`[${attribute.action}="${action.place_order}"]`);
    const created = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.create')));
    await submit.click();
    const answer = await (await created).json();
    expect(answer).toMatchObject({ ok: true, value: { orderRef: expect.any(String), token: expect.any(String) } });
    return answer.value as { orderRef: string; token: string };
  }

  test('scaffold resumed order carries the continue-payment action on its payment link', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    await nonCardOrder(page, baseURL!);
    const continuation = page.locator(`[${attribute.action}="${action.continue_payment}"]`);
    await expect(continuation).toHaveText('Complete payment');
    await page.reload();
    await expect(continuation).toHaveCount(1);
    const resumed = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.continuation')));
    await continuation.click();
    await resumed;
    // The resumed answer's payment link is the one continuation control, as on the managed page.
    await expect(page.locator('[data-checkout-continuation] a').filter({ hasText: /^Complete payment$/u })).toBeVisible();
    await expect(continuation).toHaveCount(1);
    expect(await continuation.evaluate(node => [node.tagName, node.getAttribute('href')]))
      .toEqual(['A', routes.completion[configurations[proof.configuration]!.market.defaultLocale]]);
  });

  test('scaffold completion keeps the purchase credential when tab storage writes throw', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    const requests: { url: string; body: string }[] = [];
    page.on('request', request => { requests.push({ url: request.url(), body: request.postData() ?? '' }); });
    const { orderRef, token } = await nonCardOrder(page, baseURL!, { refuseTabWrites: true });
    const link = page.locator(`[${attribute.action}="${action.continue_payment}"]`);
    await expect(link).toHaveText('Complete payment');
    const read = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.read')));
    await link.click();
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    await expect(page).toHaveURL(new URL(routes.completion[locale], baseURL).href);
    // Completion reads the order with the credential the create just issued; it never travels in an address.
    const answer = await read;
    expect(answer.request().postDataJSON()).toMatchObject({ token });
    expect(await answer.json()).toMatchObject({ ok: true, value: { orderRef } });
    await expect(page.locator('main h1')).toHaveText('Complete payment');
    expect(requests.filter(({ url }) => url.includes(token))).toEqual([]);
  });

  // A host that serves only checkout with this client: completion is the other client's page, so its link loads a document.
  test('scaffold completion link loads the page the host serves when only checkout is owned', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    await page.route('**/api/config', async route => {
      const response = await route.fetch();
      const body = await response.json().catch(() => null);
      // A document that navigated away while its configuration was read has nothing left to answer.
      if (body) await route.fulfill({ response, json: { ...body, ownedClientPaths: [routes.checkout[locale]] } }).catch(() => undefined);
    });
    await nonCardOrder(page, baseURL!);
    const link = page.locator(`[${attribute.action}="${action.continue_payment}"]`);
    await expect(link).toHaveText('Complete payment');
    const completion = new URL(routes.completion[locale], baseURL).href;
    const loaded = page.waitForRequest(request => request.isNavigationRequest() && request.url() === completion);
    await link.click();
    await loaded;
    await expect(page).toHaveURL(completion);
  });

  // A stale subscription review: the buyer reviews again and accepts again without editing valid details.
  for (const cause of ['the reviewed total expires', 'a create is refused for a refresh'] as const) {
    test(`scaffold subscription review refreshes on request after ${cause}`, async ({ page, baseURL }) => {
      const { action, attribute, field } = storefrontAnchor;
      const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
      const expiry = cause === 'the reviewed total expires';
      let shortened = false;
      if (expiry) await page.route(`**${actionPath('offer.validate')}`, async route => {
        const response = await route.fetch();
        const answer = await response.json();
        // Shorten the first complete review without replacing the host's renewal terms.
        if (!shortened && answer.ok && route.request().postDataJSON().postalCode === '00-001') {
          shortened = true;
          answer.value.validUntil = new Date(Date.now() + 4_000).toISOString();
          answer.value.quoteView.validUntil = answer.value.validUntil;
        }
        await route.fulfill({ response, json: answer });
      });
      let refused = false;
      if (!expiry) await page.route(`**${actionPath('checkout.create')}`, async route => {
        if (refused) { await route.continue(); return; }
        refused = true;
        await route.fulfill({ status: 409, json: { ok: false, code: 'starter_quote_refresh_required' } });
      });
      await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
      await page.locator(`[${attribute.field}="${field.terms_accepted}"]`).check();
      await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
      const reviewed = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
        && response.request().postDataJSON().postalCode === '00-001');
      for (const [name, value] of [
        [field.email, `stale-${randomUUID()}@example.test`], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
        [field.phone, '555123456'], [field.address_line1, '12 Main Street'], [field.city, 'Example City'], [field.postal_code, '00-001'],
      ] as const) await input(name).fill(value);
      await input(field.postal_code).blur();
      await reviewed;
      await expect(page.locator('[data-rosca-disclosure-text]')).toBeVisible();
      const consent = input(field.terms_accepted);
      const submit = page.locator(`[${attribute.action}="${action.place_order}"]`);
      await consent.check();
      await expect(submit).toBeEnabled();
      if (!expiry) {
        const create = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.create')));
        await submit.click();
        await create;
      }
      // Assent was withdrawn; Place order stays available to read a fresh review of the same details.
      await expect(page.locator('[data-checkout-quote-summary]')).toContainText('Review it and accept the terms again', { timeout: 15_000 });
      await expect(consent).not.toBeChecked();
      await expect(submit).toBeEnabled();
      const creates: unknown[] = [];
      page.on('request', request => { if (request.url().endsWith(actionPath('checkout.create'))) creates.push(request.postDataJSON()); });
      const fresh = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate')));
      await submit.click();
      const quote = await (await fresh).json();
      expect(quote.ok).toBe(true);
      await expect(page.locator('[data-rosca-disclosure-text]')).toBeVisible();
      expect(creates).toEqual([]);
      await expect(consent).not.toBeChecked();
      // Fresh assent to the fresh review places the order with its acceptance.
      await consent.check();
      const create = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.create')));
      await submit.click();
      expect((await create).postDataJSON().quoteAcceptance ?? null).toBe(quote.value.quoteAcceptance ?? null);
    });
  }

  test('scaffold card shows the frozen order pair, never the current quote, for a fresh, resumed and recovered card', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    type Amount = { amountMinor: number; currency: string };
    type Pair = { total: Amount; tax: Amount };
    const money = ({ amountMinor, currency }: Amount) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
    const shift = (pair: Pair, by: number): Pair => ({ total: { ...pair.total, amountMinor: pair.total.amountMinor + by * 101 },
      tax: { ...pair.tax, amountMinor: pair.tax.amountMinor + by * 7 } });
    const card = page.locator('[data-card-payment-element]');
    const checkCard = async (pair: Pair) => {
      await expect(card.locator('[data-order-tax]')).toHaveText('Sales tax ' + money(pair.tax));
      await expect(card.locator('[data-card-payment-total]')).toHaveText('Amount to pay ' + money(pair.total));
      // Both frozen values come before the card control.
      expect(await card.evaluate(section => {
        const mount = section.querySelector('[data-payment-element-mount]');
        return ['[data-order-tax]', '[data-card-payment-total]'].every(selector => {
          const value = section.querySelector(selector);
          return Boolean(mount && value && value.compareDocumentPosition(mount) & Node.DOCUMENT_POSITION_FOLLOWING);
        });
      })).toBe(true);
    };
    // Each reply's own pair is replaced by a distinct one, so a value taken from anywhere else is visible.
    const inject = async (operation: 'checkout.create' | 'checkout.continuation' | 'checkout.read', by: number) => {
      const seen: { upstream: Record<string, unknown>; shown: Pair }[] = [];
      await page.route(`**${actionPath(operation)}`, async route => {
        const response = await route.fetch();
        const answer = await response.json();
        if (answer.ok && answer.value?.total) {
          // A tax-inclusive market answers without tax, so the pair starts from a zero tax in the total's currency.
          const upstream = { ...answer.value };
          const shown = shift({ total: answer.value.total, tax: answer.value.tax ?? { amountMinor: 0, currency: answer.value.total.currency } }, by);
          seen.push({ upstream, shown });
          Object.assign(answer.value, shown);
        }
        await route.fulfill({ response, json: answer });
      });
      return seen;
    };
    const differsFromQuote = async (cart: unknown, pair: Pair) => {
      const quote = await (await page.request.post(`${baseURL}${actionPath('offer.validate')}`, {
        headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data: { cart } })).json();
      expect(quote.ok).toBe(true);
      expect(quote.value.taxMinor).not.toBe(pair.tax.amountMinor);
      expect(quote.value.totalMinor).not.toBe(pair.total.amountMinor);
    };

    // A fresh checkout: the pair comes from checkout.create.
    const created = await inject('checkout.create', 1);
    await page.goto(`${baseURL}${fixtureScenarioAddress('client_action_pending_reload_return')}`);
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
    // Assent applies to the review on screen, so the buyer accepts the terms once the complete details are reviewed.
    const reviewed = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await expect(input(field.email)).toBeVisible();
    for (const [name, value] of [
      [field.email, `frozen-${randomUUID()}@example.test`], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
      [field.phone, '555123456'], [field.address_line1, '12 Main Street'], [field.city, 'Example City'], [field.postal_code, '00-001'],
    ] as const) await input(name).fill(value);
    await input(field.postal_code).blur();
    await reviewed;
    await expect(page.locator(`[${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`)).toBeVisible();
    await input(field.terms_accepted).check();
    const sent = page.waitForRequest(request => request.url().endsWith(actionPath('checkout.create')));
    await page.locator(`[${attribute.action}="${action.place_order}"]`).click();
    const { cart } = (await sent).postDataJSON();
    await expect.poll(() => created.length).toBe(1);
    await checkCard(created[0]!.shown);
    await differsFromQuote(cart, created[0]!.shown);
    await page.unroute(`**${actionPath('checkout.create')}`);

    // The resumed card: the pair comes from checkout.continuation for the same order and attempt, and stays after a remount.
    const resumed = await inject('checkout.continuation', 2);
    for (const remount of [false, true]) {
      await page.reload();
      await page.locator(`[${attribute.action}="${action.continue_payment}"]`).click();
      await expect.poll(() => resumed.length).toBe(remount ? 2 : 1);
      await checkCard(resumed[0]!.shown);
    }
    for (const { upstream } of resumed) {
      expect(upstream.orderRef).toBe(created[0]!.upstream.orderRef);
      expect((upstream.paymentHandoff as { attemptRef: string }).attemptRef)
        .toBe((created[0]!.upstream.paymentHandoff as { attemptRef: string }).attemptRef);
    }
    await differsFromQuote(cart, resumed[0]!.shown);
    await page.unroute(`**${actionPath('checkout.continuation')}`);

    // Token recovery: the pair comes from checkout.read.
    const read = await inject('checkout.read', 3);
    await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
    await expect.poll(() => read.length).toBeGreaterThan(0);
    await checkCard(read.at(-1)!.shown);
    await differsFromQuote(cart, read.at(-1)!.shown);
  });

  test('scaffold status reload reads a settled order from the saved reference', async ({ page, baseURL }) => {
    const { attribute, state } = storefrontAnchor;
    const orderRef = 'a'.repeat(64);
    const token = 'rcv_' + 'b'.repeat(43);
    const reads: unknown[] = [];
    await page.addInitScript(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)),
      { key: purchaseRecordKey(proof.configuration), saved: { orderRef, token } });
    await page.route(`**${actionPath('checkout.read')}`, async route => {
      reads.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, value: { orderRef, status: 'paid' } } });
    });
    const path = proof.proofFile.routes?.surfaces?.checkout;
    for (const navigate of [() => page.goto(`${baseURL}${path}/status`), () => page.reload()]) {
      await navigate();
      await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toBeVisible();
    }
    expect(reads).toEqual([{ orderRef, token }, { orderRef, token }]);
  });

  function formatStarterMoney(minor: number, currency: string): string {
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency });
    return formatter.format(minor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
  }

  async function fillCheckoutByKeyboard(page: Page, email: string): Promise<void> {
    const { attribute, field } = storefrontAnchor;
    await expect(page.locator(`[${attribute.field}="${field.email}"]`)).toBeVisible();
    const fillEntries: [string, string][] = [
      [field.email, email], [field.first_name, 'Example'], [field.last_name, 'Buyer'],
      [field.phone, '555123456'], [field.address_line1, '12 Main Street'], [field.city, 'Example City'],
    ];
    if ((await page.locator(`[${attribute.field}="${field.address_region}"]`).count()) > 0) {
      fillEntries.push([field.address_region, 'CA']);
    }
    fillEntries.push([field.postal_code, '00-001']);
    for (const [name, value] of fillEntries) {
      await tabToLocator(page, `[${attribute.field}="${name}"]`);
      await page.keyboard.type(value);
    }
    await page.locator(`[${attribute.field}="${field.postal_code}"]`).blur();
  }

  async function assertRejectsControl(fn: () => Promise<void>): Promise<void> {
    let caught: unknown;
    try { await fn(); } catch (error) { caught = error; }
    expect(caught, 'planted defect control must trigger named assertion failure').toBeInstanceOf(Error);
  }

  test('scaffold buyer UI serves the copied stylesheet with owned digest and default styling', async ({ page, baseURL }) => {
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    const owned = identity.build.clients.find(entry => entry.name === 'owned');
    let cssResponseStatus = 0;
    let cssType = '';
    page.on('response', response => {
      if (matchesClientPrefix(new URL(response.url()).pathname, ownedAssetPrefix) && response.url().includes('.css')) {
        cssResponseStatus = response.status();
        cssType = response.headers()['content-type'] ?? '';
      }
    });
    const doc = await page.goto(`${baseURL}${routes.checkout[locale]}`);
    expect(doc?.headers()[clientBuildHeader]).toBe(`owned:${owned?.digest}`);
    await assertServedScaffoldStyle(page);
    expect(cssResponseStatus).toBe(200);
    expect(cssType).toContain('text/css');
  });

  for (const width of [320, 1280] as const) {
    test(`scaffold buyer UI supports keyboard navigation and focus recovery at ${width}`, async ({ page, baseURL }) => {
      const { action, attribute, field, state } = storefrontAnchor;
      const config = configurations[proof.configuration]!;
      const locale = config.market.defaultLocale;
      await page.setViewportSize({ width, height: 900 });

      // Journey A: duplicate_submit cart -> owned checkout by keyboard -> continue_payment -> heading focus + Tab.
      await page.goto(`${baseURL}${fixtureScenarioAddress('duplicate_submit')}`);
      const proceed = `[${attribute.action}="${action.proceed_to_checkout}"]`;
      await expect(page.locator(proceed)).toBeVisible();
      await tabToLocator(page, proceed);
      await page.keyboard.press('Enter');
      await expect(page.locator(`[${attribute.field}="${field.email}"]`)).toBeVisible();
      const reviewed = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
        && response.request().postDataJSON().postalCode === '00-001');
      await fillCheckoutByKeyboard(page, `kb-${width}-${randomUUID()}@example.test`);
      await reviewed;
      await expect(page.locator(`[${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`)).toBeVisible();
      await tabToLocator(page, `[${attribute.field}="${field.terms_accepted}"]`);
      await page.keyboard.press('Space');
      await tabToLocator(page, `[${attribute.action}="${action.place_order}"]`);
      const created = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.create')));
      await page.keyboard.press('Enter');
      await created;
      await assertHeadingFocusedWithoutRing(page, '[data-payment-element-host] h2[tabindex="-1"], main h1[tabindex="-1"]');
      await page.keyboard.press('Tab');
      await assertFocusVisibleRing(page);

      // Journey B: token recovery -> Retry payment -> Your account link.
      await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
      await assertHeadingFocusedWithoutRing(page, 'main h1[tabindex="-1"]');
      const retry = `[${attribute.action}="${action.retry_payment}"]`;
      await expect(page.locator(retry)).toBeVisible();
      await tabToLocator(page, retry);
      await tabToLocator(page, `main a[href="${routes.account[locale]}"]`);

      // Journey C: saved-order status polls keep focus on unchanged read, move to h1 on disappear, and preserve external link focus.
      const orderRef = 'a'.repeat(64);
      const token = 'rcv_' + 'b'.repeat(43);
      let readPhase: 'pending_first' | 'pending_repeat' | 'paid' = 'pending_first';
      await page.evaluate(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)),
        { key: purchaseRecordKey(proof.configuration), saved: { orderRef, token } });
      await page.route(`**${actionPath('checkout.read')}`, async route => {
        if (readPhase !== 'paid') {
          await route.fulfill({ json: { ok: true, value: { orderRef, status: 'pending_payment', sandboxPayment: true, total: { amountMinor: 5723, currency: config.market.currency } } } });
        } else {
          await route.fulfill({ json: { ok: true, value: { orderRef, status: 'paid' } } });
        }
      });
      await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({
        json: { ok: true, value: { orderRef, attemptRef: '00000000-0000-4000-8000-000000000011', state: 'dispatched',
          paymentBlocked: false, canTokenPay: true, continuationAvailable: true, methodKey: 'primary', canInlineRetry: false,
          total: { amountMinor: 5723, currency: config.market.currency } } },
      }));
      await page.goto(`${baseURL}${routes.checkout[locale]}/status`);
      const accountLink = `main a[href="${routes.account[locale]}"]`;
      const settleBtn = `[${sandboxOutcomeAttribute}="captured"]`;
      await expect(page.locator(settleBtn)).toBeVisible();
      await tabToLocator(page, settleBtn);
      await assertFocusVisibleRing(page, settleBtn);

      // Unchanged return poll keeps focus and focus-visible ring on the active control.
      readPhase = 'pending_repeat';
      const repeatPaymentRead = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.payment')));
      await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await repeatPaymentRead;
      await expect(page.locator(settleBtn)).toBeFocused();
      await assertFocusVisibleRing(page, settleBtn);

      // Control disappears on paid status -> focus recovers to region heading without outline.
      readPhase = 'paid';
      const paidStatusRead = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.read')));
      await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await paidStatusRead;
      await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toBeVisible();
      await assertHeadingFocusedWithoutRing(page, 'main h1[tabindex="-1"]');

      // Focus on an external link outside .payment-status stays on that link when status transitions to paid.
      readPhase = 'pending_first';
      await page.goto(`${baseURL}${routes.checkout[locale]}/status`);
      await expect(page.locator(settleBtn)).toBeVisible();
      await tabToLocator(page, settleBtn);
      await tabToLocator(page, accountLink);
      await expect(page.locator(accountLink)).toBeFocused();
      readPhase = 'paid';
      const externalPaidRead = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.read')));
      await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await externalPaidRead;
      await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toBeVisible();
      await expect(page.locator(accountLink)).toBeFocused();
      await page.unroute(`**${actionPath('checkout.read')}`);
      await page.unroute(`**${actionPath('checkout.payment')}`);

      // Journey D: failed card -> Reload payment form by keyboard -> submit_payment focus -> awaiting_authority until terminal paid.
      await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_failed`);
      const reloadBtn = `[${attribute.action}="${action.reload_payment_form}"]`;
      await expect(page.locator(reloadBtn)).toBeVisible();
      await tabToLocator(page, reloadBtn);
      await page.keyboard.press('Enter');
      const cardSubmit = `[${attribute.action}="${action.submit_payment}"]`;
      await expect(page.locator(cardSubmit)).toBeVisible();
      await expect.poll(() => page.evaluate(sel => Boolean(document.activeElement?.matches(sel)), cardSubmit)).toBe(true);
      await assertFocusVisibleRing(page, cardSubmit);

      // Hold the authoritative checkout.read response pending on card submit -> awaiting_authority stays visible without paid until releasePaid().
      let releasePaid!: () => void;
      const paidGate = new Promise<void>(resolve => { releasePaid = resolve; });
      let holdRead = false;
      await page.route(`**${actionPath('checkout.read')}`, async route => {
        if (!holdRead) { await route.continue(); return; }
        await paidGate;
        const response = await route.fetch();
        const answer = await response.json();
        if (answer.ok && answer.value) answer.value.status = 'paid';
        await route.fulfill({ response, json: answer });
      });
      await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
      await expect(page.locator(cardSubmit)).toBeVisible();
      await tabToLocator(page, cardSubmit);
      await assertFocusVisibleRing(page, cardSubmit);
      holdRead = true;
      const submittedRead = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.read')));
      await page.keyboard.press('Enter');
      await expect(page.locator(`[${attribute.state}="${state.awaiting_authority}"]`)).toBeVisible();
      await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toHaveCount(0);
      releasePaid();
      await submittedRead;
      await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toBeVisible();
      await assertHeadingFocusedWithoutRing(page, 'main h1[tabindex="-1"]');
    });
  }

  test('scaffold buyer UI reflows without horizontal overflow or clipping at 320', async ({ page, baseURL }) => {
    const { attribute } = storefrontAnchor;
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(`${baseURL}/api/fixtures/state/checkout.consent_required`);
    await fillCheckoutByKeyboard(page, `reflow-${randomUUID()}@example.test`);
    await expect(page.locator(`[${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`)).toBeVisible();
    await assertViewportReflow(page, 320);
    await page.setViewportSize({ width: 640, height: 900 });
    await assertViewportReflow(page, 640);
    await page.setViewportSize({ width: 320, height: 900 });

    await page.evaluate(() => localStorage.clear());
    await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
    await page.locator(`[${storefrontAnchor.attribute.field}="${storefrontAnchor.field.terms_accepted}"]`).check();
    await page.locator(`[${attribute.action}="${storefrontAnchor.action.proceed_to_checkout}"]`).click();
    await fillCheckoutByKeyboard(page, `rosca-reflow-${randomUUID()}@example.test`);
    await expect(page.locator('[data-rosca-disclosure-text]')).toBeVisible();
    await assertViewportReflow(page, 320);

    for (const [fixtureId, readySelector] of [
      ['checkout.payment_form_failed', `[${attribute.action}="${storefrontAnchor.action.reload_payment_form}"]`],
      ['checkout.payment_form_ready', `[${attribute.action}="${storefrontAnchor.action.submit_payment}"]`],
      ['checkout.declined', `[${attribute.action}="${storefrontAnchor.action.retry_payment}"]`],
    ] as const) {
      await page.goto(`${baseURL}/api/fixtures/state/${fixtureId}`);
      await expect(page.locator(readySelector)).toBeVisible();
      await assertViewportReflow(page, 320);
    }
  });

  test('scaffold buyer UI displays quote terms and second delivery before consent', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const consentSelector = `[${attribute.field}="${field.terms_accepted}"]`;
    const submitSelector = `[${attribute.action}="${action.place_order}"]`;

    // Case 1: one-time consent_required quote review matches offer.validate amounts and labels before consent.
    const oneTimeReply = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await page.goto(`${baseURL}/api/fixtures/state/checkout.consent_required`);
    await fillCheckoutByKeyboard(page, `terms-one-${randomUUID()}@example.test`);
    const q1 = (await (await oneTimeReply).json()).value;
    await assertQuoteTermsPresented(page, {
      shippingText: formatStarterMoney(q1.shippingMinor, q1.currency),
      taxLabel: q1.taxIncluded === false ? 'Tax' : 'Tax included',
      taxText: formatStarterMoney(q1.taxMinor, q1.currency),
      totalText: formatStarterMoney(q1.totalMinor, q1.currency),
      consentSelector, submitSelector,
    });

    // The host prices each phase, including delivery, for the selection the buyer made.
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
    // Wait only now, so that an answer to the page before cannot be taken.
    const subReply = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await page.locator(consentSelector).check();
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    await fillCheckoutByKeyboard(page, `terms-sub-${randomUUID()}@example.test`);
    const q2 = (await (await subReply).json()).value;
    await assertQuoteTermsPresented(page, {
      shippingText: formatStarterMoney(q2.shippingMinor, q2.currency),
      taxLabel: 'Tax included',
      taxText: formatStarterMoney(q2.taxMinor, q2.currency),
      totalText: formatStarterMoney(q2.totalMinor, q2.currency),
      secondTotalText: formatStarterMoney(q2.renewalSchedule.nextTotalMinor, q2.currency),
      consentSelector, submitSelector,
    });
    expect(q2.renewalSchedule.nextTotalMinor).not.toBe(q2.totalMinor);
    await expect(page.locator('[data-regular-charge]')).toContainText(formatStarterMoney(q2.renewalSchedule.regularTotalMinor, q2.currency));
    await expect(page.locator('[data-rosca-disclosure-text]')).toBeVisible();
    await expect(page.locator('[data-rosca-disclosure-text]')).toHaveText(q2.renewalNotice.renderedDisclosure);
  });

  test('scaffold buyer UI separates the recurring net basis from tax on the first charge', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const { fixtureQuote } = await import('../host/fixture-quote.ts');
    const net = structuredClone(configurations[proof.configuration]!);
    net.purchase.taxBasis = 'tax_exclusive';
    net.quote.acquisition.enabled = false;
    const consentSelector = `[${attribute.field}="${field.terms_accepted}"]`;
    const submitSelector = `[${attribute.action}="${action.place_order}"]`;
    const review = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await page.route(`**${actionPath('offer.validate')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      const { cart, locale, postalCode } = route.request().postDataJSON();
      if (answer.ok && postalCode === '00-001') {
        // Simulate an addressed exclusive quote, keeping the session scope from the host.
        const addressed = await fixtureQuote(net, cart, Date.parse(answer.value.quote.taxEvidence.taxDate), 0,
          undefined, { locale, hasSubdivision: true });
        if (!addressed.ok) throw new Error(addressed.code);
        Object.assign(answer.value, addressed.value);
      }
      await route.fulfill({ response, json: answer });
    });
    await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
    await page.locator(consentSelector).check();
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    await fillCheckoutByKeyboard(page, `terms-net-${randomUUID()}@example.test`);
    const quote = (await (await review).json()).value;
    expect(quote.taxMinor).toBeGreaterThan(0);
    const basis = quote.totalMinor - quote.taxMinor;
    await assertQuoteTermsPresented(page, {
      shippingText: formatStarterMoney(quote.shippingMinor, quote.currency),
      taxLabel: 'Tax',
      taxText: formatStarterMoney(quote.taxMinor, quote.currency),
      totalText: formatStarterMoney(quote.totalMinor, quote.currency),
      secondTotalText: formatStarterMoney(basis, quote.currency) + ' + tax',
      consentSelector, submitSelector,
    });
    await expect(page.locator('[data-regular-charge]')).toHaveCount(0);
    await expect(page.locator('[data-rosca-disclosure-text]')).toHaveText(quote.renewalNotice.renderedDisclosure);
  });

  test('scaffold buyer UI displays order totals, card pair and fallback across valid and malformed cases', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    const config = configurations[proof.configuration]!;
    const locale = config.market.defaultLocale;
    const currency = config.market.currency;
    const customAmount = { amountMinor: 5723, currency };
    const formattedCustom = formatStarterMoney(5723, currency);
    const customTax = { amountMinor: 321, currency };
    const formattedCustomTax = formatStarterMoney(321, currency);

    // 1. Continuation & token-recovery positive amount + unavailable fallback.
    await page.route(`**${actionPath('checkout.read')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      if (answer.ok && answer.value) answer.value.total = customAmount;
      await route.fulfill({ response, json: answer });
    });
    await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
    await assertOrderTotalPresented(page, {
      containerSelector: 'section.payment-status',
      actionSelector: `[${attribute.action}="${action.retry_payment}"]`,
      expectedTotalText: formattedCustom,
    });
    await page.unroute(`**${actionPath('checkout.read')}`);

    // Unavailable/malformed minor/currency cases render Order total unavailable while keeping Retry payment usable.
    for (const badTotal of [
      undefined,
      { amountMinor: 12.5, currency },
      { amountMinor: -100, currency },
      { amountMinor: Number.MAX_SAFE_INTEGER + 1, currency },
      { amountMinor: 5723, currency: 'BAD' },
    ]) {
      await page.route(`**${actionPath('checkout.read')}`, async route => {
        const response = await route.fetch();
        const answer = await response.json();
        if (answer.ok && answer.value) {
          if (badTotal === undefined) delete answer.value.total;
          else answer.value.total = badTotal;
        }
        await route.fulfill({ response, json: answer });
      });
      await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
      await assertOrderTotalPresented(page, {
        containerSelector: 'section.payment-status',
        actionSelector: `[${attribute.action}="${action.retry_payment}"]`,
        unavailable: true,
      });
      await page.unroute(`**${actionPath('checkout.read')}`);
    }

    // 2. Embedded card with frozen custom total & tax vs unavailable card gate.
    await page.route(`**${actionPath('checkout.read')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      if (answer.ok && answer.value) {
        answer.value.total = customAmount;
        answer.value.tax = customTax;
      }
      await route.fulfill({ response, json: answer });
    });
    await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
    await assertOrderTotalPresented(page, {
      containerSelector: '[data-card-payment-element]',
      actionSelector: '[data-payment-element-mount]',
      isCard: true,
      expectedTotalText: formattedCustom,
      expectedCardTaxText: formattedCustomTax,
    });
    await page.unroute(`**${actionPath('checkout.read')}`);

    // Saved-order status with mismatched orderRef suppresses supplied amount -> Order total unavailable.
    await page.addInitScript(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)),
      { key: purchaseRecordKey(proof.configuration), saved: { orderRef: 'c'.repeat(64), token: 'rcv_' + 'd'.repeat(43) } });
    await page.route(`**${actionPath('checkout.read')}`, route => route.fulfill({
      json: { ok: true, value: { orderRef: 'f'.repeat(64), status: 'pending_payment', sandboxPayment: true, total: customAmount } },
    }));
    await page.route(`**${actionPath('checkout.payment')}`, route => route.fulfill({
      json: { ok: true, value: { orderRef: 'f'.repeat(64), attemptRef: null, state: null, paymentBlocked: false,
        canTokenPay: true, continuationAvailable: true, methodKey: null, canInlineRetry: false } },
    }));
    const mismatchRead = page.waitForResponse(response => response.url().endsWith(actionPath('checkout.read')));
    await page.goto(`${baseURL}${routes.checkout[locale]}/status`);
    await mismatchRead;
    await expect(page.locator('main h1')).toHaveText('Payment status');
    await expect(page.locator('section.payment-status')).toContainText('This order cannot be paid here. Check your account for payment options.');
    await expect(page.locator('section.payment-status code')).toHaveCount(0);
    await expect(page.locator('[data-payment-details] pre, pre.details')).toHaveCount(0);
    await expect(page.locator('[data-order-total]')).toHaveCount(0);
    await expect(page.locator('[data-card-payment-total]')).toHaveCount(0);
    await expect(page.locator(`[${storefrontAnchor.attribute.action}="${storefrontAnchor.action.continue_payment}"]`)).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('57');
  });

  test('scaffold buyer UI rejects planted defect: missing_stylesheet', async ({ page, baseURL, browser }) => {
    const locale = configurations[proof.configuration]!.market.defaultLocale;
    await page.goto(`${baseURL}${routes.checkout[locale]}`);
    await assertServedScaffoldStyle(page);
    const unstyledContext = await browser.newContext();
    try {
      const unstyledPage = await unstyledContext.newPage();
      await unstyledPage.route(`**${ownedAssetPrefix}/**/*.css`, route => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
      await unstyledPage.goto(`${baseURL}${routes.checkout[locale]}`);
      await assertRejectsControl(() => assertServedScaffoldStyle(unstyledPage));
    } finally {
      await unstyledContext.close();
    }
  });

  test('scaffold buyer UI rejects planted defect: suppressed_focus_outline', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
    const retry = `[${attribute.action}="${action.retry_payment}"]`;
    await expect(page.locator(retry)).toBeVisible();
    await tabToLocator(page, retry);
    await assertFocusVisibleRing(page, retry);
    await page.addStyleTag({ content: '*:focus, *:focus-visible { outline: none !important; }' });
    await assertRejectsControl(() => assertFocusVisibleRing(page, retry));
  });

  test('scaffold buyer UI rejects planted defect: wide_overflow_and_clipping', async ({ page, baseURL }) => {
    const { action, attribute } = storefrontAnchor;
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
    await expect(page.locator(`[${attribute.action}="${action.retry_payment}"]`)).toBeVisible();
    await assertViewportReflow(page, 320);
    await page.addStyleTag({ content: 'section.payment-status { min-width: 600px !important; }' });
    await assertRejectsControl(() => assertViewportReflow(page, 320));

    await page.goto(`${baseURL}/api/fixtures/state/checkout.declined`);
    await expect(page.locator(`[${attribute.action}="${action.retry_payment}"]`)).toBeVisible();
    await assertViewportReflow(page, 320);
    await page.addStyleTag({ content: 'section.payment-status { overflow: hidden !important; max-width: 80px !important; } section.payment-status button { min-width: 240px !important; max-width: none !important; }' });
    await assertRejectsControl(() => assertViewportReflow(page, 320));
  });

  test('scaffold buyer UI rejects a link with one obscured line', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.setContent('<p style="font:16px/24px monospace;width:17ch">Read our <a href="#terms">store’s terms</a></p>');
    await assertViewportReflow(page, 320);
    const fragments = await page.locator('a').evaluate(link => {
      const parts = link.getClientRects();
      const last = parts[parts.length - 1]!;
      const cover = document.createElement('span');
      Object.assign(cover.style, { position: 'fixed', left: last.left + 'px', top: last.top + 'px',
        width: last.width + 'px', height: last.height + 'px', background: 'white' });
      document.body.append(cover);
      return parts.length;
    });
    expect(fragments).toBe(2);
    await expect(assertViewportReflow(page, 320)).rejects.toThrow(/control fragment obscured/u);
  });

  test('scaffold buyer UI rejects planted defect: hidden_quote_terms_and_consent', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const quoteReply = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await page.goto(`${baseURL}/api/fixtures/state/checkout.consent_required`);
    await fillCheckoutByKeyboard(page, `defect-quote-${randomUUID()}@example.test`);
    const q = (await (await quoteReply).json()).value;
    const termsOptions = {
      shippingText: formatStarterMoney(q.shippingMinor, q.currency),
      taxLabel: q.taxIncluded === false ? 'Tax' as const : 'Tax included' as const,
      taxText: formatStarterMoney(q.taxMinor, q.currency),
      totalText: formatStarterMoney(q.totalMinor, q.currency),
      consentSelector: `[${attribute.field}="${field.terms_accepted}"]`,
      submitSelector: `[${attribute.action}="${action.place_order}"]`,
    };
    await assertQuoteTermsPresented(page, termsOptions);
    const boundedTerms = { ...termsOptions, timeoutMs: 1_500 };
    for (const hiddenSelector of ['[data-quote-shipping]', '[data-openlup-value="tax_amount"]', '[data-openlup-value="payable_total"]']) {
      const styleTag = await page.addStyleTag({ content: `${hiddenSelector} { display: none !important; }` });
      await assertRejectsControl(() => assertQuoteTermsPresented(page, boundedTerms));
      await styleTag.evaluate(node => { if (node instanceof Element) node.remove(); });
    }
    await page.evaluate(() => {
      document.querySelector('[data-openlup-value="payable_total"]')?.remove();
    });
    await assertRejectsControl(() => assertQuoteTermsPresented(page, boundedTerms));

    await page.evaluate(() => localStorage.clear());
    await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
    // Wait only now, so that an answer to the page before cannot be taken.
    const subReply = page.waitForResponse(response => response.url().endsWith(actionPath('offer.validate'))
      && response.request().postDataJSON().postalCode === '00-001');
    await page.locator(`[${attribute.field}="${field.terms_accepted}"]`).check();
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    await fillCheckoutByKeyboard(page, `defect-sub-${randomUUID()}@example.test`);
    const subQuote = (await (await subReply).json()).value;
    const subTermsOptions = {
      shippingText: formatStarterMoney(subQuote.shippingMinor, subQuote.currency),
      taxLabel: subQuote.taxIncluded === false ? 'Tax' as const : 'Tax included' as const,
      taxText: formatStarterMoney(subQuote.taxMinor, subQuote.currency),
      totalText: formatStarterMoney(subQuote.totalMinor, subQuote.currency),
      secondTotalText: formatStarterMoney(subQuote.renewalSchedule.nextTotalMinor, subQuote.currency),
      consentSelector: termsOptions.consentSelector,
      submitSelector: termsOptions.submitSelector,
    };
    await assertQuoteTermsPresented(page, subTermsOptions);
    for (const hiddenCss of [
      '[data-openlup-value="recurring_total"] { display: none !important; }',
      '[data-openlup-value="recurring_total"] { opacity: 0 !important; }',
      '[data-openlup-value="recurring_total"] { color: transparent !important; }',
      '[data-openlup-value="recurring_total"] { transform: translateX(-9999px) !important; }',
    ]) {
      const styleTag = await page.addStyleTag({ content: hiddenCss });
      await assertRejectsControl(() => assertQuoteTermsPresented(page, { ...subTermsOptions, timeoutMs: 1_500 }));
      await styleTag.evaluate(node => { if (node instanceof Element) node.remove(); });
    }
  });

  test('scaffold buyer UI rejects planted defect: hidden_order_total_or_tax', async ({ page, baseURL }) => {
    const currency = configurations[proof.configuration]!.market.currency;
    const customAmount = { amountMinor: 5723, currency };
    const customTax = { amountMinor: 321, currency };
    await page.route(`**${actionPath('checkout.read')}`, async route => {
      const response = await route.fetch();
      const answer = await response.json();
      if (answer.ok && answer.value) {
        answer.value.total = customAmount;
        answer.value.tax = customTax;
      }
      await route.fulfill({ response, json: answer });
    });
    try {
      const cardOptions = {
        containerSelector: '[data-card-payment-element]',
        actionSelector: '[data-payment-element-mount]',
        isCard: true,
        expectedTotalText: formatStarterMoney(customAmount.amountMinor, currency),
        expectedCardTaxText: formatStarterMoney(customTax.amountMinor, currency),
      };
      await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
      await assertOrderTotalPresented(page, cardOptions);
      await page.evaluate(() => { document.querySelector('[data-card-payment-total]')?.remove(); });
      await assertRejectsControl(() => assertOrderTotalPresented(page, cardOptions));

      await page.goto(`${baseURL}/api/fixtures/state/checkout.payment_form_ready`);
      await assertOrderTotalPresented(page, cardOptions);
      await page.evaluate(() => { document.querySelector('[data-order-tax]')?.remove(); });
      await assertRejectsControl(() => assertOrderTotalPresented(page, cardOptions));
    } finally {
      await page.unroute(`**${actionPath('checkout.read')}`);
    }
  });
}

for (const condition of ['enabled', 'disabled', 'moving'] as const) {
  test(`recovered payment offer must be actionable (${condition})`, async ({ page, baseURL }, info) => {
    test.skip(info.project.metadata.dataMode !== 'fixture' || Boolean(proof.client) || Boolean(externalTarget), 'The planted offer runs against the managed fixture client.');
    const width = proof.proofFile.widths[0]!;
    await page.setViewportSize({ width, height: 900 });
    const scenario = storeScenario(storefrontScenarios.find(item => item.id === 'lost_response_reload')!, configurations[proof.configuration])!;
    const session = fixtureScenarioSession(page, baseURL!, scenario.id, proof.configuration);
    const offer = '[data-openlup-action="continue_payment"]';
    let planted = false;
    let clicks = 0;
    let payments = 0;
    page.on('console', message => { if (message.text() === 'offer witness clicked') clicks += 1; });
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === actionPath('checkout.payment')) payments += 1;
    });
    const handle = {
      ...session.handle,
      async settled(...args: Parameters<typeof session.handle.settled>) {
        await session.handle.settled(...args);
        planted = await page.evaluate(({ offer, condition }) => {
          const control = document.querySelector<HTMLElement>(offer);
          if (!control || control.dataset.offerWitness === 'seen') return false;
          control.dataset.offerWitness = 'seen';
          control.addEventListener('click', event => {
            console.info('offer witness clicked');
            if (condition === 'disabled') event.preventDefault();
          });
          if (condition === 'disabled') {
            if (control instanceof HTMLButtonElement) control.disabled = true;
            else control.setAttribute('aria-disabled', 'true');
          }
          if (condition === 'moving') {
            control.animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(60px)' }],
              { duration: 317, iterations: Infinity, direction: 'alternate' });
          }
          return true;
        }, { offer, condition }) || planted;
      },
      async perform(...args: Parameters<typeof session.handle.perform>) {
        expect(args[0]).not.toMatchObject({ attribute: 'action', value: 'continue_payment' });
        return session.handle.perform(...args);
      },
    };
    const result = await runStorefrontScenario({
      ...storefrontRunnerOptions('fixture_preview'), scenario, profile: proof.configuration,
      width, page: handle, observer: session.observer, tier: 'fixture_preview',
      ...(condition === 'enabled' ? { adapter: { actions: { continue_payment: `${offer}:visible` } } } : {}),
      commands: { ...starterStorefrontCommands, create: proof.createCommand ?? starterStorefrontCommands.create },
      keyHeader: starterStorefrontKeyHeader,
      proofFile: proof.proofFile, build: identity.build, harness: identity.harness, ...(condition === 'enabled' ? {} : { timeoutMs: 1_500 }),
      runId: randomUUID(), clock: { now: () => Date.now() },
    });
    expect(planted).toBe(true);
    if (result.kind !== 'verdict') throw new Error('starter_storefront_run_stopped');
    expect(result.verdict.result).toBe(condition === 'enabled' ? 'passed' : 'not_run');
    expect(result.verdict.steps.every(({ ledger }) => ledger?.attempts === 0)).toBe(true);
    expect(clicks).toBe(0);
    expect(payments).toBe(0);
    if (condition !== 'enabled') {
      expect(result.verdict.findings).toContainEqual(expect.objectContaining({
        code: 'adapter_anchor_missing', step: 6, observed: expect.stringContaining('action:continue_payment'),
      }));
    }
  });
}
