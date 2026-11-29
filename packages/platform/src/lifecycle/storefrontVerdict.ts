import { browserVerdictSchema, frozenJsonSchema, OPEN_SET_PATTERN, parseVersionedContract, verdictSchema } from "./storefrontVerdictSchema.js";
import { z } from "zod";

/**
 * Codes a storefront verdict's findings carry. The set is open: a reader keeps a
 * default branch for a code it does not know. Each code names the part at fault:
 *
 * - The UI: `duplicate_order` (more payable orders than the scenario allows),
 *   `duplicate_hold` (more orders holding stock), `duplicate_capture` (a payment
 *   captured more than once), `second_attempt` (a payment attempt the scenario
 *   forbids), `forbidden_state_shown` (a state the ledger contradicts, such as
 *   `paid` without a capture), `order_outside_subject` (orders added outside the
 *   run's buyer), `progress_not_reached` (another state shown where the expected
 *   one was due), `policy_mismatch` (changed details handled against the
 *   declared policy), `vacuous_progress` (the control reached the state it must
 *   not reach, so the clean pass proves nothing), `auto_progress_undeclared`
 *   (the UI acted by itself without declaring it).
 * - The adapter or proof file: `adapter_matcher_unmatched` (a command matcher
 *   matched no request), `adapter_anchor_missing` (an anchor did not resolve),
 *   `anchor_hidden` (an anchor resolved but was not visible),
 *   `auto_progress_not_performed` (an action declared in `autoProgress` that the
 *   UI leaves to the buyer).
 * - The harness: `control_not_applied`, `arrange_failed`, `stimulus_not_create`,
 *   `stimulus_not_applied`, `tier_unreachable`, `page_failed`,
 *   `request_budget_exceeded`, `client_state_unisolated` (the page handle
 *   cannot clear client state between the clean and control runs).
 * - The outcome driver: `outcome_failed`.
 * - The observer: `observer_subject_unseen`, `observer_failed`.
 *
 * @experimental
 */
export type StorefrontFindingCode =
  | "duplicate_order"
  | "duplicate_hold"
  | "duplicate_capture"
  | "second_attempt"
  | "forbidden_state_shown"
  | "order_outside_subject"
  | "progress_not_reached"
  | "policy_mismatch"
  | "vacuous_progress"
  | "auto_progress_undeclared"
  | "auto_progress_not_performed"
  | "adapter_matcher_unmatched"
  | "adapter_anchor_missing"
  | "anchor_hidden"
  | "control_not_applied"
  | "arrange_failed"
  | "observer_subject_unseen"
  | "stimulus_not_create"
  | "stimulus_not_applied"
  | "tier_unreachable"
  | "outcome_failed"
  | "observer_failed"
  | "page_failed"
  | "request_budget_exceeded"
  | "client_state_unisolated"
  | (string & {});

/**
 * A storefront verdict, format version 1: what one scenario run observed and
 * concluded. Scenario ids, tiers, channels, results, runs, phases, control kinds,
 * observer kinds, build sources, adapter kinds and finding codes are open sets
 * matching `^[a-z][a-z0-9_]*$`; a reader keeps a default branch for each.
 *
 * No field holds a request body, a response body, a token or a command key value.
 * Unknown fields at any level are kept by `parseStorefrontVerdict`, except an
 * own `__proto__` key, which is dropped so a reader's objects keep their
 * prototype; the runner neither reads nor writes unknown fields.
 *
 * Within format version 1 fields are only added. Until the first release that
 * carries the storefront runner, format version 1 may still be amended without a
 * version bump; afterwards a removed field or changed meaning raises
 * `formatVersion`.
 *
 * @experimental
 */
export type StorefrontVerdict = {
  /** The verdict format version: the runner writes 1, and `parseStorefrontVerdict` refuses a version it does not know. */
  formatVersion: 1;
  /**
   * The run id, as supplied by the caller and checked by the runner against `^[A-Za-z0-9-]{8,40}$`; it names
   * the run subjects. The runner does not check that it is unique.
   */
  runId: string;
  /**
   * When the runner finished the verdict: the caller's `clock.now()`, checked to be integer milliseconds up to
   * the end of the year 9999 and written as a UTC instant (`YYYY-MM-DDTHH:mm:ss.sssZ`). "Newest" means the
   * latest `completedAt`, never a file time.
   */
  completedAt: string;
  /**
   * The id of the scenario that ran, checked by the runner: a `storefrontScenarios` id, or the id of a scenario
   * object the caller passed and the runner found well shaped.
   */
  scenario: string;
  /** The tier the run claims, as supplied by the caller; not verified, and admission does not depend on it. */
  tier: "fixture_preview" | "postgres_sandbox" | (string & {});
  /** The store configuration id, as supplied by the caller; not verified. */
  profile: string;
  /**
   * The channel, as supplied by the caller; not verified, and `browser_ui` when none was given. The runner
   * drives the page handle the same way on every channel; the channel only decides whether `width` is checked.
   */
  channel: "browser_ui" | (string & {});
  /**
   * The viewport width in CSS pixels. For `browser_ui` the runner checks that it is a positive integer and,
   * once the scenario is admitted and the page handle reports a width, that it equals that width. For any
   * other channel it is as supplied by the caller; not verified, and absent when none was given.
   */
  width?: number;
  /**
   * The result the first finding gives in judgement order; without a finding, `passed`, or `safety_only`
   * when the control as run is `none`. `not_run` is missing evidence, never a pass.
   */
  result: "passed" | "failed" | "vacuous" | "safety_only" | "not_run" | (string & {});
  /**
   * The control as run, derived by the runner from the scenario's control: the same, except that an
   * `omit_action` of an action `harness.autoProgress` lists runs as a `block_read` of status reads.
   */
  control: {
    /**
     * `block_read` blocks every matched request of its commands from its step on in the control run,
     * `omit_action` leaves one buyer action (and, when the scenario says so, the outcomes after it) out of the
     * control run, `other_policy` changes nothing and the control run must not show the progress of the
     * changed-payload policy the run did not use, and `none` means no control run.
     */
    kind: "omit_action" | "block_read" | "other_policy" | "none" | (string & {});
    /** The omitted action; present only for `omit_action`. */
    action?: string;
    /**
     * The state name the control must keep from being reached: for `block_read` and `omit_action`, the
     * scenario's `negates`; for `other_policy`, the state the other changed-payload policy expects, whatever
     * the scenario's `negates`; for `none`, the scenario's `negates`, a name or `null`, against which nothing
     * is judged.
     */
    negates: string | null;
    /**
     * Whether the control took effect: for `block_read`, the control blocked at least one request; for
     * `omit_action`, the control run recorded the omitted step; for `other_policy`, a control run started,
     * even one that stopped before its first step. `false` when no control run started: for `none`, when the
     * clean run stopped, or when the scenario ended before any run.
     */
    applied: boolean;
  };
  /**
   * Requests the interceptor matched in the clean run, per matcher: `create`, and `read` only when a read
   * matcher was given. Empty when the scenario ended before any run.
   */
  stimulus: Record<string, number>;
  /**
   * The steps the runner recorded, the clean run's and then the control run's. A run records each step it
   * began, the step it stopped in included; a run that was not stopped ends with its settle window. Empty
   * when no run reached its first step.
   */
  steps: {
    /** The step's index in the scenario, counted from 0 within each run; the index one past the last step is the run's settle window. */
    index: number;
    /** The run the step belongs to: `clean` or `control`. */
    run: "clean" | "control" | (string & {});
    /**
     * `settle` for the settle window, `control` for any other step of the control run from the control's
     * first step on, else `arrange` for an arrange or rearrange step, `observe` for an expect step and
     * `stimulus` for every other step.
     */
    phase: "arrange" | "stimulus" | "control" | "observe" | "settle" | (string & {});
    /**
     * The buyer action of an `act` step, also when it was not performed; `null` for any other step, for the
     * action the control run omits, and for an `omit_action` control's action that `harness.autoProgress`
     * lists, which neither run performs.
     */
    action: string | null;
    /**
     * The state an `expect` step looked for, as `state:<value>`, under the changed-payload policy the run used:
     * `update_in_place` when the proof file declares it, else `refuse_changed`, also without a proof file;
     * `null` for any other step.
     */
    expectedAnchor: string | null;
    /**
     * The visible anchors after the step, as `state:<value>` and `action:<value>`, from the page handle as
     * supplied by the caller; not verified. Empty when they were not read: the run stopped in this step
     * before sampling, unless its arrangement completed, or the read failed.
     */
    observedAnchors: string[];
    /**
     * The page's path after the step, without query or fragment, from the page handle as supplied by the
     * caller; not verified. `null` when it was not read, as for `observedAnchors`.
     */
    path: string | null;
    /**
     * Milliseconds from the step's start to the end of its sampling, by the caller's clock, rounded; when the
     * runner skipped the sampling, to the end of the step.
     */
    elapsedMs: number;
    /**
     * The create and read requests the interceptor matched while this step was current, in the order seen,
     * including ones blocked by the control or the create budget and ones withheld.
     */
    commands: {
      /** `create` or `read`: the matcher the request matched; a request both match counts as `create`. */
      operation: string;
      /** The request's position among the matched requests of its run, counted from 0. */
      ordinal: number;
      /** The request's command key, described without its value. */
      key: {
        /**
         * Whether the request carried a non-empty value in the command key header: the adapter's
         * `commands.keyHeader`, else the caller's, else `idempotency-key`.
         */
        present: boolean;
        /** The ordinal of the first earlier matched request of the run with the same key, or `null`; the key value is never recorded. */
        sameAs: number | null;
      };
    }[];
    /**
     * The run subject's counts read after the step, as the observer reports them; not verified. `null` when
     * the runner skipped the read (the run stopped in this step before sampling, unless its arrangement
     * completed) or the observer's read failed. A check that stops the run after the read keeps the counts.
     */
    ledger: {
      /** The subject's orders in any status, as the observer reports them; not verified. */
      orders: number;
      /** The subject's orders awaiting payment, as the observer reports them; not verified. */
      payableOrders: number;
      /** The subject's orders holding at least one stock reservation, as the observer reports them; not verified. */
      holds: number;
      /** The subject's payment attempts, as the observer reports them; not verified. */
      attempts: number;
      /** The subject's captured payments, one per capture, as the observer reports them; not verified. */
      captures: number;
    } | null;
  }[];
  /** Every failed check, in judgement order; the first decides `result`. Empty when no check failed. */
  findings: {
    /** What the check found: one of the finding codes, each naming the part at fault. */
    code: StorefrontFindingCode;
    /**
     * The run whose check failed; `null` for admission (`tier_unreachable`) and `client_state_unisolated`,
     * which end the scenario before any run.
     */
    run: "clean" | "control" | (string & {}) | null;
    /**
     * Step index within that run, the settle window included; `null` for a check of a whole run or of the
     * scenario, and for a fault before the run's first step.
     */
    step: number | null;
    /**
     * The option, adapter or proof-file field the finding points at, such as `commands.create`,
     * `routes.selectionEntry`, `actions`, `outcomes` or `autoProgress`; absent when the finding names none.
     */
    field?: string;
    /**
     * What the runner observed, starting with where: a step or settle window of a run, a whole run, before a
     * run's arrangement, or the scenario before any run.
     */
    observed: string;
    /** Why that observation fails the check. */
    cause: string;
    /** What to change so the check passes. */
    fix: string;
    /**
     * The command that runs the scenario again: the adapter's `recheck`, else the proof file's, as supplied by
     * the caller; not verified, with `{scenario}` replaced by the scenario id; without either, a sentence
     * naming the scenario.
     */
    recheck: string;
  }[];
  /**
   * The identity of the build the run claims to exercise, as supplied by the caller; not verified. Two
   * identities are equal when the package set (`name`, `version`, `integrity`), the client digests (`name`,
   * `digest`) and `proofFile` are equal; a package with `integrity` never equals one without, and `source` is
   * not part of equality. A verdict is reusable only for an equal identity; one read from a workspace is a
   * claim whatever its `source`.
   */
  build: {
    /**
     * Who states the identity, as supplied by the caller; not verified: `claimed`, the default, when the
     * harness states it itself, `ci` when a CI job supplied it.
     */
    source: "claimed" | "ci" | (string & {});
    /** The installed packages, as supplied by the caller; not verified. */
    packages: {
      /** The package name, as supplied by the caller; not verified. */
      name: string;
      /** The installed version, as supplied by the caller; not verified. */
      version: string;
      /**
       * Absent, or a space-separated list of SRI hash expressions as npm writes it, with at least one
       * SHA-256, SHA-384 or SHA-512 hash, as supplied by the caller; not verified, and compared as written.
       */
      integrity?: string;
    }[];
    /** The client builds, as supplied by the caller; not verified. */
    clients: {
      /** The client build's name, as supplied by the caller; not verified. */
      name: string;
      /**
       * The client build's digest, such as one `digestStorefrontFiles` computes, as supplied by the caller;
       * not verified, and the runner does not compute it.
       */
      digest: string;
    }[];
    /**
     * The proof file's digest, or `null`, as supplied by the caller; not verified, and the runner does not
     * compute it from the proof file it was given.
     */
    proofFile: string | null;
  };
  /** What drove the run: the runner, its scenario catalogue, the adapter, the observer and the outcome driver. */
  harness: {
    /** The installed runner's version, as supplied by the caller; not verified. */
    runnerVersion: string;
    /** The version of the runner's scenario catalogue: this runner writes 1, also for a scenario object the caller passed. */
    catalogueVersion: number;
    /** The store adapter the run used. */
    adapter: {
      /** `default` when no adapter was given, `custom` otherwise. */
      kind: "default" | "custom" | (string & {});
      /** The names of the adapter's own fields that hold a value, sorted; empty for `default`. */
      fields: string[];
      /**
       * The digest of a `custom` adapter's module, as supplied by the caller; not verified. `null` when none was
       * supplied, and for `default`.
       */
      digest: string | null;
    };
    /**
     * Action names the UI performs by itself: the adapter's `autoProgress`, else the proof file's, else none, as
     * supplied by the caller; not verified. The runner acts on it only for an `omit_action` control's action,
     * and finds it wrong with `auto_progress_not_performed` when the clean run shows otherwise.
     */
    autoProgress: string[];
    /**
     * The observer's `kind`, as the observer reports it; not verified: `package` for the platform's
     * PostgreSQL observer, `fixture` or `store` for an observer the harness supplies.
     */
    observer: "fixture" | "package" | "store" | (string & {});
    /**
     * The outcome driver's declared capabilities, as supplied by the caller; not verified beyond each being a
     * name, sorted; empty when the run had no driver. A scenario that needs an outcome outside it is
     * `not_run`, never `passed`; readiness and promotion treat `not_run` as missing evidence.
     */
    declaredOutcomes: string[];
  };
  /** The run's timing, by the caller's clock. */
  durations: {
    /** Milliseconds from the runner's first clock reading, before anything is driven, to its verdict, rounded. */
    totalMs: number;
    /** Milliseconds per step phase: the recorded steps' `elapsedMs` summed over both runs, keyed by phase name; empty when no step was recorded. */
    byPhase: Record<string, number>;
  };
};

/**
 * Parses verdict text. Order: JSON object, `formatVersion`, `channel`, then the
 * one schema the channel selects (`browser_ui` requires `width`), so a refusal
 * names the real failing path. Never throws; unknown fields are kept.
 *
 * @experimental
 */
export function parseStorefrontVerdict(text: string):
  | { ok: true; verdict: StorefrontVerdict }
  | { ok: false; refusal: { code: "storefront_verdict_invalid" | "storefront_verdict_version_unsupported"; observed: string; cause: string; fix: string; recheck: string } } {
  const parsed = parseVersionedContract<StorefrontVerdict, "storefront_verdict_invalid", "storefront_verdict_version_unsupported">(
    text,
    { subject: "storefront verdict", invalid: "storefront_verdict_invalid", unsupported: "storefront_verdict_version_unsupported", parser: "parseStorefrontVerdict" },
    (input) => {
      const channel = input.channel;
      if (typeof channel !== "string" || !OPEN_SET_PATTERN.test(channel)) return { path: "channel", message: "expected a string matching ^[a-z][a-z0-9_]*$" };
      return channel === "browser_ui" ? browserVerdictSchema : verdictSchema;
    },
  );
  return parsed.ok ? { ok: true, verdict: parsed.value } : parsed;
}

/**
 * The verdict's JSON Schema (draft-07), as data: `anyOf` a `browser_ui` branch
 * that requires `width` and a branch for every other channel. Unknown properties
 * are allowed. Frozen.
 *
 * @experimental
 */
export const storefrontVerdictJsonSchema: Readonly<Record<string, unknown>> = frozenJsonSchema(z.union([browserVerdictSchema, verdictSchema]));
