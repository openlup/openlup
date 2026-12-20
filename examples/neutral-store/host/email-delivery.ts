import { createHash } from 'node:crypto';
import { emailTransportMessageId, guardEmailTransport, type EmailEgressPolicy, type EmailTransport } from '@openlup/platform/communications';
import type { TransactionalDeliveryReceipt, TransactionalDeliveryReceiptStore } from '@openlup/platform/communications/contracts';

export interface StoreEmailMessage {
  messageKey: string;
  templateReference: string;
  recipient: string;
  subject: string;
  body: string;
}

export interface StoreEmailResult {
  state: 'captured' | 'accepted' | 'unknown' | 'conflict' | 'refused' | 'disabled' | 'unavailable';
  deliveryReference?: string;
}

export interface StoreEmailDelivery {
  readonly mode: 'capture' | 'test' | 'disabled' | 'unavailable';
  read(messageKey: string): Promise<StoreEmailResult | null>;
  send(message: StoreEmailMessage, capture: () => Promise<void>, signal?: AbortSignal): Promise<StoreEmailResult>;
}

export interface StoreEmailOptions {
  env: Readonly<Record<string, string | undefined>>;
  createTransport?: (policy: EmailEgressPolicy) => EmailTransport | null;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function emailBinding(from: string, recipient: string): string {
  return 'email:' + digest(JSON.stringify([from, recipient]));
}
const keyFor = (messageKey: string) => 'store-email:' + digest(messageKey);
const mailbox = (value: string) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/iu.test(value);
const unknown: StoreEmailResult = { state: 'unknown' };
const unavailable: StoreEmailResult = { state: 'unavailable' };

function project(receipt: TransactionalDeliveryReceipt): StoreEmailResult {
  if (receipt.state === 'accepted') return { state: 'accepted', deliveryReference: receipt.deliveryReference };
  return receipt.errorCode === 'email_delivery_refused' ? { state: 'refused' } : unknown;
}

/** Never expose the rendered message or the provider's raw response in diagnostics. */
export function createStoreEmailDelivery(input: StoreEmailOptions & {
  receipts: TransactionalDeliveryReceiptStore;
}): StoreEmailDelivery {
  const { receipts, env } = input;
  const requested = env.OPENLUP_EMAIL_MODE ?? 'capture';
  const from = env.OPENLUP_EMAIL_FROM ?? '';
  const allowed = env.OPENLUP_EMAIL_TEST_RECIPIENT ?? '';
  const credential = env.OPENLUP_EMAIL_API_KEY?.trim() ?? '';
  let transport: EmailTransport | null = null;
  if (requested === 'test' && mailbox(from) && mailbox(allowed) && credential && input.createTransport) {
    const policy: EmailEgressPolicy = recipient => recipient === allowed
      ? { mode: 'sandbox_direct', environmentTag: 'non_production', intendedRecipient: recipient,
        recipient, credential, reason: 'store_test_recipient' }
      : { mode: 'blocked', reason: 'store_recipient_denied' };
    try {
      const candidate = input.createTransport(policy);
      if (candidate && guardEmailTransport(candidate) === candidate) transport = candidate;
    } catch { /* Missing or invalid application adapter pauses the worker. */ }
  }
  const mode = requested === 'capture' || requested === 'disabled' ? requested
    : transport ? 'test' : 'unavailable';

  return {
    mode,
    async read(key) {
      try {
        const receipt = await receipts.readReceipt(keyFor(key));
        return receipt ? project(receipt) : null;
      } catch { return unavailable; }
    },
    async send({ messageKey, templateReference, recipient, subject, body }, capture, signal) {
      if (mode === 'disabled' || mode === 'unavailable') return { state: mode };
      if (!messageKey.trim() || !templateReference.trim() || !body.trim() || !subject.trim()
        || /[\r\n]/u.test(subject)) return { state: 'refused' };
      const idempotencyKey = keyFor(messageKey);
      const commandFingerprint = digest(JSON.stringify([from, templateReference, recipient, subject, body]));
      const command = { idempotencyKey, commandFingerprint };
      try {
        const prior = await receipts.readReceipt(idempotencyKey);
        if (prior) {
          if (mode !== 'capture' && prior.commandFingerprint !== commandFingerprint) return { state: 'conflict' };
          return project(prior);
        }
        if (signal?.aborted) return unavailable;
        if (mode === 'capture') {
          await capture();
          return { state: 'captured' };
        }
        if (!transport || recipient !== allowed) return { state: 'refused' };
        // The installed RPC serializes concurrent writers and increments attemptCount.
        // Only the insert winner may send. A crash or missing acknowledgement keeps
        // this key on hold, including after the provider's dedupe window expires.
        const claim = await receipts.recordFailed({ ...command, errorCode: 'email_delivery_unknown' });
        if (claim.state === 'accepted' || claim.attemptCount !== 1) return project(claim);
      } catch { return unavailable; }

      try {
        if (signal?.aborted) return unknown;
        const html = '<pre>' + body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>';
        const { outcome } = await transport.send({ from, to: recipient, subject, html, text: body,
          idempotencyKey, ...(signal ? { signal } : {}) });
        if (outcome.aborted || signal?.aborted || outcome.egressMode !== 'sandbox_direct') return unknown;
        if (!outcome.ok && [400, 401, 403, 422].includes(outcome.httpStatus)) {
          return project(await receipts.recordFailed({ ...command, errorCode: 'email_delivery_refused' }));
        }
        const id = emailTransportMessageId(outcome);
        if (!outcome.ok || !id || !/^[a-z0-9_-]{1,128}$/iu.test(id)) return unknown;
        return project(await receipts.recordAccepted({ ...command, deliveryReference: emailBinding(from, recipient) + ':' + id }));
      } catch { return unknown; }
    },
  };
}
