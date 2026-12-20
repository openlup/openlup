import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryEmailTransport, failedEmailTransportResult, type EmailEgressPolicy, type EmailTransport } from '@openlup/platform/communications';
import { createOwnedEmailTransport, createOwnedTestEmailTransport } from './email-transport.ts';

test('createOwnedEmailTransport defaults to zero-credential in-memory sandbox capture', async () => {
  const composed = createOwnedEmailTransport();
  assert.equal(composed.mode, 'sandbox');
  assert.ok(composed.captured);
  const result = await composed.transport.send({
    from: 'store@example.test',
    to: 'buyer@example.test',
    subject: 'Order confirmed',
    html: '<p>Confirmed</p>',
  });
  assert.equal(result.outcome.ok, true);
  assert.equal(composed.captured.sent.length, 1);
});

test('createOwnedEmailTransport wraps an external provider transport with fail-closed policy guards', async () => {
  let called = 0;
  const custom: EmailTransport = {
    providerKind: 'stub_email',
    async send() {
      called += 1;
      return {
        outcome: { ok: true, resendId: 'msg_test_001', providerError: null, httpStatus: 200, aborted: false },
        providerResponse: { id: 'msg_test_001' },
      };
    },
  };
  const composed = createOwnedEmailTransport({ transport: custom });
  assert.equal(composed.mode, 'provider');
  assert.equal(composed.captured, null);
  assert.equal(composed.transport.providerKind, 'stub_email');
  const refused = await composed.transport.send({
    from: 'store@example.test',
    to: 'buyer@example.test',
    subject: 'Blocked unadmitted transport',
    html: '<p>Test</p>',
  });
  assert.equal(refused.outcome.ok, false);
  assert.equal(called, 0);
});

test('preview a scoped test message offline and verify refusal and acknowledgement handling', async () => {
  const { createStoreEmailDelivery } = await import('../host/email-delivery.ts');
  const message = { recipient: 'buyer@example.test', messageKey: 'example:1', templateReference: 'example',
    subject: 'Order received', body: 'Item <one> & <two>' };
  const env = { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_TEST_RECIPIENT: message.recipient,
    OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic' };
  const receipts: import('@openlup/platform/communications/contracts').TransactionalDeliveryReceiptStore = {
    async readReceipt() { return null; },
    async recordFailed(input) { return { ...input, state: 'failed', attemptCount: 1, deliveryReference: null }; },
    async recordAccepted() { throw new Error('lost acknowledgement'); },
  };
  let captures = 0, requests = 0;
  const capture = async () => { captures++; };
  const local = createStoreEmailDelivery({ receipts, env: {} });
  assert.equal(local.mode, 'capture');
  assert.deepEqual(await local.send(message, capture), { state: 'captured' });
  assert.equal(captures, 1);
  const preview = createInMemoryEmailTransport();
  const createTransport = (policy: EmailEgressPolicy) => createOwnedTestEmailTransport(policy, { providerKind: 'synthetic',
    async sendTest(envelope, decision) {
      assert.equal(decision.mode, 'sandbox_direct');
      assert.equal(decision.environmentTag, 'non_production');
      assert.equal(decision.credential, env.OPENLUP_EMAIL_API_KEY);
      assert.equal(decision.intendedRecipient, message.recipient);
      assert.equal(envelope.to, message.recipient);
      requests++;
      if (requests === 1) return preview.send(envelope);
      const result = failedEmailTransportResult();
      result.outcome.ok = requests === 2;
      result.outcome.httpStatus = requests === 2 ? 200 : requests === 3 ? 503 : 403;
      return result;
    },
  });
  const missing = createStoreEmailDelivery({ receipts, env });
  assert.equal(missing.mode, 'unavailable');
  assert.equal(missing.issue?.code, 'adapter_unavailable');
  const raw = createStoreEmailDelivery({ receipts, env,
    createTransport: () => ({ providerKind: 'raw', send: preview.send }) });
  assert.equal(raw.mode, 'unavailable');
  assert.equal(raw.issue?.code, 'adapter_unadmitted');
  const failed = createStoreEmailDelivery({ receipts, env, createTransport: () => { throw new Error(env.OPENLUP_EMAIL_API_KEY); } });
  assert.equal(failed.issue?.code, 'adapter_failed');
  assert.ok(!JSON.stringify(failed.issue).includes(env.OPENLUP_EMAIL_API_KEY));
  // Exercise the owned wiring independently of the host's address check.
  const blocked = createTransport(() => ({ mode: 'blocked', reason: 'denied' }));
  assert.ok(blocked);
  assert.equal((await blocked.send({ from: env.OPENLUP_EMAIL_FROM, to: message.recipient,
    subject: message.subject, html: message.body })).outcome.ok, false);
  assert.equal(requests, 0);
  const delivery = createStoreEmailDelivery({ receipts, env, createTransport });
  assert.equal(delivery.mode, 'test');
  const explicit = createStoreEmailDelivery({ receipts, env: { OPENLUP_EMAIL_MODE: 'capture' }, createTransport });
  for (const subject of ['Order received\n', 'Order received\r']) {
    const localized = { ...message, subject };
    for (const mailbox of [local, explicit]) {
      const before: number = captures;
      assert.deepEqual(await mailbox.send(localized, capture), { state: 'captured' });
      assert.equal(captures, before + 1);
    }
    assert.deepEqual(await delivery.send(localized, capture), { state: 'refused' });
    assert.equal(requests, 0);
  }
  for (const recipient of ['other@example.test', message.recipient + ',other@example.test']) {
    assert.deepEqual(await delivery.send({ ...message, recipient }, capture), { state: 'refused' });
  }
  for (const address of ['', '*@example.test', 'a@example.test,b@example.test']) {
    assert.equal(createStoreEmailDelivery({ receipts, createTransport, env: { ...env, OPENLUP_EMAIL_TEST_RECIPIENT: address } }).mode, 'unavailable');
  }
  assert.equal(requests, 0);
  // A claim can commit even when the worker never receives its acknowledgement.
  for (const [result, state] of [['committed', 'unknown'], ['changed', 'conflict'], ['missing', 'unavailable']] as const) {
    let committed: import('@openlup/platform/communications/contracts').TransactionalDeliveryReceipt | null = null;
    const calls: string[] = [];
    const uncertain = createStoreEmailDelivery({ env, createTransport, receipts: {
      ...receipts,
      async readReceipt(key) {
        calls.push('read');
        return committed?.idempotencyKey === key ? committed : null;
      },
      async recordFailed(input) {
        calls.push('claim');
        if (result !== 'missing') committed = { ...input, state: 'failed', attemptCount: 1, deliveryReference: null,
          commandFingerprint: result === 'changed' ? '0'.repeat(64) : input.commandFingerprint };
        throw new Error('lost claim acknowledgement');
      },
    } });
    assert.deepEqual(await uncertain.send(message, capture), { state });
    assert.deepEqual(calls, ['read', 'claim', 'read']);
    assert.equal(requests, 0);
  }
  for (const state of ['unknown', 'unknown', 'unknown', 'refused']) {
    assert.deepEqual(await delivery.send({ ...message, messageKey: 'preview:' + requests }, capture), { state });
  }
  assert.equal(requests, 4);
  assert.equal(captures, 5);
  assert.deepEqual(preview.sent[0], { from: env.OPENLUP_EMAIL_FROM, to: message.recipient, subject: message.subject,
    text: message.body, html: '<pre>Item &lt;one&gt; &amp; &lt;two&gt;</pre>',
    idempotencyKey: preview.sent[0]?.idempotencyKey });
});
