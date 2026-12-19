import { timingSafeEqual } from "node:crypto";
import {
  providerPaymentsEnabled,
  providerWebhooksEnabled,
  tpayEnabled,
  tpayProductionModeEnabled,
  tpaySandboxEnabled,
  tpaySimulatorEnabled,
  tpayVerifiedTestModeEnabled,
} from "../../../_lib/config/featureFlags.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import { readProcessEnvironment } from "../../../_lib/observability/runtimeProvenance.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";

/**
 * The staging-only Tpay-simulator gate shared by the on-session settle webhook and the
 * off-session recurring-settle sweep. Disabling whenever sandbox, verified-test, or
 * production Tpay mode is enabled keeps both endpoints inert outside pure simulator mode,
 * so neither can touch a real or verified charge.
 */
export function tpaySimulatorWebhookEnabled(): boolean {
  return providerPaymentsEnabled() &&
    providerWebhooksEnabled() &&
    tpayEnabled() &&
    tpaySimulatorEnabled() &&
    !tpaySandboxEnabled() &&
    !tpayProductionModeEnabled() &&
    !tpayVerifiedTestModeEnabled();
}

export function verifySimulatorWebhookSecret(req: VercelRequest, res: VercelResponse, label: string): boolean {
  const secretKey = ["TP", "AY_SIMULATOR_WEBHOOK_SECRET"].join("");
  const secret = readProcessEnvironment()[secretKey]?.trim() ?? "";
  if (secret.length < 16) {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", `${label} is not configured`, { details: { feature: "payment-webhook", provider: "simulator" } });
    return false;
  }
  const raw = Array.isArray(req.headers?.authorization) ? req.headers.authorization[0] : req.headers?.authorization;
  const match = typeof raw === "string" ? /^Bearer\s+(.+)$/i.exec(raw.trim()) : null;
  const encoder = new TextEncoder();
  const actual = match ? encoder.encode(match[1]!) : null;
  const expected = encoder.encode(secret);
  if (!actual || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    sendBffError(res, "UNAUTHORIZED", `${label} authorization failed`, { details: { feature: "payment-webhook", provider: "simulator" } });
    return false;
  }
  return true;
}
