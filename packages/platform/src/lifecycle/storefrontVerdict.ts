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
  /** Unique per run, supplied by whoever ran the scenario. */
  runId: string;
  /**
   * When the runner finished the verdict, by the harness clock: a real UTC instant with milliseconds
   * (`YYYY-MM-DDTHH:mm:ss.sssZ`; month lengths and leap years are checked). "Newest" means the latest
   * `completedAt`, never a file time.
   */
  completedAt: string;
  /** The id of the scenario that ran: a `storefrontScenarios` id, or the id of the scenario object the harness passed. */
  scenario: string;
  /** The tier the harness declared for the run, copied from its options; the runner does not check it, and admission does not depend on it. */
  tier: "fixture_preview" | "postgres_sandbox" | (string & {});
  /** The store configuration id the run used. */
  profile: string;
  /** How the scenario drove the store, copied from the harness options; `browser_ui`, the default, is a browser page `width` CSS pixels wide. */
  channel: "browser_ui" | (string & {});
  /** The viewport width the page was driven at, in CSS pixels, copied from the harness options; required when `channel` is `browser_ui`. */
  width?: number;
  /**
   * The result the first finding gives in judgement order; without a finding, `passed`, or `safety_only`
   * for a scenario without a control. `not_run` is missing evidence, never a pass.
   */
  result: "passed" | "failed" | "vacuous" | "safety_only" | "not_run" | (string & {});
  /**
   * The control as run: the scenario's control, except that an `omit_action` of an action the UI performs
   * by itself, as `harness.autoProgress` declares, runs as a `block_read` of status reads.
   */
  control: {
    /**
     * `block_read` blocks every matched request of its commands from its step on, `omit_action` leaves one
     * buyer action out of the control run, `other_policy` changes nothing and must not show the progress of
     * the changed-payload policy the proof file does not declare, and `none` means the scenario has no
     * control run.
     */
    kind: "omit_action" | "block_read" | "other_policy" | "none" | (string & {});
    /** The omitted action; present only for `omit_action`. */
    action?: string;
    /** The anchor state the control must keep from being reached; `null` for `none`. */
    negates: string | null;
    /**
     * Whether the control took effect: a `block_read` blocked a request, an `omit_action` control run
     * reached the omitted step, an `other_policy` control run ran; `false` when there was no control run.
     */
    applied: boolean;
  };
  /** Per command matcher (`create`, `read`), requests matched in the clean run. */
  stimulus: Record<string, number>;
  /**
   * The steps the runner recorded, the clean run's and then the control run's; a run that was not stopped
   * ends with its settle window, and the list is empty when no step ran.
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
     * The buyer action of an `act` step, also when it could not be performed; `null` for any other step, for
     * the action the control run omits and for an action the UI performs by itself as
     * `harness.autoProgress` declares.
     */
    action: string | null;
    /** The state an `expect` step looked for under the proof file's changed-payload policy, as `state:<value>`; `null` for any other step. */
    expectedAnchor: string | null;
    /** The anchors visible after the step settled, as `state:<value>` and `action:<value>`; empty when they were not read. */
    observedAnchors: string[];
    /** The page's path after the step settled; it starts with `/`, without query or fragment, and is `null` when it was not read. */
    path: string | null;
    /** Milliseconds from the step's start until its ledger, anchors and path were read, by the harness clock, rounded. */
    elapsedMs: number;
    /** The create and read requests the step matched, in order, blocked and withheld ones included. */
    commands: {
      /** `create` or `read`: the matcher the request matched; a request both match counts as `create`. */
      operation: string;
      /** The request's position among the matched requests of its run, counted from 0. */
      ordinal: number;
      /** The request's command key, described without its value. */
      key: {
        /** Whether the request carried a non-empty command key in the key header. */
        present: boolean;
        /** The ordinal of the first earlier matched request of the run with the same key, or `null`; the key value is never recorded. */
        sameAs: number | null;
      };
    }[];
    /**
     * The run subject's counts after the step, from the observer; `null` when the run stopped in that step,
     * unless its arrangement had completed, or when the observer's read failed.
     */
    ledger: {
      /** The subject's orders in any status. */
      orders: number;
      /** The subject's orders awaiting payment. */
      payableOrders: number;
      /** The subject's orders holding at least one stock reservation. */
      holds: number;
      /** The subject's payment attempts. */
      attempts: number;
      /** The subject's captured payments, one per capture. */
      captures: number;
    } | null;
  }[];
  /** Every failed check, in judgement order; the first decides `result`. */
  findings: {
    /** What the check found: one of the finding codes, each naming the part at fault. */
    code: StorefrontFindingCode;
    /** The run whose check failed; `null` for a check of the whole scenario. */
    run: "clean" | "control" | (string & {}) | null;
    /** Step index within that run; `null` for a check of the whole run or scenario, or a fault before the run's first step. */
    step: number | null;
    /** The adapter or proof-file field at fault; absent when the finding names none. */
    field?: string;
    /** What the run observed, and at which step. */
    observed: string;
    /** Why that observation fails the check. */
    cause: string;
    /** What to change so the check passes. */
    fix: string;
    /**
     * The command that runs the scenario again: the adapter's `recheck`, else the proof file's, with
     * `{scenario}` replaced by the scenario id, or else a sentence naming the scenario.
     */
    recheck: string;
  }[];
  /**
   * The identity of the build the run exercised. Two identities are equal when
   * the package set (`name`, `version`, `integrity`), the client digests (`name`,
   * `digest`) and `proofFile` are equal; a package with `integrity` never equals
   * one without, and `source` is not part of equality. A verdict is reusable only
   * for an equal identity; one read from a workspace is a claim whatever its `source`.
   */
  build: {
    /**
     * Who states the identity, copied from the harness: `claimed`, the default, when the harness states it
     * itself, `ci` when a CI job supplied it; the runner checks neither.
     */
    source: "claimed" | "ci" | (string & {});
    /** The installed packages, as the harness lists them. */
    packages: {
      /** The package name. */
      name: string;
      /** The installed version. */
      version: string;
      /**
       * Absent, or a space-separated list of SRI hash expressions as npm writes it, with at least one
       * SHA-256, SHA-384 or SHA-512 hash; compared as written.
       */
      integrity?: string;
    }[];
    /** One per client build served. */
    clients: {
      /** The client build's name. */
      name: string;
      /** Its digest from `digestStorefrontFiles`. */
      digest: string;
    }[];
    /** Digest of the proof file, or `null`. */
    proofFile: string | null;
  };
  /** What drove the run: the runner, its scenario catalogue, the adapter, the observer and the outcome driver. */
  harness: {
    /** The caller's claim about the installed runner, copied, not evidence. */
    runnerVersion: string;
    /** The version of the runner's scenario catalogue; this runner writes 1. */
    catalogueVersion: number;
    /** The store adapter the run used. */
    adapter: {
      /** `default` when no adapter was given, `custom` otherwise. */
      kind: "default" | "custom" | (string & {});
      /** The names of the adapter's fields that hold a value, sorted; empty for `default`. */
      fields: string[];
      /** The harness-supplied digest of a `custom` adapter's module; `null` when none was supplied, and for `default`. */
      digest: string | null;
    };
    /** Action names the UI performs by itself, from the adapter, else the proof file. */
    autoProgress: string[];
    /**
     * The observer's `kind`, copied from it: `package` for the platform's PostgreSQL observer; `fixture` or
     * `store` as an observer the harness supplies declares itself.
     */
    observer: "fixture" | "package" | "store" | (string & {});
    /**
     * The outcome driver's declaration as given, sorted; empty when the run had no
     * driver. A scenario that needs an outcome outside it is `not_run`, never
     * `passed`; readiness and promotion treat `not_run` as missing evidence.
     */
    declaredOutcomes: string[];
  };
  /** The run's timing, by the harness clock. */
  durations: {
    /** Milliseconds from the run's start to its verdict, rounded. */
    totalMs: number;
    /** Milliseconds per step phase, summed over both runs and keyed by phase name; empty when no step ran. */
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
