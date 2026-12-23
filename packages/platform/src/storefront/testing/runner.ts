import { type StorefrontProofFile, type StorefrontVerdict } from "../../lifecycle/index.js";
import type { PageHandle, StorefrontAdapter, StorefrontCommandMatcher, StorefrontObserver, StorefrontScenario } from "./contracts.js";
import { executeStorefrontScenario } from "./runnerExecute.js";

/**
 * Options of one scenario run. `page` is a `PageHandle` (from
 * `createPageHandle`); `commands` are named request matchers. The first
 * match wins in this order: create, read, then other names in ascending
 * code-unit order. The adapter overrides matchers by name and can override
 * `keyHeader` (default `idempotency-key`). `width` is required for `browser_ui` and must
 * equal `page.width()` when that is known. `clock.now()` returns integer epoch
 * milliseconds; it times the steps and gives `completedAt`. `runId` matches
 * `^[A-Za-z0-9-]{8,40}$`; the run subjects are
 * `storefront-<runId>-clean@example.test` and `…-control@example.test`.
 * `timeoutMs` (default 10,000) bounds each anchor wait; `quietMs` (default
 * 3,000) is the quiet window that ends every step. An observer with
 * `payableOrdersInDatabase` declares that its database is exclusive to this
 * run; the harness must not share it. `outcomes` is the outcome driver:
 * `capabilities` declares the outcome kinds it can produce, `produce` produces
 * one for the run's subject. `stopAt` (`checkout.<state>` for a state the
 * scenario expects) drives the clean run until that state is visible.
 */
type StorefrontRunOptions = {
  readonly scenario: string | StorefrontScenario;
  readonly page: PageHandle;
  readonly observer: StorefrontObserver;
  readonly tier: StorefrontVerdict["tier"];
  readonly profile: string;
  readonly width?: number;
  readonly channel?: StorefrontVerdict["channel"];
  readonly commands?: Readonly<Record<string, StorefrontCommandMatcher>>;
  readonly keyHeader?: string;
  readonly proofFile?: StorefrontProofFile;
  readonly adapter?: StorefrontAdapter;
  readonly build: Omit<StorefrontVerdict["build"], "source"> & { readonly source?: StorefrontVerdict["build"]["source"] };
  readonly harness: { readonly runnerVersion: string; readonly adapterDigest?: string };
  readonly runId: string;
  readonly clock: { now(): number };
  readonly timeoutMs?: number;
  readonly quietMs?: number;
  readonly outcomes?: {
    readonly capabilities: readonly string[];
    produce(outcome: string, context: { readonly subject: string }): Promise<void>;
  };
  readonly stopAt?: string;
};

/** A full run's verdict, or with `stopAt` the clean run's steps up to the state it stopped at. */
type StorefrontRunResult =
  | { kind: "verdict"; verdict: StorefrontVerdict }
  | { kind: "stopped"; stoppedAt: string; steps: StorefrontVerdict["steps"] };

/**
 * Runs one storefront scenario and resolves `{ kind: "verdict", verdict }`, a
 * format-1 verdict that `parseStorefrontVerdict` accepts, or with `stopAt`
 * `{ kind: "stopped", stoppedAt, steps }`.
 *
 * The clean run reads the subject's ledger (an earlier order ends `not_run`),
 * installs one interceptor that classifies requests by the named matchers,
 * records each command's key reuse (key values are compared in
 * memory, never stored) and applies the armed withhold or hold, then runs the
 * steps. Wherever the runner types the buyer's details (the default
 * arrangement, its repeat after a reload, an edited payload, and the re-typing
 * after a reload under an adapter's `arrange`), the needed fields must appear
 * within `timeoutMs`: the e-mail, every buyer field the proof file declares,
 * and the field a rearrange step edits (an `edit` naming no buyer field the
 * runner types ends `not_run` with `arrange_failed`). A needed field the form
 * does not have ends `not_run` with `adapter_anchor_missing`. Every other
 * field, consent included, is best-effort: filled when it appears within
 * `quietMs`, and skipped when it does not, which can leave the page's own
 * default in that field. The default arrangement looks for a consent before the
 * checkout once `proceed_to_checkout` has appeared or `timeoutMs` has passed.
 * A field that resolves is never skipped: one that is
 * not fillable (no box, `visibility` other than `visible`, `display: none`,
 * a `hidden` attribute up the tree, or a failed CSS visibility check where supported;
 * opacity is not judged) ends the run
 * `not_run` with `anchor_hidden`, and one that is gone or refused when the
 * runner types or ticks it, or gone at the second tick, ends it `not_run`
 * with `arrange_failed` at that step. It fills contact fields (email, first
 * name, last name and phone) before the address. A visible `enter_delivery`
 * action after contact opts into a three-step form. The runner performs it
 * before the address fields and requires `review_order` after them. In either
 * layout the runner commits each text field with `page.fill`, waits for the page to settle, sets consent
 * and other toggle fields (`terms_accepted`), waits for the page to settle
 * again and sets the toggles once more. A page that re-checks the details and
 * resets consent given before that check thus keeps the tick; setting a toggle
 * to the value it has changes nothing, and the handle cannot read a toggle
 * back, so a page that resets consent again after the second pass sends
 * nothing on submit and the step's findings say so. Every
 * step ends only when the page has settled: every request the
 * interceptor saw finished and `quietMs` passed with no new request. Then the
 * runner reads the ledger, the visible anchors and the path. After the last
 * step a settle window waits once more and reads them again. The control run
 * repeats the steps under the other subject with the scenario's control: a
 * `block_read` control blocks every request of its commands from its step; an
 * `omit_action` control omits its action and, when the scenario says so, the
 * outcomes after it; an `other_policy` control changes nothing and must not
 * show the progress of the changed-payload policy the proof file does not
 * declare. A `safety_only` scenario has no control run. When the UI performs
 * the omitted action by itself, as the effective `autoProgress` declares,
 * neither run performs it and the control becomes a `block_read` of status
 * reads from the step before it, with the outcomes after it skipped; when the
 * clean run still offers that action at the end of the following step and the
 * next expected state is not shown, the declaration is wrong:
 * `auto_progress_not_performed` (`not_run`).
 *
 * Client state: the clean and control runs are two buyers on one page. Each
 * run calls `page.clearClientState()` after its ledger read (and the
 * exclusive database's count) and before its interceptor, so it starts without
 * the state `PageHandle`'s table clears on the path in use; a rejection is
 * `page_failed` of that run (step `null`). So when `createPageHandle` was
 * given `options.origin` and the clean run ends on another `http:` or
 * `https:` origin, the control run's clear is refused, and the result is
 * `not_run` unless the clean run proved ledger harm first. A handle without the
 * member clears nothing between the runs: an admitted scenario with a control run
 * then ends `not_run` with `client_state_unisolated` only, before any page,
 * observer or driver call; a `safety_only` scenario runs as before.
 *
 * Outcomes: an `outcome` step asks the `outcomes` driver for one outcome
 * (`declined`, `pending`, `settled`, `settled_after_pending`, `settled_after_element_return`,
 * `activation_pending`). A scenario runs only when every outcome in its
 * `requires.outcomes` is one this runner knows and the driver declares; else
 * it ends `not_run` with `tier_unreachable` naming each missing outcome before
 * any page, observer or driver call. Tier names do not decide admission.
 * Every capability must be a name; one the runner does not know is ignored.
 * `settled_after_pending` and `settled_after_element_return` need at least one
 * attempt in the ledger. Other outcomes need the attempt count to grow since
 * the end of the previous outcome step. The capture count uses the same
 * baseline, zero before the first outcome. It must grow for settling outcomes
 * and stay the same for `declined` and `pending`. A rejected `produce`, or an
 * outcome whose effect the ledger does not show, is `outcome_failed` and stops
 * the run.
 *
 * Judgement, first failing group decides: 0 admitted, then a page handle with
 * `clearClientState`; 1 page, observer,
 * arrangement and outcome driver worked; 2 no order before the arrangement and
 * one after the first matched create; 3 the first order appeared in a step with
 * a matched create, every withhold applied, every outcome shows its ledger
 * effect and declared auto-progress was performed; 4 ledger safety in both
 * runs and settle windows (payable orders, orders holding stock, attempts, captures, no attempt after its step, attempts per
 * decline, forbidden states per run; a paid state needs a capture
 * and no payable order) and, for an exclusive database, no payable order
 * outside the subjects; 5 the create budget kept: distinct create commands
 * within `budget.creates` and, per action that submits a create, at most one
 * same-key replay besides the action's own request, blocked or not, in both runs (a run over
 * either stopped before proving anything, but a violation it already caused
 * stands); 6 each matcher used matched (for the read matcher, a same-key
 * create replay that observed the existing order also counts) and each
 * needed anchor resolved and was visible; 7 the clean run
 * reached its expected state (the other policy's state is `policy_mismatch`);
 * 8 a `block_read` control blocked a status read or a same-key replay sent
 * after an order existed (blocking only a distinct create applies no control)
 * and the negated state was not
 * reached, judged over every recorded control step even when the control run
 * stopped; under an `omit_action` control a negated state reached after a
 * status read or a replay that observed the existing order is
 * `auto_progress_undeclared`. Replays: a create under a command key an
 * earlier create of the run sent (a read's key never counts) is a replay.
 * Whether an act sends a create is its declared `submitsCreate`: only the
 * first create of a performed act step that submits one is the action's own
 * request (free under a kept key unless a distinct create follows it in the
 * step), the slot closes with the step, and only such an act opens a new
 * allowance; every other replay is charged to the last such action's. The runner reads the ledger
 * just before it decides a replay and cannot read the response, so a replay
 * observed the existing order only when an order existed before it, the runner
 * let it through, and its step ended with no new order; a replay that was
 * withheld, blocked or followed by a new order observed nothing, and the
 * ledger checks report an order it made. Codes 0–3, 5 and 6 end `not_run`,
 * as do `control_not_applied` and `auto_progress_undeclared`; a harness fault
 * is never `failed` or `passed`; a ledger violation is
 * `failed`; progress under the control is `vacuous`. Ledger harm a run proved
 * before a fault or a stimulus check that ends `not_run` (in the clean run
 * before one in the control run, or at or before its step in the same run)
 * outranks it, so the result is
 * `failed`. Without a finding the result is `passed`, or `safety_only` for a
 * scenario without a control.
 *
 * Invalid options (an unknown scenario, a malformed `runId`, a missing or
 * mismatched `width`, a clock outside integer milliseconds 0 to the end of the
 * year 9999, a malformed outcome driver or a capability that is not a name) reject with a `TypeError` starting
 * `storefront_scenario_unknown` or `storefront_run_input_invalid`, and nothing
 * is driven, as does a malformed scenario object; a `stopAt` that is not
 * `checkout.<state>` for a state the scenario expects rejects
 * `storefront_stop_state_unknown`. With `stopAt` the runner runs the clean
 * steps until that state is visible, removes its interceptor and leaves the
 * page there: no control run and no verdict; a state not reached rejects
 * `storefront_stop_state_unreached` naming the last step, as does a scenario
 * that is not admitted or a page handle without `clearClientState`, before any
 * call. An arrangement that
 * fails under a control is the control's effect: the remaining steps are
 * skipped and the settle window still samples the page. Anchors and the ledger
 * are sampled after each step settles and in the settle window. Positive
 * control state lookups and diagnostic samples can produce findings about
 * states omitted from the settled `observedAnchors`. Runner findings use fixed
 * fault diagnostics. A settle timeout keeps its code, unfinished request count
 * and time bound.
 *
 * @experimental
 */
export async function runStorefrontScenario(options: StorefrontRunOptions): Promise<StorefrontRunResult> {
  return executeStorefrontScenario(options);
}
