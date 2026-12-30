import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { checkoutFieldAnchors, checkoutStateAnchors, paymentElementAnchors, paymentAttemptAnchor, paymentStatusView } from '../client/pages/checkout.ts';
import { accountStateAnchors } from '../shared/account-client.ts';
import { quoteStateAnchors } from '../shared/checkout-flow.ts';

const root = new URL('..', import.meta.url).pathname;
const files = (directory: string): string[] => readdirSync(directory).flatMap(name => {
  const path = join(directory, name);
  return statSync(path).isDirectory() ? files(path) : /\.(?:ts|tsx|js|mjs)$/.test(name) ? [path] : [];
});

// K1: the checkout field map is total over storefrontAnchor.field, and each value is one of its members.
// `npm run typecheck` proves the map's `satisfies` clause; this row proves totality at run time.
test('the checkout field map names every storefront field anchor exactly once', () => {
  const values: string[] = Object.values(checkoutFieldAnchors);
  const members: string[] = Object.values(storefrontAnchor.field);
  for (const value of values) assert.ok(members.includes(value), `${value} is not a storefrontAnchor.field member`);
  assert.equal(new Set(values).size, values.length, 'one control per field anchor');
  assert.deepEqual([...values].sort(), [...members].sort());
  // Each mapped field of the form renders its anchor.
  const page = readFileSync(join(root, 'client/pages/checkout-form-page.ts'), 'utf8');
  for (const name of Object.keys(checkoutFieldAnchors))
    assert.ok(page.includes(`{ name: '${name}', anchor: checkoutFieldAnchors.${name},`), `${name} control carries its anchor`);
});

test('the account region control carries the shared address region anchor', () => {
  const page = readFileSync(join(root, 'client/pages/account-views.ts'), 'utf8');
  assert.ok(page.includes("{ name: 'subdivisionCode', anchor: storefrontAnchor.field.address_region,"));
});

// K3: the payment-status page names a state only for the attempt states it can show.
test('the payment-status page maps attempt states to storefront state anchors', () => {
  assert.equal(paymentAttemptAnchor('refused'), storefrontAnchor.state.declined);
  assert.equal(paymentAttemptAnchor('dispatched'), storefrontAnchor.state.awaiting_authority);
  assert.equal(paymentAttemptAnchor('indeterminate'), storefrontAnchor.state.awaiting_authority);
  for (const other of ['captured', 'expired', null, undefined, 'unknown']) assert.equal(paymentAttemptAnchor(other), null, String(other));
});

// K3b: an attempt with a payment method, and a pending attempt with or without one, is shown as the attempt (a recovery
// link reaches a declined one without the token; a pending one offers only the controls that settle it). A declined
// attempt without a method (a sandbox decline) keeps the payment form, named as a decline with its pay button as the
// retry, while the buyer holds the token the retry pays with. Anything else keeps the plain payment form.
test('the payment-status page shows a pending attempt, and a declined attempt the buyer can see or retry', () => {
  const rows: Array<[Record<string, unknown> | null, string | undefined, 'attempt' | 'declined' | 'form']> = [
    [{ attemptRef: 'a', state: 'refused', methodKey: null }, 'token', 'declined'],
    [{ attemptRef: 'a', state: 'refused', methodKey: null }, undefined, 'form'],
    [{ attemptRef: 'a', state: 'refused', methodKey: null }, '', 'form'],
    [{ attemptRef: 'a', state: 'dispatched', methodKey: null }, 'token', 'attempt'],
    [{ attemptRef: 'a', state: 'dispatched', methodKey: null }, undefined, 'attempt'],
    [{ attemptRef: 'a', state: 'indeterminate', methodKey: null }, 'token', 'attempt'],
    [{ attemptRef: 'a', state: 'indeterminate', methodKey: null }, undefined, 'attempt'],
    [{ attemptRef: 'a', state: 'indeterminate', methodKey: 'primary' }, 'token', 'attempt'],
    [{ attemptRef: 'a', state: 'expired', methodKey: null }, 'token', 'form'],
    [{ attemptRef: 'a', state: 'captured', methodKey: null }, 'token', 'form'],
    [{ attemptRef: null, state: 'indeterminate', methodKey: null }, 'token', 'form'],
    [{ attemptRef: 'a', state: 'dispatched', methodKey: 'primary' }, undefined, 'attempt'],
    [{ attemptRef: 'a', state: 'refused', methodKey: 'primary' }, undefined, 'attempt'],
    [{ attemptRef: 'a', state: 'refused', methodKey: 'primary' }, '', 'attempt'],
    [{ attemptRef: 'a', state: 'refused', methodKey: 'primary' }, 'token', 'attempt'],
    [{ attemptRef: null, state: 'refused', methodKey: null }, 'token', 'form'],
    [null, 'token', 'form'],
  ];
  for (const [value, token, view] of rows) assert.equal(paymentStatusView(value, token), view, JSON.stringify([value, token]));
});

// K4: no anchor value is written by hand in the starter's page code. Anchors are markup, so the scan covers `client/`;
// `shared/checkout-continuation.ts` names outcome classes such as `awaiting_authority`, which are not anchors.
test('anchor values are read from storefrontAnchor, never written as literals', () => {
  // Only names that are anchors and nothing else; plain words such as `email` or `paid`, and `sign_in` (`payment.next`), also name statuses or steps.
  const names = [...Object.values(storefrontAnchor.action), ...Object.values(storefrontAnchor.state),
    ...Object.values(storefrontAnchor.field)].filter(name => name.includes('_') && name !== 'sign_in');
  const literal = new RegExp(`['"\`](?:${names.join('|')})['"\`]`);
  const found = files(join(root, 'client'))
    .filter(path => literal.test(readFileSync(path, 'utf8')));
  assert.deepEqual(found, []);
  const checkoutPages = [
    'client/pages/checkout-continuation-view.ts',
    'client/pages/checkout-form-page.ts',
    'client/pages/checkout-completion-page.ts',
    'shared/checkout-flow.ts',
  ].map(file => readFileSync(join(root, file), 'utf8')).join('\n');
  for (const read of ['storefrontAnchor.action.place_order', 'storefrontAnchor.action.retry_payment', 'storefrontAnchor.attribute.state'])
    assert.ok(checkoutPages.includes(read), read);
});

// Only the bindings module sends `checkout.create`. The operation registry declares the name.
// Browser rows assert that every create's Idempotency-Key equals the stored record's `id`.
test('only the checkout bindings name checkout.create as a request', () => {
  const binding = join(root, 'shared/checkout-continuation.ts');
  const schemaMap = join(root, 'shared/operation-types.ts');
  const found = [...files(join(root, 'client')), ...files(join(root, 'shared'))]
    .filter(path => {
      if (path === binding) return false;
      const source = readFileSync(path, 'utf8');
      const checkedSource = path === schemaMap ? source.replace(/^[ \t]*\[['"]checkout\.create['"](?=,)/mu, '') : source;
      return /['"`]checkout\.create['"`]/u.test(checkedSource);
    });
  assert.deepEqual(found, []);
  assert.match(readFileSync(join(root, 'shared/checkout-continuation.ts'), 'utf8'), /act\('checkout\.create'/);
});

// K5: the status map is typed `satisfies Record<PurchaseContinuationSnapshot['status'], …>`, so `npm run typecheck`
// proves it covers every status; at run time every state anchor is the value of some status.
test('the checkout and element status maps name every storefront state anchor', () => {
  const values = [
    ...Object.values(checkoutStateAnchors),
    ...Object.values(paymentElementAnchors),
    ...Object.values(quoteStateAnchors),
    ...Object.values(accountStateAnchors),
  ].filter(value => value !== null);
  assert.deepEqual([...new Set(values)].sort(), Object.values(storefrontAnchor.state).sort());
  assert.equal(checkoutStateAnchors.idle, null);
  assert.equal(checkoutStateAnchors.unknown, null);
});
