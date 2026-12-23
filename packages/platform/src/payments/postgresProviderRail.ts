import { z } from "zod";
import type { PaymentAdapter, PaymentAttemptPort, PaymentExecutionEnvelope } from "./contracts/adapter.js";
import type { PaymentIngressPort } from "./contracts/evidence.js";
import type { PreparedAttemptPersistenceResult } from "./contracts/preparedAttempt.js";
import type { PostgresPaymentTruthOptions } from "./contracts/truth.js";
import { createPostgresProviderPaymentControlPort } from "./postgresProviderControl.js";
import type { PaymentProviderExecutor } from "./postgresPreparedAttempt.js";
import { createPostgresPaymentProviderReconciliationPort } from "./postgresPaymentProviderReconciliation.js";
import { createPostgresPaymentWebhookControlPort } from "./postgresProviderWebhook.js";
import { createPaymentStartFailureReporter, type PaymentStartStage } from "./paymentStartFailure.js";
import { consumePostgresPaymentMethodDelivery, createPostgresPaymentWebhookMethodRefPort } from "./postgresPaymentMethods.js";
import { createVerifiedPaymentIngress, type PaymentWebhookControlPort, type NormalizedProviderPaymentWebhook } from "./verifiedIngress.js";

export interface PostgresProviderAttemptSnapshot {
  orderId: string; intentStatus: string; settlementStatus: string; amountMinor: number; currency: string;
  captureReviewRequired?: boolean;
  requestPayload: Record<string, unknown>; responsePayload: Record<string, unknown>;
  paymentAttempt: { id: string; paymentIntentId: string; paymentId: string; provider: string; status: string;
    providerAttemptId: string | null; providerSessionId: string | null; idempotencyKey: string };
}
export interface PostgresProviderPaymentRail {
  provider: string; mode: "live" | "test"; adapter: PaymentAdapter;
  control: ReturnType<typeof createPostgresProviderPaymentControlPort>;
  controlFor(executor: PaymentProviderExecutor): ReturnType<typeof createPostgresProviderPaymentControlPort>;
  reconciliation: ReturnType<typeof createPostgresPaymentProviderReconciliationPort>;
  readAttempt(intentId: string, attemptId?: string | null): Promise<PostgresProviderAttemptSnapshot | null>;
  execute(request: Parameters<PaymentAttemptPort["validateInput"]>[0]): Promise<{ execution: PaymentExecutionEnvelope; attempt: PreparedAttemptPersistenceResult }>;
  ingress: PaymentIngressPort;
}
/** The kinds the attempt row accepts. Finalizing with another one fails after the provider call. */
const storedNextActionKinds: ReadonlySet<string> = new Set(["redirect", "3ds_challenge", "qr_code", "blik_code_prompt", "sca_required"]);

const snapshot: z.ZodType<PostgresProviderAttemptSnapshot> = z.object({ orderId: z.guid(), intentStatus: z.string(), settlementStatus: z.string(),
  amountMinor: z.number().int().positive(), currency: z.string(), captureReviewRequired: z.boolean().optional(),
  requestPayload: z.record(z.string(), z.unknown()), responsePayload: z.record(z.string(), z.unknown()),
  paymentAttempt: z.object({ id: z.guid(), paymentIntentId: z.guid(), paymentId: z.guid(), provider: z.string(),
    status: z.string(), providerAttemptId: z.string().nullable(), providerSessionId: z.string().nullable(), idempotencyKey: z.string() }) });

/** Explicit host selection; no SDK construction, provider call or automatic reopen. */
export function createPostgresProviderPaymentRail(input: {
  /** Independently committed calls; never execute a provider inside a host transaction. */
  executor: PaymentProviderExecutor;
  adapter: PaymentAdapter;
  mode: "live" | "test";
  /** Optional host-selected protocol labels; omission preserves the original composition. */
  executionFlows?: Readonly<{ oneTime: string; unattended: string }>;
  truth: PostgresPaymentTruthOptions;
  resolveMethodOwner: NonNullable<Parameters<typeof createVerifiedPaymentIngress>[0]["resolveMethodOwner"]>;
  resolveSavedMethodOwner: NonNullable<Parameters<typeof createVerifiedPaymentIngress>[0]["resolveSavedMethodOwner"]>;
  /** Select the native renewal result owner for this host's subscription population. */
  composeWebhook?: (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort;
  /** Receives this rail's payment events. Without it a failed webhook, a payment that could not start and
   * a verified payment without an order go to the server error log. */
  operationalEvents?: Parameters<typeof createVerifiedPaymentIngress>[0]["operationalEvents"];
  /** Optional post-settlement hook run after method-ref upsert and lifecycle delivery, before HTTP 200 ACK. */
  afterProcessed?: (input: {
    event: NormalizedProviderPaymentWebhook;
    paymentIntentId: string | null;
    resultStatus: string | null;
    replayed: boolean;
  }) => Promise<void>;
}): PostgresProviderPaymentRail {
  const provider = input.adapter.capabilities.providerKind;
  const control = createPostgresProviderPaymentControlPort(input.executor, input.truth);
  const webhook = createPostgresPaymentWebhookControlPort(input.executor, input.truth);
  const methods = createPostgresPaymentWebhookMethodRefPort(input.executor);
  const reconciliation = createPostgresPaymentProviderReconciliationPort(input.executor, input.truth);
  const reportStartFailure = createPaymentStartFailureReporter(input);
  return {
    provider, mode: input.mode, adapter: input.adapter, control, reconciliation,
    controlFor: executor => createPostgresProviderPaymentControlPort(executor, input.truth),
    async readAttempt(intentId: string, attemptId: string | null = null) {
      const value = (await input.executor.query("SELECT public.payment_provider_attempt_read($1::uuid,$2::uuid) AS response", [intentId, attemptId])).rows[0]?.response;
      if (value == null) return null;
      return snapshot.parse(value);
    },
    async execute(supplied: Parameters<PaymentAttemptPort["validateInput"]>[0]) {
      let stage: PaymentStartStage | null = "validate", attemptId: string | null = null;
      try {
        // Only the prepared row names the attempt; a caller's own value never reaches the adapter.
        const { attemptId: _callerAttemptId, ...own } = supplied as Parameters<PaymentAttemptPort["execute"]>[0];
        // Admission and dispatch must see the same scoped request across the database await.
        const request = own.paymentScope ? structuredClone(own) : own;
        input.adapter.attemptPort.validateInput(request);
        stage = "scope";
        if (request.mode !== input.mode) throw new Error("payment_provider_mode_mismatch");
        const selected = request.paymentScope;
        const scope = selected && {
          installationRef: selected.installationRef, channelKey: selected.channelKey, methodKey: selected.methodKey,
          providerKey: selected.providerKey, accountRef: selected.accountRef, mode: selected.mode, currency: selected.currency,
        };
        if (scope && (scope.providerKey !== provider || scope.channelKey !== provider || scope.mode !== input.mode
          || scope.currency !== request.money.currency || scope.methodKey !== request.methodSelection?.family
          || !scope.installationRef || !scope.accountRef || scope.accountRef !== input.adapter.accountScope?.accountRef
          || input.adapter.accountScope.mode !== scope.mode)) throw new Error("payment_provider_scope_mismatch");
        const flow = request.purpose === "renewal-unattended"
          ? input.executionFlows?.unattended ?? "off_session_payment"
          : input.executionFlows?.oneTime ?? "one_time_payment";
        // Explicit allowlist: payer, customer authorization and returned handoffs
        // never become request identity, persisted payloads or diagnostics.
        const requestPayload = { ...(scope ? { paymentScope: scope } : {}), orderRef: request.orderRef ?? request.intentRef, clientId: request.clientId ?? null,
          customerRef: request.customerRef ?? null, saveForFutureUse: request.saveForFutureUse ?? false,
          purpose: request.purpose, mode: request.mode, amountMinor: request.money.amountMinor, currency: request.money.currency,
          orderMode: request.purpose === "renewal-unattended" ? "subscription_cycle" : request.orderMode ?? "one_time",
          methodSelection: request.methodSelection ?? null, storedMethod: request.storedMethod ?? null };
        stage = "prepare";
        const prepared = await control.prepareProviderAttempt({ idempotencyKey: request.attemptRef, paymentIntentId: request.intentRef,
          provider, providerIdempotencyKey: request.providerIdempotencyKey, providerRequestFingerprint: request.fingerprint,
          providerFlow: flow, paymentMethodRef: request.storedMethod?.reference ?? null, requestPayload });
        attemptId = prepared.paymentAttemptId;
        if (prepared.replayed) {
          // Another call already runs this attempt. That is no failure to report.
          stage = null;
          throw new Error("provider_attempt_in_flight");
        }
        // Each persistence call commits before dispatch; transport/finalize failures
        // retain the prepared row. A restart can only read/reconcile that attempt.
        stage = "dispatch";
        const execution = await input.adapter.attemptPort.execute({ ...request, attemptId: prepared.paymentAttemptId });
        stage = "finalize";
        const facts = execution.persistence;
        const providerAttemptId = execution.dispatch.kind === "dispatched" ? execution.dispatch.providerPaymentRef : null;
        const providerSessionId = facts?.providerSessionId ?? providerAttemptId;
        const reportedKind = facts?.nextActionKind ?? null;
        const kindUnknown = reportedKind !== null && !storedNextActionKinds.has(reportedKind);
        const nextActionKind = (kindUnknown ? null : reportedKind)
          ?? (execution.handoff?.kind === "redirect"
            ? "redirect"
            : execution.handoff?.kind === "client-confirmed"
              ? "sca_required"
              : null);
        const mergedRequestPayload = facts ? { ...facts.requestPayload, ...requestPayload } : requestPayload;
        const dispatchFacts = {
          dispatchKind: execution.dispatch.kind,
          outcomeKind: execution.outcome.kind,
          ...(execution.outcome.kind === "decline" ? { refusalCode: execution.outcome.refusal.code } : {}),
          // Only the rail writes this fact, bound to its attempt. Attempts from before it do not have it, whatever their adapter stored.
          openlupNotSent: execution.dispatch.kind === "notDispatched"
            ? { attemptId: prepared.paymentAttemptId, code: execution.dispatch.evidence.reason.code } : null,
        };
        // The proof that nothing was sent must outlive this process. The adapter's own facts can neither hide nor imitate it.
        const responsePayload = facts?.responsePayload
          ? { ...facts.responsePayload, ...(execution.dispatch.kind === "notDispatched" || "dispatchKind" in facts.responsePayload || "openlupNotSent" in facts.responsePayload ? dispatchFacts : {}) }
          : { diagnostics: execution.diagnostics, ...dispatchFacts };
        const attempt = await control.finalizeProviderAttempt({ idempotencyKey: `${request.attemptRef}:finalize`,
          paymentIntentId: request.intentRef, paymentAttemptId: prepared.paymentAttemptId,
          providerIdempotencyKey: request.providerIdempotencyKey, providerRequestFingerprint: request.fingerprint,
          providerAttemptId,
          providerSessionId,
          attemptStatus: execution.outcome.kind === "attempt" ? execution.outcome.status : "processing",
          nextActionKind, requestPayload: mergedRequestPayload,
          responsePayload: kindUnknown ? { ...responsePayload, nextActionKindReplaced: true } : responsePayload });
        if (execution.dispatch.kind === "notDispatched") {
          reportStartFailure({ stage: "dispatch", request: supplied, attemptId, diagnostics: execution.diagnostics });
        }
        return { execution, attempt };
      } catch (error) {
        if (stage) reportStartFailure({ stage, request: supplied, attemptId, error });
        throw error;
      }
    },
    ingress: createVerifiedPaymentIngress({ provider, verifyPort: input.adapter.verifyPort, paymentControlPort: webhook,
      operationalEvents: input.operationalEvents,
      resolveMethodOwner: input.resolveMethodOwner, resolveSavedMethodOwner: input.resolveSavedMethodOwner,
      createPorts(event) {
        const evidence = event.rawPayload.openlupEvidence as { providerOccurredAt?: string | null } | undefined;
        const at = evidence?.providerOccurredAt;
        // Receipt time still records receipt. Missing provider time cannot become
        // a financial/lifecycle assertion; retain the evidence for manual repair.
        event.rawPayload.openlupReceipt = { receivedAt: event.occurredAt };
        if (!at) return { paymentControlPort: {
          findCompletedHistoricalCapture: webhook.findCompletedHistoricalCapture,
          ingestPaymentEvent: webhook.ingestPaymentEvent,
        } };
        const selected = input.composeWebhook?.(event, webhook) ?? webhook;
        return { paymentControlPort: { ...selected, ingestPaymentEvent: delivery => selected.ingestPaymentEvent({ ...delivery, occurredAt: at }) },
          methodRefPort: methods,
          afterProcessed: async ({ event: delivery, ingested, resultStatus }) => {
            await consumePostgresPaymentMethodDelivery(input.executor, delivery);
            if (input.afterProcessed) {
              await input.afterProcessed({
                event: delivery,
                paymentIntentId: ingested.paymentIntentId,
                resultStatus,
                replayed: ingested.replayed,
              });
            }
          } };
      },
    }),
  };
}
