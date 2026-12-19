import { createHmac, timingSafeEqual } from "node:crypto";

const ORDER_RECAP_TOKEN_DOMAIN = "openlup.order_recap.v1";
const MIN_SECRET_BYTES = 32;
const DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface CreateOrderRecapTokenInput {
  orderId: string;
  clientId: string;
  secret: string;
  ttlSeconds?: number;
  now?: () => number;
}

export interface VerifyOrderRecapTokenInput {
  orderId: string;
  clientId: string;
  secret: string;
  now?: () => number;
}

interface OrderRecapTokenPayload {
  v: 1;
  orderId: string;
  clientId: string;
  exp: number;
}

function signEncodedPayload(encodedPayload: string, secret: string): Buffer {
  return createHmac("sha256", secret)
    .update(`${ORDER_RECAP_TOKEN_DOMAIN}.${encodedPayload}`, "utf8")
    .digest();
}

/** Mints a time-bounded HMAC-SHA256 recap token bound to `(orderId, clientId)`. */
export function createOrderRecapToken({
  orderId,
  clientId,
  secret,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  now = Date.now,
}: CreateOrderRecapTokenInput): string {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < MIN_SECRET_BYTES) {
    throw new Error("order_recap_token_secret_invalid");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("order_recap_token_ttl_invalid");
  }
  const payload: OrderRecapTokenPayload = {
    v: 1,
    orderId,
    clientId,
    exp: Math.floor(now() / 1000) + ttlSeconds,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signEncodedPayload(encodedPayload, secret).toString("base64url");
  return `${encodedPayload}.${signature}`;
}

/** Verifies a signed recap token fail-closed with constant-time HMAC comparison. */
export function verifyOrderRecapToken(
  token: string,
  { orderId, clientId, secret, now = Date.now }: VerifyOrderRecapTokenInput,
): boolean {
  if (
    typeof token !== "string"
    || !token.length
    || typeof secret !== "string"
    || Buffer.byteLength(secret, "utf8") < MIN_SECRET_BYTES
  ) {
    return false;
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const [encodedPayload, encodedSignature] = parts;

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(encodedSignature, "base64url");
  } catch {
    return false;
  }
  if (!actualSig.length || actualSig.toString("base64url") !== encodedSignature) return false;

  const expectedSig = signEncodedPayload(encodedPayload, secret);
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;

  const candidate = parsed as Partial<OrderRecapTokenPayload>;
  return (
    candidate.v === 1
    && candidate.orderId === orderId
    && candidate.clientId === clientId
    && typeof candidate.exp === "number"
    && Number.isInteger(candidate.exp)
    && candidate.exp > Math.floor(now() / 1000)
  );
}
