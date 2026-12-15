/** Structural request shape for host HTTP adapters. */
/** @beta */
export interface PlatformHttpRequest {
  url?: string;
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string>;
  body?: unknown;
}

/** Structural response shape for host HTTP adapters. */
/** @beta */
export interface PlatformHttpResponse {
  statusCode?: number;
  headersSent?: boolean;
  writableEnded?: boolean;
  status(code: number): this;
  setHeader?(name: string, value: string | number | readonly string[]): this;
  json(body: unknown): this;
  send(body: unknown): this;
  end?(body?: unknown): this;
  redirect(url: string): this;
  redirect(status: number, url: string): this;
}

/** Host runtime: turn an incoming request into a handled response + mount a server. */
/** @beta */
export interface HttpRuntimePort {
  /** Dispatch a single request through downstream routes. */
  handle(req: PlatformHttpRequest, res: PlatformHttpResponse): Promise<unknown> | unknown;
  /** Start listening. Serverless adapters may no-op. */
  listen?(options: { port: number; host?: string }): Promise<void> | void;
}

/** Scheduled jobs: register cron-like work. */
/** @beta */
export interface SchedulerPort {
  register(input: { jobId: string; schedule: string; handler: () => Promise<void> | void }): void;
  /** Verify a scheduler invocation is authentic. */
  verifyInvocation(req: PlatformHttpRequest): boolean;
}

/** Object storage. */
/** @beta */
export interface BlobStoragePort {
  upload(
    key: string,
    data: Uint8Array,
    options?: { contentType?: string },
  ): Promise<{ url: string; pathname: string }>;
  exists(key: string): Promise<boolean>;
  delete(keyOrUrl: string): Promise<void>;
  list(prefix?: string): Promise<{ keys: string[] }>;
  urlFor(key: string): string;
  /** Read raw object bytes for a key, or null when absent. */
  read?(key: string): Promise<Uint8Array | null>;
  /** Mint a time-limited signed read URL. Refuses expiresInSeconds outside 1..604800 with `blob_signed_url_expiry_invalid`. */
  signedReadUrl?(key: string, options: { expiresInSeconds: number }): Promise<string>;
  /** Mint a time-limited signed PUT upload URL and required signed headers. Refuses expiresInSeconds outside 1..604800 with `blob_signed_url_expiry_invalid`. */
  signedUploadUrl?(
    key: string,
    options: {
      expiresInSeconds: number;
      contentType: string;
      /** When true, atomically create the object only if the key is unoccupied. */
      noOverwrite?: boolean;
      /** Exact PUT body length in bytes, as a nonnegative safe integer. */
      contentLengthBytes?: number;
    },
  ): Promise<{ url: string; method: "PUT"; headers: Record<string, string> }>;
}

/** Persistence gateway: run reads/writes as a given actor. */
/** @beta */
export interface DataGatewayPort {
  /** Execute a unit of work bound to an actor's claims. */
  asActor<T>(
    claims: { sub?: string; role?: string } | null,
    work: (gateway: unknown) => Promise<T>,
  ): Promise<T>;
  /** Service-role/elevated access. */
  asService<T>(work: (gateway: unknown) => Promise<T>): Promise<T>;
}

/** Schema apply. */
/** @beta */
export interface MigrationRunnerPort {
  status(): Promise<{ pending: string[]; applied: string[] }>;
  apply(options?: { dryRun?: boolean }): Promise<{ applied: string[] }>;
}

/** Frontend analytics. */
/** @beta */
export interface AnalyticsPort {
  trackPageView(pathname: string): void;
  trackEvent(name: string, properties?: Record<string, unknown>): void;
}

/** Transactional runtime for queue/function dispatch. */
/** @beta */
export interface TransactionalRuntimePort {
  invoke(functionName: string, payload: unknown): Promise<{ ok: boolean; status: number }>;
}

/** @beta Invocation evidence and claim/finish contract shared by infrastructure rails. */
export type PlatformJobTriggerKind = "worker" | "scheduler" | "operator";

export type PlatformJobInvocation = {
  triggerKind: PlatformJobTriggerKind;
  /** Observational adapter evidence; it never grants execution authority. */
  invocationSource: string;
};

export type PlatformJobClaim = {
  acquired: boolean;
  runId: string | null;
  reason: string;
  /** @experimental Effective runtime configuration resolved for this run (when claimed via `v4`). */
  runtimeConfig?: Readonly<Record<string, unknown>>;
  /** @experimental Control configuration revision applied to this run (when claimed via `v4`). */
  configRevision?: number;
  /** @experimental Override expiration timestamp (`ISO-8601`) or `null` when none is active. */
  overrideExpiresAt?: string | null;
};

/** @experimental Per-claim invocation options supported by versioned `v4` job-ledger adapters. */
export type PlatformJobClaimOptions = {
  overridePause?: boolean;
};

export type PlatformJobFinishStatus = "success" | "failed";

export type PlatformJobFinishSummary = {
  checked: number;
  updated: number;
  failures: number;
  skipped: boolean;
  reason?: string;
};

export interface JobLeasePort {
  claimJobRun(
    jobName: string,
    invocation: PlatformJobInvocation,
    leaseSeconds?: number,
    options?: PlatformJobClaimOptions,
  ): Promise<PlatformJobClaim>;

  finishJobRun(
    jobName: string,
    runId: string,
    invocation: PlatformJobInvocation,
    status: PlatformJobFinishStatus,
    result: PlatformJobFinishSummary,
    extraMetadata?: Record<string, unknown>,
  ): Promise<boolean>;

}
