// The job-run ledger SQL a fresh installation applies through its own migration chain, in order.
// The first file's bytes and migration identity equal the reference application's platform
// migration of the same name; later entries add v3 claim/finish, finish lease fencing, and
// bounded retention pruning.
export const JOB_RUN_LEDGER_SQL_URL = new URL("../../sql/20260809150000_job_run_ledger.sql", import.meta.url);

export const JOB_RUN_LEDGER_V3_SQL_URL = new URL("../../sql/20260809150001_job_run_ledger_v3.sql", import.meta.url);

/** @experimental SQL migration URL adding `public.platform_job_runs_prune`. */
export const JOB_RUN_LEDGER_PRUNE_SQL_URL = new URL("../../sql/20261207140009_job_run_ledger_prune.sql", import.meta.url);

/** @experimental SQL migration URL adding `public.platform_runtime_identity` and `public.platform_runtime_identity_matches`. */
export const PLATFORM_RUNTIME_IDENTITY_SQL_URL = new URL("../../sql/20261207140010_platform_runtime_identity.sql", import.meta.url);

/** @experimental SQL migration URL adding `v4` job controls, pause enforcement, and owner-only config receipts. */
export const JOB_RUN_LEDGER_V4_SQL_URL = new URL("../../sql/20261207140017_job_ledger_v4_controls_receipts.sql", import.meta.url);

/** Every job-run ledger migration, ordered by migration identity. */
export const JOB_RUN_LEDGER_MIGRATIONS: ReadonlyArray<{ readonly id: string; readonly url: URL }> = [
  { id: "20260809150000_job_run_ledger", url: JOB_RUN_LEDGER_SQL_URL },
  { id: "20260809150001_job_run_ledger_v3", url: JOB_RUN_LEDGER_V3_SQL_URL },
  {
    id: "20261125070000_job_run_finish_lease_fence",
    url: new URL("../../sql/20261125070000_job_run_finish_lease_fence.sql", import.meta.url),
  },
  { id: "20261207140009_job_run_ledger_prune", url: JOB_RUN_LEDGER_PRUNE_SQL_URL },
  { id: "20261207140010_platform_runtime_identity", url: PLATFORM_RUNTIME_IDENTITY_SQL_URL },
  { id: "20261207140017_job_ledger_v4_controls_receipts", url: JOB_RUN_LEDGER_V4_SQL_URL },
];
