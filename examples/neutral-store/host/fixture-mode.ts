import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseStorefrontProofFile } from '@openlup/platform/lifecycle';
import { createFixtureBindings, storefrontFixtureStates, storefrontScenarios,
  type StorefrontFixtureState, type StorefrontScenario } from '@openlup/platform/storefront/testing';
import { applicationRoot } from '../client-unit.mjs';
import { fixtureRefusal, fixtureStartupError, type StoreConfig } from '../shared/config.ts';
import { checkoutCompletionUrl, resolveRoute, routes } from '../shared/routes.ts';
import { fixtureObserverAddress, fixtureScenarioAddress, fixtureStateList } from './fixture-states.ts';
import { fixtureActions } from './fixture-actions.ts';
import { minimumCart, sellsMode } from '../shared/subscription-offer.ts';

const prefix = '/api/fixtures/';
export { fixtureObserverAddress, fixtureScenarioAddress, fixtureStateList };
const sessionCookie = 'openlup_fixture';
const sessionLimit = 256;
const proofPath = 'owned/storefront-proof.json';
const proofRecheck = 'Correct the proof file and restart the fixture host.';
const checkoutSelection = (state: StorefrontFixtureState) =>
  state.id === 'checkout.consent_required' || state.id === 'checkout.price_changed' || state.id === 'checkout.tax_added';
const subscriptionState = (state: StorefrontFixtureState) => state.id === 'cart.disclosures_and_consent'
  || state.id === 'cart.sign_in_before_recurring_assent' || state.id === 'cart.mode_switch_conflict';
const openRecheck = 'Open the corrected fixture address.';
const member = (kind: 'state' | 'scenario', id: string) =>
  fixtureRefusal(kind === 'state' ? 'starter_fixture_state_unknown' : 'starter_fixture_scenario_unknown',
  `No fixture ${kind} has id ${JSON.stringify(id.slice(0, 100))}.`, 'The fixture host accepts published fixture names.',
  `Choose an id from ${kind === 'state' ? 'storefrontFixtureStates' : 'storefrontScenarios'}.`, openRecheck);
const expiredSession = () => fixtureRefusal('starter_fixture_session_required', 'No active fixture session matched the cookie.',
  'Fixture sessions belong to one browser session and host origin.', 'Open a fixture state or scenario address first.', openRecheck);

function cookieFrom(request: IncomingMessage, name: string) {
  const values = request.headers.cookie?.split(';').map(value => value.trim()).filter(value => value.startsWith(name + '='));
  return values?.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
}

export async function readFixtureProof(proofFile: URL | string = pathToFileURL(resolve(applicationRoot, proofPath))) {
  const bytes = await readFile(proofFile, 'utf8').catch(() => {
    throw fixtureStartupError(fixtureRefusal('starter_fixture_proof_unreadable', `${proofPath} could not be read.`,
      'Fixture addresses use the routes in the store proof file.', `Make ${proofPath} readable.`, proofRecheck));
  });
  const parsed = parseStorefrontProofFile(bytes);
  if (!parsed.ok) throw fixtureStartupError({ ...parsed.refusal, recheck: proofRecheck });
  return parsed.proofFile;
}

export async function createFixtureHost(config: StoreConfig, defaultState = 'browse.default',
  proofFile?: URL,
  { frameAncestor, separateOriginCookies = false }: { frameAncestor?: string; separateOriginCookies?: boolean } = {}) {
  const initial = storefrontFixtureStates.find(({ id }) => id === defaultState);
  // A store without one-time sales opens one-time states and scenarios with its subscription cart.
  const defaultMode = sellsMode(config, 'one_time') ? 'one_time' : 'subscription';
  const modeRefusal = (mode: 'one_time' | 'subscription', id: string) => sellsMode(config, mode) ? undefined
    : fixtureRefusal('starter_fixture_selection_entry_required', `${id} needs a subscription, and ${config.id} sells none.`,
      'Only a product that permits subscription purchases can open this cart.',
      'Choose a fixture address for one-time purchases, or permit subscription purchases of a product.', openRecheck);
  const stateRefusal = (state: StorefrontFixtureState) => {
    if (state.id === 'checkout.tax_added' && config.purchase.taxBasis !== 'tax_exclusive') return fixtureRefusal('starter_fixture_tax_adapter_required',
      `${state.id} requires a tax quote.`, 'This state uses the fixture tax estimate for exclusive prices.',
      'Choose a tax-exclusive configuration or a compatible fixture state.', openRecheck);
    if (subscriptionState(state)) return modeRefusal('subscription', state.id);
  };
  const startupRefusal = initial ? stateRefusal(initial) : member('state', defaultState);
  if (startupRefusal) throw fixtureStartupError({ ...startupRefusal, recheck: 'Restart with a supported --fixture-default-state.' });
  // The preview sells only the configured products. A bundle or a version 2 cart, which adds up both modes and several
  // renewal intervals, can reach a minimum that no cart in one mode reaches.
  if (config.offer.purchaseSelectionVersion !== 2 && !config.offer.bundleOffers?.length
    && !(['one_time', 'subscription'] as const).some(mode => minimumCart(config.offer, config.subscriptionOffers.classic, mode))) {
    throw fixtureStartupError(fixtureRefusal('starter_fixture_minimum_unreachable',
      `No cart of the products in ${config.id} reaches its minimum order.`, 'The preview sells only the configured products, and every cart would be refused.',
      'In the owned configuration, lower offer.minUnits or the subscription minimum, raise offer.maxUnits, or permit more products or quantities in a purchase mode.',
      'Restart the fixture preview.'));
  }
  const proof = await readFixtureProof(proofFile);
  const surfaces = proof.routes?.surfaces;
  const entries = proof.routes?.selectionEntry;
  if (!proof.configurations.includes(config.id) || !surfaces?.product || !surfaces.cart || !surfaces.checkout || !entries?.[defaultMode]) {
    throw fixtureStartupError(fixtureRefusal('starter_fixture_proof_routes_required',
      'The proof file lacks the active configuration or its fixture routes.', 'Fixture addresses resolve from the owned proof file.',
      `List the active configuration, the product, cart and checkout surfaces, and a ${defaultMode === 'one_time' ? 'one-time' : 'subscription'} selection entry in the proof file.`, proofRecheck));
  }

  type Session = { origin: string; state: string; script: ReturnType<typeof createFixtureBindings>; actions: ReturnType<typeof fixtureActions> };
  const sessions = new Map<string, Session>();
  // Browsers share host cookies across ports. With multiple previews, give each origin a distinct name.
  const cookieName = (origin: string) => separateOriginCookies
    ? `${sessionCookie}_${createHash('sha256').update(origin).digest('hex').slice(0, 24)}` : sessionCookie;
  const readSession = (request: IncomingMessage, origin: string) => {
    const id = cookieFrom(request, cookieName(origin));
    const session = id === undefined ? undefined : sessions.get(id);
    return session?.origin === origin ? session : undefined;
  };
  const reply = (response: ServerResponse, status: number, finding: ReturnType<typeof fixtureRefusal>) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ ok: false, ...finding }));
  };

  async function readJsonBody(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > 64 * 1024) return { ok: false as const, error: 'too_large' as const };
      chunks.push(buffer);
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ok: true as const, value: parsed as Record<string, unknown> }
        : { ok: false as const, error: 'invalid' as const };
    } catch { return { ok: false as const, error: 'invalid' as const }; }
  }

  async function stageSession(request: IncomingMessage, response: ServerResponse, url: URL, state: StorefrontFixtureState, scenario?: StorefrontScenario) {
    const usesCheckoutSelection = scenario !== undefined || checkoutSelection(state);
    const mode = scenario?.purchaseMode === 'subscription' || (!scenario && subscriptionState(state)) ? 'subscription' : defaultMode;
    const entry = entries?.[mode];
    if ((usesCheckoutSelection || state.reach === 'selection') && !entry) {
      reply(response, 409, fixtureRefusal('starter_fixture_selection_entry_required', `No selection entry is defined for ${mode}.`,
        'The checkout uses the store selection entry to build the cart.', `Add routes.selectionEntry.${mode} to ${proofPath}.`, proofRecheck));
      return undefined;
    }
    const sessionId = randomUUID();
    const script = createFixtureBindings({
      ...(scenario === undefined ? { state: state.id } : { scenario: scenario.id }),
      clock: { now: () => state.clock }, identifierSeed: scenario?.id ?? state.seed,
      changedPayloadPolicy: proof.changedPayloadPolicy === 'update_in_place' ? 'update_in_place' : 'refuse_changed',
    });
    const selection = scenario ? `scenario:${scenario.id}` : `state:${state.id}`;
    const timeline = !scenario && state.id === 'account.signed_in' ? url.searchParams.get('timeline') ?? undefined : undefined;
    const actions = fixtureActions(script, sessionId, config, state.clock, state.id === 'checkout.handoff_resumed', selection, timeline);
    let target = new URL(state.surface === 'account' ? routes.account[config.market.defaultLocale] : surfaces![state.surface]!, url.origin);
    if (state.reach === 'selection') {
      target = new URL(entry!, url.origin);
    } else if (state.surface === 'cart' && state.id.startsWith('cart.')) {
      if (state.id !== 'cart.empty_selection' && entry) target = new URL(entry, url.origin);
    } else if (state.surface === 'checkout') {
      if (usesCheckoutSelection) {
        target.search = new URL(entry!, url.origin).search;
      } else {
        const { locale } = resolveRoute(target.pathname, config.market);
        target = checkoutCompletionUrl(url.origin, locale, await actions.stage(state.id));
      }
    }
    const name = cookieName(url.origin);
    const prior = cookieFrom(request, name);
    if (prior !== undefined && readSession(request, url.origin)) sessions.delete(prior);
    if (sessions.size >= sessionLimit) sessions.delete(sessions.keys().next().value!);
    sessions.set(sessionId, { origin: url.origin, state: state.id, script, actions });
    const secure = url.protocol === 'https:' ? '; Secure' : '';
    const cookiePolicy = frameAncestor ? 'SameSite=None; Secure; Partitioned' : `SameSite=Lax${secure}`;
    return { target, setCookie: `${name}=${sessionId}; Path=/; HttpOnly; ${cookiePolicy}` };
  }

  async function open(request: IncomingMessage, response: ServerResponse, url: URL, state: StorefrontFixtureState, scenario?: StorefrontScenario) {
    const staged = await stageSession(request, response, url, state, scenario);
    if (!staged) return;
    response.writeHead(303, { Location: staged.target.href, 'Set-Cookie': staged.setCookie });
    response.end();
  }

  const defaultScript = createFixtureBindings({
    state: initial!.id,
    clock: { now: () => initial!.clock },
    identifierSeed: initial!.seed,
    changedPayloadPolicy: proof.changedPayloadPolicy === 'update_in_place' ? 'update_in_place' : 'refuse_changed',
  });
  const defaultActions = fixtureActions(defaultScript, `default:${initial!.id}`, config, initial!.clock, false, `state:${initial!.id}`, undefined, { includeCheckoutScope: false, isolateOrders: true });
  return {
    frameAncestor,
    selection(request: IncomingMessage, origin: string) {
      const session = readSession(request, origin);
      return { bindings: session?.actions.bindings ?? defaultActions.bindings, state: session?.state ?? initial!.id,
        hasCheckoutSession: session !== undefined };
    },
    async route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
      if (request.method === 'GET' && url.pathname === '/' && !readSession(request, url.origin)) {
        await open(request, response, url, initial!);
        return true;
      }
      if (!url.pathname.startsWith(prefix)) return false;
      if (url.pathname === `${prefix}states`) {
        if (request.method !== 'GET') {
          response.writeHead(405, { Allow: 'GET' }).end();
          return true;
        }
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ ok: true, states: fixtureStateList() }));
        return true;
      }
      if (url.pathname === `${prefix}state`) {
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end();
          return true;
        }
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok) {
          reply(response, bodyResult.error === 'too_large' ? 413 : 400, fixtureRefusal('starter_fixture_state_request_invalid',
            bodyResult.error === 'too_large' ? 'The fixture state request exceeded the body size cap.' : 'The fixture state request body was not a JSON object.',
            'Fixture state switching accepts a JSON object naming the target state.', 'Send `{ "stateId": "<id>" }` as JSON.', openRecheck));
          return true;
        }
        const id = typeof bodyResult.value.stateId === 'string' ? bodyResult.value.stateId
          : typeof bodyResult.value.id === 'string' ? bodyResult.value.id : undefined;
        if (!id) {
          reply(response, 400, fixtureRefusal('starter_fixture_state_request_invalid', 'The fixture state request is missing `stateId`.',
            'Fixture state switching requires a string fixture state id.', 'Send `{ "stateId": "<id>" }` from `/api/fixtures/states`.', openRecheck));
          return true;
        }
        const state = storefrontFixtureStates.find(value => value.id === id);
        const finding = state ? stateRefusal(state) : member('state', id);
        if (finding) { reply(response, state ? 409 : 404, finding); return true; }
        const staged = await stageSession(request, response, url, state!);
        if (!staged) return true;
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': staged.setCookie })
          .end(JSON.stringify({
            ok: true, id: state!.id, state: state!.id, address: `${prefix}state/${state!.id}`,
            target: `${staged.target.pathname}${staged.target.search}`,
            surface: state!.surface, anchor: state!.anchor, reach: state!.reach,
          }));
        return true;
      }
      if (url.pathname === `${prefix}outcome`) {
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end();
          return true;
        }
        const session = readSession(request, url.origin);
        if (!session) { reply(response, 404, expiredSession()); return true; }
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok || typeof bodyResult.value.outcome !== 'string' || typeof bodyResult.value.subject !== 'string') {
          reply(response, 400, fixtureRefusal('starter_fixture_state_request_invalid',
            'The fixture outcome request requires JSON `{ outcome, subject }`.',
            'Fixture outcomes are driven with explicit outcome names and subject identifiers.',
            'Send `{ "outcome": "<name>", "subject": "<email>" }` as JSON.', openRecheck));
          return true;
        }
        try {
          await session.actions.produceOutcome(bodyResult.value.outcome, bodyResult.value.subject);
        } catch {
          reply(response, 409, fixtureRefusal('storefront_fixture_outcome_refused',
            `Fixture outcome ${JSON.stringify(bodyResult.value.outcome)} could not be produced.`,
            'The active fixture script did not admit that outcome at this step.',
            'Select a matching scenario and trigger its scripted outcomes in order.', openRecheck));
          return true;
        }
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ ok: true, outcome: bodyResult.value.outcome }));
        return true;
      }
      if (url.pathname === `${prefix}resolve`) {
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end();
          return true;
        }
        const session = readSession(request, url.origin);
        if (!session) { reply(response, 404, expiredSession()); return true; }
        const bodyResult = await readJsonBody(request);
        if (!bodyResult.ok || typeof bodyResult.value.action !== 'string') {
          reply(response, 400, fixtureRefusal('starter_fixture_state_request_invalid',
            'The fixture resolution request requires JSON `{ action }`.',
            'Fixture pre-checkout resolutions name a valid anchor action.',
            'Send `{ "action": "<name>" }` as JSON.', openRecheck));
          return true;
        }
        session.actions.resolveOutcome(bodyResult.value.action);
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ ok: true, action: bodyResult.value.action }));
        return true;
      }
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET' }).end();
        return true;
      }
      const path = url.pathname.slice(prefix.length);
      if (url.pathname === fixtureObserverAddress) {
        const session = readSession(request, url.origin);
        const subjects = url.searchParams.getAll('subject');
        if (!session) reply(response, 404, expiredSession());
        else if (subjects.length !== 1 || !subjects[0]?.trim()) {
          reply(response, 400, fixtureRefusal('starter_fixture_subject_required', 'The observer request needs one non-empty subject.',
            'The fixture ledger is keyed by subject.', 'Supply the checkout email in one subject query parameter.', openRecheck));
        } else {
          const value = await session.script.observer.ledger(subjects[0].trim().toLowerCase());
          const deliveredOtps = session.actions.deliveredFixtureOtps.filter(entry => entry.email === subjects[0]!.trim().toLowerCase());
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
            .end(JSON.stringify({ ok: true, value: deliveredOtps.length > 0 ? { ...value, deliveredOtps } : value }));
        }
        return true;
      }
      const [kind, id, ...extra] = path.split('/');
      if (id && extra.length === 0 && kind === 'state') {
        const state = storefrontFixtureStates.find(value => value.id === id);
        const finding = state ? stateRefusal(state) : member(kind, id);
        if (finding) reply(response, state ? 409 : 404, finding);
        else await open(request, response, url, state!);
      } else if (id && extra.length === 0 && kind === 'scenario') {
        const scenario = storefrontScenarios.find(value => value.id === id);
        const finding = !scenario ? member(kind, id) : scenario.purchaseMode === 'subscription' ? modeRefusal('subscription', scenario.id) : undefined;
        if (!scenario || finding) reply(response, scenario ? 409 : 404, finding!);
        else {
          const selection = storefrontFixtureStates.find(state => state.reach === 'selection' && state.scenarios.includes(scenario.id))!;
          await open(request, response, url, selection, scenario);
        }
      } else {
        response.writeHead(404).end();
      }
      return true;
    },
  };
}
