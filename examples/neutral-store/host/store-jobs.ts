import type { IncomingMessage, ServerResponse } from 'node:http';
import { env as processEnvironment } from 'node:process';
import {
  composeStoreJobs,
  createCheckoutRecoveryStoreJob,
  createOutboxDispatchStoreJob,
  createPlatformWatchdogStoreJob,
  createPromotionClaimSweepStoreJob,
  createSubscriptionCareStoreJob,
  createSubscriptionRenewalStoreJob,
  projectCronManifest,
  type CheckoutRecoveryStoreJobOptions,
  type ComposeStoreJobsOptions,
  type OutboxDispatchStoreJobOptions,
  type PlatformWatchdogStoreJobOptions,
  type PromotionClaimSweepStoreJobOptions,
  type StoreJobDefinition,
  type StoreJobsComposition,
  type SubscriptionCareStoreJobOptions,
  type SubscriptionRenewalStoreJobOptions,
} from '@openlup/platform/composition';
import type { HttpRequest, HttpResponse } from '@openlup/platform/http';
import { authorizeCron, createScheduledJobHttpEntry } from '@openlup/platform/scheduler';
import { starterDiagnostic } from '../shared/refusals.ts';
import type { StoreJobAdmission } from './job-admission.ts';
import { loadStoreMount, storeMountPath, type StoreJobsMount, type StoreJobsMountOptions } from './store-operations.ts';

const cronPathPattern = /^\/api\/cron\/[a-z0-9][a-z0-9_.:-]*$/u;

export interface StarterStoreJobsOptions extends ComposeStoreJobsOptions {
  readonly outboxDispatch?: OutboxDispatchStoreJobOptions;
  readonly subscriptionRenewal?: SubscriptionRenewalStoreJobOptions;
  readonly subscriptionCare?: SubscriptionCareStoreJobOptions;
  readonly checkoutRecovery?: CheckoutRecoveryStoreJobOptions;
  readonly promotionClaimSweep?: PromotionClaimSweepStoreJobOptions;
  readonly platformWatchdog?: PlatformWatchdogStoreJobOptions;
  readonly customJobs?: readonly StoreJobDefinition[];
}

export interface StarterCronRoute {
  readonly path: string;
  readonly instanceKey: string;
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

/** Normalize direct `composeStoreJobs()` exports or full `{ composition, ... }` mount options. */
export function normalizeStoreJobsMount(mount: StoreJobsMount): StoreJobsMountOptions {
  if ('composition' in mount) return mount;
  return { composition: mount };
}

/** Compose standard domain jobs plus store-specific custom jobs via `@openlup/platform/composition`. */
export function createStarterStoreJobs(options: StarterStoreJobsOptions): StoreJobsComposition {
  const definitions: StoreJobDefinition[] = [];
  if (options.outboxDispatch) definitions.push(createOutboxDispatchStoreJob(options.outboxDispatch));
  if (options.subscriptionRenewal) definitions.push(createSubscriptionRenewalStoreJob(options.subscriptionRenewal));
  if (options.subscriptionCare) definitions.push(createSubscriptionCareStoreJob(options.subscriptionCare));
  if (options.checkoutRecovery) definitions.push(createCheckoutRecoveryStoreJob(options.checkoutRecovery));
  if (options.promotionClaimSweep) definitions.push(createPromotionClaimSweepStoreJob(options.promotionClaimSweep));
  if (options.platformWatchdog) definitions.push(createPlatformWatchdogStoreJob(options.platformWatchdog));
  if (options.customJobs) definitions.push(...options.customJobs);

  const composeOptions: ComposeStoreJobsOptions = {
    storeId: options.storeId,
    profile: options.profile,
    buildId: options.buildId,
    ...(options.artifactDigest !== undefined ? { artifactDigest: options.artifactDigest } : {}),
    ...(options.include !== undefined ? { include: options.include } : {}),
    ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
    ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
    ...(options.replace !== undefined ? { replace: options.replace } : {}),
    ...(options.custom !== undefined ? { custom: options.custom } : {}),
    ...(options.locked !== undefined ? { locked: options.locked } : {}),
  };
  return composeStoreJobs(definitions, composeOptions);
}

/** Bind authenticated `/api/cron/<instanceKey>` routes for every cron entry in `storeJobs`. With `admit`, an
 * authenticated call first asks whether this job may run. */
export function createStarterCronRoutes(mount: StoreJobsMount,
  admit?: (definitionId: string) => Promise<StoreJobAdmission>): readonly StarterCronRoute[] {
  const options = normalizeStoreJobsMount(mount);
  const manifest = projectCronManifest(options.composition);
  const jobByKey = new Map(options.composition.jobs.map(job => [job.id, job]));
  const envReader = options.cronSecretEnv ?? (() => (
    processEnvironment.CRON_SECRET !== undefined ? { CRON_SECRET: processEnvironment.CRON_SECRET } : {}
  ));
  const invocationSource = options.invocationSource ?? 'starter-http-cron';
  const seenPaths = new Set<string>();
  const routes: StarterCronRoute[] = [];

  for (const cron of manifest.crons) {
    if (!cronPathPattern.test(cron.path)) {
      throw starterDiagnostic(
        'starter_store_mount_invalid',
        new Error(`Invalid cron path "${cron.path}" for ${cron.instanceKey}`),
        { path: storeMountPath, fix: 'Use /api/cron/<instanceKey> paths in owned/host-mount.ts.' },
      );
    }
    if (seenPaths.has(cron.path)) {
      throw starterDiagnostic(
        'starter_store_mount_invalid',
        new Error(`Duplicate cron route path "${cron.path}"`),
        { path: storeMountPath, fix: 'Give each job a unique instanceKey in storeJobs.' },
      );
    }
    const job = jobByKey.get(cron.instanceKey);
    if (!job) {
      throw starterDiagnostic(
        'starter_store_mount_invalid',
        new Error(`Missing composed ScheduledJob "${cron.instanceKey}"`),
        { path: storeMountPath, fix: 'Construct storeJobs using composeStoreJobs() or createStarterStoreJobs().' },
      );
    }
    seenPaths.add(cron.path);
    const handler = createScheduledJobHttpEntry(job, {
      env: envReader,
      invocationSource,
      ...(options.lease !== undefined ? { lease: options.lease } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    routes.push({
      path: cron.path,
      instanceKey: cron.instanceKey,
      async handle(request, response) {
        let statusCode = 200;
        const req = Object.assign(Object.create(request), { query: {} }) as HttpRequest;
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(payload: unknown) {
            if (!response.headersSent) {
              response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify(payload));
            }
            return this;
          },
        } as unknown as HttpResponse;
        if (admit && !authorizeCron(req, envReader())) {
          const admission = await admit(options.composition.byInstanceKey[cron.instanceKey]?.definitionId ?? cron.instanceKey);
          if (!admission.admitted) { res.status(503).json({ ok: false, code: admission.code }); return; }
        }
        await handler(req, res);
      },
    });
  }
  return routes;
}

/** Read-only CLI inspection entrypoint for `openlup jobs doctor|diff|apply --app ./host/store-jobs.ts`. */
export async function createJobsInput(
  mountLoader?: Parameters<typeof loadStoreMount>[0],
) {
  const mounted = await loadStoreMount(mountLoader);
  if (mounted.storeJobs === undefined) {
    throw new Error('starter_store_jobs_not_mounted');
  }
  const options = normalizeStoreJobsMount(mounted.storeJobs);
  return {
    composition: options.composition,
    runnerMode: options.runnerMode ?? 'http-cron',
    ...(options.runtimeIdentityStatus !== undefined ? { runtimeIdentityStatus: options.runtimeIdentityStatus } : {}),
    ...(options.observations !== undefined ? { observations: options.observations } : {}),
  };
}
