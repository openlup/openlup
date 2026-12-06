import type { StorefrontVerdict } from "../../lifecycle/index.js";
import type { Operation, RequestFacts } from "./requestClass.js";
import type { FieldNeed, Ledger, RunName, VerdictStep } from "./runnerTypes.js";
import { copyVerdictJson } from "./serialize.js";

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export type VerdictIdentity = Pick<StorefrontVerdict, "runId" | "tier" | "profile" | "channel" | "width" | "build" | "harness">;
export type RunHeader = {
  identity: VerdictIdentity;
  started: number;
  declared: readonly string[];
  matchers: readonly Operation[];
  isolates: boolean;
};

export type Locator = {
  readonly namespace: "state" | "action" | "field";
  readonly name: string;
  readonly source: "markup" | "actions" | "states";
};
export type Measured = {
  readonly visible: boolean;
  readonly fillable: boolean;
  readonly hidden: string;
  readonly box: boolean;
};
export type Disposition = "pass" | "block" | "withhold";
export type DecisionReason = "pass" | "control" | "withhold" | "create_budget" | "replay_budget" | "observer_fault";
export type Arrival = Pick<RequestFacts, "operation" | "createKeySent" | "ownRequestSlot"> & {
  readonly ordinal: number;
  readonly key: VerdictStep["commands"][number]["key"];
};

export type Observation = (
  | { kind: "subject"; existingOrders: number | null }
  | { kind: "database"; phase: "before" | "after"; count: number }
  | { kind: "client_state" | "install" | "remove"; status: "skipped" | "succeeded" | "rejected" }
  | { kind: "begin"; submitsCreate: boolean; skipped: boolean }
  | { kind: "lookup"; target: Locator; measurement: Measured | null }
  | { kind: "anchors"; sample: "lookup" | "diagnostic" | "settled"; names: readonly string[] }
  | { kind: "offers"; state: Locator; stateVisible: boolean | null; offers: readonly { target: Locator; measurement: Measured | null; actionable: boolean | null }[] }
  | { kind: "perform"; target: Locator; repeat: boolean; status: "pending" | "rejected" | "succeeded"; value: boolean | null }
  | { kind: "fill"; target: Locator; need: FieldNeed; second: boolean; status: "skipped" | "pending" | "succeeded" | "rejected"; value: boolean | null }
  | { kind: "arrange"; source: "default" | "adapter" | "repeat_fields"; status: "pending" | "succeeded" | "unsatisfied" | "rejected" }
  | { kind: "arrange_missing"; entry: "initial" | "repeat" }
  | { kind: "edit_missing"; name: string }
  | { kind: "outcome"; name: string; status: "skipped" | "pending" | "succeeded" | "rejected" }
  | { kind: "withhold_check"; missed: boolean }
  | { kind: "fault"; source: "page" | "observer" | "arrange" | "outcome"; operation: string; diagnostic: string; target?: Locator; afterSettle?: true }
  | { kind: "arrival"; request: Arrival }
  | { kind: "evaluate"; ordinal: number; ordersBefore: number | null; armed: boolean; reason: Exclude<DecisionReason, "observer_fault">; held: boolean }
  | { kind: "disposition"; ordinal: number; reason: DecisionReason; value: Disposition }
  | { kind: "close"; ledger: Ledger | null; path: string | null; elapsedMs: number }
) & { step: number | null };

export type Termination = { readonly kind: "complete" | "halted" | "stop_candidate"; readonly step: number | null };
export type PassTrace = DeepReadonly<{ run: RunName; observations: Observation[]; termination: Termination }>;
export type RunTrace = DeepReadonly<RunHeader & { ended: number; passes: PassTrace[] }>;

export type JudgementPolicy = {
  readonly changedPayloadPolicy: string;
  readonly autoProgress: readonly string[];
  readonly stopAt: { readonly request: string; readonly anchor: string } | null;
  readonly recheck: string;
};

/** Copy a verdict-step ledger at the effect boundary, even when a port reuses its result object. */
export function projectLedger(ledger: Ledger): Ledger {
  return copyVerdictJson(ledger) as Ledger;
}

/** The one handoff from the recorder's buffers to the final fold. */
export function snapshotRunTrace(header: RunHeader, ended: number, passes: readonly PassTrace[]): RunTrace {
  return structuredClone({ ...header, ended, passes });
}
