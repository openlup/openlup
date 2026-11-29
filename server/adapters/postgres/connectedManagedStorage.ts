import type { ManagedIdentityMappingResult } from "./connectedManagedIdentity.js";
import {
  fail,
  type ManagedRow,
  type ManagedS3Source,
  type ManagedSourceCapture,
  type ManagedStorageProjection,
} from "./connectedManagedProfile.js";
import type { S3SourceReferenceSnapshot } from "../s3/transferObjectSource.js";

/** Project the finite operator-only Storage cohort from the held managed snapshot. */
export async function projectManagedStorage(input: {
  capture: ManagedSourceCapture;
  rows: Map<string, ManagedRow[]>;
  policyCount: number | undefined;
  subjects: ManagedIdentityMappingResult["subjects"];
  sources: ReadonlyMap<string, ManagedS3Source> | undefined;
}): Promise<ManagedStorageProjection[]> {
  const { capture, rows, policyCount, subjects, sources } = input;
  const buckets = rows.get("storage.buckets") ?? [], objects = rows.get("storage.objects") ?? [];
  if (!buckets.length && !objects.length) return [];
  if (!sources || policyCount !== 0) fail("unsupported_table", "storage.objects");
  const erased = new Set((rows.get("public.identity_privacy_erasures") ?? [])
    .filter(row => typeof row.completed_at === "string" && typeof row.principal_id === "string")
    .map(row => String(row.principal_id).toLowerCase()));
  const subjectIds = new Map<string, string>();
  for (const subject of subjects) {
    const key = subject.managedId.toLowerCase();
    if (subjectIds.has(key)) fail("target_conflict", "auth.users");
    subjectIds.set(key, subject.principalId);
  }
  const owner = (row: ManagedRow, relation: string): void => {
    const current = row.owner_id, old = row.owner;
    if (current !== null && current !== undefined && (typeof current !== "string" || !current)
      || old !== null && old !== undefined && (typeof old !== "string" || !old)
      || typeof current === "string" && typeof old === "string" && current.toLowerCase() !== old.toLowerCase())
      fail("invalid_input", relation);
    const value = current ?? old;
    if (typeof value === "string" && (erased.has(value.toLowerCase()) || !subjectIds.has(value.toLowerCase())))
      fail("target_conflict", relation);
  };
  const acceptedBuckets = new Map<string, ManagedRow>();
  for (const bucket of buckets) {
    if (typeof bucket.id !== "string" || !bucket.id || bucket.name !== bucket.id || acceptedBuckets.has(bucket.id)
      || bucket.public !== false || bucket.type !== "STANDARD"
      || bucket.max_file_size_kb !== undefined && bucket.max_file_size_kb !== null
      || bucket.file_size_limit !== undefined && bucket.file_size_limit !== null
      || bucket.allowed_mime_types !== null
      || bucket.avif_autodetection !== false || bucket.versioning_status !== "DISABLED"
      || bucket.lifecycle_configuration !== null || bucket.lifecycle_configuration_generation !== null)
      fail("unsupported_table", "storage.buckets");
    owner(bucket, "storage.buckets");
    acceptedBuckets.set(bucket.id, bucket);
  }
  const byBucket = new Map<string, ManagedRow[]>([...acceptedBuckets.keys()].map(bucket => [bucket, []]));
  for (const object of objects) {
    if (typeof object.bucket_id !== "string" || !acceptedBuckets.has(object.bucket_id)
      || typeof object.id !== "string" || !object.id
      || typeof object.name !== "string" || !object.name
      || object.archived_at !== null || object.is_delete_marker !== false || object.is_versioned !== false
      || object.version !== null && (typeof object.version !== "string" || !object.version))
      fail("unsupported_table", "storage.objects");
    owner(object, "storage.objects");
    if (object.path_tokens !== undefined && JSON.stringify(object.path_tokens) !== JSON.stringify(object.name.split("/")))
      fail("invalid_input", "storage.objects");
    byBucket.set(object.bucket_id, [...(byBucket.get(object.bucket_id) ?? []), object]);
  }
  if (acceptedBuckets.size !== byBucket.size) fail("unsupported_table", "storage.buckets");
  const projected: ManagedStorageProjection[] = [];
  for (const [bucket, records] of byBucket) {
    const source = sources.get(bucket);
    if (!source || sources.size !== byBucket.size) fail("invalid_input", "storage.buckets");
    const references: S3SourceReferenceSnapshot["objects"][number][] = [];
    const keys = new Set<string>();
    for (const row of records) {
      const key = String(row.name);
      if (keys.has(key)) fail("target_conflict", "storage.objects");
      keys.add(key);
      const metadata = row.metadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) fail("invalid_input", "storage.objects");
      const stored = metadata as ManagedRow;
      const read = await source.read(key);
      if (!Number.isSafeInteger(stored.size) || stored.size !== read.object.bytes
        || typeof stored.mimetype !== "string" || stored.mimetype !== read.object.metadata["s3.content-type"]
        || stored.cacheControl !== undefined && stored.cacheControl !== null && typeof stored.cacheControl !== "string"
        || (stored.cacheControl || undefined) !== read.object.metadata["s3.cache-control"]
        || stored.contentEncoding !== undefined && stored.contentEncoding !== null
          && typeof stored.contentEncoding !== "string"
        || (stored.contentEncoding || undefined) !== read.object.metadata["s3.content-encoding"]
        || stored.expires !== undefined && stored.expires !== null)
        fail("target_conflict", "storage.objects");
      const user = row.user_metadata;
      if (user !== null && (typeof user !== "object" || Array.isArray(user))) fail("invalid_input", "storage.objects");
      const userPairs = Object.entries(user ?? {});
      if (userPairs.some(([name, value]) => typeof value !== "string"
        || read.object.metadata[`s3.user.${name.toLowerCase()}`] !== value)
        || Object.keys(read.object.metadata).filter(name => name.startsWith("s3.user.")).length !== userPairs.length)
        fail("target_conflict", "storage.objects");
      references.push({ key, version: read.object.version, bytes: read.object.bytes,
        sha256: read.object.sha256, metadata: read.object.metadata });
    }
    const reference: S3SourceReferenceSnapshot = { bucket, snapshotId: capture.observation.snapshot,
      features: { nativeVersionHistory: "none", objectTags: "none", multipartUploads: "none" },
      objects: references, obligations: [] };
    const census = await source.captureAgainstReferences(async () => reference);
    projected.push({ bucket, source, census,
      inventory: { sourceId: capture.sourceId, snapshot: { kind: "quiesced", id: capture.observation.snapshot },
        objects: census.objects } });
  }
  if (sources.size !== byBucket.size) fail("invalid_input", "storage.buckets");
  return projected;
}
