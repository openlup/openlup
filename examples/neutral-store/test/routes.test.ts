import { market } from '../owned/market.config.ts';
import { copyKeys } from '../shared/copy-keys.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesClientPrefix } from '../client-unit.mjs';
import { exactClientPrefixes, matchesOwnedClientPrefix, messageDestinations, nonSsrOwnedPaths, resolveRoute, routes } from '../shared/routes.ts';
import { limitFor, nativeLimits } from '../shared/limits.ts';
import { operations, isOperation } from '../shared/api.ts';
import { copy } from '../owned/copy.ts';

test('accepted method setup and saved account draft limitations retain named actions', () => {
  assert.ok(nativeLimits.find(limit => limit.id === 'N6')!.actions.includes('setupPaymentMethod'));
  assert.ok(nativeLimits.find(limit => limit.id === 'N9')!.actions.includes('resumeAccountDraft'));
});

test('every message destination resolves in every configured locale without collisions', () => {
  const seen = new Set<string>();
  for (const [key, locales] of Object.entries(routes)) {
    for (const locale of market.locales) {
      assert.equal(seen.has(locales[locale]), false, locales[locale]);
      seen.add(locales[locale]);
      assert.deepEqual(resolveRoute(locales[locale]), { key, locale });
    }
  }
  for (const destination of messageDestinations) {
    for (const locale of market.locales) {
      const route = resolveRoute(routes[destination.route][locale]);
      assert.equal(route.key, destination.route);
      assert.equal(route.locale, locale);
    }
  }
});

test('malformed path encoding is an unknown page, never an exception', () => {
  assert.deepEqual(resolveRoute(`${routes.catalog[market.defaultLocale]}/%zz`), { key: 'notFound', locale: market.defaultLocale });
});

test('configured locales supply every copy key and every named-limit action', () => {
  for (const locale of market.locales) assert.deepEqual(Object.keys(copy[locale]).sort(), [...copyKeys].sort());
  assert.equal(nativeLimits.length, 14);
  for (const action of ['addNote', 'correctEmail'] as const) assert.equal(limitFor(action), undefined);
  for (const limit of nativeLimits) {
    assert.ok(limit.code.trim());
    for (const action of limit.actions) {
      for (const locale of market.locales) assert.ok(copy[locale][action]);
    }
  }
});


test('the partial account limit retains private views while billing and preferences are bound', () => {
  const limit = nativeLimits.find(limit => limit.id === 'N5')!;
  assert.equal(limit.code, 'starter_account_preferences_unavailable');
  assert.deepEqual(limit.actions, ['privateProfile', 'profileViews']);
});

test('operator select choices use copy keys present in every configured locale', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../client/pages/operator.ts', import.meta.url), 'utf8');
  function checkChoices(text: string): number {
    const choices = [...text.matchAll(/\{\s*value:\s*'[^']+',\s*text:\s*([^}]+)\}/g)];
    assert.ok(choices.length > 0, 'operator choices must be inspected');
    for (const choice of choices) {
      const key = /^context\.t\('([^']+)'\)\s*$/.exec(choice[1]!.trim())?.[1];
      assert.ok(key, 'operator option labels must use owned copy keys');
      for (const locale of market.locales) {
        assert.ok(Object.hasOwn(copy[locale], key), `${locale}: ${key}`);
        assert.ok(copy[locale][key as keyof typeof copy[typeof locale]].trim());
      }
    }
    return choices.length;
  }
  assert.equal(checkChoices(source), 12);
  // Negative witness: a wire value planted as visible text must be rejected.
  assert.throws(() => checkChoices(source.replace("context.t('reviewPublish')", "'publish'")), /owned copy keys/);
});


test('the message intake destination opens the operator partner panel; support is static', () => {
  assert.deepEqual(messageDestinations.find(item => item.id === 'T07-12'),
    { id: 'T07-12', route: 'admin', hash: 'partners' });
  assert.deepEqual(messageDestinations.find(item => item.id === 'T07-13'),
    { id: 'T07-13', route: 'support' });
  for (const path of ['/inquiry', '/zapytanie']) assert.equal(resolveRoute(path).key, 'notFound');
  assert.equal(operations.length, 126);
  assert.equal(isOperation('operator.exceptionsAssign'), true);
  assert.equal(isOperation('catalogue.demoTarget'), true);
  assert.equal(isOperation(['inquiry', 'submit'].join('.')), false);
});

test('editor routes and named limits distinguish API levers, absent demand policy, acquisition and publication fencing',() => {
  assert.equal(isOperation('subscription.preview'),true); assert.equal(isOperation('subscription.catalog'),true);
  assert.equal(nativeLimits.find(limit => limit.id === 'N8')!.code,'starter_subscription_resize_unconfigured');
  assert.equal(nativeLimits.find(limit => limit.id === 'N11')!.code,'starter_sized_acquisition_unavailable');
  assert.equal(nativeLimits.find(limit => limit.id === 'N12')!.code,'starter_sized_publication_fence_unavailable');
});

test('owned client route prefix and non-SSR path helpers preserve exact root and account matching across locales', () => {
  const allHomeAndAccount = [...new Set([...Object.values(routes.home), ...Object.values(routes.account)])];
  assert.deepEqual(exactClientPrefixes(), allHomeAndAccount);
  for (const prefix of exactClientPrefixes()) {
    assert.equal(matchesOwnedClientPrefix(prefix, prefix), true);
    assert.equal(matchesOwnedClientPrefix(`${prefix}/orders`, prefix), false);
    assert.equal(matchesClientPrefix(`${prefix}/orders`, prefix), false);
    assert.equal(matchesClientPrefix(prefix, prefix), true);
  }
  const locale = market.defaultLocale;
  assert.equal(matchesOwnedClientPrefix(`${routes.catalog[locale]}/starter-item/`, routes.catalog[locale]), true);
  assert.equal(nonSsrOwnedPaths(market).includes(`${routes.checkout[locale]}/status`), true);
  assert.equal(nonSsrOwnedPaths(market).includes(routes.account[locale]), true);
  assert.equal(nonSsrOwnedPaths(market).includes(routes.terms[locale]), false);
});
