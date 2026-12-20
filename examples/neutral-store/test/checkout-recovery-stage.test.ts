import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutRecoveryIsFinal } from '../host/paid-mail.ts';

test('recovery subject follows the explicit stage and keeps the hour rule for legacy payloads', () => {
  assert.equal(checkoutRecoveryIsFinal({ reminderHours: 1 }), false);
  assert.equal(checkoutRecoveryIsFinal({ reminderHours: 20 }), true);
  assert.equal(checkoutRecoveryIsFinal({ reminderHours: 2, stage: 'first' }), false);
  assert.equal(checkoutRecoveryIsFinal({ reminderHours: 1, stage: 'last' }), true);
  assert.equal(checkoutRecoveryIsFinal({ reminderHours: 20, stage: 'last' }), true);
});

import { execFileSync } from 'node:child_process';
import { previewCheckoutReminders } from '../host/checkout-reminders.ts';
import { configurations } from '../owned/store.config.ts';
import { checkoutWavePolicy } from '../owned/acquisition-policy.ts';

test('offline preview explains inactive draft marketing and the owned timing limits', () => {
  const config = Object.values(configurations)[0]!;
  const preview = JSON.parse(execFileSync(process.execPath, ['lifecycle.mjs', 'checkout-recovery', '--preview', '--configuration', config.id],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8' }));
  assert.equal(preview.kind, 'owned_preview');
  assert.equal(preview.reminders.draftMarketing.enabled, false);
  assert.equal(preview.reminders.draftMarketing.reason, 'missing_marketing_permission');
  assert.equal(preview.reminders.pendingPayment.activitySeconds, checkoutWavePolicy.activitySeconds);
  assert.deepEqual(preview.reminders.pendingPayment.waves.map((wave: { requiresConfirmedFirst: boolean }) => wave.requiresConfirmedFirst),
    config.checkoutRecoveryReminders.checkoutRecovery.map((_, i) => i > 0));
  const late = previewCheckoutReminders({ ...config.checkoutRecoveryReminders,
    checkoutRecovery: [{ stage: 'last', afterHours: checkoutWavePolicy.checkoutSeconds / 3600 }] });
  assert.equal(late.pendingPayment.waves[0]?.insideCheckout, false);
  assert.equal(late.pendingPayment.waves[0]?.requiresConfirmedFirst, false);
});
