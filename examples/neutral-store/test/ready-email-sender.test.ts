import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryEmailTransport, type EmailEgressContext, type EmailMessage } from '@openlup/platform/communications';
import type { TransactionalDeliveryReceiptStore } from '@openlup/platform/communications/contracts';
import { createStoreEmailDelivery, testEmailTransport, type OwnedTestEmail } from '../host/email-delivery.ts';
import * as shipped from '../owned/email-transport.ts';

const env = { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test',
  OPENLUP_EMAIL_TEST_RECIPIENT: 'buyer@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic-key' };
const receipts: TransactionalDeliveryReceiptStore = {
  async readReceipt() { return null; },
  async recordFailed(input) { return { ...input, state: 'failed', attemptCount: 1, deliveryReference: null }; },
  async recordAccepted(input) { return { ...input, state: 'accepted', attemptCount: 1, errorCode: null }; },
};
const message = { messageKey: 'order:1', templateReference: 'paid', recipient: env.OPENLUP_EMAIL_TEST_RECIPIENT,
  subject: 'Order received', body: 'One item' };

function provider(settings: (value: Readonly<Record<string, string | undefined>>) => void = () => {}) {
  const sent: { message: EmailMessage; decision: Readonly<EmailEgressContext> }[] = [];
  const calls = { loaded: 0, built: 0 }, inbox = createInMemoryEmailTransport();
  const owned: OwnedTestEmail = {
    async testEmailProvider() {
      calls.loaded++;
      return { createTestEmailSender(input) {
        calls.built++;
        settings(input.settings);
        return { providerKind: 'synthetic', async sendTest(envelope, decision) {
          sent.push({ message: envelope, decision });
          return inbox.send(envelope);
        } };
      } };
    },
    createOwnedTestEmailTransport() { throw new Error('the owned setting comes first'); },
  };
  return { owned, sent, calls };
}
async function deliver(owned: OwnedTestEmail | undefined, override: Record<string, string | undefined> = {}) {
  const settings = { ...env, ...override };
  const createTransport = await testEmailTransport(owned, settings);
  return createStoreEmailDelivery({ receipts, env: settings, ...(createTransport ? { createTransport } : {}) });
}

test('the store ships without a chosen sender, and an owned file from an earlier release keeps its own factory', async () => {
  assert.equal(shipped.testEmailProvider, null);
  assert.equal((await deliver(shipped)).issue?.code, 'adapter_unconfigured');
  const factory = () => null;
  assert.equal(await testEmailTransport({ createOwnedTestEmailTransport: factory }, env), factory);
  assert.equal(await testEmailTransport(undefined, env), undefined);
});

test('one owned setting mounts a ready sender behind the host policy', async () => {
  const { owned, sent } = provider();
  const delivery = await deliver(owned);
  assert.equal(delivery.mode, 'test');
  const capture = async () => { throw new Error('a test send is not captured'); };
  assert.equal((await delivery.send(message, capture)).state, 'accepted');
  assert.deepEqual(await delivery.send({ ...message, recipient: 'other@example.test' }, capture), { state: 'refused' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.to, message.recipient);
  assert.equal(sent[0]!.message.from, env.OPENLUP_EMAIL_FROM);
  assert.match(sent[0]!.message.idempotencyKey!, /^store-email:[a-f0-9]{64}$/u);
  assert.equal(sent[0]!.decision.mode, 'sandbox_direct');
  assert.equal(sent[0]!.decision.credential, env.OPENLUP_EMAIL_API_KEY);
});

test('a missing sender address, recipient or key refuses with a stable code before the sender is built', async () => {
  for (const [setting, code] of [['OPENLUP_EMAIL_FROM', 'invalid_sender'], ['OPENLUP_EMAIL_TEST_RECIPIENT', 'invalid_recipient'],
    ['OPENLUP_EMAIL_API_KEY', 'missing_credential']] as const) {
    const { owned, sent, calls } = provider();
    const delivery = await deliver(owned, { [setting]: undefined });
    assert.equal(delivery.mode, 'unavailable');
    assert.equal(delivery.issue?.code, code);
    assert.ok(delivery.issue.fix.includes(setting));
    assert.deepEqual(await delivery.send(message, async () => {}), { state: 'unavailable' });
    assert.equal(calls.built + sent.length, 0);
  }
});

test('a setting that the sender refuses is named without its value', async () => {
  const { owned } = provider(() => {
    throw Object.assign(new Error('secret-in-text'), { code: 'provider_settings_invalid',
      problems: [{ setting: 'OPENLUP_EMAIL_API_KEY' }, { setting: 'OPENLUP_EMAIL_FROM' }, { setting: 'secret-in-setting' }] });
  });
  const { mode, issue } = await deliver(owned);
  assert.equal(mode, 'unavailable');
  assert.deepEqual(issue, { code: 'provider_settings_invalid',
    fix: 'Correct OPENLUP_EMAIL_FROM, OPENLUP_EMAIL_API_KEY for the email provider that owned/email-transport.ts selects.' });
});

test('a setting that loads no ready sender refuses and never falls back to another one', async () => {
  for (const testEmailProvider of [
    async () => { throw new Error('ERR_MODULE_NOT_FOUND secret'); },
    async () => ({}) as never,
    'a name' as never,
  ]) {
    const { owned, calls } = provider();
    const delivery = await deliver({ ...owned, testEmailProvider });
    assert.equal(delivery.issue?.code, 'provider_unavailable');
    assert.match(delivery.issue.fix, /testEmailProvider.*owned\/email-transport\.ts/u);
    assert.ok(!JSON.stringify(delivery.issue).includes('secret'));
    assert.equal(calls.built, 0);
  }
});

test('a factory that returns no usable sender refuses before a message is claimed', async () => {
  for (const sender of [null, undefined, {}, { providerKind: 'synthetic' }, { providerKind: '', async sendTest() {} }, { async sendTest() {} }]) {
    const delivery = await deliver({ testEmailProvider: async () => ({ createTestEmailSender: () => sender as never }) });
    assert.equal(delivery.mode, 'unavailable');
    assert.equal(delivery.issue?.code, 'provider_unavailable');
  }
});

test('capture and disabled mode never load a sender', async () => {
  for (const mode of [undefined, 'capture', 'disabled']) {
    const { owned, calls } = provider();
    const delivery = await deliver(owned, { OPENLUP_EMAIL_MODE: mode });
    assert.equal(delivery.mode, mode ?? 'capture');
    assert.equal(calls.loaded, 0);
  }
});
