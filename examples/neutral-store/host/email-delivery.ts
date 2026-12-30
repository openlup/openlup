import { createHash } from 'node:crypto';
import { createGuardedEmailTransport, emailTransportMessageId, guardEmailTransport, type EmailEgressPolicy, type EmailTransport } from '@openlup/platform/communications';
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

const fixes = {
  invalid_mode: 'Set OPENLUP_EMAIL_MODE to capture, disabled or test.',
  invalid_sender: 'Set OPENLUP_EMAIL_FROM to one sender mailbox.',
  invalid_recipient: 'Set OPENLUP_EMAIL_TEST_RECIPIENT or OPENLUP_EMAIL_TEST_RECIPIENTS to approved mailboxes.',
  missing_credential: 'Supply the test credential through OPENLUP_EMAIL_API_KEY.',
  adapter_unavailable: 'Check the createOwnedTestEmailTransport export and imports in owned/email-transport.ts.',
  adapter_unconfigured: 'In owned/email-transport.ts choose a ready sender with testEmailProvider, or configure your own in createOwnedTestEmailTransport.',
  provider_unavailable: 'Set testEmailProvider in owned/email-transport.ts to a function that imports an installed provider entry with createTestEmailSender.',
  provider_settings_invalid: 'Correct the OPENLUP_EMAIL_* settings for the email provider that owned/email-transport.ts selects.',
  adapter_unadmitted: 'Use createGuardedEmailTransport with the supplied policy in createOwnedTestEmailTransport.',
  adapter_failed: 'Check createOwnedTestEmailTransport initialization with the offline preview.',
} as const;
type EmailIssue = keyof typeof fixes;

type EmailSettings = Readonly<Record<string, string | undefined>>;
export interface TestEmailSender {
  readonly providerKind: string;
  sendTest: Parameters<typeof createGuardedEmailTransport>[0]['send'];
}
/** The parts of `owned/email-transport.ts` that test mode reads. A file from an earlier release has no `testEmailProvider`. */
export interface OwnedTestEmail {
  testEmailProvider?: (() => Promise<{ createTestEmailSender(input: { settings: EmailSettings }): TestEmailSender }>) | null;
  createOwnedTestEmailTransport?: (policy: EmailEgressPolicy, sender?: TestEmailSender | null) => EmailTransport | null;
}
/** Only the names of known settings leave a provider's refusal, never its text. */
const emailSettings = [
  'OPENLUP_EMAIL_MODE', 'OPENLUP_EMAIL_FROM', 'OPENLUP_EMAIL_TEST_RECIPIENT', 'OPENLUP_EMAIL_TEST_RECIPIENTS',
  'OPENLUP_EMAIL_API_KEY', 'OPENLUP_EMAIL_TEST_WEBHOOK_URL', 'OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN',
];
class ProviderIssue extends Error {
  readonly issue: 'provider_unavailable' | 'provider_settings_invalid';
  readonly settings: readonly string[];
  constructor(issue: ProviderIssue['issue'], settings: readonly string[] = []) {
    super('starter_email_' + issue);
    this.issue = issue;
    this.settings = settings;
  }
}

export interface TestWebhookEmailSenderOptions {
  readonly settings: EmailSettings;
  readonly storeId?: string;
  readonly kind?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_WEBHOOK_RESPONSE_BYTES = 16 * 1024;
const VALID_MESSAGE_ID = /^[a-z0-9_-]{1,128}$/iu;
const webhookFactories = new WeakSet<NonNullable<StoreEmailOptions['createTransport']>>();

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length')?.trim());
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => {}); return null; }
  const reader = response.body?.getReader();
  if (!reader) { const text = await response.text(); return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null; }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function validateTestWebhookUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '', parsed = trimmed ? URL.parse(trimmed) : null;
  const loopback = parsed?.hostname === '127.0.0.1' || parsed?.hostname === 'localhost' || parsed?.hostname === '[::1]';
  if (!parsed || parsed.username || parsed.password || !parsed.hostname
    || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))) {
    throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_TEST_WEBHOOK_URL']);
  }
  return parsed.href;
}

/**
 * Guarded non-production test email webhook sender.
 * Strictly refuses outside `OPENLUP_EMAIL_MODE=test` and accepts only HTTPS or loopback HTTP endpoints.
 */
export function createTestWebhookEmailSender(input: TestWebhookEmailSenderOptions): TestEmailSender {
  if (input.settings.OPENLUP_EMAIL_MODE !== 'test') throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_MODE']);
  const webhookUrl = validateTestWebhookUrl(input.settings.OPENLUP_EMAIL_TEST_WEBHOOK_URL);
  const token = input.settings.OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN?.trim() || undefined;
  if (token !== undefined && /\p{Cc}/u.test(token)) throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN']);
  const timeoutMs = input.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_TEST_WEBHOOK_URL']);
  const storeId = input.storeId?.trim() || input.settings.OPENLUP_STORE_ID?.trim() || input.settings.OPENLUP_CONFIGURATION?.trim() || null;
  const kind = input.kind?.trim() || 'transactional', fetcher = input.fetch ?? fetch;
  return {
    providerKind: 'test-webhook',
    async sendTest(message, decision) {
      const fail = (httpStatus: number, providerError: string, aborted = false) => ({
        outcome: { ok: false, resendId: null, httpStatus, providerError, aborted, egressMode: decision.mode, egressReason: decision.reason },
        providerResponse: aborted || httpStatus === 0 ? { exception: true, aborted } : { http_status: httpStatus },
      });
      if (decision.mode !== 'sandbox_direct' || decision.environmentTag !== 'non_production'
        || message.to !== decision.recipient || decision.intendedRecipient !== decision.recipient) {
        return { outcome: { ok: false, resendId: null, httpStatus: 0, providerError: 'test_recipient_not_allowed', aborted: false },
          providerResponse: { refused: 'test_recipient_not_allowed' } };
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(message.idempotencyKey ? { 'Idempotency-Key': message.idempotencyKey } : {}) };
      const payload = { to: decision.recipient, from: message.from, subject: message.subject, text: message.text ?? null,
        html: message.html, idempotencyKey: message.idempotencyKey ?? null, storeId, kind };
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = message.signal ? AbortSignal.any([message.signal, timeoutSignal]) : timeoutSignal;
      try {
        const response = await fetcher(webhookUrl, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal });
        if (!response.ok) { await response.body?.cancel().catch(() => {}); return fail(response.status, `test_webhook_http_${response.status}`); }
        const rawText = await readBoundedText(response, MAX_WEBHOOK_RESPONSE_BYTES);
        if (rawText === null) return fail(response.status, 'test_webhook_response_too_large');
        let body: Record<string, unknown> = {};
        if (rawText.trim()) {
          let parsed: unknown;
          try { parsed = JSON.parse(rawText); } catch { parsed = null; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail(response.status, 'test_webhook_response_invalid');
          body = parsed as Record<string, unknown>;
        }
        const supplied = body.providerMessageId ?? body.messageId ?? body.id;
        if (supplied !== undefined && supplied !== null && (typeof supplied !== 'string' || !VALID_MESSAGE_ID.test(supplied))) {
          return fail(response.status, 'test_webhook_message_id_invalid');
        }
        const providerMessageId = typeof supplied === 'string' ? supplied
          : 'wh_' + digest(message.idempotencyKey ?? JSON.stringify([decision.recipient, message.from, message.subject])).slice(0, 32);
        return { outcome: { ok: true, resendId: providerMessageId, httpStatus: response.status, providerError: null, aborted: false,
          egressMode: decision.mode, egressReason: decision.reason }, providerResponse: { providerMessageId } };
      } catch (error) {
        const aborted = message.signal?.aborted === true || timeoutSignal.aborted
          || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
        return fail(0, aborted ? 'test_webhook_timeout' : 'test_webhook_network_error', aborted);
      }
    },
  };
}

/** The chosen ready sender comes first. Its failure is reported and never replaced by the store's own factory. */
export async function testEmailTransport(owned: OwnedTestEmail | undefined, env: EmailSettings): Promise<StoreEmailOptions['createTransport']> {
  const load = owned?.testEmailProvider;
  const hasWebhook = Boolean(env.OPENLUP_EMAIL_TEST_WEBHOOK_URL?.trim());
  if (env.OPENLUP_EMAIL_MODE !== 'test' || load === undefined || load === null) {
    const factory = owned?.createOwnedTestEmailTransport;
    if (env.OPENLUP_EMAIL_MODE === 'test' && factory && hasWebhook) {
      const webhookTransport: NonNullable<StoreEmailOptions['createTransport']> = policy => {
        const candidate = factory(policy, createTestWebhookEmailSender({ settings: env }));
        if (candidate !== null && candidate.providerKind !== 'test-webhook') {
          throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_TEST_WEBHOOK_URL']);
        }
        return candidate;
      };
      webhookFactories.add(webhookTransport);
      return webhookTransport;
    }
    return factory;
  }
  if (hasWebhook) {
    return () => { throw new ProviderIssue('provider_settings_invalid', ['OPENLUP_EMAIL_TEST_WEBHOOK_URL']); };
  }
  let create: Awaited<ReturnType<typeof load>>['createTestEmailSender'] | undefined;
  try { create = (await load()).createTestEmailSender; } catch { /* Reported below without the loader's text. */ }
  return policy => {
    if (typeof create !== 'function') throw new ProviderIssue('provider_unavailable');
    try {
      const sender = create({ settings: env }) as TestEmailSender | null | undefined;
      if (typeof sender?.sendTest !== 'function' || !sender.providerKind) throw new ProviderIssue('provider_unavailable');
      return createGuardedEmailTransport({ policy, providerKind: sender.providerKind,
        send: (message, decision) => sender.sendTest(message, decision) });
    } catch (error) {
      if (error instanceof ProviderIssue) throw error;
      const refusal = error as { code?: unknown; problems?: readonly { setting?: unknown }[] } | null;
      if (refusal?.code !== 'provider_settings_invalid') throw error;
      throw new ProviderIssue('provider_settings_invalid',
        emailSettings.filter(name => refusal.problems?.some(problem => problem.setting === name)));
    }
  };
}

export type EmailAuthorization = () => Promise<boolean | 'defer'>;
export interface StoreEmailDelivery {
  readonly testProfile?: string;
  matchesTestMessage?(message: StoreEmailMessage, fingerprint: string, reference: string): boolean;
  readonly issue?: { code: EmailIssue; fix: string };
  readonly mode: 'capture' | 'test' | 'disabled' | 'unavailable';
  read(messageKey: string): Promise<StoreEmailResult | null>;
  send(message: StoreEmailMessage, capture: () => Promise<void>, signal?: AbortSignal, authorize?: EmailAuthorization): Promise<StoreEmailResult>;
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

/** Resolve approved synthetic test recipients from OPENLUP_EMAIL_TEST_RECIPIENT and/or OPENLUP_EMAIL_TEST_RECIPIENTS. */
function parseTestRecipients(env: EmailSettings): readonly string[] | null {
  const single = env.OPENLUP_EMAIL_TEST_RECIPIENT;
  const list = env.OPENLUP_EMAIL_TEST_RECIPIENTS;
  const recipients = new Set<string>();
  if (single !== undefined && single !== '') {
    if (!mailbox(single)) return null;
    recipients.add(single);
  }
  if (list !== undefined && list !== '') {
    const items = list.split(',').map(item => item.trim());
    if (!items.length || items.some(item => !mailbox(item))) return null;
    for (const item of items) recipients.add(item);
  }
  return recipients.size > 0 ? [...recipients].sort() : null;
}

function project(receipt: TransactionalDeliveryReceipt): StoreEmailResult {
  if (receipt.state === 'accepted') return { state: 'accepted', deliveryReference: receipt.deliveryReference };
  return receipt.errorCode === 'email_delivery_refused' ? { state: 'refused' } : unknown;
}

/** Never expose the rendered message or the provider's raw response in diagnostics. */
export function createStoreEmailDelivery(input: StoreEmailOptions & {
  receipts: TransactionalDeliveryReceiptStore;
  /** Accepted first lines. A message without one of them is refused. */
  signs?: readonly string[] | undefined;
}): StoreEmailDelivery {
  const { receipts, env } = input;
  const requested = env.OPENLUP_EMAIL_MODE ?? 'capture';
  const from = env.OPENLUP_EMAIL_FROM ?? '';
  const allowedList = parseTestRecipients(env);
  const allowedSet = new Set(allowedList ?? []);
  const isWebhookFactory = Boolean(input.createTransport && webhookFactories.has(input.createTransport));
  const apiKey = env.OPENLUP_EMAIL_API_KEY?.trim() ?? '';
  const hasWebhookUrl = Boolean(env.OPENLUP_EMAIL_TEST_WEBHOOK_URL?.trim());
  const credential = isWebhookFactory ? 'test-webhook-managed' : apiKey;
  let transport: EmailTransport | null = null;
  let issue: EmailIssue | undefined, refused: readonly string[] = [];
  if (requested !== 'capture' && requested !== 'disabled' && requested !== 'test') issue = 'invalid_mode';
  else if (requested === 'test') {
    if (!mailbox(from)) issue = 'invalid_sender';
    else if (!allowedList) issue = 'invalid_recipient';
    else if (!credential) issue = 'missing_credential';
    else if (apiKey && hasWebhookUrl) {
      issue = 'provider_settings_invalid';
      refused = ['OPENLUP_EMAIL_API_KEY', 'OPENLUP_EMAIL_TEST_WEBHOOK_URL'];
    } else if (!input.createTransport) issue = 'adapter_unavailable';
    else {
      const policy: EmailEgressPolicy = recipient => allowedSet.has(recipient)
        ? { mode: 'sandbox_direct', environmentTag: 'non_production', intendedRecipient: recipient,
          recipient, credential, reason: 'store_test_recipient' }
        : { mode: 'blocked', reason: 'test_recipient_not_allowed' };
      try {
        const candidate = input.createTransport(policy);
        if (!candidate) issue = 'adapter_unconfigured';
        else if (guardEmailTransport(candidate) !== candidate) issue = 'adapter_unadmitted';
        else transport = candidate;
      } catch (error) {
        issue = error instanceof ProviderIssue ? error.issue : 'adapter_failed';
        if (error instanceof ProviderIssue) refused = error.settings;
      }
    }
  }
  const mode = requested === 'capture' || requested === 'disabled' ? requested
    : transport ? 'test' : 'unavailable';
  const profileBinding = allowedList?.length === 1
    ? emailBinding(from, allowedList[0]!)
    : allowedList ? 'email:' + digest(JSON.stringify([from, ...allowedList])) : '';

  return {
    mode,
    ...(mode === 'test' ? { testProfile: 'test_' + digest(profileBinding).slice(0, 40) } : {}),
    ...(issue ? { issue: { code: issue, fix: refused.length
      ? fixes[issue].replace('the OPENLUP_EMAIL_* settings', refused.join(', ')) : fixes[issue] } } : {}),
    matchesTestMessage({ recipient, templateReference, subject, body }, fingerprint, reference) {
      return mode === 'test' && allowedSet.has(recipient) && reference.startsWith(emailBinding(from, recipient) + ':')
        && fingerprint === digest(JSON.stringify([from, templateReference, recipient, subject, body]));
    },
    async read(key) {
      try {
        const receipt = await receipts.readReceipt(keyFor(key));
        return receipt && receipt.errorCode !== 'email_delivery_deferred' ? project(receipt) : null;
      } catch { return unavailable; }
    },
    async send({ messageKey, templateReference, recipient, subject, body }, capture, signal, authorize) {
      if (mode === 'disabled' || mode === 'unavailable') return { state: mode };
      if (input.signs && !input.signs.some(sign => body.startsWith(sign + '\n'))) return { state: 'refused' };
      if (!messageKey.trim() || !templateReference.trim() || !body.trim() || !subject.trim()
        || (mode === 'test' && /[\r\n]/u.test(subject))) return { state: 'refused' };
      const idempotencyKey = keyFor(messageKey);
      const commandFingerprint = digest(JSON.stringify([from, templateReference, recipient, subject, body]));
      const command = { idempotencyKey, commandFingerprint };
      try {
        const prior = await receipts.readReceipt(idempotencyKey);
        if (prior) {
          if (mode !== 'capture' && prior.commandFingerprint !== commandFingerprint) return { state: 'conflict' };
          if (prior.errorCode !== 'email_delivery_deferred') return project(prior);
        }
        if (signal?.aborted) return unavailable;
        if (mode === 'capture') {
          if (authorize && await authorize() !== true) return { state: 'refused' };
          await capture();
          return { state: 'captured' };
        }
        if (!transport || !allowedSet.has(recipient)) return { state: 'refused' };
        // The installed RPC serializes concurrent writers and increments attemptCount.
        // Only the next claim after an explicitly unsent deferral, or the initial
        // insert winner, may send. A crash or missing acknowledgement keeps
        // this key on hold, including after the provider's dedupe window expires.
        let claim: TransactionalDeliveryReceipt;
        try {
          claim = await receipts.recordFailed({ ...command, errorCode: 'email_delivery_unknown' });
        } catch {
          // A concurrent claim or lost acknowledgement can leave a committed
          // receipt. Reading it back never grants permission to send.
          const current = await receipts.readReceipt(idempotencyKey);
          if (!current || current.idempotencyKey !== idempotencyKey) return unavailable;
          return current.commandFingerprint === commandFingerprint ? project(current) : { state: 'conflict' };
        }
        if (claim.state === 'accepted' || claim.attemptCount !== (prior?.attemptCount ?? 0) + 1) return project(claim);
      } catch { return unavailable; }

      try {
        // A checkout may have settled while the durable send claim was being written.
        const allowed = authorize ? await authorize() : true;
        if (allowed !== true) {
          const errorCode = allowed === 'defer' ? 'email_delivery_deferred' : 'email_delivery_refused';
          return project(await receipts.recordFailed({ ...command, errorCode }));
        }
        if (signal?.aborted) return unknown;
        const html = '<pre>' + body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>';
        const { outcome } = await transport.send({ from, to: recipient, subject, html, text: body,
          idempotencyKey, ...(signal ? { signal } : {}) });
        if (outcome.aborted || signal?.aborted || outcome.egressMode !== 'sandbox_direct') return unknown;
        if (!outcome.ok && [400, 401, 403, 422].includes(outcome.httpStatus)) {
          return project(await receipts.recordFailed({ ...command, errorCode: 'email_delivery_refused' }));
        }
        const id = emailTransportMessageId(outcome);
        if (!outcome.ok || !id || !VALID_MESSAGE_ID.test(id)) return unknown;
        return project(await receipts.recordAccepted({ ...command, deliveryReference: emailBinding(from, recipient) + ':' + id }));
      } catch { return unknown; }
    },
  };
}
