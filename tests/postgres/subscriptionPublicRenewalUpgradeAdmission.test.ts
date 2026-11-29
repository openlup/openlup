import { randomUUID } from "node:crypto";
import { postgresSetupTimeoutMs } from "../helpers/postgresContainer.js";
import { beforeEach, expect, it, vi } from "vitest";
import {
  api,
  purchase,
  admin,
  at,
  days,
  deps,
  facts,
  later,
  now,
  retire,
  requireIsolatedRenewalContainer,
  rpc,
  stock,
  transaction,
} from "./subscriptionPublicRenewalFixture.js";
import type { RenewalReadback } from "@openlup/platform/subscriptions/contracts";
import {
  binding,
  resizeForRenewal,
  webhookProvider,
  signal,
  bindRenewalDestination,
  claimWire,
  parcel,
  rawClaim,
  rawPrepare,
  renewalTemplateForward,
  type UpgradeTarget,
  withTemplateUpgrade,
  upgradeTransaction,
  upgradeRenewal,
  reserveIncumbent,
  runPreForwardRenewal,
  frozenOperation,
  readRenewalUpgradeReport,
  renewalUpgradeReport,
  repairAlignment,
  reportGap,
  alignmentState,
  recordArrival,
  refuseUnprepared,
  reportRow,
  waitForSubscriptionLock,
  attachRenewalGeneration,
  selectRenewalGeneration,
  prepareWebhookRenewal,
} from "./subscriptionPublicRenewalCases.js";

requireIsolatedRenewalContainer();

beforeEach(async () => {
  await retire();
  await admin.query("SELECT public.subscription_delivery_alignment_set_mode('off')");
  await stock(1000);
});

const captureBarrierKey = 846832107;

async function withCaptureBarrier(target: UpgradeTarget, work: (gate: {
  start: () => ReturnType<UpgradeTarget["applyForward"]>;
  wait: (otherBlocker?: number) => Promise<{ pid: number; blocker: number }>;
  release: () => Promise<void>;
  captureError: () => unknown;
}) => Promise<void>) {
  const { owner, applyForward } = target, latch = await owner.connect();
  let forward: ReturnType<typeof applyForward> | undefined, error: unknown;
  let held = true;
  const { rows: [{ pid }] } = await latch.query("SELECT pg_backend_pid() AS pid, pg_advisory_lock($1::bigint)", [captureBarrierKey]);
  const release = async () => {
    if (held) {
      held = false;
      await latch.query("SELECT pg_advisory_unlock($1::bigint)", [captureBarrierKey]);
    }
  };
  try {
    await work({
      start: () => {
        forward = applyForward({ key: captureBarrierKey, onError: failure => { error = failure; } });
        void forward.catch(() => {});
        return forward;
      },
      wait: async otherBlocker => {
        let waiter: { pid: number; blocker: number; read_only: boolean } | undefined;
        await expect.poll(async () => {
          const { rows } = await owner.query(`SELECT a.pid, b.blocker, NOT EXISTS (
            SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.granted
              AND l.relation = 'public.subscription_renewal_operations'::regclass AND l.mode <> 'AccessShareLock'
          ) AS read_only
          FROM pg_stat_activity a CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) b(blocker)
          WHERE a.datname = current_database() AND b.blocker = ANY($1::int[])
            AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.granted
              AND l.relation = 'public.subscription_renewal_operations'::regclass AND l.mode = 'AccessShareLock')`,
          [[pid, ...(otherBlocker === undefined ? [] : [otherBlocker])]]);
          waiter = rows[0];
          return rows;
        }, { timeout: 20_000 }).toEqual([{ pid: expect.any(Number), blocker: expect.any(Number), read_only: expect.any(Boolean) }]);
        expect(waiter?.read_only).toBe(true);
        return waiter!;
      },
      release,
      captureError: () => error,
    });
  } finally {
    await release();
    await forward?.catch(() => {});
    latch.release();
  }
}

it.each(["drain", "omit drain", "keep closed", "reopen"])("fences claim admission through the cohort capture (%s)", async arm => {
  await withTemplateUpgrade(target => withCaptureBarrier(target, async gate => {
    const { owner, db } = target;
    const stale = await upgradeRenewal(target);
    const writer = await db.connect();
    const startedBefore = arm === "drain" || arm === "omit drain";
    let claim: RenewalReadback | undefined;
    const admit = async () => {
      await writer.query("BEGIN");
      expect((await writer.query(`SELECT catalog_acceptance FROM public.subscription_renewal_terms WHERE subscription_id=$1`,
        [stale.f.subscriptionId])).rows).toEqual([{ catalog_acceptance: null }]);
      claim = JSON.parse((await writer.query(rawClaim, claimWire(stale.d, stale.snapshot))).rows[0].result);
      expect(claim).toMatchObject({ acquired: true });
    };
    try {
      if (startedBefore) await admit();
      if (arm === "drain") await writer.query("COMMIT");
      const forward = gate.start();
      await gate.wait();
      if (arm === "reopen") await admit();
      if (arm === "omit drain" || arm === "reopen") await writer.query("COMMIT");
      await gate.release();
      expect((await forward).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      const cohort = (await owner.query(`SELECT c.renewal_operation_id
        FROM public.subscription_renewal_upgrade_cohort c JOIN public.subscription_renewal_operations o ON o.id=c.renewal_operation_id
        WHERE o.subscription_id=$1`, [stale.f.subscriptionId])).rows;
      expect(cohort).toEqual(arm === "drain" ? [{ renewal_operation_id: claim!.operationId }] : []);
      if (arm === "drain") {
        expect(await renewalUpgradeReport(owner)).toEqual([reportRow(claim!.operationId, ["first_charge"])]);
        await refuseUnprepared(stale, claim!);
      }
      expect(await readRenewalUpgradeReport(owner)).toEqual({ operations: [], alignment: [] });
      const tick = binding(stale.d, () => later, upgradeTransaction(db), db);
      await tick.services.run();
      await tick.services.run();
      expect(stale.d.execute.mock.calls.map(([charge]) => charge.amountMinor))
        .toEqual(arm === "keep closed" ? [300] : arm === "drain" ? [] : [200]);
      if (arm === "omit drain" || arm === "reopen") {
        expect((await stale.d.input.store.readRenewal(claim!.identityKey))?.operationId).toBe(claim!.operationId);
      }
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  }));
}, postgresSetupTimeoutMs);


it("keeps v3 schedule and delivery ownership out of the check and scoped repair", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner, applyForward } = target;
    const selected = await upgradeRenewal(target), unselected = await upgradeRenewal(target), legacy = await upgradeRenewal(target);
    const op = await selected.claim();
    await reserveIncumbent(selected.d, op);
    const tag = (id: string) => owner.query(`UPDATE public.subscription_renewal_operations
      SET cycle_snapshot=jsonb_set(cycle_snapshot,'{contractVersion}',to_jsonb('platform.subscription.renewal.v3'::text)) WHERE id=$1`, [id]);
    await tag(op.operationId);
    const observedDue = days(now, 3), deliveredAt = days(observedDue, 1);
    async function gap({ f, d }: typeof selected) {
      const shipment = await parcel(f.orderId, db);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [f.subscriptionId, observedDue]);
      await recordArrival(shipment, deliveredAt, db);
      return { ...f, shipment, key: randomUUID(), anchor: d.due.scheduledAt };
    }
    const [booked, assigning, control] = await Promise.all([gap(selected), gap(unselected), gap(legacy)]);
    for (const subject of [booked, assigning]) {
      await owner.query(`INSERT INTO public.subscription_cycle_occurrences
        (cycle_key,subscription_id,client_id,original_anchor_at,effective_due_at,cadence_seconds,rail,lifecycle,is_current)
        VALUES($1,$2,$3,$4,$5,2419200,'v3','active',true)`,
      [subject.key, subject.subscriptionId, subject.clientId, subject.anchor, days(observedDue, 1)]);
    }
    await attachRenewalGeneration(owner, booked.key, op.operationId);
    await selectRenewalGeneration(owner, booked.key, op.operationId);
    await applyForward();
    await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], owner);
    const report = () => readRenewalUpgradeReport(owner);
    const unchanged = async (id: string) => {
      const before = await alignmentState(owner, id);
      await repairAlignment(owner, id);
      expect(await alignmentState(owner, id)).toEqual(before);
    };
    const legacyGap = [reportGap(control.subscriptionId, control.shipment)];
    expect(await report()).toEqual({ operations: [], alignment: legacyGap });
    await unchanged(booked.subscriptionId);
    await unchanged(assigning.subscriptionId);

    await owner.query(`UPDATE public.subscription_cycle_occurrences SET is_current=false,lifecycle='retired' WHERE cycle_key IN ($1,$2)`, [booked.key, assigning.key]);
    expect((await report()).alignment).toHaveLength(3);
    const operationSchedule = (when: string) => owner.query(
      "UPDATE public.subscription_renewal_operations SET scheduled_at=$2 WHERE id=$1", [op.operationId, when]);
    const beforeTag = (await report()).alignment.filter(row => row.subscription_id !== booked.subscriptionId);
    await operationSchedule(observedDue);
    expect((await report()).alignment).toEqual(beforeTag);
    await unchanged(booked.subscriptionId);
    await operationSchedule(booked.anchor);
    const linkPredecessor = (operationId: string | null) => owner.query(`UPDATE public.subscription_cycles
      SET renewal_operation_id=$2 WHERE id=(SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1)`,
    [booked.orderId, operationId]);
    await linkPredecessor(op.operationId);
    expect((await report()).alignment).toEqual(beforeTag);
    await unchanged(booked.subscriptionId);
    await linkPredecessor(null);
    await owner.query(`INSERT INTO public.subscription_cycle_delivery_assignments(obligation_ref,assigned_cycle_key)
      VALUES($1,$2)`, [assigning.orderId, assigning.key]);
    expect((await report()).alignment).toHaveLength(2);
    await unchanged(assigning.subscriptionId);
    const legacyAssignment = randomUUID();
    await owner.query(`INSERT INTO public.subscription_cycle_occurrences
      (cycle_key,subscription_id,client_id,original_anchor_at,effective_due_at,cadence_seconds,rail,lifecycle,is_current)
      VALUES($1,$2,$3,$4,$4,2419200,'legacy','active',true)`,
    [legacyAssignment, assigning.subscriptionId, assigning.clientId, assigning.anchor]);
    await owner.query(`UPDATE public.subscription_cycle_delivery_assignments
      SET marker_cycle_key=assigned_cycle_key,assigned_cycle_key=$2 WHERE obligation_ref=$1`, [assigning.orderId, legacyAssignment]);
    await transaction(async tx => {
      // The booked graph uses the existing paid activation at ordinal zero. Its cycle and order
      // operation links stay null, so neither the v3 tag nor the unknown-ordinal fence decides.
      await tx.query(`WITH coordinates AS (
        SELECT o.id AS order_id, c.id AS cycle_id, i.id AS intent_id, gen_random_uuid() AS payment_id
        FROM public.commerce_orders o JOIN public.subscription_delivery_alignment_cycles c ON c.order_id=o.id
        JOIN public.commerce_settlement_intents i ON i.order_id=o.id
        WHERE o.id=$3 AND o.renewal_operation_id IS NULL AND c.renewal_operation_id IS NULL AND c.cycle_number=0
      ), provider AS (
        INSERT INTO public.payment_provider_states(id,payment_id,target_kind)
        SELECT intent_id,payment_id,'one_time_order' FROM coordinates RETURNING *
      ), attempt AS (
        INSERT INTO public.payment_provider_attempts(settlement_intent_id,payment_id,provider,idempotency_key,amount_minor,currency)
        SELECT id,payment_id,'offline',id::text,200,'XXX' FROM provider RETURNING id
      ), hold AS (
        INSERT INTO public.subscription_cycle_stock_holds
        SELECT gen_random_uuid(),$1,$2,$2,id,expires_at,'held' FROM public.fulfillment_inventory_reservations
        WHERE renewal_operation_id=$2 RETURNING *
      ), calculation AS (
        INSERT INTO public.tax_calculations(calculation_id,state) VALUES(gen_random_uuid(),'erased') RETURNING calculation_id
      ), issuance AS (
        INSERT INTO public.subscription_cycle_tax_issuances
        SELECT gen_random_uuid(),$2,$2,1,h.hold_incarnation_id,c.calculation_id,repeat('a',64),NULL,now()
        FROM hold h CROSS JOIN calculation c RETURNING *
      ), binding AS (
        INSERT INTO public.subscription_cycle_tax_bindings
        SELECT gen_random_uuid(),i.evaluation_id,$1,$2,$2,1,i.issued_calculation_id,repeat('a',64),repeat('a',64),
          200,'XXX',now(),now()+interval '1 day',NULL,now() FROM issuance i RETURNING binding_ref
      )
      INSERT INTO public.subscription_cycle_preparations
      SELECT gen_random_uuid(),$1,c.cycle_id,$2,$2,b.binding_ref,1,h.hold_incarnation_id,c.order_id,c.intent_id,
        a.id,c.order_id::text,repeat('a',64),now(),NULL,NULL
      FROM coordinates c CROSS JOIN binding b CROSS JOIN hold h CROSS JOIN attempt a`, [booked.key, op.operationId, booked.orderId]);
    }, owner);
    expect((await report()).alignment).toEqual(legacyGap);
    await unchanged(booked.subscriptionId);
    await unchanged(assigning.subscriptionId);
    await repairAlignment(owner, control.subscriptionId);
    expect((await report()).alignment).toEqual([]);
    expect(await alignmentState(owner, control.subscriptionId)).toMatchObject({
      next_cycle_at: new Date(days(deliveredAt, facts.cadenceDays)), cases: [{ state: "aligned" }],
    });
  });
}, postgresSetupTimeoutMs);

it("revalidates a refused occupant pinned to a non-current v3 occurrence after locking", async () => {
  await withTemplateUpgrade(async target => {
    const { db, owner, applyForward } = target;
    async function gap() {
      const entry = await upgradeRenewal(target, { edited: false });
      const { f, d } = entry, root = await entry.claim(), shipment = await parcel(f.orderId, db);
      const delivered = days(d.due.scheduledAt, 1);
      await recordArrival(shipment, delivered, db);
      expect((await owner.query("SELECT cycle_snapshot->>'contractVersion' AS tag FROM public.subscription_renewal_operations WHERE id=$1",
        [root.operationId])).rows).toEqual([{ tag: "platform.subscription.renewal.v1" }]);
      return { entry, f, d, root, shipment, delivered };
    }
    const candidate = await gap(), control = await gap();
    await applyForward();
    await rpc("subscription_delivery_alignment_set_mode", ["auto_align"], owner);
    const report = async () => (await readRenewalUpgradeReport(owner)).alignment;
    expect(await report()).toEqual(expect.arrayContaining([candidate, control].map(({ f, shipment, root }) =>
      reportGap(f.subscriptionId, shipment, { occupying_operation_id: root.operationId, occupying_operation_state: "claimed" }))));
    await refuseUnprepared(candidate.entry, candidate.root);
    await refuseUnprepared(control.entry, control.root);
    const { f, d, root, shipment } = candidate;
    expect(await report()).toContainEqual(reportGap(f.subscriptionId, shipment, { occupying_operation_state: "refused" }));
    const before = await alignmentState(owner, f.subscriptionId);
    const writer = await owner.connect();
    let repair: Promise<void> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [f.subscriptionId]);
      const { rows: [{ pid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
      repair = repairAlignment(owner, f.subscriptionId);
      void repair.catch(() => {});
      await waitForSubscriptionLock(owner, pid);
      const cycle = randomUUID();
      await writer.query(`INSERT INTO public.subscription_cycle_occurrences
        (cycle_key,subscription_id,client_id,original_anchor_at,effective_due_at,cadence_seconds,rail,lifecycle,is_current)
        VALUES($1,$2,$3,$4,$4,2419200,'v3','retired',false)`, [cycle, f.subscriptionId, f.clientId, d.due.scheduledAt]);
      await attachRenewalGeneration(writer, cycle, root.operationId);
      await writer.query("COMMIT");
      await repair;
      expect(await alignmentState(owner, f.subscriptionId)).toEqual(before);
      expect(await report()).toEqual([reportGap(control.f.subscriptionId, control.shipment)]);
      await repairAlignment(owner, control.f.subscriptionId);
      expect(await alignmentState(owner, control.f.subscriptionId)).toMatchObject({
        next_cycle_at: new Date(days(control.delivered, facts.cadenceDays)), cases: [{ state: "aligned" }],
      });
    } finally {
      await writer.query("ROLLBACK");
      await repair?.catch(() => {});
      writer.release();
    }
  });
}, postgresSetupTimeoutMs);

it.each([true, false])("stabilizes accepted edits at cohort capture with the edit drain enabled=%s", async drain => {
  await withTemplateUpgrade(target => withCaptureBarrier(target, async gate => {
    const { owner, db } = target;
    const entry = await upgradeRenewal(target, { edited: false }), op = await entry.claim();
    const editor = await db.connect();
    const accepted = signal(), release = signal();
    let transactions = 0;
    const edit = resizeForRenewal(entry.f, async work => {
      if (++transactions === 1) return transaction(work, db);
      await editor.query("BEGIN");
      try {
        const result = await work(editor);
        accepted.resolve();
        await release.promise;
        await editor.query("COMMIT");
        return result;
      } catch (error) { accepted.reject(error); await editor.query("ROLLBACK"); throw error; }
    });
    void edit.catch(accepted.reject);
    try {
      await accepted.promise;
      if (drain) { release.resolve(); await edit; }
      const forward = gate.start();
      await gate.wait();
      if (!drain) { release.resolve(); await edit; }
      await gate.release();
      expect((await forward).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      const cohort = await owner.query("SELECT renewal_operation_id FROM public.subscription_renewal_upgrade_cohort WHERE renewal_operation_id=$1", [op.operationId]);
      expect(cohort.rows).toEqual(drain ? [{ renewal_operation_id: op.operationId }] : []);
      expect(await renewalUpgradeReport(owner)).toEqual(drain ? [reportRow(op.operationId, ["first_charge"])] : []);
      if (drain) await refuseUnprepared(entry, op);
      expect(await readRenewalUpgradeReport(owner)).toEqual({ operations: [], alignment: [] });
      const tick = binding(entry.d, () => later, upgradeTransaction(db), db);
      const resumed = await tick.services.run();
      if (!drain) expect(resumed).toMatchObject({ renewals: [{ operationId: op.operationId, status: "succeeded" }] });
      await tick.services.run();
      expect(entry.d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual(drain ? [] : [200]);
    } finally {
      release.resolve();
      await edit.catch(() => {});
      editor.release();
    }
  }));
}, postgresSetupTimeoutMs);

it.each([true, false])("keeps the cohort complete at forward commit with the snapshot build drain enabled=%s", async drain => {
  await withTemplateUpgrade(target => withCaptureBarrier(target, async gate => {
    const { owner, db } = target;
    const paid = await purchase(true, true, at, target);
    const activation = await api.activateNativePurchaseWithRenewal(db, { ...paid, facts: { ...facts, renewalTerms: {
      version: "native.renewal-terms.v1", minimumPayableMinor: 1, normalCadenceDays: [30],
      starterPack: { schemaVersion: "1", starterIntervalDays: 28, basisTemplateVersion: 1,
        delivery2: { discountBps: 0, discountMinor: 0, basisSubtotalMinor: 200 },
        graduation: { cadenceDays: 30, lines: [{ sku: facts.lines[0]!.sku, qty: 3, sortOrder: 0, isAddon: false,
          quoteLine: { unitPriceGross: { amountMinor: 100 }, lineSubtotalGross: { amountMinor: 300 } } }] } },
    } } });
    expect(activation.renewalAttachment).toBe("complete");
    const id = String(activation.activation.subscriptionId), second = await deps(id, "succeeded", now, db);
    second.input.settlement = api.createPostgresRenewalSettlementPort(db, second.codec, upgradeTransaction(db));
    expect(await api.runOneAutomaticSubscriptionRenewal(second.input, second.due, now)).toMatchObject({ status: "succeeded" });

    const claimAt = days(now, 28), resume = days(later, 28), d = await deps(id, "succeeded", claimAt, db);
    expect(d.due.cycle).toMatchObject({ status: "correlated", logicalCycleNumber: 3 });
    // A custom builder can freeze the existing terms without applying starter graduation.
    const { rows: [header] } = await db.query(`SELECT t.*,s.id AS subscription_id,s.client_id,s.template_version,s.cadence_days,
      o.subscription_cycle_id AS activation_cycle_id,ac.status='paid' AS activation_cycle_paid,
      (SELECT count(*) FROM public.subscription_cycles c
        WHERE c.subscription_id=s.id AND c.status='paid' AND c.scheduled_at<s.next_cycle_at) AS paid_cycle_count,
      public.subscription_renewal_purchase_terms(s.id) AS purchase_facts,
      (SELECT jsonb_agg(jsonb_build_object('lineOrdinal',l.line_ordinal,'sku',l.sku,'quantity',l.quantity,'unitAmountMinor',l.unit_amount_minor)
          ORDER BY l.line_ordinal) FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id) AS lines
      FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
      JOIN public.subscription_activations a ON a.subscription_id=s.id JOIN public.commerce_orders o ON o.id=a.order_id
      JOIN public.subscription_cycles ac ON ac.id=o.subscription_cycle_id WHERE s.id=$1`, [id]);
    const held = await bindRenewalDestination(d, d.codec.freeze({
      ...header, unattended_charge_authorized_at: new Date(header.unattended_charge_authorized_at).toISOString(),
    }, d.due), db);
    expect(held.templateSnapshot.version).toBe(1);
    expect(held.pricingSnapshot.totalAmountMinor).toBe(200);

    const writer = await db.connect(), builder = await db.connect();
    let build: ReturnType<typeof d.input.store.buildCycleSnapshots> | undefined;
    try {
      await writer.query("BEGIN");
      const root = JSON.parse((await writer.query(rawClaim, claimWire(d, held, undefined, claimAt))).rows[0].result);
      expect(root).toMatchObject({ acquired: true });
      const { rows: [{ pid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
      await builder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await builder.query("SELECT pg_current_snapshot()");
      build = api.createPostgresRenewalStore(builder, d.codec, work => work(builder)).buildCycleSnapshots(d.due);
      void build.catch(() => {});
      await waitForSubscriptionLock(owner, pid);
      await writer.query("COMMIT");
      expect(await build).toMatchObject({ templateSnapshot: { version: 2 }, pricingSnapshot: { totalAmountMinor: 300 } });

      // The drained path rolls back the in-flight build before applying the forward.
      if (drain) await builder.query("ROLLBACK");
      const forward = gate.start();
      await gate.wait();
      if (!drain) await builder.query("COMMIT");
      await gate.release();
      expect((await forward).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      const { rows } = await owner.query(`SELECT (o.cycle_snapshot#>>'{templateSnapshot,version}')::int AS built,
        s.template_version AS accepted, c.renewal_operation_id IS NOT NULL AS captured
        FROM public.subscription_renewal_operations o JOIN public.subscriptions s ON s.id=o.subscription_id
        LEFT JOIN public.subscription_renewal_upgrade_cohort c ON c.renewal_operation_id=o.id WHERE o.id=$1`, [root.operationId]);
      expect(rows.every(row => row.built >= row.accepted || row.captured)).toBe(drain);
      expect(rows).toEqual([{ built: 1, accepted: drain ? 1 : 2, captured: false }]);
      expect(await readRenewalUpgradeReport(owner)).toEqual({ operations: [], alignment: [] });
      const tick = binding(d, () => resume, upgradeTransaction(db), db);
      expect(await tick.services.run()).toMatchObject({ renewals: [{ operationId: root.operationId, status: "succeeded" }] });
      await tick.services.run();
      expect(d.execute.mock.calls.map(([charge]) => charge.amountMinor)).toEqual([200]);
      const next = await deps(id, "succeeded", days(resume, 32), db);
      expect(await next.input.store.buildCycleSnapshots(next.due)).toMatchObject({
        templateSnapshot: { version: 2 }, pricingSnapshot: { totalAmountMinor: 300 },
      });
    } finally {
      await writer.query("ROLLBACK");
      await builder.query("ROLLBACK");
      await build?.catch(() => {});
      writer.release();
      builder.release();
    }
  }));
}, postgresSetupTimeoutMs);

it("lists captured and allocator-refused frozen stock waits through recovery and closure", async () => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target, transact = upgradeTransaction(db);
    const captured = await upgradeRenewal(target), uncaptured = await upgradeRenewal(target);
    const wait = await captured.claim(), missing = await uncaptured.claim();
    await stock(0, randomUUID(), db);
    const store = api.createPostgresStockWaitStore({ executor: db, withTransaction: transact, codec: captured.d.codec, workerId: "before-upgrade" });
    expect(await store.admit({ operationId: wait.operationId, claimToken: wait.claimToken, now, snapshot: wait.cycleSnapshot }))
      .toMatchObject({ waiting: true });
    expect(await uncaptured.d.input.inventory.reserve({ operationId: missing.operationId, claimToken: missing.claimToken, now }))
      .toMatchObject({ reserved: false, reason: "inventory_unavailable" });
    expect((await db.query("SELECT renewal_operation_id FROM public.subscription_stock_wait_cases")).rows)
      .toEqual([{ renewal_operation_id: wait.operationId }]);
    await applyForward();
    const rows = await renewalUpgradeReport(owner);
    expect(rows.map(row => row.operation_id)).toEqual([wait.operationId, missing.operationId].sort());
    expect(rows).toEqual(expect.arrayContaining([
      reportRow(wait.operationId, ["stock_wait"], { stock_wait_state: "waiting" }),
      reportRow(missing.operationId, ["stock_wait"], { stock_wait_state: "uncaptured" }),
    ]));
    await rpc("subscription_apply_lifecycle_action", [captured.f.clientId, randomUUID(), captured.f.subscriptionId, "pause", "{}", later], db);
    expect(await renewalUpgradeReport(owner)).toContainEqual(reportRow(wait.operationId, ["stock_wait"], {
      subscription_status: "paused", stock_wait_state: "waiting",
    }));
    const frozen = await frozenOperation(db, missing.operationId);
    await stock(1000, randomUUID(), db);
    const recovered = await rpc<RenewalReadback>("subscription_stock_wait_recover_refusal",
      [missing.operationId, missing.operationFingerprint, "upgrade", later], db);
    expect(recovered).toMatchObject({ state: "reserved", claimToken: expect.any(String) });
    expect(await frozenOperation(db, missing.operationId)).toEqual(frozen);
    expect(await renewalUpgradeReport(owner)).toContainEqual(reportRow(missing.operationId,
      ["first_charge", "stock_wait"], { stock_wait_state: "stock_secured", reservation_state: "held" }));

    await rpc("subscription_apply_lifecycle_action",
      [uncaptured.f.clientId, randomUUID(), uncaptured.f.subscriptionId, "cancel", "{}", later], db);
    await rpc("subscription_stock_wait_candidates", [20, later], db);
    expect(await renewalUpgradeReport(owner)).toContainEqual(reportRow(missing.operationId,
      ["first_charge"], { subscription_status: "cancelled", stock_wait_state: "closed" }));
    // Exercise direct preparation on a cancelled stock-secured occurrence without committing it.
    const conn = await db.connect();
    try {
      await conn.query("BEGIN");
      expect(JSON.parse((await conn.query(rawPrepare, [missing.operationId, recovered.claimToken, later])).rows[0].result))
        .toMatchObject({ state: "attempt_prepared" });
    } finally { await conn.query("ROLLBACK"); conn.release(); }
    await rpc("fulfillment_release_subscription_renewal", [missing.operationId, recovered.claimToken, "upgrade_reconciled", later], db);
    await rpc("subscription_apply_lifecycle_action",
      [captured.f.clientId, randomUUID(), captured.f.subscriptionId, "cancel", "{}", later], db);
    await rpc("subscription_stock_wait_candidates", [20, later], db);
    expect(await renewalUpgradeReport(owner)).toEqual([]);
  });
}, postgresSetupTimeoutMs);


it.each([true, false])("drains mounted and independent callers at the shared provider boundary (custom drain=%s)", async customDrain => {
  await withTemplateUpgrade(async target => {
    const { owner, db, applyForward } = target;
    const custom = await prepareWebhookRenewal(target, "succeeded", "intent");
    const mounted = await upgradeRenewal(target, { providerBacked: true });
    const customIntent = custom.prepared.settlementIntentId, customEntered = signal(), mountedEntered = signal();
    const releaseCustom = signal(), releaseMounted = signal(), sentAfterForward: number[] = [];
    let forwardStarted = false;
    vi.spyOn(custom.rail.adapter.readbackPort, "readPayment").mockImplementation(async request => ({
      kind: "unsupported", identity: request.identity, expectedMoney: request.expectedMoney, purpose: request.purpose,
    }));
    custom.execute.mockImplementation(async request => {
      const independent = request.intentRef === customIntent;
      (independent ? customEntered : mountedEntered).resolve();
      await (independent ? releaseCustom : releaseMounted).promise;
      if (forwardStarted) sentAfterForward.push(request.money.amountMinor);
      return { outcome: { kind: "attempt", status: "processing" },
        dispatch: { kind: "dispatched", providerPaymentRef: independent ? `pi_${custom.id}` : `pi_${request.intentRef}` }, diagnostics: {} };
    });
    const d = { ...mounted.d, input: { ...mounted.d.input, policy: api.createSandboxRenewalPolicy(mounted.f.methodRef),
      paymentRails: custom.paymentRails } };
    const mountedCall = runPreForwardRenewal({ ...mounted, d });
    const customCall = custom.rail.execute({ attemptRef: custom.preparation.idempotencyKey, intentRef: customIntent,
      fingerprint: custom.op.operationFingerprint, providerIdempotencyKey: custom.preparation.providerIdempotencyKey,
      money: { amountMinor: 200, currency: "XXX" }, mode: "test", purpose: "renewal-unattended",
      orderRef: custom.prepared.orderId, clientId: custom.f.clientId, customerRef: custom.d.due.payerAccountRef!,
      storedMethod: { reference: custom.methodRef, mandate: { recurringModel: null } } })
      .then(() => custom.d.input.settlement.acknowledgeExternalAttempt({
        operationId: custom.id, operationFingerprint: custom.op.operationFingerprint,
        externalAttemptRef: `pi_${custom.id}`, acknowledgedAt: later,
      }));
    try {
      for (const [entered, pending] of [[mountedEntered, mountedCall], [customEntered, customCall]] as const) {
        await Promise.race([entered.promise, pending.then(result => { throw new Error(
          `provider_send_barrier_not_reached: ${JSON.stringify(result)}`); })]);
      }
      releaseMounted.resolve();
      const mountedOp = (await mounted.d.input.store.readRenewal((await mountedCall).identityKey))!;
      await custom.deliver({ intentRef: mountedOp.settlementIntentId!, providerPaymentRef: `pi_${mountedOp.settlementIntentId}`,
        providerEventId: `evt_${mountedOp.operationId}` }, mountedOp.operationId);
      if (customDrain) { releaseCustom.resolve(); await customCall; }
      forwardStarted = true;
      expect((await applyForward()).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      releaseCustom.resolve();
      await customCall;
      await custom.deliver();
      expect(await readRenewalUpgradeReport(owner)).toEqual({ operations: [], alignment: [] });
      expect(await binding(d, () => later, upgradeTransaction(db), db).services.run()).toMatchObject({ renewals: [], retries: [] });
      expect(custom.execute.mock.calls.map(([request]) => request.money.amountMinor)).toEqual([200, 200]);
      expect(sentAfterForward).toEqual(customDrain ? [] : [200]);
    } finally {
      releaseMounted.resolve();
      releaseCustom.resolve();
      await Promise.allSettled([mountedCall, customCall]);
    }
  });
}, postgresSetupTimeoutMs);

it("lets verified provider intake finish while cohort capture only reads the operations table", async () => {
  await withTemplateUpgrade(target => withCaptureBarrier(target, async gate => {
    const { owner, db } = target;
    const intake = await db.connect(), entered = signal(), release = signal();
    let subscriptionId: string;
    let delivery: Promise<void> | undefined;
    try {
      const entry = await prepareWebhookRenewal(target, "succeeded", "dispatched", webhookProvider, async work => {
        await intake.query("BEGIN");
        try {
          await intake.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [subscriptionId]);
          entered.resolve();
          await release.promise;
          const outcome = await work(intake);
          await intake.query("COMMIT");
          return outcome;
        } catch (error) {
          entered.reject(error);
          await intake.query("ROLLBACK");
          throw error;
        }
      });
      subscriptionId = entry.f.subscriptionId;
      delivery = entry.deliver();
      void delivery.catch(entered.reject);
      await entered.promise;
      const forward = gate.start();
      await gate.wait();
      release.resolve();
      await delivery;
      await gate.release();
      expect((await forward).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      expect((await owner.query(`SELECT o.state FROM public.subscription_renewal_operations o
        JOIN public.subscription_renewal_upgrade_cohort cohort ON cohort.renewal_operation_id=o.id WHERE o.id=$1`,
        [entry.id])).rows).toEqual([{ state: "succeeded" }]);
      expect(await renewalUpgradeReport(owner)).toEqual([]);
    } finally {
      await gate.release();
      release.resolve();
      await delivery?.catch(() => {});
      intake.release();
    }
  }));
}, postgresSetupTimeoutMs);

it("commits two verified arrivals during capture without an opposing subscription lock", async () => {
  await withTemplateUpgrade(target => withCaptureBarrier(target, async gate => {
    const { owner, db } = target;
    async function arrival() {
      const { f, d, claim } = await upgradeRenewal(target);
      const root = await claim();
      return { id: f.subscriptionId, shipment: await parcel(f.orderId, db),
        delivered: days(d.due.scheduledAt, 1), operation: root.operationId };
    }
    const subjects = [await arrival(), await arrival()] as const;
    const [lower, higher] = subjects[0].id < subjects[1].id ? subjects : [subjects[1], subjects[0]] as const;
    const intake = await db.connect();
    try {
      await intake.query("BEGIN");
      const { rows: [{ pid }] } = await intake.query("SELECT pg_backend_pid() AS pid");
      expect(await recordArrival(higher.shipment, higher.delivered, intake)).toEqual({ replayed: false });
      const forward = gate.start();
      const waiter = await gate.wait(pid);
      const second = recordArrival(lower.shipment, lower.delivered, intake);
      void second.catch(() => {});
      if (waiter.blocker === pid) {
        await expect.poll(async () => (await owner.query("SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked",
          [waiter.pid, pid])).rows[0]?.blocked, { interval: 10, timeout: 900 }).toBe(true);
        await gate.release();
        const intakeFailure = await second.then(() => undefined, (error: unknown) => error);
        await intake.query("ROLLBACK");
        await forward.catch(() => {});
        expect([intakeFailure, gate.captureError()]).toContainEqual(expect.objectContaining({ code: "40P01" }));
        throw new Error("opposing verified intake and capture waits caused PostgreSQL deadlock 40P01");
      }
      expect(await second).toEqual({ replayed: false });
      await intake.query("COMMIT");
      expect((await owner.query(`SELECT s.id, s.delivered_at FROM public.fulfillment_shipments s
        JOIN public.subscription_delivery_alignment_arrivals a ON a.shipment_id=s.id
        WHERE s.id=ANY($1)`, [subjects.map(subject => subject.shipment)])).rows).toEqual(expect.arrayContaining(
        subjects.map(subject => ({ id: subject.shipment, delivered_at: new Date(subject.delivered) }))));
      await gate.release();
      expect((await forward).applied).toEqual([expect.stringMatching(renewalTemplateForward)]);
      expect((await renewalUpgradeReport(owner)).map(row => row.operation_id)).toEqual(subjects.map(subject => subject.operation).sort());
    } finally {
      await intake.query("ROLLBACK");
      intake.release();
    }
  }));
}, postgresSetupTimeoutMs);
