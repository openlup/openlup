import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { expect } from 'vitest';
import { actionRequestTimeoutMs, type ActionInput, type ActionResult, type Operation } from '../../examples/neutral-store/shared/api.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { isOperationValue } from '../../examples/neutral-store/shared/operation-types.ts';

async function call(base: string, operation: Operation, input: ActionInput, cookie?: string) {
  const response = await fetch(`${base}/api/actions/${operation}`, {
    method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(actionRequestTimeoutMs),
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1',
      'Idempotency-Key': randomUUID(), ...(cookie && { Cookie: cookie }) },
  });
  return { result: await response.json() as ActionResult, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function challenge(base: string, state: string, email: string) {
  expect((await call(base, 'auth.request', { email })).result.ok).toBe(true);
  const messages = await readFile(join(state, '.context/captured-messages/identity.jsonl'), 'utf8');
  const message = messages.trim().split('\n').map(line => JSON.parse(line) as { email: string; token: string })
    .filter(row => row.email === email).at(-1);
  if (!message) throw new Error('cutover_customer_challenge_missing');
  return message.token;
}

async function signIn(base: string, state: string, email: string) {
  const token = await challenge(base, state, email);
  const { result, cookie } = await call(base, 'auth.verify', { token });
  if (!result.ok || !cookie) throw new Error('cutover_customer_login_failed');
  return cookie;
}

async function accountCart(base: string, cookie: string, input: ActionInput = { action: 'read' }) {
  const { result } = await call(base, 'account.cart', input, cookie);
  if (!result.ok || !isOperationValue('account.cart', result.value)) throw new Error('cutover_cart_unavailable');
  return result.value;
}

const denied = { ok: false, code: 'customer_session_required' };
async function expectSignedOut(base: string, orderRef: string, cookie: string) {
  expect((await call(base, 'account.orders', { orderRef }, cookie)).result).toMatchObject(denied);
  expect((await call(base, 'account.cart', { action: 'read' }, cookie)).result).toMatchObject(denied);
}

export async function signInForOrder(base: string, state: string, email: string, orderRef: string, config: StoreConfig) {
  const cookie = await signIn(base, state, email);
  expect((await call(base, 'account.orders', { orderRef }, cookie)).result).toMatchObject({
    ok: true, value: { order: { orderId: orderRef, status: 'pending_payment', recoverableCheckout: true } },
  });
  const { scope, revision } = await accountCart(base, cookie);
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
  const draft = await accountCart(base, cookie, { action: 'save', scope, revision, cart });
  expect(draft.saved?.cart).toEqual(cart);
  return { cookie, draft };
}

export async function verifyAccountRecovery(base: string, state: string, email: string, orderRef: string,
  previous: Awaited<ReturnType<typeof signInForOrder>>, owner: Pool, otherBase: string) {
  const { saved, revision, scope } = previous.draft;
  // Persistent PostgreSQL sessions (`public.platform_sessions`) survive host restarts on the same database.
  expect((await call(base, 'account.orders', { orderRef }, previous.cookie)).result).toMatchObject({
    ok: true, value: { order: { orderId: orderRef, status: 'paid', recoverableCheckout: false } },
  });
  const resumedCart = await accountCart(base, previous.cookie, { action: 'read', scope });
  expect(resumedCart.scope).toBe(scope);
  expect(resumedCart.revision).toBe(revision);
  expect(resumedCart.saved).toEqual(saved);
  await expectSignedOut(otherBase, orderRef, previous.cookie);
  expect((await call(base, 'auth.signOut', {}, previous.cookie)).result.ok).toBe(true);
  await expectSignedOut(base, orderRef, previous.cookie);

  // Advance only this fixture buyer's challenges past the cooldown and expiry.
  const age = async (used: boolean) => {
    const changed = await owner.query(`UPDATE public.customer_identity_challenges
      SET created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour',
          used_at = used_at - interval '1 hour'
      WHERE client_id IN (SELECT id FROM public.clients WHERE email=$1) AND (used_at IS NOT NULL)=$2`, [email, used]);
    expect(changed.rowCount).toBe(1);
  };
  await age(true);
  const token = await challenge(base, state, email);
  await age(false);
  const expired = await call(base, 'auth.verify', { token });
  expect(expired.result).toMatchObject({ ok: false, code: 'starter_auth_invalid' });
  expect(Boolean(expired.cookie)).toBe(false);

  const cookie = await signIn(base, state, email);
  expect((await call(base, 'account.orders', { orderRef }, cookie)).result).toMatchObject({
    ok: true, value: { order: { orderId: orderRef, status: 'paid', recoverableCheckout: false } },
  });
  // Only the saved selection survives. The review scope belongs to the old login.
  expect((await call(base, 'account.cart', { action: 'read', scope }, cookie)).result).toMatchObject(denied);
  const current = await accountCart(base, cookie);
  expect(current.scope).not.toBe(scope);
  expect(current.revision).toBe(revision);
  expect(current.saved).toEqual(saved);
  await expectSignedOut(otherBase, orderRef, cookie);
  expect((await call(base, 'auth.signOut', {}, cookie)).result.ok).toBe(true);
  await expectSignedOut(base, orderRef, cookie);
}
