import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseStorefrontProofFile } from '@openlup/platform/lifecycle';
import { createFixtureBindings, storefrontFixtureStates, storefrontScenarios,
  type StorefrontFixtureState, type StorefrontScenario } from '@openlup/platform/storefront/testing';
import { fixtureRefusal, fixtureStartupError, type StoreConfig } from '../shared/config.ts';
import { checkoutCompletionUrl, resolveRoute, routes } from '../shared/routes.ts';
import { fixtureActions } from './fixture-actions.ts';
import { fixtureQuote } from './fixture-quote.ts';
import { pendingBindings } from './bindings.ts';

const prefix = '/api/fixtures/';
export const fixtureObserverAddress = `${prefix}observer`;
export const fixtureScenarioAddress = (id: string) => `${prefix}scenario/${id}`;
const sessionCookie = 'openlup_fixture';
const sessionLimit = 256;
const proofPath = 'owned/storefront-proof.json';
const proofRecheck = 'Correct the proof file and restart the fixture host.';
const checkoutSelection = (state: StorefrontFixtureState) =>
  state.id === 'checkout.consent_required' || state.id === 'checkout.price_changed' || state.id === 'checkout.tax_added';
const openRecheck = 'Open the corrected fixture address.';
export function fixtureStateList() {
  return storefrontFixtureStates.map(({ id, surface, anchor, reach, scenarios, obligations, supersededBy }) => ({
    id, address: `${prefix}state/${id}`, surface, anchor, reach, scenarios, obligations, ...(supersededBy ? { supersededBy } : {}),
  }));
}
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

export async function readFixtureProof(proofFile = new URL(`../${proofPath}`, import.meta.url)) {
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
  const stateRefusal = (state: StorefrontFixtureState) => {
    if (state.id === 'checkout.tax_added' && config.purchase.taxBasis !== 'tax_exclusive') return fixtureRefusal('starter_fixture_tax_adapter_required',
      `${state.id} requires a tax quote.`, 'This state uses the fixture tax estimate for exclusive prices.',
      'Choose a tax-exclusive configuration or a compatible fixture state.', openRecheck);
  };
  const startupRefusal = initial ? stateRefusal(initial) : member('state', defaultState);
  if (startupRefusal) throw fixtureStartupError({ ...startupRefusal, recheck: 'Restart with a supported --fixture-default-state.' });
  const proof = await readFixtureProof(proofFile);
  const surfaces = proof.routes?.surfaces;
  const entries = proof.routes?.selectionEntry;
  if (!proof.configurations.includes(config.id) || !surfaces?.product || !surfaces.cart || !surfaces.checkout || !entries?.one_time) {
    throw fixtureStartupError(fixtureRefusal('starter_fixture_proof_routes_required',
      'The proof file lacks the active configuration or its fixture routes.', 'Fixture addresses resolve from the owned proof file.',
      'List the active configuration, the product, cart and checkout surfaces, and a one-time selection entry in the proof file.', proofRecheck));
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

  async function open(request: IncomingMessage, response: ServerResponse, url: URL, state: StorefrontFixtureState, scenario?: StorefrontScenario) {
    const usesCheckoutSelection = scenario !== undefined || checkoutSelection(state);
    const mode = scenario?.purchaseMode ?? 'one_time';
    const entry = entries?.[mode];
    if ((usesCheckoutSelection || state.reach === 'selection') && !entry) {
      reply(response, 409, fixtureRefusal('starter_fixture_selection_entry_required', `No selection entry is defined for ${mode}.`,
        'The checkout uses the store selection entry to build the cart.', `Add routes.selectionEntry.${mode} to ${proofPath}.`, proofRecheck));
      return;
    }
    const sessionId = randomUUID();
    const script = createFixtureBindings({
      ...(scenario === undefined ? { state: state.id } : { scenario: scenario.id }),
      clock: { now: () => state.clock }, identifierSeed: scenario?.id ?? state.seed,
      changedPayloadPolicy: proof.changedPayloadPolicy === 'update_in_place' ? 'update_in_place' : 'refuse_changed',
    });
    const selection = scenario ? `scenario:${scenario.id}` : `state:${state.id}`;
    const actions = fixtureActions(script, sessionId, config, state.clock, state.id === 'checkout.handoff_resumed', selection);
    let target = new URL(state.surface === 'account' ? routes.account[config.market.defaultLocale] : surfaces![state.surface]!, url.origin);
    if (state.reach === 'selection') {
      target = new URL(entry!, url.origin);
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
    response.writeHead(303, { Location: target.href, 'Set-Cookie': `${name}=${sessionId}; Path=/; HttpOnly; ${cookiePolicy}` });
    response.end();
  }

  const defaultBindings = pendingBindings();
  const anonymousScope = createHash('sha256').update(JSON.stringify([config.id, null])).digest('hex');
  defaultBindings.actions['offer.validate'] = async input => {
    const result = await fixtureQuote(config, input.cart, initial!.clock);
    return result.ok && input.checkoutScope === true ? { ...result, value: { ...result.value, checkoutScope: anonymousScope } } : result;
  };
  return {
    frameAncestor,
    selection(request: IncomingMessage, origin: string) {
      const session = readSession(request, origin);
      return { bindings: session?.actions.bindings ?? defaultBindings, state: session?.state ?? initial!.id };
    },
    async route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
      if (request.method === 'GET' && url.pathname === '/' && !readSession(request, url.origin)) {
        await open(request, response, url, initial!);
        return true;
      }
      if (!url.pathname.startsWith(prefix)) return false;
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
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: true, value }));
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
        if (!scenario) reply(response, 404, member(kind, id));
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
