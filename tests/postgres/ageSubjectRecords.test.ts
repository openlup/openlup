import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asPostgresSqlExecutor } from "@openlup/platform/data";
import { agePostgresSubjectRecords } from "@openlup/platform/storefront/testing";
import { dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { ownerDraft, seedGovernedDraft, type GovernedFixture } from "./catalogAdmissionOwnerWrite.fixture.js";
import { lifecycleInstallation, type LifecycleInstallation } from "./subscriptionLifecycleClosureFixture.js";

let store: LifecycleInstallation | undefined;
let fixture: GovernedFixture | undefined;
let hasDocker = false;

beforeAll(async () => {
  hasDocker = await dockerAvailable();
  if (!hasDocker) return;
  store = await lifecycleInstallation("qualified-v2", { freshCluster: true });
  fixture = await seedGovernedDraft(store.owner, { product: 3, shipping: 7 });
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await store?.close();
}, postgresTeardownTimeoutMs);

it("ages subject subscriptions, cycles, occurrences, dunning, and mutable order timestamps without breaking governed orders or pause currency", async () => {
  if (!hasDocker || !store || !fixture) return;

  const owner = store.owner;
  const clientId = fixture.original.clientId;
  const email = fixture.original.contact.email;
  const order = await ownerDraft(owner, fixture);

  const subscriptionId = randomUUID();
  const cycleId = randomUUID();
  const occurrenceKey = randomUUID();
  const dunningId = randomUUID();
  const eventId = randomUUID();
  const pauseId = randomUUID();

  const t0 = new Date("2030-03-10T12:00:00.000Z");
  const nextCycle = new Date("2030-04-07T12:00:00.000Z");
  const retryAt = new Date("2030-03-12T12:00:00.000Z");
  const pauseEnd = new Date("2030-03-24T12:00:00.000Z");
  const shiftSeconds = 86_400;
  const expectedShifted = (date: Date) => date.getTime() - shiftSeconds * 1000;

  const orderBefore = (await owner.query(
    `SELECT created_at, updated_at FROM public.commerce_orders WHERE id = $1`,
    [order.id],
  )).rows[0]!;

  await owner.query(
    `INSERT INTO public.subscriptions (id, client_id, status, cadence_days, next_cycle_at, started_at, created_at, updated_at)
     VALUES ($1, $2, 'paused', 28, $3, $4, $4, $4)`,
    [subscriptionId, clientId, nextCycle, t0],
  );
  await owner.query(
    `INSERT INTO public.subscription_cycles (id, subscription_id, scheduled_at, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'planned', $4, $4)`,
    [cycleId, subscriptionId, nextCycle, t0],
  );
  await owner.query(
    `INSERT INTO public.subscription_cycle_occurrences (
       cycle_key, subscription_id, client_id, original_anchor_at, effective_due_at,
       cadence_seconds, rail, lifecycle, is_current
     ) VALUES ($1, $2, $3, $4, $4, 2419200, 'v3', 'paused', true)`,
    [occurrenceKey, subscriptionId, clientId, nextCycle],
  );
  await owner.query(
    `INSERT INTO public.subscription_dunning_cases (
       id, subscription_id, cycle_id, client_id, status, retry_attempt, next_retry_at,
       idempotency_key, opened_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'open', 1, $5, $6, $7, $7)`,
    [dunningId, subscriptionId, cycleId, clientId, retryAt, `dun-${dunningId}`, t0],
  );
  await owner.query(
    `INSERT INTO public.subscription_events (id, subscription_id, event_type, idempotency_key, occurred_at, created_at)
     VALUES ($1, $2, 'subscription.customer_self_service.pause', $3, $4, $4)`,
    [eventId, subscriptionId, `evt-${eventId}`, t0],
  );
  await owner.query(
    `INSERT INTO public.subscription_pause_windows (
       id, subscription_id, pause_preset, starts_at, ends_at, idempotency_key, event_id, created_at, updated_at
     ) VALUES ($1, $2, '2_weeks', $3, $4, $5, $6, $3, $3)`,
    [pauseId, subscriptionId, t0, pauseEnd, `pause-${pauseId}`, eventId],
  );

  const session = await owner.connect();
  let result: Awaited<ReturnType<typeof agePostgresSubjectRecords>>;
  try {
    result = await agePostgresSubjectRecords(asPostgresSqlExecutor(session), {
      subjectEmail: email.toUpperCase(),
      shiftSeconds,
      confirmDisposable: true,
    });
  } finally {
    session.release();
  }

  expect(result).toEqual({
    clientId,
    shiftedSeconds: shiftSeconds,
    updatedSubscriptions: 1,
    updatedOrders: 1,
    updatedDunningCases: 1,
  });

  const subRow = (await owner.query(
    `SELECT started_at, next_cycle_at, created_at, updated_at FROM public.subscriptions WHERE id = $1`,
    [subscriptionId],
  )).rows[0]!;
  expect(new Date(subRow.started_at).getTime()).toBe(expectedShifted(t0));
  expect(new Date(subRow.next_cycle_at).getTime()).toBe(expectedShifted(nextCycle));
  expect(new Date(subRow.created_at).getTime()).toBe(expectedShifted(t0));
  expect(new Date(subRow.updated_at).getTime()).toBe(expectedShifted(t0));

  const cycleRow = (await owner.query(
    `SELECT scheduled_at FROM public.subscription_cycles WHERE id = $1`,
    [cycleId],
  )).rows[0]!;
  expect(new Date(cycleRow.scheduled_at).getTime()).toBe(expectedShifted(nextCycle));

  const occRow = (await owner.query(
    `SELECT original_anchor_at, effective_due_at FROM public.subscription_cycle_occurrences WHERE cycle_key = $1`,
    [occurrenceKey],
  )).rows[0]!;
  expect(new Date(occRow.original_anchor_at).getTime()).toBe(expectedShifted(nextCycle));
  expect(new Date(occRow.effective_due_at).getTime()).toBe(expectedShifted(nextCycle));

  const dunRow = (await owner.query(
    `SELECT opened_at, next_retry_at, updated_at FROM public.subscription_dunning_cases WHERE id = $1`,
    [dunningId],
  )).rows[0]!;
  expect(new Date(dunRow.opened_at).getTime()).toBe(expectedShifted(t0));
  expect(new Date(dunRow.next_retry_at).getTime()).toBe(expectedShifted(retryAt));
  expect(new Date(dunRow.updated_at).getTime()).toBe(expectedShifted(t0));

  const orderAfter = (await owner.query(
    `SELECT created_at, updated_at FROM public.commerce_orders WHERE id = $1`,
    [order.id],
  )).rows[0]!;
  expect(new Date(orderAfter.created_at).getTime()).toBe(new Date(orderBefore.created_at).getTime());
  expect(new Date(orderAfter.updated_at).getTime()).toBe(expectedShifted(new Date(orderBefore.updated_at)));

  const pauseCurrent = (await owner.query(
    `SELECT public.subscription_pause_window_is_current(w) AS is_current FROM public.subscription_pause_windows w WHERE w.id = $1`,
    [pauseId],
  )).rows[0]!;
  expect(pauseCurrent.is_current).toBe(true);
}, postgresSetupTimeoutMs);
