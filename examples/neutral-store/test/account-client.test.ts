import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurations } from '../owned/store.config.ts';
import { routes } from '../shared/routes.ts';
import {
  createCareWriteTracker, evaluateStarterSubscriptionAction, friendlyAccountError, needsUSAddressRegion,
  normalizeOptionalFields, requiresChargeTimingConfirmation, resolvePostAuthDestination, safeAccountReturn,
  shouldInvalidateSaveOffer, startOrderRecovery, submitCareCommand, timelineEventLabel,
} from '../shared/account-client.ts';
import type { PortalSubscription } from '../shared/renewal-config.ts';

const baseSub: PortalSubscription = {
  subscriptionId: 'sub-1', status: 'active', nextCycleAt: '2026-12-20T12:00:00.000Z',
  editCutoffAt: '2026-12-18T12:00:00.000Z', blocker: null, action: null,
  payment: { healthState: 'healthy' }, pause: null, winback: null, saveOfferGeneration: 'a'.repeat(64),
};

test('save-offer invalidates on generation drift or non-cancellable status', () => {
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'a'.repeat(64), 'active'), false);
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'b'.repeat(64), 'active'), true);
  assert.equal(shouldInvalidateSaveOffer('a'.repeat(64), 'a'.repeat(64), 'cancelled'), true);
});

test('single-flight care write tracker reuses identical idempotency key on uncertain outcome retry', async () => {
  const keys = ['k-1111111111111111', 'k-2222222222222222'];
  const dispatched: { key: string; op: string }[] = [];
  let failNext = true, changes = 0;
  const tracker = createCareWriteTracker(async (op, _input, key) => {
    dispatched.push({ op, key });
    return failNext ? { ok: false, code: 'starter_transport_unavailable', status: 503 } : { ok: true, value: {} };
  }, () => keys.shift(), () => { changes += 1; });
  const first = await tracker.submit('subscription.cancelDirect', { subscriptionRef: 'sub-1' });
  assert.equal(first.ok, true);
  assert.equal(first.ok && first.uncertain, true);
  assert.equal(tracker.has('subscription.cancelDirect'), true);
  const dup = await tracker.submit('subscription.cancelDirect', { subscriptionRef: 'sub-1' });
  assert.equal(dup.ok, false);
  assert.equal('busy' in dup && dup.busy, true);
  failNext = false;
  const retry = await tracker.retry('subscription.cancelDirect');
  assert.equal(retry?.ok, true);
  assert.equal(retry?.ok && retry.uncertain, false);
  assert.deepEqual(dispatched.map(d => d.key), ['k-1111111111111111', 'k-1111111111111111']);
  assert.equal(tracker.has('subscription.cancelDirect'), false);
  assert.equal(changes, 4);
});

test('post-auth destination rejects external or non-account redirects and prioritizes recovery token', () => {
  const locale = Object.values(configurations)[0]!.market.defaultLocale;
  const account = routes.account[locale];
  const cart = routes.cart[locale];
  assert.equal(resolvePostAuthDestination(locale, 'https://evil.example/account', null), account);
  assert.equal(resolvePostAuthDestination(locale, '//evil.example', null), account);
  assert.equal(resolvePostAuthDestination(locale, '/admin', null), account);
  assert.equal(resolvePostAuthDestination(locale, `${account}?sub=s1`, null), `${account}?sub=s1`);
  assert.equal(resolvePostAuthDestination(locale, `${cart}?mode=subscription`, null), `${cart}?mode=subscription`);
  assert.equal(resolvePostAuthDestination(locale, `${account}?sub=s1`, 'A'.repeat(43)), routes.repair[locale]);
  assert.equal(safeAccountReturn(locale, '?sub=s1&other=drop'), `${account}?sub=s1`);
});

test('charge-timing confirmation blocks order_now and reactivate unless explicitly confirmed', async () => {
  assert.equal(requiresChargeTimingConfirmation(baseSub, 'order_now'), true);
  assert.equal(requiresChargeTimingConfirmation({ action: { blockedReason: 'payment_expired' } }, 'resume'), true);
  assert.equal(requiresChargeTimingConfirmation(baseSub, 'pause'), false);
  let calls = 0;
  const blocked = await submitCareCommand(baseSub, 'order_now', { subscriptionRef: 'sub-1', action: 'order_now' }, false,
    async () => { calls += 1; return { ok: true, value: {} }; });
  assert.equal(blocked.ok, false);
  assert.equal(calls, 0);
  const admitted = await submitCareCommand(baseSub, 'order_now', { subscriptionRef: 'sub-1', action: 'order_now' }, true,
    async () => { calls += 1; return { ok: true, value: {} }; });
  assert.equal(admitted.ok, true);
  assert.equal(calls, 1);
});

test('availability, empty optional null mapping, order recovery fallback and buyer copy never expose internal codes', async () => {
  const config = Object.values(configurations)[0]!;
  const locale = config.market.defaultLocale;
  const av = evaluateStarterSubscriptionAction(baseSub, {
    subscriptionId: 'sub-1', status: 'active', nextCycleAt: baseSub.nextCycleAt, editCutoffAt: baseSub.editCutoffAt,
    cadenceDays: config.offer.defaultCadenceDays, templateVersion: 1, recurringTotal: null,
    compositionConstraint: null, offerVersion: 'classic', canEditUpcomingPackage: true, editBlockedReason: null, lines: [],
  }, 'pause', config, '2026-12-10T12:00:00.000Z');
  assert.equal(av.enabled, true);
  assert.deepEqual(normalizeOptionalFields({ recipientName: 'A', line2: '', phone: '1' }, ['recipientName', 'phone']),
    { recipientName: 'A', line2: null, phone: '1' });
  assert.equal(typeof needsUSAddressRegion(config), 'boolean');
  assert.doesNotMatch(friendlyAccountError('starter_save_offer_unavailable', locale), /\bstarter_/u);
  assert.ok(timelineEventLabel('delivery_late', locale).length > 3);
  const out = await startOrderRecovery('ord-1', config.id, routes.completion[locale], () => {},
    async () => ({ ok: true, value: { recoverable: false, fallback: 'fresh_checkout' } }));
  assert.deepEqual(out, { handedOff: false, fallbackRoute: 'builder' });
});
