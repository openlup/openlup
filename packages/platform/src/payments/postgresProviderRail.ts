import { z } from "zod";
import type { PaymentAdapter, PaymentAttemptPort, PaymentExecutionEnvelope } from "./contracts/adapter.js";
import type { PaymentIngressPort } from "./contracts/evidence.js";
import type { PreparedAttemptPersistenceResult } from "./contracts/preparedAttempt.js";
import type { PostgresPaymentTruthOptions } from "./contracts/truth.js";
import { createPostgresProviderPaymentControlPort } from "./postgresProviderControl.js";
import type { PaymentProviderExecutor } from "./postgresPreparedAttempt.js";
import { createPostgresPreparedAttemptPersistencePort, decodeProviderAttempt } from "./postgresPreparedAttempt.js";
import { createPostgresPaymentProviderReconciliationPort } from "./postgresPaymentProviderReconciliation.js";
import { createPostgresPaymentWebhookControlPort } from "./postgresProviderWebhook.js";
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
  /** `ingestPaymentEvent` stores a signed event on the caller's transaction. It never calls the provider. */
  controlFor(executor: PaymentProviderExecutor): ReturnType<typeof createPostgresProviderPaymentControlPort>
    & Partial<Pick<ReturnType<typeof createPostgresPaymentWebhookControlPort>, "ingestPaymentEvent">>;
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

function isSaleRetry(request: Parameters<PaymentAttemptPort["validateInput"]>[0]): boolean {
  return !!request.paymentScope && request.purpose === "renewal-unattended"
    && typeof request.attemptRef === "string" && request.attemptRef.startsWith("sale-retry:");
}

/** Explicit host selection; no SDK construction, provider call or automatic reopen. */
export function createPostgresProviderPaymentRail(input: {
  /** Independently committed calls; never execute a provider inside a host transaction. */
  executor: PaymentProviderExecutor;
  adapter: PaymentAdapter;
  mode: "live" | "test";
  /** Return the live US test renewal policy and the exact database lease for this invocation.
   * Recheck withdrawal here. Never recover a deadline from a prior process. */
  saleRetryLease?(intent: string, generation: string): Promise<{ digest: string; deadline: string } | null>;
  /** Optional host-selected protocol labels; omission preserves the original composition. */
  executionFlows?: Readonly<{ oneTime: string; unattended: string }>;
  truth: PostgresPaymentTruthOptions;
  resolveMethodOwner: NonNullable<Parameters<typeof createVerifiedPaymentIngress>[0]["resolveMethodOwner"]>;
  resolveSavedMethodOwner: NonNullable<Parameters<typeof createVerifiedPaymentIngress>[0]["resolveSavedMethodOwner"]>;
  /** Select the native renewal result owner for this host's subscription population. */
  composeWebhook?: (event: NormalizedProviderPaymentWebhook, control: PaymentWebhookControlPort) => PaymentWebhookControlPort;
  /** Receives this rail's payment events. Without it a failed webhook goes to the server error log. */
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
  // Only an opted-in rail can own a sale. Keep its original account and
  // database for finalization even if the host reconfigures after sending.
  const saleOwner = input.saleRetryLease && bindSale(input.saleRetryLease);
  function bindSale(leaseFor: NonNullable<typeof input.saleRetryLease>) {
    const { adapter, executor, mode } = input;
    const { attemptPort, accountScope } = adapter;
    const { validateInput, execute } = attemptPort;
    const { query } = executor;
    const db = { query: query.bind(executor) };
    const account = accountScope && { accountRef: accountScope.accountRef, mode: accountScope.mode };
    return {
      account, db, leaseFor, persistence: createPostgresPreparedAttemptPersistencePort(db),
      validate: validateInput.bind(attemptPort), send: execute.bind(attemptPort),
      check() {
        if (!account || input.adapter !== adapter || input.mode !== mode || adapter.capabilities.providerKind !== provider
          || adapter.accountScope?.accountRef !== account.accountRef || adapter.accountScope?.mode !== account.mode
          || adapter.attemptPort !== attemptPort || attemptPort.execute !== execute || attemptPort.validateInput !== validateInput
          || input.executor !== executor || executor.query !== query || input.saleRetryLease !== leaseFor) {
          throw new Error("subscription_retry_recovery_not_authorized");
        }
      },
    };
  }
  const readRow = async (intentId: string, attemptId: string | null, db = input.executor) =>
    (await db.query("SELECT public.payment_provider_attempt_read($1::uuid,$2::uuid) AS response", [intentId, attemptId])).rows[0]?.response;
  return {
    provider, mode: input.mode, adapter: input.adapter, control, reconciliation,
    controlFor: executor => ({ ...createPostgresProviderPaymentControlPort(executor, input.truth),
      ingestPaymentEvent: createPostgresPaymentWebhookControlPort(executor, input.truth).ingestPaymentEvent }),
    async readAttempt(intentId: string, attemptId: string | null = null) {
      const value = await readRow(intentId, attemptId);
      return value == null ? null : snapshot.parse(value);
    },
    async execute(supplied: Parameters<PaymentAttemptPort["validateInput"]>[0]) {
      // Only the prepared row names the attempt; a caller's own value never reaches the adapter.
      const { attemptId: _callerAttemptId, ...own } = supplied as Parameters<PaymentAttemptPort["execute"]>[0];
      // Preserve ordinary synchronous normalization. A validator must neither
      // promote an ordinary request into a sale nor retain the dispatched input.
      const candidate = own.paymentScope ? structuredClone(own) : own;
      const suppliedSale = isSaleRetry(candidate);
      const owner = suppliedSale ? saleOwner : undefined;
      if (owner) {
        owner.check();
        owner.validate(structuredClone(candidate));
      } else input.adapter.attemptPort.validateInput(suppliedSale ? structuredClone(candidate) : candidate);
      // Snapshot the routing fields and amount before the first await. Ordinary
      // adapters can supply method and payer objects with inherited accessors.
      const request = suppliedSale ? candidate : {
        ...candidate,
        money: { ...candidate.money, amountMinor: candidate.money.amountMinor, currency: candidate.money.currency },
      };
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
      if (isSaleRetry(request) && (!owner || !scope || scope.mode !== "test" || scope.currency !== "USD" || scope.methodKey !== "card"
        || request.attemptRef !== request.providerIdempotencyKey)) throw new Error("subscription_retry_recovery_not_authorized");
      owner?.check();
      const persistence = owner?.persistence ?? control;
      const prepared = await persistence.prepareProviderAttempt({ idempotencyKey: request.attemptRef, paymentIntentId: request.intentRef,
        provider, providerIdempotencyKey: request.providerIdempotencyKey, providerRequestFingerprint: request.fingerprint,
        providerFlow: flow, paymentMethodRef: request.storedMethod?.reference ?? null, requestPayload });
      if (prepared.replayed) throw new Error("provider_attempt_in_flight");
      // Each persistence call commits before dispatch; transport/finalize failures
      // retain the prepared row. A restart can only read/reconcile that attempt.
      if (owner) {
        owner.check();
        const generation = request.attemptRef.slice("sale-retry:".length);
        const { leaseFor } = owner;
        const { digest, deadline } = await leaseFor(request.intentRef, generation) ?? {};
        owner.check();
        const allowed = digest && deadline && (await owner.db.query(
          "SELECT public.renewal_sale_dispatch($1::uuid,$2::uuid,$3::uuid,$4::text,$5::timestamptz) AS allowed",
          [request.intentRef, prepared.paymentAttemptId, generation, digest, deadline],
        )).rows[0]?.allowed;
        owner.check();
        if (allowed !== true || !deadline || !(Date.now() < Date.parse(deadline))) {
          // A delayed database reply must not outlive the readback lease.
          // Leave its durable stamp consumed. Only reconciliation may follow.
          throw new Error("subscription_retry_recovery_not_authorized");
        }
      }
      const dispatch = { ...request, attemptId: prepared.paymentAttemptId };
      const execution = owner ? await owner.send(dispatch) : await input.adapter.attemptPort.execute(dispatch);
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
      // A later charge closes this payment only in the account and mode that took it.
      const accountScope = owner ? owner.account : input.adapter.accountScope;
      const mergedRequestPayload = { ...facts?.requestPayload, ...requestPayload,
        ...(accountScope ? { providerAccount: { accountRef: accountScope.accountRef, mode: accountScope.mode } } : {}) };
      const responsePayload = facts?.responsePayload ?? {
        diagnostics: execution.diagnostics,
        dispatchKind: execution.dispatch.kind,
        outcomeKind: execution.outcome.kind,
        ...(execution.outcome.kind === "decline" ? { refusalCode: execution.outcome.refusal.code } : {}),
      };
      const attempt = await persistence.finalizeProviderAttempt({ idempotencyKey: `${request.attemptRef}:finalize`,
        paymentIntentId: request.intentRef, paymentAttemptId: prepared.paymentAttemptId,
        providerIdempotencyKey: request.providerIdempotencyKey, providerRequestFingerprint: request.fingerprint,
        providerAttemptId,
        providerSessionId,
        attemptStatus: execution.outcome.kind === "attempt" ? execution.outcome.status : "processing",
        nextActionKind, requestPayload: mergedRequestPayload,
        responsePayload: { ...responsePayload,
          ...(execution.outcome.kind === "decline" ? { refusal: execution.outcome.refusal } : {}),
          ...(kindUnknown ? { nextActionKindReplaced: true } : {}) } }).catch(async (error: unknown) => {
        // The signed event of a payment can save its reference before the reply arrives.
        const saved = providerAttemptId ? await readRow(request.intentRef, prepared.paymentAttemptId, owner?.db).then(decodeProviderAttempt).catch(() => null) : null;
        if (!saved?.providerAttemptId) throw error;
        if (saved.providerAttemptId !== providerAttemptId) throw Object.assign(new Error("payment_provider_second_payment"), { secondPaymentRef: providerAttemptId });
        return saved;
      });
      return { execution, attempt };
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
