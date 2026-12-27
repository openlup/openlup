import {
  SubscriptionCycleSnapshotError,
  type SnapshotSupabaseClient,
} from "./buildSubscriptionCycleSnapshots.js";

/**
 * Resolves `(cycleNumber, retryAttempt, providerAttemptSequence)` for
 * `(subscriptionId, scheduledAt)`.
 *
 * - New cycle (no row matches `scheduledAt`): `cycleNumber = max + 1`, attempt 0.
 * - Retry/replay (a cycle already exists for this `scheduledAt` — a
 *   `retry_scheduled` decline being re-driven): REUSE the persisted
 *   `cycle_number` so the cycle-order idempotency fingerprint matches the
 *   original and `subscription_create_cycle_order_with_outbox` REPLAYS the
 *   existing order instead of raising `subscription_cycle_order_idempotency_conflict`.
 *   Recomputing `max + 1` (cycles 1 + 2 → 3) is what corrupted the fingerprint
 *   before (CJ01-P). Also surfaces the persisted `retry_attempt` so the charge
 *   orchestrator mints a FRESH per-attempt provider key (Stripe rejects reusing
 *   a declined attempt's key with a re-bound card). Separately,
 *   `provider_attempt_sequence` advances only after operator proof that a
 *   prepared attempt never reached the provider, so no customer retry budget is
 *   burned for a no-ack local orphan.
 *
 * `scheduledAt` matches by epoch millis — the due-RPC echoes the cycle's
 * `scheduled_at`, so the compare is exact regardless of timestamp serialization.
 *
 * Kept separate from `buildSubscriptionCycleSnapshots` so that file stays under
 * the 300 LOC architecture guardrail.
 */

interface CycleIdentityRow {
  cycle_number?: unknown;
  scheduled_at?: unknown;
  retry_attempt?: unknown;
  provider_attempt_sequence?: unknown;
  pricing_snapshot?: unknown;
}

interface CycleSnapshotRow {
  cycle_number?: unknown;
  retry_attempt?: unknown;
  provider_attempt_sequence?: unknown;
  template_snapshot?: unknown;
  pricing_snapshot?: unknown;
  order_snapshot?: unknown;
}

export interface SubscriptionCycleIdentity {
  cycleNumber: number;
  retryAttempt: number;
  providerAttemptSequence: number;
  /**
   * Persisted snapshots frozen when a re-driven cycle was first created.
   * Reusing all three verbatim keeps retry cycle-order replays free of
   * idempotency conflicts after later catalog, line, or price edits.
   */
  templateSnapshot?: Record<string, unknown>;
  pricingSnapshot?: Record<string, unknown>;
  orderSnapshot?: Record<string, unknown>;
}

export async function resolveSubscriptionCycleIdentity(
  client: SnapshotSupabaseClient,
  subscriptionId: string,
  scheduledAt: string,
): Promise<SubscriptionCycleIdentity> {
  const { data, error } = await client
    .from("subscription_cycles")
    .select("cycle_number, scheduled_at, retry_attempt, provider_attempt_sequence, pricing_snapshot")
    .eq("subscription_id", subscriptionId)
    .order("cycle_number", { ascending: false });
  if (error) {
    throw new SubscriptionCycleSnapshotError(
      `subscription_cycles read failed: ${error.message ?? "unknown"}`,
      subscriptionId,
      { cause: error },
    );
  }
  const rows = Array.isArray(data) ? (data as CycleIdentityRow[]) : [];
  const scheduledMs = toEpochMs(scheduledAt);
  const match =
    scheduledMs === null
      ? undefined
      : rows.find(
          (r) => typeof r.cycle_number === "number" && toEpochMs(r.scheduled_at) === scheduledMs,
        );
  if (match) {
    const persisted = await readPersistedCycleSnapshots(client, subscriptionId, scheduledAt);
    const pricingSnapshot = nonEmptyRecord(persisted?.pricing_snapshot)
      ?? (isRecord(match.pricing_snapshot) ? match.pricing_snapshot : undefined);
    const templateSnapshot = nonEmptyRecord(persisted?.template_snapshot);
    const orderSnapshot = nonEmptyRecord(persisted?.order_snapshot);
    return {
      cycleNumber: typeof persisted?.cycle_number === "number"
        ? persisted.cycle_number
        : (match.cycle_number as number),
      retryAttempt: typeof persisted?.retry_attempt === "number"
        ? persisted.retry_attempt
        : typeof match.retry_attempt === "number" ? match.retry_attempt : 0,
      providerAttemptSequence: typeof persisted?.provider_attempt_sequence === "number"
        ? persisted.provider_attempt_sequence
        : typeof match.provider_attempt_sequence === "number"
          ? match.provider_attempt_sequence
          : 0,
      ...(templateSnapshot ? { templateSnapshot } : {}),
      ...(pricingSnapshot ? { pricingSnapshot } : {}),
      ...(orderSnapshot ? { orderSnapshot } : {}),
    };
  }
  const top = rows[0]?.cycle_number;
  return {
    cycleNumber: (typeof top === "number" ? top : 0) + 1,
    retryAttempt: 0,
    providerAttemptSequence: 0,
  };
}

async function readPersistedCycleSnapshots(
  client: SnapshotSupabaseClient,
  subscriptionId: string,
  scheduledAt: string,
): Promise<CycleSnapshotRow | undefined> {
  const result = await client.rpc("subscription_read_cycle_snapshots", {
    p_subscription_id: subscriptionId,
    p_scheduled_at: scheduledAt,
  });
  if (!result || typeof result !== "object") return undefined;
  if (result.error) {
    const code = result.error.code ?? "";
    const message = result.error.message ?? "";
    if (code === "PGRST202" || code === "42883" || message.includes("does not exist")) {
      return undefined;
    }
    throw new SubscriptionCycleSnapshotError(
      `subscription_read_cycle_snapshots failed: ${message || "unknown"}`,
      subscriptionId,
      { cause: result.error },
    );
  }
  const rows = Array.isArray(result.data) ? (result.data as CycleSnapshotRow[]) : [];
  return rows[0];
}

function nonEmptyRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && Object.keys(value).length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toEpochMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}
