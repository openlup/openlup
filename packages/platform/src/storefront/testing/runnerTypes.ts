import type { StorefrontProofFile, StorefrontVerdict } from "../../lifecycle/index.js";
import type { PageHandle, StorefrontAdapter, StorefrontCommandMatcher, StorefrontObserver, StorefrontScenario } from "./contracts.js";
import type { CauseOf, FindingCode, FindingFacts } from "./findings.js";
import { knownNonPaymentOutcomes, knownOutcomes } from "./outcomes.js";
export type { EffectiveControl } from "../registry/index.js";

export type VerdictStep = StorefrontVerdict["steps"][number];
export type VerdictFinding = StorefrontVerdict["findings"][number];
export type Ledger = NonNullable<VerdictStep["ledger"]>;
export type ScenarioStep = StorefrontScenario["steps"][number];
export type PageTarget = Parameters<PageHandle["find"]>[0];
export type Measurement = NonNullable<Awaited<ReturnType<PageHandle["find"]>>>;
export type RunName = "clean" | "control";
export type Progress = { readonly state: string; readonly offers: readonly string[] };

export type StorefrontRunOptions = {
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

export type StorefrontRunResult =
  | { kind: "verdict"; verdict: StorefrontVerdict }
  | { kind: "stopped"; stoppedAt: string; steps: StorefrontVerdict["steps"] };

// settings-candidate: excluded (browser proof wait time, with a per-run override)
export const DEFAULT_TIMEOUT_MS = 10_000;
// settings-candidate: excluded (browser proof settle window, with a per-run override)
export const DEFAULT_QUIET_MS = 3_000;
// settings-candidate: excluded (proof command header default, with a harness override)
export const DEFAULT_KEY_HEADER = "idempotency-key";
export const CATALOGUE_VERSION = 1;
export const RUN_ID = /^[A-Za-z0-9-]{8,40}$/;
/** The outcome kinds this runner knows. */
export const KNOWN_OUTCOMES: ReadonlySet<string> = new Set(knownOutcomes);
/** Quote and selection outcomes that never require or create a payment attempt or capture. */
export const NON_PAYMENT_OUTCOMES: ReadonlySet<string> = new Set(knownNonPaymentOutcomes);
/** Outcomes that capture the payment: the ledger must then show more captures than at the end of the previous outcome. */
export const SETTLING_OUTCOMES: ReadonlySet<string> = new Set(["settled", "settled_after_pending", "activation_pending", "settled_after_element_return"]);
/** These outcomes need an existing attempt. Other outcomes need the attempt count to grow since the previous outcome. */
export const ON_EARLIER_ATTEMPT: ReadonlySet<string> = new Set(["settled_after_pending", "settled_after_element_return"]);
/** Ledger harm: once proven, a later fault of the harness does not hide it. */
export const LEDGER_HARM: ReadonlySet<string> = new Set(["duplicate_order", "duplicate_hold", "duplicate_capture", "second_attempt", "forbidden_state_shown"]);
/** Faults of a run and the stimulus checks that end `not_run`; ranked below ledger harm the runs proved before them. */
export const RUN_FAULTS: ReadonlySet<string> = new Set([
  "page_failed", "observer_failed:rejected", "arrange_failed", "outcome_failed:rejected", "outcome_failed:no_attempt", "outcome_failed:no_effect", "outcome_failed:unexpected_attempt",
  "auto_progress_not_performed", "stimulus_not_applied", "stimulus_not_create",
]);
export const STOP_PREFIX = "checkout.";
/** States that say the payment settled: the ledger must then show a capture and no payable order. */
export const PAID_STATES: ReadonlySet<string> = new Set(["state:paid", "state:paid_pending_activation"]);
// settings-candidate: excluded (sample buyer details supplied by the test harness)
export const DEFAULT_BUYER: Readonly<Record<string, string | undefined>> = {
  first_name: "Test", last_name: "Buyer", phone: "+15550100", address_line1: "1 Example Street", city: "Example City",
  // A declared region precedes the postal code that completes the address and triggers a quote.
  address_region: undefined, postal_code: "00000",
};
export const BUYER_FIELDS: ReadonlySet<string> = new Set(["first_name", "last_name", "phone", "address_line1", "address_line2", "city", "address_region", "postal_code"]);

export type FieldNeed = "needed" | "best_effort";
export type FieldSeen = "absent" | "hidden" | "gone" | "filled";

export const FIELD_OUTCOME: Readonly<Record<FieldNeed, Readonly<Record<FieldSeen, "filled" | "skipped" | "adapter_anchor_missing" | "anchor_hidden" | "arrange_failed">>>> = {
  needed: { absent: "adapter_anchor_missing", hidden: "anchor_hidden", gone: "arrange_failed", filled: "filled" },
  best_effort: { absent: "skipped", hidden: "anchor_hidden", gone: "arrange_failed", filled: "filled" },
};

export type Judged = {
  readonly group: number;
  readonly rank: number;
  readonly result: StorefrontVerdict["result"];
  readonly order: number;
  readonly key: string;
  readonly finding: VerdictFinding;
};

export type AddFinding = <C extends FindingCode>(
  code: C,
  cause: CauseOf<C>,
  run: RunName | null,
  step: number | null,
  facts: FindingFacts,
  field?: string,
) => void;
