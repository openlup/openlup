/** Actionable finding reported by storefront verification or readiness evaluation. @experimental */
export type Finding = { observed: string; cause: string; fix: string; recheck: string; file?: string };

/**
 * A proposed buyer selection for a read-only checkout assessment. Prices and eligibility stay with the host.
 * @experimental
 */
export type CheckoutGoal = {
  readonly configuration: string;
  readonly client: "managed" | "owned";
  readonly cadenceDays?: number | undefined;
  readonly capabilities?: readonly string[] | undefined;
} & (
  | { readonly schemaVersion?: undefined; readonly lines: readonly {
      readonly lineKey?: undefined; readonly sku: string; readonly quantity: number; readonly mode: "one_time" | "subscription";
    }[] }
  | { readonly schemaVersion: 2;
    /** Optional comparison against the paid purchase. Never changes the host quote. */
    readonly expectedTotal?: { readonly amountMinor: number; readonly currency: string } | undefined;
    readonly lines: readonly ({
      readonly lineKey: string; readonly quantity: number; readonly mode: "one_time" | "subscription";
    } & (
      | { readonly sku: string; readonly bundle?: never }
      | { readonly sku?: never; readonly bundle: {
          readonly code: string; readonly choices?: readonly { readonly sku: string; readonly quantity: number }[] | undefined;
        } }
    ))[];
    readonly groups?: readonly { readonly cadenceDays: number; readonly lineKeys: readonly string[] }[] | undefined }
);

/** One installed capability, its observed configuration and the next step for this selection. @experimental */
export interface CheckoutGoalRequirement {
  readonly id: string;
  readonly support: string;
  readonly configuration: "bound" | "unconfirmed" | "refused";
  readonly proof: "proven" | "unmet" | "not_run";
  readonly action: "ready" | "configure" | "extend_app" | "change_platform" | "unknown";
  readonly flows: readonly string[];
  readonly guide: string;
}

/** A goal is met only with a complete matching observation of every requirement. @experimental */
export interface CheckoutGoalReport {
  readonly ok: boolean;
  readonly goal: CheckoutGoal;
  /** Version 2 applies only to the observed profile, without live provider qualification. */
  readonly scope?: "local_profile";
  readonly limitations?: readonly string[];
  readonly requirements: readonly CheckoutGoalRequirement[];
  readonly findings: readonly (Finding & { readonly code: string })[];
}

/** The installed requirements for one flow, independent of any workspace proof file. @experimental */
export interface StorefrontFlowDescriptor {
  id: string;
  supported: boolean;
  operations: readonly string[];
  channels: readonly { id: string; widths?: readonly number[] }[];
  tiers: readonly {
    id: string;
    widths?: readonly number[];
    scenarios: readonly { id: string; result: "passed" | "safety_only" }[];
  }[];
  gaps?: readonly Finding[];
}

/**
 * One capability a selling store may need, and whether this installed version
 * of the package offers it.
 *
 * - `id` names the capability, never a gap (`^[a-z][a-z0-9_]*$`). It is never
 *   renamed; a wrong entry is superseded by a new id.
 * - `level` is `supported` or `unsupported` in this version. The set is open: a
 *   reader keeps a default branch for a level added later. Every entry states
 *   its level; there is no default.
 * - `statement` says what the capability is, in one sentence without a final
 *   period that stays true when `level` changes. Derive "not yet" wording from `level`, never from
 *   `statement`.
 * - `meanwhile` says what a store does while the capability is not supported;
 *   it is `null` exactly when `level` is `supported`.
 * - `closedBy` names who must act to make it supported.
 * - `appliesTo` is the neutral condition under which the capability matters for
 *   selling: an open-set `id` and a `text` that starts "Stores that" or "Stores
 *   whose". A store that does not meet the condition is not affected.
 * - `liveQualification` names the provider module's remaining live checks where applicable.
 *
 * @experimental
 */
export type StorefrontCapability = {
  readonly id: string;
  readonly level: "supported" | "unsupported" | (string & {});
  readonly statement: string;
  readonly meanwhile: string | null;
  readonly closedBy: "platform" | "provider_module" | "store" | (string & {});
  readonly appliesTo: { readonly id: string; readonly text: string };
  readonly liveQualification?: { readonly closedBy: "provider_module"; readonly action: string };
};
