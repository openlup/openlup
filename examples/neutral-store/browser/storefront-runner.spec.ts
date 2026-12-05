// Both tiers drive the managed pages and run the catalogue's controls. The database tier retains one worker and
// resets its attempt quota. The fixture tier uses an independent scripted session for each clean and control run.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from 'node:process';
import pg from 'pg';
import { test, expect, type Page, type Response } from '@playwright/test';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createFixtureBindings, createPageHandle, runStorefrontScenario, storefrontFixtureStates, storefrontScenarios, type StorefrontObserver } from '@openlup/platform/storefront/testing';
import { ACQUISITION_TERMS_CAPABILITY, type CommerceQuoteV2 } from '@openlup/platform/pricing';
import {
  assertRunnerIsolates, createStarterLateAnswer, createStarterOutcomeDriver, expectedStorefrontResult, formatStorefrontProofSummary, judgeStorefrontVerdict,
  fixtureOutcomes, fixtureRecheck, fixtureScenarioSession, fixtureWidths, openStorefrontObserver, readStorefrontProof, recordStorefrontRun, shippedStorefrontProof, starterSandboxOutcomes,
  starterStorefrontCommands, storefrontBuildIdentity, storefrontRunnerOptions, storefrontTestTimeoutMs, summaryClientDigest, writeStorefrontVerdict,
  type StorefrontProof,
} from './storefront-proof-kit.ts';
import { purchaseRecordKey } from '../shared/storefront-bindings.ts';
import { installedAcquisitionPredecessors } from '../host/acquisition-predecessors.ts';
import { dispatchAction } from '../host/bindings.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { fixtureScenarioAddress } from '../host/fixture-mode.ts';
import { clientBuildHeader } from '../host/client-builds.ts';
import { createNativeQuoteService, quoteFailure } from '../host/quote-composition.ts';
import { configurations } from '../owned/store.config.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { actionPath } from '../shared/action-path.ts';
import { operationTypes } from '../shared/operation-types.ts';
import type { OfferQuote } from '../shared/offer.ts';

interface Material { id: string; baseURL: string; ownerUrl: string; state: string; runtimeUrl?: string }
const root = process.cwd();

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
    const declared = await readStorefrontProof(root, tier);
    const profile = fixture ? info.project.metadata.configuration : info.project.name;
    proof = typeof profile === 'string' && declared.proofFile.configurations.includes(profile)
      ? { ...declared, configuration: profile } : declared;
  } catch (error) { throw withFourParts(error); }
  if (!fixture && info.project.name !== proof.configuration) return;
  identity = await storefrontBuildIdentity(root, proof, fixture ? undefined : env.OPENLUP_STOREFRONT_PROOF_STATIC_ROOT || undefined, tier);
  const probe = await browser.newPage();
  try { assertRunnerIsolates(createPageHandle(probe), identity.harness.runnerVersion); } catch (error) { throw withFourParts(error); } finally { await probe.close(); }
  if (fixture) return;
  const entries: (Omit<Material, 'ownerUrl'> & { ownerUrl?: string; ownerUrlFile?: string })[] = JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const found = entries.find(row => row.id === proof.configuration);
  const ownerUrl = found?.ownerUrlFile ? (await readFile(found.ownerUrlFile, 'utf8')).trim() : found?.ownerUrl;
  if (!found || found.baseURL !== baseURL || !ownerUrl) throw new Error('starter_care_browser_fixture_required');
  material = { ...found, ownerUrl };
  // No scenario depends on the quota that earlier specs left in this installation.
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try { await owner.query('TRUNCATE public.commerce_checkout_attempt_ledger'); } finally { await owner.end(); }
  observer = await openStorefrontObserver(ownerUrl);
});
test.afterAll(async () => { await observer?.close(); observer = undefined; });

const fixtureProject = env.OPENLUP_STOREFRONT_FIXTURE_PROJECT === '1';
for (const mode of fixtureProject ? [] : ['one_time', 'subscription'] as const) {
  test(`storefront proof price parity ${mode}`, async ({ baseURL }, info) => {
    test.skip(info.project.name !== proof.configuration, `the storefront proof runs only in ${proof.configuration}`);
    const config = configurations[proof.configuration]!;
    test.skip(config.purchase.taxBasis === 'tax_exclusive', 'needs_provider: fixture mode refuses tax-exclusive checkout');
    const entry = proof.proofFile.routes?.selectionEntry?.[mode];
    expect(entry, `Set routes.selectionEntry.${mode} in the store proof file`).toBeDefined();
    const parsed = parseSelectionEntry(config, new URL(entry!, baseURL).searchParams);
    expect(parsed.kind === 'read' && parsed.candidate.mode, `The ${mode} selection entry must select ${mode} lines`).toBe(mode);
    if (parsed.kind !== 'read') return;
    const cart = parsed.candidate;
    const context = { config, commandKey: randomUUID(), actor: { customerRef: null, operatorRef: null } };
    // Both quotes use the same pricing instant and the same fresh buyer context.
    const clock = Date.now();
    const input = { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const state = storefrontFixtureStates.find(({ id }) => id === 'browse.default')!;
    const script = createFixtureBindings({ state: state.id, clock: { now: () => clock }, identifierSeed: state.seed });
    const { bindings } = fixtureActions(script, context.commandKey, config, clock, false);
    const fixture = await dispatchAction(bindings, 'offer.validate', input, context);
    const runtimeUrl = material.runtimeUrl ?? (await readFile(join(material.state, 'runtime-url'), 'utf8')).trim();
    const runtime = new pg.Pool({ connectionString: runtimeUrl });
    const quotes = createNativeQuoteService(runtime, installedAcquisitionPredecessors(), { current: randomBytes(32).toString('base64url') });
    const native = await quotes.quote(input, context, undefined, new Date(clock).toISOString())
      .then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, code: quoteFailure(error) }))
      .finally(() => runtime.end());
    const lineNames = cart.lines.map(({ sku }) => sku).join(', ');
    expect(fixture.ok, `${mode} ${lineNames}: fixture quote ${fixture.ok ? '' : fixture.code}`).toBe(true);
    expect(native.ok, `${mode} ${lineNames}: PostgreSQL quote ${native.ok ? '' : native.code}`).toBe(true);
    if (!fixture.ok || !native.ok) return;
    const fixtureView = fixture.value as OfferQuote & { quote: CommerceQuoteV2 };
    const fixtureQuote = fixtureView.quote;
    const nativeQuote = native.value.projection;
    for (const { sku, quantity } of cart.lines) {
      const actual = fixtureQuote.lines.find(line => line.sku === sku);
      const expected = nativeQuote.lines.find(line => line.sku === sku);
      expect(expected, `${mode} ${sku}: PostgreSQL line`).toBeDefined();
      expect(actual, `${mode} ${sku}: fixture amount differs from PostgreSQL`).toMatchObject({
        quantity, unitBasisMinor: expected!.unitMinor, preDiscountMinor: expected!.lineMinor,
      });
    }
    const deliveryMinor = fixtureQuote.deliveryBuckets.filter(bucket => bucket.kind === 'shipping')
      .flatMap(bucket => bucket.parts).reduce((sum, part) => sum + part.lineTotalMinor, 0);
    expect(deliveryMinor, `${mode}: delivery amount (shippingMinor)`).toBe(nativeQuote.shippingMinor);
    expect(fixtureView.discountMinor, `${mode}: discount (discountMinor)`).toBe(nativeQuote.discountMinor);
    expect(fixtureView.taxMinor, `${mode}: included VAT (taxMinor)`).toBe(native.value.snapshot.quote.taxTotal.amountMinor);
    expect({ amountMinor: fixtureQuote.payableMinor, currency: fixtureQuote.currency }, `${mode}: total (expectedTotal)`)
      .toStrictEqual(native.value.snapshot.quote.totalGross);
  });
}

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

function databaseSession(page: Page) {
  const handle = createPageHandle(page, { origin: material.baseURL });
  const credential = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? 'null') as { orderRef: string; token: string } | null,
    purchaseRecordKey(proof.configuration));
  const lateAnswer = createStarterLateAnswer({ request: page.request, baseURL: material.baseURL, ownerUrl: material.ownerUrl, credential });
  let lateAnswerChecked = false;
  const outcomes = createStarterOutcomeDriver(handle, { timeoutMs: 10_000, counter: page, async lateAnswer(subject) {
    if (!lateAnswerChecked) { lateAnswerChecked = true; await lateAnswerRefusesAnotherOrder(subject, credential); }
    await lateAnswer(subject);
  } });
  return { handle, observer: observer!.observer, outcomes };
}

for (const scenario of storefrontScenarios) {
  const widths = declaredWidths();
  for (const width of fixtureProject ? fixtureWidths(widths) : widths) {
    test(`storefront proof ${scenario.id} at ${String(width)}`, async ({ page, baseURL }, info) => {
      const fixture = info.project.metadata.dataMode === 'fixture';
      test.skip(!fixture && (!widths.includes(width) || info.project.name !== proof.configuration), `The database proof uses the declared configuration and widths.`);
      test.setTimeout(storefrontTestTimeoutMs(scenario));
      await page.setViewportSize({ width, height: 900 });
      const tier = fixture ? 'fixture_preview' : 'postgres_sandbox';
      const session = fixture ? fixtureScenarioSession(page, baseURL!, scenario.id, proof.configuration) : databaseSession(page);
      const runId = randomUUID();
      const documentBuilds: { path: string; build: string | null }[] = [];
      let documentBuild: string | null = null;
      const rememberBuild = (response: Response) => {
        if (response.request().resourceType() === 'document' && response.frame() === page.mainFrame()
          && ![301, 302, 303, 307, 308].includes(response.status()))
          documentBuild = response.headers()[clientBuildHeader] ?? null;
      };
      page.on('response', rememberBuild);
      const measuredPage = { ...session.handle, path() {
        const path = session.handle.path();
        if (path !== null) documentBuilds.push({ path, build: documentBuild });
        return path;
      } };
      const result = await runStorefrontScenario({
        ...storefrontRunnerOptions(tier),
        scenario, profile: proof.configuration, width, page: measuredPage, observer: session.observer, tier,
        commands: { ...starterStorefrontCommands, create: proof.createCommand ?? starterStorefrontCommands.create },
        proofFile: fixture ? { ...proof.proofFile, recheck: fixtureRecheck(scenario.id, width) } : proof.proofFile,
        build: identity.build, harness: identity.harness,
        runId, clock: { now: () => Date.now() },
        outcomes: session.outcomes,
      }).finally(() => { page.off('response', rememberBuild); });
      if (result.kind !== 'verdict') throw new Error('starter_storefront_run_stopped');
      const observed = documentBuilds.values();
      const verdict = { ...result.verdict, steps: result.verdict.steps.map(step => {
        if (step.path === null) return { ...step, clientBuild: null };
        const document = observed.next().value;
        return { ...step, clientBuild: document?.path === step.path ? document.build : null };
      }) };
      await writeStorefrontVerdict(root, verdict);
      const tag = env.OPENLUP_STOREFRONT_PROOF_RUN;
      if (tag) await recordStorefrontRun(root, tag, { runId, scenario: scenario.id, width, configuration: proof.configuration });
      const judgement = judgeStorefrontVerdict(expectedStorefrontResult(scenario, fixture ? fixtureOutcomes : Object.keys(starterSandboxOutcomes)), verdict,
        { runId, scenario: scenario.id, width, proof, identity, tier });
      const summary = formatStorefrontProofSummary([{ verdict, judgement }], { configuration: proof.configuration,
        clientDigest: summaryClientDigest(identity), ...(identity.ownedClientRoot ? { ownedRoot: identity.ownedClientRoot } : {}), tier, suppliedClient: !fixture && Boolean(env.OPENLUP_STOREFRONT_PROOF_STATIC_ROOT) });
      expect(judgement, summary).toEqual({ ok: true });
    });
  }
}

if (fixtureProject && env.OPENLUP_TEST_SCAFFOLD_BROWSER === '1') {
  test('scaffold sends a host-valid subscription create after displaying renewal terms', async ({ page, baseURL }) => {
    const { action, attribute, field } = storefrontAnchor;
    const input = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
    await page.goto(`${baseURL}${fixtureScenarioAddress('paid_pending_activation')}`);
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
    const body = operationTypes['checkout.create'].input.parse((await create).postDataJSON());
    expect(body.cart.mode).toBe('subscription');
    expect(body.acquisitionCapability).toBe(ACQUISITION_TERMS_CAPABILITY);
    expect(body.disclosureVersion).toMatch(/^rosca-arl-v1:/u);
    expect(body.renderedDisclosure).toBe(await page.locator('[data-rosca-disclosure-text]').textContent());
    const requested = operationTypes['offer.validate'].input.parse((await quote).postDataJSON());
    expect(body).toMatchObject(requested);
    const { acquisitionCapability: _absent, ...incomplete } = body;
    const refused = await page.request.post(`${baseURL}${actionPath('checkout.create')}`, {
      headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data: incomplete,
    });
    expect(await refused.json()).toMatchObject({ ok: false, code: 'acquisition_terms_capability_required' });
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
}
