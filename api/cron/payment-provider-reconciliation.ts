import type { InvoiceSettlementPort } from "@openlup/platform/invoicing/contracts";
import type { VercelRequest, VercelResponse } from "../../server/_lib/types/vercel.js";
import { safeMessage as safeCronMessage } from "../_cron/safeMessage.js";
import { createSupabaseDataGateway } from "../../server/adapters/supabase/dataGateway.js";
import type { SupabaseDataGatewayEnv } from "../../server/adapters/supabase/dataGatewayClientFactory.js";
import { runPaymentProviderReconciliationWorker } from "@openlup/platform/payments";
import { createSupabasePaymentProviderReconciliationPort } from "../../server/adapters/supabase/payment/paymentProviderReconciliation.js";
import { createSupabasePaidActivationGapPort } from "../../server/adapters/supabase/payment/paidActivationGap.js";
import { createSupabaseAccountingControlPort } from "../../server/adapters/supabase/accounting/accountingControl.js";
import {
  syncStripePayoutSettlements,
  type StripePayoutSettlementReader,
} from "../../server/domains/accounting/stripePayoutSettlementSync.js";
import { paymentProviderCapabilityRegistry } from "../../server/adapters/paymentProviderCapabilityRegistry.js";
import {
  createPaymentProviderReadbackRegistry,
  createStripePayoutSettlementReader,
  type PaymentProviderReadbackRegistry,
} from "../../server/runtime/paymentProviderReadbackRegistry.js";
import { resolveSubscriptionActivationBinding } from "../../server/runtime/customers/subscriptionActivationBinding.js";
import { resolveBundleId } from "../../server/domains/platform-runtime/platformKernel.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";
import { runManagedSweepCron, sendCronResult, type CronHttpResult } from "../_cron/managedSweepCron.js";

export const config = { maxDuration: 60 };

const JOB_NAME = "payment-provider-reconciliation";
const DRIVER = "vercel_cron";
const LEASE_SECONDS = 15 * 60;

type Env = Record<string, string | undefined>;
type GatewayFactory = (env: SupabaseDataGatewayEnv) => DataGatewayPort;
type ProviderRegistry = PaymentProviderReadbackRegistry;
type SettlementReaderFactory = (env: Env) => StripePayoutSettlementReader | null;
type ActivationBindingResolver = typeof resolveSubscriptionActivationBinding;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  sendCronResult(res, await runPaymentProviderReconciliationCron(req));
}

export async function runPaymentProviderReconciliationCron(
  req: VercelRequest,
  env: Env = process.env,
  gatewayFactory: GatewayFactory = createSupabaseDataGateway,
  providerFactory: (env: Env) => ProviderRegistry = createPaymentProviderReadbackRegistry,
  settlementReaderFactory: SettlementReaderFactory = createStripePayoutSettlementReader,
  activationBindingResolver: ActivationBindingResolver = resolveSubscriptionActivationBinding,
  // Bind the reader and recorder to the same merchant account in trusted host composition.
  itemSettlement?: InvoiceSettlementPort,
): Promise<CronHttpResult> {
  return runManagedSweepCron<{ providers: ProviderRegistry; stripeSettlementReader: StripePayoutSettlementReader | null }>({
    req,
    env,
    jobName: JOB_NAME,
    driver: DRIVER,
    leaseSeconds: LEASE_SECONDS,
    preGateway: async () => {
      if (env.COMMERCE_PSP_OBSERVABILITY_ENABLED !== "true") {
        return {
          status: 200,
          body: { ok: true, skipped: true, reason: "psp_observability_disabled", checked: 0, corrected: 0, failures: 0 },
        };
      }
      if (resolveBundleId(env) === "node-postgres") {
        return runDirectActivationReconciliation(env, activationBindingResolver);
      }
    },
    prepare: () => {
      try {
        return {
          ok: true,
          value: { providers: providerFactory(env), stripeSettlementReader: settlementReaderFactory(env) },
        };
      } catch (error) {
        return {
          ok: false,
          result: { status: 503, body: { ok: false, error: "provider_registry_failed", reason: safeMessage(error) } },
        };
      }
    },
    runInService: (gatewayEnv, work) => gatewayFactory(gatewayEnv).asService(work),
    run: async (client, runId, { providers, stripeSettlementReader }) => {
      const result = await runPaymentProviderReconciliationWorker({
        port: createSupabasePaymentProviderReconciliationPort(client as never),
        providers,
        claimKey: `${JOB_NAME}:${runId}`,
        capabilities: paymentProviderCapabilityRegistry,
        autoReopenPreparedAbsence: env.COMMERCE_PSP_PREPARED_ABSENCE_AUTO_REOPEN_ENABLED === "true",
      });
      const paidActivationGaps = await createSupabasePaidActivationGapPort(client as never).reconcile();
      const stripeSettlement = await syncOptionalStripeSettlements(stripeSettlementReader, client, itemSettlement);
      return {
        status: result.ok ? "success" : "failed",
        summary: {
          checked: result.checked,
          updated: result.corrected,
          failures: result.failures,
          skipped: result.skipped,
          reason: result.reason,
        },
        metadata: {
          driver: DRIVER,
          succeeded: result.succeeded,
          failed: result.failed,
          pending: result.pending,
          unknown: result.unknown,
          ignored: result.ignored,
          dunningOpened: result.dunningOpened,
          providerCalls: result.providerCalls,
          preparedWithoutProviderAck: result.preparedWithoutProviderAck,
          preparedAttemptsReopened: result.preparedAttemptsReopened,
          manualReview: result.manualReview,
          silenceOverdue: result.silenceOverdue,
          amountCurrencyMismatches: result.amountCurrencyMismatches,
          paidActivationGaps,
          stripeSettlement,
        },
        response: {
          status: result.ok ? 200 : 502,
          body: { ...result, paidActivationGaps, stripeSettlement } as unknown as Record<string, unknown>,
        },
      };
    },
    onError: (error) => {
      const reason = safeMessage(error);
      return {
        reason,
        metadata: { driver: DRIVER },
        response: { status: 500, body: { ok: false, error: "payment_provider_reconciliation_failed", reason } },
      };
    },
  });
}

async function runDirectActivationReconciliation(
  env: Env,
  activationBindingResolver: ActivationBindingResolver,
): Promise<CronHttpResult> {
  const binding = activationBindingResolver(env);
  if (!binding) {
    return { status: 503, body: { ok: false, error: "subscription_activation_binding_missing" } };
  }
  try {
    const paidActivationGaps = await binding.run((activation) => activation.reconcilePaidActivationGaps());
    const ok = paidActivationGaps.overdue === 0;
    return {
      status: ok ? 200 : 502,
      body: {
        ok,
        checked: paidActivationGaps.repaired + paidActivationGaps.overdue,
        corrected: paidActivationGaps.repaired,
        failures: paidActivationGaps.overdue,
        paidActivationGaps,
        providerCalls: 0,
        reason: "direct_captured_activation_reconciliation",
      },
    };
  } catch (error) {
    const reason = safeMessage(error);
    console.error("[cron/payment-provider-reconciliation] direct activation failed", { reason });
    return { status: 500, body: { ok: false, error: "subscription_activation_reconciliation_failed", reason } };
  }
}

async function syncOptionalStripeSettlements(
  reader: StripePayoutSettlementReader | null,
  client: unknown,
  itemSettlement?: InvoiceSettlementPort,
): Promise<Record<string, unknown>> {
  if (!reader) {
    return { checked: 0, recorded: 0, replayed: 0, skipped: true, reason: "stripe_settlement_import_unsupported" };
  }
  try {
    if (itemSettlement) return await syncStripePayoutSettlements({ reader, itemSettlement });
    return await syncStripePayoutSettlements({
      reader,
      accountingPort: createSupabaseAccountingControlPort(client as never),
    });
  } catch (error) {
    // A write can commit before the response is lost. Reconcile with the same keys.
    if (itemSettlement) return { failed: true, reason: "payout_items_require_reconciliation" };
    return { checked: 0, recorded: 0, replayed: 0, failed: true, reason: safeMessage(error) };
  }
}

function safeMessage(error: unknown): string {
  return safeCronMessage(error, { maxLength: 240 });
}
