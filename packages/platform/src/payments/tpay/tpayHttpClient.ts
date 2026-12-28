import {
  buildTpayTransactionPayload,
  malformedConfiguredTransactionAmount,
  readNullableTransactionAmount,
  readTransactionAmountEvidence,
  type TpayPaymentError,
  type TpayTransactionCreateInput,
  type TpayTransactionCreated,
} from "./tpayTransactionPayload.js";
import { tpayTransactionDispatchBoundary } from "./tpayDispatchFailure.js";
import { readTpayHttpFailure, TpayHttpError } from "./tpayHttpFailure.js";

export { TpayHttpError } from "./tpayHttpFailure.js";

export interface TpayFetchLike {
  (url: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
  }>;
}

export interface TpayHttpClientOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  timeoutMs?: number;
  fetchImpl?: TpayFetchLike;
  now?: () => number;
}

export type {
  TpayAliasInput,
  TpayPayerInput,
  TpayPaymentError,
  TpayTransactionCreateInput,
  TpayTransactionCreated,
} from "./tpayTransactionPayload.js";

export interface TpayPaymentChannel {
  id: string;
  name: string;
  fullName: string;
  available: boolean;
  onlinePayment: boolean;
  instantRedirection: boolean;
  groups: Array<{ id: number; name: string }>;
}

export interface TpayHttpClient {
  createTransaction(input: TpayTransactionCreateInput): Promise<TpayTransactionCreated>;
  getTransaction(transactionId: string): Promise<TpayTransactionReadback>;
  /** Invoke beforeDispatch synchronously immediately before sending, after
   * any authentication or queue wait. Propagate its exception without sending. */
  cancelTransaction?(transactionId: string, signal?: AbortSignal, beforeDispatch?: () => void): Promise<void>;
  listPaymentChannels(): Promise<TpayPaymentChannel[]>;
}

export interface TpayTransactionReadback extends Record<string, unknown> {
  transactionId: string;
  title: string | null;
  status: string;
  transactionPaymentUrl: string | null;
  amount: number | null;
  currency: string | null;
  requestId: string | null;
  payments: Record<string, unknown>;
}

interface OAuthToken {
  accessToken: string;
  expiresAtMs: number;
}

const TOKEN_REFRESH_SKEW_MS = 60_000;
const DEFAULT_TPAY_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1 * 1024 * 1024;
const MAX_FAILURE_BODY_BYTES = 16_384;

export function createTpayHttpClient({
  baseUrl,
  clientId,
  clientSecret,
  timeoutMs = DEFAULT_TPAY_TIMEOUT_MS,
  fetchImpl = globalThis.fetch as unknown as TpayFetchLike,
  now = () => Date.now(),
}: TpayHttpClientOptions): TpayHttpClient {
  let token: OAuthToken | null = null;
  let inFlightToken: Promise<OAuthToken> | null = null;
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");

  function requestDeadline(): { expiresAtMs: number } {
    return { expiresAtMs: now() + timeoutMs };
  }

  function invalidateToken(usedToken: string): void {
    if (token?.accessToken === usedToken) {
      token = null;
    }
  }

  async function bearer(deadline: { expiresAtMs: number }): Promise<string> {
    if (token && token.expiresAtMs - TOKEN_REFRESH_SKEW_MS > now()) {
      return token.accessToken;
    }
    const oauthTimeoutMs = remainingTimeoutMs(deadline, "tpay_oauth_timeout", now);
    if (!inFlightToken) {
      const pending = (async (): Promise<OAuthToken> => {
        const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret });
        // Always run the shared OAuth fetch with the client's full timeoutMs so a nearly-expired
        // caller (e.g. a 401 GET retry) never aborts /oauth/auth for fresh concurrent callers.
        const timed = await openFetchWithTimeout(fetchImpl, `${normalizedBaseUrl}/oauth/auth`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        }, timeoutMs, "tpay_oauth_timeout");
        let json: Record<string, unknown>;
        try {
          json = await readJson(timed.response, "tpay_oauth_failed", timed.signal, "tpay_oauth_timeout");
        } finally {
          timed.release();
        }
        const accessToken = readString(json, "access_token");
        const expiresIn = readNumber(json, "expires_in");
        const nextToken = { accessToken, expiresAtMs: now() + expiresIn * 1000 };
        token = nextToken;
        return nextToken;
      })().finally(() => {
        if (inFlightToken === pending) {
          inFlightToken = null;
        }
      });
      // Prevent unhandledRejection if every waiting caller times out before pending rejects.
      pending.catch(() => {});
      inFlightToken = pending;
    }
    const shared = inFlightToken;
    if (oauthTimeoutMs >= timeoutMs) {
      return (await shared).accessToken;
    }
    return (await awaitWithTimeout(shared, oauthTimeoutMs, "tpay_oauth_timeout")).accessToken;
  }

  async function request(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal; beforeDispatch?: () => void } = {},
    deadline = requestDeadline(),
  ) {
    init.signal?.throwIfAborted();
    const method = init.method ?? "GET";
    const send = async (accessToken: string) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
      let body: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(init.body);
      }
      return openFetchWithTimeout(fetchImpl, `${normalizedBaseUrl}${path}`, {
        method,
        headers,
        body,
      }, remainingTimeoutMs(deadline, "tpay_request_timeout", now), "tpay_request_timeout", init.signal, init.beforeDispatch);
    };
    const authenticate = () => init.signal
      ? raceWithSignal(bearer(deadline), init.signal, "tpay_request_timeout")
      : bearer(deadline);
    const usedToken = await authenticate();
    let timed = await send(usedToken);
    try {
      if (timed.response.status === 401) {
        invalidateToken(usedToken);
        if (method === "GET") {
          await cancelResponseBody(timed.response);
          timed.release();
          timed = await send(await bearer(deadline));
        }
      }
      return await readJson(timed.response, "tpay_request_failed", timed.signal, "tpay_request_timeout");
    } finally {
      timed.release();
    }
  }

  return {
    async createTransaction(input) {
      const deadline = requestDeadline();
      return tpayTransactionDispatchBoundary({
        authenticate: () => bearer(deadline),
        prepare: (accessToken) => ({
          accessToken,
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(buildTpayTransactionPayload(input)),
          timeoutMs: remainingTimeoutMs(deadline, "tpay_request_deadline_exhausted", now),
        }),
        dispatch: async ({ accessToken, headers, body, timeoutMs: dispatchTimeoutMs }) => {
          const timed = await openFetchWithTimeout(
            fetchImpl,
            `${normalizedBaseUrl}/transactions`,
            { method: "POST", headers, body },
            dispatchTimeoutMs,
            "tpay_request_timeout",
          );
          try {
            if (timed.response.status === 401) {
              invalidateToken(accessToken);
            }
            return timed;
          } catch (error) {
            timed.release();
            throw error;
          }
        },
        decode: async (timed) => {
          let json: Record<string, unknown>;
          try {
            json = await readJson(timed.response, "tpay_request_failed", timed.signal, "tpay_request_timeout");
          } finally {
            timed.release();
          }
          const payments = asRecord(json.payments);
          const errors = readPaymentErrors(payments.errors);
          if (errors.length && readTransactionAmountEvidence(json, payments).paid.some(
            field => "malformed" in field || field.amountMinor !== 0,
          )) throw new Error("tpay_invalid_response");
          return {
            transactionId: readString(json, "transactionId"),
            title: readString(json, "title"),
            status: readString(json, "status"),
            transactionPaymentUrl: readNullableString(json, "transactionPaymentUrl"),
            requestId: readNullableString(json, "requestId"),
            payIdEligible: typeof payments.payIdEligible === "boolean" ? payments.payIdEligible : null,
            errors,
          };
        },
      });
    },

    async cancelTransaction(transactionId, signal, beforeDispatch) {
      if (!/^[a-zA-Z0-9_-]+$/.test(transactionId)) throw new Error("invalid_transaction_id");
      const timeout = AbortSignal.timeout(timeoutMs);
      const reply = await request(`/transactions/${transactionId}/cancel`, {
        method: "POST", body: {}, beforeDispatch, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (reply.result !== "success" || (reply.transactionId !== undefined && reply.transactionId !== transactionId)) {
        throw new TpayHttpError("tpay_cancel_unconfirmed", 502);
      }
    },

    async getTransaction(transactionId) {
      const json = await request(
        `/transactions/${encodeURIComponent(transactionId)}`,
        {},
        requestDeadline(),
      );
      const amount = readNullableTransactionAmount(json.amount);
      const transaction = {
        // Keep provider fields that recovery normalizes later (notably nested
        // dates and paidAmount). Explicit canonical fields below remain the
        // typed client contract.
        ...json,
        transactionId: readString(json, "transactionId"),
        title: readNullableString(json, "title"),
        status: readString(json, "status"),
        transactionPaymentUrl: readNullableString(json, "transactionPaymentUrl"),
        amount,
        currency: readNullableString(json, "currency"),
        requestId: readNullableString(json, "requestId"),
        payments: asRecord(json.payments),
      };
      // The public DTO represents an unparseable amount as null.
      return json.amount != null && amount === null
        ? Object.defineProperty(transaction, malformedConfiguredTransactionAmount, { value: true })
        : transaction;
    },

    async listPaymentChannels() {
      const json = await request("/transactions/channels", {}, requestDeadline());
      const channels: unknown[] = Array.isArray((json as Record<string, unknown>).channels)
        ? (json as Record<string, unknown>).channels as unknown[]
        : [];
      return channels.map(mapChannel);
    },
  };
}

function remainingTimeoutMs(
  deadline: { expiresAtMs: number },
  timeoutCode: string,
  now: () => number,
): number {
  const remaining = deadline.expiresAtMs - now();
  if (remaining <= 0) throw new TpayHttpError(timeoutCode, 504);
  return remaining;
}

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TpayHttpError(timeoutCode, 504)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface TimedResponse {
  response: Awaited<ReturnType<TpayFetchLike>>;
  signal: AbortSignal;
  release: () => void;
}

interface StreamableResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
}

async function openFetchWithTimeout(
  fetchImpl: TpayFetchLike,
  url: string,
  init: Parameters<TpayFetchLike>[1],
  timeoutMs: number,
  timeoutCode: string,
  caller?: AbortSignal,
  beforeDispatch?: () => void,
): Promise<TimedResponse> {
  caller?.throwIfAborted();
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const release = () => clearTimeout(timeout);
  try {
    const requestInit = {
      ...init,
      redirect: "manual",
      signal,
    } as Parameters<TpayFetchLike>[1];
    beforeDispatch?.();
    const pending = fetchImpl(url, requestInit);
    const response = caller ? await raceWithSignal(pending, signal, timeoutCode) : await pending;
    return { response, signal, release };
  } catch (error) {
    release();
    if (signal.aborted) {
      throw new TpayHttpError(timeoutCode, 504);
    }
    throw error;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function readPaymentErrors(value: unknown): TpayPaymentError[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const record = asRecord(entry);
    return {
      errorCode: String(record.errorCode ?? ""),
      errorMessage: String(record.errorMessage ?? ""),
      fieldName: typeof record.fieldName === "string" ? record.fieldName : null,
    };
  });
}

async function cancelResponseBody(response: StreamableResponse): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

async function readJson(
  response: StreamableResponse,
  code: string,
  signal: AbortSignal,
  timeoutCode: string,
): Promise<Record<string, unknown>> {
  if (response.status >= 300 && response.status < 400) {
    await cancelResponseBody(response);
    throw new TpayHttpError(code, response.status);
  }
  if (!response.ok) {
    const failureText = await readBoundedFailureBody(response, signal, MAX_FAILURE_BODY_BYTES, timeoutCode);
    const failure = await readTpayHttpFailure({
      status: response.status,
      async text() {
        if (failureText === null) throw new Error("failure_body_unreadable");
        return failureText;
      },
    });
    throw new TpayHttpError(code, response.status, failure.diagnostic, failure.refusedBeforeTransaction);
  }
  const json = await readBoundedJson(response, signal, MAX_RESPONSE_BYTES, timeoutCode);
  if (!json || typeof json !== "object") throw new TpayHttpError("tpay_invalid_response", response.status);
  return json as Record<string, unknown>;
}

async function readBoundedFailureBody(
  response: StreamableResponse,
  signal: AbortSignal,
  maxBytes: number,
  timeoutCode: string,
): Promise<string | null> {
  if (signal.aborted) {
    await cancelResponseBody(response);
    throw new TpayHttpError(timeoutCode, 504);
  }
  const contentLength = response.headers?.get("content-length") ?? null;
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await cancelResponseBody(response);
    return null;
  }
  const stream = response.body;
  if (stream == null || typeof stream.getReader !== "function") {
    try {
      const text = await raceWithSignal(response.text(), signal, timeoutCode);
      return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
    } catch (error) {
      if (error instanceof TpayHttpError) throw error;
      if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
      return null;
    }
  }
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => {
      reject(new TpayHttpError(timeoutCode, 504));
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
      if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } catch (error) {
    if (error instanceof TpayHttpError) throw error;
    if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
    return null;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* stream already cancelled or locked */ }
  }
}

async function readBoundedJson(
  response: StreamableResponse,
  signal: AbortSignal,
  maxBytes: number,
  timeoutCode: string,
): Promise<unknown> {
  if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
  const contentLength = response.headers?.get("content-length") ?? null;
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await cancelResponseBody(response);
    throw new TpayHttpError("tpay_invalid_response", response.status);
  }
  const stream = response.body;
  if (stream == null || typeof stream.getReader !== "function") {
    return raceWithSignal(response.json(), signal, timeoutCode);
  }
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => {
      reject(new TpayHttpError(timeoutCode, 504));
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
  let rawText: string;
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TpayHttpError("tpay_invalid_response", response.status);
      }
      chunks.push(chunk.value);
    }
    rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
  } catch (error) {
    if (error instanceof TpayHttpError) throw error;
    if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* stream already cancelled or locked */ }
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new TpayHttpError("tpay_invalid_response", response.status);
  }
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutCode: string,
  onCancel?: () => Promise<void>,
): Promise<T> {
  if (signal.aborted) {
    await onCancel?.();
    throw new TpayHttpError(timeoutCode, 504);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void onCancel?.();
      reject(new TpayHttpError(timeoutCode, 504));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const value = await Promise.race([promise, aborted]);
    if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
    return value;
  } catch (error) {
    if (error instanceof TpayHttpError) throw error;
    if (signal.aborted) throw new TpayHttpError(timeoutCode, 504);
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function mapChannel(value: unknown): TpayPaymentChannel {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    id: String(record.id ?? ""),
    name: String(record.name ?? ""),
    fullName: String(record.fullName ?? record.name ?? ""),
    available: record.available === true,
    onlinePayment: record.onlinePayment === true,
    instantRedirection: record.instantRedirection === true,
    groups: Array.isArray(record.groups) ? record.groups.map(mapGroup) : [],
  };
}

function mapGroup(value: unknown): { id: number; name: string } {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return { id: Number(record.id ?? 0), name: String(record.name ?? "") };
}

function readString(value: Record<string, unknown>, key: string): string {
  const raw = value[key];
  if (typeof raw !== "string" || raw.length === 0) throw new TpayHttpError("tpay_invalid_response", 200);
  return raw;
}

function readNullableString(value: Record<string, unknown>, key: string): string | null {
  const raw = value[key];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function readNumber(value: Record<string, unknown>, key: string): number {
  const raw = value[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw new TpayHttpError("tpay_invalid_response", 200);
  return raw;
}
