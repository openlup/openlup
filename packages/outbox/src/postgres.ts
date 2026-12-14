import type { SqlExecutor, RequiredSchema } from "@openlup/core/readiness";
import type {
  AggregateOutboxStore,
  OutboxBatchClaimOutcome,
  OutboxEventRow,
  OutboxMarkFailedStatus,
  OutboxStore,
} from "./contracts.js";
import type { CompactionPort } from "./factory.js";

const OUTBOX_ROW_PROJECTION = `id::text, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at,
to_char(available_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as available_at,
to_char(processed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as processed_at,
aggregate_type, aggregate_id::text, event_type, idempotency_key, status, attempts, payload, error, metadata`;

/** @beta These identities describe the shipped default adapter only. */
export const POSTGRES_OUTBOX_SCHEMA: RequiredSchema = {
  version: "outbox-1", migration: "sql/0001_outbox.sql", objects: [
    { kind: "table", name: "public.outbox_events" }, { kind: "table", name: "public.outbox_dormant_event_types" },
    ...["id", "created_at", "available_at", "processed_at", "aggregate_type", "aggregate_id", "event_type", "idempotency_key", "status", "attempts", "payload", "error", "metadata"].map((name) => ({ kind: "column" as const, name: `public.outbox_events.${name}` })),
    { kind: "function", name: "public.outbox_claim_batch", signature: "text[],text[],integer,integer,integer" },
    { kind: "function", name: "public.outbox_mark_processed", signature: "uuid,text,jsonb" },
    { kind: "function", name: "public.outbox_mark_failed", signature: "uuid,text,text,text,integer,integer,integer,integer" },
    { kind: "function", name: "public.outbox_release_unprocessed", signature: "uuid[],text[],integer" },
    { kind: "function", name: "pg_catalog.pg_input_is_valid", signature: "text,text" },
  ],
};

/** @experimental Opt-in readiness contract for deployments applying `sql/0003_outbox_claim_aggregate_batch.sql`. */
export const POSTGRES_OUTBOX_AGGREGATE_SCHEMA: RequiredSchema = {
  version: "outbox-3",
  migration: "sql/0003_outbox_claim_aggregate_batch.sql",
  objects: [
    ...POSTGRES_OUTBOX_SCHEMA.objects,
    { kind: "function", name: "public.outbox_claim_aggregate_batch", signature: "text,uuid,text[],text[],integer,integer,integer" },
  ],
};

/** Pinned SHA-256 digests of `@openlup/outbox/sql/*.sql`; verified against `sql/manifest.json` in package contract tests. */
const OUTBOX_SQL_DIGESTS = {
  base: { name: "0001_outbox.sql", sha256: "dfb3e9808714846738222bb74a1bfdb38ceafdde2ca8a0c71ab835739fb333bd" },
  indexes: { name: "0002_outbox_active_partial_indexes.sql", sha256: "40b72906886c83679a456be7c2057c30073b54cccee13591d52ecefb743ec721" },
  aggregate: { name: "0003_outbox_claim_aggregate_batch.sql", sha256: "97e15eaa44347ffd4640ba411bb5ae8426d9c0ee40332f4a4503c1156f5fc3bf" },
} as const;

/** @experimental Applied SQL migration record used to resolve an outbox schema profile version from executed migrations. */
export interface AppliedOutboxMigration {
  name: string;
  sha256?: string | null;
}

function hasVerifiedMigration(
  applied: ReadonlyArray<AppliedOutboxMigration>,
  expected: { name: string; sha256: string },
): boolean {
  const matches = applied.filter((m) => m.name === expected.name || m.name.endsWith(`/${expected.name}`));
  return matches.length > 0 && matches.every((m) => m.sha256 === expected.sha256);
}

/**
 * @experimental Resolves the applied `@openlup/outbox` schema profile version (`outbox-1` or `outbox-3`)
 * for `createSchemaProbe` from executed migrations and their SHA-256 digests.
 */
export function resolvePostgresOutboxSchemaVersion(
  requirement: Pick<RequiredSchema, "version">,
  appliedMigrations: ReadonlyArray<AppliedOutboxMigration>,
): string | null {
  if (!hasVerifiedMigration(appliedMigrations, OUTBOX_SQL_DIGESTS.base)) return null;
  const indexesEntries = appliedMigrations.filter(
    (m) => m.name === OUTBOX_SQL_DIGESTS.indexes.name || m.name.endsWith(`/${OUTBOX_SQL_DIGESTS.indexes.name}`),
  );
  if (indexesEntries.length > 0 && !hasVerifiedMigration(appliedMigrations, OUTBOX_SQL_DIGESTS.indexes)) {
    return null;
  }
  if (requirement.version === POSTGRES_OUTBOX_SCHEMA.version) {
    return POSTGRES_OUTBOX_SCHEMA.version;
  }
  if (requirement.version === POSTGRES_OUTBOX_AGGREGATE_SCHEMA.version) {
    return hasVerifiedMigration(appliedMigrations, OUTBOX_SQL_DIGESTS.aggregate)
      ? POSTGRES_OUTBOX_AGGREGATE_SCHEMA.version
      : POSTGRES_OUTBOX_SCHEMA.version;
  }
  return null;
}

/** @experimental Admission decision checked atomically inside the same transaction as aggregate batch claim. */
export type PostgresAggregateAdmissionDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/** @experimental Options for binding transactional batch admission alongside aggregate outbox claims. */
export interface PostgresAggregateOutboxStoreOptions {
  withTransaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;
  checkAdmission: (tx: SqlExecutor) => Promise<PostgresAggregateAdmissionDecision>;
}

function createPostgresOutboxHelpers(executor: SqlExecutor) {
  const scalar = async (text: string, values: readonly unknown[]): Promise<unknown> => {
    const { rows } = await executor.query(text, values);
    if (rows.length !== 1 || !Object.hasOwn(rows[0], "value")) throw new Error("outbox_store_invalid_scalar");
    return rows[0].value;
  };
  return {
    scalar,
    shared: {
      async markProcessed(input: Parameters<OutboxStore["markProcessed"]>[0]) {
        const value = await scalar("select public.outbox_mark_processed($1::uuid, $2::text, $3::jsonb) as value", [input.eventId, input.claimToken, JSON.stringify(input.metadata ?? {})]);
        if (typeof value !== "boolean") throw new Error("outbox_mark_processed_invalid_response");
        return { applied: value };
      },
      async markFailed(input: Parameters<OutboxStore["markFailed"]>[0]) {
        const value = await scalar("select public.outbox_mark_failed($1::uuid,$2::text,$3::text,$4::text,$5::integer,$6::integer,$7::integer,$8::integer) as value", [input.eventId, input.claimToken, input.error, input.outcome, input.baseDelaySeconds, input.maxDelaySeconds, input.maxAttempts, input.snoozeSeconds]);
        if (!["failed", "discarded", "snoozed", "missed"].includes(String(value))) throw new Error("outbox_mark_failed_unexpected_status");
        return { status: value as OutboxMarkFailedStatus };
      },
      async releaseUnprocessed(items: ReadonlyArray<{ eventId: string; claimToken: string }>, delaySeconds: number) {
        if (!items.length) return 0;
        const value = await scalar("select public.outbox_release_unprocessed($1::uuid[],$2::text[],$3::integer) as value", [items.map((i) => i.eventId), items.map((i) => i.claimToken), delaySeconds]);
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("outbox_release_invalid_response");
        return value;
      },
    },
  };
}

async function queryAggregateBatch(
  targetExecutor: SqlExecutor,
  input: Parameters<AggregateOutboxStore["claimAggregateBatch"]>[0],
): Promise<OutboxEventRow[]> {
  const { rows } = await targetExecutor.query(
    `select ${OUTBOX_ROW_PROJECTION}\nfrom public.outbox_claim_aggregate_batch($1::text, $2::uuid, $3::text[], $4::text[], $5::integer, $6::integer, $7::integer)`,
    [input.aggregateType, input.aggregateId, input.eventTypes, input.knownEventTypes ?? [], input.batchSize, input.visibilitySeconds, input.maxAttempts],
  );
  return rows as unknown as OutboxEventRow[];
}

/** @beta Supply an autocommit executor or a per-operation transaction that commits before resolve; never retain an operation transaction across handler I/O. */
export function createPostgresOutboxStore(executor: SqlExecutor): OutboxStore {
  const { scalar, shared } = createPostgresOutboxHelpers(executor);
  return {
    async claimBatch(input) {
      const { rows } = await executor.query(
        `select ${OUTBOX_ROW_PROJECTION}\nfrom public.outbox_claim_batch($1::text[], $2::text[], $3::integer, $4::integer, $5::integer)`,
        [input.eventTypes, input.knownEventTypes ?? [], input.batchSize, input.visibilitySeconds, input.maxAttempts],
      );
      return rows as unknown as OutboxEventRow[];
    },
    ...shared,
    async hasPendingEventType(eventType) {
      const value = await scalar("select exists (select 1 from public.outbox_events where event_type=$1 and status in ('pending','failed','processing')) as value", [eventType]);
      if (typeof value !== "boolean") throw new Error("outbox_pending_invalid_response");
      return value;
    },
  };
}

/**
 * @experimental Creates an aggregate-scoped Postgres outbox store without modifying `createPostgresOutboxStore`.
 * Targets the canonical 7-argument `public.outbox_claim_aggregate_batch` function (preserving `p_known_event_types`
 * and `outbox_dormant_event_types`) and intentionally fails closed against legacy 6-argument overloads.
 */
export function createPostgresAggregateOutboxStore(
  executor: SqlExecutor,
  options?: PostgresAggregateOutboxStoreOptions,
): AggregateOutboxStore {
  const { shared } = createPostgresOutboxHelpers(executor);
  const store: AggregateOutboxStore = {
    ...shared,
    claimAggregateBatch(input) {
      return queryAggregateBatch(executor, input);
    },
  };
  if (options !== undefined) {
    if (typeof options.withTransaction !== "function" || typeof options.checkAdmission !== "function") {
      throw new Error("outbox_aggregate_admission_requires_transaction");
    }
    store.admitAndClaimAggregateBatch = async (input): Promise<OutboxBatchClaimOutcome> =>
      options.withTransaction(async (tx) => {
        const verdict = await options.checkAdmission(tx);
        if (!verdict.allowed) {
          return { kind: "refused", reason: verdict.reason };
        }
        const rows = await queryAggregateBatch(tx, input);
        return rows.length === 0 ? { kind: "empty" } : { kind: "claimed", rows };
      });
  }
  return store;
}
/** @beta Compacts terminal payload/error, retaining the event and its unique key. */
export function createPostgresOutboxCompactor(executor: SqlExecutor): CompactionPort {
  return { async compact(input) {
    const { rows } = await executor.query(`with targets as (
  select id from public.outbox_events
  where metadata->>'retentionCompactedAt' is null and metadata->>'retainPayload' is distinct from 'true' and (
    (status = 'processed' and coalesce(processed_at, created_at) < now() - make_interval(days => $1::integer))
    or (status = 'discarded' and case when pg_catalog.pg_input_is_valid(metadata->>'discardedAt', 'timestamp with time zone')
      then (metadata->>'discardedAt')::timestamptz else null end < now() - make_interval(days => $2::integer)))
  order by created_at, id limit $3::integer for update skip locked
), compacted as (
  update public.outbox_events e set payload = '{}'::jsonb, error = null,
    metadata = e.metadata || jsonb_build_object('retentionCompactedAt', now(), 'retentionCompactedBy', 'outbox_compact_terminal', 'retentionCompactedStatus', e.status)
  from targets t where e.id = t.id returning e.id
) select count(*)::integer as value from compacted`, [input.processedDays,input.discardedDays,input.limit]);
    const value = rows[0]?.value;
    if (rows.length !== 1 || typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("outbox_compaction_invalid_response");
    return value;
  } };
}
