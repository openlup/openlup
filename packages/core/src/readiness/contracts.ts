import type { OutboxHandlerDescriptor } from "../outbox/index.js";
import type { EventVocabularyEntry } from "../outbox/vocabulary.js";
/** @beta */
export const READINESS_CODES: readonly ["OPENLUP_E_PORT_MISSING", "OPENLUP_E_EVENT_UNHANDLED", "OPENLUP_E_EVENT_DUPLICATE", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_SCHEMA_BEHIND", "OPENLUP_E_SET_MISMATCH", "OPENLUP_E_ENV_MISSING",
  /** Reports the experimental catalogRegistry observation.
   * @experimental
   */
  "registry_missing_referenced_version"] = ["OPENLUP_E_PORT_MISSING", "OPENLUP_E_EVENT_UNHANDLED", "OPENLUP_E_EVENT_DUPLICATE", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_SCHEMA_BEHIND", "OPENLUP_E_SET_MISMATCH", "OPENLUP_E_ENV_MISSING", "registry_missing_referenced_version"] as const;
/** @beta */
export type ReadinessCode = typeof READINESS_CODES[number];
/** @beta */
export interface ReadinessIssue { code: ReadinessCode; package: string; subject: string; fix: string; observation?: string; module?: string }
/** @beta */
export interface SchemaObject { kind: "table" | "column" | "function"; name: string; signature?: string }
/** @beta Version is an adapter-specific migration identity, not inferred from object existence. */
export interface RequiredSchema { version: string; migration: string; objects: readonly SchemaObject[] }
/** @beta */
export interface PackageManifest {
  name: string; version: string; kind: "kernel" | "rail" | "capability" | "implementation";
  emits: readonly string[]; handles: readonly string[];
  schedules: readonly { id: string; cadenceSeconds: number }[];
  routes: readonly string[]; requiredPorts: readonly string[]; env: readonly string[];
  /** Selected logical module within this artifact; kind above remains the artifact kind. */
  module?: {
    id: string; kind: PackageManifest["kind"]; provides: readonly string[];
    dependsOn: readonly { module: string; entries: readonly string[] }[];
  };
  requiredSchema?: RequiredSchema;
}
/** @beta Run-bound handlers are represented by their shared inert descriptors. */
export interface Contribution {
  manifest: PackageManifest;
  handlers: readonly OutboxHandlerDescriptor[];
  schedules: readonly { id: string; cadenceSeconds: number; run: (...args: never[]) => unknown }[];
  routes: readonly { id: string; handle: (...args: never[]) => unknown }[];
}
/** @beta Host-observed inventory, including core. The loader owns completeness. */
export interface LoadedPackage { name: string; version: string; kind: PackageManifest["kind"]; modules?: readonly string[] }
/** @beta Candidate identity must change when configuration, schema or artifact changes. */
export interface CandidateIdentity { artifact: string; configuration: string; environment: string; database: string; schema: string }
/** @beta */
export interface EventExemption { pattern: string; prefix: boolean; owner: string; reason: string; state: "ignored" | "dormant" }
/** @beta */
export interface ReadinessInput {
  candidate: CandidateIdentity; inventoryComplete: boolean;
  loadedPackages: readonly LoadedPackage[]; contributions: readonly Contribution[];
  vocabulary: readonly EventVocabularyEntry[]; exemptions: readonly EventExemption[];
  bindings: { ports: Readonly<Record<string, unknown>>; triggers: Readonly<Record<string, unknown>>; routes: Readonly<Record<string, unknown>>; env: Readonly<Record<string, string | undefined>> };
  /** Optional observed catalogue bindings; absence keeps existing readiness behaviour.
   * @experimental
   */
  catalogRegistry?: CatalogRegistryObservation;
  /** Optional observations consumed by the application verification report.
   * @experimental Storefront verification may change which evidence it accepts.
   */
  storefront?: StorefrontReadinessObservation;
  schemaProbe: SchemaProbePort; probeTimeoutMs?: number;
}
/** @beta A bounded catalog observation, not proof of SQL bodies, ACL or recovery. */
export interface SchemaObservation {
  database: string; version: string | null;
  objects: readonly { object: SchemaObject; present: boolean | null }[];
}
/** @beta */
export interface SchemaProbePort { observe(requirement: RequiredSchema): Promise<SchemaObservation> }
/** @beta Each operation commits before resolving; never lend a producer transaction to dispatch. */
export interface SqlExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: Row[] }>;
}
/** @beta */
export interface ReadinessReport {
  state: "ready" | "unsatisfied" | "unknown";
  candidate: CandidateIdentity; loadedPackages: readonly LoadedPackage[]; issues: readonly ReadinessIssue[];
}

/** @beta Read-only live product type references and the composed registry's matching digests.
 * @experimental
 */
export interface CatalogRegistryObservation {
  database: string;
  /** False means row visibility is incomplete; omission preserves existing observations. */
  complete?: boolean;
  /** A null installed digest means the referenced definition was unavailable. */
  referencedVersions: readonly { key: string; version: number; definitionDigest: string | null; registryDigest: string | null }[];
}

/** Host-supplied storefront bindings, build identity and proof evidence.
 * @experimental The evidence fields may change as storefront verification evolves.
 */
export interface StorefrontReadinessObservation {
  /** Optional observations for the selected checkout goal. @experimental */
  readonly checkoutClient?: "managed" | "owned";
  /** Report the cart returned by host validation. Acceptance alone cannot identify the selected purchase. */
  readonly checkoutSelection?: {
    readonly schemaVersion?: 2;
    readonly accepted: boolean;
    readonly code?: string;
    readonly configuration?: string;
    readonly cadenceDays?: number;
    readonly lines?: readonly ({
      readonly lineKey?: string; readonly quantity: number; readonly mode: "one_time" | "subscription";
    } & (
      | { readonly sku: string; readonly bundle?: never }
      | { readonly sku?: never; readonly bundle: {
          readonly code: string; readonly choices?: readonly { readonly sku: string; readonly quantity: number }[] | undefined;
        } }
    ))[];
    readonly groups?: readonly { readonly cadenceDays: number; readonly lineKeys: readonly string[] }[];
  };
  readonly checkoutInventoryComplete?: boolean;
  readonly configurations: readonly string[];
  /**
   * The purchase modes each configuration sells. Only a configuration that sells nothing but subscriptions proves its
   * usable quote as `consent_required`. An absent entry keeps the requirements of a store with one-time sales.
   */
  readonly purchaseModes?: Readonly<Record<string, readonly string[]>>;
  /** Requested vs effective provider and recurring-work observations consumed by `verifyApp` in `@openlup/platform`. */
  readonly providers?: readonly {
    readonly kind: string; readonly requested: string; readonly effective: string; readonly file: string;
    /** True when the row observes recurring work (renewals or worker) rather than a provider adapter. */
    readonly schedule?: boolean; readonly supported?: boolean; readonly bound?: boolean; readonly passed?: boolean | null;
    readonly code?: string; readonly observed: string; readonly cause: string; readonly fix: string; readonly recheck: string;
  }[];
  /** Target, commercial profile exclusion, proof-binding and inventory observations for truthful readiness reports. */
  readonly readinessMeta?: {
    readonly mode?: "local" | "external"; readonly target?: string; readonly notForLive?: boolean;
    readonly profileExclusions?: readonly { readonly id: string; readonly reason: string }[];
    readonly proofExpected?: { readonly buildDigest?: string | null; readonly configDigest?: string | null; readonly origin?: string | null; readonly mode?: string | null; readonly version?: string | null; readonly scope?: string | null };
    readonly proofObserved?: { readonly buildDigest?: string | null; readonly configDigest?: string | null; readonly origin?: string | null; readonly mode?: string | null; readonly version?: string | null; readonly time?: string | null; readonly scope?: string | null } | null;
    readonly inventory?: { readonly sellableCount: number; readonly totalCount: number; readonly emptySkus?: readonly string[]; readonly file?: string; readonly field?: string; readonly recheck?: string };
  };
  /** Declared host operation names mapped to their composition file pointers. */
  readonly declaredOperations: Readonly<Record<string, string>>;
  readonly boundOperations: readonly string[];
  readonly bindingFile: string;
  /** Receipts already checked by the host. A binding can be an operation or a capability id. */
  readonly recipeReceipts?: readonly { readonly binding: string; readonly mountProof: string; readonly bindingRechecked: boolean }[];
  readonly conditions?: Readonly<Record<string, boolean>>;
  readonly boundCapabilities?: readonly string[];
  readonly build?: {
    readonly packages: readonly { readonly name: string; readonly version: string; readonly integrity?: string }[];
    readonly clients: readonly { readonly name: string; readonly digest: string }[];
    readonly proofFile: string | null;
  };
  /** The complete host-judged snapshot, including retained failures and declared skips. */
  readonly judgedVerdicts?: readonly unknown[];
  /** Inert storefront verdict data for diagnostics when no judged snapshot is supplied. */
  readonly verdicts?: readonly unknown[];
  /** Refusals from the observing harness, keyed by JSON.stringify([scenario, tier, profile, channel, width ?? null]). */
  readonly verdictRefusals?: Readonly<Record<string, {
    readonly observed: string; readonly cause: string; readonly fix: string; readonly recheck: string; readonly file?: string;
  }>>;
  /** A proof declaration could not be read or admitted. No verdict is credited for that declaration. */
  readonly proofFileRefusal?: {
    readonly observed: string; readonly cause: string; readonly fix: string; readonly recheck: string; readonly file: string;
  };
  /** Tier-specific commands may substitute {scenario} and, for browser proofs, {width}. */
  readonly recheckByTier?: Readonly<Record<string, string>>;
  readonly recheck: string;
}
