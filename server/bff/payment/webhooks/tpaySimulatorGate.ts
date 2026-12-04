import {
  providerPaymentsEnabled,
  providerWebhooksEnabled,
  tpayEnabled,
  tpayProductionModeEnabled,
  tpaySandboxEnabled,
  tpaySimulatorEnabled,
  tpayVerifiedTestModeEnabled,
} from "../../../_lib/config/featureFlags.js";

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
