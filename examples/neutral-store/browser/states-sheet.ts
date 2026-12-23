import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPageHandle, runStorefrontScenario, storefrontScenarios, type StorefrontScenario } from '@openlup/platform/storefront/testing';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { errors, type Browser } from '@playwright/test';
import { fixtureStateList } from '../host/fixture-mode.ts';
import { isInstallationRefusal, refusal } from '../shared/refusals.ts';
import { fixtureScenarioSession, readStorefrontProof, startFixtureHost, summaryClientDigest, starterStorefrontCommands, starterStorefrontKeyHeader, storefrontBuildIdentity,
  storefrontProofReadiness, storeScenario } from './storefront-proof-kit.ts';

const directory = '.context/storefront-states';
const tier = 'fixture_preview';
const fixtureMarker = 'x-openlup-data-mode';
const widths = [320, 1280];
type State = ReturnType<typeof fixtureStateList>[number];
type Capture = { screenshot: Buffer | null; anchors: readonly string[]; warning?: string };
type SheetCapture = { width: number; screenshot: string | null; warnings: string[] };
type SheetState = Pick<State, 'id' | 'surface' | 'obligations'> & { captures: SheetCapture[] };

export function assertFixtureMarker(marker: string | null | undefined) {
  if (marker === 'fixture') return;
  throw refusal('starter_states_sheet_fixture_required', fixtureMarker, 'The HTTP response does not carry the fixture marker.',
    'The state sheet only captures fixture hosts.', 'Use the starter host with --data-mode fixture.', 'Run `npm run states:sheet` again.');
}

const html = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export async function writeStatesSheet(root: string, identity: Awaited<ReturnType<typeof storefrontBuildIdentity>>,
  capture: (state: State, width: number, scenario: StorefrontScenario | undefined) => Promise<Capture>): Promise<number> {
  const clientDigest = summaryClientDigest(identity);
  const { clients } = identity.build;
  const output = join(root, directory);
  await mkdir(output, { recursive: true });
  const states: SheetState[] = [];
  for (const state of fixtureStateList()) {
    const { id, surface, obligations } = state;
    const scenario = state.reach === 'driven' ? storefrontScenarios.find(item => state.scenarios.includes(item.id) &&
      item.steps.some(step => step.kind === 'expect' && step.state === state.anchor)) : undefined;
    const captures: SheetCapture[] = [];
    for (const width of widths) {
      const { screenshot, anchors, warning } = state.reach === 'driven' && !scenario
        ? { screenshot: null, anchors: [], warning: 'No runner scenario reaches this state.' }
        : await capture(state, width, scenario);
      const warnings = warning ? [warning] : [];
      const missingStateAnchor = state.anchor !== null && !anchors.includes(`state:${state.anchor}`);
      if (missingStateAnchor) warnings.push(`Expected state anchor is missing or hidden (${state.anchor}).`);
      for (const { fact, offers } of obligations) {
        if (missingStateAnchor) warnings.push(`No visible anchor for the required fact. ${fact}`);
        for (const action of offers) {
          if (!anchors.includes(`action:${action}`)) warnings.push(`Required action anchor is missing or hidden (${action}).`);
        }
      }
      const file = `${id}.${width}.png`;
      if (screenshot) await writeFile(join(output, file), screenshot);
      else await rm(join(output, file), { force: true });
      captures.push({ width, screenshot: screenshot ? file : null, warnings });
    }
    states.push({ id, surface, obligations, captures });
  }
  const sections = [...new Set(states.map(state => state.surface))].map(surface =>
    `<section><h2>${html(surface)}</h2>${states.filter(state => state.surface === surface).map(({ id, obligations, captures }) => `
<article><h3>${html(id)}</h3><ul>${obligations.map(({ fact, offers, authority }) =>
      `<li>${html(fact)} (${html(authority)})${offers.length ? ` Offers ${html(offers.join(', '))}.` : ''}</li>`).join('')}</ul>
${captures.map(({ width, screenshot, warnings }) => `<h4>${width} px</h4>
${warnings.length ? `<ul>${warnings.map(warning => `<li>${html(warning)}</li>`).join('')}</ul>` : ''}
${screenshot ? `<a href="${html(screenshot)}"><img loading="lazy" src="${html(screenshot)}" alt="${html(id)} at ${width} px"></a>` : '<p>Screenshot unavailable.</p>'}`).join('')}
</article>`).join('')}</section>`);
  const { sellStatus, readiness } = storefrontProofReadiness(tier);
  await writeFile(join(output, 'index.html'), `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Storefront fixture states</title><style>body{font-family:system-ui;margin:1.5rem}img{max-width:100%;height:auto}article{margin-block:2rem}</style>
<header><h1>Storefront fixture states</h1><p>Client digest <code>${html(clientDigest)}</code></p>
<ul>${clients.map(client => `<li>${html(client.name)} <code>${html(client.digest)}</code></li>`).join('')}</ul>
<p>${html(sellStatus)}</p><p>${html(readiness)}</p></header>
${sections.join('\n')}</html>\n`);
  await writeFile(join(output, 'index.json'), JSON.stringify({ tier, clientDigest, clients, sellStatus, readiness, states }, null, 2) + '\n');
  return 0;
}

function readQuoteAmounts({ waitForVisible, taxSelector, payableSelector }: {
  waitForVisible: boolean; taxSelector: string; payableSelector: string;
}) {
  const hasVisibleText = (element: Element, pattern: RegExp) => {
    if (!(element instanceof HTMLElement) || !element.checkVisibility({ visibilityProperty: true })) return false;
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && pattern.test(element.innerText);
  };
  const summary = '[data-checkout-quote-summary]';
  const taxRows = Array.from(document.querySelectorAll(`${summary} :is(${taxSelector})`));
  const taxVisible = taxRows.some(row =>
    Array.from(row.querySelectorAll('dt')).some(label => hasVisibleText(label, /\S/u)) &&
    Array.from(row.querySelectorAll('dd')).some(amount => hasVisibleText(amount, /[0-9]/u)));
  const payableMarkers = Array.from(document.querySelectorAll(`${summary} :is(${payableSelector})`));
  const payableVisible = payableMarkers.some(marker => {
    const amounts = Array.from(marker.querySelectorAll('dd'));
    return (amounts.length ? amounts : [marker]).some(amount => hasVisibleText(amount, /[0-9]/u));
  });
  if (waitForVisible && !(taxVisible && payableVisible)) return null;
  return { taxVisible, payableVisible, payableMarked: payableMarkers.length > 0 };
}

export async function captureState(browser: Browser, origin: string, proof: Awaited<ReturnType<typeof readStorefrontProof>>,
  identity: Awaited<ReturnType<typeof storefrontBuildIdentity>>, state: State, width: number, catalogued?: StorefrontScenario): Promise<Capture> {
  const scenario = catalogued && storeScenario(catalogued, proof.configurations?.[proof.configuration]);
  if (catalogued && !scenario) return { screenshot: null, anchors: [], warning: `${proof.configuration} sells no ${catalogued.purchaseMode} purchases.` };
  const context = await browser.newContext({ baseURL: origin, viewport: { width, height: 900 } });
  try {
    const page = await context.newPage();
    let warning: string | undefined;
    if (scenario) {
      const { handle, observer, outcomes } = fixtureScenarioSession(page, origin, scenario.id, proof.configuration);
      try {
        await runStorefrontScenario({ scenario, profile: proof.configuration, width, page: handle, observer, tier, outcomes,
          stopAt: `checkout.${state.anchor}`, commands: starterStorefrontCommands, keyHeader: starterStorefrontKeyHeader, proofFile: proof.proofFile,
          build: identity.build, harness: identity.harness, runId: randomUUID(), clock: { now: () => Date.now() } });
      } catch (error) {
        if (!(error instanceof TypeError) || !error.message.startsWith('storefront_stop_state_unreached:')) throw error;
        warning = 'The runner could not stop at this state.';
      }
      if (page.url() === 'about:blank') return { screenshot: null, anchors: [], warning: 'The runner did not reach a fixture page.' };
    } else {
      const response = await page.goto(state.address);
      assertFixtureMarker(response?.headers()[fixtureMarker]);
      if (response && !response.ok()) return { screenshot: null, anchors: [], warning: `The fixture address returned HTTP ${response.status()}.` };
    }
    const expected = [state.anchor ? `[${storefrontAnchor.attribute.state}="${state.anchor}"]` : 'main h1',
      ...state.obligations.flatMap(({ offers }) => offers.map(action => `[${storefrontAnchor.attribute.action}="${action}"]`))];
    await Promise.all(expected.map(selector => page.locator(selector).filter({ visible: true }).first()
      .waitFor({ state: 'visible', timeout: 5_000 }).catch((error: unknown) => {
        if (!(error instanceof errors.TimeoutError)) throw error;
      })));
    const anchors = await createPageHandle(page, { origin }).anchors();
    if (state.id === 'checkout.tax_added') {
      const taxSelector = `[data-quote-tax], [${storefrontAnchor.attribute.value}="${storefrontAnchor.value.tax_amount}"]`;
      const payableSelector = `[data-quote-payable], [${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`;
      try {
        await page.waitForFunction(readQuoteAmounts, { waitForVisible: true, taxSelector, payableSelector }, { timeout: 5_000 });
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        const amounts = await page.evaluate(readQuoteAmounts, { waitForVisible: false, taxSelector, payableSelector });
        if (!amounts?.taxVisible) return { screenshot: null, anchors, warning: 'The reviewed tax and payable amounts did not become visible.' };
        if (!amounts.payableVisible) {
          const warning = amounts.payableMarked
            ? `The marked payable amount is not visible at ${width} pixels. Show the quoted total inside the data-quote-payable element at this width.`
            : 'The quoted payable amount did not become visible. In checkoutSummary, put data-quote-payable on the row that renders the quoted total.';
          return { screenshot: null, anchors, warning };
        }
      }
    }
    const screenshot = await page.screenshot({ fullPage: true, animations: 'disabled', timeout: 10_000 });
    return { screenshot, anchors, ...(warning && { warning }) };
  } finally {
    await context.close();
  }
}

async function main(root: string): Promise<number> {
  const proof = await readStorefrontProof(root, tier);
  for (const script of ['build', 'build:fixture']) {
    const build = spawnSync('npm', ['run', script], { cwd: root, stdio: 'inherit' });
    if (build.error) throw build.error;
    if (build.status !== 0) return build.status ?? 1;
  }
  const identity = await storefrontBuildIdentity(root, proof, undefined, tier);
  const host = await startFixtureHost(root, proof.configuration);
  try {
    const response = await fetch(host.origin, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    assertFixtureMarker(response.headers.get(fixtureMarker));
    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch();
    try {
      const status = await writeStatesSheet(root, identity, (state, width, scenario) =>
        captureState(browser, host.origin, proof, identity, state, width, scenario));
      console.log(`Storefront state sheet written to ${directory}/index.html.`);
      console.log('Run openlup verify for sell status.');
      return status;
    } finally { await browser.close(); }
  } finally { await host.close(); }
}

if (import.meta.main) {
  const started = performance.now();
  try { process.exitCode = await main(process.cwd()); }
  catch (error) {
    if (isInstallationRefusal(error)) {
      console.error(`${error.code}\nObserved: ${error.observed}\nCause: ${error.causeText}\nFix: ${error.fix}\nRecheck: ${error.recheck}`);
    } else console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally { console.log(`Storefront state sheet elapsed time ${Math.round(performance.now() - started)} ms.`); }
}
