// Neutral declarative HTTP cron SchedulerPort adapter.
//
// Declarative schedulers own no timers in-process; the external host scheduler invokes each
// configured `/api/cron/*` path with `Authorization: Bearer ${CRON_SECRET}`.

import type { PlatformHttpRequest, SchedulerPort } from "@openlup/core/platform-runtime";
import type { ScheduledJobDeclaration } from "./jobRegistry.js";
import { bearerToken, cronSecretMatches } from "./cronSecret.js";

type CronEnv = Record<string, string | undefined> & { CRON_SECRET?: string; CRON_SECRET_PREVIOUS?: string };

/** @experimental Declarative HTTP cron adapter bound to a deployment's job declarations. */
export interface DeclarativeHttpSchedulerAdapter extends SchedulerPort {
  readonly jobs: readonly ScheduledJobDeclaration[];
}

/** @experimental Options for constructing a neutral declarative HTTP cron adapter. */
export interface DeclarativeHttpSchedulerOptions {
  env: CronEnv;
  jobs: readonly ScheduledJobDeclaration[];
  errorPrefix?: string;
}

/**
 * @experimental Build a vendor-neutral declarative HTTP cron scheduler adapter.
 * Validates registered jobs against the declared list and verifies incoming bearer tokens.
 */
export function createDeclarativeHttpScheduler(
  options: DeclarativeHttpSchedulerOptions,
): DeclarativeHttpSchedulerAdapter {
  const env = options.env;
  const jobs = options.jobs;
  const prefix = options.errorPrefix ?? "http-scheduler";
  const knownIds = new Set(jobs.map((job) => job.jobId));

  return {
    jobs,
    register(input) {
      if (!knownIds.has(input.jobId)) {
        throw new Error(
          `${prefix}: job "${input.jobId}" is not declared in config/platform-runtime.json crons`,
        );
      }
    },
    verifyInvocation(req: PlatformHttpRequest) {
      const expected = env.CRON_SECRET;
      if (!expected) {
        return false;
      }
      return cronSecretMatches(bearerToken(req), expected, env.CRON_SECRET_PREVIOUS);
    },
  };
}
