/** Actionable finding reported by storefront verification or readiness evaluation. @experimental */
export type Finding = { observed: string; cause: string; fix: string; recheck: string; file?: string };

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
