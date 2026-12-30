import type { storefrontAnchor } from "../index.js";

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

/** A buyer action or state the scenario expects, with the actions that state must offer. */
type StorefrontExpectedProgress = { readonly state: string; readonly offers: readonly string[] };

/**
 * One storefront proof scenario: a buyer journey with a stimulus, the ledger
 * safety it must keep, the progress it must reach and the control that must
 * keep that progress from being reached.
 *
 * Step kinds, safety rules and control kinds are run by the storefront runner.
 * This step, safety and control language is public at `testing` maturity, so
 * its shape may change in a minor release with an upgrade note.
 *
 * - `requires.outcomes` lists the outcomes a run's outcome driver must declare
 *   for the scenario to be admitted; empty means none. It names no tier: the
 *   highest tier at which a store can prove the scenario is the highest tier
 *   whose driver declares these outcomes.
 * - `budget.creates` is the number of distinct create commands one run may
 *   send: creates under a command key no earlier create of the run sent, or
 *   without a key. A create under a key an earlier create sent is a replay.
 *   Whether a buyer action sends a create is stated by its act step's
 *   `submitsCreate`, never inferred from the page. The first create of a step
 *   whose act submits a create is the action's own request: under a new key
 *   it is a distinct create, under a kept key it is free, unless a distinct
 *   create follows it in the same step, which makes it a replay. The slot of
 *   the own request is the step's alone and closes when the step ends, sent
 *   or not. Besides it, each action that submits a create may send one
 *   replay, the controller's single exact replay, blocked or not, counted
 *   with every replay up to the next such action (an act that sends no
 *   create, a reload or a wait opens no new allowance), and the run is
 *   stopped with `request_budget_exceeded` past it.
 * - `text` holds one sentence each on the stimulus, the safety rule, the
 *   progress and the control.
 * - Step, `noAttemptAfter` and `control.from` indices
 *   count from 0 within `steps`.
 *
 * @experimental
 */
export type StorefrontScenario = {
  readonly id: string;
  readonly title: string;
  readonly purchaseMode: "one_time" | "subscription" | (string & {});
  readonly requires: { readonly outcomes: readonly string[] };
  readonly budget: { readonly creates: number };
  readonly text: { readonly stimulus: string; readonly safety: string; readonly progress: string; readonly control: string };
  readonly steps: readonly (
    /** Store-owned steps up to the first buyer action. */
    | { readonly kind: "arrange" }
    /** After a reload: arrange again, or re-type the details only; `edit` names a field to change. */
    | { readonly kind: "rearrange"; readonly edit?: string }
    /** Withhold the response to the first create the next `act` sends. */
    | { readonly kind: "withhold" }
    /**
     * Perform a buyer action. `submitsCreate` states whether the action sends the create command (placing the
     * order) or not (continuing or retrying a payment): it is required, because only such an action holds the slot
     * of its own request and opens a new replay allowance (see `budget.creates`). `twice` performs it twice and
     * holds the first create until the second was attempted, so it needs `submitsCreate: true`.
     */
    | { readonly kind: "act"; readonly action: string; readonly submitsCreate: boolean; readonly twice?: boolean }
    | { readonly kind: "reload" }
    /** Wait for a state and the actions it must offer; `byPolicy` replaces both per changed-payload policy. */
    | (StorefrontExpectedProgress & { readonly kind: "expect"; readonly byPolicy?: Readonly<Record<string, StorefrontExpectedProgress>> })
    /** Ask the outcome driver for one outcome. */
    | { readonly kind: "outcome"; readonly outcome: string }
  )[];
  readonly safety: {
    readonly maxPayableOrders?: number;
    readonly maxHolds?: number;
    readonly maxAttempts?: number;
    readonly maxCaptures?: number;
    /** No payment attempt after the step at this index: every later ledger read shows the attempts read when that step ended. */
    readonly noAttemptAfter?: number;
    /** Attempts never exceed the declines the outcome driver produced so far plus one. */
    readonly attemptsPerDecline?: boolean;
    /**
     * States that must not be shown, per run. `control`: forbidden in the control
     * run from its first sample on: outcomes a page whose status reads are blocked
     * cannot know (awaiting states stay allowed; the state the control negates is
     * left to `vacuous_progress`). `clean.ruledOut`: forbidden in
     * the clean run from its first sample on: outcomes the scenario rules out.
     * `clean.afterShowing`: once the clean run has shown `state`, each of
     * `regressions` (a pre-outcome state) is forbidden too.
     */
    readonly forbiddenStates?: {
      readonly control: readonly string[];
      readonly clean: {
        readonly ruledOut: readonly string[];
        readonly afterShowing?: { readonly state: string; readonly regressions: readonly string[] };
      };
    };
  };
  readonly control: {
    readonly kind: "none" | "block_read" | "omit_action" | "other_policy" | (string & {});
    /** The state the control must keep from being reached; `null` for `none` and for `other_policy`, whose state follows the declared policy. */
    readonly negates: string | null;
    /** `block_read`: the commands blocked, from the step at index `from`. */
    readonly commands?: readonly ("create" | "read")[];
    readonly from?: number;
    /** `omit_action`: the omitted action. */
    readonly action?: string;
    /** Whether outcome steps from the control's start run (`kept`, the default) or not (`skipped`); an `omit_action` control starts at the omitted action. */
    readonly outcomes?: "kept" | "skipped";
  };
};

/**
 * One permanent fixture state name and the facts and actions any rendering must
 * expose. Routes, selections, copy and prices belong to the store. `anchor` is
 * the expected `data-openlup-state` value from `storefrontAnchor.state`. With
 * `null`, the host shows the surface without a state anchor for this fixture.
 * A later state anchor added to `storefrontAnchor.state` may replace `null` in
 * a superseding entry.
 * `scenarios` lists existing journeys associated with this state; visiting it
 * depends on store-owned arrangement. An empty list means no runner journey
 * yet. `reach` tells a host
 * whether to open a surface address, its selection entry, or drive a journey.
 * `clock` is fixed epoch milliseconds; `seed` is an opaque identifier prefix.
 * Names are never renamed: retain an incorrect row and set `supersededBy`.
 *
 * @experimental
 */
export type StorefrontFixtureState = {
  readonly id: `${string}.${string}`;
  readonly surface: "product" | "cart" | "checkout" | "account";
  readonly anchor: keyof typeof storefrontAnchor.state | null;
  readonly reach: "address" | "selection" | "driven";
  readonly clock: number;
  readonly seed: string;
  readonly scenarios: readonly string[];
  readonly obligations: readonly {
    readonly fact: string;
    /** Empty when the surface offers no anchored buyer action. */
    readonly offers: readonly (keyof typeof storefrontAnchor.action)[];
    readonly authority: "catalogue" | "buyer" | "quote" | "payment" | "activation" | "recovery" | "account";
  }[];
  readonly supersededBy?: `${string}.${string}`;
};

export type StorefrontFixtureDeclaration = Omit<StorefrontFixtureState, "scenarios"> & {
  readonly scenarios: readonly string[] | { readonly flow: string };
};

export type StorefrontScenarioDeclaration = {
  readonly scenario: StorefrontScenario;
  readonly requiredTiers: readonly string[];
  /** A matching PostgreSQL purchase observation is required only when this mode is requested. */
  readonly checkoutEvidence?: boolean;
  readonly readinessReason: string;
};

export type StorefrontRegistryDefinition = {
  readonly flows: readonly (Omit<StorefrontFlowDescriptor, "tiers"> & {
    readonly tierWidths?: Readonly<Record<string, readonly number[]>>;
    readonly scenarios: readonly StorefrontScenarioDeclaration[];
  })[];
  readonly fixtureStates: readonly StorefrontFixtureDeclaration[];
  readonly capabilities: readonly StorefrontCapability[];
  /** Keep opt-in requirements separate from published v1 capability and flow records. */
  readonly checkoutRules: readonly {
    readonly capability: string;
    readonly when: "always" | "subscription" | "mixed";
    readonly flows: readonly string[];
    readonly defaultProofFlow?: string;
    /** Local version 2 opt-in retains the v1 capability and adds explicit proof obligations. */
    readonly localV2?: { readonly flows: readonly string[]; readonly limitation: string };
  }[];
};
