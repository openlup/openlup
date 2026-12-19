import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createPostgresProviderPaymentRail, createPostgresPaymentMethodSetup, createPostgresPaymentWebhookControlPort, createPostgresPaymentWebhookMethodRefPort,
  createVerifiedPaymentIngress, consumePostgresPaymentMethodDelivery, createPostgresRecordedSubscriptionMethodReader,
  createPostgresPaymentMethodStore, paymentSchemaDescriptor } from "@openlup/platform/payments";
import type { VerifiedMethodEvidence } from "@openlup/platform/payments/contracts";
import { createSelfServiceCommandFacade } from "@openlup/platform/account-support";
import { createPostgresPurchaseRenewalWriter, createPostgresRenewalStore, NATIVE_SUBSCRIPTION_CAPABILITIES } from "@openlup/platform/subscriptions";
import type { RenewalPaymentRail } from "@openlup/platform/subscriptions/contracts";
import { storeJourneyResources, assertJourneyRuntime } from "../helpers/storeJourney.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { call, failure, prepareOriginal, renewal, request, retryDueAt } from "./subscriptionNativeFixture.js";
import { abortAtSecondLock, codec, dueSubject, lifecycleInstallation, lifecycleProfiles,
  scheduledRenewal, truth, witnessTimeout } from "./subscriptionLifecycleClosureFixture.js";

const AT = "2026-11-13T12:00:00.000Z";

const runtimeResources = storeJourneyResources();
let installed: ReturnType<typeof runtimeResources.installation> | undefined;
const installation = () => installed ??= runtimeResources.installation("method-runtime");
// Install the qualified runtime as fixture setup, outside the ingress test budget.
beforeAll(async () => { await installation(); }, postgresSetupTimeoutMs);
afterAll(async () => { await runtimeResources.close(); }, postgresTeardownTimeoutMs);
it("accepts method setup, account support and verified method ingress on the installed qualified-v2 runtime roles", async () => {
  const { runtime } = await installation();
  await assertJourneyRuntime(runtime);
  expect(paymentSchemaDescriptor.methodSetup).toBe("supported");
  const principal = randomUUID(), subscription = randomUUID();
  await runtime.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)", [principal, `${principal}@example.invalid`]);
  const client = (await runtime.query("INSERT INTO public.clients(email,principal_id,acquisition_source,lifecycle_stage) VALUES($1,$2,'synthetic','customer') RETURNING id", [`${principal}@example.invalid`, principal])).rows[0].id;
  await runtime.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,$3)", [subscription, client, AT]);
  expect(await call(runtime, "subscription_method_has_recorded_ref", [subscription])).toBe(false);
  const trace: string[] = [];
  const lane = createPostgresPaymentMethodSetup(runtime, { enabled: () => true, ensureCustomer: async input => { trace.push(input.idempotencyKey); return "runtime-customer"; },
    methodPort: { async setupMethod(input) { trace.push(input.idempotencyKey); return { kind: "ready", setupRef: "runtime-setup", handoff: { kind: "client-confirmed", payload: "transient" as never }, replayed: false }; } } });
  expect(await lane.execute(randomUUID(), { subscriptionId: subscription, idempotencyKey: "foreign-key" })).toMatchObject({ kind: "forbidden" });
  expect(trace).toEqual([]);
  const unavailable = { supported: false, refusalCode: "host_binding_required" } as const;
  const facade = createSelfServiceCommandFacade({ context: { principalId: principal, clientId: client, graph: "native" },
    capabilities: { graph: "native", accountRead: unavailable, customer360Read: unavailable, invoiceAccess: unavailable,
      paymentMethodSetup: { supported: true }, commerceRecovery: unavailable, configuredPurchase: unavailable,
      operatorSubscription: { supported: false, refusalCode: "operator_subscription_authority_unavailable" }, operatorContact: { supported: false, refusalCode: "operator_subscription_authority_unavailable" },
      subscriptions: { ...NATIVE_SUBSCRIPTION_CAPABILITIES, genericBundleCommands: { supported: false, refusalCode: "native_generic_bundle_commands_unsupported" }, commandBoundReceipts: { supported: false, refusalCode: "native_command_bound_receipts_unsupported" } },
      communicationGifts: { supported: false, refusalCode: "unsupported_preference" } }, paymentMethod: lane });
  expect(facade.capabilities.paymentMethodSetup).toEqual({ supported: true });
  expect(await facade.paymentMethod.execute(principal, { subscriptionId: subscription, idempotencyKey: "runtime-key" })).toMatchObject({ kind: "ready" });
  expect(trace).toEqual([`account-card-customer:${subscription}:runtime-key`, `account-card-setup:${subscription}:runtime-key`]);
  await expect(facade.paymentMethod.execute(randomUUID(), { subscriptionId: subscription, idempotencyKey: "foreign-key" })).rejects.toThrow("customer_principal_mismatch");
  const evidence: VerifiedMethodEvidence = { provider: "card_rail", providerEventId: randomUUID(), fingerprint: "b".repeat(64), providerOccurredAt: AT,
    kind: "method", outcome: "registered", methodRef: "runtime-method", setupRef: "runtime-setup", intentRef: null,
    reusableMethod: { providerCustomerRef: "runtime-customer", providerMethodRef: "runtime-method", methodKind: "card", status: "active", consentSnapshot: { source: "setup" } } };
  const webhook = createPostgresPaymentWebhookControlPort(runtime, { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" });
  const closed: boolean[] = [];
  const ingress = createVerifiedPaymentIngress({ provider: "card_rail", verifyPort: { async verifyAndNormalize() { return evidence; } },
    paymentControlPort: { ...webhook, async markSetupEventProcessed(input) {
      const result = await webhook.markSetupEventProcessed!(input); closed.push(result.updated); return result;
    } },
    resolveMethodOwner: async () => ({ clientId: client, subscriptionId: subscription }), methodRefPort: createPostgresPaymentWebhookMethodRefPort(runtime),
    afterProcessed: async ({ event }) => consumePostgresPaymentMethodDelivery(runtime, event) });
  for (let n = 0; n < 2; n++) expect((await ingress.receive({ rawBody: new Uint8Array(), headers: {}, receivedAt: AT })).status).toBe(200);
  expect(await createPostgresRecordedSubscriptionMethodReader(runtime).read(subscription)).toMatchObject({ kind: "recorded", methodRef: "runtime-method", customerRef: "runtime-customer" });
  const recorded = await createPostgresPaymentMethodStore(runtime).read("card_rail", "runtime-method");
  expect(recorded).toMatchObject({ client_id: client, subscription_id: subscription });
  expect(closed).toEqual([true, false]);
  for (const table of ["payment_method_refs", "payment_method_ref_receipts", "payment_method_recovery_authorities"]) {
    await expect(runtime.query(`SELECT * FROM public.${table}`)).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query(`DELETE FROM public.${table}`)).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query(`INSERT INTO public.${table} DEFAULT VALUES`)).rejects.toMatchObject({ code: "42501" });
  }
  await expect(call(runtime, "payment_method_recovery_authority_record", [randomUUID(), randomUUID()])).rejects.toThrow("payment_method_recovery_authority_context_mismatch");
  await expect(call(runtime, "payment_method_recovery_authority_bind", [randomUUID(), randomUUID(), "outside-purpose", "evidence", AT])).rejects.toThrow("subscription_retry_recovery_not_authorized");
  await expect(call(runtime, "payment_method_recovery_authority_freeze", [randomUUID(), randomUUID(), "outside-purpose", "method", AT])).rejects.toThrow("payment_method_recovery_authority_dispatch_mismatch");
  // Reminder production uses the unchanged invoker routine as the installed runtime login.
  await createPostgresPaymentMethodStore(runtime).upsert({ key: randomUUID(), clientId: client, subscriptionId: subscription,
    provider: "card_rail", methodKind: "card", customer: "runtime-customer", reference: "runtime-method", mandate: null,
    status: "active", active: true, expiresAt: (await runtime.query("SELECT now()+interval '10 days' AS at")).rows[0].at.toISOString(), consent: {}, payload: {} });
  await runtime.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '4 days',updated_at=now()-interval '6 days' WHERE id=$1", [subscription]);
  await expect(runtime.query("SELECT subscription_id,active,status FROM public.payment_method_refs")).rejects.toMatchObject({ code: "42501" });
  expect(await call(runtime, "subscription_method_health_read", [subscription])).toMatchObject({ health_state: "method_expiring" });
  expect(await call(runtime, "dunning_lifecycle_renewal_reminder_enqueue", [100, 259200, 432000, 432000, 86400])).toMatchObject({ enqueued: 1 });
  expect((await runtime.query("SELECT reminder_kind FROM public.subscription_reminder_ledger WHERE subscription_id=$1", [subscription])).rows)
    .toEqual([{ reminder_kind: "renewal_due_soon" }]);
  expect(await call(runtime, "dunning_lifecycle_renewal_reminder_enqueue", [100, 259200, 432000, 432000, 86400])).toMatchObject({ enqueued: 0 });
  await call(runtime, "payment_method_ref_deactivate", [randomUUID(), recorded!.id, "revoked", {}]);
  expect(await call(runtime, "subscription_method_has_recorded_ref", [subscription])).toBe(true);
  expect(await createPostgresPurchaseRenewalWriter(runtime).readMethod(subscription)).toMatchObject({ healthState: "method_missing", methodRef: null });
  expect((await runtime.query("SELECT has_function_privilege('anon','public.subscription_method_has_recorded_ref(uuid)','EXECUTE') AS allowed")).rows[0].allowed).toBe(false);
  await assertJourneyRuntime(runtime);
});


it.each(["admission", "freeze"] as const)("locks the token against concurrent revocation through %s as the installed runtime", async phase => {
  const { owner, runtime } = await installation();
  const f = await renewal(owner), original = await prepareOriginal(owner, f);
  await call(runtime, "subscription_retry_apply_failure", [f.operation, `token-failure:${f.operation}`, failure()]);
  await call(runtime, "subscription_retry_open_case", [f.operation, "failed", "/recover"]);
  const obligation = (await runtime.query("SELECT * FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1", [f.operation])).rows[0];
  const reference = randomUUID(), method = await createPostgresPaymentMethodStore(runtime).upsert({ key: randomUUID(), clientId: f.client,
    subscriptionId: f.subscription, provider: "card_rail", methodKind: "card", customer: null, reference, mandate: null,
    status: "active", active: true, expiresAt: null, consent: { recoveryCaseId: obligation.case_id }, payload: {} });
  const hash = randomUUID().replaceAll("-", "").repeat(2);
  await runtime.query("SELECT public.dunning_lifecycle_issue_recovery_token($1,$2,now()+interval '30 days')", [obligation.case_id, hash]);
  const token = (await runtime.query("SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1", [hash])).rows[0].id;
  const recoveryAt = (await runtime.query("SELECT now() AS at")).rows[0].at.toISOString();
  const authority = await call(runtime, "subscription_retry_authorize_recovery", [f.operation, token, reference, method.id, recoveryAt]);
  await call(runtime, "subscription_retry_schedule_recovery", [f.operation, `token-schedule:${f.operation}`, authority.id, recoveryAt]);
  const dispatchAt = await retryDueAt(runtime, f.operation);
  if (phase === "freeze") await owner.query("UPDATE public.subscription_retry_obligations SET state='prepared' WHERE id=$1", [obligation.id]);
  const admission = await runtime.connect(), revocation = await runtime.connect(), methodBlocker = await owner.connect();
  let pending: Promise<unknown> | undefined, dispatchPending: Promise<unknown> | undefined;
  const admissionPid = (await admission.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const revocationPid = (await revocation.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  // Observe the expected lock dependency, rather than merely the first blocker.
  // Keep the existing 300-query bound; no elapsed-time delay or dispatch retry.
  const blockedBy = async (pid: number, blocker: number) => {
    let pids: number[] = [];
    for (let n = 0; n < 300 && !pids.includes(blocker); n++) {
      pids = (await owner.query(`SELECT pg_blocking_pids(a.pid) AS pids FROM pg_stat_activity a
        WHERE a.pid=$1 AND a.wait_event_type='Lock'
          AND EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND NOT l.granted)`, [pid])).rows[0]?.pids ?? [];
    }
    return pids;
  };
  const dispatch = () => phase === "admission"
    ? call(admission, "subscription_retry_prepare", [f.operation, `token-dispatch:${f.operation}`, { ...request({ ...f, original }), paymentMethodRef: reference }, dispatchAt])
    : call(admission, "payment_method_recovery_authority_freeze", [authority.id, f.operation, `token-dispatch:${f.operation}`, reference, dispatchAt]);
  try {
    expect((await admission.query("SELECT current_user,rolsuper FROM pg_roles WHERE rolname=current_user")).rows)
      .toEqual([{ current_user: "transfer_runtime", rolsuper: false }]);
    await methodBlocker.query("BEGIN");
    await methodBlocker.query("SELECT id FROM public.payment_method_refs WHERE id=$1 FOR UPDATE", [method.id]);
    const methodPid = (await methodBlocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await admission.query("BEGIN");
    dispatchPending = dispatch().catch(error => error);
    const methodBlockers = await blockedBy(admissionPid, methodPid);
    expect(methodBlockers).toContain(methodPid);
    await revocation.query("BEGIN");
    pending = revocation.query("UPDATE public.commerce_checkout_recovery_tokens SET revoked_at=$2 WHERE id=$1", [token, dispatchAt]).catch(error => error);
    let blockers = await blockedBy(revocationPid, admissionPid);
    expect(blockers).toContain(admissionPid);
    await methodBlocker.query("COMMIT");
    expect(await dispatchPending).not.toBeInstanceOf(Error);
    await admission.query("ROLLBACK");
    expect(await pending).not.toBeInstanceOf(Error);
    // Reverse the order: admission must observe revocation after the lock releases.
    pending = dispatch().catch(error => error);
    blockers = await blockedBy(admissionPid, revocationPid);
    expect(blockers).toContain(revocationPid);
    await revocation.query("COMMIT");
    expect(await pending).toMatchObject({ message: phase === "admission" ? "subscription_retry_method_mismatch" : "payment_method_recovery_authority_dispatch_mismatch" });
    expect(await call(runtime, "payment_method_recovery_authority_read", [authority.id])).toMatchObject({ dispatch_key: null });
    expect((await runtime.query("SELECT state,attempt_sequence FROM public.subscription_retry_obligations WHERE id=$1", [obligation.id])).rows[0])
      .toEqual({ state: phase === "freeze" ? "prepared" : "waiting", attempt_sequence: 0 });
  } finally {
    await methodBlocker.query("ROLLBACK");
    await Promise.all([admission.query("ROLLBACK"), revocation.query("ROLLBACK")]);
    await Promise.all([pending, dispatchPending]); admission.release(); revocation.release(); methodBlocker.release();
  }
});

it.each(lifecycleProfiles.flatMap(profile => [
  ['prepare first', profile], ['setup first', profile],
] as const))('subscription and payment method second-lock rollback with %s on %s', async (order, profile) => {
  const setupFirst = order === 'setup first';
  const h = await lifecycleInstallation(profile);
  try {
    const { owner, runtime } = h;
    const provider = 'card_rail', f = await dueSubject(h, provider);
    await call(owner, 'subscription_delivery_alignment_set_mode', ['off']);
    const oldMethod = 'pm_original', replacement = 'pm_replacement', customer = 'cus_fixture';
    const method = await createPostgresPaymentMethodStore(runtime).upsert({
      key: `method:${f.subscription}`, clientId: f.client, subscriptionId: f.subscription,
      provider, methodKind: 'card', customer, reference: oldMethod,
      mandate: null, status: 'active', active: true, expiresAt: null, consent: {}, payload: {},
    });
    const store = createPostgresRenewalStore(runtime, codec);
    const [due] = await store.listDue(1, f.at(0));
    expect(due.subscriptionId).toBe(f.subscription);
    const snapshot = await store.buildCycleSnapshots(due);
    if (snapshot.cycle.status !== 'correlated') throw new Error('Fixture needs correlated paid history');
    const claim = await store.claimDue({ snapshot, workerId: 'seed', now: f.at(0) });
    const operation = claim.operationId;
    await call(runtime, 'fulfillment_reserve_subscription_renewal', [operation, claim.claimToken, 900, f.at(0)]);
    const original = await call(runtime, 'commerce_prepare_subscription_renewal', [operation, claim.claimToken, f.at(0)]);
    await call(runtime, 'commerce_acknowledge_subscription_renewal_attempt', [operation, claim.operationFingerprint, 'declined-attempt', f.at(0)]);
    await call(runtime, 'subscription_retry_apply_failure', [operation, `failure:${operation}`,
      { ...failure(0, f.at(0)), logicalCycleNumber: snapshot.cycle.logicalCycleNumber }]);
    await call(runtime, 'subscription_retry_open_case', [operation, truth.dunningTemplateSlug, truth.recoveryUrlPath]);

    const eventId = randomUUID(), receiptKey = `provider-webhook:${provider}:${eventId}:method-ref`, at = f.at(25);
    const evidence: VerifiedMethodEvidence = {
      provider, providerEventId: eventId, fingerprint: 'b'.repeat(64), providerOccurredAt: at,
      kind: 'method', outcome: 'registered', methodRef: replacement, setupRef: 'setup-replacement', intentRef: null,
      reusableMethod: { providerCustomerRef: customer, providerMethodRef: replacement, methodKind: 'card', status: 'active' },
    };
    const delivery = { rawBody: Buffer.from(JSON.stringify({ eventId })), headers: {}, receivedAt: at };
    const receive = (executor: typeof setupAbort.executor) => createVerifiedPaymentIngress({
      provider, verifyPort: { verifyAndNormalize: async () => evidence },
      paymentControlPort: createPostgresPaymentWebhookControlPort(executor, truth),
      resolveMethodOwner: async () => ({ clientId: f.client, subscriptionId: f.subscription }),
      methodRefPort: createPostgresPaymentWebhookMethodRefPort(executor),
      afterProcessed: async ({ event }) => consumePostgresPaymentMethodDelivery(executor, event),
    }).receive(delivery);
    const subscription = ['SELECT id FROM public.subscriptions WHERE id=$1', f.subscription] as const;
    const paymentMethod = ['SELECT id FROM public.payment_method_refs WHERE id=$1', method.id] as const;
    const setupAbort = abortAtSecondLock(h, 'payment_method_ref_upsert', paymentMethod, subscription);
    const prepareAbort = abortAtSecondLock(h, 'subscription_retry_prepare', subscription, paymentMethod);
    const dispatch = vi.fn<RenewalPaymentRail['execute']>(async () => ({ status: 'pending', externalAttemptRef: 'retry-attempt' }));
    const population = `lock1r:${f.subscription}`;
    const tick = (executor: typeof prepareAbort.executor, wrapTransaction?: typeof prepareAbort.wrapTransaction) =>
      scheduledRenewal(h, executor, () => at, oldMethod, dispatch, population, wrapTransaction)();
    const effects = async () => (await owner.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.provider_method_ref) FROM public.payment_method_refs m WHERE subscription_id=$1) AS methods,
      (SELECT count(*)::int FROM public.payment_method_ref_receipts WHERE idempotency_key=$4) AS method_receipts,
      (SELECT to_jsonb(o) FROM public.subscription_retry_obligations o WHERE renewal_operation_id=$2) AS obligation,
      (SELECT count(*)::int FROM public.subscription_retry_receipts r JOIN public.subscription_retry_obligations o
        ON o.id=r.obligation_id WHERE o.renewal_operation_id=$2 AND r.kind='prepare') AS prepares,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.outbox_events e WHERE aggregate_id IN ($1,$3)) AS outbox,
      (SELECT count(*)::int FROM public.commerce_order_holds WHERE order_id=$3) AS holds`,
    [f.subscription, operation, original.orderId, receiptKey])).rows[0];
    const storedEvidence = async () => (await owner.query(`SELECT id,processing_status,processed_at
      FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1`, [eventId])).rows;

    const before = await effects();
    expect(before).toMatchObject({ method_receipts: 0, prepares: 0, holds: 0, obligation: { state: 'waiting' } });
    if (!setupFirst) {
      expect(await receive(setupAbort.executor)).toMatchObject({ status: 503 });
      expect(setupAbort.cancelled).toEqual(['payment_method_ref_upsert']);
      expect(await storedEvidence()).toEqual([{ id: expect.any(String), processing_status: 'received', processed_at: null }]);
      expect(await effects()).toEqual(before);
    }

    expect(await tick(prepareAbort.executor, prepareAbort.wrapTransaction)).toMatchObject({ retries: [{ operationId: operation, status: 'error' }] });
    expect(prepareAbort.cancelled).toEqual(['subscription_retry_prepare']);
    expect(await effects()).toEqual(before);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await owner.query('SELECT status FROM public.platform_job_runs WHERE job_name=$1', [`subscription-renewal:demo:${population}`])).rows)
      .toEqual([{ status: 'failed' }]);

    if (!setupFirst) {
      expect(await tick(runtime)).toMatchObject({ retries: [{ operationId: operation, status: 'awaiting_provider' }] });
      expect(await effects()).toMatchObject({ prepares: 1, method_receipts: 0, holds: 0, outbox: before.outbox, obligation: { state: 'prepared' } });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentMethodRef: oldMethod }));
    }

    expect(await receive(runtime)).toMatchObject({ status: 200 });
    const committed = await effects(), processed = await storedEvidence();
    const prepares = setupFirst ? 0 : 1;
    expect(committed).toMatchObject({ prepares, method_receipts: 1, holds: 0, outbox: before.outbox,
      methods: [{ provider_method_ref: oldMethod, active: false }, { provider_method_ref: replacement, active: true }] });
    expect(processed).toEqual([{ id: expect.any(String), processing_status: 'processed', processed_at: expect.any(Date) }]);
    if (setupFirst) {
      // Main's nativeRetryDriver.ts:116–139,167–168 rejects the superseded method before prepare or dispatch.
      expect(await tick(runtime)).toMatchObject({ retries: [{ operationId: operation, status: 'frozen_mandate_mismatch' }] });
      expect(await effects()).toEqual(committed);
      expect(committed.obligation).toMatchObject({ state: 'waiting' });
    }
    expect(await receive(runtime)).toMatchObject({ status: 200 });
    if (!setupFirst) await tick(runtime);
    expect(await storedEvidence()).toEqual(processed);
    expect(await effects()).toEqual(committed);
    expect(dispatch).toHaveBeenCalledTimes(prepares);
  } finally { await h.close(); }
}, witnessTimeout);

it('replaces only the reviewed individual card after hosted setup and renews with the durable replacement', async () => {
  const { composeCardSetup, readCardBindings } = await import('../../examples/neutral-store/host/account-card.ts');
  const h = await lifecycleInstallation('qualified-v2');
  try {
    const { owner, runtime } = h, provider = 'card_rail', customer = 'fixture_customer';
    const f = await dueSubject(h, provider), clientId = f.client, principalId = randomUUID(), subscriptionId = f.subscription;
    const scope = { principalId, clientId };
    await call(owner, 'subscription_delivery_alignment_set_mode', ['off']);
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [principalId, `${clientId}@example.invalid`]);
    await owner.query('UPDATE public.clients SET principal_id=$2 WHERE id=$1', [clientId, principalId]);
    const sibling = randomUUID();
    await owner.query('INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,$3)', [sibling, clientId, f.at(48)]);
    const store = createPostgresPaymentMethodStore(runtime);
    const seed = (id: string | null, reference: string) => store.upsert({ key: randomUUID(), clientId,
      subscriptionId: id, provider, methodKind: 'card', customer, reference, mandate: null, status: 'active', active: true,
      expiresAt: null, consent: {}, payload: {} });
    const first = await seed(subscriptionId, 'old');
    const siblingCard = await seed(sibling, 'sibling');
    await owner.query(`INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,
      settlement_channel_key,unattended_charge_authorized_at,authorization_ref) VALUES($1,'XXX','fixture',$2,$3,'sibling')`,
      [sibling, provider, f.at(-24)]);
    await seed(null, 'default');
    const revoked = await seed(null, 'revoked');
    await call(runtime, 'payment_method_ref_deactivate', [randomUUID(), revoked.id, 'revoked', {}]);
    const setupMethod = vi.fn(async () => ({ kind: 'ready', setupRef: 'hosted', replayed: false,
      handoff: { kind: 'redirect', url: 'https://collect.example.test/start' } } as const));
    const execute = vi.fn<RenewalPaymentRail['execute']>(async () => ({ status: 'pending', externalAttemptRef: 'attempt' }));
    let event: VerifiedMethodEvidence;
    const adapter = { accountScope: { mode: 'test', accountRef: 'merchant' }, methodPort: { setupMethod },
      verifyPort: { verifyAndNormalize: async () => event },
      capabilities: { providerKind: provider, unattended: 'supported', readback: 'supported' }, attemptPort: { execute } } as never;
    const input = { subscriptionId, methodId: first.id, requestId: randomUUID(), phase: 'confirm' as const };
    const completed = { ...input, customer, clientId, provider, accountRef: 'merchant', mode: 'test' as const,
      status: 'verified' as const, reference: 'replacement', expiresAt: f.at(24 * 365), unattended: true as const };
    const read = vi.fn<import('../../examples/neutral-store/host/account-card.ts').HostedCardSetup['read']>();
    const setup = composeCardSetup(runtime, { adapter, provider, mode: 'test' }, {
      adapter, redirectOrigin: 'https://collect.example.test', read,
    })!;
    const bindings = () => readCardBindings(runtime, scope, [subscriptionId, sibling], setup.provider);
    expect((await bindings()).get(subscriptionId)).toMatchObject({ kind: 'individual', methodId: first.id });
    expect((await readCardBindings(runtime, scope, [subscriptionId])).get(subscriptionId))
      .toEqual({ kind: 'unavailable', methodId: first.id });
    const start = { ...input, phase: 'start' as const };
    expect(await setup.execute({ ...scope, principalId: randomUUID() }, start)).toMatchObject({ status: 'unavailable' });
    expect(setupMethod).not.toHaveBeenCalled();
    for (let n = 0; n < 2; n++) expect(await setup.execute(scope, start)).toEqual({ status: 'ready', setupUrl: 'https://collect.example.test/start' });
    expect(setupMethod.mock.calls[0]).toEqual(setupMethod.mock.calls[1]);
    expect(setupMethod).toHaveBeenCalledWith(expect.objectContaining({ customer,
      metadata: expect.objectContaining({ clientId, subscriptionId, methodId: first.id, requestId: input.requestId }) }));
    read.mockResolvedValueOnce({ status: 'cancelled' });
    expect(await setup.execute(scope, input)).toEqual({ status: 'cancelled' });
    const confirm = { ...input, requestId: randomUUID() };
    await setup.execute(scope, { ...confirm, phase: 'start' });
    const verified = { ...completed, requestId: confirm.requestId };
    for (const change of [{ customer: 'foreign' }, { requestId: input.requestId }, { accountRef: 'other' },
      { subscriptionId: sibling }, { reference: 'sibling' }, { reference: 'revoked' }]) {
      read.mockResolvedValueOnce({ ...verified, ...change });
      expect(await setup.execute(scope, confirm)).toMatchObject({ status: 'unavailable' });
    }
    const reader = createPostgresRecordedSubscriptionMethodReader(runtime);
    expect(await reader.read(subscriptionId)).toMatchObject({ methodRef: 'old' });
    const receivedAt = f.at(0);
    const lifecycle = (methodRef: string, outcome: 'revoked' | 'updated'): VerifiedMethodEvidence => {
      const providerEventId = randomUUID();
      return { kind: 'method', provider, providerEventId, providerOccurredAt: receivedAt, fingerprint: 'b'.repeat(64),
        methodRef, setupRef: null, intentRef: null, outcome, methodLifecycle: {
          providerKind: provider, providerMethodRef: methodRef, occurredAt: receivedAt, providerEventId,
          kind: outcome === 'updated' ? 'method_updated' : 'method_revoked',
          replacement: { lastDigits: '1234', schemeLabel: null, expiresAt: null },
        } };
    };
    let duringRefresh = false;
    const ingress = setup.ingress(db => createPostgresProviderPaymentRail({
      adapter, truth, mode: 'test', resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
      executor: { async query(sql, values) {
        const response = await db.query(sql, values);
        if (!duringRefresh && sql.includes('payment_method_ref_read(') && values?.[1] === 'old') {
          duringRefresh = true;
          // Lifecycle has sampled active=true. Rotation must retry after its write.
          await expect(setup.execute(scope, confirm)).rejects.toThrow('starter_card_setup_busy');
        }
        return response;
      } },
    }).ingress);
    const deliver = () => ingress.receive({ rawBody: new Uint8Array(), headers: {}, receivedAt });
    event = lifecycle('old', 'updated');
    expect((await deliver()).status).toBe(200);
    expect(duringRefresh).toBe(true);
    expect((await store.read(provider, 'old'))?.consent_snapshot.methodLastDigits).toBe('1234');
    expect(await reader.read(subscriptionId)).toMatchObject({ methodRef: 'old' });
    read.mockImplementationOnce(async () => { await seed(null, 'rotated'); return verified; });
    await setup.execute(scope, confirm); // lose the response after commit
    expect(await setup.execute(scope, confirm)).toEqual({ status: 'replaced' });
    expect(await setup.execute(scope, input)).toEqual({ status: 'unavailable' });
    expect((await store.read(provider, 'rotated'))?.active).toBe(true);
    expect((await store.read(provider, 'revoked'))?.active).toBe(false);
    const replacement = await store.read(provider, verified.reference);
    expect(replacement).toMatchObject({ active: true, client_id: clientId, subscription_id: subscriptionId, raw_provider_payload: {} });
    expect((await bindings()).get(subscriptionId)).toMatchObject({ kind: 'individual', methodId: replacement!.id });
    expect(await reader.read(sibling)).toMatchObject({ methodRef: 'sibling' });
    expect(execute).not.toHaveBeenCalled();
    const { loadDueProviderMethods } = await import('../../examples/neutral-store/host/scheduled-renewal.ts');
    // A second metadata delivery for the rotated card must leave the new one selected.
    event = lifecycle('old', 'updated');
    expect((await deliver()).status).toBe(200);
    expect((await store.read(provider, 'old'))?.active).toBe(false);
    const second = { ...input, subscriptionId: sibling, methodId: siblingCard.id, requestId: randomUUID() };
    await setup.execute(scope, { ...second, phase: 'start' });
    event = lifecycle('revoked-during-setup', 'revoked');
    read.mockImplementationOnce(async () => {
      // The provider has sampled the card. Do not ACK revocation before the insert.
      const sampled = { ...completed, ...second, reference: event.methodRef };
      expect((await deliver()).status).toBe(503);
      return sampled;
    });
    expect(await setup.execute(scope, second)).toEqual({ status: 'replaced' });
    expect((await deliver()).status).toBe(200);
    expect((await store.read(provider, event.methodRef))?.active).toBe(false);
    expect((await bindings()).get(sibling)).toEqual({ kind: 'unavailable', unusable: true });
    expect((await store.read(provider, 'rotated'))?.active).toBe(true);
    const due = await loadDueProviderMethods(runtime, f.at(48));
    expect(due.has(sibling)).toBe(false);
    const recorded = await reader.read(subscriptionId);
    expect(due.get(subscriptionId)).toMatchObject({ methodRef: verified.reference, customerRef: customer });
    expect(recorded).toMatchObject({ kind: 'recorded', methodRef: verified.reference });
    await scheduledRenewal(h, runtime, () => f.at(0), due.get(subscriptionId)!.methodRef, execute, 'card-setup')();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentMethodRef: verified.reference }));
    event = lifecycle(verified.reference, 'revoked');
    expect((await deliver()).status).toBe(200);
    expect((await bindings()).get(subscriptionId)).toEqual({ kind: 'unavailable', unusable: true });
    expect((await store.read(provider, 'rotated'))?.active).toBe(true);
    expect(await setup.execute(scope, confirm)).toEqual({ status: 'unavailable' });
    expect((await store.read(provider, verified.reference))?.active).toBe(false);
  } finally { await h.close(); }
}, witnessTimeout);
