import { z } from "zod";
import type { ManagedDatedPausePreset } from "../contracts/retention.js";
import { MANAGED_DATED_PAUSE_PRESETS } from "./vocabulary.js";

/**
 * @experimental One row of the managed customer_self_service_account_retention RPC.
 * See supabase/migrations/20261202180001_subscription_retention.sql:939–982
 * for the returned columns, nudge flags, and nullable forecast.
 */
export type AccountRetentionFacts = {
  subscription_id: string;
  retention: { nudges: { onSkip: boolean; onReschedule: boolean } };
  pause_resume_preview: Record<ManagedDatedPausePreset, { resumesAt: string; nextCycleAt: string }> | null;
};

const instant = z.iso.datetime({ offset: true });
const forecast = z.strictObject({ resumesAt: instant, nextCycleAt: instant });
const accountRetentionFacts = z.strictObject({
  subscription_id: z.guid(),
  retention: z.strictObject({ nudges: z.strictObject({ onSkip: z.boolean(), onReschedule: z.boolean() }) }),
  pause_resume_preview: z.record(z.enum(MANAGED_DATED_PAUSE_PRESETS), forecast).nullable(),
});

/** @experimental Validate a managed retention RPC row and preserve its wire values. */
export function parseAccountRetentionFacts(value: unknown):
  { ok: true; value: AccountRetentionFacts } | { ok: false; error: string } {
  const parsed = accountRetentionFacts.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
}
