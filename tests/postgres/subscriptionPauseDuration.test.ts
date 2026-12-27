import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activateNativePurchaseWithRenewal, createNativeRenewalCodec, createPostgresRenewalSettlementPort, createPostgresRenewalStore, createPostgresRetryLifecycleBinding,
  createPostgresSandboxRenewalRail, createPostgresSubscriptionAutoResume, createPostgresSubscriptionCommands, createPostgresLifecycleMessages, createSandboxRenewalPolicy, runOneAutomaticSubscriptionRenewal,
  type SubscriptionQueryExecutor } from "@openlup/platform/subscriptions";
import { createPostgresSandboxPaymentSimulator } from "@openlup/platform/payments";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { captureSandboxPurchase } from "../helpers/captureSandboxPurchase.js";
import { createPostgresRenewalReservationPort } from "@openlup/platform/inventory";
import { createPostgresFulfillmentShipmentSpinePort } from "@openlup/platform/fulfillment";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { AT, call, lifecycleInstallation, lifecycleProfiles, lifecycleRows, lifecycleSubject, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

const days = (stamp: string, count: number) => new Date(Date.parse(stamp) + count * 86400000).toISOString();
describe.each(lifecycleProfiles)("pause duration on %s", profile => {
  let env: LifecycleInstallation;
  beforeAll(async () => { env = await lifecycleInstallation(profile); }, postgresSetupTimeoutMs);
  afterAll(async () => { if (env) await env.close(); }, postgresTeardownTimeoutMs);
  beforeEach(async () => { await env.owner.query("UPDATE public.subscription_pause_windows SET resumed_at='2099-01-01T00:00:00Z' WHERE resumed_at IS NULL"); });
  async function subjectWithLines() {
    const f = await lifecycleSubject(env.owner);
    await env.owner.query(`INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT $1,s.id,2,0,false,100,'XXX' FROM public.catalog_skus s JOIN public.subscription_renewal_term_lines t ON t.sku=s.sku WHERE t.subscription_id=$1`, [f.subscription]);
    return f;
  }
  async function paused(start = AT, next = days(start, 14)) {
    const f = await subjectWithLines(), window = randomUUID(), end = days(start, 7);
    await env.owner.query("UPDATE public.subscriptions SET status='paused',cadence_days=14,next_cycle_at=$2 WHERE id=$1", [f.subscription, next]);
    // The stored window duration is authoritative, independently of the preset label.
    await env.owner.query(`INSERT INTO public.subscription_pause_windows(id,subscription_id,pause_preset,starts_at,ends_at,idempotency_key)
      VALUES($1::uuid,$2,'2_weeks',$3,$4,$1::uuid::text)`, [window, f.subscription, start, end]);
    return { ...f, window, start, end, next };
  }
  const run = (now: string) => createPostgresSubscriptionAutoResume(env.runtime).run(100, now);
  async function resumed(f: { subscription: string; next: string }, now: string, expected: string) {
    expect(await run(now)).toMatchObject({ ok: true, resumed: 1, skippedRows: 0, failed: 0 });
    expect((await env.owner.query("SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
      .toEqual([{ status: "active", next_cycle_at: new Date(expected) }]);
    const events = (await env.owner.query("SELECT payload FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.system.auto_resume'", [f.subscription])).rows;
    expect(events).toHaveLength(1);
    expect(new Date(events[0].payload.nextCycleAt).toISOString()).toBe(expected);
    expect(Date.parse(expected)).toBeGreaterThanOrEqual(Date.parse(f.next));
    expect(await run(now)).toMatchObject({ resumed: 0, failed: 0 });
  }
  function dateEdit(f: { actor: string; client: string; subscription: string }, payload: Record<string, unknown>, now: string, key: string = randomUUID()) {
    return call(env.runtime, "subscription_command_apply", [f.actor, f.client, key, f.subscription,
      "set_pause_resume_date", { actorKind: "customer", ...payload }, now]);
  }
  async function transaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T> {
    const db = await env.runtime.connect();
    try {
      await db.query("BEGIN");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  const clockRefusal = { outcome: "refused", reason: "subscription_command_stale_request_clock" };
  const cancel = { action: "cancel", reason: null, confirmedChargeTiming: false } as const;
  const reactivate = { action: "reactivate", confirmedChargeTiming: true } as const;
  const pause = { action: "pause", pausePreset: "2_weeks", reason: null, survey: null, saveOffer: null } as const;
  function commandContext(f: { actor: string; client: string; subscription: string }, now: string) {
    return { actor: { kind: "customer" as const, actorId: f.actor, clientId: f.client },
      subscriptionId: f.subscription, now, idempotencyKey: randomUUID() };
  }
  function commands() {
    return createPostgresSubscriptionCommands({ withTransaction: transaction,
      futureTerms: async () => { throw new Error("unexpected_future_terms"); } });
  }
  it("refuses stale cancellation and reactivation while the chronological indefinite pause stays open", async () => {
    const f = await subjectWithLines(), port = commands(), start = "2026-09-10T12:00:00Z";
    const opening = await port.apply({ ...commandContext(f, start), ...pause });
    expect(opening).toMatchObject({ outcome: "applied" });
    const window = await env.owner.query("SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1", [f.subscription]);
    const stale = commandContext(f, "2026-09-10T11:57:00Z");
    expect.soft(await port.apply({ ...stale, ...cancel })).toEqual(clockRefusal);
    expect.soft((await env.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
      .toEqual([{ status: "paused" }]);
    expect.soft((await env.owner.query("SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1", [f.subscription])).rows)
      .toEqual(window.rows);
    expect.soft((await env.owner.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1", [f.subscription])).rows)
      .toEqual([{ id: "eventId" in opening ? opening.eventId : null }]);
    expect(await port.apply({ ...commandContext(f, "2026-09-10T12:01:00Z"), ...cancel })).toMatchObject({ outcome: "applied" });
    expect.soft(await port.apply({ ...commandContext(f, "2026-09-10T12:00:30Z"), ...reactivate })).toEqual(clockRefusal);
    expect(await port.apply({ ...commandContext(f, "2026-09-10T12:02:00Z"), ...reactivate })).toMatchObject({ outcome: "applied" });
    expect(await port.apply({ ...commandContext(f, "2026-09-10T12:03:00Z"), ...pause, pausePreset: "indefinite" }))
      .toMatchObject({ outcome: "applied" });
    expect(await run(days(start, 14))).toMatchObject({ resumed: 0, failed: 0 });
    expect((await env.owner.query(`SELECT s.status,w.resumed_at,w.ends_at FROM public.subscriptions s
      JOIN public.subscription_pause_windows w ON w.subscription_id=s.id
      WHERE s.id=$1 AND w.pause_preset='indefinite'`, [f.subscription])).rows)
      .toEqual([{ status: "paused", resumed_at: null, ends_at: null }]);
  });
  it("checks the direct lifecycle overload against closed windows and dunning events after replay", async () => {
    const f = await paused(), key = randomUUID();
    await env.owner.query("UPDATE public.subscription_pause_windows SET resumed_at=starts_at WHERE id=$1", [f.window]);
    const direct = (action: string, now: string | null, requestKey = randomUUID()) => call(env.runtime,
      "subscription_apply_lifecycle_action", [f.client, requestKey, f.subscription, action, {}, now]);
    await expect(direct("cancel", days(AT, -1))).rejects.toMatchObject({ code: "22023", message: clockRefusal.reason });
    await expect(direct("cancel", null)).rejects.toMatchObject({ code: "23502", column: "updated_at" });
    for (const invalid of ["infinity", "-infinity"]) {
      await expect(direct("cancel", invalid)).rejects.toMatchObject({ code: "22023", message: "subscription_command_invalid_input" });
    }
    await env.owner.query(`INSERT INTO public.subscription_events(subscription_id,event_type,occurred_at,idempotency_key)
      VALUES($1,'dunning_ladder_exhausted',$2,$3)`, [f.subscription, days(AT, 2), randomUUID()]);
    await expect(direct("cancel", days(AT, 1))).rejects.toMatchObject({ code: "22023", message: clockRefusal.reason });
    const applied = await direct("cancel", days(AT, 2), key);
    expect(applied.subscriptionAction).toMatchObject({ status: "applied" });
    expect((await direct("cancel", days(AT, -1), key)).subscriptionAction)
      .toMatchObject({ status: "replayed", eventId: applied.subscriptionAction.eventId });
  });
  it("refuses an older extension without a receipt and replays the newer edit", async () => {
    const f = await paused(), port = commands();
    const newer = { ...commandContext(f, days(AT, 2)), action: "set_pause_resume_date", mode: "extend" } as const;
    const applied = await port.apply(newer);
    expect(applied).toMatchObject({ outcome: "applied" });
    const stale = commandContext(f, days(AT, 1));
    const before = await lifecycleRows(env.owner);
    expect.soft(await port.apply({ ...newer, ...stale })).toEqual(clockRefusal);
    expect(await lifecycleRows(env.owner)).toEqual(before);
    expect((await env.owner.query("SELECT ends_at FROM public.subscription_pause_windows WHERE id=$1", [f.window])).rows)
      .toEqual([{ ends_at: new Date(days(f.end, 14)) }]);
    expect((await env.owner.query("SELECT id FROM public.subscription_command_receipts WHERE actor_id=$1 AND idempotency_key=$2",
      [f.actor, stale.idempotencyKey])).rows).toEqual([]);
    expect(await port.apply({ ...newer, now: stale.now })).toEqual({ ...applied, outcome: "replayed" });
    expect((await env.owner.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1", [f.subscription])).rows).toHaveLength(1);
  });
  it("refuses an edit before a past-dated window as an invalid window", async () => {
    const f = await paused();
    const before = await lifecycleRows(env.owner);
    expect(await dateEdit(f, { mode: "extend" }, days(AT, -1))).toEqual({
      status: "refused", reason: "subscription_command_invalid_pause_resume_window",
    });
    expect(await lifecycleRows(env.owner)).toEqual(before);
  });
  it.each([
    ["window", `INSERT INTO public.subscription_pause_windows
      (subscription_id,pause_preset,starts_at,resumed_at,idempotency_key,created_at)
      VALUES($1,'indefinite',$2,$2,$3,'infinity')`],
    ["event", `INSERT INTO public.subscription_events
      (subscription_id,event_type,occurred_at,idempotency_key,created_at)
      VALUES($1,'subscription.customer_self_service.cancel',$2,$3,'infinity')`],
  ])("ignores a historical %s with infinite created_at", async (_history, insert) => {
    const f = await subjectWithLines();
    await env.owner.query(insert, [f.subscription, days(AT, 1), randomUUID()]);
    expect(await commands().apply({ ...commandContext(f, AT), ...pause })).toMatchObject({ outcome: "applied" });
  });
  it("ignores future and non-finite history for a pause and cancel at the database clock", async () => {
    const f = await subjectWithLines(), port = commands();
    await env.owner.query(`INSERT INTO public.subscription_pause_windows
      (subscription_id,pause_preset,starts_at,resumed_at,idempotency_key)
      VALUES($1,'indefinite',now()+interval '1 day',now()+interval '1 day',$2)`, [f.subscription, randomUUID()]);
    await env.owner.query(`INSERT INTO public.subscription_events(subscription_id,event_type,occurred_at,idempotency_key)
      SELECT $1,'subscription.customer_self_service.cancel',t,$2||ord
      FROM unnest(ARRAY[now()+interval '1 day','infinity','-infinity']) WITH ORDINALITY AS times(t,ord)`,
    [f.subscription, randomUUID()]);
    const databaseClock = async () => (await env.owner.query<{ clock: Date }>(
      "SELECT date_trunc('milliseconds',now()) AS clock")).rows[0].clock.toISOString();
    expect(await port.apply({ ...commandContext(f, await databaseClock()), ...pause })).toMatchObject({ outcome: "applied" });
    expect(await port.apply({ ...commandContext(f, await databaseClock()), ...cancel })).toMatchObject({ outcome: "applied" });
  });
  it.each(["REPEATABLE READ", "SERIALIZABLE"] as const)("applies fresh date edits and replays under %s", async isolation => {
    const f = await paused(), body = { actorKind: "customer", mode: "extend" }, key = randomUUID();
    const applied = await dateEdit(f, body, days(AT, 2), key);
    const db = await env.runtime.connect();
    try {
      await db.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const edit = (requestKey: string, now: string | null) => call(db, "subscription_command_apply",
        [f.actor, f.client, requestKey, f.subscription, "set_pause_resume_date", body, now]);
      expect(await edit(key, AT)).toMatchObject({ status: "replayed", eventId: applied.eventId });
      expect(await edit(randomUUID(), days(AT, 3))).toMatchObject({ status: "applied" });
      await expect(edit(key, null)).rejects.toMatchObject({
        code: "22023", message: "subscription_command_invalid_input",
      });
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  });
  it.each(["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"] as const)(
    "prevents a waiting cancel from missing a concurrent date edit under %s", async isolation => {
      const f = await paused();
      const holder = await env.runtime.connect(), waiter = await env.runtime.connect();
      let pending: ReturnType<typeof call> | undefined;
      try {
        await waiter.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await waiter.query("SELECT now()");
        await holder.query("BEGIN");
        const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0];
        await holder.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [f.subscription]);
        pending = call(waiter, "subscription_command_apply", [f.actor, f.client, randomUUID(), f.subscription, "cancel", {}, f.end]);
        void pending.catch(() => undefined);
        await expect.poll(async () => (await env.owner.query(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))
        ) AS blocked`, [pid])).rows[0].blocked, { timeout: 5000 }).toBe(true);
        expect(await call(holder, "subscription_command_apply", [f.actor, f.client, randomUUID(), f.subscription,
          "set_pause_resume_date", { actorKind: "customer", mode: "extend" }, f.end])).toMatchObject({ status: "applied" });
        await holder.query("COMMIT");
        if (isolation === "READ COMMITTED") {
          expect(await pending).toEqual({ status: "refused", reason: clockRefusal.reason });
        } else {
          await expect(pending).rejects.toMatchObject({ code: "40001" });
        }
      } finally {
        await holder.query("ROLLBACK");
        await pending?.catch(() => undefined);
        await waiter.query("ROLLBACK");
        holder.release();
        waiter.release();
      }
    });
  it("sets and extends the same window and replays its actor receipt after timed resume", async () => {
    const request = "2030-01-31T00:00:00.125Z", next = "2030-02-20T00:00:00.125Z";
    const f = await paused("2030-01-30T00:00:00.125Z", next);
    const row = () => env.owner.query(`SELECT w.id,w.event_id,w.starts_at,w.ends_at,w.pause_preset,s.next_cycle_at,s.status
      FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id=w.subscription_id WHERE w.id=$1`, [f.window]).then(result => result.rows[0]);
    await env.owner.query("UPDATE public.subscription_pause_windows SET pause_preset='indefinite',ends_at=NULL WHERE id=$1", [f.window]);
    const before = await row(), body = { mode: "set", pausePreset: "2_months" }, key = randomUUID();
    expect(await dateEdit(f, { mode: "extend" }, request)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_requires_dated" });
    expect(await dateEdit(f, { ...body, actorKind: "operator" }, request)).toMatchObject({ status: "refused", reason: "subscription_command_pause_date_forbidden" });
    expect(await dateEdit({ ...f, actor: randomUUID() }, body, request)).toMatchObject({ status: "refused", reason: "subscription_command_pause_date_forbidden" });
    expect(await dateEdit(f, body, "2030-01-29T00:00:00.125Z")).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_window" });
    expect(await dateEdit(f, { mode: "unknown" }, request, key)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_mode" });
    expect((await env.owner.query("SELECT id FROM public.subscription_command_receipts WHERE actor_id=$1 AND idempotency_key=$2",
      [f.actor, key])).rows).toEqual([]);
    expect(await dateEdit(f, { mode: "set", pausePreset: "indefinite" }, request)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_preset" });
    const applied = await dateEdit(f, body, request, key);
    expect(applied).toMatchObject({ status: "applied", eventId: expect.any(String) });
    expect(await row()).toEqual({ ...before, pause_preset: "2_months", ends_at: new Date("2030-04-02T00:00:00.125Z") });
    expect(await dateEdit(f, body, request)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_requires_indefinite" });
    expect(await dateEdit(f, { mode: "extend", pausePreset: null }, request)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_preset" });
    expect(await dateEdit(f, { mode: "extend" }, request)).toMatchObject({ status: "applied" });
    expect((await row()).ends_at).toEqual(new Date("2030-04-16T00:00:00.125Z"));
    const overdue = "2030-04-18T00:00:00.125Z", end = days(overdue, 14);
    expect(await dateEdit(f, { mode: "extend" }, overdue)).toMatchObject({ status: "applied" });
    expect((await row()).ends_at).toEqual(new Date(end));
    await resumed(f, end, days(next, 92));
    expect(await dateEdit(f, body, end, key)).toMatchObject({ status: "replayed", eventId: applied.eventId });
    expect(await dateEdit(f, { mode: "extend" }, end, key)).toMatchObject({ status: "refused", reason: "subscription_command_idempotency_conflict" });
    const sameOwner = randomUUID();
    await env.owner.query("INSERT INTO public.subscriptions(id,client_id,status,cadence_days) VALUES($1,$2,'paused',14)", [sameOwner, f.client]);
    expect(await dateEdit({ ...f, subscription: sameOwner }, body, end, key)).toMatchObject({ status: "refused", reason: "subscription_command_idempotency_conflict" });
    expect(await dateEdit({ ...f, subscription: sameOwner }, body, end)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_window" });
    expect(await dateEdit(f, { mode: "extend" }, end)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_status" });
    expect((await env.owner.query(`SELECT event_id FROM public.subscription_retention_outcomes
      WHERE subscription_id=$1 AND event_type='subscription.customer_self_service.set_pause_resume_date'`, [f.subscription])).rows).toHaveLength(3);
  });
  it.each(["the same subscription", "another subscription"])("preserves retained raw-key pause replay after a date edit on %s", async target => {
    const f = await lifecycleSubject(env.owner), key = "cold-legacy-pause";
    // Seed the pre-isolation row shape, before actor key or pause ordering evidence.
    const { id: eventId } = (await env.owner.query(`INSERT INTO public.subscription_events
      (subscription_id,event_type,idempotency_key,payload,occurred_at)
      VALUES($1,'subscription.customer_self_service.pause',$2,
        '{"action":"pause","payload":{"pausePreset":"indefinite","reason":null},"reason":null}',$3) RETURNING id`,
    [f.subscription, key, AT])).rows[0];
    await env.owner.query("UPDATE public.subscriptions SET status='paused',updated_at=$2 WHERE id=$1", [f.subscription, AT]);
    await env.owner.query(`INSERT INTO public.subscription_pause_windows
      (subscription_id,pause_preset,starts_at,idempotency_key,event_id)
      VALUES($1,'indefinite',$2,$3,$4)`, [f.subscription, AT, key, eventId]);
    const other = randomUUID();
    await env.owner.query("INSERT INTO public.subscriptions(id,client_id,status,cadence_days) VALUES($1,$2,'paused',14)", [other, f.client]);
    await env.owner.query(`INSERT INTO public.subscription_pause_windows
      (subscription_id,pause_preset,starts_at,idempotency_key)
      VALUES($1,'indefinite',$2,$3)`, [other, AT, randomUUID()]);
    const subscriptions = [f.subscription, other];
    const windows = () => env.owner.query("SELECT * FROM public.subscription_pause_windows WHERE subscription_id=ANY($1::uuid[]) ORDER BY id",
      [subscriptions]).then(result => result.rows);
    const replay = () => env.actor(f.actor, db => call(db, "customer_subscription_pause_as_actor",
      [f.subscription, key, "indefinite", null])).then(result => result.subscriptionAction);
    const original = { status: "replayed", eventId };
    expect(await replay()).toMatchObject(original);
    const before = await windows();
    const subscription = target === "the same subscription" ? f.subscription : other;
    expect.soft(await dateEdit({ ...f, subscription }, { mode: "set", pausePreset: "2_weeks" }, AT, key))
      .toMatchObject({ status: "refused", reason: "subscription_command_idempotency_conflict" });
    expect.soft((await env.owner.query("SELECT id FROM public.subscription_command_receipts WHERE actor_id=$1 AND idempotency_key=$2",
      [f.actor, key])).rows).toEqual([]);
    expect.soft(await windows()).toEqual(before);
    expect.soft((await env.owner.query("SELECT id FROM public.subscription_events WHERE subscription_id=ANY($1::uuid[])",
      [subscriptions])).rows).toEqual([{ id: eventId }]);
    await expect(replay()).resolves.toMatchObject(original);
  });
  it.each(["reminder", "auto-resume", "extend", "later suspension"] as const)("orders the live same-transaction pause for %s", async path => {
    const f = await lifecycleSubject(env.owner);
    await env.owner.query(`INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT $1,s.id,2,0,false,100,'XXX' FROM public.catalog_skus s JOIN public.subscription_renewal_term_lines t ON t.sku=s.sku WHERE t.subscription_id=$1`, [f.subscription]);
    const db = await env.runtime.connect();
    try {
      await db.query("BEGIN");
      const command = (key: string, action: string, payload: object) => call(db, "subscription_command_apply",
        [f.actor, f.client, key, f.subscription, action, { actorKind: "customer", ...payload }]);
      expect(await command("first-pause", "pause", { pausePreset: "2_weeks" })).toMatchObject({ status: "applied" });
      expect(await command("manual-resume", "resume", {})).toMatchObject({ status: "applied" });
      expect(await command("second-pause", "pause", { pausePreset: "2_weeks" })).toMatchObject({ status: "applied", eventId: expect.any(String) });
      const { id, end, tied } = (await db.query(`SELECT w.id,w.ends_at::text AS end,
        w.starts_at=now() AND w.created_at=now() AS tied
        FROM public.subscription_pause_windows w WHERE w.subscription_id=$1 AND w.resumed_at IS NULL`,
      [f.subscription])).rows[0];
      expect(tied).toBe(true);
      expect((await db.query("SELECT count(*)::int AS tied FROM public.subscription_events WHERE subscription_id=$1 AND occurred_at=now() AND created_at=now()",
        [f.subscription])).rows).toEqual([{ tied: 3 }]);
      if (path === "reminder") {
        expect(await call(db, "dunning_lifecycle_pause_reminder_dispatch", [100, 30 * 86400]))
          .toMatchObject({ scanned: 1, queued: 1, failed: 0 });
        expect((await db.query("SELECT payload->>'pauseWindowId' AS window FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.pause_reminder_due'",
          [f.subscription])).rows).toEqual([{ window: id }]);
      } else if (path === "auto-resume") {
        expect(await call(db, "subscription_auto_resume_due", [100, end])).toMatchObject({ scanned: 1, resumed: 1, failed: 0 });
        expect((await db.query("SELECT id FROM public.subscription_pause_windows WHERE id=$1 AND resumed_at=$2",
          [id, end])).rows).toEqual([{ id }]);
      } else if (path === "extend") {
        expect(await command("extend-pause", "set_pause_resume_date", { mode: "extend" })).toMatchObject({ status: "applied" });
        expect((await db.query("SELECT ends_at=$2::timestamptz+interval '14 days' AS extended FROM public.subscription_pause_windows WHERE id=$1",
          [id, end])).rows).toEqual([{ extended: true }]);
      } else {
        await db.query("INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key) VALUES($1,'dunning_ladder_exhausted','later-suspension')",
          [f.subscription]);
        expect(await call(db, "dunning_lifecycle_pause_reminder_dispatch", [100, 30 * 86400])).toMatchObject({ scanned: 0, queued: 0 });
        expect(await call(db, "subscription_auto_resume_due", [100, end])).toMatchObject({ scanned: 0, resumed: 0 });
        expect(await command("extend-pause", "set_pause_resume_date", { mode: "extend" }))
          .toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_window" });
      }
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  });
  it("takes the subscription lock before the window and serializes edit, replay and auto-resume", async () => {
    const f = await paused(), body = { mode: "extend" }, key = randomUUID();
    const holder = await env.owner.connect();
    let edit: ReturnType<typeof dateEdit> | undefined;
    let replay: ReturnType<typeof dateEdit> | undefined;
    try {
      await holder.query("BEGIN");
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await holder.query("SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE", [f.subscription]);
      edit = dateEdit(f, body, f.end, key);
      void edit.catch(() => undefined);
      await expect.poll(async () => (await env.owner.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))
      ) AS blocked`, [pid])).rows[0].blocked, { timeout: 5000 }).toBe(true);
      replay = dateEdit(f, body, f.end, key);
      void replay.catch(() => undefined);
      await holder.query("SELECT id FROM public.subscription_pause_windows WHERE id=$1 FOR UPDATE NOWAIT", [f.window]);
      expect(await run(f.end)).toMatchObject({ scanned: 0, resumed: 0 });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    const receipts = await Promise.all([edit, replay]);
    expect(receipts.map(result => result?.status).sort()).toEqual(["applied", "replayed"]);
    expect(receipts[0]?.eventId).toBe(receipts[1]?.eventId);
    expect(await run(f.end)).toMatchObject({ scanned: 0, resumed: 0 });
    await resumed(f, days(f.end, 14), days(f.next, 21));
  });
  it("ignores superseded windows and later suspension transitions for both timed paths and date edits", async () => {
    const f = await paused();
    await env.owner.query(`INSERT INTO public.subscription_pause_windows(subscription_id,pause_preset,starts_at,resumed_at,idempotency_key)
      VALUES($1,'indefinite',$2,$2,'later-window')`, [f.subscription, days(f.start, 1)]);
    expect(await dateEdit(f, { mode: "extend" }, f.end)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_window" });
    expect(await run(f.end)).toMatchObject({ scanned: 0 });
    await env.owner.query("DELETE FROM public.subscription_pause_windows WHERE subscription_id=$1 AND idempotency_key='later-window'", [f.subscription]);
    await env.owner.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
      VALUES($1,'dunning_ladder_exhausted','later-suspension','{}',$2)`, [f.subscription, days(f.start, 2)]);
    expect(await dateEdit(f, { mode: "extend" }, f.end)).toMatchObject({ status: "refused", reason: "subscription_command_invalid_pause_resume_window" });
    expect(await run(f.end)).toMatchObject({ scanned: 0 });
  });
  it.each([-1, -30, 14])("matches the mid-pause reminder and punctual resume for stored day %i", async storedDay => {
    // The producer owns a wall clock: capture it once, then bind explicit UTC instants.
    const clock = (await env.owner.query("SELECT now() AS instant")).rows[0].instant.toISOString() as string;
    const start = days(clock, -4), f = await paused(start, days(start, storedDay)), expected = days(start, Math.max(storedDay + 7, 7));
    await call(env.runtime, "dunning_lifecycle_pause_reminder_dispatch", [100, 4 * 86400]);
    const payloads = (await env.owner.query("SELECT payload FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.pause_reminder_due'", [f.subscription])).rows;
    expect(payloads).toHaveLength(1);
    expect(new Date(payloads[0].payload.nextDeliveryAt).toISOString()).toBe(expected);
    expect(new Date(payloads[0].payload.resumeAt).toISOString()).toBe(expected);
    await call(env.runtime, "dunning_lifecycle_pause_reminder_dispatch", [100, 4 * 86400]);
    expect((await env.owner.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.pause_reminder_due'", [f.subscription])).rows).toHaveLength(1);
    await resumed(f, f.end, expected);
  });
  it("delivers a retained ledger pause reminder with the same date as punctual auto-resume", async () => {
    const clock = (await env.owner.query("SELECT now() AS instant")).rows[0].instant.toISOString() as string;
    const start = days(clock, -4), f = await paused(start, days(start, 28)), end = days(start, 14), expected = days(start, 42);
    await env.owner.query("UPDATE public.subscriptions SET cadence_days=28 WHERE id=$1", [f.subscription]);
    await env.owner.query("UPDATE public.subscription_pause_windows SET ends_at=$2 WHERE id=$1", [f.window, end]);
    const ledger = randomUUID();
    await env.owner.query(`INSERT INTO public.subscription_reminder_ledger(id,subscription_id,reminder_kind,reminder_day)
      VALUES($1,$2,'pause_ending',($3::timestamptz AT TIME ZONE 'UTC')::date)`, [ledger, f.subscription, end]);
    const bound: Record<string, unknown>[] = [];
    const result = await createPostgresLifecycleMessages({
      notices: { pauseWindowSeconds: 15 * 86400 },
      async withSession(work) { const db = await env.runtime.connect(); try { return await work(db); } finally { db.release(); } },
      async bind(notice) {
        if (notice.id === ledger) bound.push(notice.payload);
        return { recipientReference: `client:${notice.clientId}`, templateReference: notice.templateSlug };
      },
      delivery: { async readReceipt() { return null; }, async send(command) { return { state: "accepted", deliveryReference: command.idempotencyKey }; } },
    }).run(100);
    expect(result).toMatchObject({ failed: 0, stale: 0 });
    expect(bound).toHaveLength(1);
    expect(new Date(String(bound[0].nextDeliveryAt)).toISOString()).toBe(expected);
    expect(new Date(String(bound[0].resumeAt)).toISOString()).toBe(expected);
    expect((await env.owner.query("SELECT id FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.pause_reminder_due'", [f.subscription])).rows).toHaveLength(0);
    await resumed(f, end, expected);
  });
  it("resumes a pause starting on the renewal date with the cycle at the pause end", async () => {
    const f = await paused(AT, AT);
    await resumed(f, f.end, f.end);
  });
  it("clamps a stranded shifted date to execution time without a cadence jump", async () => {
    const f = await paused(AT, days(AT, -30)), now = days(AT, 60);
    await resumed(f, now, now);
  });
  it("keeps a paid cycle on the stored date paused before applying the shift", async () => {
    const f = await paused();
    await env.owner.query("INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status) VALUES($1,$2,'paid')", [f.subscription, f.next]);
    expect(await run(f.end)).toMatchObject({ ok: true, resumed: 0, skippedRows: 1, failed: 0 });
    expect((await env.owner.query("SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
      .toEqual([{ status: "paused", next_cycle_at: new Date(f.next) }]);
  });
  it("follows the shifted date with one ordinary charge, cycle and delivered shipment under replay", async () => {
    const seed = await lifecycleSubject(env.owner), order = randomUUID(), method = `sandbox:${order}`;
    await env.owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [seed.subscription]);
    const db = await env.owner.connect();
    try {
      await db.query("BEGIN");
      await db.query("INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,created_at) VALUES($1,$2,'XXX',200,$3)", [order, seed.client, AT]);
      await db.query("INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,2,100,200)", [order]);
      await db.query("COMMIT");
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
    await call(env.runtime, "subscription_declare_provisional_activation", [`declare:${order}`, order, 14, AT]);
    const opened = await call(env.runtime, "commerce_open_settlement_intent", [`open:${order}`, order, "sandbox", 200, "XXX", {}, AT]);
    expect(await captureSandboxPurchase(createPostgresSandboxPaymentSimulator(env.runtime, {
      dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" }),
    { settlementIntentId: opened.settlement.id, key: order, at: AT })).toMatchObject({ status: 200 });
    await createPostgresDestinationPort(env.runtime).registerOrder({ idempotencyKey: `destination:${order}`, orderId: order,
      address: { recipientName: "Synthetic recipient", line1: "Synthetic street 1", city: "Fixture", postalCode: "00000", country: "ZZ" }, now: AT });
    const payment = (await env.owner.query("SELECT external_ref FROM public.commerce_settlement_intents WHERE id=$1", [opened.settlement.id])).rows[0];
    const activated = await activateNativePurchaseWithRenewal(env.runtime, { orderId: order, idempotencyKey: `activate:${order}`,
      capturedReference: payment.external_ref ?? opened.settlement.id, facts: { settlementChannelKey: "sandbox", authorizationRef: "sandbox:authorization",
        unattendedChargeAuthorizedAt: AT, payerAccountRef: "sandbox:payer", methodRef: method, methodEvidenceRef: "sandbox:evidence",
        stockSourceKey: seed.source, templateId: "neutral-refill", cadenceDays: 14, currency: "XXX", lines: seed.snapshot.lines,
        shippingAmountMinor: 0, acquisitionRef: null } });
    expect(activated.renewalAttachment).toBe("complete");
    const subscription = String(activated.activation.subscriptionId);
    await env.owner.query(`INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT $1,s.id,2,0,false,100,'XXX' FROM public.catalog_skus s JOIN public.subscription_renewal_term_lines t ON t.sku=s.sku
      WHERE t.subscription_id=$1 AND NOT EXISTS(SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id=$1)`, [subscription]);
    expect((await env.owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [subscription])).rows)
      .toEqual([{ next_cycle_at: new Date(days(AT, 14)) }]);
    await env.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('pause-parcels','3pl',true) ON CONFLICT DO NOTHING");
    const spine = createPostgresFulfillmentShipmentSpinePort(env.runtime, { portKey: "pause-parcels" });
    async function deliver(orderId: string, at: string) {
      const request = { idempotencyKey: `parcel:${orderId}`, orderId, requestedAt: at }, created = await spine.createShipment(request);
      await call(env.runtime, "fulfillment_advance_shipment", [`pack:${orderId}`, created.shipmentId, "packed", {}, at]);
      await spine.handOff({ idempotencyKey: `handoff:${orderId}`, shipmentId: created.shipmentId, requestedAt: at });
      await spine.recordTracking({ idempotencyKey: `arrival:${orderId}`, shipmentId: created.shipmentId, externalRef: `tracking:${orderId}`, status: "delivered", requestedAt: at });
      return { request, created };
    }
    await deliver(order, AT);
    await call(env.runtime, "subscription_apply_lifecycle_action", [seed.client, `pause:${subscription}`, subscription, "pause", { pausePreset: "2_weeks" }, AT]);
    const window = (await env.owner.query("SELECT id FROM public.subscription_pause_windows WHERE subscription_id=$1 AND resumed_at IS NULL", [subscription])).rows[0].id;
    await env.owner.query("UPDATE public.subscription_pause_windows SET ends_at=$2 WHERE id=$1", [window, days(AT, 7)]);
    const f = { ...seed, subscription, window, start: AT, end: days(AT, 7), next: days(AT, 14) }, shifted = days(AT, 21);
    await resumed(f, f.end, shifted);
    const codec = createNativeRenewalCodec(), store = createPostgresRenewalStore(env.runtime, codec, transaction);
    const rail = createPostgresSandboxRenewalRail(env.runtime, { scenario: "succeeded", now: () => shifted }), execute = vi.spyOn(rail, "execute");
    const lifecycle = createPostgresRetryLifecycleBinding({ executor: env.runtime, withTransaction: transaction,
      settlement: db => createPostgresRenewalSettlementPort(db, codec), correlate: wire => codec.decode(wire).cycle, failureTemplate: "failed", recoveryPath: "/recover" });
    const input = { store, settlement: lifecycle.settlement, failureHandoff: lifecycle.failureHandoff,
      inventory: createPostgresRenewalReservationPort(env.runtime), paymentRails: { resolve: (channel: string) => channel === "sandbox" ? rail : null },
      workerId: "pause-duration", policy: createSandboxRenewalPolicy(method) };
    expect((await store.listDue(500, f.end)).find(row => row.subscriptionId === f.subscription)).toBeUndefined();
    const due = (await store.listDue(500, shifted)).find(row => row.subscriptionId === f.subscription)!;
    expect(due.scheduledAt).toBe(shifted);
    expect(await runOneAutomaticSubscriptionRenewal(input, due, shifted)).toMatchObject({ status: "succeeded" });
    const operation = (await store.readRenewal(input.policy.identityKey(due)))!;
    expect(await runOneAutomaticSubscriptionRenewal(input, due, shifted)).toMatchObject({ status: "terminal_replay" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await env.owner.query("SELECT status FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1", [operation.operationId])).rows)
      .toEqual([{ status: "settled" }]);
    expect((await env.owner.query("SELECT status,scheduled_at FROM public.subscription_cycles WHERE subscription_id=$1 AND scheduled_at=$2", [f.subscription, shifted])).rows)
      .toEqual([{ status: "paid", scheduled_at: new Date(shifted) }]);
    expect((await env.owner.query("SELECT outcome FROM public.subscription_renewal_outcomes WHERE renewal_operation_id=$1 AND event_key=$2", [operation.operationId, `sandbox-observation:${operation.operationId}`])).rows)
      .toEqual([{ outcome: "succeeded" }]);
    const { request, created } = await deliver(operation.orderId!, shifted);
    expect((await spine.createShipment(request)).shipmentId).toBe(created.shipmentId);
    expect((await env.owner.query("SELECT status FROM public.fulfillment_shipments WHERE order_id=$1", [operation.orderId])).rows).toEqual([{ status: "delivered" }]);
    expect((await env.owner.query("SELECT next_cycle_at FROM public.subscriptions WHERE id=$1", [f.subscription])).rows)
      .toEqual([{ next_cycle_at: new Date(days(shifted, 14)) }]);
    expect(await run(days(shifted, 1))).toMatchObject({ resumed: 0, failed: 0 });
  });
  it("resumes an eligible paused subscription behind blocked ones under p_limit and checks method chargeability at p_now", async () => {
    const start = new Date(Date.now() - 86_400_000).toISOString();
    // 1. Blocked by expired method at p_now (while expires_at > wall-clock now()).
    const blockedByMethod = await paused(start, days(start, 14));
    await env.owner.query(
      `INSERT INTO public.payment_method_refs(client_id,subscription_id,provider_kind,method_kind,provider_method_ref,status,active,expires_at,consent_snapshot)
       VALUES($1,$2,'test','card',$3,'active',true,$4,'{"recurringModel":"O"}'::jsonb)`,
      [blockedByMethod.client, blockedByMethod.subscription, `pm:${blockedByMethod.subscription}`, days(start, 3)],
    );
    // 2. Blocked by open dunning case with an earlier ends_at.
    const blockedByDunning = await paused(start, days(start, 14));
    const openCycle = randomUUID();
    await env.owner.query(
      "UPDATE public.subscription_pause_windows SET ends_at=$2 WHERE id=$1",
      [blockedByDunning.window, days(blockedByDunning.start, 8)],
    );
    await env.owner.query(
      "INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,$3,'skipped')",
      [openCycle, blockedByDunning.subscription, days(blockedByDunning.start, -14)],
    );
    await env.owner.query(
      `INSERT INTO public.subscription_dunning_cases(subscription_id,client_id,cycle_id,status,retry_attempt,failure_class,failure_reason,idempotency_key)
       VALUES($1,$2,$3,'open',1,'soft_retryable','declined',$4)`,
      [blockedByDunning.subscription, blockedByDunning.client, openCycle, `dunning:${openCycle}`],
    );
    // 3. Eligible later paused subscription (ends_at = +9d), behind the two blocked rows.
    const eligible = await paused(start, days(start, 14));
    await env.owner.query(
      "UPDATE public.subscription_pause_windows SET ends_at=$2 WHERE id=$1",
      [eligible.window, days(eligible.start, 9)],
    );

    const runAt = days(start, 10);
    const diag = await createPostgresSubscriptionAutoResume(env.runtime).runWithDiagnostics(1, runAt);
    expect(diag).toEqual({
      ok: true,
      scanned: 3,
      resumed: 1,
      skippedRows: 2,
      failed: 0,
      blockReasons: {
        payment_method_not_chargeable: 1,
        open_dunning: 1,
      },
    });
    expect((await env.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [eligible.subscription])).rows[0].status).toBe("active");
    expect((await env.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [blockedByMethod.subscription])).rows[0].status).toBe("paused");
    expect((await env.owner.query("SELECT status FROM public.subscriptions WHERE id=$1", [blockedByDunning.subscription])).rows[0].status).toBe("paused");
  });
});
