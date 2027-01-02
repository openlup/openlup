import { createHmac } from "node:crypto";
import { timingSafeEqualString } from "../../_internal/timingSafeEqual.js";
import { readProviderSettings } from "../../_internal/providerSettings.js";
import { createGuardedEmailTransport, type EmailEgressPolicy, type EmailEgressContext } from "../emailEgress.js";
import type { EmailMessage, EmailSendResult, EmailTransport } from "../emailTransport.js";
import { processEmailObservation, type EmailObservationPort } from "../emailObservation.js";
import { runDeliveryReconciliation, type DeliveryReconciliationPort, type DeliveryReconciliationResult } from "../deliveryReconciliation.js";

export type ResendTransportOptions = Parameters<typeof createResendTransport>[0];

/** Opt-in Node sender. Every send obtains a fresh validated host egress decision. */
export function createResendTransport(input: {
  policy: EmailEgressPolicy;
  /** Include the validated policy code on blocked outcomes. */
  includeBlockedReason?: boolean;
  environmentTagName: string;
  fetch?: typeof fetch;
}): EmailTransport {
  return createGuardedEmailTransport({
    providerKind: "resend",
    policy: input.policy,
    includeBlockedReason: input.includeBlockedReason,
    send: (message, context) => postResendEmail(message, context, input.environmentTagName, input.fetch ?? fetch),
  });
}

/** One plain ASCII address. Encoded and other reserved domain labels are refused, because a wrong one cannot be told apart safely. */
const mailbox = (value: string) => value.length <= 254
  && /^(?=[^@]{1,64}@)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:(?!..--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{1,63}$/u.test(value);
const mailboxCause = "Test mode sends real email, so it needs one plain ASCII address here, with at most 254 characters. The name before the @ has 1 to 64 letters, digits or marks such as + and -, with single dots only between them. The domain has two or more labels of 1 to 63 letters, digits or inner hyphens. Its last label has letters only, and no label has hyphens in positions 3 and 4, as encoded international names do.";

/**
 * Ready sender for a store's test mode. It reaches one approved mailbox and nobody else.
 * Construction sends nothing. In test mode it throws `provider_settings_invalid` with every wrong setting.
 */
export function createTestEmailSender(input: { settings: Readonly<Record<string, string | undefined>>; fetch?: typeof fetch }): {
  readonly providerKind: string;
  sendTest(message: EmailMessage, decision: Readonly<EmailEgressContext>): Promise<EmailSendResult>;
} {
  const { OPENLUP_EMAIL_MODE: mode } = readProviderSettings(input.settings, {
    OPENLUP_EMAIL_MODE: { optional: true, valid: value => ["capture", "disabled", "test"].includes(value),
      cause: "The sender does not know this delivery mode.", fix: "Use capture, disabled or test, or remove the setting to capture mail." },
  });
  const approved = mode !== "test" ? null : readProviderSettings(input.settings, {
    OPENLUP_EMAIL_FROM: { valid: mailbox, cause: mailboxCause, fix: "Set the sender address that your provider account has verified." },
    OPENLUP_EMAIL_TEST_RECIPIENT: { valid: mailbox, cause: mailboxCause, fix: "Set the one mailbox that may receive test mail." },
    OPENLUP_EMAIL_API_KEY: { valid: value => /^re_[A-Za-z0-9_]+$/u.test(value.trim()),
      cause: "Test mode needs an API key of this email provider.", fix: "Set the key from your provider account through your secret store." },
  }).OPENLUP_EMAIL_TEST_RECIPIENT;
  // Keep the approved address and the request function only, never the settings with their key.
  const { fetch: request } = input;
  return testSender(approved, request);
}

/** The caller still owns both objects. Check and send one copy, so that no later change can reach the request.
 * Named fields only: any other property could still act when the policy result is awaited. An unreadable input is refused. */
function ownCopy(callerMessage: EmailMessage, callerDecision: EmailEgressContext): { message: EmailMessage; decision: Partial<EmailEgressContext> } {
  try {
    const { from, to, subject, html, text, replyTo, idempotencyKey, attachments, signal } = callerMessage;
    const { mode, reason, intendedRecipient, recipient, credential, environmentTag } = callerDecision;
    return {
      message: { from, to, subject, html,
        ...(text === undefined ? {} : { text }), ...(replyTo === undefined ? {} : { replyTo }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }), ...(signal === undefined ? {} : { signal }),
        ...(attachments ? { attachments: attachments.map(({ filename, content }) => ({ filename, content })) } : {}) },
      decision: { mode, reason, intendedRecipient, recipient, credential, environmentTag },
    };
  } catch { return { message: { from: "", to: "", subject: "", html: "" }, decision: {} }; }
}

function testSender(approved: string | null, request: typeof fetch | undefined): ReturnType<typeof createTestEmailSender> {
  return {
    providerKind: "resend",
    async sendTest(callerMessage, callerDecision) {
      const { message, decision } = ownCopy(callerMessage, callerDecision);
      const { reason, credential } = decision;
      const permitted = approved !== null && typeof reason === "string" && typeof credential === "string"
        && !withoutKey(reason, credential).includes(REDACTED) && decision.mode === "sandbox_direct" && decision.environmentTag === "non_production"
        && [message.to, decision.recipient, decision.intendedRecipient].every(recipient => recipient === approved);
      return createGuardedEmailTransport({
        providerKind: "resend",
        policy: () => permitted ? decision as EmailEgressContext : { mode: "blocked", reason: "test_recipient_refused" },
        send: (checked, context) => postResendEmail(checked, context, "openlup_environment", request ?? fetch, context.credential),
      }).send(message);
    },
  };
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_RESEND_TIMEOUT_MS = 15_000;
const MAX_RESEND_RESPONSE_BYTES = 256 * 1024;
const PROVIDER_ERROR_MAX = 240;
const PROVIDER_ERROR_CODE_MAX = 80;
const EMAIL_ADDRESS_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const RESEND_KEY_PATTERN = /\bre_[A-Za-z0-9_]{6,}\b/g;
const WEBHOOK_SECRET_PATTERN = /\bwhsec_[A-Za-z0-9+/=_-]+/g;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}...` : value;
}

const REDACTED = "[redacted]";
/** The provider can repeat the key of the request in any text it returns. */
function withoutKey(value: string, credential = ""): string {
  const key = credential.trim();
  return key ? value.replaceAll(key, REDACTED) : value;
}

function redactSensitiveText(value: string, credential?: string): string {
  return withoutKey(value, credential)
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(RESEND_KEY_PATTERN, "[redacted]")
    .replace(WEBHOOK_SECRET_PATTERN, "[redacted]")
    .replace(EMAIL_ADDRESS_PATTERN, "[email]");
}

function sanitizeProviderText(value: string, credential?: string): string {
  return truncate(redactSensitiveText(value, credential).replace(/\s+/g, " ").trim(), PROVIDER_ERROR_MAX);
}

function sanitizeProviderCode(value: string, credential?: string): string {
  return truncate(withoutKey(value, credential).replace(/[^A-Za-z0-9._:-]/g, "_"), PROVIDER_ERROR_CODE_MAX);
}

interface RequestAbortScope {
  readonly signal: AbortSignal;
  readonly abortPromise: Promise<never>;
  readonly cleanup: () => void;
}

function createRequestAbortScope(callerSignal: AbortSignal | undefined, timeoutMs: number): RequestAbortScope {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      controller.abort(new DOMException("Resend request timed out", "TimeoutError"));
    }, timeoutMs);
  }
  let onAbortPromise: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const rejectAbort = () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("Request aborted", "AbortError"));
    };
    if (controller.signal.aborted) {
      rejectAbort();
    } else {
      onAbortPromise = rejectAbort;
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    }
  });
  abortPromise.catch(() => {});
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    if (onAbortPromise) {
      controller.signal.removeEventListener("abort", onAbortPromise);
      onAbortPromise = undefined;
    }
  };
  return { signal: controller.signal, abortPromise, cleanup };
}

function parseJsonRecord(text: string): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function readBoundedJsonBody(
  res: Response,
  maxBytes: number,
  abortPromise: Promise<never>,
): Promise<Record<string, unknown>> {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Resend response body exceeded ${maxBytes} bytes`);
    }
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await Promise.race([res.text(), abortPromise]);
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Resend response body exceeded ${maxBytes} bytes`);
    }
    return parseJsonRecord(text);
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), abortPromise]);
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Resend response body exceeded ${maxBytes} bytes`);
      }
      chunks.push(chunk.value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  const text = Buffer.concat(chunks, totalBytes).toString("utf8");
  return parseJsonRecord(text);
}

function providerErrorFromBody(body: Record<string, unknown>, httpStatus: number, credential?: string): string {
  const errField = body.error;
  if (typeof errField === "string") return sanitizeProviderText(errField, credential);
  if (errField && typeof errField === "object") {
    const message = (errField as Record<string, unknown>).message;
    if (typeof message === "string") return sanitizeProviderText(message, credential);
  }
  if (typeof body.message === "string") return sanitizeProviderText(body.message, credential);
  return `Resend HTTP ${httpStatus}`;
}

function providerErrorCodeFromBody(body: Record<string, unknown>, credential?: string): string | null {
  const errField = body.error;
  const errorRecord = errField && typeof errField === "object"
    ? (errField as Record<string, unknown>)
    : {};
  const candidates = [
    errorRecord.code,
    errorRecord.name,
    errorRecord.type,
    body.code,
    body.name,
    body.type,
  ];
  const value = candidates.find((candidate) => typeof candidate === "string" && candidate.trim() !== "");
  return typeof value === "string" ? sanitizeProviderCode(value, credential) : null;
}

function providerErrorResponse(body: Record<string, unknown>, httpStatus: number, credential?: string): Record<string, unknown> {
  const providerErrorMessage = providerErrorFromBody(body, httpStatus, credential);
  const providerErrorCode = providerErrorCodeFromBody(body, credential);
  return {
    http_status: httpStatus,
    provider_error_message: providerErrorMessage,
    ...(providerErrorCode ? { provider_error_code: providerErrorCode } : {}),
  };
}

const reservedMessageHeaders = new Set([
  "to", "cc", "bcc", "from", "sender", "reply-to", "return-path", "subject", "content-type", "content-transfer-encoding",
  "mime-version", "authorization", "idempotency-key", "x-original-recipient", "dkim-signature", "received", "tojson",
]);

function messageHeaders(value: Readonly<Record<string, string>>): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const seen = new Set<string>();
  const entries = Object.entries(value);
  for (const [name, text] of entries) {
    const key = name.toLowerCase();
    if (!/^[A-Za-z0-9-]+$/u.test(name) || seen.has(key) || reservedMessageHeaders.has(key) || key.startsWith("resent-")
      || typeof text !== "string" || /[^\t\P{Cc}]/u.test(text)) return null;
    seen.add(key);
  }
  return Object.fromEntries(entries);
}

async function postResendEmail(
  input: EmailMessage, context: Readonly<EmailEgressContext>, environmentTagName: string, fetcher: typeof fetch, secret?: string,
): Promise<EmailSendResult> {
  const custom = input.headers === undefined ? undefined : messageHeaders(input.headers);
  if (custom === null) return {
    outcome: { ok: false, resendId: null, httpStatus: 0, providerError: "invalid_email_headers", aborted: false },
    providerResponse: {},
  };
  const headers: Record<string, string> = {
    Authorization: `Bearer ${context.credential}`,
    "Content-Type": "application/json",
  };
  if (input.idempotencyKey !== undefined) headers["Idempotency-Key"] = input.idempotencyKey;
  if (context.mode === "sandbox_sink") headers["X-Original-Recipient"] = context.intendedRecipient;
  const scope = createRequestAbortScope(input.signal, DEFAULT_RESEND_TIMEOUT_MS);
  try {
    const res = await Promise.race([
      fetcher(RESEND_ENDPOINT, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: input.from,
          to: [context.recipient],
          subject: input.subject,
          html: input.html,
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.replyTo === undefined ? {} : { reply_to: input.replyTo }),
          ...(custom === undefined ? {} : { headers: custom }),
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          tags: [{
            name: environmentTagName,
            value: context.environmentTag,
          }],
        }),
        redirect: "manual",
        signal: scope.signal,
      }),
      scope.abortPromise,
    ]);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return {
        outcome: {
          ok: false,
          resendId: null,
          httpStatus: res.status,
          providerError: `Resend HTTP ${res.status}`,
          providerErrorCode: null,
          aborted: false,
          egressMode: context.mode,
          egressReason: context.reason,
        },
        providerResponse: providerErrorResponse({}, res.status, secret),
      };
    }
    const body = await readBoundedJsonBody(res, MAX_RESEND_RESPONSE_BYTES, scope.abortPromise);
    if (!res.ok) {
      const providerErrorMessage = providerErrorFromBody(body, res.status, secret);
      const providerErrorCode = providerErrorCodeFromBody(body, secret);
      return {
        outcome: {
          ok: false,
          resendId: null,
          httpStatus: res.status,
          providerError: providerErrorMessage,
          providerErrorCode,
          aborted: false,
          egressMode: context.mode,
          egressReason: context.reason,
        },
        providerResponse: providerErrorResponse(body, res.status, secret),
      };
    }
    const id = typeof body.id === "string" ? withoutKey(body.id, secret) : null;
    return {
      outcome: {
        ok: true,
        resendId: id,
        httpStatus: res.status,
        providerError: null,
        aborted: false,
        egressMode: context.mode,
        egressReason: context.reason,
      },
      providerResponse: { id },
    };
  } catch (err) {
    const aborted =
      input.signal?.aborted === true ||
      scope.signal.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    const msg = err instanceof Error ? err.message : String(err);
    return {
      outcome: {
        ok: false,
        resendId: null,
        httpStatus: 0,
        providerError: sanitizeProviderText(msg, secret),
        aborted,
        egressMode: context.mode,
        egressReason: context.reason,
      },
      providerResponse: { exception: true, aborted },
    };
  } finally {
    scope.cleanup();
  }
}

interface ResendEmailReadResult {
  ok: boolean;
  httpStatus: number;
  lastEvent: string | null;
  recipientEmail: string | null;
  providerError: string | null;
}

function readFirstRecipient(value: unknown): string | null {
  if (typeof value === "string" && value.includes("@")) return value;
  if (!Array.isArray(value)) return null;
  return value.find((recipient): recipient is string =>
    typeof recipient === "string" && recipient.includes("@")
  ) ?? null;
}

// Read-only status retrieval for the delivery reconciliation poller
// (docs/platform/RUNTIME_AND_SELF_HOSTING.md Wave 4). No egress gating needed: this never
// sends mail — it only reads the provider's view of an already-sent message.
async function getResendEmail(input: {
  apiKey: string;
  resendId: string;
  signal?: AbortSignal;
}, fetcher: typeof fetch): Promise<ResendEmailReadResult> {
  const scope = createRequestAbortScope(input.signal, DEFAULT_RESEND_TIMEOUT_MS);
  try {
    const res = await Promise.race([
      fetcher(`${RESEND_ENDPOINT}/${encodeURIComponent(input.resendId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${input.apiKey}` },
        redirect: "manual",
        signal: scope.signal,
      }),
      scope.abortPromise,
    ]);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        httpStatus: res.status,
        lastEvent: null,
        recipientEmail: null,
        providerError: `Resend HTTP ${res.status}`,
      };
    }
    const parsed = await readBoundedJsonBody(res, MAX_RESEND_RESPONSE_BYTES, scope.abortPromise);
    if (!res.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        lastEvent: null,
        recipientEmail: null,
        providerError: providerErrorFromBody(parsed, res.status, input.apiKey),
      };
    }
    const lastEvent = typeof parsed.last_event === "string" ? parsed.last_event : null;
    return {
      ok: true,
      httpStatus: res.status,
      lastEvent,
      recipientEmail: readFirstRecipient(parsed.to),
      providerError: null,
    };
  } catch (error) {
    return {
      ok: false,
      httpStatus: 0,
      lastEvent: null,
      recipientEmail: null,
      providerError: error instanceof Error ? sanitizeProviderText(error.message, input.apiKey) : "fetch_failed",
    };
  } finally {
    scope.cleanup();
  }
}

/** Poll existing IDs through the neutral runner; never retries a send. */
export function runResendDeliveryReconciliation(input: {
  port: DeliveryReconciliationPort;
  now: string;
  graceMinutes: number;
  limit: number;
  apiKey: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<DeliveryReconciliationResult> {
  return runDeliveryReconciliation({
    port: input.port, now: input.now, graceMinutes: input.graceMinutes, limit: input.limit,
    readEmail: messageId => getResendEmail({ apiKey: input.apiKey, resendId: messageId, signal: input.signal }, input.fetch ?? fetch),
    observationFor: read => {
      const status = read.lastEvent;
      if (!status || !["delivered", "delivery_delayed", "bounced", "complained", "failed"].includes(status)) return null;
      return { eventType: `email.${status}`, terminal: ["bounced", "complained", "failed"].includes(status) };
    },
  });
}

const eventKinds = new Map([
  ["email.sent", "sent"], ["email.delivered", "delivered"], ["email.delivery_delayed", "delivery_delayed"],
  ["email.opened", "open"], ["email.clicked", "click"], ["email.bounced", "bounce"],
  ["email.complained", "complaint"], ["email.failed", "failed"], ["email.suppressed", "suppressed"], ["email.scheduled", "scheduled"],
]);

/** Authenticate untouched bytes before decoding. now returns UTC seconds; receiver defaults to non-production. */
export function createResendWebhookHandler(input: ({
  port: EmailObservationPort;
  createPort?: never;
} | {
  port?: never;
  createPort: () => EmailObservationPort | Promise<EmailObservationPort>;
}) & {
  /** Best effort after authentication. No message contents or addresses. */
  recordAttempt?: (attempt: {
    outcome: "unsupported_event" | "missing_email_id" | "foreign_send_not_found";
    webhookId: string | null;
  }) => void | Promise<void>;
  webhookSecret: string;
  environmentTagName: string;
  resolveReceiverEnvironmentTag?: () => "production" | "non_production";
  now?: () => number;
  receivedAt?: () => Date;
}): (request: {
  method?: string;
  rawBody: string | Uint8Array;
  headers: { webhookId?: string; timestamp?: string; signature?: string };
}) => Promise<{ status: number; body: Record<string, unknown> | "ok" }> {
  return async request => {
    if (request.method === "OPTIONS") return { status: 200, body: "ok" };
    if (!verifyResendWebhookSignature({ ...request.headers, rawBody: request.rawBody, secret: input.webhookSecret, now: input.now })) {
      return { status: 401, body: { error: "Invalid signature" } };
    }
    try {
      const payload: unknown = JSON.parse(typeof request.rawBody === "string" ? request.rawBody : Buffer.from(request.rawBody).toString("utf8"));
      const type = isRecord(payload) ? payload.type : null;
      const data = isRecord(payload) ? payload.data : null;
      const ignore = async (outcome: "unsupported_event" | "missing_email_id" | "foreign_send_not_found") => {
        try {
          await input.recordAttempt?.({ outcome, webhookId: request.headers.webhookId ?? null });
        } catch {
          // Telemetry cannot turn an ignored delivery into a retry.
        }
        return { status: 200, body: outcome === "unsupported_event" ? { ignored: true } : { ignored: true, reason: outcome } };
      };
      if (typeof type !== "string" || !eventKinds.has(type)) return ignore("unsupported_event");
      const messageId = isRecord(data) && typeof data.email_id === "string" ? data.email_id : null;
      if (!messageId) return ignore("missing_email_id");
      const tag = readEnvironmentTag(data, input.environmentTagName);
      if (tag && tag !== (input.resolveReceiverEnvironmentTag?.() ?? "non_production")) {
        return ignore("foreign_send_not_found");
      }
      const disposition = await processEmailObservation({
        port: input.port ?? await input.createPort(), messageId,
        observation: () => {
          const time = resolveEventTime(isRecord(payload) ? payload.created_at : null, request.headers.timestamp, input.receivedAt?.() ?? new Date());
          return { eventType: type, eventAt: time.eventAt, metadata: {
            providerEventId: request.headers.webhookId ?? null, eventMetadata: data ?? {},
            link: isRecord(data) && isRecord(data.click) && typeof data.click.link === "string" ? data.click.link : null,
            source: "resend-webhook", eventTimeSource: time.source,
          } };
        },
      });
      return disposition.outcome === "send_not_found"
        ? { status: 200, body: { ignored: true, reason: "send_not_found" } }
        : { status: 200, body: { success: true } };
    } catch {
      return { status: 500, body: { error: "Webhook processing failed" } };
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function readEnvironmentTag(data: unknown, tagName: string): "production" | "non_production" | null {
  if (!isRecord(data)) return null;
  const tags = data.tags;
  const value = Array.isArray(tags)
    ? tags.find(entry => isRecord(entry) && entry.name === tagName)?.value
    : isRecord(tags) ? tags[tagName] : null;
  return value === "production" || value === "non_production" ? value : null;
}
function resolveEventTime(createdAt: unknown, timestamp: string | undefined, receivedAt: Date) {
  if (typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt))) {
    return { eventAt: new Date(createdAt).toISOString(), source: "provider_created_at" };
  }
  const seconds = Number(timestamp);
  if (Number.isFinite(seconds) && seconds > 0) return { eventAt: new Date(seconds * 1000).toISOString(), source: "svix_timestamp" };
  return { eventAt: receivedAt.toISOString(), source: "received_at" };
}

function verifyResendWebhookSignature(input: { rawBody: string | Uint8Array; webhookId?: string; timestamp?: string; signature?: string; secret: string; now?: () => number }): boolean {
  const { webhookId, timestamp, signature, rawBody, secret } = input;
  if (!webhookId || !timestamp || !signature || !secret) return false;

  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) return false;
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  if (Math.abs(now() - timestampSeconds) > 300) return false;

  const secretKey = signingSecret(secret);
  if (secretKey === null) return false;

  const expected = createHmac("sha256", secretKey)
    .update(`${webhookId}.${timestamp}.`).update(rawBody)
    .digest("base64");
  return signature.split(" ").some((member) =>
    timingSafeStringEqual(member, `v1,${expected}`) || timingSafeStringEqual(member, expected));
}

function signingSecret(secret: string): Buffer | string | null {
  if (!secret.startsWith("whsec_")) return secret;
  // Svix encodes endpoint secrets after the whsec_ prefix. Buffer preserves the
  // decoded bytes for node:crypto rather than treating the base64 text as a key.
  // Buffer.from(base64) is deliberately permissive, so reject empty, malformed,
  // or non-canonical input before it can silently become an empty/partial key.
  const encoded = secret.slice("whsec_".length);
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) return null;
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length === 0) return null;
  const canonicalPadded = decoded.toString("base64");
  const canonicalUnpadded = canonicalPadded.replace(/=+$/, "");
  return encoded === canonicalPadded || encoded === canonicalUnpadded ? decoded : null;
}

function timingSafeStringEqual(left: string, right: string): boolean {
  return timingSafeEqualString(left, right);
}
