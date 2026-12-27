import { describe, expect, it, vi } from "vitest";
import { createPostgresLifecycleMessages } from "../../src/subscriptions/postgresLifecycleMessages.js";
import { createPostgresSubscriptionWinback } from "../../src/subscriptions/postgresWinback.js";
import { runAtRiskNotices } from "../../src/subscriptions/postgresNoticeExtensions.js";
import type { SubscriptionQueryExecutor } from "../../src/subscriptions/postgresRenewalStore.js";

describe("createPostgresLifecycleMessages dispatch policy and error visibility", () => {
  it("binds configured dispatch.maxAttempts into the non-dunning source query and reports per-notice errors to onError", async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const unlocked: unknown[][] = [];
    const db: SubscriptionQueryExecutor = {
      async query(text, values) {
        queries.push({ text, values });
        if (text.includes("pg_advisory_unlock")) {
          unlocked.push(values ?? []);
          return { rows: [] };
        }
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (text.includes("WITH sources AS")) {
          return {
            rows: [{
              id: "evt-1",
              source: "event",
              subscription_id: "sub-1",
              client_id: "cli-1",
              kind: "subscription.activated",
              payload: {},
              outbox: false,
            }],
          };
        }
        if (text.includes("dunning_lifecycle_recipient")) {
          return { rows: [{ recipient: { email: "customer@example.test", firstName: "Alex", country: null } }] };
        }
        if (text.includes("communications_notification_control_enabled")) {
          return { rows: [{ enabled: true }] };
        }
        if (text.includes("communications_recipient_consent_state")) {
          return { rows: [{ state: "unknown" }] };
        }
        return { rows: [] };
      },
    };
    const sendError = new Error("transport timeout");
    const onError = vi.fn(() => {
      throw new Error("error sink failed");
    });
    const runner = createPostgresLifecycleMessages({
      dispatch: { leaseSeconds: 60, maxAttempts: 3, transientBackoffSeconds: 900 },
      withSession: (work) => work(db),
      delivery: {
        readReceipt: vi.fn().mockResolvedValue(null),
        send: vi.fn().mockRejectedValue(sendError),
      },
      bind: vi.fn().mockResolvedValue({
        recipientReference: "cli-1",
        templateReference: "subscription-created",
      }),
      onError,
    });

    const summary = await runner.run(10);
    expect(summary.failed).toBe(1);
    const sourcesQuery = queries.find((q) => q.text.includes("WITH sources AS"));
    expect(sourcesQuery).toBeDefined();
    expect(sourcesQuery!.text).toContain("COALESCE(r.attempt_count,0)<$3::integer");
    expect(sourcesQuery!.values?.[2]).toBe(3);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      { source: "event", id: "evt-1", subscriptionId: "sub-1" },
      sendError,
    );
    expect(unlocked).toHaveLength(1);
  });

  const failing = (id: string, daily: boolean) => ({ id, source: "event", subscription_id: `sub-${id}`, client_id: "cli-1",
    kind: "subscription.activated", payload: {}, outbox: false, daily });
  const heldRows = "to_jsonb(x.occurred_at)";
  const spreading = (rows: Record<string, unknown>[], extra: Record<string, unknown>) => {
    const queries: string[] = [], tried: string[] = [];
    const options = {
      withSession: (work: (db: never) => Promise<unknown>) => work({ async query(text: string, values?: unknown[]) {
        queries.push(text);
        if (text.includes("pg_try_advisory_lock")) { tried.push(String(values?.[0])); return { rows: [{ locked: false }] }; }
        return { rows: rows.filter(row => text.includes(heldRows) ? row.at : text.includes("AS stock_key") ? row.stock_key : text.includes("WITH sources AS") && !row.stock_key && !row.at) };
      } } as never),
      delivery: { readReceipt: vi.fn(), send: vi.fn() }, bind: vi.fn(), ...extra,
    } as unknown as Parameters<typeof createPostgresLifecycleMessages>[0];
    return { queries, tried, run: (limit: number) => createPostgresLifecycleMessages(options).run(limit) };
  };

  it("spreads retries only with current-state reconciliation and transport evidence", () => {
    for (const extra of [{}, { reconcileChanges: true }, { hasPriorAttempt: vi.fn() }]) {
      expect(() => spreading([], { spreadRetries: true, ...extra }).run(1)).toThrow("subscription_notice_options_invalid");
    }
  });

  it("holds a confirmation for its renewal terms only with current-state reconciliation, and counts the held ones", async () => {
    expect(() => spreading([], { requireEnrollmentTerms: true }).run(1)).toThrow("subscription_notice_options_invalid");
    const held = "FROM public.subscription_renewal_terms t WHERE t.subscription_id=s.id";
    const waiting = ["other", "own", "later"].map((name, day) => ({ subscription_id: name, at: `2026-01-0${day + 1}` }));
    const strict = spreading(waiting, { requireEnrollmentTerms: true, reconcileChanges: true, skipSubscription: async (id: string) => id === "other" });
    expect(await strict.run(1)).toMatchObject({ waitingForTerms: { count: 2, oldestAt: "2026-01-02" } });
    expect(strict.queries.find(text => text.includes("WITH sources AS"))).toContain(held);
    expect(strict.queries.filter(text => text.includes(heldRows) && text.includes(held))).toHaveLength(1);
    const plain = spreading([], { reconcileChanges: true });
    expect(await plain.run(1)).not.toHaveProperty("waitingForTerms");
    expect(plain.queries.filter(text => text.includes(held))).toEqual([]);
  });

  it("keeps the order and the final attempt limit without the option", async () => {
    const host = spreading([], { reconcileChanges: true, hasPriorAttempt: vi.fn() });
    await host.run(1);
    expect(host.queries.filter(text => text.includes("interval '1 day'") || text.includes("available_at") || text.includes("md5("))).toEqual([]);
  });

  it("gives the place of a daily try with unclear transport evidence to the next notice", async () => {
    const onError = vi.fn(), unavailable = new Error("evidence_unavailable");
    const hasPriorAttempt = vi.fn(async (key: string) => { if (key.endsWith("broken")) throw unavailable; return key.endsWith(":sent"); });
    const host = spreading([failing("broken", true), failing("sent", true), failing("unsent", true), failing("quick", false)],
      { spreadRetries: true, reconcileChanges: true, hasPriorAttempt, onError });
    expect(await host.run(1)).toMatchObject({ failed: 1, busy: 1 });
    expect(host.tried).toEqual(["subscription-notice:event:unsent"]);
    expect(onError).toHaveBeenCalledExactlyOnceWith({ source: "event", id: "broken", subscriptionId: "sub-broken" }, unavailable);
  });

  it("gives stock notices the same new order, daily try and evidence check", async () => {
    const stock = (name: string) => ({ ...failing(name, true), kind: "subscription_stock_wait.started", stock_key: `subscription_stock_wait:${name}:started` });
    const host = spreading([stock("sent"), stock("unsent")], { spreadRetries: true, reconcileChanges: true,
      hasPriorAttempt: async (key: string) => key.includes(":sent:") });
    await host.run(1);
    expect(host.tried).toEqual(["subscription_stock_wait:unsent:started"]);
    const query = host.queries.find(text => text.includes("AS stock_key"));
    expect(query).toContain("ORDER BY md5(e.id::text||now()::text)");
    expect(query).toContain("e.created_at>now()-interval '30 days'");
  });

  it.each([
    ["the option, reconciliation and the decision function", { reconcileChanges: true, reportDeclinedRenewals: true }, true, true],
    ["no option", { reconcileChanges: true }, true, false],
    ["no reconciliation", { reportDeclinedRenewals: true }, true, false],
    ["an older database without the decision function", { reconcileChanges: true, reportDeclinedRenewals: true }, false, false],
  ])("reads declined renewals with %s", async (_name, options, installed, read) => {
    const queries: string[] = [];
    await createPostgresLifecycleMessages({ ...options, bind: vi.fn(), delivery: { readReceipt: vi.fn(), send: vi.fn() },
      withSession: work => work({ async query(text) {
        queries.push(text);
        return { rows: /^SELECT EXISTS \(SELECT FROM pg_catalog/.test(text) ? [{ decision_installed: installed }] : [] };
      } }) }).run();
    expect(queries.find(text => text.includes("WITH sources AS"))?.includes("'subscription.renewal_declined'")).toBe(read);
    // The payment result can only be judged by the installed function.
    expect(queries.some(text => text.includes("subscription_retry_decision("))).toBe(read);
  });

  it("checks communications_notification_control_enabled at most once in runAtRiskNotices regardless of batch size", async () => {
    const policy = {
      renewalMinSeconds: 3600,
      renewalMaxSeconds: 86400,
      ordinaryFreshnessSeconds: 3600,
      starterFreshnessSeconds: 3600,
      pauseWindowSeconds: 86400,
      atRiskMinDays: 1,
      atRiskMaxDays: 7,
      atRiskMaxDaysPerCause: 3,
      operatorLeaseSeconds: 60,
      operatorMaxAttempts: 3,
      operatorHorizonSeconds: 3600,
      operatorTransientBackoffSeconds: 60,
    };

    const runCase = async (count: number, enabled: boolean) => {
      const candidates = Array.from({ length: count }, (_, i) => ({
        subscription_id: `50000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        client_id: `60000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        health_state: i % 2 === 0 ? "method_missing" : "mandate_not_chargeable_unattended",
        renewal_at: "2026-11-10T10:00:00.000000Z",
      }));
      const querySpy = vi.fn(async (text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> => {
        if (text.includes("dunning_lifecycle_scan_at_risk_page_service")) return { rows: values?.[3] === null ? candidates : [] };
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (text.includes("SELECT DISTINCT n.payload->>'renewalDay'")) return { rows: [] };
        if (text.includes("dunning_lifecycle_recipient")) return { rows: [{ recipient: { email: "customer@example.test", firstName: "Alex", country: null } }] };
        if (text.includes("FROM public.subscription_events")) return { rows: [{ id: "evt-legacy" }] };
        if (text.includes("communications_notification_control_enabled")) return { rows: [{ enabled }] };
        return { rows: [] };
      });
      const result = { sent: 0, replayed: 0, requeued: 0, failed: 0, skipped: 0, busy: 0, stale: 0 };
      await runAtRiskNotices({
        withSession: work => work({ query: querySpy }),
        delivery: {
          readReceipt: vi.fn(async () => null),
          send: vi.fn(async () => ({ state: "accepted" as const, deliveryReference: "ref-1" })),
        },
        bind: vi.fn(async () => ({ recipientReference: "cli", templateReference: "subscription-renewal-at-risk" })),
      }, { query: querySpy }, Math.max(1, count), policy, result);
      const controlQueries = querySpy.mock.calls.filter(([sql]) => sql.includes("communications_notification_control_enabled"));
      return { result, controlCalls: controlQueries.length };
    };

    const empty = await runCase(0, true);
    expect(empty.controlCalls).toBe(0);
    expect(empty.result.sent).toBe(0);

    const smallEnabled = await runCase(3, true);
    const largeEnabled = await runCase(10, true);
    expect(smallEnabled.controlCalls).toBe(1);
    expect(largeEnabled.controlCalls).toBe(1);
    expect(smallEnabled.result.sent).toBe(3);
    expect(largeEnabled.result.sent).toBe(10);

    const smallDisabled = await runCase(3, false);
    const largeDisabled = await runCase(10, false);
    expect(smallDisabled.controlCalls).toBe(1);
    expect(largeDisabled.controlCalls).toBe(1);
    expect(smallDisabled.result.skipped).toBe(3);
    expect(largeDisabled.result.skipped).toBe(10);
  });

  it("stops runAtRiskNotices at limit attempts when pages hold more sendable rows than the remaining budget", async () => {
    const policy = {
      renewalMinSeconds: 3600, renewalMaxSeconds: 86400, ordinaryFreshnessSeconds: 3600, starterFreshnessSeconds: 3600,
      pauseWindowSeconds: 86400, atRiskMinDays: 1, atRiskMaxDays: 7, atRiskMaxDaysPerCause: 3, operatorLeaseSeconds: 60,
      operatorMaxAttempts: 3, operatorHorizonSeconds: 3600, operatorTransientBackoffSeconds: 60,
    };
    const row = (i: number) => ({
      subscription_id: `50000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      client_id: `60000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      health_state: "method_missing", renewal_at: "2026-11-10T10:00:00.000000Z",
    });
    // Pages are full, so the runner keeps reading; one skipped row on the first
    // page moves the cap mid-page onto the second, with more rows still offered.
    const pages = [[{ ...row(1), health_state: "healthy" }, row(2), row(3)],
      [row(4), row(5), row(6)], [row(7), row(8), row(9)]];
    let page = 0;
    const query = vi.fn(async (text: string): Promise<{ rows: Record<string, unknown>[] }> => {
      if (text.includes("dunning_lifecycle_scan_at_risk_page_service")) return { rows: pages[page++] ?? [] };
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
      if (text.includes("SELECT DISTINCT n.payload->>'renewalDay'")) return { rows: [] };
      if (text.includes("dunning_lifecycle_recipient")) return { rows: [{ recipient: { email: "customer@example.test", firstName: null, country: null } }] };
      if (text.includes("FROM public.subscription_events")) return { rows: [{ id: "evt-legacy" }] };
      if (text.includes("communications_notification_control_enabled")) return { rows: [{ enabled: true }] };
      return { rows: [] };
    });
    const send = vi.fn(async () => ({ state: "accepted" as const, deliveryReference: "ref-1" }));
    const result = { sent: 0, replayed: 0, requeued: 0, failed: 0, skipped: 0, busy: 0, stale: 0 };
    await runAtRiskNotices({
      withSession: work => work({ query }),
      delivery: { readReceipt: vi.fn(async () => null), send },
      bind: vi.fn(async () => ({ recipientReference: "cli", templateReference: "subscription-renewal-at-risk" })),
    }, { query }, 3, policy, result);
    expect(result).toMatchObject({ sent: 3, skipped: 1, failed: 0, requeued: 0 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(page).toBe(2);
  });

  it("caches recipient, notification control, and consent lookups within a single run without merging SQL queries", async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const db: SubscriptionQueryExecutor = {
      async query(text, values) {
        queries.push({ text, values });
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (text.includes("subscription_dunning_claim_batch")) {
          return {
            rows: [{
              id: "dun-1",
              subscription_id: "sub-3",
              recipient_ref: "cli-1",
              recipient_kind: "customer",
              notification_kind: "payment_failed",
              retry_attempt: 1,
              claim_token: "claim-1",
              payload: {},
            }],
          };
        }
        if (text.includes("FROM public.subscription_dunning_notifications")) {
          return { rows: [{ id: "dun-1" }] };
        }
        if (text.includes("subscription_dunning_mark_sent")) {
          return { rows: [{ ok: true }] };
        }
        if (text.includes("WITH sources AS")) {
          return {
            rows: [
              {
                id: "evt-1",
                source: "event",
                subscription_id: "sub-1",
                client_id: "cli-1",
                kind: "subscription.activated",
                payload: {},
                outbox: false,
              },
              {
                id: "evt-2",
                source: "event",
                subscription_id: "sub-1",
                client_id: "cli-1",
                kind: "subscription.activated",
                payload: {},
                outbox: false,
              },
              {
                id: "evt-3",
                source: "event",
                subscription_id: "sub-2",
                client_id: "cli-2",
                kind: "subscription.activated",
                payload: {},
                outbox: false,
              },
              {
                id: "evt-4",
                source: "event",
                subscription_id: "sub-1",
                client_id: "cli-1",
                kind: "subscription.customer_self_service.pause",
                payload: {},
                outbox: false,
              },
            ],
          };
        }
        if (text.includes("dunning_lifecycle_recipient")) {
          const clientId = String(values?.[0]);
          if (clientId === "cli-1") {
            return { rows: [{ recipient: { email: "one@example.test", firstName: "One", country: null } }] };
          }
          if (clientId === "cli-2") {
            return { rows: [{ recipient: { email: "two@example.test", firstName: "Two", country: null } }] };
          }
          return { rows: [{ recipient: null }] };
        }
        if (text.includes("communications_notification_control_enabled")) {
          return { rows: [{ enabled: true }] };
        }
        if (text.includes("communications_recipient_consent_state")) {
          return { rows: [{ state: "unknown" }] };
        }
        return { rows: [] };
      },
    };

    const runner = createPostgresLifecycleMessages({
      withSession: (work) => work(db),
      delivery: {
        readReceipt: vi.fn().mockResolvedValue(null),
        send: vi.fn().mockResolvedValue({ state: "accepted" as const, deliveryReference: "ref-1" }),
      },
      bind: vi.fn().mockResolvedValue({
        recipientReference: "cli",
        templateReference: "tpl",
      }),
    });

    const firstRun = await runner.run(25);
    expect(firstRun.sent).toBe(5);

    const recipientCalls = queries.filter((q) => q.text.includes("dunning_lifecycle_recipient"));
    const controlCalls = queries.filter((q) => q.text.includes("communications_notification_control_enabled"));
    const consentCalls = queries.filter((q) => q.text.includes("communications_recipient_consent_state"));

    expect(recipientCalls.map((q) => q.values?.[0])).toEqual(["cli-1", "cli-2"]);
    expect(controlCalls.map((q) => (q.values?.[0] as string[])[1])).toEqual([
      "subscription-payment-failed-1",
      "subscription-welcome",
      "subscription-paused",
    ]);
    expect(consentCalls.map((q) => (q.values?.[1] as string[])[0])).toEqual([
      "subscription_dunning",
      "transactional",
      "transactional",
    ]);

    // Caches must be run-scoped and not persist across separate run() calls.
    queries.length = 0;
    const secondRun = await runner.run(25);
    expect(secondRun.sent).toBe(5);
    expect(queries.filter((q) => q.text.includes("dunning_lifecycle_recipient"))).toHaveLength(2);
    expect(queries.filter((q) => q.text.includes("communications_notification_control_enabled"))).toHaveLength(3);
    expect(queries.filter((q) => q.text.includes("communications_recipient_consent_state"))).toHaveLength(3);
  });

  it("caches null recipients and disabled template slugs within a run", async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const db: SubscriptionQueryExecutor = {
      async query(text, values) {
        queries.push({ text, values });
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (text.includes("WITH sources AS")) {
          return {
            rows: [
              {
                id: "evt-1",
                source: "event",
                subscription_id: "sub-1",
                client_id: "cli-missing",
                kind: "subscription.activated",
                payload: {},
                outbox: false,
              },
              {
                id: "evt-2",
                source: "event",
                subscription_id: "sub-2",
                client_id: "cli-missing",
                kind: "subscription.activated",
                payload: {},
                outbox: false,
              },
            ],
          };
        }
        if (text.includes("dunning_lifecycle_recipient")) {
          return { rows: [{ recipient: null }] };
        }
        if (text.includes("communications_notification_control_enabled")) {
          return { rows: [{ enabled: false }] };
        }
        return { rows: [] };
      },
    };

    const runner = createPostgresLifecycleMessages({
      withSession: (work) => work(db),
      delivery: {
        readReceipt: vi.fn().mockResolvedValue(null),
        send: vi.fn(),
      },
      bind: vi.fn(),
    });

    const summary = await runner.run(10);
    expect(summary.skipped).toBe(2);
    expect(queries.filter((q) => q.text.includes("dunning_lifecycle_recipient"))).toHaveLength(1);
    expect(queries.filter((q) => q.text.includes("communications_notification_control_enabled"))).toHaveLength(1);
    expect(queries.filter((q) => q.text.includes("communications_recipient_consent_state"))).toHaveLength(0);
  });

  it("skipSubscription leaves the messages of a subscription untouched", async () => {
    const texts: string[] = [];
    const candidate = { idempotency_key: "winback-1", fingerprint: "f", subscription_id: "sub-other", client_id: "cli-1", email: "buyer@example.test", status: "queued" };
    let scans = 0;
    const warning = { subscription_id: "sub-other", client_id: "cli-1", health_state: "method_missing", renewal_at: "2999-12-26T00:00:00.000000Z", next_cycle_at: "2999-12-26" };
    const notice = { id: "evt-1", source: "event", subscription_id: "sub-other", client_id: "cli-1", kind: "subscription.activated", payload: {}, outbox: false };
    const late = { id: "late-1", claim_token: "token-1", subscription_id: "sub-other", recipient_kind: "customer" }, given: unknown[] = [];
    const db: SubscriptionQueryExecutor = {
      async query(text, values) {
        texts.push(text);
        // Written after the list of the skipped ones, so the claim takes it.
        if (text.includes("subscription_dunning_claim_batch(")) return { rows: [late] };
        if (text.includes("attempt_count=attempt_count-1")) given.push(values);
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        if (text.includes("WITH sources AS")) return { rows: [notice] };
        if (text.includes("subscriber_retention_plan_due")) return { rows: [{ plan: {} }] };
        if (text.includes("dunning_lifecycle_scan_at_risk_page_service")) return { rows: scans++ ? [] : [warning] };
        if (text.includes("SELECT i.idempotency_key,i.fingerprint")) return { rows: [candidate] };
        return { rows: [] };
      },
    };
    const skipSubscription = vi.fn(async (id: string) => id === "sub-other");
    const delivery = { readReceipt: vi.fn().mockResolvedValue(null), send: vi.fn() }, bind = vi.fn();
    const options = { withSession: <T>(work: (session: SubscriptionQueryExecutor) => Promise<T>) => work(db), skipSubscription, delivery, bind };
    expect(await createPostgresLifecycleMessages(options).run(10)).toMatchObject({ sent: 0, failed: 0, skipped: 2 });
    expect(given).toEqual([["late-1", "token-1"]]);
    expect(await createPostgresSubscriptionWinback(options).run(10)).toMatchObject({ sent: 0, failed: 0, scanned: 0 });
    expect(skipSubscription).toHaveBeenCalledTimes(4);
    expect([delivery.readReceipt, delivery.send, bind].map((call) => call.mock.calls.length)).toEqual([0, 0, 0]);
    expect(texts.filter((text) => text.includes("pg_try_advisory_lock"))).toEqual([]);
  });

  it("drains revoked-method notices outside the at-risk window when installed and skips already-notified renewal days", async () => {
    const subId = "50000000-0000-4000-8000-000000000099";
    const clientId = "60000000-0000-4000-8000-000000000099";
    const sentDays = new Set<string>();
    const send = vi.fn(async () => ({ state: "accepted" as const, deliveryReference: "ref-revoked-1" }));
    const querySpy = vi.fn(async (text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> => {
      if (text.includes("dunning_lifecycle_scan_revoked_method_notices_service") && text.includes("EXISTS")) {
        return { rows: [{ installed: true }] };
      }
      if (text.includes("dunning_lifecycle_scan_revoked_method_notices_service")) {
        return {
          rows: values?.[1] === null
            ? [{ subscription_id: subId, client_id: clientId, health_state: "method_missing", renewal_at: "2029-11-10T10:00:00.000000Z" }]
            : [],
        };
      }
      if (text.includes("dunning_lifecycle_scan_at_risk_page_service")) {
        return {
          rows: values?.[3] === null
            ? [{ subscription_id: subId, client_id: clientId, health_state: "method_missing", renewal_at: "2029-11-10T10:00:00.000000Z" }]
            : [],
        };
      }
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
      if (text.includes("SELECT DISTINCT n.payload->>'renewalDay'")) {
        return { rows: [...sentDays].map((day) => ({ day })) };
      }
      if (text.includes("dunning_lifecycle_recipient")) {
        return { rows: [{ recipient: { email: "customer@example.test", firstName: "Alex", country: null } }] };
      }
      if (text.includes("FROM public.subscription_events")) {
        sentDays.add("2029-11-10");
        return { rows: [{ id: "evt-revoked-1" }] };
      }
      if (text.includes("communications_notification_control_enabled")) return { rows: [{ enabled: true }] };
      return { rows: [] };
    });

    const result = { sent: 0, replayed: 0, requeued: 0, failed: 0, skipped: 0, busy: 0, stale: 0 };
    await runAtRiskNotices({
      withSession: (work) => work({ query: querySpy }),
      delivery: { readReceipt: vi.fn(async () => null), send },
      bind: vi.fn(async () => ({ recipientReference: "cli", templateReference: "subscription-renewal-at-risk" })),
    }, { query: querySpy }, 5, {
      upcomingLeadHours: 72,
      retryLeadHours: 0,
      pauseReminderLeadHours: 72,
      pauseWindowSeconds: 86400,
      atRiskMinDays: 2,
      atRiskMaxDays: 5,
      atRiskMaxDaysPerCause: 3,
      operatorLeaseSeconds: 60,
      operatorMaxAttempts: 3,
      operatorHorizonSeconds: 3600,
      operatorTransientBackoffSeconds: 60,
    }, result);

    expect(result.sent).toBe(1);
    expect(result.skipped).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
