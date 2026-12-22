import type { PgQueryExecutor } from "../data/index.js";

export interface PromotionScheduleInput {
  promotionId: string;
  action: "schedule" | "withdraw";
  /** Bounded UTC instants to millisecond precision. Omit both for withdrawal. */
  validFrom?: string;
  validTo?: string;
  /** Supply only when scheduling a one-time percentage code. */
  coupon?: { code: string; region: string; discountBps: number; limit: number };
}

export interface PromotionScheduleReview {
  reviewKey: string;
  revision: number;
  definition: Record<string, unknown>;
  active: boolean;
}

/**
 * Use an authenticated human transaction. For a retry, replay before reading
 * mutable price facts. For a fresh apply, lock and recompute the reviewed
 * server-side price evidence until this transaction commits.
 */
export function createPostgresPromotionSchedule(db: PgQueryExecutor) {
  function digest(value: string) {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("promotion_schedule_invalid");
    return value;
  }
  async function run(input: PromotionScheduleInput, priceDigest: string | null, reviewKey: string | null) {
    const { rows } = await db.query("SELECT public.commerce_promotion_schedule($1::jsonb,$2,$3) AS result",
      [JSON.stringify(input), priceDigest, reviewKey]);
    const result = rows[0]?.result as PromotionScheduleReview | null;
    if (result === null && priceDigest === null) return null;
    if (!result || !/^[0-9a-f]{64}$/.test(result.reviewKey) || (reviewKey !== null && reviewKey !== result.reviewKey)
      || !Number.isSafeInteger(result.revision) || result.revision < 1 || typeof result.active !== "boolean"
      || result.definition?.id !== input.promotionId) throw new Error("promotion_schedule_invalid_response");
    return result;
  }
  return {
    preview: async (input: PromotionScheduleInput, priceDigest: string) => (await run(input, digest(priceDigest), null))!,
    replay: (input: PromotionScheduleInput, reviewKey: string) => run(input, null, digest(reviewKey)),
    apply: async (input: PromotionScheduleInput, priceDigest: string, reviewKey: string) =>
      (await run(input, digest(priceDigest), digest(reviewKey)))!,
  };
}
