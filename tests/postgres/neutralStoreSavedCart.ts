import { randomUUID } from 'node:crypto';
import { installAccountCart } from '../../examples/neutral-store/installation/account-cart.js';
import { Pool } from 'pg';
import { expect } from 'vitest';
import { composeAccountCart } from '../../examples/neutral-store/host/account-cart.ts';
import { dispatchAction, pendingBindings } from '../../examples/neutral-store/host/bindings.ts';
import { createSessions } from '../../examples/neutral-store/host/sessions.ts';
import { isOperationValue } from '../../examples/neutral-store/shared/operation-types.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';

export async function proveSavedCart(config: StoreConfig, connectionString: string) {
  const owner = new Pool({ connectionString });
  const url = new URL(connectionString);
  url.username = 'starter_runtime';
  const pool = new Pool({ connectionString: url.href, application_name: 'saved-cart-runtime' });
  const sessions = createSessions(false);
  const bindings = pendingBindings();
  bindings.actions['account.cart'] = composeAccountCart(pool, sessions);
  const enabled: StoreConfig = { ...config, offer: { ...config.offer, savedCartDays: 2, purchaseSelectionVersion: 2 } };
  const customer = randomUUID();
  async function device(customerRef = customer) {
    const principalRef = randomUUID();
    const { accessToken: sessionToken } = await sessions.issuer('customer').issue({ principalId: principalRef, email: 'cart@example.test' });
    const requestCookie = sessions.cookie(sessionToken).split(';')[0]!;
    return {
      end: () => sessions.revoke(sessionToken),
      call: (input: Record<string, unknown>, store = enabled) => dispatchAction(bindings, 'account.cart', input, {
        config: store, actor: { principalRef, sessionToken, customerRef, operatorRef: null }, requestCookie, commandKey: randomUUID(),
      }),
    };
  }
  const read = { action: 'read' };
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
  const recurring = { schemaVersion: 2, configuration: config.id,
    lines: [{ lineKey: 'item', sku: 'unlisted-sku', mode: 'one_time', quantity: 1 },
      { lineKey: 'box', bundle: { code: 'box', choices: cart.lines }, quantity: 1, mode: 'subscription' }],
    subscription: { offerVersion: 'classic', cadenceDays: 28 } };
  const [a, b, foreign] = await Promise.all([device(), device(), device(randomUUID())]);
  async function latest(client: typeof a, store = enabled) {
    const result = await client.call(read, store);
    if (!result.ok || !isOperationValue('account.cart', result.value)) throw new Error('expected valid account cart');
    return result.value;
  }
  const conflict = { ok: false, code: 'starter_cart_conflict', status: 409 };
  try {
    expect(await a.call(read, config)).toMatchObject({ ok: false, code: 'host_binding_required' });
    expect(await dispatchAction(bindings, 'account.cart', read, { actor: { customerRef: null, operatorRef: null },
      commandKey: randomUUID(), config: enabled })).toMatchObject({ ok: false, code: 'customer_session_required' });
    await installAccountCart(owner);
    await installAccountCart(owner);
    await owner.query('GRANT SELECT, INSERT, UPDATE ON public.starter_account_carts TO starter_runtime');
    const [first, second] = await Promise.all([latest(a), latest(b)]);
    expect(first.saved).toBeNull();
    expect(second.revision).toBe(first.revision);
    expect(second.scope).not.toBe(first.scope);
    const save = { action: 'save', scope: first.scope, revision: first.revision, cart };
    for (const payload of [{ ...save, customerRef: customer }, { ...save, cart: { ...cart, quote: {} } },
      { ...save, cart: { ...cart, lines: [{ ...cart.lines[0], price: 99 }] } },
      { ...save, cart: { ...recurring, token: 'ignored' } }]) {
      expect(await a.call(payload)).toMatchObject({ ok: false, code: 'starter_input_invalid' });
    }
    expect(await foreign.call(save)).toMatchObject({ ok: false, code: 'customer_session_required' });
    expect(await a.call({ ...save, cart: { ...cart, configuration: 'other' } })).toMatchObject({ ok: false, code: 'cart_invalid' });
    // Queue both writes before releasing the common version.
    const lock = await owner.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT revision FROM public.starter_account_carts WHERE customer_id = $1 FOR UPDATE', [customer]);
      const writers = Promise.all([a.call(save), b.call({ ...save, scope: second.scope, cart: recurring })]);
      await expect.poll(async () => Number((await owner.query(`SELECT count(*) FROM pg_stat_activity
        WHERE application_name = 'saved-cart-runtime' AND wait_event_type = 'Lock'`)).rows[0].count)).toBe(2);
      await lock.query('COMMIT');
      const results = await writers;
      expect(results.filter(result => result.ok)).toHaveLength(1);
      expect(results).toContainEqual(conflict);
      const winner = await latest(b);
      expect(winner.saved?.cart).toEqual(results[0].ok ? cart : recurring);
      expect((await latest(foreign)).saved).toBeNull();
      expect((await latest(a, { ...enabled, id: 'another' })).saved).toBeNull();
      expect(await b.call({ ...save, scope: second.scope, revision: winner.revision, cart: recurring })).toMatchObject({ ok: true });
      const viewed = await latest(a);
      expect(viewed.saved?.cart).toEqual(recurring);
      const groupedStore = { ...enabled, offer: { ...enabled.offer, independentRenewals: true } };
      const grouped = { ...recurring,
        lines: [...recurring.lines, { ...cart.lines[0], lineKey: 'refill', mode: 'subscription' }],
        subscription: { ...recurring.subscription, groups: [
          { cadenceDays: 28, lineKeys: ['box'] }, { cadenceDays: 56, lineKeys: ['refill'] },
        ] } };
      expect(await a.call({ ...save, revision: viewed.revision, cart: grouped }, groupedStore)).toMatchObject({ ok: true });
      const otherDevice = await latest(b, groupedStore);
      expect(otherDevice.saved?.cart).toEqual(grouped);
      const stale = { ...save, revision: otherDevice.revision };
      await owner.query(`UPDATE public.starter_account_carts SET expires_at = clock_timestamp() - interval '1 second'
        WHERE customer_id = $1 AND configuration = $2`, [customer, config.id]);
      expect(await a.call(stale)).toEqual(conflict);
      const empty = await latest(a);
      expect(empty.saved).toBeNull();
      expect(empty.revision).not.toBe(first.revision);
      expect(await a.call(save)).toEqual(conflict);
      expect(await a.call({ ...save, revision: empty.revision })).toMatchObject({ ok: true });
      expect(await a.call(stale)).toEqual(conflict);
      const restored = await latest(a);
      expect(restored.saved?.cart).toEqual(cart);
      await lock.query('BEGIN');
      await lock.query('SELECT revision FROM public.starter_account_carts WHERE customer_id = $1 FOR UPDATE', [customer]);
      const delayed = a.call({ ...save, revision: restored.revision, cart: recurring });
      await expect.poll(async () => (await owner.query(`SELECT pid FROM pg_stat_activity
        WHERE application_name = 'saved-cart-runtime' AND wait_event_type = 'Lock'`)).rowCount).toBe(1);
      a.end();
      await lock.query('COMMIT');
      expect(await delayed).toEqual({ ok: false, code: 'customer_session_required' });
      expect((await latest(b)).revision).toBe(restored.revision);
    } finally { await lock.query('ROLLBACK'); lock.release(); }
  } finally { sessions.close(); await Promise.all([owner.end(), pool.end()]); }
}
