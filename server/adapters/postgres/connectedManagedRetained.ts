import type { Pool } from "pg";
import { PostgresTransferError, type CompatiblePostgresSnapshot } from "@openlup/platform/portability";
import { mapManagedIdentityForConnectedRestore, type ManagedIdentityMappingResult, type ManagedIdentityMappingSource } from "./connectedManagedIdentity.js";
import { assertManagedBusinessPreconditions, projectManagedBusinessIntoPacket } from "./connectedManagedBusinessProjection.js";
import { subjectOwners } from "./connectedManagedOwners.js";
import {
  absentFromBaseline,
  active,
  archiveState,
  channelDormantRegistrations,
  credentials,
  exactNumbers,
  fail,
  history,
  installation,
  metadata,
  priceListEligibility,
  quoted,
  stateClass,
  storageRelations,
  type ManagedRow,
  type ManagedS3Source,
  type ManagedSourceCapture,
  type ManagedStorageProjection,
} from "./connectedManagedProfile.js";
import { projectManagedStorage } from "./connectedManagedStorage.js";
import { connectedStoreClusterIdentitySql, type ConnectedNativeStoreCapture } from "./connectedStoreCapture.js";
import { digest, listUserRelations } from "./connectedTransferPacket.js";

export type { ManagedSourceCapture, ManagedStorageProjection } from "./connectedManagedProfile.js";

// Source rows are used for the immediate typed projection only. Neither the
// capture result nor the connected restore packet contains a source-row archive.
const projectionRows = new WeakMap<ManagedSourceCapture, Map<string, ManagedRow[]>>();
const storagePolicies = new WeakMap<ManagedSourceCapture, number>();

/** Inspect one managed snapshot and retain only a relation census outside the
 * projection call. Full source history remains in the operator's source archive.
 * Auth credentials are never selected.
 */
export async function captureManagedSourceGraph(input: {
  source: CompatiblePostgresSnapshot;
  sourceId: string;
  maximumRows: number;
  maximumBytes: number;
}): Promise<ManagedSourceCapture> {
  if (typeof input.sourceId !== "string" || !input.sourceId || input.sourceId.length > 1024
    || !Number.isSafeInteger(input.maximumRows) || input.maximumRows < 1 || input.maximumRows > 10000
    || !Number.isSafeInteger(input.maximumBytes) || input.maximumBytes < 1 || input.maximumBytes > 64 * 1024 * 1024) fail("invalid_input");
  try {
    return await input.source.withSnapshot(async db => {
      const facts = (await db.query<{ readonly: string; isolation: string; cluster: string; database: string; login: string; snapshot: string; capture_time_ms: string }>(
        `SELECT pg_catalog.current_setting('transaction_read_only') AS readonly,
          pg_catalog.current_setting('transaction_isolation') AS isolation,
          ${connectedStoreClusterIdentitySql} AS cluster,
          pg_catalog.current_database() AS database,session_user::pg_catalog.text AS login,
          pg_catalog.txid_current_snapshot()::pg_catalog.text AS snapshot`)).rows[0];
      if (facts?.readonly !== "on" || facts.isolation !== "repeatable read") fail("invalid_input");
      await db.query("SET LOCAL TimeZone = 'UTC'");
      // A login that row security would filter must fail here, not read an empty source.
      await db.query("SET LOCAL row_security = off");
      const relations = await listUserRelations(db);
      const sourceRows = new Map<string, ManagedRow[]>();
      const dispositions: ManagedSourceCapture["dispositions"] = [];
      let totalRows = 0, totalBytes = 0;
      for (const relation of relations) {
        const name = `${relation.schema}.${relation.table}`;
        const qualified = `${quoted(relation.schema)}.${quoted(relation.table)}`;
        if (name === "public.outbox_dormant_event_types") {
          const rows = (await db.query<{ value: string; finite: boolean }>(`SELECT pg_catalog.to_jsonb(t)::pg_catalog.text AS value,
            pg_catalog.isfinite(t.created_at) AND pg_catalog.isfinite(t.updated_at) AS finite FROM ${qualified} t LIMIT 4`)).rows;
          if (!rows.length) {
            dispositions.push({ relation: name, rows: 0, disposition: "unsupported-empty", reason: "no source class mapping" });
            continue;
          }
          if (rows.length !== 3) fail("unsupported_table", name);
          const timestamp = (JSON.parse(rows[0]!.value) as ManagedRow).created_at;
          const seen = new Set<unknown>();
          for (const { value, finite } of rows) {
            const row = JSON.parse(value) as ManagedRow;
            const expected = { event_type: row.event_type, owner: "channels/captured-source",
              reason: channelDormantRegistrations[String(row.event_type)], created_at: timestamp, updated_at: timestamp };
            if (expected.reason === undefined || seen.has(row.event_type) || !finite || typeof timestamp !== "string"
              || Object.keys(row).sort().join("\0") !== Object.keys(expected).sort().join("\0")
              || Object.entries(expected).some(([key, entry]) => row[key] !== entry)) fail("unsupported_table", name);
            seen.add(row.event_type);
          }
          dispositions.push({ relation: name, rows: rows.length, disposition: "service-installation-history",
            reason: "exact dormant channel registrations belong to the target installation" });
          continue;
        }
        if (credentials.has(name) || installation.has(name)) {
          const rows = Number((await db.query<{ count: string }>(`SELECT count(*)::pg_catalog.text AS count FROM ${qualified}`)).rows[0]?.count);
          if (!Number.isSafeInteger(rows)) fail("limit_exceeded", name);
          dispositions.push({ relation: name, rows, disposition: credentials.has(name) ? "credential-excluded" : "service-installation-history",
            reason: credentials.has(name) ? "sessions and authentication secrets require new target login" : "target service owns its installation history" });
          continue;
        }
        if (!active.has(name) && !history.has(name) && !metadata.has(name)) {
          if ((await db.query(`SELECT 1 FROM ${qualified} LIMIT 1`)).rows.length) fail("unsupported_table", name);
          dispositions.push({ relation: name, rows: 0, disposition: "unsupported-empty", reason: "no source class mapping" });
          continue;
        }
        // Auth's metadata projection is deliberately narrower than auth.users;
        // no password, token or provider credential enters the manifest. Storage
        // relations are inventoried for the separate typed object projection.
        const expression = name === "auth.users"
          ? "pg_catalog.jsonb_build_object('id',t.id,'email',t.email,'created_at',t.created_at,'updated_at',t.updated_at)"
          : "pg_catalog.to_jsonb(t)";
        const keyColumns = (await db.query<{ name: string }>(`SELECT a.attname AS name
          FROM pg_catalog.pg_index i
          CROSS JOIN LATERAL pg_catalog.unnest(i.indkey) WITH ORDINALITY k(attnum,ordinal)
          JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
          WHERE i.indrelid=$1::pg_catalog.regclass AND i.indisprimary ORDER BY k.ordinal`, [qualified])).rows;
        if (!keyColumns.length) fail("schema_conflict", name);
        const raw = (await db.query<{ value: string }>(`SELECT (${expression})::pg_catalog.text AS value
          FROM ${qualified} t ORDER BY (${expression})::pg_catalog.text LIMIT $1`,
        [input.maximumRows + 1])).rows;
        totalRows += raw.length; totalBytes += raw.reduce((sum, row) => sum + Buffer.byteLength(row.value), 0);
        if (totalRows > input.maximumRows || totalBytes > input.maximumBytes) fail("limit_exceeded", name);
        const parsed = raw.map(row => (active.has(name) ? JSON.parse(row.value, exactNumbers(name)) : JSON.parse(row.value)) as ManagedRow);
        sourceRows.set(name, parsed);
        const required = active.has(name) || name === "auth.users" || raw.length > 0 && storageRelations.has(name);
        dispositions.push({ relation: name, rows: raw.length, disposition: required
          ? "requires-active-mapping" : "retained-history", reason: required ? "typed target projection required before publication"
          : "operator source archive; no transfer row" });
      }
      // PostgreSQL decides both time boundaries inside this snapshot, because a JavaScript date drops microseconds.
      const expiredReceipts = new Set(sourceRows.has("public.commerce_idempotency_keys") ? (await db.query<{ id: string }>(
        "SELECT id::pg_catalog.text AS id FROM public.commerce_idempotency_keys WHERE expires_at<=pg_catalog.transaction_timestamp()")).rows.map(row => row.id) : []);
      for (const entry of dispositions) if (stateClass.has(entry.relation)) {
        const rows = sourceRows.get(entry.relation) ?? [];
        const required = rows.some(row => !archiveState(entry.relation, row, expiredReceipts, sourceRows));
        entry.disposition = required ? "requires-active-mapping" : "retained-history";
        entry.reason = required ? "typed target projection required before publication" : "operator source archive; no transfer row";
      }
      // A missing carried relation would read as empty, and its obligations would vanish with no refusal.
      for (const name of active) if (!sourceRows.has(name) && !absentFromBaseline.has(name)) fail("schema_conflict", name);
      const owners = subjectOwners(sourceRows);
      for (const [relation, rows] of sourceRows)
        for (const row of rows) if (owners(relation, row) === null) fail("invalid_input", relation);
      sourceRows.set(priceListEligibility, (await db.query<ManagedRow>(`SELECT s.id::pg_catalog.text AS subscription_id,l.id::pg_catalog.text AS price_list_id
        FROM public.subscriptions s JOIN public.price_lists l ON l.status='active' AND l.region_code=s.region_code AND l.currency=s.currency
          AND l.valid_from<=s.next_cycle_at AND (l.valid_to IS NULL OR s.next_cycle_at<l.valid_to)`)).rows);
      const body = { sourceId: input.sourceId,
        observation: { cluster: facts.cluster, database: facts.database, login: facts.login, snapshot: facts.snapshot },
        dispositions };
      const capture = { ...body, sha256: digest(JSON.stringify(body)) };
      const policyCount = (await db.query<{ count: string }>(`SELECT (count(*) + (SELECT count(*) FROM pg_catalog.pg_class
          WHERE oid IN ('storage.buckets'::pg_catalog.regclass, 'storage.objects'::pg_catalog.regclass)
            AND NOT relrowsecurity))::pg_catalog.text AS count
        FROM pg_catalog.pg_policy WHERE polrelid IN ('storage.buckets'::pg_catalog.regclass,
          'storage.objects'::pg_catalog.regclass)
        AND polroles IS DISTINCT FROM ARRAY[(SELECT oid FROM pg_catalog.pg_roles
          WHERE rolname = 'service_role')]::oid[]`)).rows[0]?.count;
      if (policyCount === undefined || !Number.isSafeInteger(Number(policyCount))) fail("invalid_input", "storage.objects");
      projectionRows.set(capture, sourceRows);
      storagePolicies.set(capture, Number(policyCount));
      return capture;
    });
  } catch (error) { if (error instanceof PostgresTransferError) throw error; fail("database_unavailable"); }
}

/** Read #428's finite identity input from the captured managed Auth/business rows. */
export function managedIdentityEvidence(capture: ManagedSourceCapture, issuer: string): ManagedIdentityMappingSource {
  validateCapture(capture);
  const raw = projectionRows.get(capture);
  if (!raw) fail("invalid_input");
  const values = (relation: string): ManagedRow[] => raw.get(relation) ?? [];
  const clients = values("public.clients"), adminUsers = values("public.admin_users"), authUsers = values("auth.users"),
    erasures = values("public.identity_privacy_erasures");
  const linked = new Set<string>();
  for (const row of clients) if (typeof row.auth_user_id === "string") linked.add(row.auth_user_id);
  for (const row of adminUsers) if (typeof row.id === "string") linked.add(row.id);
  const subjects: { managedId: string; subject: string }[] = [];
  for (const row of authUsers) {
    if (typeof row.id !== "string" || !linked.has(row.id) || typeof row.email !== "string") fail("invalid_input", "auth.users");
    const client = clients.find(value => value.auth_user_id === row.id);
    const admin = adminUsers.find(value => value.id === row.id);
    if (client && client.email !== row.email || admin && admin.email !== row.email) fail("target_conflict", "auth.users");
    subjects.push({ managedId: row.id, subject: row.id });
  }
  for (const row of erasures) if (typeof row.principal_id === "string"
    && !subjects.some(subject => subject.managedId === row.principal_id)) {
    // A completed erasure can delete its Auth user. The immutable erasure
    // receipt is the remaining explicit managed-subject provenance.
    subjects.push({ managedId: row.principal_id, subject: row.principal_id });
    linked.add(row.principal_id);
  }
  if (subjects.length !== linked.size) fail("invalid_input", "auth.users");
  const revokeAudit = values("public.admin_audit_events").filter(row => row.action === "revoke");
  return { sourceId: capture.sourceId, issuer, observation: capture.observation, subjects,
    clients, adminUsers, revokeAudit, erasures,
    lifecycleEvents: values("public.customer_subject_lifecycle_events") };
}

/**
 * A deliberately narrow managed money projection. Unsafe external attempts and
 * unsupported active row classes refuse before any target restore can begin.
 * Source history remains in the operator-controlled source archive.
 */
export async function mapManagedRetainedBusiness(input: {
  capture: ManagedSourceCapture;
  issuer: string;
  freshTarget: ConnectedNativeStoreCapture;
  targetOwner: Pool;
  storageSources?: ReadonlyMap<string, ManagedS3Source>;
}): Promise<{ packet: ConnectedNativeStoreCapture; identitySubjects: ManagedIdentityMappingResult["subjects"];
  storageObjects: ManagedStorageProjection[] }> {
  validateCapture(input.capture);
  const raw = projectionRows.get(input.capture);
  if (!raw) fail("invalid_input");
  assertManagedBusinessPreconditions(input.capture, raw);
  const identitySource = managedIdentityEvidence(input.capture, input.issuer);
  const mapped = await mapManagedIdentityForConnectedRestore({ source: identitySource,
    freshTarget: input.freshTarget, targetOwner: input.targetOwner });
  const storageObjects = await projectManagedStorage({
    capture: input.capture,
    rows: raw,
    policyCount: storagePolicies.get(input.capture),
    subjects: mapped.subjects,
    sources: input.storageSources,
  });
  await projectManagedBusinessIntoPacket({
    capture: input.capture,
    raw,
    identitySource,
    packet: mapped.packet,
    targetOwner: input.targetOwner,
  });
  return { packet: mapped.packet, identitySubjects: mapped.subjects, storageObjects };
}

function validateCapture(capture: ManagedSourceCapture): void {
  if (!capture || !projectionRows.has(capture) || !Array.isArray(capture.dispositions)
    || typeof capture.sourceId !== "string" || !capture.sourceId
    || !capture.observation || typeof capture.observation.snapshot !== "string") fail("invalid_input");
  const { sha256, ...body } = capture;
  if (digest(JSON.stringify(body)) !== sha256) fail("invalid_input");
}
