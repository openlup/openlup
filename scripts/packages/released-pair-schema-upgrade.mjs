/** Standalone released-pair schema upgrade runner using the target application's own dependencies. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const childPath = fileURLToPath(new URL("./released-pair-schema-upgrade-child.mjs", import.meta.url));
const executor = (db) => ({ query: (sql, values) => db.query(sql, values) });

async function waitUntil(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`released schema upgrade did not reach ${label}`);
}

async function killed(child) {
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.kill("SIGKILL");
  assert.deepEqual(await exit, { code: null, signal: "SIGKILL" });
}

function startReleasedPairChild(database, marker, installation, runnerPath, appRoot) {
  const child = spawn(process.execPath, [childPath, "inside", marker],
    { env: { TMPDIR: dirname(marker) }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(JSON.stringify({ database, installation, runnerPath, appRoot }));
  let output = "";
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });
  return { child, output: () => output };
}

/**
 * Assert that a cycle schedule does not move earlier or stack cycles/deliveries.
 * @param {{ nextCycleAt: string, cycles: number, deliveries: number }} before
 * @param {{ nextCycleAt: string, cycles: number, deliveries: number }} after
 */
export function assertSubscriptionMonotonic(before, after) {
  assert.ok(Date.parse(after.nextCycleAt) >= Date.parse(before.nextCycleAt), "subscription_monotonic_clamp: cycle moved earlier");
  assert.equal(after.cycles, before.cycles, "subscription_monotonic_clamp: cycles stacked");
  assert.equal(after.deliveries, before.deliveries, "subscription_monotonic_clamp: deliveries stacked");
}

async function paidOrder(pool, order, client, cycle) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "INSERT INTO public.commerce_orders(id,client_id,subscription_cycle_id,status,currency_code,total_amount_minor) VALUES($1,$2,$3,'paid','XXX',900)",
      [order, client, cycle],
    );
    await db.query(
      "INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,1,900,900)",
      [order],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

async function seedReleasedFixture(pool) {
  const subscription = randomUUID(), cycle = randomUUID(), order = randomUUID();
  const client = randomUUID(), shipment = randomUUID(), operation = randomUUID(), token = randomUUID();
  await pool.query("INSERT INTO public.clients(id,email) VALUES($1,$2)", [client, `${client}@example.invalid`]);
  await pool.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2026-08-29T12:00:00Z')", [subscription, client]);
  await pool.query(
    `INSERT INTO public.subscription_renewal_operations(id,subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,terminal_outcome,terminal_at)
     VALUES($1,$2,'2026-08-01T12:00:00Z',1,$3,$4,'{}','succeeded',$5,'fixture',now(),now()+interval '1 hour','succeeded',now())`,
    [operation, subscription, `subscription:${subscription}:cycle:2026-08-01T12:00:00.000Z`, "a".repeat(64), token],
  );
  await pool.query(
    "INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint) VALUES($1,$2,'2026-08-01T12:00:00Z','paid',$3,$4)",
    [cycle, subscription, operation, "a".repeat(64)],
  );
  await paidOrder(pool, order, client, cycle);
  await pool.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('fixture-port','3pl',true) ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO public.fulfillment_shipments(id,order_id,port_key,provider_type,create_idempotency_key) VALUES($1,$2,'fixture-port','3pl',$3)", [shipment, order, `create-${shipment}`]);
  return { client, subscription, cycle, order, shipment, operation, token };
}

async function openAlignmentCase(pool, fixtureRow, mode = "auto_align") {
  await pool.query("SELECT public.subscription_delivery_alignment_set_mode($1)", [mode]);
  await pool.query(
    "INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key) VALUES($1,'fulfillment_exception','active',$2)",
    [fixtureRow.order, `exception-${fixtureRow.order}`],
  );
  return (await pool.query("SELECT * FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1 ORDER BY created_at,id", [fixtureRow.order])).rows[0];
}

/** Load `pg` strictly from the verified target application's node_modules. */
export function loadApplicationPg(applicationRoot) {
  const root = realpathSync(applicationRoot);
  const require = createRequire(join(root, "package.json"));
  const resolved = realpathSync(require.resolve("pg"));
  assert.ok(resolved.startsWith(join(root, "node_modules") + sep), "released_pair_export_outside_application");
  return require(resolved);
}

async function releasedApplication(input) {
  const root = realpathSync(input.application), identity = input.identity;
  for (let parent = dirname(root); ; parent = dirname(parent)) {
    assert.ok(!existsSync(join(parent, "node_modules")), "released_pair_ancestor_dependencies");
    if (parent === dirname(parent)) break;
  }
  const json = (path) => JSON.parse(readFileSync(path, "utf8"));
  assert.match(identity.tagCommit, /^[a-f0-9]{40}$/u);
  assert.deepEqual(json(join(root, ".starter-origin.json")), identity.extraction, "released_pair_extraction_mismatch");
  assert.equal(identity.extraction.sourceRevision, identity.tagCommit);
  assert.equal(sha256(readFileSync(join(root, "package-lock.json"))), identity.extraction.lockfileSha256, "released_pair_lock_mismatch");
  const require = createRequire(join(root, "package.json"));
  const resolveExport = (name) => {
    const path = realpathSync(require.resolve(name));
    assert.ok(path.startsWith(join(root, "node_modules") + sep), "released_pair_export_outside_application");
    return path;
  };
  assert.deepEqual(identity.packages.map((p) => p.name).sort(), ["@openlup/core", "@openlup/outbox", "@openlup/platform"]);
  for (const pkg of identity.packages) {
    assert.equal(pkg.version, identity.setVersion);
    assert.partialDeepStrictEqual(json(resolveExport(pkg.name + "/package.json")), { name: pkg.name, version: identity.setVersion });
    assert.equal(json(join(root, "package-lock.json")).packages["node_modules/" + pkg.name].integrity, pkg.integrity);
  }
  const runnerPath = resolveExport("@openlup/platform/migrations");
  const load = (name) => import(pathToFileURL(resolveExport(name)).href);
  const catalog = json(join(dirname(resolveExport("@openlup/platform/package.json")), "sql/manifest.json")).catalog.qualified;
  return {
    root,
    runnerPath,
    units: [catalog.baseline, ...catalog.forward],
    migrations: await load("@openlup/platform/migrations"),
    payments: await load("@openlup/platform/payments"),
    fulfillment: await load("@openlup/platform/fulfillment"),
    jobLedger: await load("@openlup/platform/job-ledger"),
    outbox: await load("@openlup/outbox/postgres"),
    readiness: await load("@openlup/core/readiness"),
  };
}

/**
 * Prove schema compatibility and rollback across two released or candidate starter installations.
 * @param {{ mode: "released-pair", from: { application: string, identity: any }, to: { application: string, identity: any }, database: any }} input
 */
export async function runReleasedPair(input) {
  assert.ok(input.from?.application && input.from.identity && input.to?.application && input.to.identity, "released_pair_requires_both_applications_and_identities");
  const from = await releasedApplication(input.from), to = await releasedApplication(input.to);
  assert.notEqual(from.root, to.root, "released_pair_requires_distinct_applications");
  assert.notEqual(input.from.identity.setVersion, input.to.identity.setVersion);
  assert.deepEqual(to.units.slice(0, from.units.length), from.units, "released_pair_catalogue_not_exact_prefix");
  assert.ok(input.database?.connectionString, "released_pair_database_required");
  const { Pool } = loadApplicationPg(to.root);
  const admin = new Pool(input.database), root = mkdtempSync(join(tmpdir(), "released-schema-pair-"));
  const installation = {
    generation: "qualified-v2",
    roleMode: "installer-managed",
    bootstrapLogin: new URL(input.database.connectionString).username,
    migrationLogin: `schema_install_${process.pid}`,
    runtimeLogin: `schema_runtime_${process.pid}`,
    restoreLogin: `schema_restore_${process.pid}`,
  };
  const roles = [installation.migrationLogin, installation.runtimeLogin, installation.restoreLogin];
  const password = randomBytes(32).toString("hex"), url = new URL(input.database.connectionString);
  url.username = installation.migrationLogin; url.password = password;
  const database = { ...input.database, connectionString: url.toString(), options: from.migrations.qualifiedPostgresStartupOptions(installation) };
  const pool = new Pool(database);
  pool.on("error", () => {});
  let child;
  const runner = (app) => app.migrations.createPlatformPostgresMigrationRunner(database, { installation, poolFactory: () => pool });
  const ledger = async () => (await pool.query("SELECT catalog_path,sha256,position FROM public.platform_schema_migrations ORDER BY position")).rows;
  const expected = to.units.map((unit, position) => ({ catalog_path: unit.file, sha256: unit.sha256, position }));
  try {
    for (const [i, role] of roles.entries()) {
      await admin.query(`CREATE ROLE ${role} LOGIN ${i === 0 ? `INHERIT SUPERUSER PASSWORD '${password}'` : "NOINHERIT NOSUPERUSER"} NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    }
    await admin.query((await admin.query("SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), $1::text) AS sql", [installation.migrationLogin])).rows[0].sql);
    assert.deepEqual((await runner(from).apply()).applied, from.units.map((unit) => unit.file));
    const retained = await seedReleasedFixture(pool), earlier = await seedReleasedFixture(pool);
    const options = { dunningTemplateSlug: "payment_failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "payment_recovered" };
    const payments = (app) => app.payments.createPostgresPaymentTruthPort(executor(pool), options);
    const paymentInput = async () => {
      const order = randomUUID(), intent = randomUUID();
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor) VALUES($1,$2,'XXX',900)", [order, retained.client]);
        await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,1,900,900)", [order]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
      await pool.query(
        "INSERT INTO public.commerce_settlement_intents(id,order_id,channel_key,amount_minor,currency_code,open_idempotency_key) VALUES($1,$2,'fixture',900,'XXX',$3)",
        [intent, order, `open-${intent}`],
      );
      return {
        sourceEventId: `pair:${intent}`,
        idempotencyKey: `pair-${intent}`,
        settlementIntentId: intent,
        outcome: "captured",
        amountMinor: 900,
        currency: "XXX",
        occurredAt: "2026-08-12T12:00:00Z",
        failure: null,
        evidence: {
          sourceKind: "accepted_event",
          sourceReference: `pair:${intent}`,
          observedStatus: "captured",
          observedAt: "2026-08-12T12:00:00Z",
          payloadFingerprint: "a".repeat(64),
        },
      };
    };
    const initialInput = await paymentInput(), initial = await payments(from).ingestEvent(initialInput);
    assert.partialDeepStrictEqual(initial.event, { state: "settled", replayed: false });
    const snapshot = async (subscription) => {
      const row = (await pool.query(`SELECT next_cycle_at,
        (SELECT count(*)::int FROM public.subscription_cycles WHERE subscription_id=s.id) AS cycles,
        (SELECT count(*)::int FROM public.fulfillment_shipments f JOIN public.commerce_orders o ON o.id=f.order_id
          JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id WHERE c.subscription_id=s.id) AS deliveries
        FROM public.subscriptions s WHERE id=$1`, [subscription])).rows[0];
      return { nextCycleAt: row.next_cycle_at.toISOString(), cycles: row.cycles, deliveries: row.deliveries };
    };
    const baseline = await Promise.all([retained, earlier].map((f) => snapshot(f.subscription)));
    const observed = [...baseline];
    const invariant = async () => {
      for (const [i, f] of [retained, earlier].entries()) {
        const current = await snapshot(f.subscription);
        assertSubscriptionMonotonic(observed[i], current);
        observed[i] = current;
      }
    };
    const readiness = async () => {
      const tail = to.units.at(-1).file, version = (await ledger()).at(-1)?.catalog_path ?? null;
      return to.readiness.checkReadiness({
        candidate: {
          artifact: input.to.identity.tagCommit,
          configuration: "released-pair",
          environment: "qualification",
          database: "released-pair",
          schema: tail,
        },
        inventoryComplete: true,
        loadedPackages: [{ name: "@openlup/core", version: input.to.identity.setVersion, kind: "kernel" }],
        contributions: [{
          manifest: {
            name: "@openlup/core",
            version: input.to.identity.setVersion,
            kind: "kernel",
            emits: [],
            handles: [],
            schedules: [],
            routes: [],
            requiredPorts: [],
            env: [],
            requiredSchema: { version: tail, migration: tail, objects: [{ kind: "table", name: "public.platform_schema_migrations" }] },
          },
          handlers: [],
          schedules: [],
          routes: [],
        }],
        vocabulary: [],
        exemptions: [],
        bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
        schemaProbe: to.readiness.createSchemaProbe(executor(pool), async () => ({ database: "released-pair", version })),
      });
    };
    const pending = to.units.slice(from.units.length), interruption = pending.length > 0;
    if (pending.length) {
      const marker = join(root, "inside-marker");
      const running = startReleasedPairChild(database, marker, installation, to.runnerPath, to.root);
      child = running.child;
      await waitUntil(() => existsSync(marker), "released forward SQL before ledger insert");
      await killed(child);
      child = undefined;
      assert.equal(running.output(), "");
      assert.deepEqual(await ledger(), expected.slice(0, from.units.length));
      const report = await readiness();
      assert.partialDeepStrictEqual(report, { state: "unsatisfied" });
      assert.ok(report.issues.some((issue) => issue.code === "OPENLUP_E_SCHEMA_BEHIND" && issue.observation === "version_mismatch"));
      await invariant();
    }
    assert.deepEqual((await runner(to).apply()).applied, pending.map((unit) => unit.file));
    assert.deepEqual(await ledger(), expected);
    assert.equal((await readiness()).state, "ready");
    assert.deepEqual(await runner(to).apply(), { applied: [] });
    await invariant();
    for (const f of [retained, earlier]) await openAlignmentCase(pool, f);
    await pool.query(
      "INSERT INTO public.platform_job_controls (job_name, enabled, active_driver) VALUES ('released_pair_compat', true, 'worker') ON CONFLICT (job_name) DO NOTHING",
    );
    for (const [phase, app] of [to, from, to].entries()) {
      const port = payments(app), fresh = await paymentInput();
      assert.partialDeepStrictEqual(await port.readEvent(initial.event.id), { event: { id: initial.event.id, state: "settled" } });
      assert.partialDeepStrictEqual(await port.ingestEvent(initialInput), { event: { id: initial.event.id, replayed: true } });
      const accepted = await port.ingestEvent(fresh);
      assert.partialDeepStrictEqual(accepted.event, { state: "settled", replayed: false });
      assert.partialDeepStrictEqual(await port.ingestEvent(fresh), { event: { id: accepted.event.id, replayed: true } });
      for (const [i, f] of [retained, earlier].entries()) {
        const arrival = app.fulfillment.createPostgresDeliveryAlignmentPort(executor(pool));
        const event = {
          requestKey: `arrival-${phase}-${f.shipment}`,
          parcelRef: f.shipment,
          deliveredAt: i === 0 ? "2026-09-04T12:00:00Z" : "2026-07-01T12:00:00Z",
          evidenceRef: `evidence:${f.shipment}`,
        };
        assert.partialDeepStrictEqual(await arrival.recordArrival(event), { disposition: "aligned", replayed: false });
        const after = await snapshot(f.subscription);
        assert.equal(after.nextCycleAt, i === 0 ? "2026-10-02T12:00:00.000Z" : baseline[i].nextCycleAt, "subscription_monotonic_clamp: unexpected extension");
        assert.partialDeepStrictEqual(await arrival.recordArrival(event), { replayed: true });
        assert.partialDeepStrictEqual(await arrival.recordArrival({ ...event, requestKey: `arrival-0-${f.shipment}` }), { replayed: true });
        assert.deepEqual(await snapshot(f.subscription), after, "subscription_monotonic_clamp: replay stacked extension");
      }
      const outboxStore = app.outbox.createPostgresOutboxStore(executor(pool));
      const outboxEventType = "released_pair.compat";
      const outboxAggregateId = randomUUID();
      const outboxIdempotencyKey = `released-pair-${phase}-${outboxAggregateId}`;
      await pool.query(
        "INSERT INTO public.outbox_events (aggregate_type, aggregate_id, event_type, idempotency_key, payload) VALUES ('released_pair', $1, $2, $3, $4::jsonb)",
        [outboxAggregateId, outboxEventType, outboxIdempotencyKey, JSON.stringify({ phase })],
      );
      assert.equal(await outboxStore.hasPendingEventType(outboxEventType), true);
      const claimedBatch = await outboxStore.claimBatch({
        eventTypes: [outboxEventType],
        knownEventTypes: [outboxEventType],
        batchSize: 10,
        visibilitySeconds: 300,
        maxAttempts: 5,
      });
      const claimedEvent = claimedBatch.find((row) => row.idempotency_key === outboxIdempotencyKey);
      assert.ok(claimedEvent, "released_pair_outbox_claim_missing");
      const claimToken = claimedEvent.metadata?.claimToken;
      assert.equal(typeof claimToken, "string", "released_pair_outbox_claim_token_missing");
      assert.deepEqual(
        await outboxStore.markProcessed({ eventId: claimedEvent.id, claimToken, metadata: { phase } }),
        { applied: true },
      );
      assert.equal(await outboxStore.hasPendingEventType(outboxEventType), false);

      const jobLedger = app.jobLedger.createPostgresPlatformJobRunLedger(executor(pool), {
        releaseCorrelation: () => ({ phase: String(phase) }),
        defaultFailureReason: "released_pair_failed",
      });
      const invocation = { triggerKind: "worker", invocationSource: "released-pair-qualification" };
      const jobClaim = await jobLedger.claimJobRun("released_pair_compat", invocation, 60);
      assert.equal(jobClaim.acquired, true, "released_pair_job_claim_failed");
      assert.equal(typeof jobClaim.runId, "string", "released_pair_job_run_id_missing");
      const jobFinished = await jobLedger.finishJobRun(
        "released_pair_compat",
        jobClaim.runId,
        invocation,
        "success",
        { checked: 1, updated: 1, failures: 0, skipped: 0 },
        { compatPhase: phase },
      );
      assert.equal(jobFinished, true, "released_pair_job_finish_failed");
      const backstop = await jobLedger.readJobBackstopState("released_pair_compat");
      assert.equal(backstop?.lastStatus, "success");
      assert.ok(backstop?.lastSuccessAt, "released_pair_job_backstop_timestamp_missing");
      const latestMetadata = await jobLedger.readLatestTerminalRunMetadata("released_pair_compat");
      assert.equal(latestMetadata?.compatPhase, phase);

      assert.equal((await readiness()).state, "ready");
      await invariant();
      assert.deepEqual(await ledger(), expected);
      assert.deepEqual((await runner(to).status()).pending, []);
    }
    return {
      result: "PASS",
      profile: installation.generation,
      postgresMajor: Math.floor(Number((await pool.query("SHOW server_version_num")).rows[0].server_version_num) / 10000),
      from: input.from.identity,
      to: input.to.identity,
      catalogueSha256: { from: sha256(JSON.stringify(from.units)), to: sha256(JSON.stringify(to.units)) },
      operations: [
        "payments.readEvent",
        "payments.ingestEvent",
        "fulfillment.recordArrival",
        "outbox.claimAndProcess",
        "jobLedger.claimFinishReadback",
        "readiness.checkReadiness",
      ],
      codeSequence: ["target", "predecessor", "target"],
      forwardUnits: pending.length,
      insideUnitInterruption: interruption ? true : "not-applicable: no forward migrations in this pair",
      incompleteRefusal: interruption ? "OPENLUP_E_SCHEMA_BEHIND/version_mismatch" : null,
      resume: interruption,
      replayApplied: 0,
      compatibleCodeRollback: true,
      subscriptionInvariant: "subscription_monotonic_clamp",
      historicalBackfill: "0.23-prefix invoicing witness; separate historical proof, not executed here",
      adjacentBackfill: "PARTIAL",
      contraction: "PARTIAL: no released old-only retirement",
    };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) await killed(child);
    await pool.end().catch(() => {});
    try {
      await admin.query((await admin.query("SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), current_user) AS sql")).rows[0].sql);
      for (const role of roles) {
        if ((await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) {
          await admin.query(`DROP OWNED BY ${role} CASCADE`);
          await admin.query(`DROP ROLE ${role}`);
        }
      }
    } finally {
      await admin.end();
    }
    rmSync(root, { recursive: true, force: true });
  }
}
