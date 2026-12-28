import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { createPostgresProviderRenewalBinding, type ProviderRenewalPaymentPorts } from "../../src/subscriptions/postgresProviderRenewalBinding.js";
import { createPostgresProviderRenewalPaymentRecorder } from "../../src/subscriptions/postgresProviderRenewalPayment.js";
import { createPostgresProviderRenewalSettle } from "../../src/subscriptions/postgresRenewalSettle.js";
import type { NativeRetryPreparation } from "../../src/subscriptions/postgresRetryStore.js";
import type { NativeRenewalCodec, SubscriptionQueryExecutor } from "../../src/subscriptions/postgresRenewalStore.js";

const intentId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const orderId = "33333333-3333-4333-8333-333333333333";
const subscriptionId = "44444444-4444-4444-8444-444444444444";
const cycleId = "55555555-5555-4555-8555-555555555555";
const clientId = "66666666-6666-4666-8666-666666666666";
const attemptId = "77777777-7777-4777-8777-777777777777";
const paymentId = "88888888-8888-4888-8888-888888888888";

const prepared: NativeRetryPreparation = {
  execute: false, replayed: true, obligationId: operationId, attemptSequence: 2,
  cycleId, orderId, settlementIntentId: intentId, identityKey: "renewal-key-1",
  operationFingerprint: "op-fp-1", snapshot: {},
  request: { paymentIntentId: intentId, orderRef: orderId, amountMinor: 4900, currency: "XXX",
    idempotencyKey: "retry-execution-2", providerIdempotencyKey: "provider-key-2",
    providerRequestFingerprint: "provider-fingerprint", paymentMethodRef: "method" },
};

function createFixture(
  attemptStatus: "failed" | "pending" | "requires_action" | null = "failed",
  key = prepared.request.idempotencyKey,
  generationCurrent = true,
  enrolled = false,
) {
  const executedSql: string[] = [];
  const scope = { providerKey: "provider_x", channelKey: "provider_x", accountRef: "acct_original",
    mode: "test", methodKey: "card", currency: "USD" };
  const account = { accountRef: scope.accountRef, mode: scope.mode };
  let active = true;
  const locked = vi.fn().mockResolvedValue({ replayed: false });
  const query = vi.fn<SubscriptionQueryExecutor["query"]>(async sql => {
    executedSql.push(sql);
    if (sql.includes("to_regprocedure")) return { rows: [{ installed: true }] };
    if (sql.includes("renewal_sale_retry")) return { rows: [{ binding: enrolled ? { scope } : null }] };
    if (sql.includes("FROM public.commerce_settlement_intents i")) {
      return {
        rows: [{
          id: operationId,
          subscription_id: subscriptionId,
          operation_fingerprint: "op-fp-1",
          identity_key: "renewal-key-1",
          cycle_snapshot: enrolled ? { pricingSnapshot: { pricingMode: "net_fixed" } } : { correlated: true },
          order_id: orderId,
          amount_minor: 4900,
          currency_code: enrolled ? "USD" : "XXX",
          settlement_status: "pending",
          subscription_cycle_id: cycleId,
          client_id: clientId,
        }],
      };
    }
    if (enrolled && sql.includes("public.payment_provider_attempt_read")) return { rows: [{ exact: active }] };
    if (sql.includes("FROM public.subscription_retry_obligations")) {
      return { rows: generationCurrent ? [{ id: prepared.obligationId }] : [] };
    }
    if (sql.includes("public.payment_provider_lock_aggregate")) return { rows: [] };
    if (sql.includes("public.payment_provider_attempt_read")) return { rows: [{ exact: false }] };
    if (sql.includes("FROM public.subscription_retry_receipts r")) {
      return {
        rows: [{
          receipt_key: "retry-receipt-1",
          input: {
            evidenceKey: "ev-1",
            externalRef: "ext-attempt-1",
            occurredAt: "2026-09-01T12:00:00.000Z",
            firstRecordedAt: "2026-09-01T12:00:00.000Z",
            reason: "card_declined",
            failureClass: "hard_decline",
          },
        }],
      };
    }
    if (sql.includes("payment_reconciliation_open_dunning_from_failed_result")) {
      return {
        rows: [{
          response: {
            subscriptionWebhookDunning: { caseId: "dunning-case-1", replayed: false },
          },
        }],
      };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });

  const readAttempt = vi.fn<ProviderRenewalPaymentPorts["readAttempt"]>(async () => {
    if (attemptStatus === null) return null;
    return {
      orderId,
      settlementStatus: "failed",
      amountMinor: 4900,
      currency: enrolled ? "USD" : "XXX",
      requestPayload: { ...(enrolled ? { paymentScope: scope, providerAccount: account, mode: "test" } : {}),
        providerIdempotencyKey: prepared.request.providerIdempotencyKey,
        providerRequestFingerprint: prepared.request.providerRequestFingerprint },
      responsePayload: {},
      paymentAttempt: {
        id: attemptId,
        paymentId,
        provider: "provider_x",
        status: attemptStatus,
        idempotencyKey: key,
        providerAttemptId: "ext-attempt-1",
      },
    };
  });

  const paymentRail = {
    provider: "provider_x",
    mode: "test",
    control: {
      createIntent: vi.fn(),
      applyPaymentResult: vi.fn(),
    },
    controlFor: vi.fn(() => ({ applyPaymentResult: locked })),
    readAttempt,
    execute: vi.fn(),
    adapter: { ...(enrolled ? { accountScope: { ...account } } : {}), readbackPort: { readPayment: vi.fn() } },
    reconciliation: {
      recordEvidence: vi.fn(),
      applyTerminalResult: vi.fn(),
    },
  } as unknown as ProviderRenewalPaymentPorts;

  const codec = {
    decode: vi.fn(() => ({
      cycle: { status: "correlated" },
      settlementChannelKey: enrolled ? "provider_x" : "provider_x_channel",
      scheduledAt: "2026-09-01T12:00:00.000Z",
    })),
    readback: vi.fn(),
  } as unknown as NativeRenewalCodec;

  const options: Parameters<typeof createPostgresProviderRenewalBinding>[0] = {
    enabled: true,
    channelKey: enrolled ? "provider_x" : "provider_x_channel",
    executor: { query },
    withTransaction: work => work({ query }),
    paymentRail,
    codec,
    settlement: () => ({
      prepareRenewal: vi.fn(),
      acknowledgeExternalAttempt: vi.fn(),
      recordTerminalOutcome: vi.fn(),
    }),
    truth: {
      dunningTemplateSlug: "dunning",
      recoveryUrlPath: "/recover",
      recoveryTemplateSlug: "recovery",
    },
    search: vi.fn(async () => []),
    now: () => "2026-09-01T12:05:00.000Z",
  };
  const binding = createPostgresProviderRenewalBinding(options);

  return { binding, options, scope, executedSql, readAttempt, paymentRail, locked, supersede() { active = false; } };
}

describe("postgresProviderRenewalBinding read deduplication", () => {
  it.each(["pending", "paid", "unknown", "throw", "duplicate"] as const)("retains a historical operator observation (%s) without settling the current payment", async kind => {
    const { options, scope, paymentRail } = createFixture("failed", undefined, true, true);
    const priorId = "99999999-9999-4999-8999-999999999999";
    const attempt = { paymentAttempt: { id: attemptId, providerAttemptId: "current", provider: scope.providerKey, status: "failed",
      providerSessionId: kind === "duplicate" ? "session" : null }, requestPayload: { paymentScope: scope } };
    const prior = { ...attempt, paymentAttempt: { ...attempt.paymentAttempt, id: priorId, providerAttemptId: "prior", providerSessionId: "session" } };
    const executor: SubscriptionQueryExecutor = { async query(sql) {
      if (sql.includes("payment_provider_lock_aggregate")) return { rows: [] };
      if (sql.includes("commerce_checkout_payment_guidance_snapshot")) return { rows: [{ id: operationId, intent_id: intentId,
        currency_code: "USD", amount_minor: 4900, payable: true, state: "refused", retry: "waiting", net_fixed: true, complete: true, attempt, attempts: [prior, attempt] }] };
      return options.executor.query(sql);
    } };
    const read = vi.mocked(paymentRail.adapter.readbackPort.readPayment);
    const reference = kind === "pending" || kind === "paid" ? "prior" : "session";
    if (kind === "throw") read.mockRejectedValue(new Error("offline"));
    else read.mockResolvedValue(kind === "unknown" ? { kind: "unknown", diagnostic: "capture_review" } : {
      observedMoney: { amountMinor: 4900, currency: "USD" }, providerOccurredAt: options.now(), providerAccountRef: scope.accountRef,
      ...(kind === "paid" ? { kind: "succeeded", capturedAmountBasis: "provider_capture_v1" } as const : { kind: "pending" } as const),
    });
    const recorder = createPostgresProviderRenewalPaymentRecorder({ ...options, executor, withTransaction: work => work(executor),
      reconciliationFor: () => paymentRail.reconciliation });
    const result = recorder.recordProviderPayment({ operationId, providerPaymentRef: reference, operator: "test", reason: "check" });
    if (kind === "throw") await expect(result).rejects.toThrow("offline");
    else expect(await result).toEqual({ kind: "refused", reason: "payment_ambiguous" });
    if (kind === "duplicate") expect(read).not.toHaveBeenCalled();
    else expect(read.mock.calls[0]?.[0].identity).toMatchObject({ attemptRef: priorId, providerPaymentRef: reference });
    expect(paymentRail.reconciliation.recordEvidence).toHaveBeenCalledWith(expect.objectContaining({
      paymentIntentId: intentId, paymentAttemptId: kind === "duplicate" ? attemptId : priorId, providerPaymentId: reference, providerStatus: "unclear" }));
    expect(paymentRail.reconciliation.applyTerminalResult).not.toHaveBeenCalled();
  });

  it.each([
    ["soft_retryable", true, ["pi"], true], ["hard_do_not_retry", true, ["pi"], true],
    ["soft_retry_delayed", true, ["pi"], true], ["soft_retryable", false, ["pi"], false],
    ["soft_retryable", true, [], false], ["soft_retryable", true, ["pi", "pi"], false],
  ] as const)("keeps the scheduled refusal and original listing (%s, %s, %j)", async (code, complete, refs, exact) => {
    const { options, scope, paymentRail } = createFixture("failed", undefined, true, true);
    const attempt = { paymentAttempt: { id: attemptId, providerAttemptId: "pi", provider: scope.providerKey, status: "failed" },
      requestPayload: { paymentScope: scope, customerRef: "customer" } };
    const executor: SubscriptionQueryExecutor = { async query(sql) {
      if (sql.includes("subscription_renewal_payments_due")) return { rows: [{ operation_id: operationId, events: [], returned: [] }] };
      if (sql.includes("commerce_checkout_payment_guidance_snapshot")) return { rows: [{ id: operationId, intent_id: intentId,
        currency_code: "USD", amount_minor: 4900, payable: true, retry: "waiting", net_fixed: true, complete: true, attempt, attempts: [attempt] }] };
      if (sql.includes("subscription_events")) return { rows: [] };
      return options.executor.query(sql);
    } };
    paymentRail.adapter.readbackPort.findPayments = async () => ({ complete, providerPaymentRefs: refs });
    vi.mocked(paymentRail.adapter.readbackPort.readPayment).mockResolvedValue({ kind: "failed", providerOccurredAt: null,
      observedMoney: { amountMinor: 4900, currency: "USD" }, refusal: { code } });
    const worker = createPostgresProviderRenewalSettle({ ...options, executor, reconciliationFor: () => paymentRail.reconciliation });
    expect((await worker.settlePayments()).failures).toEqual([]);
    expect(paymentRail.reconciliation.recordEvidence).toHaveBeenCalledWith(expect.objectContaining({
      providerStatus: exact ? "refused" : "unclear", payload: { source: "renewal_payment_settle", complete: exact,
        payments: [{ reference: "pi", state: "refused", failureClass: code }] },
    }));
  });

  it.each(["paid", "hard"] as const)("retains a concurrent %s answer on the original enrolled attempt under lock", async kind => {
    const { options, scope, paymentRail } = createFixture("pending", undefined, true, true);
    const paid = kind === "paid", at = options.now();
    const attempt = { paymentAttempt: { id: attemptId, idempotencyKey: "own", providerAttemptId: "pi", provider: scope.providerKey,
      status: paid ? "failed" : "processing" }, requestPayload: { paymentScope: scope, customerRef: "customer" } };
    let locked = false;
    const executor: SubscriptionQueryExecutor = { async query(sql) {
      if (sql.includes("subscription_renewal_payments_due")) return { rows: [{ operation_id: operationId, events: [], returned: [], since: at }] };
      if (sql.includes("payment_provider_lock_aggregate")) { locked = true; return { rows: [] }; }
      if (sql.includes("commerce_checkout_payment_guidance_snapshot")) return { rows: [{ id: operationId, intent_id: intentId,
        currency_code: "USD", amount_minor: 4900, payable: true, own: "own", net_fixed: true, complete: true, attempt, attempts: [attempt],
        state: paid || locked ? "refused" : "attempt_prepared", retry: paid ? locked ? "prepared" : "waiting" : locked ? "waiting" : null }] };
      if (sql.includes("subscription_events")) return { rows: [] };
      return options.executor.query(sql);
    } };
    const tx = { query: executor.query };
    const record = vi.fn().mockResolvedValue({ reconciliationId: "question" });
    paymentRail.adapter.readbackPort.findPayments = async () => ({ complete: true, providerPaymentRefs: ["pi"] });
    vi.mocked(paymentRail.adapter.readbackPort.readPayment).mockResolvedValue({
      observedMoney: { amountMinor: 4900, currency: "USD" }, providerOccurredAt: at, providerAccountRef: scope.accountRef,
      ...(paid ? { kind: "succeeded", capturedAmountBasis: "provider_capture_v1" } as const
        : { kind: "failed", refusal: { code: "hard_do_not_retry" } } as const),
    });
    const worker = createPostgresProviderRenewalSettle({ ...options, executor, withTransaction: work => work(tx),
      reconciliationFor: owner => {
        expect(locked).toBe(true);
        expect(owner).toBe(tx);
        return { ...paymentRail.reconciliation, recordEvidence: record };
      } });
    expect(await worker.settlePayments()).toMatchObject({ paid: 0, refused: 0, failures: [] });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ paymentAttemptId: attemptId, paymentIntentId: intentId,
      providerStatus: "unclear", payload: { source: "renewal_payment_settle", complete: false,
        payments: [paid ? { reference: "pi", state: "paid" } : { reference: "pi", state: "refused", failureClass: "hard_do_not_retry" }] } }));
    expect(paymentRail.controlFor).not.toHaveBeenCalled();
    expect(paymentRail.reconciliation.applyTerminalResult).not.toHaveBeenCalled();
  });

  it.each([null, "2026-09-01T12:04:00.000Z"])("keeps an unfinished enrolled failure distinct at the same clock (%s)", async providerOccurredAt => {
    const { binding, paymentRail, locked } = createFixture("pending", undefined, true, true);
    const read = vi.mocked(paymentRail.adapter.readbackPort.readPayment);
    const record = vi.mocked(paymentRail.reconciliation.recordEvidence);
    record.mockResolvedValue({ reconciliationId: "read-1" });
    const answer = { kind: "failed" as const, observedMoney: { amountMinor: 4900, currency: "USD" },
      providerOccurredAt, refusal: { code: "soft_retryable" as const, hints: ["transient"] } };
    read.mockResolvedValueOnce({ ...answer, unfinished: true }).mockResolvedValueOnce(answer);
    const observe = () => binding.rail.readOutcome({ operationId, subscriptionId, cycleId, orderId, settlementIntentId: intentId,
      amountMinor: 4900, currency: "USD", externalAttemptRef: "ext-attempt-1" });
    await expect(observe()).resolves.toMatchObject({ status: "pending", disposition: "ambiguous" });
    expect(paymentRail.control.applyPaymentResult).not.toHaveBeenCalled();
    await observe();
    const [first, second] = record.mock.calls.map(([fact]) => fact);
    expect(first).toMatchObject({ providerStatus: "pending", payload: { final: false } });
    expect(second).toMatchObject({ providerStatus: "failed", payload: { final: true, refusal: answer.refusal } });
    expect(first!.idempotencyKey).not.toBe(second!.idempotencyKey);
    expect(locked).toHaveBeenCalledTimes(providerOccurredAt ? 1 : 0);
  });

  it.each(["adapter", "mode", "rail", "answer", "stale"])("rejects a conflicting enrolled read (%s)", async conflict => {
    const { binding, paymentRail, locked, supersede, executedSql } = createFixture("pending", undefined, true, true);
    if (conflict === "adapter") Object.assign(paymentRail.adapter.accountScope!, { accountRef: "acct_changed" });
    if (conflict === "mode") Object.assign(paymentRail.adapter.accountScope!, { mode: "live" });
    if (conflict === "rail") paymentRail.mode = "live";
    const read = vi.mocked(paymentRail.adapter.readbackPort.readPayment);
    read.mockResolvedValue({ kind: "failed", observedMoney: { amountMinor: 4900, currency: "USD" },
      providerAccountRef: conflict === "answer" ? "acct_changed" : paymentRail.adapter.accountScope!.accountRef,
      providerOccurredAt: "2026-09-01T12:04:00.000Z", refusal: { code: "soft_retryable" } });
    const record = vi.mocked(paymentRail.reconciliation.recordEvidence);
    record.mockImplementation(async () => {
      if (conflict === "stale") supersede();
      return { reconciliationId: "read-1" };
    });
    const result = await binding.rail.readOutcome({ operationId, subscriptionId, cycleId, orderId, settlementIntentId: intentId,
      amountMinor: 4900, currency: "USD", externalAttemptRef: "ext-attempt-1" });
    expect(result.disposition).toBe("ambiguous");
    expect(read).toHaveBeenCalledTimes(["answer", "stale"].includes(conflict) ? 1 : 0);
    expect(locked).not.toHaveBeenCalled();
    expect(paymentRail.control.applyPaymentResult).not.toHaveBeenCalled();
    if (conflict === "stale") {
      expect(executedSql.slice(-2)).toEqual([expect.stringContaining("payment_provider_lock_aggregate"),
        expect.stringContaining("payment_provider_attempt_read($1::uuid,NULL::uuid)")]);
    } else expect(record.mock.calls[0]![0]).toMatchObject({ providerStatus: "pending", payload: { final: false } });
  });

  it("reuses prefetched operation row in rail.readOutcome and prefetched failure facts in handoff", async () => {
    const { binding, executedSql, readAttempt } = createFixture("failed");

    const evidence = await binding.rail.readOutcome({
      operationId,
      subscriptionId,
      cycleId,
      orderId,
      settlementIntentId: intentId,
      amountMinor: 4900,
      currency: "XXX",
      externalAttemptRef: "ext-attempt-1",
    });

    expect(evidence).toMatchObject({
      operationId,
      status: "failed",
      disposition: "observed",
      eventKey: "retry-receipt-1",
      verifiedEvidenceRef: "ev-1",
      reason: "card_declined",
    });
    expect(readAttempt).toHaveBeenCalledTimes(1);
    expect(executedSql.filter(sql => sql.includes("FROM public.commerce_settlement_intents i"))).toHaveLength(1);
    expect(executedSql.filter(sql => sql.includes("FROM public.subscription_retry_receipts r"))).toHaveLength(1);
    expect(executedSql.filter(sql => sql.includes("payment_reconciliation_open_dunning_from_failed_result"))).toHaveLength(1);
  });

  it("reuses prefetched attempt in retryPayments.readOutcome without calling readAttempt twice", async () => {
    const { binding, executedSql, readAttempt } = createFixture("failed");

    const evidence = await binding.retryPayments.readOutcome(prepared, {} as never);

    expect(evidence).toMatchObject({ status: "failed", disposition: "observed", eventKey: "retry-receipt-1" });
    expect(readAttempt).toHaveBeenCalledTimes(1);
    expect(executedSql.filter(sql => sql.includes("FROM public.commerce_settlement_intents i"))).toHaveLength(1);
    expect(executedSql.filter(sql => sql.includes("FROM public.subscription_retry_receipts r"))).toHaveLength(1);
  });

  it("retains the missing active attempt error without provider I/O or a second local read", async () => {
    const { binding, readAttempt, paymentRail } = createFixture(null);
    await expect(binding.retryPayments.readOutcome(prepared, {} as never))
      .rejects.toThrow("payment_control_result_active_attempt_not_found");
    expect(readAttempt).toHaveBeenCalledTimes(1);
    expect(paymentRail.adapter.readbackPort.readPayment).not.toHaveBeenCalled();
  });

  it.each(["retry-execution-1", "retry-execution-3"])("does not observe another rung with key %s", async key => {
    const { binding, executedSql, paymentRail } = createFixture("pending", key);
    await expect(binding.retryPayments.readOutcome(prepared, {} as never)).resolves.toMatchObject({
      status: "unknown", reason: "prepared_attempt_mismatch",
    });
    expect(paymentRail.adapter.readbackPort.readPayment).not.toHaveBeenCalled();
    expect(executedSql.some(sql => sql.includes("payment_reconciliation_open_dunning_from_failed_result"))).toBe(false);
  });

  it.each([true, false])("does not observe an exact attempt after its generation moves (replayed: %s)", async replayed => {
    const { binding, paymentRail } = createFixture("pending", prepared.request.idempotencyKey, false);
    await expect(binding.retryPayments.readOutcome({ ...prepared, replayed, execute: !replayed }, {} as never)).resolves.toMatchObject({
      status: "unknown", reason: "prepared_attempt_mismatch",
    });
    expect(paymentRail.adapter.readbackPort.readPayment).not.toHaveBeenCalled();
  });

  it("does not apply an SCA failure when the active attempt moves before the aggregate lock", async () => {
    const { binding, executedSql, paymentRail } = createFixture("requires_action");
    await expect(binding.retryPayments.readOutcome(prepared, {} as never)).resolves.toMatchObject({
      status: "unknown", reason: "prepared_attempt_mismatch",
    });
    expect(executedSql.filter(sql => /payment_provider_(?:lock_aggregate|attempt_read)/u.test(sql))).toEqual([
      expect.stringContaining("payment_provider_lock_aggregate"), expect.stringContaining("payment_provider_attempt_read"),
    ]);
    expect(paymentRail.controlFor).not.toHaveBeenCalled();
    expect(paymentRail.control.applyPaymentResult).not.toHaveBeenCalled();
    expect(executedSql.some(sql => sql.includes("payment_reconciliation_open_dunning_from_failed_result"))).toBe(false);
  });

});

// A store of an earlier 1.x release builds this binding itself, so a further required member would stop its compile.
const fiveMembers = "{ rail, paymentRails, lifecycle, retryPayments, composeWebhook }";
const consumer = `import type { PostgresProviderRenewalBinding } from "../../src/subscriptions/index.js";
declare const created: PostgresProviderRenewalBinding;
const ${fiveMembers} = created;
export const own: PostgresProviderRenewalBinding = ${fiveMembers};
interface Grown extends PostgresProviderRenewalBinding { sixth(): void }
// @ts-expect-error TS2741 one more required member refuses the same consumer
export const refused: Grown = ${fiveMembers};
`;

it("compiles a consumer that supplies the five members of 1.17.1", () => {
  const filename = fileURLToPath(new URL("./renewal-binding-consumer-virtual.mts", import.meta.url));
  const options: ts.CompilerOptions = {
    strict: true, exactOptionalPropertyTypes: true, noEmit: true, target: ts.ScriptTarget.ES2022, skipLibCheck: true,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [],
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
  };
  const compile = (text: string) => {
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host), exists = host.fileExists.bind(host);
    host.readFile = path => path === filename ? text : read(path);
    host.fileExists = path => path === filename || exists(path);
    return ts.getPreEmitDiagnostics(ts.createProgram([filename], options, host)).filter(item => item.file?.fileName === filename)
      .map(item => `${item.file!.getLineAndCharacterOfPosition(item.start!).line + 1}:TS${item.code}`);
  };
  expect(compile(consumer)).toEqual([]);
  expect(compile(consumer.replace("@ts-expect-error", "without suppression"))).toEqual(["7:TS2741"]);
}, 45_000);
