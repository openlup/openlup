import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type HardenedFetchErrorKind =
  | "origin_rejected"
  | "timeout"
  | "body_too_large"
  | "http_error"
  | "network_error"
  | "malformed_json";

const DIAGNOSTIC_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

export function sanitizeDiagnosticCode(code: string, fallback = "ADAPTER_HTTP_ERROR"): string {
  return DIAGNOSTIC_CODE_PATTERN.test(code) ? code : fallback;
}

export class HardenedFetchError extends Error {
  readonly kind: HardenedFetchErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: HardenedFetchErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode);
    super(`adapter_kit:${kind}:${safeCode}`);
    this.name = kind === "timeout" ? "AbortError" : "HardenedFetchError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function parseRetryAfter(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxSeconds = 86_400,
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
    return Math.min(parsed, maxSeconds);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return undefined;
  const deltaSeconds = Math.ceil((parsedDate - nowMs) / 1000);
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return undefined;
  return Math.min(deltaSeconds, maxSeconds);
}

export interface RetryAfterCooldown {
  isCoolingDown(): boolean;
  remainingSeconds(): number;
  recordRetryAfter(secondsOrHeader: number | string | null | undefined): number | undefined;
  reset(): void;
}

export function createRetryAfterCooldown(options?: {
  readonly clock?: () => number;
  readonly maxCooldownSeconds?: number;
}): RetryAfterCooldown {
  const clock = options?.clock ?? (() => Date.now());
  const maxSeconds = options?.maxCooldownSeconds ?? 3_600;
  let cooldownUntilMs = 0;

  return {
    isCoolingDown(): boolean {
      return clock() < cooldownUntilMs;
    },
    remainingSeconds(): number {
      const remaining = Math.ceil((cooldownUntilMs - clock()) / 1000);
      return remaining > 0 ? remaining : 0;
    },
    recordRetryAfter(secondsOrHeader: number | string | null | undefined): number | undefined {
      const now = clock();
      let seconds: number | undefined;
      if (typeof secondsOrHeader === "number") {
        if (Number.isFinite(secondsOrHeader) && secondsOrHeader > 0) {
          seconds = Math.min(Math.ceil(secondsOrHeader), maxSeconds);
        }
      } else {
        seconds = parseRetryAfter(secondsOrHeader, now, maxSeconds);
      }
      if (seconds === undefined) return undefined;
      const target = now + seconds * 1000;
      if (target > cooldownUntilMs) cooldownUntilMs = target;
      return seconds;
    },
    reset(): void {
      cooldownUntilMs = 0;
    },
  };
}

function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const isPrivateV4 = (s: string) => {
    const p = s.split(".").map((n) => Number.parseInt(n, 10));
    return p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
      p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1]! >= 16 && p[1]! <= 31) || (p[0] === 192 && p[1] === 168);
  };
  const kind = isIP(ip);
  if (kind === 4) return isPrivateV4(ip);
  if (kind !== 6) return false;
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const m = ip.slice(7);
    if (isIP(m) === 4) return isPrivateV4(m);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(m);
    if (!hex) return true;
    const hi = Number.parseInt(hex[1]!, 16), lo = Number.parseInt(hex[2]!, 16);
    return isPrivateV4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  const head = Number.parseInt(ip.split(":")[0] || "0", 16);
  return Number.isNaN(head) || (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
}

function isForbiddenHost(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/g, "").toLowerCase();
  return !host || host === "localhost" || host.endsWith(".localhost") || isPrivateOrLoopbackIp(host);
}

function parsePinnedHttpsOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new HardenedFetchError("origin_rejected", "INVALID_ALLOWED_ORIGIN");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    isForbiddenHost(parsed.hostname)
  ) {
    throw new HardenedFetchError("origin_rejected", "INVALID_ALLOWED_ORIGIN");
  }
  return parsed.origin;
}

function composeSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return true;
  }
  return false;
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    await Promise.resolve(response.body?.cancel()).catch(() => {});
    throw new HardenedFetchError("timeout", "UPSTREAM_TIMEOUT");
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (declared > maxBytes) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new HardenedFetchError("body_too_large", "RESPONSE_BODY_TOO_LARGE", {
        status: response.status,
      });
    }
  }

  if (!response.body) {
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      reject(new HardenedFetchError("timeout", "UPSTREAM_TIMEOUT"));
      void Promise.resolve(reader.cancel()).catch(() => {});
    };
    if (signal.aborted) {
      abort();
      return;
    }
    onAbort = abort;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => {});

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        throw new HardenedFetchError("timeout", "UPSTREAM_TIMEOUT");
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await Promise.resolve(reader.cancel()).catch(() => {});
        throw new HardenedFetchError("body_too_large", "RESPONSE_BODY_TOO_LARGE", {
          status: response.status,
        });
      }
      chunks.push(value);
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Stream may already be cancelled or closed.
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface HardenedFetchOptions {
  readonly allowedOrigins: readonly string[];
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly clock?: () => number;
}

export interface HardenedFetchRequestInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface HardenedFetchBytesResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

export interface HardenedFetchJsonResponse<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly data: T;
}

export interface HardenedFetchClient {
  fetchBytes(url: string, init?: HardenedFetchRequestInit): Promise<HardenedFetchBytesResponse>;
  fetchJson<T = unknown>(url: string, init?: HardenedFetchRequestInit): Promise<HardenedFetchJsonResponse<T>>;
}

export function createHardenedFetch(options: HardenedFetchOptions): HardenedFetchClient {
  if (!Array.isArray(options.allowedOrigins) || options.allowedOrigins.length === 0) {
    throw new HardenedFetchError("origin_rejected", "EMPTY_ALLOWED_ORIGINS");
  }
  const allowedOriginSet = new Set(options.allowedOrigins.map(parsePinnedHttpsOrigin));
  const defaultTimeoutMs = options.timeoutMs ?? 10_000;
  const defaultMaxBytes = options.maxResponseBytes ?? 524_288;
  const clock = options.clock ?? (() => Date.now());
  if (!Number.isSafeInteger(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
    throw new HardenedFetchError("origin_rejected", "INVALID_TIMEOUT_MS");
  }
  if (!Number.isSafeInteger(defaultMaxBytes) || defaultMaxBytes <= 0) {
    throw new HardenedFetchError("origin_rejected", "INVALID_MAX_RESPONSE_BYTES");
  }

  async function fetchBytes(
    rawUrl: string,
    init?: HardenedFetchRequestInit,
  ): Promise<HardenedFetchBytesResponse> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new HardenedFetchError("origin_rejected", "INVALID_REQUEST_URL");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      !allowedOriginSet.has(parsed.origin) ||
      isForbiddenHost(parsed.hostname)
    ) {
      throw new HardenedFetchError("origin_rejected", "ORIGIN_NOT_ALLOWED");
    }

    if (options.fetchImpl === globalThis.fetch) {
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      if (!isIP(host)) {
        const records = await lookup(host, { all: true }).catch(() => { throw new HardenedFetchError("network_error", "UPSTREAM_NETWORK_ERROR"); });
        if (!records.length || records.some((entry) => isPrivateOrLoopbackIp(entry.address))) {
          throw new HardenedFetchError("origin_rejected", "PRIVATE_IP_REJECTED");
        }
      }
    }

    const timeoutMs = init?.timeoutMs ?? defaultTimeoutMs;
    const maxBytes = init?.maxResponseBytes ?? defaultMaxBytes;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new HardenedFetchError("origin_rejected", "INVALID_TIMEOUT_MS");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new HardenedFetchError("origin_rejected", "INVALID_MAX_RESPONSE_BYTES");
    }
    const signal = composeSignal(timeoutMs, init?.signal);
    const mergedHeaders = new Headers();
    for (const [k, v] of Object.entries(options.defaultHeaders ?? {})) {
      mergedHeaders.set(k, v);
    }
    for (const [k, v] of Object.entries(init?.headers ?? {})) {
      mergedHeaders.set(k, v);
    }

    let response: Response;
    try {
      response = await options.fetchImpl(parsed.toString(), {
        method: init?.method ?? "GET",
        headers: mergedHeaders,
        ...(init?.body !== undefined ? { body: init.body as BodyInit } : {}),
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (isAbortError(error, signal)) {
        throw new HardenedFetchError("timeout", "UPSTREAM_TIMEOUT");
      }
      throw new HardenedFetchError("network_error", "UPSTREAM_NETWORK_ERROR");
    }

    if (!response.ok) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"), clock());
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      const code =
        response.status === 401 || response.status === 403
          ? "UPSTREAM_AUTH_FAILED"
          : response.status === 429
            ? "UPSTREAM_RATE_LIMITED"
            : response.status >= 500
              ? "UPSTREAM_SERVER_ERROR"
              : "UPSTREAM_CLIENT_ERROR";
      throw new HardenedFetchError("http_error", code, {
        status: response.status,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      });
    }

    try {
      const body = await readBoundedBytes(response, maxBytes, signal);
      return { status: response.status, headers: response.headers, body };
    } catch (error) {
      if (error instanceof HardenedFetchError) throw error;
      if (isAbortError(error, signal)) {
        throw new HardenedFetchError("timeout", "UPSTREAM_TIMEOUT");
      }
      throw new HardenedFetchError("network_error", "UPSTREAM_STREAM_ERROR");
    }
  }

  async function fetchJson<T = unknown>(
    rawUrl: string,
    init?: HardenedFetchRequestInit,
  ): Promise<HardenedFetchJsonResponse<T>> {
    const res = await fetchBytes(rawUrl, init);
    const text = new TextDecoder().decode(res.body);
    try {
      const data = JSON.parse(text) as T;
      return { status: res.status, headers: res.headers, data };
    } catch {
      throw new HardenedFetchError("malformed_json", "UPSTREAM_MALFORMED_JSON", {
        status: res.status,
      });
    }
  }

  return Object.freeze({ fetchBytes, fetchJson });
}
