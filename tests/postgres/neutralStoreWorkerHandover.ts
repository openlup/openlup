import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect } from 'vitest';
import { createPostgresPlatformJobRunLedger } from '@openlup/platform/job-ledger';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';

export const cronSecret = randomUUID();

// Same mount for both processes. The renewal binding owns its own population lease.
export const renewalMount = `
import { readFileSync } from 'node:fs';
import { env } from 'node:process';
import pg from 'pg';
import { selectConfiguration } from './store.config.ts';
import { createStarterStoreJobs } from '../host/store-jobs.ts';
import { runScheduledRenewal } from '../host/scheduled-renewal.ts';

const config = selectConfiguration();
const read = (file: string) => readFileSync(file, 'utf8').trim();
export const storeOperations = [];
export const providerBindings = env.CART_URL_FILE
  ? { savedCartPool: new pg.Pool({ connectionString: read(env.CART_URL_FILE) }) } : undefined;
const composition = createStarterStoreJobs({
  storeId: config.id, profile: 'native-qualified-v2', buildId: 'local-cutover',
  subscriptionRenewal: {
    population: config.renewal.population,
    constraints: [{ kind: 'max_success_gap_seconds', maxSeconds: 900,
      source: 'cutover fixture', reason: 'Observe a successful renewal pass within fifteen minutes.' }],
    async runRenewalGroup() {
      const { diagnostics } = await runScheduledRenewal(read(env.RUNTIME_URL_FILE!), config, {
        now: () => read(env.RENEWAL_CLOCK_FILE!), diagnostics: true,
      });
      return diagnostics?.state === 'busy' ? { skipped: true, reason: 'busy' } : diagnostics;
    },
  },
});
export const storeJobs = { composition, observations: {
  ['subscription-renewal:' + config.renewal.population]: { lastSuccessAt: env.FIXTURE_RENEWAL_SUCCESS ?? null },
} };
`;

const invocation = { triggerKind: 'scheduler', invocationSource: 'starter-lifecycle' } as const;
const renewalJob = (config: StoreConfig) => 'subscription-renewal:' + config.renewal.population;

export async function holdRenewal(runtimeUrl: string, config: StoreConfig) {
  const runtime = new Pool({ connectionString: runtimeUrl });
  try {
    const ledger = createPostgresPlatformJobRunLedger(runtime, {
      releaseCorrelation: () => ({}), defaultFailureReason: 'renewal_run_failed',
    });
    const claim = await ledger.claimJobRun(renewalJob(config), invocation, config.renewal.leaseSeconds);
    if (!claim.acquired || !claim.runId) throw new Error('source_renewal_claim_failed');
    return claim.runId;
  } finally { await runtime.end(); }
}

export async function proveWorkerHandover({ owner, app, base, orderRef, amountMinor, clockFile, config, oldRun }: {
  owner: Pool; app: string; base: string; orderRef: string; amountMinor: number;
  clockFile: string; config: StoreConfig; oldRun: string;
}) {
  const job = renewalJob(config), path = '/api/cron/' + job;
  function inspect(lastSuccess?: Date, ageSeconds = 0, expectedExit = 0) {
    const args = ['jobs', 'doctor', '--app', './host/store-jobs.ts', '--runner-mode', 'http-cron', '--json'];
    if (lastSuccess) args.push('--as-of', new Date(lastSuccess.getTime() + ageSeconds * 1000).toISOString());
    const result = spawnSync(process.execPath, [join(app, 'node_modules/.bin/openlup'), ...args], {
      cwd: app, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, FIXTURE_RENEWAL_SUCCESS: lastSuccess?.toISOString() },
    });
    expect(result.status).toBe(expectedExit);
    return JSON.parse(result.stdout);
  }
  const doctor = inspect();
  expect(doctor.report.jobs).toMatchObject([{ instanceKey: job, supported: 'met', proven: 'unknown' }]);
  expect(doctor.cronManifest.crons).toMatchObject([{ instanceKey: job, path }]);

  const current = async () => (await owner.query<{ id: string; due: Date; cadence_days: number }>(
    `SELECT s.id,s.next_cycle_at AS due,s.cadence_days FROM public.subscriptions s
     JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [orderRef])).rows;
  const initial = await current();
  expect(initial).toHaveLength(1);
  const { id, due, cadence_days } = initial[0]!;
  await writeFile(clockFile, new Date(due.getTime() + 1000).toISOString());
  const tick = async () => {
    const response = await fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer ' + cronSecret } });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await fetch(base + path + '-unmounted')).status).toBe(404);
  expect((await fetch(base + path, { method: 'POST' })).status).toBe(401);
  expect(await tick()).toMatchObject({ ok: true, skipped: true, reason: 'busy' });
  expect(await current()).toEqual(initial);
  expect((await owner.query('SELECT id FROM public.subscription_renewal_operations WHERE subscription_id=$1', [id])).rows)
    .toEqual([]);

  // Only the isolated fixture owner advances the abandoned source lease.
  expect((await owner.query(`UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second'
    WHERE job_name=$1 AND lease_token=$2 AND lease_until>now()`, [job, oldRun])).rowCount).toBe(1);
  expect(await tick()).toMatchObject({ ok: true, result: { checked: 1, updated: 1, failures: 0 } });
  expect(await tick()).toMatchObject({ ok: true, result: { checked: 0, updated: 0, failures: 0 } });
  const runs = await owner.query<{ checked: number; updated: number; finished_at: Date }>(
    `SELECT checked, updated, finished_at FROM public.platform_job_runs
     WHERE job_name=$1 AND status='success' ORDER BY started_at, id`, [job]);
  expect(runs.rows).toMatchObject([{ checked: 1, updated: 1 }, { checked: 0, updated: 0 }]);
  const last = runs.rows[1]!.finished_at;
  expect(inspect(last, 900).report.jobs).toMatchObject([{ instanceKey: job, observedGapSeconds: 900 }]);
  expect(inspect(last, 901, 1).report.findings).toContainEqual(expect.objectContaining({
    instanceKey: job, code: 'job_constraint_max_gap_exceeded', severity: 'error',
  }));
  expect(await current()).toEqual([{ id, cadence_days, due: new Date(due.getTime() + cadence_days * 86400000) }]);
  const cycles = await owner.query(`SELECT c.scheduled_at, i.status, i.amount_minor::int AS amount
    FROM public.subscription_cycles c LEFT JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id
    LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    WHERE c.subscription_id=$1 AND o.id IS DISTINCT FROM $2`, [id, orderRef]);
  expect(cycles.rows).toEqual([{ scheduled_at: due, status: 'settled', amount: amountMinor }]);
}
