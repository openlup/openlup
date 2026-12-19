import { verifyHmacSignature } from "../../_lib/payment/webhookSignature.js";
import type { VercelRequest } from "../../_lib/types/vercel.js";

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;

export function verifyNoopNewsletterWebhookSignature(input: {
  req: VercelRequest;
  rawBody: string;
  secret: string | undefined;
  now?: () => number;
}): boolean {
  if (!input.secret) return false;
  const rawTimestamp = firstHeader(input.req.headers["x-openlup-timestamp"])
    ?? firstHeader(input.req.headers["webhook-timestamp"]);
  if (!rawTimestamp || !/^\d+$/.test(rawTimestamp.trim())) return false;
  const timestampSeconds = Number.parseInt(rawTimestamp.trim(), 10);
  if (!Number.isSafeInteger(timestampSeconds)) return false;
  const nowSeconds = Math.floor((input.now?.() ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > MAX_TIMESTAMP_DRIFT_SECONDS) return false;
  const signature = firstHeader(input.req.headers["x-openlup-signature"]);
  return verifyHmacSignature({
    rawBody: input.rawBody,
    signatureHeader: signature,
    secret: input.secret,
  });
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
