// Vercel cron SchedulerPort adapter.
//
// On Vercel, scheduling is declarative: an adopter-owned `crons` manifest generated from the
// platform-runtime configuration (the same single source as `jobs`) tells Vercel to GET
// each `/api/cron/*` endpoint on its schedule. So `register()` is a no-op verification step here —
// the platform owns the timer. What this adapter OWNS is invocation authenticity: every cron
// endpoint must verify `Authorization: Bearer ${CRON_SECRET}`, fail-closed when the secret is unset.
//
// `verifyCronAuth(req, env)` is the reusable form of a bearer check against CRON_SECRET; cron
// handlers and the Node host call it instead of re-implementing the comparison.

import type { PlatformHttpRequest, SchedulerPort } from "@openlup/core/platform-runtime";
import type { ScheduledJobDeclaration } from "./jobRegistry.js";
import { createDeclarativeHttpScheduler } from "./declarativeHttpScheduler.js";
import { bearerToken, cronSecretMatches } from "./cronSecret.js";

type CronEnv = Record<string, string | undefined> & { CRON_SECRET?: string; CRON_SECRET_PREVIOUS?: string };

export { bearerToken } from "./cronSecret.js";

/**
 * Verify a cron invocation is authentic. Fail-CLOSED:
 *  - CRON_SECRET unset                                                   -> false (never authorize when no secret configured)
 *  - presented Bearer token matches CRON_SECRET or CRON_SECRET_PREVIOUS  -> true
 *  - presented Bearer token mismatches                                   -> false
 * This is the single canonical check that replaces the per-handler inline comparisons.
 */
export function verifyCronAuth(req: PlatformHttpRequest, env: CronEnv): boolean {
  const expected = env.CRON_SECRET;
  if (!expected) {
    return false;
  }
  return cronSecretMatches(bearerToken(req), expected, env.CRON_SECRET_PREVIOUS);
}

export interface VercelSchedulerAdapter extends SchedulerPort {
  /** The jobs this scheduler knows about, derived from the platform-runtime single source. */
  readonly jobs: readonly ScheduledJobDeclaration[];
}

/**
 * Build the Vercel cron scheduler adapter.
 *
 * `register()` validates the job is part of the declared registry (so callers can't silently
 * register a job Vercel will never fire) but does NOT start a timer — Vercel's cron does that.
 */
export function createVercelScheduler(options: {
  env: CronEnv;
  /** The deployment's declared jobs (see `loadJobRegistry`). */
  jobs: readonly ScheduledJobDeclaration[];
}): VercelSchedulerAdapter {
  return createDeclarativeHttpScheduler({
    env: options.env,
    jobs: options.jobs,
    errorPrefix: "vercel-scheduler",
  });
}
