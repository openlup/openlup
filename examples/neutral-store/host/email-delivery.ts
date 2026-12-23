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
  invalid_recipient: 'Set OPENLUP_EMAIL_TEST_RECIPIENT to one approved mailbox.',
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
interface TestEmailSender {
  readonly providerKind: string;
  sendTest: Parameters<typeof createGuardedEmailTransport>[0]['send'];
}
/** The parts of `owned/email-transport.ts` that test mode reads. A file from an earlier release has no `testEmailProvider`. */
export interface OwnedTestEmail {
  testEmailProvider?: (() => Promise<{ createTestEmailSender(input: { settings: EmailSettings }): TestEmailSender }>) | null;
  createOwnedTestEmailTransport?: StoreEmailOptions['createTransport'];
}
/** Only the names of known settings leave a provider's refusal, never its text. */
const emailSettings = ['OPENLUP_EMAIL_FROM', 'OPENLUP_EMAIL_TEST_RECIPIENT', 'OPENLUP_EMAIL_API_KEY'];
class ProviderIssue extends Error {
  readonly issue: 'provider_unavailable' | 'provider_settings_invalid';
  readonly settings: readonly string[];
  constructor(issue: ProviderIssue['issue'], settings: readonly string[] = []) {
    super('starter_email_' + issue);
    this.issue = issue;
    this.settings = settings;
  }
}

/** The chosen ready sender comes first. Its failure is reported and never replaced by the store's own factory. */
export async function testEmailTransport(owned: OwnedTestEmail | undefined, env: EmailSettings): Promise<StoreEmailOptions['createTransport']> {
  const load = owned?.testEmailProvider;
  if (env.OPENLUP_EMAIL_MODE !== 'test' || load === undefined || load === null) return owned?.createOwnedTestEmailTransport;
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
  const allowed = env.OPENLUP_EMAIL_TEST_RECIPIENT ?? '';
  const credential = env.OPENLUP_EMAIL_API_KEY?.trim() ?? '';
  let transport: EmailTransport | null = null;
  let issue: EmailIssue | undefined, refused: readonly string[] = [];
  if (requested !== 'capture' && requested !== 'disabled' && requested !== 'test') issue = 'invalid_mode';
  else if (requested === 'test') {
    if (!mailbox(from)) issue = 'invalid_sender';
    else if (!mailbox(allowed)) issue = 'invalid_recipient';
    else if (!credential) issue = 'missing_credential';
    else if (!input.createTransport) issue = 'adapter_unavailable';
    else {
      const policy: EmailEgressPolicy = recipient => recipient === allowed
        ? { mode: 'sandbox_direct', environmentTag: 'non_production', intendedRecipient: recipient,
          recipient, credential, reason: 'store_test_recipient' }
        : { mode: 'blocked', reason: 'store_recipient_denied' };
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

  return {
    mode,
    ...(mode === 'test' ? { testProfile: 'test_' + digest(emailBinding(from, allowed)).slice(0, 40) } : {}),
    ...(issue ? { issue: { code: issue, fix: refused.length
      ? fixes[issue].replace('the OPENLUP_EMAIL_* settings', refused.join(', ')) : fixes[issue] } } : {}),
    matchesTestMessage({ recipient, templateReference, subject, body }, fingerprint, reference) {
      return mode === 'test' && recipient === allowed && reference.startsWith(emailBinding(from, allowed) + ':')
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
        if (!transport || recipient !== allowed) return { state: 'refused' };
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
        if (!outcome.ok || !id || !/^[a-z0-9_-]{1,128}$/iu.test(id)) return unknown;
        return project(await receipts.recordAccepted({ ...command, deliveryReference: emailBinding(from, recipient) + ':' + id }));
      } catch { return unknown; }
    },
  };
}
