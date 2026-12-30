import type { Finding } from "../storefront/registry/index.js";

export type { Finding, StorefrontCapability, StorefrontFlowDescriptor } from "../storefront/registry/index.js";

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
