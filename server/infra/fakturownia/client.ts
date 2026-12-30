import { exactJsonNumber } from "../../shared/exactJsonNumber.js";
import {
  readFakturowniaActivationGate,
  readFakturowniaReadinessConfig,
} from "#accounting-provider-activation";

export interface FakturowniaClientConfig {
  baseUrl: string;
  apiToken: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_JSON_RESPONSE_BYTES = 1 * 1024 * 1024;
const MAX_BINARY_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface FakturowniaClient {
  createInvoice(payload: Record<string, unknown>): Promise<FakturowniaInvoiceResult>;
  findInvoiceByOid(oid: string, purpose?: "correction"): Promise<FakturowniaInvoiceResult | null>;
  createCorrection(payload: Record<string, unknown>): Promise<FakturowniaInvoiceResult>;
  sendInvoiceEmail(invoiceId: string): Promise<FakturowniaEmailResult>;
  downloadInvoicePdf(invoiceId: string): Promise<FakturowniaPdfResult>;
  downloadKsefAttachment(invoiceId: string, kind: "gov" | "gov_upo"): Promise<FakturowniaPdfResult>;
  getInvoiceKsefStatus(invoiceId: string): Promise<FakturowniaKsefStatusResult>;
}

export interface FakturowniaInvoiceResult {
  providerInvoiceId: string;
  providerInvoiceNumber: string | null;
  raw: Record<string, unknown>;
}

export interface FakturowniaEmailResult {
  status: "sent";
}

export interface FakturowniaKsefStatusResult {
  ksefStatus: "pending" | "accepted" | "rejected" | "not_submitted";
  ksefNumber: string | null;
  raw: Record<string, unknown>;
}

export interface FakturowniaPdfResult {
  content: Buffer;
  contentType: string;
}

export function readFakturowniaClientConfig(env: Record<string, string | undefined>): FakturowniaClientConfig | null {
  const readiness = readFakturowniaReadinessConfig(env);
  if (!readiness.enabled) return null;
  return readFakturowniaBaseConfig(env);
}

export function readFakturowniaReadClientConfig(env: Record<string, string | undefined>): FakturowniaClientConfig | null {
  if (env.FAKTUROWNIA_PROVIDER_ENABLED !== "true") return null;
  if (!readFakturowniaActivationGate(env).allowed) return null;
  return readFakturowniaBaseConfig(env);
}

function readFakturowniaBaseConfig(env: Record<string, string | undefined>): FakturowniaClientConfig | null {
  const baseUrl = env.FAKTUROWNIA_BASE_URL?.replace(/\/+$/, "");
  const apiToken = env.FAKTUROWNIA_API_TOKEN;
  return baseUrl && apiToken ? { baseUrl, apiToken } : null;
}

export function createFakturowniaClient(
  config: FakturowniaClientConfig,
  fetchImpl: typeof fetch = fetch,
): FakturowniaClient {
  return {
    async createInvoice(payload) {
      const body = await requestJson(fetchImpl, config, "/invoices.json", {
        method: "POST",
        body: JSON.stringify(withApiToken(payload, config.apiToken)),
      });
      return mapInvoiceResult(body);
    },

    async findInvoiceByOid(oid, purpose) {
      const body = await requestJson(
        fetchImpl,
        config,
        `/invoices.json?oid=${encodeURIComponent(oid)}&period=all&per_page=2`,
        { method: "GET" },
        { correction: purpose === "correction" },
      );
      if (!Array.isArray(body)) throw new Error("fakturownia_invoice_lookup_response_invalid");
      if (body.length === 0) return null;
      const matches = body.filter((entry) => (
        entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).oid === oid
      ));
      if (matches.length === 0) throw Object.assign(new Error("fakturownia_invoice_lookup_oid_mismatch"), { kind: "blocked" });
      if (matches.length > 1) throw Object.assign(new Error("fakturownia_invoice_lookup_ambiguous"), { kind: "blocked" });
      return mapInvoiceResult(matches[0], purpose);
    },

    async createCorrection(payload) {
      const body = await requestJson(fetchImpl, config, "/invoices.json", {
        method: "POST",
        body: JSON.stringify(withApiToken(payload, config.apiToken)),
      }, { correction: true });
      return mapInvoiceResult(body, "correction");
    },

    // Delivers to the document's own buyer_email; a 2xx does not prove the
    // provider dispatched anything (observed for kind=correction documents).
    // The documented `email_to` parameter can override the recipient if that
    // ever needs to change.
    async sendInvoiceEmail(invoiceId) {
      await requestJson(fetchImpl, config, `/invoices/${encodeURIComponent(invoiceId)}/send_by_email.json`, {
        method: "POST",
        body: JSON.stringify({ email_pdf: true }),
      }, { apiTokenInQuery: true });
      return { status: "sent" };
    },

    async downloadInvoicePdf(invoiceId) {
      return requestPdf(fetchImpl, config, `/invoices/${encodeURIComponent(invoiceId)}.pdf`);
    },

    async downloadKsefAttachment(invoiceId, kind) {
      return requestBinary(fetchImpl, config, `/invoices/${encodeURIComponent(invoiceId)}/attachment`, {
        accept: kind === "gov" ? "application/xml,text/xml,*/*" : "application/xml,text/xml,application/pdf,*/*",
        query: { kind },
        fallbackContentType: kind === "gov" ? "application/xml" : "application/octet-stream",
      });
    },

    async getInvoiceKsefStatus(invoiceId) {
      const body = await requestJson(fetchImpl, config, `/invoices/${encodeURIComponent(invoiceId)}.json`, {
        method: "GET",
      });
      const invoice = body && typeof body === "object" ? body as Record<string, unknown> : {};
      return {
        ksefStatus: mapKsefStatus(invoice.gov_status),
        ksefNumber: typeof invoice.gov_id === "string" ? invoice.gov_id : null,
        raw: sanitizeProviderResponse(invoice),
      };
    },
  };
}

async function requestPdf(
  fetchImpl: typeof fetch,
  config: FakturowniaClientConfig,
  path: string,
): Promise<FakturowniaPdfResult> {
  return requestBinary(fetchImpl, config, path, {
    accept: "application/pdf",
    fallbackContentType: "application/pdf",
  });
}

function resolveFakturowniaUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const resolved = !path.startsWith("/") || path.startsWith("//") || path.includes("\\") ? null : new URL(path, base);
  if (!resolved || resolved.origin !== base.origin) throw new Error("fakturownia_invalid_request_url");
  return resolved;
}

async function requestBinary(
  fetchImpl: typeof fetch,
  config: FakturowniaClientConfig,
  path: string,
  options: {
    accept: string;
    fallbackContentType: string;
    query?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<FakturowniaPdfResult> {
  const url = resolveFakturowniaUrl(config.baseUrl, path);
  url.searchParams.set("api_token", config.apiToken);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    url.searchParams.set(key, value);
  }
  return withRequestTimeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.signal, async (signal, isTimeout) => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { Accept: options.accept },
      });
    } catch (error) {
      throw sanitizeTransportError("binary", error, config.apiToken, isTimeout());
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`accounting_binary_redirect_refused:${response.status}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`fakturownia_binary_request_failed:${response.status}`);
    }
    let content: Buffer;
    try {
      content = await readBoundedBytes(response, signal, MAX_BINARY_RESPONSE_BYTES);
    } catch (error) {
      throw sanitizeTransportError("binary", error, config.apiToken, isTimeout());
    }
    return {
      content,
      contentType: response.headers?.get("content-type") ?? options.fallbackContentType,
    };
  });
}

// Keep a conflicting gross present, even on a receipt without an ID. The
// adapter rejects null on the selected row after checking identity and currency.
function correctionField(key: string, value: unknown, context?: { source?: string }): unknown {
  if (key === "price_gross" && typeof value === "number" && !exactJsonNumber(value, context?.source)) return null;
  return value;
}

async function requestJson(
  fetchImpl: typeof fetch,
  config: FakturowniaClientConfig,
  path: string,
  init: RequestInit,
  options: { apiTokenInQuery?: boolean; correction?: boolean } = {},
): Promise<unknown> {
  const url = resolveFakturowniaUrl(config.baseUrl, path);
  if ((init.method ?? "GET").toUpperCase() === "GET" || options.apiTokenInQuery) {
    url.searchParams.set("api_token", config.apiToken);
  }
  return withRequestTimeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, init.signal ?? undefined, async (signal, isTimeout) => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        redirect: "manual",
        signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      throw sanitizeTransportError("json", error, config.apiToken, isTimeout());
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`accounting_redirect_refused:${response.status}`);
    }
    let text: string;
    try {
      text = await readBoundedText(response, signal, MAX_JSON_RESPONSE_BYTES);
    } catch (error) {
      if (!response.ok && !isTimeout()) {
        throw new Error(`fakturownia_request_failed:${response.status}:`);
      }
      throw sanitizeTransportError("json", error, config.apiToken, isTimeout());
    }
    if (!response.ok) {
      throw new Error(`fakturownia_request_failed:${response.status}:${sanitizeProviderErrorText(text, config.apiToken)}`);
    }
    if (!text) return {};
    try {
      return JSON.parse(text, options.correction ? correctionField : undefined);
    } catch (error) {
      // A valid but excessively nested reply can exhaust the reviver stack.
      // Do not retry a credit whose numeric evidence could not be checked.
      if (options.correction && !(error instanceof SyntaxError)) {
        throw Object.assign(new Error("accounting_correction_amount_mismatch"), { kind: "blocked" });
      }
      throw sanitizeTransportError("json", error, config.apiToken, isTimeout());
    }
  });
}

class ResponseBodyTooLargeError extends Error {
  constructor() {
    super("response_body_too_large");
    this.name = "ResponseBodyTooLargeError";
  }
}

async function withRequestTimeout<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal, isTimeout: () => boolean) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("request_timeout"));
  }, timeoutMs);

  let onCallerAbort: (() => void) | undefined;
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      onCallerAbort = () => controller.abort(callerSignal.reason);
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  try {
    return await fn(controller.signal, () => timedOut);
  } finally {
    clearTimeout(timeout);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

async function readBoundedBytes(response: Response, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  signal.throwIfAborted();
  checkContentLength(response, maxBytes);
  const body = response.body;
  if (body == null) {
    const buffer = await raceAbort(response.arrayBuffer(), signal);
    if (buffer.byteLength > maxBytes) throw new ResponseBodyTooLargeError();
    return Buffer.from(buffer);
  }
  return readStreamBounded(body, signal, maxBytes);
}

async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  signal.throwIfAborted();
  checkContentLength(response, maxBytes);
  const body = response.body;
  if (body == null) {
    const text = await raceAbort(response.text(), signal);
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ResponseBodyTooLargeError();
    return text;
  }
  const bytes = await readStreamBounded(body, signal, maxBytes);
  return bytes.toString("utf8");
}

function checkContentLength(response: Response, maxBytes: number): void {
  const contentLength = response.headers?.get("content-length") ?? null;
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new ResponseBodyTooLargeError();
  }
}

async function readStreamBounded(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Buffer> {
  const reader = body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => {
      reject(signal.reason ?? new Error("response_body_aborted"));
      void reader.cancel().catch(() => {});
    };
    if (signal.aborted) {
      fail();
      return;
    }
    onAbort = fail;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      signal.throwIfAborted();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseBodyTooLargeError();
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* stream already cancelled or locked */ }
  }
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("response_body_aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const value = await Promise.race([promise, aborted]);
    signal.throwIfAborted();
    return value;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function sanitizeTransportError(
  kind: "binary" | "json",
  error: unknown,
  apiToken: string,
  timedOut: boolean,
): Error {
  const prefix = kind === "binary" ? "accounting_binary" : "accounting";
  if (timedOut) return new Error(`${prefix}_request_timeout`);
  if (error instanceof ResponseBodyTooLargeError) return new Error(`${prefix}_response_too_large`);
  const rawMessage = error instanceof Error ? error.message : String(error ?? "unknown");
  return new Error(`${prefix}_transport_failed:${sanitizeProviderErrorText(rawMessage, apiToken)}`);
}

function withApiToken(payload: Record<string, unknown>, apiToken: string): Record<string, unknown> {
  return { ...payload, api_token: apiToken };
}

function mapKsefStatus(value: unknown): FakturowniaKsefStatusResult["ksefStatus"] {
  const status = String(value ?? "").toLowerCase();
  if (["accepted", "accepted_by_ksef", "sent", "ok", "demo_ok"].includes(status)) return "accepted";
  if (["rejected", "error", "failed", "send_error", "server_error", "demo_send_error", "demo_server_error"].includes(status)) {
    return "rejected";
  }
  if (["pending", "processing", "sending", "demo_processing"].includes(status)) return "pending";
  return "not_submitted";
}

// Preserve only allow-listed facts until the correction adapter can check
// them. Keep them out of serialized errors and ordinary invoice failures.
export class MissingInvoiceIdError extends Error {
  readonly #receipt: Record<string, unknown>;

  constructor(invoice: Record<string, unknown>) {
    super("fakturownia_invoice_response_invalid");
    this.#receipt = sanitizeProviderResponse(invoice);
  }

  get receipt() {
    return this.#receipt;
  }
}

function mapInvoiceResult(body: unknown, purpose?: "correction"): FakturowniaInvoiceResult {
  const invoice = body && typeof body === "object" ? body as Record<string, unknown> : {};
  // An object ID can throw during coercion. Pass the receipt to the same
  // correction checks as a missing ID before deciding whether lookup is safe.
  if (purpose === "correction" && typeof invoice.id === "object") throw new MissingInvoiceIdError(invoice);
  const id = String(invoice.id ?? "");
  if (!id) throw new MissingInvoiceIdError(invoice);
  return {
    providerInvoiceId: id,
    providerInvoiceNumber: typeof invoice.number === "string" ? invoice.number : null,
    raw: sanitizeProviderResponse(invoice),
  };
}

const ALLOWED_PROVIDER_RESPONSE_FIELDS = new Set([
  "id",
  "number",
  "kind",
  "status",
  "issue_date",
  "sell_date",
  "payment_to",
  "paid_date",
  "currency",
  "oid",
  "oid_unique",
  "external_id",
  "invoice_id",
  "from_invoice_id",
  "correction_reason",
  "department_id",
  "created_at",
  "updated_at",
  "sent_time",
  "price_net",
  "price_gross",
  "price_tax",
  "paid",
  "discount",
  "exchange_rate",
  "gov_status",
  "gov_id",
  "gov_error_code",
]);

function sanitizeProviderResponse(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([key]) => ALLOWED_PROVIDER_RESPONSE_FIELDS.has(key)),
  );
}

function sanitizeProviderErrorText(value: string, apiToken?: string): string {
  let sanitized = value;
  if (apiToken) {
    sanitized = sanitized.split(apiToken).join("[redacted]");
    const encodedToken = encodeURIComponent(apiToken);
    if (encodedToken !== apiToken) {
      sanitized = sanitized.split(encodedToken).join("[redacted]");
    }
  }
  return sanitized
    .replace(/api_token=[^"&\s]+/gi, "api_token=[redacted]")
    .replace(/"api_token"\s*:\s*"[^"]+"/gi, "\"api_token\":\"[redacted]\"")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}
