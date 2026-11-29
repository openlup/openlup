import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import type { PgQueryExecutor } from "@openlup/platform/data";
import * as identity from "@openlup/platform/identity";
import type { PrivacyExport } from "@openlup/platform/identity/contracts";
import { nativePrivacyContributors } from "../../server/runtime/auth/privacyBinding.js";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import type { AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { activation, allocate, defaultRule, utc } from "./nativeRenewalOccurrence.fixture.js";
import {
  args,
  committedAllocation,
  installMeasuredAccountPrefix,
  occurrence,
  original,
  paidRootFixture,
  rootFixture,
  writer,
} from "./nativeRenewalOccurrenceWriter.fixture.js";
import { transaction } from "./orderMoneyV2Storage.fixture.js";
import { call, type Db } from "./subscriptionNativeFixture.js";
import {
  registerMountedPrivacyHooks,
  barrier,
  cancelOccurrence,
  checkProjection,
  codeAt,
  contact,
  erasedRenewal,
  eraseThrough,
  expectOccurrenceScope,
  inputFor,
  mounts,
  occurrenceHelper,
  operations,
  persistRoot,
  privacyActor,
  privacyPlan,
  rc,
  readExport,
  receiptRetention,
  refusal,
  retained,
  retention,
  runtime,
  selectRoot,
  state,
  unavailableCode,
  unit,
  verifyCancellation,
  type Wire,
} from "./privacyRequiredContributorsMounted.fixture.js";

registerMountedPrivacyHooks();

const defaults = ["READ COMMITTED", "REPEATABLE READ"] as const;
const pidOf = async (db: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }) =>
  Number((await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);

async function atDefault(db: AccountMutationsStore, isolation: typeof defaults[number], work: (store: AccountMutationsStore) => Promise<void>) {
  const runtime = new Pool({ connectionString: db.runtime.options.connectionString, max: 1 });
  try {
    await runtime.query(`SET default_transaction_isolation TO '${isolation}'`);
    await work({ ...db, runtime });
  } finally { await runtime.end(); }
}

async function withPrivacyStore(work: (store: AccountMutationsStore) => Promise<void>) {
  const db = await installMeasuredAccountPrefix(privacyPlan, "bootstrap", "occurrence-privacy");
  try { await work(db); } finally { await db.close(); }
}

const holdReached = (reached: ReturnType<typeof barrier>, pending: Promise<unknown>) =>
  Promise.race([reached.promise, pending.then(result => { throw new Error(`Mounted request missed its barrier: ${JSON.stringify(result)}`); })]);

async function waitForBlock(db: Pool, waiting: number, blocking: number) {
  await expect.poll(async () => (await db.query("SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked",
    [waiting, blocking])).rows[0].blocked, { timeout: 3000 }).toBe(true);
}

it.each(defaults)("preserves producer-only evidence and the mounted snapshot under %s defaults", isolation => withPrivacyStore(db =>
  atDefault(db, isolation, async serving => {
    const actor = await privacyActor(db.owner);
    const mounted = mounts(serving, actor);
    const f = await paidRootFixture(db.migrator);
    const producerOnly = await committedAllocation(db.migrator, f, "v3");
    const subject = inputFor(f.clientId);
    checkProjection(await readExport(mounted, subject), { ...f, ...producerOnly });
    const pair = () => db.owner.query(`SELECT operation_id,commercial_generation_id,
      (SELECT count(*)::int FROM public.subscription_renewal_operations WHERE subscription_id=$1) AS roots
      FROM public.${occurrence} WHERE cycle_key=$2`, [f.subscriptionId, producerOnly.cycleKey]).then(r => r.rows);
    const unselected = [{ operation_id: null, commercial_generation_id: null, roots: 0 }];
    expect(await pair()).toEqual(unselected);
    await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
    const second = await activation(db.migrator, 7, undefined, f.clientId);
    const another = await transaction(db.migrator, async lane => { await rc(lane); return allocate(lane, second); });
    const cancelled = await cancelOccurrence(db.migrator, second, actor.principalId);
    await verifyCancellation(db.owner, second, cancelled);
    // Represent a later lifecycle transition on a committed allocation and cancellation.
    const { rows: [transition] } = await db.migrator.query(`UPDATE public.${occurrence} o
      SET lifecycle='stopped',is_current=false,cancellation_receipt_id=r.id,cancellation_effective_at=s.ended_at
      FROM public.subscription_command_receipts r JOIN public.subscriptions s ON s.id=r.subscription_id
      WHERE r.idempotency_key=$1 AND o.cycle_key=$2 AND s.id=o.subscription_id
      RETURNING to_char(o.cancellation_effective_at AT TIME ZONE 'UTC',${utc}) AS at`, [cancelled, another.cycleKey]);
    const both = (await readExport(mounted, subject)).documents.find(d => d.contributorId === "subscriptions")!;
    expect(both.renewalOccurrences?.map(row => row.subscriptionId)).toEqual([f.subscriptionId, second.subscriptionId].sort());
    expect(both.renewalOccurrences?.find(row => row.cycleKey === another.cycleKey)).toMatchObject({ lifecycle: "stopped", cancellationEffectiveAt: transition.at });
    expect(retained(both.obligations)).toEqual([retention]);
    await receiptRetention(db.owner, await eraseThrough(mounted, "public", subject));
    expect(await pair()).toEqual(unselected);

    const read = barrier(), finish = barrier();
    let pending!: Promise<Wire>;
    const snapshot = mounts(serving, actor, operations(serving, undefined, async lane => {
      expect((await lane.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe("read committed");
      read.resolve();
      await finish.promise;
    }));
    const selected = await rootFixture(db.migrator, "v3", original, async (owner, paid) => {
      expect((await owner.query(`SELECT 1 FROM public.${occurrence} WHERE subscription_id=$1`, [paid.subscriptionId])).rows).toEqual([]);
      pending = snapshot.mounted("public", "erase", inputFor(paid.clientId));
      await holdReached(read, pending);
    }).catch(async error => { finish.resolve(); await pending; throw error; });
    try {
      await persistRoot(db.migrator, selected);
      await verifyCancellation(db.owner, selected, await cancelOccurrence(db.migrator, selected, actor.principalId));
    } finally { finish.resolve(); await pending; }
    const response = await pending;
    expect(response).toMatchObject({ status: 200, body: { ok: true } });
    const receipt = response.body.data!;
    await receiptRetention(db.owner, receipt);

    const newSubject = await contact(db.owner);
    const inStaleTransaction = async <T,>(pool: Pool, work: (db: PgQueryExecutor) => Promise<T>) => transaction(pool, async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await db.query("SELECT count(*) FROM public.clients");
      return work(db);
    });
    const stale = mounts(serving, actor, operations(serving, undefined, undefined, {
      run: work => inStaleTransaction(serving.runtime, work), close: async () => {},
    }));
    const before = await state(db.owner);
    refusal(await stale.mounted("public", "erase", newSubject), unavailableCode);
    expect(await state(db.owner)).toEqual(before);

    const store = identity.createPostgresPrivacyStore();
    const registry = identity.createPersonalDataContributorRegistry(nativePrivacyContributors(store), { requiredContributorIds: [] });
    const approval = { erasure_id: receipt.erasureId, contributor_id: "subscriptions", evidence_ref: randomUUID() };
    const approvalContext = { actor, registry, unitOfWork: unit(db.migrator) };
    await expect(identity.reconcilePostgresPrivacyErasure({
      ...approvalContext, unitOfWork: { run: work => inStaleTransaction(db.migrator, work) },
    }, approval)).rejects.toMatchObject({ code: unavailableCode, facts: {
      fix: "Run the approval in a fresh READ COMMITTED transaction.", recheck: "Retry the same approval in that transaction." } });
    expect(await state(db.owner)).toEqual(before);
    const disposition = await identity.reconcilePostgresPrivacyErasure(approvalContext, approval);
    expect(retained(disposition!.obligations)).toEqual([retention]);
    expect((await state(db.owner)).receipts).toEqual(before.receipts);
    await expect(identity.reconcilePostgresPrivacyErasure(approvalContext, approval)).resolves.toBeNull();
  })), postgresSetupTimeoutMs);

it.each(defaults)("orders the owner fences and mounted erase under %s defaults", isolation => withPrivacyStore(db =>
  atDefault(db, isolation, async serving => {
    const actor = await privacyActor(db.owner);
    for (const retain of [false, true]) {
      const f = await rootFixture(db.migrator);
      const read = barrier();
      let waiter = 0, pending!: Promise<Wire>, cancellation = "";
      const mounted = mounts(serving, actor, operations(serving, undefined, async lane => {
        waiter = await pidOf(lane); read.resolve();
      }));
      try {
        await transaction(db.migrator, async owner => {
          await rc(owner);
          if (retain) await owner.query("LOCK TABLE public.subscriptions IN ROW EXCLUSIVE MODE");
          else await selectRoot(owner, f);
          pending = mounted.mounted("public", "erase", inputFor(f.clientId));
          await holdReached(read, pending);
          await waitForBlock(db.owner, waiter, await pidOf(owner));
          if (retain) {
            await selectRoot(owner, f);
            cancellation = await cancelOccurrence(owner, f, actor.principalId);
          }
        });
      } finally { await pending; }
      const response = await pending;
      if (retain) {
        expect(response.status).toBe(200);
        await verifyCancellation(db.owner, f, cancellation);
        await receiptRetention(db.owner, response.body.data!);
      } else {
        codeAt(response, "PRIVACY_ACTIVE_SUBSCRIPTION");
        expect((await db.owner.query("SELECT 1 FROM public.identity_privacy_erasures WHERE client_id=$1", [f.clientId])).rows).toEqual([]);
      }
    }

    for (const selected of [false, true]) {
      const root = selected ? await rootFixture(db.migrator) : null;
      const f = root ?? await paidRootFixture(db.migrator);
      const ownerCall = (owner: Db) => root ? call(owner, writer, args(root)) : allocate(owner, f);
      if (root) {
        await persistRoot(db.migrator, root);
        await expect(ownerCall(db.migrator)).resolves.toMatchObject({ outcome: "existing", claimToken: null });
      }
      await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
      const before = await db.owner.query(`SELECT to_jsonb(o) AS row,xmin::text FROM public.${occurrence} o WHERE subscription_id=$1`, [f.subscriptionId]);
      const save = barrier(), finish = barrier(), store = runtime.createPostgresPrivacyStore();
      const original = store.saveReceipt.bind(store);
      let eraser = 0;
      store.saveReceipt = async (...parameters) => {
        eraser = await pidOf(parameters[0]); save.resolve(); await finish.promise;
        return original(...parameters);
      };
      const mounted = mounts(serving, actor, operations(serving, undefined, undefined, unit(serving.runtime), store));
      const request = mounted.mounted("public", "erase", inputFor(f.clientId));
      const caller = await db.migrator.connect();
      try {
        await holdReached(save, request);
        await caller.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const waiting = await pidOf(caller);
        const invocation = ownerCall(caller).catch((error: unknown) => error);
        await waitForBlock(db.owner, waiting, eraser);
        expect((await db.owner.query(`SELECT relation FROM pg_locks WHERE pid=$1
          AND relation IN ('public.subscription_cycle_occurrences'::regclass, 'public.subscription_cycle_generations'::regclass)`, [waiting])).rows)
          .toEqual([]);
        finish.resolve();
        expect((await request).status).toBe(200);
        expect(await invocation).toMatchObject(erasedRenewal);
        expect((await db.owner.query(`SELECT to_jsonb(o) AS row,xmin::text FROM public.${occurrence} o WHERE subscription_id=$1`, [f.subscriptionId])).rows)
          .toEqual(before.rows);
      } finally {
        finish.resolve();
        try { await caller.query("ROLLBACK"); } finally { caller.release(); await request; }
      }
    }

    const store = runtime.createPostgresPrivacyStore(), resolved = barrier(), release = barrier();
    const resolveSubject = store.resolve.bind(store);
    let eraser = 0;
    store.resolve = async (...parameters) => {
      const subject = await resolveSubject(...parameters);
      eraser = await pidOf(parameters[0]); resolved.resolve();
      await release.promise;
      return subject;
    };
    const mounted = mounts(serving, actor, operations(serving, undefined, undefined, unit(serving.runtime), store));
    let request!: Promise<Wire>;
    const f = await rootFixture(db.migrator, "v3", original, async (owner, paid) => {
      request = mounted.mounted("public", "erase", inputFor(paid.clientId));
      await holdReached(resolved, request);
      await expect(transaction(owner, async lane => {
        await rc(lane);
        await lane.query("SET LOCAL lock_timeout = '100ms'");
        return allocate(lane, paid, "v3", { ...defaultRule, leadSeconds: 0 });
      })).rejects.toMatchObject({ code: "55P03" });
      await expect(transaction(owner, async lane => {
        await rc(lane);
        await lane.query("SET LOCAL lock_timeout = '100ms'");
        return allocate(lane, paid, "v3", { ...defaultRule, leadSeconds: 0.5 });
      })).rejects.toMatchObject({ code: "22023", message: "renewal_deadline_rule_unsupported", detail: "/deadlineRuleRef" });
    }, (owner, paid, rail) => committedAllocation(owner, paid, rail, async (lane, scope, rail, policy) => {
      const waiting = await pidOf(lane);
      const allocation = allocate(lane, scope, rail, policy);
      try { await waitForBlock(db.owner, waiting, eraser); }
      finally { release.resolve(); }
      return allocation;
    })).finally(async () => { release.resolve(); await request; });
    codeAt(await request, "PRIVACY_ACTIVE_SUBSCRIPTION");
    await persistRoot(db.migrator, f);
  })), postgresSetupTimeoutMs);

it("exports subscriptions and occurrences from one READ COMMITTED snapshot", () => withPrivacyStore(async db => {
  const actor = await privacyActor(db.owner), subject = await contact(db.owner);
  const clientId = subject.subject.kind === "contact" ? subject.subject.contactId : "";
  let committed: Awaited<ReturnType<typeof allocate>> | undefined;
  const mounted = mounts(db, actor, operations(db, undefined, undefined, {
    run: work => transaction(db.runtime, async reader => {
      await rc(reader);
      const readerPid = await pidOf(reader);
      return work({ query: async (sql, values) => {
        const result = await reader.query(sql, values ? [...values] : undefined);
        if (!committed && values?.[0] === clientId
          && /public\.subscriptions__read_renewal_occurrences_for_privacy\(\s*\$|FROM\s+public\.(?:subscriptions|subscription_cycle_occurrences)\s+WHERE\s+client_id\s*=\s*\$/iu.test(sql)) {
          committed = await transaction(db.migrator, async writer => {
            await rc(writer);
            expect(await pidOf(writer)).not.toBe(readerPid);
            expect((await reader.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe("read committed");
            const paid = await activation(writer, 7, undefined, clientId);
            return allocate(writer, paid);
          });
        }
        return result;
      } });
    }), close: async () => {},
  }));
  const first = await mounted.mounted("public", "export", subject);
  expect(committed).toMatchObject({ outcome: "created" });
  expect(first.status, "first export must return a coherent snapshot").toBe(200);
  expect(first).toMatchObject({ cache: "no-store", body: { ok: true } });
  const snapshot = (first.body.data as unknown as PrivacyExport).documents.find(d => d.contributorId === "subscriptions");
  expect(snapshot).toMatchObject({ data: [] });
  expect(snapshot).not.toHaveProperty("renewalOccurrences");
  checkProjection(await readExport(mounts(db, actor), subject), committed!);
  await db.owner.query(`REVOKE EXECUTE ON FUNCTION ${occurrenceHelper} FROM service_role`);
  codeAt(await mounted.mounted("public", "erase", subject), "PRIVACY_ACTIVE_SUBSCRIPTION");
  // The visible veto also wins when the occurrence catalogue metadata cannot be read.
  await db.owner.query("REVOKE SELECT ON public.platform_schema_migrations FROM service_role");
  expect((await db.runtime.query("SELECT has_table_privilege('public.platform_schema_migrations','SELECT') AS readable")).rows)
    .toEqual([{ readable: false }]);
  codeAt(await mounted.mounted("public", "erase", subject), "PRIVACY_ACTIVE_SUBSCRIPTION");
  refusal(await mounted.mounted("public", "export", subject), unavailableCode);
  await db.owner.query("GRANT SELECT ON public.platform_schema_migrations TO service_role");
}), postgresSetupTimeoutMs);

it.each([
  ["R4A-1 recovers when helper EXECUTE is revoked after pairing", false],
  ["R4B-1 recovers when the helper ACL guard refuses with EXECUTE still effective", true],
] as const)("%s", (_, guard) => withPrivacyStore(async db => {
  const actor = await privacyActor(db.owner), f = await rootFixture(db.migrator);
  await persistRoot(db.migrator, f);
  await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
  const subject = inputFor(f.clientId), before = await state(db.owner);
  const grantee = "fixture_occurrence_grantee";
  if (guard) await db.owner.query(`CREATE ROLE ${grantee} NOLOGIN`);
  let paired = false, proofError: unknown;
  const mounted = mounts(db, actor, operations(db, undefined, undefined, {
    run: work => transaction(db.runtime, async reader => {
      await rc(reader);
      return work({ query: async (sql, values) => {
        const result = await reader.query(sql, values ? [...values] : undefined).catch((error: unknown) => {
          if (sql.includes("AS proof")) proofError = error;
          throw error;
        });
        if (!paired && sql.includes("AS safe")) {
          expect(result.rows[0]).toMatchObject({ isolation: "read committed", safe: true, carrier_readable: true });
          const readerPid = await pidOf(reader);
          await transaction(db.owner, async owner => {
            expect(await pidOf(owner)).not.toBe(readerPid);
            await owner.query(guard ? `GRANT EXECUTE ON FUNCTION ${occurrenceHelper} TO ${grantee}`
              : `REVOKE EXECUTE ON FUNCTION ${occurrenceHelper} FROM service_role`);
          });
          expect((await reader.query("SELECT has_function_privilege(current_user,$1,'EXECUTE') AS executable", [occurrenceHelper])).rows)
            .toEqual([{ executable: guard }]);
          paired = true;
        }
        return result;
      } });
    }), close: async () => {},
  }));
  let denied: Wire;
  try {
    denied = await mounted.mounted("public", "export", subject);
    expect(paired).toBe(true);
    expect(proofError).toMatchObject({ code: "42501", routine: guard ? "exec_stmt_raise" : "aclcheck_error" });
    expect(await state(db.owner)).toEqual(before);
  } finally {
    await db.owner.query(guard ? `REVOKE EXECUTE ON FUNCTION ${occurrenceHelper} FROM ${grantee}; DROP ROLE ${grantee}`
      : `GRANT EXECUTE ON FUNCTION ${occurrenceHelper} TO service_role`);
  }
  checkProjection(await readExport(mounted, subject), f);
  expectOccurrenceScope(denied, f.clientId, f.subscriptionId, f.cycleKey, f.agreement.operationId, actor.principalId, subject.idempotencyKey, grantee);
}), postgresSetupTimeoutMs);

it("uses the original RLS-bound login for fresh scope and fails closed without supported EXECUTE", () => withPrivacyStore(async db => {
  const actor = await privacyActor(db.owner);
  const f = await rootFixture(db.migrator);
  await persistRoot(db.migrator, f);
  const subject = inputFor(f.clientId), empty = await contact(db.owner);
  await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
  const unlinked = randomUUID();
  await db.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'unlinked@example.invalid')", [unlinked]);
  const principalInput = { subject: { kind: "principal" as const, principalId: unlinked }, idempotencyKey: randomUUID() };
  const linked = await contact(db.owner, unlinked);
  const customerPrincipal = randomUUID();
  await contact(db.owner, customerPrincipal);
  const mounted = mounts(db, actor);
  checkProjection(await readExport(mounted, subject), f);
  await db.owner.query(`CREATE POLICY fixture_hide_link ON public.clients AS RESTRICTIVE FOR SELECT TO service_role
    USING (principal_id IS DISTINCT FROM '${unlinked}'::uuid AND principal_id IS DISTINCT FROM '${customerPrincipal}'::uuid)`);
  for (const operation of ["export", "erase"] as const) {
    expectOccurrenceScope(await mounted.mounted("public", operation, principalInput), unlinked);
    expectOccurrenceScope(await mounted.mounted("public", operation, { ...principalInput, subject: { kind: "principal", principalId: customerPrincipal } }), customerPrincipal);
    const absent = randomUUID();
    expectOccurrenceScope(await mounted.mounted("public", operation, inputFor(absent)), absent);
  }
  await db.owner.query("DROP POLICY fixture_hide_link ON public.clients");
  expect((await readExport(mounted, principalInput)).documents.find(d => d.contributorId === "customer-preferences")?.data)
    .toEqual({ payment: [], delivery: [] });

  await db.owner.query(`CREATE POLICY fixture_hide_occurrence ON public.${occurrence} AS RESTRICTIVE FOR SELECT TO service_role
    USING (client_id <> '${f.clientId}'::uuid)`);
  const parentOnly = await activation(db.migrator);
  const before = await state(db.owner);
  for (const operation of ["export", "erase"] as const) {
    expectOccurrenceScope(await mounted.mounted("public", operation, subject), f.clientId, f.subscriptionId);
  }
  expect(await state(db.owner)).toEqual(before);
  await db.owner.query(`DROP POLICY fixture_hide_occurrence ON public.${occurrence}`);
  await db.owner.query(`CREATE TABLE public.fixture_occurrence_lookup (allowed boolean);
    REVOKE SELECT ON public.fixture_occurrence_lookup FROM service_role;
    CREATE POLICY fixture_check_lookup ON public.${occurrence} AS RESTRICTIVE FOR SELECT TO service_role
    USING (EXISTS (SELECT FROM public.fixture_occurrence_lookup WHERE allowed))`);
  try {
    await expect(db.runtime.query(`SELECT client_id FROM public.${occurrence} WHERE client_id=$1`, [f.clientId]))
      .rejects.toMatchObject({ code: "42501", message: "permission denied for table fixture_occurrence_lookup" });
    for (const operation of ["export", "erase"] as const) {
      expectOccurrenceScope(await mounted.mounted("public", operation, subject), f.clientId, f.subscriptionId);
    }
    expect(await state(db.owner)).toEqual(before);
  } finally {
    await db.owner.query(`DROP POLICY fixture_check_lookup ON public.${occurrence}; DROP TABLE public.fixture_occurrence_lookup`);
  }
  await db.owner.query(`REVOKE SELECT (client_id) ON public.${occurrence} FROM service_role`);
  expectOccurrenceScope(await mounted.mounted("public", "erase", subject), f.clientId, f.subscriptionId);
  await db.owner.query(`GRANT SELECT (client_id) ON public.${occurrence} TO service_role`);
  await db.owner.query(`ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY fixture_hide_parent ON public.subscriptions FOR SELECT TO service_role USING (id <> '${parentOnly.subscriptionId}'::uuid)`);
  expectOccurrenceScope(await mounted.mounted("public", "erase", inputFor(parentOnly.clientId)), parentOnly.clientId, parentOnly.subscriptionId);
  await db.owner.query("DROP POLICY fixture_hide_parent ON public.subscriptions; ALTER TABLE public.subscriptions DISABLE ROW LEVEL SECURITY");

  const { definition } = (await db.owner.query("SELECT pg_get_functiondef($1::regprocedure) AS definition", [occurrenceHelper])).rows[0];
  for (const mutation of ["RAISE EXCEPTION 'fixture unavailable';", "RETURN '{}'::jsonb;"] as const) {
    await db.owner.query(definition.replace(/\nBEGIN\n/u, `\nBEGIN\n  ${mutation}\n`));
    for (const operation of ["export", "erase"] as const) {
      const denied = await mounted.mounted("public", operation, subject);
      if (mutation.startsWith("RAISE")) {
        refusal(denied, unavailableCode);
        expect(denied.body.error?.details?.observed).toBe("Native privacy prerequisites could not be verified.");
      } else expectOccurrenceScope(denied, f.clientId, f.subscriptionId);
    }
    codeAt(await mounted.mounted("public", "erase", inputFor(parentOnly.clientId)), "PRIVACY_ACTIVE_SUBSCRIPTION");
    expect(await state(db.owner)).toEqual(before);
  }
  await db.owner.query(definition);
  await db.owner.query(`REVOKE EXECUTE ON FUNCTION ${occurrenceHelper} FROM service_role`);
  expectOccurrenceScope(await mounted.mounted("public", "erase", empty), empty.idempotencyKey);
  for (const operation of ["export", "erase"] as const) {
    codeAt(await mounted.mounted("public", operation, inputFor(randomUUID())), "PRIVACY_SUBJECT_NOT_FOUND");
  }
  const protectedSubject = { subject: { kind: "principal" as const, principalId: actor.principalId }, idempotencyKey: randomUUID() };
  expectOccurrenceScope(await mounted.mounted("public", "erase", protectedSubject), actor.principalId, protectedSubject.idempotencyKey);
  expect(await state(db.owner)).toEqual(before);
  await db.owner.query(`GRANT EXECUTE ON FUNCTION ${occurrenceHelper} TO service_role`);
  codeAt(await mounted.mounted("public", "erase", protectedSubject), "PRIVACY_PROTECTED_OPERATOR");
  checkProjection(await readExport(mounted, subject), f);
  await db.owner.query("REVOKE EXECUTE ON FUNCTION public.customer_preferences_prepare_erasure() FROM service_role");
  checkProjection(await readExport(mounted, subject), f);
  refusal(await mounted.mounted("public", "erase", subject), unavailableCode);
  await db.owner.query("GRANT EXECUTE ON FUNCTION public.customer_preferences_prepare_erasure() TO service_role");

  await db.owner.query("CREATE ROLE fixture_custom_eraser NOLOGIN");
  await db.owner.query("GRANT USAGE ON SCHEMA public TO fixture_custom_eraser");
  await db.owner.query(`GRANT EXECUTE ON FUNCTION public.customer_preferences_prepare_erasure() TO fixture_custom_eraser`);
  await db.owner.query(`GRANT EXECUTE ON FUNCTION public.identity_privacy_required_contributor_ids(),
      public.customer_preferences_export(uuid) TO fixture_custom_eraser;
    GRANT SELECT ON public.clients, public.subscriptions, public.identity_privacy_erasures, public.platform_human_principals,
      public.client_absorption_policy, public.platform_schema_migrations TO fixture_custom_eraser;
    GRANT SELECT (client_id) ON public.subscription_cycle_occurrences TO fixture_custom_eraser;
    CREATE POLICY fixture_custom_client ON public.clients FOR SELECT TO fixture_custom_eraser USING (true);
    CREATE POLICY fixture_custom_catalogue ON public.client_absorption_policy FOR SELECT TO fixture_custom_eraser USING (true);
    CREATE POLICY fixture_custom_receipt ON public.identity_privacy_erasures FOR SELECT TO fixture_custom_eraser USING (true);`);
  let reachedHelper = false;
  const outside = mounts(db, actor, operations(db, undefined, undefined, {
    run: work => transaction(db.owner, async lane => {
      await rc(lane);
      await lane.query("SET LOCAL ROLE fixture_custom_eraser");
      return work({ query: (sql, values) => {
        if (sql.includes("AS proof")) reachedHelper = true;
        return lane.query(sql, values ? [...values] : undefined);
      } });
    }), close: async () => {},
  }));
  expectOccurrenceScope(await outside.mounted("public", "export", subject), f.clientId, f.subscriptionId);
  expect(reachedHelper).toBe(true);
  await transaction(db.owner, async lane => {
    await lane.query("SET LOCAL ROLE fixture_custom_eraser");
    expect((await lane.query("SELECT public.customer_preferences_prepare_erasure() AS prepared")).rows).toEqual([{ prepared: true }]);
    await expect(lane.query("SELECT public.subscriptions__read_renewal_occurrences_for_privacy($1,NULL)", [f.clientId]))
      .rejects.toMatchObject({ code: "42501" });
  }, "ROLLBACK");
  await transaction(db.owner, async lane => {
    await lane.query(`GRANT EXECUTE ON FUNCTION ${occurrenceHelper} TO fixture_custom_eraser; SET LOCAL ROLE fixture_custom_eraser`);
    await expect(lane.query("SELECT public.subscriptions__read_renewal_occurrences_for_privacy($1,NULL)", [f.clientId]))
      .rejects.toMatchObject({ code: "42501" });
  }, "ROLLBACK");

  // The supported login keeps its service_role membership, with export removed in this disposable store.
  await db.owner.query("REVOKE EXECUTE ON FUNCTION public.customer_preferences_export(uuid) FROM service_role");
  expect((await db.runtime.query(`SELECT row_security_active('public.clients') AS rls,
    row_security_active('public.subscription_cycle_occurrences') AS carrier_rls,
    has_function_privilege(current_user,'public.customer_preferences_export(uuid)','EXECUTE') AS exports,
    has_function_privilege(current_user,$1,'EXECUTE') AS helper`, [occurrenceHelper])).rows)
    .toEqual([{ rls: true, carrier_rls: true, exports: false, helper: true }]);
  await receiptRetention(db.owner, await eraseThrough(mounted, "public", empty), []);
  await receiptRetention(db.owner, await eraseThrough(mounted, "public", subject));
  await receiptRetention(db.owner, await eraseThrough(mounted, "public", linked), []);
}), postgresSetupTimeoutMs);

it("isolates direct helper reads from the mounted operation on another subject", () => withPrivacyStore(async db => {
  const actor = await privacyActor(db.owner);
  const b = await rootFixture(db.migrator);
  const unlinked = randomUUID();
  await db.owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'unlinked@example.invalid')", [unlinked]);
  const coordinates = [[b.clientId, null], [null, unlinked]];
  const read = (lane: PgQueryExecutor | Pool, pair: (string | null)[]) =>
    lane.query("SELECT public.subscriptions__read_renewal_occurrences_for_privacy($1,$2) AS evidence", pair).then(r => r.rows[0].evidence);
  await transaction(db.runtime, async lane => {
    await lane.query("SET LOCAL row_security = on");
    expect(await read(lane, coordinates[0]!)).toMatchObject({ parentCount: "1" });
    expect((await lane.query("SHOW row_security")).rows).toEqual([{ row_security: "on" }]);
    const bytes = (principal: string) => lane.query(
      "SELECT convert_to(public.subscriptions__read_renewal_occurrences_for_privacy(NULL,$1)::text,'UTF8') AS bytes", [principal],
    ).then(r => r.rows[0].bytes);
    expect(await bytes(randomUUID())).toEqual(await bytes(unlinked));
    expect((await lane.query("SHOW row_security")).rows).toEqual([{ row_security: "on" }]);
  });
  const expected = await Promise.all(coordinates.map(pair => read(db.runtime, pair)));
  expect(expected).toEqual([{ occurrences: [expect.objectContaining({ subscriptionId: b.subscriptionId, cycleKey: b.cycleKey })], hasReceipt: false, parentCount: "1" },
    { occurrences: [], hasReceipt: false, parentCount: "0" }]);
  const a = await rootFixture(db.migrator);
  const request = inputFor(a.clientId);
  const observations: unknown[] = [];
  const inspect = async (lane: PgQueryExecutor) => {
    observations.push([await read(lane, coordinates[0]!), await read(lane, coordinates[1]!)]);
  };
  const store = runtime.createPostgresPrivacyStore(), save = store.saveReceipt.bind(store), resolve = store.resolve.bind(store);
  store.resolve = async (...args) => {
    const subject = await resolve(...args);
    if (!args[2] && subject?.contactId === a.clientId) await inspect(args[0]);
    return subject;
  };
  store.saveReceipt = async (...args) => { await save(...args); await inspect(args[0]); };
  const mounted = mounts(db, actor, operations(db, undefined, inspect, unit(db.runtime), store));
  checkProjection(await readExport(mounted, request), a);
  expect(observations).toEqual([expected, expected]);
  await verifyCancellation(db.owner, a, await cancelOccurrence(db.migrator, a, actor.principalId));
  await receiptRetention(db.owner, await eraseThrough(mounted, "public", request));
  expect(observations).toEqual([expected, expected, expected, expected]);
  const unlinkedReport = await readExport(mounted, { subject: { kind: "principal", principalId: unlinked }, idempotencyKey: randomUUID() });
  expect(unlinkedReport.documents.find(d => d.contributorId === "customer-preferences")?.data).toEqual([]);
}), postgresSetupTimeoutMs);

it("serializes each installed destination path with owner calls and both erasure orders", () => withPrivacyStore(async db => {
  const actor = await privacyActor(db.owner);
  async function fixture() {
    const f = await rootFixture(db.migrator);
    const principalRef = randomUUID();
    await db.owner.query("UPDATE public.clients SET principal_id=$2 WHERE id=$1", [f.clientId, principalRef]);
    return { f, ctx: { clientId: f.clientId, scopeRef: f.subscriptionId, owner: {
      installationRef: "fixture-installation", principalKind: "customer", principalRef, customerOrSessionRef: f.clientId,
    } } };
  }
  for (const recheck of [false, true]) {
    const { f, ctx } = await fixture();
    const destination = (lane: Db, input = ctx) => recheck
      ? call(lane, "commerce_recheck_destination_v2", [input, "subscription", input.scopeRef, null, null, null])
      : call(lane, "commerce_read_destination_v2", [input, "subscription", input.scopeRef, null]);
    for (const claim of [false, true]) {
      const reader = await db.runtime.connect(), owner = await db.migrator.connect(), guard = await db.owner.connect();
      try {
        await reader.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await owner.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await guard.query("BEGIN");
        await guard.query("SELECT id FROM public.clients WHERE id=$1 FOR UPDATE", [f.clientId]);
        const readerPid = await pidOf(reader), ownerPid = await pidOf(owner), guardPid = await pidOf(guard);
        const reading = destination(reader).catch((error: unknown) => error);
        await waitForBlock(db.owner, readerPid, guardPid);
        const writing = (claim ? selectRoot(owner, f) : allocate(owner, f, "v3", { ...defaultRule, leadSeconds: 0 })).catch((error: unknown) => error);
        await expect.poll(async () => (await db.owner.query("SELECT cardinality(pg_blocking_pids($1))>0 AS blocked", [ownerPid])).rows[0].blocked).toBe(true);
        await guard.query("COMMIT");
        expect(await reading).toMatchObject({ code: "destination_v2_selection_required" });
        await waitForBlock(db.owner, ownerPid, readerPid);
        // The owner must hold a compatible contact share and be waiting on the parent.
        expect((await db.owner.query(`SELECT relation::regclass::text AS relation FROM pg_locks
          WHERE pid=$1 AND locktype='tuple'`, [ownerPid])).rows).toEqual([{ relation: "subscriptions" }]);
        await reader.query("COMMIT");
        expect(await writing).toMatchObject({ outcome: claim ? "created" : "existing" });
        await owner.query("COMMIT");
      } finally {
        for (const lane of [guard, reader, owner]) { await lane.query("ROLLBACK"); lane.release(); }
      }
    }

    await verifyCancellation(db.owner, f, await cancelOccurrence(db.migrator, f, actor.principalId));
    const declared = barrier();
    let waiter = 0, pending!: Promise<Wire>;
    const waitingErase = mounts(db, actor, operations(db, undefined, async executor => {
      waiter = await pidOf(executor); declared.resolve();
    }));
    try {
      await transaction(db.runtime, async lane => {
        await rc(lane);
        expect(await destination(lane)).toMatchObject({ code: "destination_v2_selection_required" });
        pending = waitingErase.mounted("public", "erase", inputFor(f.clientId));
        await holdReached(declared, pending);
        await waitForBlock(db.owner, waiter, await pidOf(lane));
      });
    } finally { await pending; }
    expect((await pending).status).toBe(200);
    await receiptRetention(db.owner, (await pending).body.data!);

    const next = await fixture();
    await persistRoot(db.migrator, next.f);
    await verifyCancellation(db.owner, next.f, await cancelOccurrence(db.migrator, next.f, actor.principalId));
    const reached = barrier(), release = barrier(), store = runtime.createPostgresPrivacyStore();
    const save = store.saveReceipt.bind(store);
    let eraser = 0;
    store.saveReceipt = async (...parameters) => {
      eraser = await pidOf(parameters[0]); reached.resolve(); await release.promise;
      return save(...parameters);
    };
    const mounted = mounts(db, actor, operations(db, undefined, undefined, unit(db.runtime), store));
    const request = mounted.mounted("public", "erase", inputFor(next.f.clientId));
    try {
      await holdReached(reached, request);
      await transaction(db.runtime, async lane => {
        await rc(lane);
        const waiting = await pidOf(lane);
        const reading = destination(lane, next.ctx).catch((error: unknown) => error);
        try { await waitForBlock(db.owner, waiting, eraser); }
        finally { release.resolve(); }
        expect(await reading).toMatchObject({ code: "destination_evidence_unavailable" });
      });
    } finally { release.resolve(); await request; }
    await receiptRetention(db.owner, (await request).body.data!);
  }
}), postgresSetupTimeoutMs);
