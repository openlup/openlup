const POSTGRES_URL_PATTERN = /\bpostgres(?:ql)?:\/\/[^\s"'<>]+/giu;
const BEARER_TOKEN_PATTERN = /\bBearer\s+\S+/giu;
const API_TOKEN_PARAM_PATTERN = /\bapi_token=[^&\s"']+/giu;
const TOKEN_PARAM_PATTERN = /\btoken=[^&\s"']+/giu;
const KEY_PARAM_PATTERN = /\bkey=[^&\s"']+/giu;
const PROVIDER_KEY_PATTERN = /\b(?:re_[A-Za-z0-9_]+|sk_(?:live|test)_[A-Za-z0-9_]+|whsec_[A-Za-z0-9+/=_-]+)/gu;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;

const DEFAULT_MAX_SCAN_LENGTH = 2048;

export interface SafeMessageOptions {
  maxLength?: number;
  connectionString?: string;
  fallback?: string;
  includeHint?: boolean;
}

function safeToString(value: unknown, fallback: string): string {
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

export function redactSensitiveText(
  input: string,
  connectionString?: string,
  maxScanLength = DEFAULT_MAX_SCAN_LENGTH,
): string {
  const withoutConnectionString = connectionString
    ? input.replaceAll(connectionString, "[redacted]")
    : input;
  const bounded = withoutConnectionString.length > maxScanLength
    ? withoutConnectionString.slice(0, maxScanLength)
    : withoutConnectionString;
  return bounded
    .replace(POSTGRES_URL_PATTERN, "[redacted]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(API_TOKEN_PARAM_PATTERN, "api_token=[redacted]")
    .replace(TOKEN_PARAM_PATTERN, "token=[redacted]")
    .replace(KEY_PARAM_PATTERN, "key=[redacted]")
    .replace(PROVIDER_KEY_PATTERN, "[redacted]")
    .replace(EMAIL_PATTERN, "[redacted-email]");
}

export function safeMessage(error: unknown, options: SafeMessageOptions = {}): string {
  const maxLength = options.maxLength ?? 180;
  const fallback = options.fallback ?? "unknown_error";
  const maxScanLength = Math.max(maxLength * 4, DEFAULT_MAX_SCAN_LENGTH);
  let raw: string;
  let hasHint = false;

  if (options.includeHint) {
    const fields = error !== null && typeof error === "object"
      ? (error as { message?: unknown; hint?: unknown })
      : {};
    const message = typeof fields.message === "string"
      ? fields.message
      : typeof error === "string"
        ? error
        : fallback;
    const hint = typeof fields.hint === "string" ? fields.hint : "";
    hasHint = hint.length > 0;
    raw = hasHint ? `${message}\n${hint}` : message;
  } else {
    raw = error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : safeToString(error, fallback);
  }

  const redacted = redactSensitiveText(raw, options.connectionString, maxScanLength);
  return hasHint ? redacted : redacted.slice(0, maxLength);
}
