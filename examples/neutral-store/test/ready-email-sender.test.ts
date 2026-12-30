import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGuardedEmailTransport, createInMemoryEmailTransport, type EmailEgressContext, type EmailEgressPolicy, type EmailMessage } from '@openlup/platform/communications';
import type { TransactionalDeliveryReceiptStore } from '@openlup/platform/communications/contracts';
import { createStoreEmailDelivery, createTestWebhookEmailSender, emailBinding, testEmailTransport, type OwnedTestEmail } from '../host/email-delivery.ts';
import { identityMail } from '../host/order-mail.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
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

test('OPENLUP_EMAIL_TEST_RECIPIENTS isolates multiple synthetic mailboxes and refuses unlisted recipients', async () => {
  const { owned, sent } = provider();
  const capturedPolicies: EmailEgressPolicy[] = [];
  const delivery = createStoreEmailDelivery({
    receipts,
    env: {
      OPENLUP_EMAIL_MODE: 'test',
      OPENLUP_EMAIL_FROM: 'store@example.test',
      OPENLUP_EMAIL_TEST_RECIPIENTS: 'buyer@example.test, ops@example.test',
      OPENLUP_EMAIL_API_KEY: 'synthetic-key',
    },
    createTransport: policy => {
      capturedPolicies.push(policy);
      return shipped.createOwnedTestEmailTransport(policy, {
        providerKind: 'synthetic',
        async sendTest(envelope, decision) {
          sent.push({ message: envelope, decision });
          return createInMemoryEmailTransport().send(envelope);
        },
      });
    },
  });
  assert.equal(delivery.mode, 'test');
  const capture = async () => { throw new Error('a test send is not captured'); };
  const buyerResult = await delivery.send({ ...message, messageKey: 'buyer:1', recipient: 'buyer@example.test' }, capture);
  const opsResult = await delivery.send({ ...message, messageKey: 'ops:1', recipient: 'ops@example.test' }, capture);
  const strangerResult = await delivery.send({ ...message, messageKey: 'stranger:1', recipient: 'stranger@example.test' }, capture);
  assert.equal(buyerResult.state, 'accepted');
  assert.equal(opsResult.state, 'accepted');
  assert.deepEqual(strangerResult, { state: 'refused' });
  assert.equal(sent.length, 2);
  assert.ok(buyerResult.deliveryReference?.startsWith(emailBinding('store@example.test', 'buyer@example.test') + ':'));
  assert.ok(opsResult.deliveryReference?.startsWith(emailBinding('store@example.test', 'ops@example.test') + ':'));
  const fingerprint = (recipient: string) => createHash('sha256')
    .update(JSON.stringify(['store@example.test', message.templateReference, recipient, message.subject, message.body])).digest('hex');
  assert.equal(delivery.matchesTestMessage!({ ...message, recipient: 'buyer@example.test' }, fingerprint('buyer@example.test'), buyerResult.deliveryReference!), true);
  assert.equal(delivery.matchesTestMessage!({ ...message, recipient: 'ops@example.test' }, fingerprint('ops@example.test'), opsResult.deliveryReference!), true);
  assert.equal(delivery.matchesTestMessage!({ ...message, recipient: 'stranger@example.test' }, fingerprint('stranger@example.test'), opsResult.deliveryReference!), false);
  // Direct egress policy check returns test_recipient_not_allowed for unlisted recipients.
  assert.deepEqual(await capturedPolicies[0]!('stranger@example.test'), { mode: 'blocked', reason: 'test_recipient_not_allowed' });
  // Malformed allowlists fail closed.
  for (const bad of ['buyer@example.test,', ',ops@example.test', 'buyer@example.test,,ops@example.test', '*@example.test', 'bad-address']) {
    const invalid = await deliver(owned, { OPENLUP_EMAIL_TEST_RECIPIENT: undefined, OPENLUP_EMAIL_TEST_RECIPIENTS: bad });
    assert.equal(invalid.mode, 'unavailable', bad);
    assert.equal(invalid.issue?.code, 'invalid_recipient', bad);
  }
});

test('createTestWebhookEmailSender enforces test mode and safe URLs without leaking secrets', () => {
  for (const mode of [undefined, 'capture', 'disabled', 'live']) {
    assert.throws(() => createTestWebhookEmailSender({
      settings: { OPENLUP_EMAIL_MODE: mode, OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'https://receiver.example.test/hook' },
    }), /starter_email_provider_settings_invalid/u, String(mode));
  }
  for (const badUrl of [undefined, '', 'not-a-url', 'http://receiver.example.test/hook', 'http://127.0.0.1.evil.test/hook',
    'https://user:secret@receiver.example.test/hook', 'ftp://127.0.0.1/hook', 'file:///etc/passwd']) {
    assert.throws(() => createTestWebhookEmailSender({
      settings: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_WEBHOOK_URL: badUrl },
    }), error => error instanceof Error && error.message === 'starter_email_provider_settings_invalid' && !error.message.includes('secret'), String(badUrl));
  }
  assert.throws(() => createTestWebhookEmailSender({
    settings: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'https://receiver.example.test/hook',
      OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN: 'bad\r\nheader' },
  }), /starter_email_provider_settings_invalid/u);
  for (const goodUrl of ['https://receiver.example.test/hook', 'http://127.0.0.1:4444/hook', 'http://localhost:4444/hook', 'http://[::1]:4444/hook']) {
    assert.equal(createTestWebhookEmailSender({ settings: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_WEBHOOK_URL: goodUrl } }).providerKind, 'test-webhook');
  }
});

test('guarded test webhook receiver delivers JSON payload, stores durable providerMessageId and fails closed on errors', async t => {
  const received: { authorization: string | undefined; idempotencyKey: string | undefined; body: Record<string, unknown> }[] = [];
  let responseMode: 'id' | 'empty' | '500' | '403' | 'redirect' | 'bad-id' | 'html' = 'id';
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      received.push({
        authorization: req.headers.authorization,
        idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      if (responseMode === 'id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ providerMessageId: 'wh_receipt_001' }));
      } else if (responseMode === 'empty') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end('{}');
      } else if (responseMode === '500') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('secret-server-leak');
      } else if (responseMode === '403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'denied' }));
      } else if (responseMode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/never' });
        res.end();
      } else if (responseMode === 'bad-id') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ providerMessageId: 'bad id with spaces!' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>not json</html>');
      }
    });
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const webhookUrl = `http://127.0.0.1:${address.port}/inbox`;
  const webhookToken = 'secret-webhook-token-value';
  const webhookEnv = {
    OPENLUP_EMAIL_MODE: 'test',
    OPENLUP_EMAIL_FROM: 'store@example.test',
    OPENLUP_EMAIL_TEST_RECIPIENTS: 'buyer@example.test,ops@example.test',
    OPENLUP_EMAIL_TEST_WEBHOOK_URL: webhookUrl,
    OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN: webhookToken,
    OPENLUP_CONFIGURATION: 'supplements',
  };
  const createTransport = await testEmailTransport(shipped, webhookEnv);
  const delivery = createStoreEmailDelivery({ receipts, env: webhookEnv, ...(createTransport ? { createTransport } : {}) });
  assert.equal(delivery.mode, 'test');

  const capture = async () => { throw new Error('capture must not run in test mode'); };
  const accepted = await delivery.send({ ...message, messageKey: 'wh:1', recipient: 'buyer@example.test' }, capture);
  assert.deepEqual(accepted, {
    state: 'accepted',
    deliveryReference: emailBinding('store@example.test', 'buyer@example.test') + ':wh_receipt_001',
  });
  assert.equal(received.length, 1);
  assert.equal(received[0]!.authorization, `Bearer ${webhookToken}`);
  assert.match(received[0]!.idempotencyKey ?? '', /^store-email:[a-f0-9]{64}$/u);
  assert.deepEqual(received[0]!.body, {
    to: 'buyer@example.test',
    from: 'store@example.test',
    subject: message.subject,
    text: message.body,
    html: '<pre>One item</pre>',
    idempotencyKey: received[0]!.idempotencyKey,
    storeId: 'supplements',
    kind: 'transactional',
  });

  // Deterministic fallback ID when webhook returns 202 {} without explicit providerMessageId, and no Authorization when token omitted.
  responseMode = 'empty';
  const noTokenEnv = { ...webhookEnv, OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN: undefined };
  const noTokenTransport = await testEmailTransport(shipped, noTokenEnv);
  const noTokenDelivery = createStoreEmailDelivery({
    receipts, env: noTokenEnv, ...(noTokenTransport ? { createTransport: noTokenTransport } : {}),
  });
  const emptyAccepted = await noTokenDelivery.send({ ...message, messageKey: 'wh:2', recipient: 'ops@example.test' }, capture);
  assert.equal(emptyAccepted.state, 'accepted');
  assert.match(emptyAccepted.deliveryReference ?? '', new RegExp(`^${emailBinding('store@example.test', 'ops@example.test')}:wh_[a-f0-9]{32}$`, 'u'));
  assert.equal(received[1]!.authorization, undefined);

  // Non-2xx and malformed 2xx responses fail closed without leaking secrets.
  for (const [mode, expectedState] of [['500', 'unknown'], ['403', 'refused'], ['redirect', 'unknown'], ['bad-id', 'unknown'], ['html', 'unknown']] as const) {
    responseMode = mode;
    const res = await delivery.send({ ...message, messageKey: `wh:${mode}`, recipient: 'buyer@example.test' }, capture);
    assert.deepEqual(res, { state: expectedState }, mode);
  }

  // Invalid webhook URL fails closed through testEmailTransport + createStoreEmailDelivery with safe setting name only.
  const badWebhookEnv = { ...webhookEnv, OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://external.example.test/secret-path' };
  const badTransport = await testEmailTransport(shipped, badWebhookEnv);
  const badDelivery = createStoreEmailDelivery({
    receipts, env: badWebhookEnv, ...(badTransport ? { createTransport: badTransport } : {}),
  });
  assert.equal(badDelivery.mode, 'unavailable');
  assert.equal(badDelivery.issue?.code, 'provider_settings_invalid');
  assert.ok(badDelivery.issue.fix.includes('OPENLUP_EMAIL_TEST_WEBHOOK_URL'));
  assert.ok(!JSON.stringify(badDelivery.issue).includes('secret-path'));
});

test('webhook credentials never bypass or leak into non-webhook transports, and conflicting configs fail closed', async () => {
  const capture = async () => {};
  // 1. owned.testEmailProvider without OPENLUP_EMAIL_API_KEY must still fail with missing_credential even if webhook env vars are present.
  const { owned, sent, calls } = provider();
  const providerWithoutKey = await deliver(owned, {
    OPENLUP_EMAIL_API_KEY: undefined,
    OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook',
    OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN: 'webhook-only-secret',
  });
  assert.equal(providerWithoutKey.mode, 'unavailable');
  assert.equal(providerWithoutKey.issue?.code, 'missing_credential');
  assert.equal(calls.built + sent.length, 0);

  // 2. Direct custom createTransport without OPENLUP_EMAIL_API_KEY must fail with missing_credential and never receive webhook token.
  let seenCredential: string | undefined;
  const customWithoutKey = createStoreEmailDelivery({
    receipts,
    env: {
      OPENLUP_EMAIL_MODE: 'test',
      OPENLUP_EMAIL_FROM: 'store@example.test',
      OPENLUP_EMAIL_TEST_RECIPIENT: 'buyer@example.test',
      OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook',
      OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN: 'webhook-only-secret',
    },
    createTransport: policy => shipped.createOwnedTestEmailTransport(policy, {
      providerKind: 'custom',
      async sendTest(envelope, decision) {
        seenCredential = decision.credential;
        return createInMemoryEmailTransport().send(envelope);
      },
    }),
  });
  assert.equal(customWithoutKey.mode, 'unavailable');
  assert.equal(customWithoutKey.issue?.code, 'missing_credential');
  assert.deepEqual(await customWithoutKey.send(message, capture), { state: 'unavailable' });
  assert.equal(seenCredential, undefined);

  // 3. Conflicting OPENLUP_EMAIL_API_KEY (or owned.testEmailProvider) + OPENLUP_EMAIL_TEST_WEBHOOK_URL fails closed unambiguously.
  const providerConflict = await deliver(owned, {
    OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook',
  });
  assert.equal(providerConflict.mode, 'unavailable');
  assert.equal(providerConflict.issue?.code, 'provider_settings_invalid');
  assert.ok(providerConflict.issue.fix.includes('OPENLUP_EMAIL_API_KEY'));
  assert.ok(providerConflict.issue.fix.includes('OPENLUP_EMAIL_TEST_WEBHOOK_URL'));
  assert.equal(calls.built, 0);

  const shippedConflict = await deliver(shipped, {
    OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook',
  });
  assert.equal(shippedConflict.mode, 'unavailable');
  assert.equal(shippedConflict.issue?.code, 'provider_settings_invalid');
  assert.ok(shippedConflict.issue.fix.includes('OPENLUP_EMAIL_API_KEY'));
  assert.ok(shippedConflict.issue.fix.includes('OPENLUP_EMAIL_TEST_WEBHOOK_URL'));

  // 4. Legacy/custom 1-arg owned.createOwnedTestEmailTransport that ignores the webhook sender must fail closed, never receiving test-webhook-managed.
  let customProviderSends = 0;
  const customOwned: OwnedTestEmail = {
    createOwnedTestEmailTransport: (policy) => createGuardedEmailTransport({
      policy,
      providerKind: 'custom-provider',
      async send(envelope) {
        customProviderSends += 1;
        return createInMemoryEmailTransport().send(envelope);
      },
    }),
  };
  for (const override of [
    { OPENLUP_EMAIL_API_KEY: undefined, OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook' },
    { OPENLUP_EMAIL_API_KEY: 'synthetic-key', OPENLUP_EMAIL_TEST_WEBHOOK_URL: 'http://127.0.0.1:4444/hook' },
  ]) {
    const customWebhookBypass = await deliver(customOwned, override);
    assert.equal(customWebhookBypass.mode, 'unavailable');
    assert.equal(customWebhookBypass.issue?.code, 'provider_settings_invalid');
    assert.ok(customWebhookBypass.issue.fix.includes('OPENLUP_EMAIL_TEST_WEBHOOK_URL'));
    assert.deepEqual(await customWebhookBypass.send(message, capture), { state: 'unavailable' });
  }
  assert.equal(customProviderSends, 0);
});

test('identityMail.recordNotIssued writes identity-events.jsonl only in capture mode and never touches identity.jsonl', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openlup-identity-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = selectDemoConfiguration();
  const { owned } = provider();
  const testDelivery = await deliver(owned);
  assert.equal(testDelivery.mode, 'test');
  const testMail = identityMail(config, testDelivery, dir);
  assert.equal(await testMail.recordNotIssued('operator', 'owner@example.test'), false);
  assert.equal(existsSync(join(dir, 'identity-events.jsonl')), false);

  const captureDelivery = await deliver(owned, { OPENLUP_EMAIL_MODE: 'capture' });
  assert.equal(captureDelivery.mode, 'capture');
  const captureMail = identityMail(config, captureDelivery, dir);
  assert.equal(await captureMail.recordNotIssued('operator', 'owner@example.test'), true);
  assert.equal(existsSync(join(dir, 'identity.jsonl')), false);
  const rows = (await readFile(join(dir, 'identity-events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'code_not_issued');
  assert.equal(rows[0].actor, 'operator');
  assert.equal(rows[0].email, 'owner@example.test');
  assert.ok(Number.isFinite(Date.parse(rows[0].at)));
});
