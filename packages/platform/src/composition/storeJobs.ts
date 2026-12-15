import { createHash } from "node:crypto";
import {
  createScheduledJobRegistry,
  type ScheduledJob,
  type ScheduledJobFencing,
} from "../scheduler/index.js";
import {
  computeUtcCronStats,
  parseUtcCron,
  projectNextCronRuns,
  safeCronExpressionFromCadenceSeconds,
} from "./cronSchedule.js";

/** Who owns the background job definition in the repository. @experimental */
export type StoreJobOwner = "platform" | "store";

/** Whether configuration overrides are permitted for this job or locked to code. @experimental */
export type StoreJobEditability = "editable" | "codeLocked";

/** Declarative job trigger cadence or UTC crontab schedule. @experimental */
export type StoreJobScheduleSpec =
  | { readonly kind: "cron"; readonly expression: string }
  | { readonly kind: "cadence_seconds"; readonly seconds: number };

/** Explicit operational or SQL constraint declared alongside a store job. @experimental */
export type StoreJobConstraint =
  | {
      readonly kind: "max_success_gap_seconds";
      readonly maxSeconds: number;
      readonly source: string;
      readonly reason: string;
    }
  | {
      readonly kind: "min_host_margin_seconds";
      readonly marginSeconds: number;
      readonly reason: string;
    }
  | {
      readonly kind: "custom";
      readonly code: string;
      readonly summary: string;
      readonly source?: string;
    };

/** 6-fact commercial policy reference linked to a background job definition. @experimental */
export interface StoreJobPolicyRef {
  readonly key: string;
  readonly author: string;
  readonly consumer: string;
  readonly effectiveTiming: string;
  readonly supportedRails: readonly string[];
  readonly frozenRecordImpact: string;
  readonly deliveryMode: "code" | "database" | "runtime_override";
}

/** Single job definition contributed by OpenLup or a merchant store before composition. @experimental */
export interface StoreJobDefinition {
  readonly definitionId: string;
  readonly instanceKey?: string;
  readonly scope?: string;
  readonly aliases?: readonly string[];
  readonly requiredEffects?: readonly string[];
  readonly owner: StoreJobOwner;
  readonly editability?: StoreJobEditability;
  readonly sourcePointer: string;
  readonly schedule: StoreJobScheduleSpec;
  readonly fencing: ScheduledJobFencing;
  readonly lease?: { readonly seconds: number };
  readonly httpPath?: string;
  readonly critical?: boolean;
  readonly constraints?: readonly StoreJobConstraint[];
  readonly policyRefs?: readonly StoreJobPolicyRef[];
  readonly runtimeDefaults?: Readonly<Record<string, unknown>>;
  readonly run: ScheduledJob["run"];
}

/** Targeted field override applied on top of a contributed job definition. @experimental */
export interface StoreJobOverride {
  readonly instanceKey?: string;
  readonly scope?: string;
  readonly aliases?: readonly string[];
  readonly addAliases?: readonly string[];
  readonly requiredEffects?: readonly string[];
  readonly addRequiredEffects?: readonly string[];
  readonly owner?: StoreJobOwner;
  readonly editability?: StoreJobEditability;
  readonly sourcePointer?: string;
  readonly schedule?: StoreJobScheduleSpec;
  readonly fencing?: ScheduledJobFencing;
  readonly lease?: { readonly seconds: number } | null;
  readonly httpPath?: string;
  readonly critical?: boolean;
  readonly constraints?: readonly StoreJobConstraint[];
  readonly policyRefs?: readonly StoreJobPolicyRef[];
  readonly runtimeDefaults?: Readonly<Record<string, unknown>>;
  readonly run?: ScheduledJob["run"];
}

/** Composition inputs pinning a store's background work graph from TS definitions. @experimental */
export interface ComposeStoreJobsOptions {
  readonly storeId: string;
  readonly profile: string;
  readonly buildId: string;
  readonly artifactDigest?: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly overrides?: Readonly<Record<string, StoreJobOverride>>;
  readonly replace?: Readonly<Record<string, StoreJobDefinition>>;
  readonly custom?: readonly StoreJobDefinition[];
  readonly locked?: readonly string[];
}

/** Static, JSON-safe description of one composed store job instance. @experimental */
export interface StoreJobProjectedEntry {
  readonly definitionId: string;
  readonly instanceKey: string;
  readonly scope: string;
  readonly aliases: readonly string[];
  readonly requiredEffects: readonly string[];
  readonly owner: StoreJobOwner;
  readonly editability: StoreJobEditability;
  readonly sourcePointer: string;
  readonly schedule: StoreJobScheduleSpec;
  readonly effectiveCronExpression: string;
  readonly fencing: ScheduledJobFencing;
  readonly leaseSeconds: number | null;
  readonly httpPath: string;
  readonly critical: boolean;
  readonly constraints: readonly StoreJobConstraint[];
  readonly policyRefs: readonly StoreJobPolicyRef[];
  readonly runtimeDefaults: Readonly<Record<string, unknown>>;
}

/** Build provenance bound to a composition without altering `definitionDigest`. @experimental */
export interface StoreJobsBuildIdentity {
  readonly buildId: string;
  readonly artifactDigest: string | null;
  readonly codeIdentityDigest: string;
}

/** Versioned schema 1 static store job projection. @experimental */
export interface StoreJobsProjection {
  readonly schemaVersion: 1;
  readonly storeId: string;
  readonly profile: string;
  readonly definitionDigest: string;
  readonly buildIdentity: StoreJobsBuildIdentity;
  readonly jobs: readonly StoreJobProjectedEntry[];
  readonly aliasIndex: Readonly<Record<string, string>>;
}

/** Result of composing store jobs: static projection + executable `ScheduledJob` registry. @experimental */
export interface StoreJobsComposition {
  readonly projection: StoreJobsProjection;
  readonly jobs: readonly ScheduledJob[];
  readonly byInstanceKey: Readonly<Record<string, StoreJobProjectedEntry>>;
  resolveInstanceKey(keyOrAlias: string): string | undefined;
}

/** Live deployment control state observed for one job instance. @experimental */
export interface StoreJobLiveState {
  readonly pausedUntil?: string | null;
  readonly minIntervalSeconds?: number | null;
  readonly configRevision?: number | null;
  readonly activeOverride?: Readonly<Record<string, unknown>> | null;
  readonly overrideExpiresAt?: string | null;
}

/** Inputs for projecting live deployment previews (`asOf`, pauses, overrides, identity). @experimental */
export interface StoreJobsDeploymentInput {
  readonly asOf: string;
  readonly runnerMode: "http-cron" | "worker" | "none";
  readonly runtimeIdentity?: string | null;
  readonly clockSource?: string | null;
  readonly executorVersion?: string | null;
  readonly previewCount?: number;
  readonly liveStateByInstanceKey?: Readonly<Record<string, StoreJobLiveState>>;
}

/** Live deployment projection entry for one job instance. @experimental */
export interface StoreJobDeploymentEntry {
  readonly instanceKey: string;
  readonly paused: boolean;
  readonly pausedUntil: string | null;
  readonly effectiveMinIntervalSeconds: number;
  readonly configRevision: number | null;
  readonly overrideExpiresAt: string | null;
  readonly effectiveRuntimeConfig: Readonly<Record<string, unknown>>;
  readonly schedulePreview: readonly string[];
}

/** Time-bound deployment projection kept strictly separate from `definitionDigest`. @experimental */
export interface StoreJobsDeploymentProjection {
  readonly schemaVersion: 1;
  readonly storeId: string;
  readonly profile: string;
  readonly definitionDigest: string;
  readonly codeIdentityDigest: string;
  readonly asOf: string;
  readonly runnerMode: "http-cron" | "worker" | "none";
  readonly runtimeIdentity: string | null;
  readonly clockSource: string | null;
  readonly executorVersion: string | null;
  readonly entries: readonly StoreJobDeploymentEntry[];
  readonly unknowns: readonly string[];
}

function assertNonEmptyText(value: unknown, code: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(code);
  }
  return value.trim();
}

function normalizeJsonValue(value: unknown, path: string): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`store_jobs_non_finite_number:${path}`);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => normalizeJsonValue(item, `${path}[${idx}]`));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (key === "__proto__") continue;
      const child = record[key];
      if (child === undefined) continue;
      if (typeof child === "function" || typeof child === "symbol") {
        throw new Error(`store_jobs_non_serializable_value:${path}.${key}`);
      }
      out[key] = normalizeJsonValue(child, `${path}.${key}`);
    }
    return out;
  }
  throw new Error(`store_jobs_non_serializable_value:${path}`);
}

function normalizeRuntimeDefaults(raw: Readonly<Record<string, unknown>> | undefined, key: string): Readonly<Record<string, unknown>> {
  if (!raw) return Object.freeze({});
  return Object.freeze(normalizeJsonValue(raw, `runtimeDefaults.${key}`) as Record<string, unknown>);
}

function canonicalSha256(value: unknown): string {
  const normalized = normalizeJsonValue(value, "digest");
  return `sha256:${createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex")}`;
}

function uniqueSorted(values: readonly string[], exclude?: string): readonly string[] {
  const set = new Set<string>();
  for (const item of values) {
    const trimmed = assertNonEmptyText(item, "store_jobs_empty_identifier");
    if (trimmed !== exclude) set.add(trimmed);
  }
  return Object.freeze([...set].sort());
}

function validateSchedule(schedule: StoreJobScheduleSpec, instanceKey: string): string {
  if (schedule.kind === "cron") {
    const parsed = parseUtcCron(schedule.expression);
    computeUtcCronStats(parsed);
    return parsed.expression;
  }
  if (!Number.isInteger(schedule.seconds) || schedule.seconds < 1) {
    throw new Error(`store_jobs_schedule_invalid:${instanceKey}`);
  }
  return safeCronExpressionFromCadenceSeconds(schedule.seconds) ?? "* * * * *";
}

function validateHttpPath(path: string | undefined, instanceKey: string): string {
  if (path === undefined) {
    return /^[A-Za-z0-9._:-]+$/.test(instanceKey)
      ? `/api/cron/${instanceKey}`
      : `/api/cron/${encodeURIComponent(instanceKey)}`;
  }
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) throw new Error(`store_jobs_http_path_invalid:${instanceKey}`);
  return trimmed;
}

function validateConstraints(constraints: readonly StoreJobConstraint[] | undefined, key: string): readonly StoreJobConstraint[] {
  if (!constraints?.length) return Object.freeze([]);
  return Object.freeze(
    constraints.map((constraint) => {
      if (constraint.kind === "max_success_gap_seconds") {
        if (!Number.isInteger(constraint.maxSeconds) || constraint.maxSeconds < 1) {
          throw new Error(`store_jobs_constraint_invalid:${key}`);
        }
        assertNonEmptyText(constraint.source, `store_jobs_constraint_invalid:${key}`);
        assertNonEmptyText(constraint.reason, `store_jobs_constraint_invalid:${key}`);
        return Object.freeze({ ...constraint });
      }
      if (constraint.kind === "min_host_margin_seconds") {
        if (!Number.isInteger(constraint.marginSeconds) || constraint.marginSeconds < 1) {
          throw new Error(`store_jobs_constraint_invalid:${key}`);
        }
        assertNonEmptyText(constraint.reason, `store_jobs_constraint_invalid:${key}`);
        return Object.freeze({ ...constraint });
      }
      assertNonEmptyText(constraint.code, `store_jobs_constraint_invalid:${key}`);
      assertNonEmptyText(constraint.summary, `store_jobs_constraint_invalid:${key}`);
      return Object.freeze({ ...constraint });
    }),
  );
}

function validatePolicyRefs(refs: readonly StoreJobPolicyRef[] | undefined, key: string): readonly StoreJobPolicyRef[] {
  if (!refs?.length) return Object.freeze([]);
  return Object.freeze(
    refs.map((ref) => {
      assertNonEmptyText(ref.key, `store_jobs_policy_ref_invalid:${key}`);
      assertNonEmptyText(ref.author, `store_jobs_policy_ref_invalid:${key}`);
      assertNonEmptyText(ref.consumer, `store_jobs_policy_ref_invalid:${key}`);
      assertNonEmptyText(ref.effectiveTiming, `store_jobs_policy_ref_invalid:${key}`);
      assertNonEmptyText(ref.frozenRecordImpact, `store_jobs_policy_ref_invalid:${key}`);
      return Object.freeze({
        ...ref,
        supportedRails: Object.freeze([...ref.supportedRails]),
      });
    }),
  );
}

function resolveTargetLookup(
  definitions: readonly StoreJobDefinition[],
  customDefinitions: readonly StoreJobDefinition[] = [],
) {
  const baseKeys = new Set<string>();
  const allKeys = new Set<string>();
  const baseAliases = new Map<string, string>();
  const allAliases = new Map<string, string>();
  const baseDefIdToKeys = new Map<string, string[]>();
  const allDefIdToKeys = new Map<string, string[]>();

  const register = (def: StoreJobDefinition, isBase: boolean): void => {
    const defId = assertNonEmptyText(def.definitionId, "store_jobs_definition_id_required");
    const key = def.instanceKey?.trim() || defId;
    if (allKeys.has(key)) throw new Error(`store_jobs_duplicate_identity:${key}`);
    allKeys.add(key);
    if (isBase) {
      baseKeys.add(key);
      baseDefIdToKeys.set(defId, [...(baseDefIdToKeys.get(defId) ?? []), key]);
    }
    allDefIdToKeys.set(defId, [...(allDefIdToKeys.get(defId) ?? []), key]);
    for (const rawAlias of def.aliases ?? []) {
      const alias = assertNonEmptyText(rawAlias, "store_jobs_empty_identifier");
      const existingOwner = allAliases.get(alias);
      if (existingOwner && existingOwner !== key) throw new Error(`store_jobs_duplicate_identity:${alias}`);
      allAliases.set(alias, key);
      if (isBase) baseAliases.set(alias, key);
    }
  };

  for (const def of definitions) register(def, true);
  for (const def of customDefinitions) register(def, false);

  const resolveFrom = (
    target: string,
    keys: ReadonlySet<string>,
    aliases: ReadonlyMap<string, string>,
    defIdToKeys: ReadonlyMap<string, readonly string[]>,
  ): string => {
    const trimmed = target.trim();
    if (keys.has(trimmed)) return trimmed;
    const aliased = aliases.get(trimmed);
    if (aliased) return aliased;
    const byDefId = defIdToKeys.get(trimmed);
    if (byDefId?.length === 1) return byDefId[0]!;
    if (byDefId && byDefId.length > 1) throw new Error(`store_jobs_ambiguous_target:${trimmed}`);
    throw new Error(`store_jobs_unknown_target:${target}`);
  };

  return {
    resolveBaseKey: (target: string) => resolveFrom(target, baseKeys, baseAliases, baseDefIdToKeys),
    resolveLockedKey: (target: string) => resolveFrom(target, allKeys, allAliases, allDefIdToKeys),
    isBaseKey: (key: string) => baseKeys.has(key),
  };
}

function resolveComposeTargets(targets: ReturnType<typeof resolveTargetLookup>, options: ComposeStoreJobsOptions) {
  const collectUnique = <T>(record: Readonly<Record<string, T>> | undefined, errCode: string): Map<string, T> => {
    const map = new Map<string, T>();
    for (const [target, value] of Object.entries(record ?? {})) {
      const key = targets.resolveBaseKey(target);
      if (map.has(key)) throw new Error(`${errCode}:${key}`);
      map.set(key, value);
    }
    return map;
  };

  const includeKeys = options.include ? new Set(options.include.map(targets.resolveBaseKey)) : null;
  const excludeKeys = new Set((options.exclude ?? []).map(targets.resolveBaseKey));
  const overrideByKey = collectUnique(options.overrides, "store_jobs_duplicate_override_target");
  const replaceByKey = collectUnique(options.replace, "store_jobs_duplicate_replace_target");
  const lockedKeys = new Set((options.locked ?? []).map(targets.resolveLockedKey));

  if (includeKeys) {
    for (const key of includeKeys) {
      if (excludeKeys.has(key)) throw new Error(`store_jobs_conflict_include_exclude:${key}`);
    }
    for (const key of [...overrideByKey.keys(), ...replaceByKey.keys(), ...lockedKeys]) {
      if ((overrideByKey.has(key) || replaceByKey.has(key) || targets.isBaseKey(key)) && !includeKeys.has(key)) {
        throw new Error(`store_jobs_conflict_unincluded_modified:${key}`);
      }
    }
  }
  for (const key of excludeKeys) {
    if (overrideByKey.has(key) || replaceByKey.has(key) || lockedKeys.has(key)) {
      throw new Error(`store_jobs_conflict_excluded_modified:${key}`);
    }
  }
  for (const key of overrideByKey.keys()) {
    if (replaceByKey.has(key)) throw new Error(`store_jobs_conflict_override_and_replace:${key}`);
  }

  return { includeKeys, excludeKeys, overrideByKey, replaceByKey, lockedKeys };
}

function applyOverride(base: StoreJobDefinition, override: StoreJobOverride): StoreJobDefinition {
  const targetKey = base.instanceKey?.trim() || base.definitionId.trim();
  const baseEditability: StoreJobEditability = base.editability ?? "editable";
  if (baseEditability === "codeLocked" && override.editability === "editable") {
    throw new Error(`store_jobs_locked_cannot_unlock:${targetKey}`);
  }

  const baseEffects = base.requiredEffects ?? [];
  if (baseEditability === "codeLocked" && override.requiredEffects !== undefined) {
    const nextSet = new Set(override.requiredEffects);
    for (const required of baseEffects) {
      if (!nextSet.has(required)) {
        throw new Error(`store_jobs_locked_effects_immutable:${targetKey}`);
      }
    }
  }

  const nextInstanceKey = override.instanceKey !== undefined
    ? assertNonEmptyText(override.instanceKey, `store_jobs_instance_key_invalid:${targetKey}`)
    : targetKey;
  const preservedRenameAlias = nextInstanceKey !== targetKey ? [targetKey] : [];
  const mergedAliases = [
    ...(override.aliases ?? base.aliases ?? []),
    ...(override.addAliases ?? []),
    ...preservedRenameAlias,
  ];
  const mergedEffects = [
    ...(override.requiredEffects ?? baseEffects),
    ...(override.addRequiredEffects ?? []),
  ];

  return {
    ...base,
    instanceKey: nextInstanceKey,
    scope: override.scope ?? base.scope,
    aliases: mergedAliases,
    requiredEffects: mergedEffects,
    owner: override.owner ?? base.owner,
    editability: override.editability ?? baseEditability,
    sourcePointer: override.sourcePointer ?? base.sourcePointer,
    schedule: override.schedule ?? base.schedule,
    fencing: override.fencing ?? base.fencing,
    lease: override.lease === null ? undefined : (override.lease ?? base.lease),
    httpPath: override.httpPath ?? (nextInstanceKey !== targetKey ? undefined : base.httpPath),
    critical: override.critical ?? base.critical,
    constraints: override.constraints ?? base.constraints,
    policyRefs: override.policyRefs ?? base.policyRefs,
    runtimeDefaults: override.runtimeDefaults !== undefined
      ? { ...(base.runtimeDefaults ?? {}), ...override.runtimeDefaults }
      : base.runtimeDefaults,
    run: override.run ?? base.run,
  };
}

function finalizeDefinition(def: StoreJobDefinition): {
  projected: StoreJobProjectedEntry;
  scheduledJob: ScheduledJob;
} {
  const definitionId = assertNonEmptyText(def.definitionId, "store_jobs_definition_id_required");
  const instanceKey = assertNonEmptyText(def.instanceKey ?? definitionId, `store_jobs_instance_key_invalid:${definitionId}`);
  const sourcePointer = assertNonEmptyText(def.sourcePointer, `store_jobs_source_pointer_required:${instanceKey}`);
  const scope = assertNonEmptyText(def.scope ?? "default", `store_jobs_scope_invalid:${instanceKey}`);
  if (typeof def.run !== "function") throw new Error(`store_jobs_run_handler_required:${instanceKey}`);

  if (def.fencing === "self_fenced" && def.lease !== undefined) {
    throw new Error(`scheduled_job_self_fenced_forbids_lease:${instanceKey}`);
  }
  if (def.fencing === "outer_lease" && (!def.lease || !Number.isInteger(def.lease.seconds) || def.lease.seconds < 1)) {
    throw new Error(`scheduled_job_outer_lease_required:${instanceKey}`);
  }

  const effectiveCronExpression = validateSchedule(def.schedule, instanceKey);
  const httpPath = validateHttpPath(def.httpPath, instanceKey);
  const aliases = uniqueSorted(def.aliases ?? [], instanceKey);
  const requiredEffects = uniqueSorted(def.requiredEffects ?? []);
  const constraints = validateConstraints(def.constraints, instanceKey);
  const policyRefs = validatePolicyRefs(def.policyRefs, instanceKey);
  const runtimeDefaults = normalizeRuntimeDefaults(def.runtimeDefaults, instanceKey);
  const editability: StoreJobEditability = def.editability ?? "editable";

  const projected: StoreJobProjectedEntry = Object.freeze({
    definitionId,
    instanceKey,
    scope,
    aliases,
    requiredEffects,
    owner: def.owner,
    editability,
    sourcePointer,
    schedule: Object.freeze({ ...def.schedule }),
    effectiveCronExpression,
    fencing: def.fencing,
    leaseSeconds: def.lease?.seconds ?? null,
    httpPath,
    critical: def.critical === true,
    constraints,
    policyRefs,
    runtimeDefaults,
  });

  const scheduledJob: ScheduledJob = {
    id: instanceKey,
    schedule: effectiveCronExpression,
    fencing: def.fencing,
    ...(def.lease ? { lease: { seconds: def.lease.seconds } } : {}),
    run: def.run,
  };

  return { projected, scheduledJob };
}

/**
 * Compose contributed platform and store job definitions into one versioned `StoreJobsProjection`
 * and an executable `ScheduledJob[]` registry. Handlers are never called or serialized.
 *
 * @experimental
 */
export function composeStoreJobs(
  definitions: readonly StoreJobDefinition[],
  options: ComposeStoreJobsOptions,
): StoreJobsComposition {
  const storeId = assertNonEmptyText(options.storeId, "store_jobs_store_id_required");
  const profile = assertNonEmptyText(options.profile, "store_jobs_profile_required");
  const buildId = assertNonEmptyText(options.buildId, "store_jobs_build_id_required");

  const customList = options.custom ?? [];
  const targets = resolveTargetLookup(definitions, customList);
  const { includeKeys, excludeKeys, overrideByKey, replaceByKey, lockedKeys } = resolveComposeTargets(targets, options);

  const effectiveDefinitions: StoreJobDefinition[] = [];
  const activeInstanceKeys = new Set<string>();

  for (const base of definitions) {
    const defId = base.definitionId.trim();
    const baseKey = base.instanceKey?.trim() || defId;
    if (includeKeys && !includeKeys.has(baseKey)) continue;
    if (excludeKeys.has(baseKey)) continue;

    let current: StoreJobDefinition = base;
    const replacement = replaceByKey.get(baseKey);
    if (replacement) {
      const repDefId = assertNonEmptyText(replacement.definitionId, "store_jobs_definition_id_required");
      if ((base.editability ?? "editable") === "codeLocked") {
        if ((replacement.editability ?? "editable") !== "codeLocked") {
          throw new Error(`store_jobs_locked_cannot_unlock:${baseKey}`);
        }
        const replacementEffects = new Set(replacement.requiredEffects ?? []);
        for (const required of base.requiredEffects ?? []) {
          if (!replacementEffects.has(required)) {
            throw new Error(`store_jobs_locked_effects_immutable:${baseKey}`);
          }
        }
      }
      const nextKey = replacement.instanceKey?.trim() || repDefId;
      const carriedAliases = [
        ...(base.aliases ?? []),
        ...(nextKey !== baseKey ? [baseKey] : []),
        ...(replacement.aliases ?? []),
      ];
      current = {
        ...replacement,
        definitionId: repDefId,
        aliases: carriedAliases,
      };
    }

    const override = overrideByKey.get(baseKey);
    if (override) {
      current = applyOverride(current, override);
    }
    if (lockedKeys.has(baseKey)) {
      current = { ...current, editability: "codeLocked" };
    }

    const currentKey = current.instanceKey?.trim() || current.definitionId.trim();
    if (activeInstanceKeys.has(currentKey)) {
      throw new Error(`store_jobs_duplicate_identity:${currentKey}`);
    }
    activeInstanceKeys.add(currentKey);
    effectiveDefinitions.push(current);
  }

  for (const customDef of customList) {
    const customDefId = assertNonEmptyText(customDef.definitionId, "store_jobs_definition_id_required");
    const customKey = customDef.instanceKey?.trim() || customDefId;
    if (activeInstanceKeys.has(customKey)) {
      throw new Error(`store_jobs_duplicate_identity:${customKey}`);
    }
    activeInstanceKeys.add(customKey);
    const withLock = lockedKeys.has(customKey)
      ? { ...customDef, editability: "codeLocked" as const }
      : customDef;
    effectiveDefinitions.push(withLock);
  }

  const finalized = effectiveDefinitions.map(finalizeDefinition);
  finalized.sort((a, b) => (a.projected.instanceKey < b.projected.instanceKey ? -1 : a.projected.instanceKey > b.projected.instanceKey ? 1 : 0));

  const seenIdentities = new Set<string>();
  const aliasIndexMutable: Record<string, string> = {};
  const byInstanceKeyMutable: Record<string, StoreJobProjectedEntry> = {};

  for (const item of finalized) {
    const key = item.projected.instanceKey;
    if (seenIdentities.has(key)) throw new Error(`store_jobs_duplicate_identity:${key}`);
    seenIdentities.add(key);
    byInstanceKeyMutable[key] = item.projected;
  }

  for (const item of finalized) {
    const key = item.projected.instanceKey;
    for (const alias of item.projected.aliases) {
      if (seenIdentities.has(alias)) {
        throw new Error(`store_jobs_duplicate_identity:${alias}`);
      }
      seenIdentities.add(alias);
      aliasIndexMutable[alias] = key;
    }
  }

  const projectedJobs = Object.freeze(finalized.map((item) => item.projected));
  const definitionDigest = canonicalSha256({
    schemaVersion: 1,
    storeId,
    profile,
    jobs: projectedJobs,
  });
  const artifactDigest = options.artifactDigest?.trim() || null;
  const codeIdentityDigest = canonicalSha256({
    definitionDigest,
    buildId,
    artifactDigest,
  });

  const projection: StoreJobsProjection = Object.freeze({
    schemaVersion: 1,
    storeId,
    profile,
    definitionDigest,
    buildIdentity: Object.freeze({
      buildId,
      artifactDigest,
      codeIdentityDigest,
    }),
    jobs: projectedJobs,
    aliasIndex: Object.freeze(aliasIndexMutable),
  });

  const jobs = createScheduledJobRegistry(finalized.map((item) => item.scheduledJob));
  const byInstanceKey = Object.freeze(byInstanceKeyMutable);

  return {
    projection,
    jobs,
    byInstanceKey,
    resolveInstanceKey(keyOrAlias: string): string | undefined {
      if (Object.hasOwn(byInstanceKey, keyOrAlias)) return keyOrAlias;
      if (Object.hasOwn(aliasIndexMutable, keyOrAlias)) return aliasIndexMutable[keyOrAlias];
      return undefined;
    },
  };
}

function parseIsoUtcMs(iso: string, errorPrefix: string): number {
  const ms = Date.parse(iso);
  if (typeof iso !== "string" || !Number.isFinite(ms)) {
    throw new Error(`${errorPrefix}:${iso}`);
  }
  return ms;
}

/**
 * Project time-bound deployment previews (`schedulePreview`, pauses, overrides, unknowns)
 * separately from the static `definitionDigest`.
 *
 * @experimental
 */
export function projectStoreJobsDeployment(
  composition: StoreJobsComposition,
  input: StoreJobsDeploymentInput,
): StoreJobsDeploymentProjection {
  const asOfMs = parseIsoUtcMs(input.asOf, "store_jobs_invalid_timestamp");
  const previewCount = input.previewCount ?? 3;
  if (!Number.isInteger(previewCount) || previewCount < 0 || previewCount > 20) {
    throw new Error(`store_jobs_preview_count_invalid:${previewCount}`);
  }

  const unknowns: string[] = [];
  const runtimeIdentity = input.runtimeIdentity?.trim() || null;
  if (!runtimeIdentity) unknowns.push("runtime_identity_unobserved");

  const entries: StoreJobDeploymentEntry[] = [];
  for (const job of composition.projection.jobs) {
    const live = input.liveStateByInstanceKey && Object.hasOwn(input.liveStateByInstanceKey, job.instanceKey)
      ? input.liveStateByInstanceKey[job.instanceKey]
      : undefined;
    if (!live) unknowns.push(`live_state_missing:${job.instanceKey}`);

    const pausedUntil = live?.pausedUntil?.trim() || null;
    const pausedUntilMs = pausedUntil ? parseIsoUtcMs(pausedUntil, `store_jobs_invalid_timestamp:${job.instanceKey}`) : undefined;
    const paused = pausedUntilMs !== undefined && pausedUntilMs > asOfMs;

    const baseCron = parseUtcCron(job.effectiveCronExpression);
    const baseMinInterval = job.schedule.kind === "cadence_seconds"
      ? job.schedule.seconds
      : computeUtcCronStats(baseCron).minimumIntervalSeconds;
    if (live?.minIntervalSeconds !== undefined && live.minIntervalSeconds !== null) {
      if (!Number.isInteger(live.minIntervalSeconds) || live.minIntervalSeconds < 1) {
        throw new Error(`store_jobs_min_interval_invalid:${job.instanceKey}`);
      }
    }
    const effectiveMinIntervalSeconds = live?.minIntervalSeconds && live.minIntervalSeconds > baseMinInterval
      ? live.minIntervalSeconds
      : baseMinInterval;

    const overrideExpiresAt = live?.overrideExpiresAt?.trim() || null;
    const overrideExpiresMs = overrideExpiresAt
      ? parseIsoUtcMs(overrideExpiresAt, `store_jobs_invalid_timestamp:${job.instanceKey}`)
      : undefined;
    const overrideActive = job.editability !== "codeLocked"
      && live?.activeOverride != null
      && (overrideExpiresMs === undefined || overrideExpiresMs > asOfMs);
    const effectiveRuntimeConfig = overrideActive
      ? Object.freeze({ ...job.runtimeDefaults, ...(normalizeRuntimeDefaults(live.activeOverride, job.instanceKey)) })
      : job.runtimeDefaults;

    const schedulePreview = input.runnerMode === "none"
      ? []
      : input.runnerMode === "worker" && job.schedule.kind === "cadence_seconds"
        ? Array.from({ length: previewCount }, (_, index) => {
            const intervalMs = effectiveMinIntervalSeconds * 1_000;
            const startAnchor = pausedUntilMs !== undefined && pausedUntilMs >= asOfMs
              ? pausedUntilMs + intervalMs
              : asOfMs + intervalMs;
            return new Date(startAnchor + index * intervalMs).toISOString();
          })
        : projectNextCronRuns(baseCron, {
            afterMs: asOfMs,
            count: previewCount,
            minSpacingSeconds: effectiveMinIntervalSeconds,
            pausedUntilMs,
          });

    entries.push(Object.freeze({
      instanceKey: job.instanceKey,
      paused,
      pausedUntil,
      effectiveMinIntervalSeconds,
      configRevision: live?.configRevision ?? null,
      overrideExpiresAt: overrideActive ? overrideExpiresAt : null,
      effectiveRuntimeConfig,
      schedulePreview: Object.freeze(schedulePreview),
    }));
  }

  return Object.freeze({
    schemaVersion: 1,
    storeId: composition.projection.storeId,
    profile: composition.projection.profile,
    definitionDigest: composition.projection.definitionDigest,
    codeIdentityDigest: composition.projection.buildIdentity.codeIdentityDigest,
    asOf: new Date(asOfMs).toISOString(),
    runnerMode: input.runnerMode,
    runtimeIdentity,
    clockSource: input.clockSource?.trim() || null,
    executorVersion: input.executorVersion?.trim() || null,
    entries: Object.freeze(entries),
    unknowns: Object.freeze(unknowns),
  });
}
