import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { VercelRequest } from "../_lib/types/vercel.js";
import type { SupabaseDataGatewayEnv } from "../adapters/supabase/dataGatewayClientFactory.js";
import { runCronAudit } from "./cronAudit.js";
import { buildCronAudit } from "./cronAuditReport.js";
import { summarizeDelayedFeedback, summarizeDhlRows, summarizeRetiredRewardEvidence } from "./cronAuditSummaries.js";
import type { SupabaseClientLike } from "./cronAuditTypes.js";
import type { DataGatewayPort } from "../../src/domains/platform-runtime/ports.js";

function request(headers: Record<string, string> = {}, method = "GET", query = {}): VercelRequest {
  return {
    method,
    headers,
    query,
  } as VercelRequest;
}

describe("ops cron audit route", () => {
  it("keeps the ops route on the DataGatewayPort boundary", () => {
    const source = readFileSync("server/ops/cronAudit.ts", "utf8");

    expect(source).not.toContain("@supabase/supabase-js");
    expect(source).not.toMatch(/\bcreateClient\s*\(/);
    expect(source).toContain("createSupabaseDataGateway");
    expect(source).toContain("readSupabaseDataGatewayEnv");
    expect(source).toContain(".asService(");
  });

  it("fails closed when CRON_SECRET is missing", async () => {
    const gateway = gatewayFactory({});

    await expect(runCronAudit(request(), {}, new Date(), gateway.factory)).resolves.toEqual({
      status: 500,
      body: { ok: false, error: "cron_secret_not_configured" },
    });
    expect(gateway.factory).not.toHaveBeenCalled();
  });

  it("rejects requests without the bearer secret", async () => {
    const gateway = gatewayFactory({});

    await expect(
      runCronAudit(
        request({ authorization: "Bearer wrong" }),
        { CRON_SECRET: "cron-secret", SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role" },
        new Date(),
        gateway.factory,
      ),
    ).resolves.toEqual({
      status: 401,
      body: { ok: false, error: "unauthorized" },
    });
    expect(gateway.factory).not.toHaveBeenCalled();
  });

  it("requires service role config after auth succeeds", async () => {
    const gateway = gatewayFactory({});

    await expect(
      runCronAudit(
        request({ authorization: "Bearer cron-secret" }),
        { CRON_SECRET: "cron-secret", SUPABASE_URL: "https://example.supabase.co" },
        new Date(),
        gateway.factory,
      ),
    ).resolves.toEqual({
      status: 500,
      body: { ok: false, error: "supabase_service_role_not_configured" },
    });
    expect(gateway.factory).not.toHaveBeenCalled();
  });

  it("runs authorized audit work through asService", async () => {
    const client = cronAuditClient();
    const gateway = gatewayFactory(client);

    const result = await runCronAudit(
      request({ authorization: "Bearer cron-secret" }, "GET", { lookbackHours: "24" }),
      {
        CRON_SECRET: "cron-secret",
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role",
      },
      new Date("2026-06-02T12:00:00.000Z"),
      gateway.factory,
    );

    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(result.body.lookbackHours).toBe(24);
    expect(result.body.rewardConfirmation).toEqual({
      mode: "retired_no_send",
      expectedOutboxStatus: "processed",
      expectedDeliveryStatus: "skipped",
      expectedSkipReason: "tester_program_retired_no_egress",
      completedFeedbackRows: 0,
      outboxRows: 0,
      retirementRows: 0,
      legacyTerminalRows: 0,
      legacyProviderSuccessCount: 0,
      legacyAmbiguousCount: 0,
      legacyDiscardedCount: 0,
      deliveryRows: 0,
      backlogCount: 0,
      invalidOutboxCount: 0,
      missingDeliveryCount: 0,
      invalidDeliveryCount: 0,
      forbiddenProviderEvidenceCount: 0,
      missingRewardConfirmationCount: 0,
      sentCount: 0,
      ok: true,
    });
    expect(gateway.factory).toHaveBeenCalledWith({
      url: "https://example.supabase.co",
      anonKey: "",
      serviceRoleKey: "service-role",
    });
    expect(gateway.asService).toHaveBeenCalledTimes(1);
  });

  it("reads retired reward truth from the outbox and delivery ledgers without email_sends", () => {
    const report = readFileSync("server/ops/cronAuditReport.ts", "utf8");
    const types = readFileSync("server/ops/cronAuditTypes.ts", "utf8");

    expect(report).not.toContain('"reward_confirmation_sends"');
    expect(report).toContain('table<RewardOutboxAuditRow>(client, "outbox_events")');
    expect(report).toContain('table<RewardDeliveryAuditRow>(client, "communication_email_deliveries")');
    expect(report).not.toContain('.is("processed_at", null)');
    expect(report).not.toContain('table<EmailSendRow>(client, "email_sends").eq("template_slug", RETIRED_REWARD_TEMPLATE)');
    expect(types).not.toContain('"reward-confirmation",');
  });

  it("accepts only processed/skipped reward evidence with no provider trace", () => {
    expect(summarizeRetiredRewardEvidence({
      completedFeedbackRows: [{ id: "feedback-1", tester_id: "tester-1", hash: null, submitted_at: null }],
      recentOutboxRows: [{ id: "event-1", aggregate_id: "tester-1", status: "processed", processed_at: "2026-06-02T00:00:00Z", metadata: { skipped: "tester_program_retired_no_egress" }, payload: { feedbackId: "feedback-1" } }],
      unresolvedOutboxRows: [],
      deliveryRows: [{ outbox_event_id: "event-1", status: "skipped", last_error_code: "tester_program_retired_no_egress", provider_kind: null, provider_message_id: null, email_send_id: null, sent_at: null, delivered_at: null, metadata: {} }],
    })).toMatchObject({ ok: true, backlogCount: 0, forbiddenProviderEvidenceCount: 0 });
  });

  it("flags reward backlog, bad terminal state, and forbidden provider evidence", () => {
    expect(summarizeRetiredRewardEvidence({
      completedFeedbackRows: [{ id: "feedback-missing", tester_id: "tester-1", hash: null, submitted_at: null }],
      recentOutboxRows: [{ id: "discarded", aggregate_id: "tester-3", status: "discarded", processed_at: null, metadata: { skipped: "tester_program_retired_no_egress" }, payload: { feedbackId: "feedback-3" } }],
      unresolvedOutboxRows: [{ id: "pending", aggregate_id: "tester-2", status: "pending", processed_at: null, metadata: {}, payload: { feedbackId: "feedback-2" } }],
      deliveryRows: [{ outbox_event_id: "discarded", status: "sent", last_error_code: null, provider_kind: "resend", provider_message_id: "re-1", email_send_id: "send-1", sent_at: "2026-06-02T00:00:00Z", delivered_at: null, metadata: {} }],
    })).toMatchObject({
      ok: false,
      backlogCount: 1,
      invalidOutboxCount: 1,
      missingDeliveryCount: 0,
      invalidDeliveryCount: 1,
      forbiddenProviderEvidenceCount: 1,
      missingRewardConfirmationCount: 1,
    });
  });

  it("catches old unresolved work but ignores legitimate pre-retirement sent history", () => {
    const result = summarizeRetiredRewardEvidence({
      completedFeedbackRows: [],
      recentOutboxRows: [{ id: "legacy-sent", aggregate_id: "tester-1", status: "processed", processed_at: "2026-05-01T00:00:00Z", metadata: { resendId: "re-old" }, payload: { feedbackId: "feedback-old" } }],
      unresolvedOutboxRows: [{ id: "old-pending", aggregate_id: "tester-2", status: "pending", processed_at: "2026-05-01T00:00:00Z", metadata: {}, payload: { feedbackId: "feedback-pending" } }],
      deliveryRows: [],
    });

    expect(result).toMatchObject({
      ok: false,
      backlogCount: 1,
      retirementRows: 0,
      legacyTerminalRows: 1,
      legacyProviderSuccessCount: 1,
      forbiddenProviderEvidenceCount: 0,
    });
  });

  it("reports legacy terminal truth without a false retirement failure", () => {
    const legacy = (id: string, status: string, metadata: Record<string, unknown>) => ({
      id, aggregate_id: `tester-${id}`, status, processed_at: "2026-05-01T00:00:00Z",
      metadata, payload: { feedbackId: `feedback-${id}` },
    });
    const result = summarizeRetiredRewardEvidence({
      completedFeedbackRows: [],
      recentOutboxRows: [
        legacy("provider", "processed", { resendId: "re-old" }),
        legacy("ambiguous", "processed", { acceptedWithoutProviderId: true }),
        legacy("discarded", "discarded", { discardReason: "resend_idempotency_window_expired_manual_review" }),
      ],
      unresolvedOutboxRows: [], deliveryRows: [],
    });

    expect(result).toMatchObject({
      ok: true, retirementRows: 0, legacyTerminalRows: 3,
      legacyProviderSuccessCount: 1, legacyAmbiguousCount: 1, legacyDiscardedCount: 1,
      forbiddenProviderEvidenceCount: 0,
    });
  });
});

describe("ops cron audit summaries", () => {
  it("reports the next delayed feedback action without skipping ahead", () => {
    const now = new Date("2026-06-02T12:00:00.000Z");
    const result = summarizeDelayedFeedback({
      now,
      testers: [
        {
          id: "tester-mid",
          status: "delivered",
          delivered_at: "2026-05-30T12:00:00.000Z",
          email_sequence_paused: false,
        },
        {
          id: "tester-final",
          status: "feedback_mid",
          delivered_at: "2026-05-27T12:00:00.000Z",
          email_sequence_paused: false,
        },
        {
          id: "tester-missing-hash",
          status: "delivered",
          delivered_at: "2026-05-28T12:00:00.000Z",
          email_sequence_paused: false,
        },
      ],
      feedbackRows: [
        { tester_id: "tester-mid", hash: "hash-mid", submitted_at: null },
        { tester_id: "tester-final", hash: "hash-final", submitted_at: null },
        { tester_id: "tester-missing-hash", hash: null, submitted_at: null },
      ],
      sends: [
        {
          id: "send-mid",
          tester_id: "tester-final",
          template_slug: "feedback-mid",
          status: "sent",
          sent_at: "2026-05-29T12:00:00.000Z",
          resend_id: "resend-mid",
        },
      ],
    });

    expect(result.nextActionCounts).toEqual({
      "feedback-mid": 1,
      "feedback-final": 1,
    });
    expect(result.missingFeedbackHashCount).toBe(1);
    expect(result.alreadySubmittedCount).toBe(0);
  });

  it("reports already-submitted feedback without scheduling another prompt", () => {
    const result = summarizeDelayedFeedback({
      now: new Date("2026-06-08T12:00:00.000Z"),
      testers: [
        {
          id: "tester-submitted",
          status: "feedback_mid",
          delivered_at: "2026-06-01T12:00:00.000Z",
          email_sequence_paused: false,
        },
      ],
      feedbackRows: [
        { tester_id: "tester-submitted", hash: "hash-submitted", submitted_at: "2026-06-04T12:00:00.000Z" },
      ],
      sends: [
        {
          id: "send-mid",
          tester_id: "tester-submitted",
          template_slug: "feedback-mid",
          status: "sent",
          sent_at: "2026-06-03T12:00:00.000Z",
          resend_id: "resend-mid",
        },
      ],
    });

    expect(result.nextActionCounts).toEqual({});
    expect(result.alreadySubmittedCount).toBe(1);
  });

  it("groups DHL rows by status and last DHL codes", () => {
    const result = summarizeDhlRows([
      {
        id: "tester-1",
        status: "shipped",
        delivered_at: null,
        email_sequence_paused: false,
        dhl_last_checked_at: "2026-06-01T00:00:00.000Z",
        dhl_last_codes: ["EDWP"],
      },
      {
        id: "tester-2",
        status: "shipped",
        delivered_at: null,
        email_sequence_paused: false,
        dhl_last_checked_at: "2026-06-02T11:00:00.000Z",
        dhl_last_codes: ["EDWP"],
      },
    ], new Date("2026-06-02T12:00:00.000Z"), 6);

    expect(result.trackedRows).toBe(2);
    expect(result.staleCount).toBe(1);
    expect(result.byStatusAndCodes).toEqual([
      {
        status: "shipped",
        dhl_last_codes: ["EDWP"],
        count: 2,
        oldest_check: "2026-06-01T00:00:00.000Z",
        newest_check: "2026-06-02T11:00:00.000Z",
      },
    ]);
  });
});

describe("buildCronAudit 2-stage parallel execution", () => {
  it("runs all 11 stage-1 queries concurrently before the 3 stage-2 queries and preserves deterministic error ordering", async () => {
    type DeferredResult = { data: unknown[] | null; count?: number | null; error: { message?: string } | null };
    const started: string[] = [];
    const resolvers = new Map<string, (value: DeferredResult) => void>();

    function deferredQuery(key: string) {
      let resolved = false;
      const builder = {
        select: () => builder,
        gte: () => builder,
        in: () => builder,
        order: () => builder,
        limit: () => builder,
        not: () => builder,
        eq: () => builder,
        is: () => builder,
        neq: () => builder,
        then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
          if (!resolved) {
            resolved = true;
            started.push(key);
          }
          return new Promise<DeferredResult>((resolve) => {
            resolvers.set(key, resolve);
          }).then(onfulfilled, onrejected);
        },
      };
      return builder;
    }

    const client: SupabaseClientLike = {
      from(tableName: string) {
        if (tableName === "email_sends") {
          let isFeedbackSend = false;
          const b = {
            select: () => b,
            gte: () => b,
            in: (col: string) => {
              if (col === "tester_id") isFeedbackSend = true;
              return b;
            },
            order: () => b,
            limit: () => b,
            then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
              return deferredQuery(isFeedbackSend ? "feedback_email_sends" : "email_sends").then(onfulfilled, onrejected);
            },
          };
          return b;
        }
        if (tableName === "testers") {
          let kind = "delayed_feedback_testers";
          const b = {
            select: (_cols: string, opts?: { count?: string; head?: boolean }) => {
              if (opts?.head) kind = "approved_without_tracking";
              return b;
            },
            not: (col: string) => {
              if (col === "tracking_number") kind = "dhl_stale_rows";
              return b;
            },
            eq: () => b,
            in: () => b,
            is: () => b,
            limit: () => b,
            then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
              return deferredQuery(kind).then(onfulfilled, onrejected);
            },
          };
          return b;
        }
        if (tableName === "feedback") {
          let isRewardFeedback = false;
          const b = {
            select: () => b,
            not: () => { isRewardFeedback = true; return b; },
            gte: () => b,
            in: () => b,
            limit: () => b,
            then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
              return deferredQuery(isRewardFeedback ? "reward_confirmation_feedback" : "feedback_rows").then(onfulfilled, onrejected);
            },
          };
          return b;
        }
        if (tableName === "platform_job_controls") return deferredQuery("platform_job_controls");
        if (tableName === "platform_job_runs") return deferredQuery("platform_job_runs");
        if (tableName === "notification_recipients") {
          let kind = "packaging_digest_recipients";
          const b = {
            select: () => b,
            eq: (_col: string, val: unknown) => {
              if (val === "daily_report") kind = "daily_report_recipients";
              return b;
            },
            then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
              return deferredQuery(kind).then(onfulfilled, onrejected);
            },
          };
          return b;
        }
        if (tableName === "outbox_events") {
          let isRecent = false;
          const b = {
            select: () => b,
            eq: () => b,
            in: () => b,
            gte: () => { isRecent = true; return b; },
            limit: () => b,
            then(onfulfilled: (value: DeferredResult) => unknown, onrejected?: (reason: unknown) => unknown) {
              return deferredQuery(isRecent ? "reward_confirmation_recent_outbox" : "reward_confirmation_unresolved_outbox")
                .then(onfulfilled, onrejected);
            },
          };
          return b;
        }
        if (tableName === "communication_email_deliveries") {
          return deferredQuery("reward_confirmation_deliveries");
        }
        throw new Error(`Unexpected table: ${tableName}`);
      },
    };

    const auditPromise = buildCronAudit(client, 24, new Date("2026-06-02T12:00:00.000Z"));

    // All 11 stage-1 queries must be in-flight simultaneously before any resolve, and 0 stage-2 queries started.
    await vi.waitFor(() => { expect(started).toHaveLength(11); });
    expect(started).toEqual([
      "email_sends",
      "delayed_feedback_testers",
      "dhl_stale_rows",
      "platform_job_controls",
      "platform_job_runs",
      "approved_without_tracking",
      "packaging_digest_recipients",
      "daily_report_recipients",
      "reward_confirmation_feedback",
      "reward_confirmation_unresolved_outbox",
      "reward_confirmation_recent_outbox",
    ]);

    // Resolve stage 1 out of order, including failures at slots 7 and 0 (7 fails before 0!).
    resolvers.get("approved_without_tracking")!({ data: null, count: null, error: { message: "count_err" } });
    resolvers.get("delayed_feedback_testers")!({
      data: [{ id: "tester-1", status: "delivered", delivered_at: "2026-05-30T12:00:00.000Z", email_sequence_paused: false }],
      error: null,
    });
    resolvers.get("reward_confirmation_recent_outbox")!({
      data: [{
        id: "evt-1",
        aggregate_id: "tester-1",
        status: "processed",
        processed_at: "2026-06-02T01:00:00.000Z",
        metadata: { skipped: "tester_program_retired_no_egress" },
        payload: { feedbackId: "fb-1" },
      }],
      error: null,
    });
    resolvers.get("email_sends")!({ data: null, error: { message: "email_err" } });
    resolvers.get("dhl_stale_rows")!({ data: [], error: null });
    resolvers.get("platform_job_controls")!({ data: [], error: null });
    resolvers.get("platform_job_runs")!({ data: [], error: null });
    resolvers.get("packaging_digest_recipients")!({ data: null, count: 2, error: null });
    resolvers.get("daily_report_recipients")!({ data: null, count: 1, error: null });
    resolvers.get("reward_confirmation_feedback")!({ data: [], error: null });
    resolvers.get("reward_confirmation_unresolved_outbox")!({ data: [], error: null });

    // All 3 stage-2 queries must start concurrently once stage 1 completes.
    await vi.waitFor(() => { expect(started).toHaveLength(14); });
    expect(started.slice(11)).toEqual([
      "feedback_rows",
      "feedback_email_sends",
      "reward_confirmation_deliveries",
    ]);

    // Resolve stage 2 out of order, failing slot 13 before slot 2.
    resolvers.get("reward_confirmation_deliveries")!({ data: null, error: { message: "delivery_err" } });
    resolvers.get("feedback_email_sends")!({ data: [], error: null });
    resolvers.get("feedback_rows")!({ data: null, error: { message: "feedback_err" } });

    const report = await auditPromise;
    expect(report.ok).toBe(false);
    expect(report.packagingDigest).toEqual({ approvedWithoutTracking: null, activeRecipients: 2 });
    expect(report.dailyReport).toEqual({ activeRecipients: 1 });
    expect(report.errors).toEqual([
      { section: "email_sends", error: "email_sends: email_err" },
      { section: "feedback_rows", error: "feedback_rows: feedback_err" },
      { section: "approved_without_tracking", error: "approved_without_tracking: count_err" },
      { section: "reward_confirmation_deliveries", error: "reward_confirmation_deliveries: delivery_err" },
    ]);
  });
});

function gatewayFactory(client: unknown) {
  const asService = vi.fn(async <T>(work: (gateway: unknown) => Promise<T>) => work(client));
  const factory = vi.fn((_env: SupabaseDataGatewayEnv): DataGatewayPort => ({
    asActor: vi.fn() as unknown as DataGatewayPort["asActor"],
    asService: asService as unknown as DataGatewayPort["asService"],
  }));
  return { factory, asService };
}

function cronAuditClient() {
  return {
    from: () => emptyQuery(),
  };
}

function emptyQuery() {
  const builder = {
    select: () => builder,
    gte: () => builder,
    in: () => builder,
    order: () => builder,
    limit: () => builder,
    not: () => builder,
    eq: () => builder,
    is: () => builder,
    neq: () => builder,
    then(resolve: (value: { data: unknown[]; count: number; error: null }) => void) {
      resolve({ data: [], count: 0, error: null });
    },
  };
  return builder;
}
