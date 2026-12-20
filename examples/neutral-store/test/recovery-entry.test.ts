import { market } from '../owned/market.config.ts';
import { routes } from '../shared/routes.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureRecoveryEntry, currentRecoveryToken } from '../client/recovery-session.ts';
import { demoRecoveryConfiguration } from '../shared/recovery-config.ts';
import { configurations } from '../owned/store.config.ts';
import { assertConfig } from '../shared/config.ts';

test('repair entry captures before requests and login, cleans history and survives same-tab navigation', () => {
  const names = ['location', 'history', 'sessionStorage'];
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const storage = new Map<string, string>();
  const secret = 'A'.repeat(43);
  const order: string[] = [];
  const location = { pathname: String(routes.repair[market.defaultLocale]), search: `?token=${secret}&other=kept`, hash: '' };
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      setItem: (key: string, value: string) => { order.push('capture'); storage.set(key, value); },
      getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => storage.delete(key),
    } });
    Object.defineProperty(globalThis, 'history', { configurable: true, value: {
      replaceState: (_: unknown, __: string, path: string) => {
        order.push('history'); assert.ok(!path.includes(secret)); location.search = '?other=kept';
      },
    } });
    captureRecoveryEntry();
    order.push('request');
    assert.deepEqual(order, ['capture', 'history', 'request']);
    location.pathname = routes.auth[market.defaultLocale];
    assert.equal(currentRecoveryToken() === secret, true);
    location.pathname = routes.auth[market.locales.at(-1)!];
    captureRecoveryEntry();
    assert.equal(currentRecoveryToken() === secret, true);
    location.pathname = routes.repair[market.defaultLocale];
    for (const key of ['orderRef', 'subscriptionRef']) {
      location.search = `?token=${secret}`;
      captureRecoveryEntry();
      assert.equal(currentRecoveryToken() === secret, true);
      location.search = `?${key}=different`;
      captureRecoveryEntry();
      assert.equal(currentRecoveryToken(), null);
      assert.equal(storage.size, 0);
    }
    location.search = `?token=${secret}&token=${secret}`;
    captureRecoveryEntry();
    assert.equal(currentRecoveryToken(), null);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('recovery copy is typed and changeable in each demo configuration', () => {
  for (const original of Object.values(configurations)) {
    const config = structuredClone(original);
    config.recovery = structuredClone(demoRecoveryConfiguration);
    const locale = config.market.locales[0]!;
    config.recovery.states.authorized_retry[locale] = 'Changed pending retry copy';
    assertConfig(config);
    config.recovery.message.subject[locale] = '';
    assert.throws(() => assertConfig(config), { message: `starter_locale_copy_missing: recovery.message.subject (${locale})` });
  }
});
