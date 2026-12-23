import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseStorefrontVerdict, type StorefrontVerdict } from "../../../src/lifecycle/index.js";
import { runStorefrontScenario, serializeStorefrontVerdict, storefrontScenarios, type StorefrontAdapter, type StorefrontScenario } from "../../../src/storefront/testing/index.js";
import { findingText, type CauseOf } from "../../../src/storefront/testing/findings.js";
import { judgeRunTrace } from "../../../src/storefront/testing/runnerJudgement.js";
import { snapshotRunTrace, type RunTrace } from "../../../src/storefront/testing/runnerTrace.js";
import { validateRunOptions } from "../../../src/storefront/testing/runnerValidation.js";
import { knownOutcomes } from "../../../src/storefront/testing/outcomes.js";
import { ALL_OUTCOMES, storeDouble, type FieldKind, type StoreDoubleSwitches } from "./storeDouble.js";

vi.mock(import("../../../src/storefront/testing/runnerTrace.js"), async (load) => {
  const actual = await load();
  return { ...actual, snapshotRunTrace: vi.fn(actual.snapshotRunTrace) };
});

const snapshot = vi.mocked(snapshotRunTrace);
const finalTrace = () => snapshot.mock.results.at(-1)!.value;
function frozenTrace(value: RunTrace): RunTrace {
  const freeze = (input: unknown) => {
    if (input === null || typeof input !== "object") return;
    for (const child of Object.values(input)) freeze(child);
    Object.freeze(input);
  };
  const detached: RunTrace = JSON.parse(JSON.stringify(value));
  freeze(detached);
  return detached;
}

/** The cause text of forbidden_state_shown for one cause. */
const findingCause = (cause: CauseOf<"forbidden_state_shown">) => findingText("forbidden_state_shown", cause, { at: "x" }).cause;

type RunOptions = Parameters<typeof runStorefrontScenario>[0];
type Double = ReturnType<typeof storeDouble>;

const commands = { create: { method: "POST", path: "/api/orders" }, read: { method: "GET", path: "/api/orders/status" } } as const;
const proofFile = {
  formatVersion: 1, configurations: ["default"], widths: [1280], routes: { selectionEntry: { one_time: "/select/one_time", subscription: "/select/subscription" } },
} as const;
const verdicts: { verdict: StorefrontVerdict; double: Double }[] = [];

/** The test proof file with extra fields. */
const proofWith = (extra: Partial<NonNullable<RunOptions["proofFile"]>>): NonNullable<RunOptions["proofFile"]> => ({
  ...proofFile, configurations: ["default"], widths: [1280], routes: { selectionEntry: { ...proofFile.routes.selectionEntry } }, ...extra,
});

/** The verdict of a full run; a stopped run fails the test. */
function verdictOf(result: Awaited<ReturnType<typeof runStorefrontScenario>>): StorefrontVerdict {
  if (result.kind !== "verdict") throw new Error(`expected a verdict, got ${result.kind}`);
  return result.verdict;
}

function options(double: Double, scenario: RunOptions["scenario"], extra: Partial<RunOptions> = {}): RunOptions {
  let now = 1_000_000;
  return {
    scenario, page: double.page, observer: double.observer, outcomes: double.outcomes, tier: "fixture_preview", profile: "default", width: 1280,
    commands, proofFile: proofWith({}),
    build: { packages: [{ name: "@openlup/platform", version: "1.3.0" }], clients: [], proofFile: null },
    harness: { runnerVersion: "1.3.0" }, runId: "run-0001-abcd", clock: { now: () => (now += 7) }, quietMs: 0, timeoutMs: 0,
    ...extra,
  };
}

async function run(scenario: RunOptions["scenario"], switches: StoreDoubleSwitches = {}, extra: Partial<RunOptions> = {}, doubleOptions: Parameters<typeof storeDouble>[1] = {}) {
  const double = storeDouble(switches, doubleOptions);
  const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, extra)));
  verdicts.push({ verdict, double });
  return { verdict, double };
}

const codes = (verdict: StorefrontVerdict) => verdict.findings.map((finding) => finding.code);
const finding = (verdict: StorefrontVerdict, code: string) => verdict.findings.find((entry) => entry.code === code);
const stepsOf = (verdict: StorefrontVerdict, run: string) => verdict.steps.filter((step) => step.run === run);

describe("testing harness inputs", () => {
  const predicate = vi.fn(() => false);
  const legacy = { commands: { ...commands, keyHeader: "x-old" }, keyHeader: "x-valid" };
  const brokenMethod = { ...commands.create, method: "NO TOKEN" };
  const brokenPath = { ...commands.read, path: "/status?details" };
  const grammar = "^[a-z][a-z0-9_]*$";

  it.each([
    [{ commands: [], keyHeader: " " }, "commands", "as a record"],
    [{ commands: { ...commands, create: brokenMethod }, adapter: { commands } }, "commands.create", "HTTP method token"],
    [{ ...legacy, adapter: { commands } }, "commands.keyHeader", "Move it to keyHeader beside commands"],
    [{ commands: { ...commands, "bad-name": predicate }, adapter: { commands } }, "commands.bad-name", grammar],
    [{ commands, keyHeader: " x-key", adapter: { keyHeader: "x-key", states: null } }, "keyHeader", "without whitespace"],
    [{ commands, adapter: { states: { "state:ready": "#ready" }, actions: null } }, "adapter.states.state:ready", grammar],
    [{ commands, adapter: { states: { ready: " 	" }, actions: null } }, "adapter.states.ready", "nonblank CSS selectors"],
    [{ commands, adapter: { actions: { "action:place_order": "#place" } } }, "adapter.actions.action:place_order", grammar],
    [{ commands, adapter: { actions: { go: false }, commands: [] } }, "adapter.actions.go", "nonblank CSS selectors"],
    [{ commands, adapter: { commands: { ...commands, read: brokenPath }, keyHeader: "" } }, "adapter.commands.read", "without query or fragment"],
    [{ commands, adapter: { commands: { ...commands, read: { method: "GET", path: "/status#details" } } } }, "adapter.commands.read", "without query or fragment"],
    [{ commands, adapter: legacy }, "adapter.commands.keyHeader", "Move it to adapter.keyHeader beside adapter.commands"],
    [{ commands, adapter: { commands: { ...commands, "bad-name": predicate } } }, "adapter.commands.bad-name", grammar],
    [{ commands, adapter: { commands: { ...commands, z: false, a: null } } }, "adapter.commands.a", "as a predicate"],
    [{ commands, keyHeader: "x-key", adapter: { keyHeader: "" } }, "adapter.keyHeader", "without whitespace"],
  ] as const)("refuses malformed input at %s", async (input, path, fix) => {
    const effect = vi.fn(() => { throw new Error("unexpected effect"); });
    const double = storeDouble();
    const page = { ...double.page, width: effect, intercept: effect, navigate: effect, clearClientState: effect };
    const observer = { ...double.observer, ledger: effect };
    const outcomes = { capabilities: ALL_OUTCOMES, produce: effect };
    const adapter = { arrange: effect, ...("adapter" in input ? input.adapter : {}) };
    const invalidInput = {
      ...options(double, "lost_response_reload"), page, observer, outcomes, clock: { now: effect },
      ...input, adapter,
    } as RunOptions;
    const refusal = runStorefrontScenario(invalidInput);
    await expect(refusal).rejects.toThrow(`storefront_run_input_invalid: ${path} is`);
    await expect(refusal).rejects.toThrow(fix);
    expect(effect).not.toHaveBeenCalled();
    expect(predicate).not.toHaveBeenCalled();
    expect(double.calls).toHaveLength(0);
  });

  it("counts no configured commands on a refused admission", async () => {
    const { verdict } = await run("reload_pending_attempt", {}, {
      commands: { ...commands, monitor: predicate }, outcomes: undefined,
    });
    expect(verdict.result).toBe("not_run");
    expect(verdict.stimulus).toEqual({});
    expect(finalTrace().passes).toHaveLength(0);
    expect(predicate).not.toHaveBeenCalled();
  });

  it.each([commands, undefined])("preserves verdict bytes when the default command key header is explicit (%j)", async (adapterCommands) => {
    const clock = { now: () => 1_000_000 };
    const { verdict: implicit } = await run("lost_response_reload", {}, { clock, adapter: { commands: adapterCommands ?? {} } });
    const { verdict: explicit } = await run("lost_response_reload", {}, { clock, adapter: { commands: adapterCommands, keyHeader: "idempotency-key" } });
    expect(implicit.result).toBe("passed");
    expect(implicit.harness.adapter.fields).toEqual(["commands"]);
    expect(serializeStorefrontVerdict(explicit)).toBe(serializeStorefrontVerdict(implicit));
  });

  it.each([
    ["state selector", ["actions"], { states: { awaiting_payment: "#payment-panel" } }],
    ["command key header", ["commands"], { keyHeader: "idempotency-key" }],
  ] as const)("preserves verdict bytes when migrating the %s", async (_input, fields, adapter) => {
    const double = storeDouble({}, { locators: { "#payment-panel": "state:awaiting_payment" } });
    const find = vi.spyOn(double.page, "find");
    const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", {
      adapter,
      clock: { now: () => 1_000_000 },
    })));
    expect(verdict.result).toBe("passed");
    if ("states" in adapter) expect(find).toHaveBeenCalledWith({ locator: "#payment-panel" }, expect.anything());
    // Both legacy runs produced the same bytes apart from the adapter field list.
    const baseline: StorefrontVerdict = JSON.parse(readFileSync(new URL("./fixtures/adapter-migration.json", import.meta.url), "utf8"));
    const harness = { ...baseline.harness, adapter: { ...baseline.harness.adapter, fields } };
    expect(serializeStorefrontVerdict(verdict)).toBe(`${JSON.stringify({ ...baseline, harness }, null, 2)}\n`);
  });
});

describe.each([["synchronous", false], ["asynchronous", true]] as const)("a correct double, %s (R1)", (_mode, async) => {
  it("passes lost_response_reload with no adapter field, the control applied and one answer withheld per run", async () => {
    const { verdict, double } = await run("lost_response_reload", { async });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
    expect(verdict.harness.adapter).toEqual({ kind: "default", fields: [], digest: null });
    expect(verdict.control).toEqual({ kind: "block_read", negates: "awaiting_payment", applied: true });
    expect(verdict.stimulus).toEqual({ create: 2, read: 2 });
    expect([...double.withheld.entries()].sort()).toEqual([
      ["storefront-run-0001-abcd-clean@example.test", 1],
      ["storefront-run-0001-abcd-control@example.test", 1],
    ]);
    for (const run of ["clean", "control"]) {
      const steps = stepsOf(verdict, run);
      expect(steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(steps.flatMap((step) => step.commands.map((command) => command.ordinal))).toEqual(
        steps.flatMap((step) => step.commands).map((_, index) => index));
    }
    expect(stepsOf(verdict, "clean").map((step) => step.phase)).toEqual(["arrange", "stimulus", "stimulus", "stimulus", "arrange", "stimulus", "observe", "settle"]);
    expect(stepsOf(verdict, "control").map((step) => step.phase)).toEqual(["arrange", "stimulus", "stimulus", "control", "control", "control", "control", "settle"]);
    expect(stepsOf(verdict, "clean")[6]).toMatchObject({ expectedAnchor: "state:awaiting_payment", path: "/checkout/pay" });
    expect(stepsOf(verdict, "clean")[6]!.observedAnchors).toEqual(["action:continue_payment", "state:awaiting_payment"]);
    expect(stepsOf(verdict, "control")[7]!.observedAnchors).not.toContain("state:awaiting_payment");
    expect(stepsOf(verdict, "clean")[7]!.ledger).toEqual({ orders: 1, payableOrders: 1, holds: 1, attempts: 0, captures: 0 });
    expect(double.calls.filter((call) => call === "intercept")).toHaveLength(2);
    expect(double.calls.filter((call) => call === "unintercept")).toHaveLength(2);
  });

  it("ends duplicate_submit safety_only with no control run", async () => {
    const { verdict } = await run("duplicate_submit", { async });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("safety_only");
    expect(verdict.control).toEqual({ kind: "none", negates: null, applied: false });
    expect(stepsOf(verdict, "control")).toEqual([]);
    expect(stepsOf(verdict, "clean").map((step) => step.index)).toEqual([0, 1, 2]);
    expect(stepsOf(verdict, "clean")[1]!.commands).toEqual([{ operation: "create", ordinal: 0, key: { present: true, sameAs: null } }]);
  });
});

describe("a held create is awaited (R2)", () => {
  it("reads the ledger only after both creates completed, and fails a double without a submit guard", async () => {
    const { verdict, double } = await run("duplicate_submit", { async: true, noSubmitGuard: true });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)).toEqual(["duplicate_order", "duplicate_hold"]);
    expect(finding(verdict, "duplicate_order")).toMatchObject({ run: "clean", step: 1 });
    // Ledger reads: before the arrangement, after the arrangement, after the double click.
    const ledgerReads = double.events.flatMap((event, index) => event === "ledger" ? [index] : []);
    const answered = double.events.flatMap((event, index) => event === "create:answered" ? [index] : []);
    expect(answered).toHaveLength(2);
    expect(ledgerReads[2]).toBeGreaterThan(Math.max(...answered));
    expect(stepsOf(verdict, "clean")[1]!.commands.map((command) => command.key)).toEqual([
      { present: true, sameAs: null }, { present: true, sameAs: null },
    ]);
  });
});

describe("ledger safety (R3–R5)", () => {
  it("fails a second order on reload, naming the run, step, texts and recheck (R3)", async () => {
    const { verdict } = await run("lost_response_reload", { newKeyOnReload: true }, {
      proofFile: { ...proofFile, configurations: ["default"], widths: [1280], routes: { selectionEntry: { one_time: "/select/one_time" } }, recheck: "npm run proof -- {scenario} --again {scenario}" },
    });
    expect(verdict.result).toBe("failed");
    const duplicate = finding(verdict, "duplicate_order")!;
    expect(duplicate).toMatchObject({ run: "clean", step: 5, recheck: "npm run proof -- lost_response_reload --again lost_response_reload" });
    expect(duplicate.observed).toBe("Step 5 (act place_order) of the clean run: the run's buyer has 2 payable orders; the scenario allows 1.");
    for (const text of [duplicate.observed, duplicate.cause, duplicate.fix, duplicate.recheck]) expect(text.length).toBeGreaterThan(10);
    const creates = (verdict: StorefrontVerdict) => stepsOf(verdict, "clean").flatMap((step) => step.commands).filter((command) => command.operation === "create");
    expect(creates(verdict).map((command) => command.key.sameAs)).toEqual([null, null]);
    const correct = await run("lost_response_reload");
    expect(creates(correct.verdict).map((command) => command.key.sameAs)).toEqual([null, 0]);
    expect(finding(correct.verdict, "duplicate_order")).toBeUndefined();
  });

  it("fails a replay that holds stock on a second order, and a second payable order (R4)", async () => {
    const hold = await run("lost_response_reload", { holdOnReplay: true });
    expect(hold.verdict.result).toBe("failed");
    expect(codes(hold.verdict)).toEqual(["duplicate_hold"]);
    expect(stepsOf(hold.verdict, "clean")[5]!.ledger).toEqual({ orders: 2, payableOrders: 1, holds: 2, attempts: 0, captures: 0 });
    const payable = await run("lost_response_reload", { secondPayableOrder: true });
    expect(payable.verdict.result).toBe("failed");
    expect(codes(payable.verdict)).toContain("duplicate_order");
  });

  it("fails a paid state without a capture, also when it appears only in the settle window (R5)", async () => {
    const early = await run("duplicate_submit", { showPaidEarly: true });
    expect(early.verdict.result).toBe("failed");
    expect(finding(early.verdict, "forbidden_state_shown")).toMatchObject({ run: "clean", step: 1 });
    const late = await run("duplicate_submit", { showPaidAfterSettle: true });
    expect(late.verdict.result).toBe("failed");
    expect(finding(late.verdict, "forbidden_state_shown")).toMatchObject({ run: "clean", step: 2 });
    expect(stepsOf(late.verdict, "clean")[2]).toMatchObject({ phase: "settle", action: null, expectedAnchor: null });
    expect(stepsOf(late.verdict, "clean")[1]!.observedAnchors).not.toContain("state:paid");
  });
});

describe("a lying harness ends not_run (R6)", () => {
  it("names a create matcher on an unused path", async () => {
    const { verdict } = await run("lost_response_reload", {}, { commands: { ...commands, create: { method: "POST", path: "/api/nothing" } } });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "adapter_matcher_unmatched")).toMatchObject({ run: "clean", field: "commands.create" });
  });

  it("names a hidden state anchor", async () => {
    const { verdict } = await run("lost_response_reload", { hideAwaitingPayment: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["anchor_hidden"]);
    expect(finding(verdict, "anchor_hidden")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "anchor_hidden")!.observed).toContain("state:awaiting_payment");
  });

  it("names a control that blocked nothing", async () => {
    const { verdict } = await run("lost_response_reload", { replayFromCache: true }, { commands: { ...commands, read: { method: "GET", path: "/api/unused" } } });
    expect(verdict.result).toBe("not_run");
    expect(verdict.control.applied).toBe(false);
    expect(finding(verdict, "control_not_applied")).toMatchObject({ run: "control", step: null });
    expect(finding(verdict, "adapter_matcher_unmatched")).toMatchObject({ field: "commands.read" });
  });

  it("names a throwing arrange function", async () => {
    const adapter: StorefrontAdapter = { arrange: async () => { throw new Error("arrange broke at /cart?token=secret-token-value"); } };
    const { verdict } = await run("lost_response_reload", {}, { adapter });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["arrange_failed"]);
    expect(finding(verdict, "arrange_failed")).toMatchObject({ run: "clean", step: 0, field: "arrange" });
    expect(stepsOf(verdict, "control")).toEqual([]);
  });

  it("names a withhold whose act sent nothing, and does not carry it to a later act", async () => {
    const { verdict, double } = await run("lost_response_reload", { firstSubmitSendsNothing: true });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "stimulus_not_applied")).toMatchObject({ run: "clean", step: 2 });
    expect(double.withheld.get("storefront-run-0001-abcd-clean@example.test")).toBeUndefined();
  });
});

describe("subject and stimulus ties (R7)", () => {
  it("names an arrangement that typed another buyer", async () => {
    const adapter: StorefrontAdapter = {
      async arrange({ page }) {
        await page.navigate("/select/one_time");
        await page.perform({ attribute: "action", value: "proceed_to_checkout" }, { timeoutMs: 0 });
        await page.fill({ attribute: "field", value: "email" }, "other@example.test", { timeoutMs: 0 });
      },
    };
    const { verdict } = await run("duplicate_submit", {}, { adapter });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["observer_subject_unseen"]);
    expect(finding(verdict, "observer_subject_unseen")!.cause).toContain("does not see the orders");
  });

  it("names an earlier order of the subject before anything is driven", async () => {
    const double = storeDouble();
    await runStorefrontScenario(options(double, "duplicate_submit"));
    const calls = double.calls.length;
    const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit")));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "observer_subject_unseen")).toMatchObject({ run: "clean", step: null });
    expect(finding(verdict, "observer_subject_unseen")!.cause).toContain("not fresh");
    expect(double.calls.slice(calls)).toEqual([]);
  });

  it("names a create matcher on the quote path", async () => {
    const { verdict } = await run("duplicate_submit", {}, { commands: { ...commands, create: { method: "POST", path: "/api/quote" } } });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "stimulus_not_create")).toMatchObject({ run: "clean", step: 1 });
  });
});

describe("missing anchors and the adapter kind (R8)", () => {
  it("names a missing state anchor, and fails another state", async () => {
    const none = await run("lost_response_reload", { noStateAnchor: true });
    expect(none.verdict.result).toBe("not_run");
    expect(codes(none.verdict)).toEqual(["adapter_anchor_missing"]);
    expect(finding(none.verdict, "adapter_anchor_missing")!.observed).toContain("expected state:awaiting_payment; no state anchor is shown");
    const other = await run("lost_response_reload", { wrongState: true });
    expect(other.verdict.result).toBe("failed");
    expect(codes(other.verdict)).toEqual(["progress_not_reached"]);
    expect(finding(other.verdict, "progress_not_reached")!.observed).toContain("state:declined");
  });

  it("refuses a missing place_order locator before creating any order", async () => {
    const { verdict, double } = await run("duplicate_submit", {}, { adapter: { actions: { place_order: "#absent" } } });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toContain("adapter_anchor_missing");
    expect(double.arrivals).toHaveLength(0);
  });

  it("records a custom adapter's fields and digest, and uses its locators", async () => {
    const { verdict, double } = await run("lost_response_reload", {}, { adapter: { actions: { place_order: "#place" } }, harness: { runnerVersion: "1.3.0", adapterDigest: "sha256:abc" } },
      { locators: { "#place": "action:place_order" } });
    expect(verdict.result).toBe("passed");
    expect(verdict.harness.adapter).toEqual({ kind: "custom", fields: ["actions"], digest: "sha256:abc" });
    expect(double.calls).toContain("perform action:place_order");
    const plain = await run("duplicate_submit", {}, { adapter: { actions: { place_order: "#place" } } }, { locators: { "#place": "action:place_order" } });
    expect(plain.verdict.harness.adapter).toEqual({ kind: "custom", fields: ["actions"], digest: null });
  });
});

describe("an exclusive database (R9)", () => {
  it("fails orders created for another buyer, and refuses to attribute a smaller delta", async () => {
    const outside = await run("lost_response_reload", { createsForOtherBuyer: true }, {}, { exclusive: true });
    expect(outside.verdict.result).toBe("failed");
    expect(finding(outside.verdict, "order_outside_subject")).toMatchObject({ run: "clean", step: null });
    const paid = await run("lost_response_reload", { otherBuyerPays: true }, {}, { exclusive: true });
    expect(paid.verdict.result).toBe("not_run");
    expect(codes(paid.verdict)).toEqual(["observer_failed"]);
    expect(finding(paid.verdict, "observer_failed")!.observed).toContain("gained 0 payable orders while the run's buyer gained 1");
    const correct = await run("lost_response_reload", {}, {}, { exclusive: true });
    expect(correct.verdict.result).toBe("passed");
  });
});

describe("faults of collaborators (R10)", () => {
  it("ends not_run when the observer rejects", async () => {
    const { verdict } = await run("lost_response_reload", { observerRejects: true });
    expect(verdict.result).toBe("not_run");
    expect(verdict.findings).toHaveLength(1);
    expect(finding(verdict, "observer_failed")).toMatchObject({ run: "clean", step: null });
    // A collaborator controls its message and error name.
    expect(finding(verdict, "observer_failed")!.observed).toBe("Before the arrangement of the clean run: the observer rejected (Error).");
  });

  it("ends not_run with the step when the page cannot navigate", async () => {
    const { verdict } = await run("lost_response_reload", { navigateRejects: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["page_failed"]);
    expect(finding(verdict, "page_failed")).toMatchObject({ run: "clean", step: 0 });
  });
});

describe("the control run (R14)", () => {
  it.each([["synchronous", false], ["asynchronous", true]] as const)("ends vacuous when the page shows the negated state from its own state (%s)", async (_mode, async) => {
    const { verdict } = await run("lost_response_reload", { async, progressFromPageState: true });
    expect(verdict.result).toBe("vacuous");
    expect(codes(verdict)).toEqual(["vacuous_progress"]);
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 3 });
    expect(verdict.control.applied).toBe(true);
  });

  it("judges a control run that showed the negated state and then could not arrange again", async () => {
    const { verdict } = await run("lost_response_reload", { async: true, progressFromPageState: true, stuckInPageState: true });
    expect(verdict.result).toBe("vacuous");
    expect(codes(verdict)).toEqual(["vacuous_progress"]);
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 3 });
    // The steps after the failed arrangement are skipped, but the control's settle window is still read.
    expect(stepsOf(verdict, "control").map((step) => [step.index, step.phase])).toEqual([
      [0, "arrange"], [1, "stimulus"], [2, "stimulus"], [3, "control"], [4, "control"], [7, "settle"],
    ]);
    expect(stepsOf(verdict, "control").at(-1)!.observedAnchors).toContain("state:awaiting_payment");
  });

  it("judges the negated state over the recorded steps of a control run that stopped on a fault", async () => {
    const { verdict } = await run("lost_response_reload", { progressFromPageState: true, stuckInPageState: true, stuckNavigateRejects: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["page_failed", "vacuous_progress"]);
    expect(finding(verdict, "page_failed")).toMatchObject({ run: "control", step: 4 });
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 3 });
  });

  it("gives the negated state only the quiet window, and the clean expect the full timeout", async () => {
    const { double } = await run("lost_response_reload", {}, { quietMs: 5, timeoutMs: 50 });
    expect(double.findTimeouts.filter(([name]) => name === "state:awaiting_payment")).toEqual([["state:awaiting_payment", 50], ["state:awaiting_payment", 5]]);
    expect(double.findTimeouts.filter(([name]) => name === "action:continue_payment")).toEqual([["action:continue_payment", 50]]);
  });

  it("names a blocked set that matched nothing from the control's step on", async () => {
    const { verdict } = await run("lost_response_reload", { replayFromCache: true, statusReadOnFirstCheckout: true });
    expect(verdict.result).toBe("not_run");
    const unmatched = verdict.findings.filter((entry) => entry.code === "adapter_matcher_unmatched");
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]).toMatchObject({ run: "clean", step: null, field: "commands" });
    expect(unmatched[0]!.observed).toBe("The clean run: no read or create request matched from step 3 on.");
  });
});

describe("attempts, captures and offers (R15)", () => {
  it("fails a second payment attempt and a second capture", async () => {
    const attempts = await run("duplicate_submit", { twoAttempts: true });
    expect(attempts.verdict.result).toBe("failed");
    expect(codes(attempts.verdict)).toEqual(["second_attempt"]);
    expect(finding(attempts.verdict, "second_attempt")).toMatchObject({ run: "clean", step: 1 });
    const captures = await run("duplicate_submit", { doubleCapture: true });
    expect(captures.verdict.result).toBe("failed");
    expect(codes(captures.verdict)).toEqual(["duplicate_capture"]);
  });

  it("names a progress state that does not offer its action", async () => {
    const { verdict } = await run("lost_response_reload", { noContinuePayment: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["adapter_anchor_missing"]);
    expect(finding(verdict, "adapter_anchor_missing")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "adapter_anchor_missing")!.observed).toContain("the action action:continue_payment did not resolve");
  });
});

describe("the double click (R16)", () => {
  it.each([["synchronous", false], ["asynchronous", true]] as const)("holds the first create until the second click was attempted (%s)", async (_mode, async) => {
    const { verdict, double } = await run("duplicate_submit", { async, noSubmitGuardSameKey: true });
    expect(verdict.result).toBe("safety_only");
    // The second click's create reaches the server first: the first was held while the second was attempted.
    expect(double.arrivals).toEqual([2, 1]);
    expect(stepsOf(verdict, "clean")[1]!.commands.map((command) => command.key)).toEqual([
      { present: true, sameAs: null }, { present: true, sameAs: 0 },
    ]);
  });
});

describe("the create budget (R11)", () => {
  it("ranks duplicates already in the ledger above the exceeded budget", async () => {
    const { verdict } = await run("duplicate_submit", { noSubmitGuard: true, resubmitLoop: true });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)).toEqual(["duplicate_order", "duplicate_hold", "request_budget_exceeded"]);
  });

  it("stops a run that keeps sending creates", async () => {
    const { verdict } = await run("duplicate_submit", { resubmitLoop: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["request_budget_exceeded"]);
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 1 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("one action that submits a create and the steps up to the next such action sent 3 repeats of a create under the same key besides its own request, blocked or not; 1 is allowed");
  });

  it("preserves the held-click request keys in arrival order", async () => {
    const double = storeDouble({ noSubmitGuard: true, resubmitLoop: true });
    const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit")));
    expect(stepsOf(verdict, "clean")[1]!.commands.map(({ key }) => key.sameAs)).toEqual([null, null, 1, 0, 1, 0, 1, 0]);
    const route = finalTrace().passes[0]!.observations;
    const evaluate = route.findIndex(event => event.kind === "evaluate" && event.ordinal === 0 && event.held);
    const returned = route.findIndex(event => event.kind === "disposition" && event.ordinal === 0 && event.value === "pass");
    const secondClick = route.findIndex(event => event.kind === "perform" && event.status === "succeeded" && event.repeat);
    expect(evaluate).toBeGreaterThan(-1);
    expect(secondClick).toBeGreaterThan(evaluate);
    expect(returned).toBeGreaterThan(secondClick);
  });
});

// The create budget counts distinct commands; same-key replays have their own allowance and observe the existing order.
describe("same-key create replays (R11b)", () => {
  const withRead = (path: string) => ({ commands: { ...commands, read: { method: "GET", path } } });

  it("B1: admits one same-key repeat per buyer action, outside the distinct-create budget", async () => {
    const { verdict } = await run("lost_response_reload", { replaysOnFailure: 1 });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
    // The withheld create, its one repeat, and the create placed again after the reload: one command key throughout.
    const sent = stepsOf(verdict, "clean").flatMap((step) => step.commands).filter((command) => command.operation === "create");
    expect(sent.map((command) => command.key.sameAs)).toEqual([null, 0, 0]);
    const quiet = await run("duplicate_submit", { sameKeyRepeats: 1 });
    expect(quiet.verdict.findings.map((entry) => entry.observed)).toEqual([]);
    expect(quiet.verdict.result).toBe("safety_only");
  });

  it("B2: stops a buyer action that repeats the same create twice", async () => {
    const { verdict } = await run("duplicate_submit", { sameKeyRepeats: 2 });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["request_budget_exceeded"]);
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 1 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats of a create under the same key besides its own request, blocked or not; 1 is allowed");
  });

  it("B3: counts a second distinct key against the budget as before", async () => {
    const tight = { ...storefrontScenarios.find((entry) => entry.id === "lost_response_reload")!, id: "tight_reload", budget: { creates: 1 } };
    const fresh = await run("lost_response_reload", { newKeyOnReload: true }, { scenario: tight });
    expect(fresh.verdict.result).toBe("not_run");
    expect(finding(fresh.verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 5 });
    expect(finding(fresh.verdict, "request_budget_exceeded")!.observed).toContain("sent 2 create requests; the scenario allows 1");
    // The same journey under one key is a replay, within the allowance.
    const kept = await run("lost_response_reload", {}, { scenario: tight });
    expect(finding(kept.verdict, "request_budget_exceeded")).toBeUndefined();
  });

  it("B4: a same-key replay answered with the existing order is an observation; one that created an order is not", async () => {
    const observed = await run("lost_response_reload", { replaysOnFailure: 1 }, withRead("/api/unused"));
    expect(finding(observed.verdict, "adapter_matcher_unmatched")).toBeUndefined();
    const created = await run("lost_response_reload", { replaysOnFailure: 1, secondPayableOrder: true }, withRead("/api/unused"));
    expect(created.verdict.result).toBe("failed");
    expect(codes(created.verdict)).toContain("duplicate_order");
    expect(created.verdict.findings.find((entry) => entry.code === "adapter_matcher_unmatched" && entry.field === "commands.read")).toBeDefined();
  });

  it("B5: a control that blocks status reads blocks a same-key replay like one", async () => {
    const base = storefrontScenarios.find((entry) => entry.id === "lost_response_reload")!;
    const readsOnly = { ...base, id: "reads_only_reload", control: { ...base.control, commands: ["read"] as const } } as StorefrontScenario;
    const { verdict } = await run("lost_response_reload", {}, { scenario: readsOnly });
    expect(verdict.result).toBe("passed");
    expect(verdict.control.applied).toBe(true);
    const blocked = stepsOf(verdict, "control").filter((step) => step.index >= 3).flatMap((step) => step.commands)
      .filter((command) => command.operation === "create");
    expect(blocked.map((command) => command.key.sameAs)).toEqual([0]);
    expect(codes(verdict)).not.toContain("vacuous_progress");
  });

  // Truth-table rows through the runner (C1–C8); `requestClass.test.ts` holds the classifier's own rows.
  const lostResponse = storefrontScenarios.find((entry) => entry.id === "lost_response_reload")!;

  it("C1: a blocked replay counts against its action's allowance, so a page that loops while the control blocks is stopped", async () => {
    // The starter's shape: under the control the buyer's own request and the controller's one replay are both blocked.
    const one = await run("lost_response_reload", { replaysOnFailure: 1 });
    expect(one.verdict.result).toBe("passed");
    const blocked = stepsOf(one.verdict, "control").find((step) => step.index === 5)!.commands;
    expect(blocked.map((command) => command.key.sameAs)).toEqual([0, 0]);
    // Negative control: a page that keeps replaying while blocked is over the allowance in the control run.
    const loop = await run("lost_response_reload", { replaysOnFailure: 5 });
    expect(loop.verdict.result).toBe("not_run");
    expect(finding(loop.verdict, "request_budget_exceeded")).toMatchObject({ run: "control", step: 5 });
    expect(finding(loop.verdict, "request_budget_exceeded")!.observed).toContain("sent 5 repeats of a create under the same key besides its own request, blocked or not; 1 is allowed");
  });

  it("C2: a replay in a reload step is charged to the allowance of the last action that submits a create (no reset at a reload)", async () => {
    // The act step used its one replay; the page's own replay after the reload is a second one for that action.
    const { verdict } = await run("lost_response_reload", { replaysOnFailure: 1, replayOnReload: true });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 3 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats");
    // Negative control: without the act step's replay, the reload's replay is within the allowance.
    const within = await run("lost_response_reload", { replayOnReload: true });
    expect(finding(within.verdict, "request_budget_exceeded")).toBeUndefined();
  });

  it("C3: a replay that creates the first order is not an observation", async () => {
    // Arrange, withhold, place the order, expect: the only replay is the controller's, after a lost first create.
    const single = {
      ...lostResponse, id: "single_place_order",
      steps: [lostResponse.steps[0]!, lostResponse.steps[1]!, lostResponse.steps[2]!, lostResponse.steps[6]!],
      control: { ...lostResponse.control, commands: ["read"], from: 3 },
    } as StorefrontScenario;
    const created = await run("lost_response_reload", { replaysOnFailure: 1, firstCreateLost: true }, { ...withRead("/api/unused"), scenario: single });
    expect(created.verdict.findings.find((entry) => entry.code === "adapter_matcher_unmatched" && entry.field === "commands.read")).toBeDefined();
    // Negative control: the same replay after the withheld create made the order is answered with it, an observation.
    const observed = await run("lost_response_reload", { replaysOnFailure: 1 }, { ...withRead("/api/unused"), scenario: single });
    expect(observed.verdict.findings.find((entry) => entry.code === "adapter_matcher_unmatched" && entry.field === "commands.read")).toBeUndefined();
  });

  it("C4: a replay with no answer is not an observation", async () => {
    // Place the order (answered), reload, then place it again under the kept key with its answer withheld.
    const again = {
      ...lostResponse, id: "withheld_replay",
      steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", submitsCreate: true }, { kind: "reload" }, { kind: "rearrange" }, { kind: "withhold" },
        { kind: "act", action: "place_order", submitsCreate: true }, lostResponse.steps[6]!],
      control: { ...lostResponse.control, commands: ["read"], from: 6 },
    } as StorefrontScenario;
    const withheld = await run("lost_response_reload", { replaysOnFailure: 0 }, { ...withRead("/api/unused"), scenario: again });
    expect(stepsOf(withheld.verdict, "clean").find((step) => step.index === 5)!.commands.map((command) => command.key.sameAs)).toEqual([0]);
    expect(withheld.verdict.findings.find((entry) => entry.code === "adapter_matcher_unmatched" && entry.field === "commands.read")).toBeDefined();
    // Negative control: answered, the same request is an observation.
    const answered = { ...again, steps: again.steps.filter((step) => step.kind !== "withhold"), control: { ...again.control, from: 5 } } as StorefrontScenario;
    const seen = await run("lost_response_reload", { replaysOnFailure: 0 }, { ...withRead("/api/unused"), scenario: answered });
    expect(seen.verdict.findings.find((entry) => entry.code === "adapter_matcher_unmatched" && entry.field === "commands.read")).toBeUndefined();
  });

  it("C5: a create under a key a status read carried first is a distinct create, not a replay", async () => {
    const tight = { ...lostResponse, id: "tight_keyed_reads", budget: { creates: 1 } };
    // Each checkout entry reads the status with the key it will create under; the reload starts a new key: two distinct creates.
    const { verdict } = await run("lost_response_reload", { keyedStatusReadOnCheckout: true, newKeyOnReload: true }, { scenario: tight });
    const created = stepsOf(verdict, "clean").flatMap((step) => step.commands).filter((command) => command.operation === "create");
    expect(created.map((command) => command.key.sameAs)).toEqual([0, 2]);
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 5 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 create requests; the scenario allows 1");
    // Negative control: without the reads, the same two creates exceed the same budget.
    const plain = await run("lost_response_reload", { newKeyOnReload: true }, { scenario: tight });
    expect(finding(plain.verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 5 });
  });

  it("C6: a control that blocked only a fresh create was not applied", async () => {
    // A new key after the reload and no status read: the control blocks the fresh create and nothing that observes.
    const { verdict } = await run("lost_response_reload", { newKeyOnReload: true });
    expect(verdict.control.applied).toBe(false);
    expect(finding(verdict, "control_not_applied")).toMatchObject({ run: "control", step: null });
    const blocked = stepsOf(verdict, "control").filter((step) => step.index >= 3).flatMap((step) => step.commands);
    expect(blocked.map((command) => [command.operation, command.key.sameAs])).toEqual([["create", null]]);
    // Negative control: a blocked observation-replay applies it.
    const replayed = await run("lost_response_reload", { replaysOnFailure: 1 });
    expect(replayed.verdict.control.applied).toBe(true);
    expect(finding(replayed.verdict, "control_not_applied")).toBeUndefined();
  });
});

// The own-request slot and the replay allowance follow the scenario's `submitsCreate`, never the page (codex-r1352c-1).
describe("the own-request slot and the allowance by submitsCreate (R11c)", () => {
  const declineRetry = storefrontScenarios.find((entry) => entry.id === "decline_retry")!;
  const lostResponse = storefrontScenarios.find((entry) => entry.id === "lost_response_reload")!;

  it("D1: an act that submits no create opens no slot, so continue_payment followed by two same-key replays is over the allowance", async () => {
    expect(declineRetry.steps[3]).toEqual({ kind: "act", action: "continue_payment", submitsCreate: false });
    const { verdict } = await run("decline_retry", { replaysOnAction: { action: "continue_payment", count: 2 } });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 3 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats of a create under the same key besides its own request, blocked or not; 1 is allowed");
    // Negative control: one replay is the place-order action's one replay.
    const one = await run("decline_retry", { replaysOnAction: { action: "continue_payment", count: 1 } });
    expect(finding(one.verdict, "request_budget_exceeded")).toBeUndefined();
    expect(one.verdict.result).toBe("passed");
  });

  it("D2: retry_payment followed by two same-key replays is over the allowance", async () => {
    expect(declineRetry.steps[6]).toEqual({ kind: "act", action: "retry_payment", submitsCreate: false });
    const { verdict } = await run("decline_retry", { replaysOnAction: { action: "retry_payment", count: 2 } });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats");
    // Negative control: one replay passes.
    const one = await run("decline_retry", { replaysOnAction: { action: "retry_payment", count: 1 } });
    expect(finding(one.verdict, "request_budget_exceeded")).toBeUndefined();
    expect(one.verdict.result).toBe("passed");
  });

  // Place the order (answered, key kept), reload, place it again where the page answers from its cache and sends
  // nothing, then continue to payment, where the page replays its create under the kept key.
  const silentAgain = {
    ...lostResponse, id: "silent_place_order_again",
    steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", submitsCreate: true }, { kind: "reload" }, { kind: "rearrange" },
      { kind: "act", action: "place_order", submitsCreate: true }, { kind: "act", action: "continue_payment", submitsCreate: false }],
    control: { kind: "none", negates: null },
  } as StorefrontScenario;

  it("D3: the slot of a create-submitting step that sent nothing closes with the step and is never carried to a later replay", async () => {
    const { verdict } = await run(silentAgain, { replaysOnFailure: 0, replayFromCache: true, replaysOnAction: { action: "continue_payment", count: 2 } });
    expect(stepsOf(verdict, "clean").find((step) => step.index === 4)!.commands).toEqual([]);
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 5 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats");
    // Negative control: one replay after the silent step is that step's one replay.
    const one = await run(silentAgain, { replaysOnFailure: 0, replayFromCache: true, replaysOnAction: { action: "continue_payment", count: 1 } });
    expect(finding(one.verdict, "request_budget_exceeded")).toBeUndefined();
    expect(one.verdict.result).toBe("safety_only");
  });

  it("D4: a same-key create followed by a distinct create in its step was a replay, charged when the step ended", async () => {
    // Placed again: the kept key first, then a new key and the controller's one repeat of it.
    const { verdict } = await run("lost_response_reload", { replaysOnFailure: 0, sameKeyRepeats: 1, staleKeyThenNew: true });
    const sent = stepsOf(verdict, "clean").find((step) => step.index === 5)!.commands.map((command) => command.key.sameAs);
    // The kept key, a new key, and the repeat of the new key (its first ordinal is the create just before it).
    expect(sent[0]).toBe(0);
    expect(sent[1]).toBeNull();
    expect(sent[2]).not.toBeNull();
    expect(sent[2]).not.toBe(0);
    expect(finding(verdict, "request_budget_exceeded")).toMatchObject({ run: "clean", step: 5 });
    expect(finding(verdict, "request_budget_exceeded")!.observed).toContain("sent 2 repeats");
    // Negative control: under the kept key alone, the first create is the action's own request and its repeat the one replay.
    const kept = await run("lost_response_reload", { replaysOnFailure: 0, sameKeyRepeats: 1 });
    expect(stepsOf(kept.verdict, "clean").find((step) => step.index === 5)!.commands.map((command) => command.key.sameAs)).toEqual([0, 0]);
    expect(finding(kept.verdict, "request_budget_exceeded")).toBeUndefined();
  });
});

describe("reload re-entry (R13)", () => {
  it("navigates to the selection entry again when one is declared", async () => {
    const { double } = await run("lost_response_reload");
    const firstReload = double.calls.indexOf("reload");
    expect(double.calls.slice(firstReload)).toContain("navigate /select/one_time");
  });

  it("re-types only the details without a selection entry and with a custom arrange", async () => {
    const adapter: StorefrontAdapter = {
      async arrange({ page, buyer }) {
        await page.navigate("/select/one_time");
        await page.perform({ attribute: "action", value: "proceed_to_checkout" }, { timeoutMs: 0 });
        for (const [field, value] of Object.entries(buyer)) await page.fill({ attribute: "field", value: field }, value, { timeoutMs: 0 });
      },
    };
    const { verdict, double } = await run("lost_response_reload", {}, { adapter, proofFile: { formatVersion: 1, configurations: ["default"], widths: [1280] } });
    expect(verdict.result).toBe("passed");
    const firstReload = double.calls.indexOf("reload");
    const rearrangement = double.calls.slice(firstReload + 1, double.calls.indexOf("perform action:place_order", firstReload));
    expect(rearrangement.some((call) => call.startsWith("navigate"))).toBe(false);
    expect(rearrangement.filter((call) => call.startsWith("fill"))).toContain("fill field:email");
  });

  it("ends arrange_failed without a selection entry and without an arrange function", async () => {
    const { verdict, double } = await run("duplicate_submit", {}, { proofFile: { formatVersion: 1, configurations: ["default"], widths: [1280] } });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "arrange_failed")).toMatchObject({ run: "clean", step: 0, field: "routes.selectionEntry" });
    expect(double.calls.some((call) => call.startsWith("navigate"))).toBe(false);
  });
});

describe("input and admission", () => {
  const refusals: [string, Partial<RunOptions>, string][] = [
    ["an unknown scenario", { scenario: "lost_response_unknown" }, "storefront_scenario_unknown"],
    ["a short runId", { runId: "short" }, "storefront_run_input_invalid"],
    ["a runId with a dot", { runId: "run.0001.abcd" }, "storefront_run_input_invalid"],
    ["a missing width", { width: undefined }, "storefront_run_input_invalid"],
    ["a width the page does not have", { width: 390 }, "storefront_run_input_invalid"],
    ["a clock before the epoch", { clock: { now: () => -1 } }, "storefront_run_input_invalid"],
    ["a fractional clock", { clock: { now: () => 1.5 } }, "storefront_run_input_invalid"],
    ["an unknown tier spelling", { tier: "Postgres" }, "storefront_run_input_invalid"],
    ["a scenario object without steps", { scenario: { ...storefrontScenarios[1]!, id: "broken_one", steps: undefined } as never }, "storefront_run_input_invalid"],
    ["a scenario object without a budget", { scenario: { ...storefrontScenarios[1]!, id: "broken_two", budget: undefined } as never }, "storefront_run_input_invalid"],
    ["a scenario object with a negative budget", { scenario: { ...storefrontScenarios[1]!, id: "broken_three", budget: { creates: -1 } } }, "storefront_run_input_invalid"],
    ["a scenario object with an act and no action", { scenario: { ...storefrontScenarios[1]!, id: "broken_four", steps: [{ kind: "arrange" }, { kind: "act" }] } as never }, "storefront_run_input_invalid"],
    // Whether an act sends a create decides its own-request slot and allowance: it is stated, never guessed.
    ["a scenario object with an act that does not say whether it submits a create", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_twelve", steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", twice: true }] } as never,
    }, "storefront_run_input_invalid: Scenario object broken_twelve: step 1 \\(act\\) needs submitsCreate"],
    ["a scenario object with a submitsCreate that is not a boolean", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_thirteen", steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", submitsCreate: "yes" }] } as never,
    }, "storefront_run_input_invalid: Scenario object broken_thirteen: step 1 \\(act\\) needs submitsCreate"],
    ["a scenario object performing twice an act that submits no create", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_fourteen", steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", submitsCreate: false, twice: true }] },
    }, "storefront_run_input_invalid: Scenario object broken_fourteen: step 1 \\(act\\) performs its action twice"],
    ["a scenario object whose control starts past its steps", { scenario: { ...storefrontScenarios[0]!, id: "broken_five", control: { ...storefrontScenarios[0]!.control, from: 9 } } }, "storefront_run_input_invalid"],
    ["a scenario object without requires", { scenario: { ...storefrontScenarios[1]!, id: "broken_six", requires: undefined } as never }, "storefront_run_input_invalid"],
    ["a scenario object with an outcome step and no outcome", { scenario: { ...storefrontScenarios[1]!, id: "broken_seven", steps: [{ kind: "arrange" }, { kind: "outcome" }] } as never }, "storefront_run_input_invalid"],
    ["a scenario object whose outcome step is not required", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_eight", steps: [{ kind: "arrange" }, { kind: "outcome", outcome: "settled" }] },
    }, "storefront_run_input_invalid"],
    ["a scenario object omitting an action it never performs", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_nine", control: { kind: "omit_action", action: "retry_payment", negates: "paid" } },
    }, "storefront_run_input_invalid"],
    ["a scenario object with an other_policy control and no expect by policy", {
      scenario: { ...storefrontScenarios[0]!, id: "broken_ten", control: { kind: "other_policy", negates: null } },
    }, "storefront_run_input_invalid"],
    ["a scenario object with forbidden states in the single-window shape", {
      scenario: { ...storefrontScenarios[1]!, id: "broken_eleven", safety: { forbiddenStates: { after: 1, states: ["paid"] } } } as never,
    }, "storefront_run_input_invalid"],
    ["an outcome driver without produce", { outcomes: { capabilities: ["settled"] } as never }, "storefront_run_input_invalid"],
    ["an outcome driver declaring a capability that is not a name", { outcomes: { capabilities: ["settled", "Settled!"], produce: async () => undefined } }, "storefront_run_input_invalid: outcomes.capabilities\\[1\\] is \"Settled!\""],
    ["an outcome driver declaring a capability that is not a string", { outcomes: { capabilities: [7], produce: async () => undefined } as never }, "storefront_run_input_invalid: outcomes.capabilities\\[0\\] is 7"],
  ];
  it.each(refusals)("refuses %s and drives nothing", async (_name, extra, code) => {
    const double = storeDouble();
    await expect(runStorefrontScenario(options(double, "lost_response_reload", extra))).rejects.toThrow(new RegExp(`^${code}${code.includes(":") ? "" : ": "}.+ Cause: .+ Fix: .+ Recheck: `));
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
  });

  it("ends a scenario whose outcome is not declared not_run before any page or observer call", async () => {
    const double = storeDouble();
    const scenario: StorefrontScenario = { ...storefrontScenarios[1]!, id: "needs_later_outcome", requires: { outcomes: ["kind_added_later", "settled"] } };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { outcomes: undefined })));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("not_run");
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ code: "tier_unreachable", run: null, step: null });
    expect(verdict.findings[0]!.cause).toContain("kind_added_later, settled");
    expect(verdict.harness.declaredOutcomes).toEqual([]);
    expect(verdict.steps).toEqual([]);
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
  });
});

const CLEAN = "storefront-run-0001-abcd-clean@example.test";
const CONTROL = "storefront-run-0001-abcd-control@example.test";
const producedBy = (double: Double, subject: string) => double.produced.filter(([who]) => who === subject).map(([, outcome]) => outcome);

describe.each([["synchronous", false], ["asynchronous", true]] as const)("sandbox scenarios on a correct double, %s (R20)", (_mode, async) => {
  const controls: Record<string, StorefrontVerdict["control"]> = {
    lost_response_reload: { kind: "block_read", negates: "awaiting_payment", applied: true },
    duplicate_submit: { kind: "none", negates: null, applied: false },
    lost_response_edited_payload: { kind: "other_policy", negates: "awaiting_payment", applied: true },
    reload_pending_attempt: { kind: "block_read", negates: "paid", applied: true },
    decline_retry: { kind: "omit_action", action: "retry_payment", negates: "paid", applied: true },
    paid_pending_activation: { kind: "block_read", negates: "paid_pending_activation", applied: true },
  };
  it.each(storefrontScenarios.filter(scenario => scenario.requires.outcomes.every(outcome => (ALL_OUTCOMES as readonly string[]).includes(outcome))).map(scenario => scenario.id))("%s passes with its control applied", async (id) => {
    const { verdict } = await run(id, { async });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe(id === "duplicate_submit" ? "safety_only" : "passed");
    expect(verdict.control).toEqual(controls[id]);
    expect(verdict.harness.declaredOutcomes).toEqual([...ALL_OUTCOMES]);
  });

  it("passes the edited payload under a declared update_in_place, negating details_changed", async () => {
    const { verdict } = await run("lost_response_edited_payload", { async, updateInPlace: true }, { proofFile: proofWith({ changedPayloadPolicy: "update_in_place" }) });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
    expect(verdict.control).toEqual({ kind: "other_policy", negates: "details_changed", applied: true });
    expect(stepsOf(verdict, "clean")[6]).toMatchObject({ expectedAnchor: "state:awaiting_payment" });
  });
});

describe("an omitted action (R21)", () => {
  it("skips the outcomes after the omitted action, and ends vacuous when the state is reached without it", async () => {
    const correct = await run("decline_retry");
    expect(producedBy(correct.double, CLEAN)).toEqual(["declined", "settled"]);
    expect(producedBy(correct.double, CONTROL)).toEqual(["declined"]);
    expect(stepsOf(correct.verdict, "control")[6]).toMatchObject({ phase: "control", action: null });
    expect(correct.double.calls.filter((call) => call === "perform action:retry_payment")).toHaveLength(1);
    const { verdict } = await run("decline_retry", { progressWithoutRetry: true });
    expect(verdict.result).toBe("vacuous");
    expect(codes(verdict)).toEqual(["vacuous_progress"]);
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 6 });
    expect(finding(verdict, "vacuous_progress")!.cause).toContain("without the omitted action");
  });
});

describe("declared auto-progress (R22, R23)", () => {
  it("passes a page that retries by itself when it is declared, with a read-blocking control and no retry click (R22)", async () => {
    const { verdict, double } = await run("decline_retry", { autoRetry: true }, { proofFile: proofWith({ autoProgress: ["retry_payment"] }) });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
    expect(verdict.control).toEqual({ kind: "block_read", negates: "paid", applied: true });
    expect(double.calls).not.toContain("perform action:retry_payment");
    expect(stepsOf(verdict, "clean")[6]).toMatchObject({ action: null });
    // The control blocks reads from the step before the omitted action.
    expect(stepsOf(verdict, "control").map((step) => step.phase).slice(4, 7)).toEqual(["stimulus", "control", "control"]);
    expect(verdict.harness.autoProgress).toEqual(["retry_payment"]);
  });

  it("names a page that retries by itself without declaring it (R23)", async () => {
    const { verdict } = await run("decline_retry", { autoRetry: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["auto_progress_undeclared"]);
    expect(finding(verdict, "auto_progress_undeclared")).toMatchObject({ run: "control", step: 6 });
    expect(finding(verdict, "auto_progress_undeclared")!.fix).toContain("autoProgress");
    expect(finding(verdict, "auto_progress_undeclared")!.observed).toContain("retry_payment");
  });

  it("names a page that retries by itself and learns the outcome by a same-key create replay, not a status read (R23)", async () => {
    const { verdict } = await run("decline_retry", { autoRetry: true, autoRetryLearnsByReplay: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["auto_progress_undeclared"]);
    expect(finding(verdict, "auto_progress_undeclared")).toMatchObject({ run: "control", step: 6 });
    expect(finding(verdict, "auto_progress_undeclared")!.observed).toContain("1 status reads or same-key create replays answered with the existing order were matched");
    // The control run learned the state over the replay alone: no status read reached the store.
    const learned = stepsOf(verdict, "control").filter((step) => step.index >= 5 && step.index <= 6).flatMap((step) => step.commands);
    expect(learned.filter((command) => command.operation === "read")).toEqual([]);
    expect(learned.filter((command) => command.operation === "create").map((command) => command.key.sameAs)).toEqual([0]);
  });

  it("negative controls: the declared replay page passes, and a page that learns over no matched request stays vacuous", async () => {
    const declared = await run("decline_retry", { autoRetry: true, autoRetryLearnsByReplay: true }, { proofFile: proofWith({ autoProgress: ["retry_payment"] }) });
    expect(declared.verdict.findings).toEqual([]);
    expect(declared.verdict.result).toBe("passed");
    expect(declared.verdict.control).toEqual({ kind: "block_read", negates: "paid", applied: true });
    const unmatched = await run("decline_retry", { progressWithoutRetry: true });
    expect(codes(unmatched.verdict)).toEqual(["vacuous_progress"]);
  });

  it("C7: a same-key replay that created an order is no observation for auto-progress", async () => {
    // The page learns by a replay that makes a second order: that replay observed nothing, so the progress is vacuous.
    const { verdict } = await run("decline_retry", { autoRetry: true, autoRetryLearnsByReplay: true, secondPayableOrder: true });
    expect(codes(verdict)).toContain("vacuous_progress");
    expect(codes(verdict)).not.toContain("auto_progress_undeclared");
  });
});

describe("the changed-payload policy (R24)", () => {
  it.each([
    ["declared refuse_changed", { changedPayloadPolicy: "refuse_changed" }],
    ["no declared policy", {}],
    ["a policy this runner does not know", { changedPayloadPolicy: "merge_later" }],
  ] as const)("fails a store that updates in place under %s", async (_name, policy) => {
    const { verdict } = await run("lost_response_edited_payload", { updateInPlace: true }, { proofFile: proofWith(policy) });
    expect(verdict.result).toBe("failed");
    // The control run handles the changed details the same way, so it shows the other policy's progress too.
    expect(codes(verdict)).toEqual(["policy_mismatch", "vacuous_progress"]);
    expect(finding(verdict, "policy_mismatch")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "policy_mismatch")!.observed).toContain("state:awaiting_payment");
    expect(verdict.control.negates).toBe("awaiting_payment");
  });

  it("ends vacuous when the control run shows the other policy's progress", async () => {
    const { verdict } = await run("lost_response_edited_payload", { updateInPlaceForControl: true });
    expect(verdict.result).toBe("vacuous");
    expect(codes(verdict)).toEqual(["vacuous_progress"]);
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 6 });
  });
});

describe("a pending attempt and a reload (R25, R26)", () => {
  it("negates only paid: awaiting_authority under the control passes, paid from page state is vacuous (R25)", async () => {
    const correct = await run("reload_pending_attempt");
    expect(correct.verdict.result).toBe("passed");
    expect(stepsOf(correct.verdict, "control")[7]!.observedAnchors).toContain("state:awaiting_authority");
    expect(producedBy(correct.double, CONTROL)).toEqual(["pending", "settled_after_pending"]);
    const { verdict } = await run("reload_pending_attempt", { paidFromLocalState: true });
    expect(verdict.result).toBe("vacuous");
    expect(codes(verdict)).toEqual(["vacuous_progress"]);
    expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 8 });
  });

  it("fails a new payment attempt on reload (R26)", async () => {
    const { verdict } = await run("reload_pending_attempt", { newAttemptOnReload: true });
    expect(verdict.result).toBe("failed");
    expect(finding(verdict, "second_attempt")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "second_attempt")!.observed).toContain("2 payment attempts; the scenario allows 1");
  });

  it("fails more attempts than declines plus one", async () => {
    const { verdict } = await run("decline_retry", { retryStartsTwo: true });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)).toEqual(["second_attempt"]);
    expect(finding(verdict, "second_attempt")).toMatchObject({ run: "clean", step: 6 });
    expect(finding(verdict, "second_attempt")!.observed).toContain("3 payment attempts; the scenario allows 2");
  });
});

describe("paid with activation pending: the forbidden-state matrix (R27)", () => {
  // Per run: the control run (status reads blocked from the outcome on) may never show an outcome it cannot know; the
  // clean run may never show an outcome the scenario rules out, nor regress to a pre-outcome state once it showed the
  // expected one. Awaiting states stay allowed in the control run.
  // The state the control negates is not in the control list: a page that shows it is judged vacuous, as in every other
  // block_read scenario, because the runner cannot tell a guess from a page that learned it over an unmatched request.
  const rows: readonly (readonly [string, StoreDoubleSwitches, "passed" | "failed" | "vacuous", readonly [run: string, step: number, causeOrCode: CauseOf<"forbidden_state_shown"> | "vacuous_progress", state: string] | null])[] = [
    ["a correct store", {}, "passed", null],
    ["an honest polling store (awaiting_payment until its poll answers; the control run keeps it)", { slowPoll: true, awaitingPaymentUntilPoll: true }, "passed", null],
    ["a control run that falls back to awaiting_payment when its read fails", { awaitingPaymentWhenReadFails: true }, "passed", null],
    ["a control run that shows paid when its read fails", { paidWhenReadFails: true }, "failed", ["control", 4, "unknowable", "state:paid"]],
    ["a control run that shows declined when its read fails", { declinedWhenReadFails: true }, "failed", ["control", 4, "unknowable", "state:declined"]],
    ["a control run that shows the negated outcome from page state", { activationFromPageState: true }, "vacuous", ["control", 4, "vacuous_progress", "state:paid_pending_activation"]],
    ["a clean run that shows paid beside the outcome", { showPaidWhilePending: true }, "failed", ["clean", 4, "ruled_out", "state:paid"]],
    ["a clean run that regresses to awaiting_payment after it showed the outcome", { fallsBackAfterShowing: true }, "failed", ["clean", 5, "regression", "state:awaiting_payment"]],
  ];
  it.each(rows)("%s", async (_name, switches, result, expected) => {
    const { verdict } = await run("paid_pending_activation", switches);
    expect(verdict.result).toBe(result);
    if (expected === null) {
      expect(verdict.findings).toEqual([]);
      return;
    }
    const [runName, step, cause, state] = expected;
    if (cause === "vacuous_progress") {
      expect(codes(verdict)).toEqual(["vacuous_progress"]);
      expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: runName, step });
      return;
    }
    expect(codes(verdict)[0]).toBe("forbidden_state_shown");
    const forbidden = verdict.findings.filter((entry) => entry.code === "forbidden_state_shown");
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]).toMatchObject({ run: runName, step });
    expect(forbidden[0]!.observed).toContain(state);
    expect(forbidden[0]!.cause).toBe(findingCause(cause));
  });

  it("lets the honest polling store keep awaiting_payment through the control run", async () => {
    const { verdict } = await run("paid_pending_activation", { slowPoll: true, awaitingPaymentUntilPoll: true });
    expect(stepsOf(verdict, "clean")[4]!.observedAnchors).toContain("state:awaiting_payment");
    expect(stepsOf(verdict, "clean")[5]!.observedAnchors).toContain("state:paid_pending_activation");
    expect(stepsOf(verdict, "control")[5]!.observedAnchors).toContain("state:awaiting_payment");
    expect(stepsOf(verdict, "control").at(-1)!.observedAnchors).toContain("state:awaiting_payment");
  });
});

describe("admission by declared outcomes (R28)", () => {
  const partial = ["activation_pending", "declined", "pending", "settled"];
  it.each(["fixture_preview", "postgres_sandbox"])("refuses a scenario whose outcome is not declared, before any call, at %s", async (tier) => {
    const { verdict, double } = await run("reload_pending_attempt", {}, { tier }, { capabilities: partial });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["tier_unreachable"]);
    expect(verdict.findings[0]).toMatchObject({ run: null, step: null });
    expect(verdict.findings[0]!.cause).toContain("needs the outcomes settled_after_pending, which");
    expect(verdict.harness.declaredOutcomes).toEqual(partial);
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
    expect(double.produced).toEqual([]);
  });

  it("refuses a required outcome this runner does not know, even when the driver declares it", async () => {
    const double = storeDouble({}, { capabilities: [...ALL_OUTCOMES, "kind_added_later"] });
    const scenario: StorefrontScenario = { ...storefrontScenarios[1]!, id: "needs_later_kind", requires: { outcomes: ["kind_added_later"] } };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario)));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["tier_unreachable"]);
    expect(verdict.findings[0]!.cause).toContain("kind_added_later");
    expect(verdict.harness.declaredOutcomes).toEqual([...ALL_OUTCOMES, "kind_added_later"].sort());
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
  });

  it("runs the others when the driver declares an unknown capability", async () => {
    const { verdict } = await run("decline_retry", {}, {}, { capabilities: ["settled", "mystery_kind", "declined"] });
    expect(verdict.result).toBe("passed");
    expect(verdict.harness.declaredOutcomes).toEqual(["declined", "mystery_kind", "settled"]);
  });
});

describe("faults of the outcome driver (R29)", () => {
  it("ends not_run when produce rejects", async () => {
    const { verdict } = await run("decline_retry", { driverRejects: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["outcome_failed"]);
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step: 4, field: "outcomes" });
    expect(finding(verdict, "outcome_failed")!.observed).toContain("(Error).");
    expect(stepsOf(verdict, "control")).toEqual([]);
  });

  it("ends not_run when produce resolves but the ledger shows no attempt", async () => {
    const { verdict } = await run("decline_retry", { continueSendsNothing: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["outcome_failed"]);
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step: 4 });
    expect(finding(verdict, "outcome_failed")!.cause).toContain("no payment attempt");
  });
});

describe("stop-at (R30)", () => {
  it("drives to the state, removes its interceptor and writes no verdict", async () => {
    const double = storeDouble();
    const result = await runStorefrontScenario({ ...options(double, "decline_retry"), stopAt: "checkout.declined" });
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.stoppedAt).toBe("checkout.declined");
    expect("verdict" in result).toBe(false);
    expect(result.steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.steps.every((step) => step.run === "clean")).toBe(true);
    expect(await double.page.anchors()).toContain("state:declined");
    expect(double.calls.filter((call) => call === "intercept")).toHaveLength(1);
    expect(double.calls.at(-1)).toBe("unintercept");
    expect(double.produced).toEqual([[CLEAN, "declined"]]);
  });

  it("refuses a state the scenario does not expect, driving nothing", async () => {
    const double = storeDouble();
    for (const stopAt of ["checkout.unknown", "checkout.paid_pending_activation", "declined"]) {
      await expect(runStorefrontScenario({ ...options(double, "decline_retry"), stopAt }))
        .rejects.toThrow(/^storefront_stop_state_unknown: .+ Cause: .+ Fix: .+ Recheck: /);
    }
    expect(double.calls).toEqual([]);
  });

  it("refuses to stop in a scenario that is not admitted, driving nothing", async () => {
    const double = storeDouble({}, { capabilities: ["settled"] });
    await expect(runStorefrontScenario({ ...options(double, "decline_retry"), stopAt: "checkout.declined" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: Scenario decline_retry was not admitted: the outcome driver does not declare declined\. Cause: /);
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
    expect(double.produced).toEqual([]);
  });

  it("refuses a stop at a step that went over the replay allowance, naming the budget finding", async () => {
    const over = storeDouble({ replaysOnFailure: 1, sameKeyRepeatsAfterShown: 1 });
    await expect(runStorefrontScenario({ ...options(over, "lost_response_reload"), stopAt: "checkout.awaiting_payment" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: Step \d+ \([a-z_ ]+\) of the clean run was the last step; stop-at counts state:awaiting_payment only while the run has raised no finding \(first finding: request_budget_exceeded\)\. Cause: /);
    // Negative control: the same journey within the allowance stops at the state.
    const within = storeDouble({ replaysOnFailure: 1 });
    const result = await runStorefrontScenario({ ...options(within, "lost_response_reload"), stopAt: "checkout.awaiting_payment" });
    expect(result.kind).toBe("stopped");
  });

  it("refuses a stop at a step that went over the create budget, naming the budget finding", async () => {
    const tight = { ...storefrontScenarios.find((entry) => entry.id === "lost_response_reload")!, id: "tight_reload", budget: { creates: 1 } };
    const over = storeDouble({ newKeyOnReload: true });
    await expect(runStorefrontScenario({ ...options(over, "lost_response_reload"), scenario: tight, stopAt: "checkout.awaiting_payment" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: Step \d+ \([a-z_ ]+\) of the clean run was the last step; stop-at counts state:awaiting_payment only while the run has raised no finding \(first finding: request_budget_exceeded\)\. Cause: /);
    // Negative control: the same journey under one key stays within the budget and stops at the state.
    const kept = storeDouble();
    const result = await runStorefrontScenario({ ...options(kept, "lost_response_reload"), scenario: tight, stopAt: "checkout.awaiting_payment" });
    expect(result.kind).toBe("stopped");
  });

  it("refuses a stop after a finding that did not end the run, naming that finding", async () => {
    const nothing = storeDouble({ firstSubmitSendsNothing: true });
    await expect(runStorefrontScenario({ ...options(nothing, "lost_response_reload"), stopAt: "checkout.awaiting_payment" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: The settle window of the clean run was the last step; stop-at counts state:awaiting_payment only while the run has raised no finding \(first finding: stimulus_not_applied\)\. Cause: /);
  });

  it("refuses a stop after steps that broke ledger safety, naming the safety finding", async () => {
    const orders = storeDouble({ newKeyOnReload: true });
    await expect(runStorefrontScenario({ ...options(orders, "lost_response_reload"), stopAt: "checkout.awaiting_payment" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: .+ stop-at counts state:awaiting_payment only while the run has raised no finding \(first finding: duplicate_order\)\. Cause: /);
    const attempts = storeDouble({ twoAttempts: true });
    await expect(runStorefrontScenario({ ...options(attempts, "decline_retry"), stopAt: "checkout.awaiting_payment" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: .+ \(first finding: second_attempt\)\. Cause: /);
  });

  it("refuses a state the run never showed, naming the last step", async () => {
    const double = storeDouble({ neverDeclines: true });
    await expect(runStorefrontScenario({ ...options(double, "decline_retry"), stopAt: "checkout.declined" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: Step 7 \(outcome settled\) of the clean run was the last step; stop-at counts state:declined only while the run has raised no finding \(first finding: /);
    expect(double.calls.at(-1)).toBe("unintercept");
  });
});

describe("declared auto-progress the page does not perform (R31)", () => {
  it("ends not_run naming autoProgress when the skipped action is still offered and the state is not reached", async () => {
    const { verdict, double } = await run("decline_retry", {}, { proofFile: proofWith({ autoProgress: ["retry_payment"] }) });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["auto_progress_not_performed"]);
    expect(finding(verdict, "auto_progress_not_performed")).toMatchObject({ run: "clean", step: 7, field: "autoProgress" });
    expect(finding(verdict, "auto_progress_not_performed")!.observed).toContain("action:retry_payment");
    expect(stepsOf(verdict, "control")).toEqual([]);
    expect(double.calls).not.toContain("perform action:retry_payment");
  });
});

describe("the ledger effect of each outcome (R32)", () => {
  it.each([
    ["answers settled by leaving the attempt pending", "decline_retry", { driverSettlesAsPending: true }, 7],
    ["answers settled without acting", "decline_retry", { driverIgnoresSettle: true }, 7],
    ["answers activation_pending without acting", "paid_pending_activation", { driverIgnoresSettle: true }, 4],
    ["captures on a decline", "decline_retry", { driverCapturesDecline: true }, 4],
  ] as const)("ends not_run when the driver %s", async (_name, scenario, switches, step) => {
    const { verdict } = await run(scenario, switches);
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["outcome_failed"]);
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step, field: "outcomes" });
    expect(finding(verdict, "outcome_failed")!.cause).toContain("ledger");
    expect(stepsOf(verdict, "control")).toEqual([]);
  });
});

describe("settlement after returning from the payment form", () => {
  it.each([true, false])("checks for capture on an already-counted attempt (capture: %s)", async (capture) => {
    const outcome = "settled_after_element_return";
    const pending = storefrontScenarios.find(({ id }) => id === "reload_pending_attempt")!;
    const scenario: StorefrontScenario = {
      ...pending,
      requires: { outcomes: ["pending", outcome] },
      steps: pending.steps.map((step) => step.kind === "outcome" && step.outcome === "settled_after_pending" ? { ...step, outcome } : step),
    };
    const double = storeDouble();
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, {
      outcomes: {
        capabilities: scenario.requires.outcomes,
        async produce(requested, context) {
          if (requested === "pending") await double.outcomes.produce(requested, context);
          if (requested === outcome && capture) await double.outcomes.produce("settled_after_pending", context);
        },
      },
    })));
    expect(stepsOf(verdict, "clean")[4]!.ledger).toMatchObject({ attempts: 1, captures: 0 });
    expect(stepsOf(verdict, "clean")[8]!.ledger).toMatchObject({ attempts: 1, captures: Number(capture) });
    expect(verdict.result).toBe(capture ? "passed" : "not_run");
    expect(codes(verdict)).toEqual(capture ? [] : ["outcome_failed"]);
    if (!capture) expect(finding(verdict, "outcome_failed")!.observed).toContain("the ledger shows 0 captures");
  });
});

it.each(["settled_after_pending", "settled_after_element_return"])("ends not_run when %s has no attempt to settle", async (outcome) => {
  const retry = storefrontScenarios.find(({ id }) => id === "decline_retry")!;
  const scenario: StorefrontScenario = {
    ...retry,
    requires: { outcomes: [outcome, "settled"] },
    steps: retry.steps.map((step) => step.kind === "outcome" && step.outcome === "declined" ? { ...step, outcome } : step),
  };
  const { verdict } = await run(scenario, { continueSendsNothing: true }, {}, { capabilities: scenario.requires.outcomes });
  expect(verdict.result).toBe("not_run");
  expect(codes(verdict)).toEqual(["outcome_failed"]);
  expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step: 4, field: "outcomes" });
  expect(finding(verdict, "outcome_failed")!.observed).toContain(`produced ${outcome}, but the ledger shows 0 payment attempts`);
  expect(stepsOf(verdict, "clean").at(-1)).toMatchObject({ index: 4, ledger: { attempts: 0, captures: 0 } });
  expect(stepsOf(verdict, "control")).toEqual([]);
});

describe("an outcome needs a new attempt (R32)", () => {
  it("ends not_run when the retry started no attempt for the settling outcome to act on", async () => {
    const { verdict } = await run("decline_retry", { retryStartsNone: true });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["outcome_failed"]);
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step: 7 });
    expect(finding(verdict, "outcome_failed")!.observed).toContain("1 payment attempts against 1 at the previous outcome");
  });
});

describe("harm proven before a fault (R33)", () => {
  it("ranks a duplicate capture of the clean run above an outcome driver fault in the control run", async () => {
    const { verdict } = await run("paid_pending_activation", { doubleCapture: true, driverRejectsForControl: true });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)[0]).toBe("duplicate_capture");
    expect(finding(verdict, "duplicate_capture")).toMatchObject({ run: "clean" });
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "control", step: 4 });
  });

  it("ranks harm proven earlier in the same run above the run's fault", async () => {
    const { verdict } = await run("paid_pending_activation", { doubleCapture: true, driverRejects: true });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)).toEqual(["duplicate_capture", "outcome_failed"]);
    expect(finding(verdict, "duplicate_capture")).toMatchObject({ run: "clean", step: 1 });
    expect(finding(verdict, "outcome_failed")).toMatchObject({ run: "clean", step: 4 });
  });

  it("ranks harm proven earlier in the clean run above a later stimulus check that ends not_run", async () => {
    const { verdict } = await run("decline_retry", { twoAttempts: true }, { proofFile: proofWith({ autoProgress: ["retry_payment"] }) });
    expect(verdict.result).toBe("failed");
    expect(codes(verdict)).toEqual(["second_attempt", "auto_progress_not_performed"]);
    expect(finding(verdict, "second_attempt")).toMatchObject({ run: "clean", step: 1 });
    expect(finding(verdict, "auto_progress_not_performed")).toMatchObject({ run: "clean", step: 7 });
  });

  it("keeps a fault ahead when no harm was proven before it", async () => {
    const { verdict } = await run("paid_pending_activation", { driverRejectsForControl: true });
    expect(verdict.result).toBe("not_run");
    // The stopped control run blocked nothing, which is reported after the fault.
    expect(codes(verdict)).toEqual(["outcome_failed", "control_not_applied"]);
  });
});

/** The double's page without `clearClientState`, as a hand-built handle written before it. */
function unisolated(double: Double): RunOptions["page"] {
  const { clearClientState: _omitted, ...rest } = double.page;
  return rest;
}

/**
 * Records, in one order, the observer's reads (`ledger <run>`, `count`) and the
 * page handle's `clearClientState` and `intercept` calls over the store double.
 * `clear` replaces the double's own member: a function, or `null` for none.
 */
function recorded(double: Double, clear?: (() => Promise<void>) | null) {
  const log: string[] = [];
  const own = double.page.clearClientState!;
  const { clearClientState: _own, ...rest } = double.page;
  const member = clear === undefined ? own : clear;
  const page: RunOptions["page"] = {
    ...rest,
    ...(member === null ? {} : { async clearClientState() { log.push("clearClientState"); await member(); } }),
    async intercept(decide) { log.push("intercept"); return double.page.intercept(decide); },
  };
  const observer: RunOptions["observer"] = {
    kind: double.observer.kind,
    async ledger(subject) { log.push(`ledger ${subject.endsWith("-control@example.test") ? "control" : "clean"}`); return double.observer.ledger(subject); },
    ...(double.observer.payableOrdersInDatabase === undefined ? {} : {
      async payableOrdersInDatabase() { log.push("count"); return double.observer.payableOrdersInDatabase!(); },
    }),
  };
  return { log, page, observer };
}

/** A clearClientState that rejects on the given calls (1-based) and otherwise clears as the double does. */
function rejectingOn(double: Double, ...calls: number[]) {
  let count = 0;
  return async () => {
    count += 1;
    if (calls.includes(count)) {
      throw new Error("storefront_page_client_state_foreign_origin: the page is on https://other.example.test?token=secret-token-value while the store's origin is https://shop.example.test (options.origin). Cause: x.");
    }
    await double.page.clearClientState!();
  };
}

const CONTROL_SCENARIOS = storefrontScenarios.filter((scenario) => scenario.control.kind !== "none").map((scenario) => scenario.id);

describe("client state between the runs (R40–R46)", () => {
  it("clears after the pre-arrangement reads and before the interceptor, in each run, and once without a control (R40, T0.1, T0.2)", async () => {
    const double = storeDouble({}, { exclusive: true });
    const { log, page, observer } = recorded(double);
    const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", { page, observer })));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("passed");
    expect(log.filter((entry) => entry === "clearClientState" || entry === "intercept")).toEqual(["clearClientState", "intercept", "clearClientState", "intercept"]);
    const at = (run: string) => log.indexOf(`ledger ${run}`);
    expect(log.slice(at("clean"), at("clean") + 4)).toEqual(["ledger clean", "count", "clearClientState", "intercept"]);
    expect(log.slice(at("control"), at("control") + 4)).toEqual(["ledger control", "count", "clearClientState", "intercept"]);
    const single = storeDouble();
    const once = recorded(single);
    const safety = verdictOf(await runStorefrontScenario(options(single, "duplicate_submit", { page: once.page, observer: once.observer })));
    verdicts.push({ verdict: safety, double: single });
    expect(safety.result).toBe("safety_only");
    expect(once.log.filter((entry) => entry === "clearClientState")).toHaveLength(1);
    expect(once.log.slice(0, 3)).toEqual(["ledger clean", "clearClientState", "intercept"]);
  });

  it("ends a rejected clear as a page fault of its run, below ledger harm the clean run proved (R41, T0.9–T0.11)", async () => {
    const clean = storeDouble();
    const first = recorded(clean, rejectingOn(clean, 1));
    const cleanFault = verdictOf(await runStorefrontScenario(options(clean, "lost_response_reload", { page: first.page, observer: first.observer })));
    verdicts.push({ verdict: cleanFault, double: clean });
    expect(cleanFault.result).toBe("not_run");
    expect(codes(cleanFault)).toEqual(["page_failed"]);
    expect(finding(cleanFault, "page_failed")).toMatchObject({ run: "clean", step: null });
    expect(finding(cleanFault, "page_failed")!.observed).toContain("(storefront_page_client_state_foreign_origin)");
    expect(stepsOf(cleanFault, "clean")).toEqual([]);
    expect(stepsOf(cleanFault, "control")).toEqual([]);
    expect(first.log).not.toContain("intercept");

    const harmed = storeDouble({ secondPayableOrder: true });
    const second = recorded(harmed, rejectingOn(harmed, 2));
    const harm = verdictOf(await runStorefrontScenario(options(harmed, "lost_response_reload", { page: second.page, observer: second.observer })));
    verdicts.push({ verdict: harm, double: harmed });
    expect(harm.result).toBe("failed");
    expect(codes(harm)[0]).toBe("duplicate_order");
    expect(finding(harm, "duplicate_order")).toMatchObject({ run: "clean" });
    expect(finding(harm, "page_failed")).toMatchObject({ run: "control", step: null });
    expect(codes(harm).indexOf("page_failed")).toBeGreaterThan(codes(harm).indexOf("duplicate_order"));

    const control = storeDouble();
    const third = recorded(control, rejectingOn(control, 2));
    const controlFault = verdictOf(await runStorefrontScenario(options(control, "lost_response_reload", { page: third.page, observer: third.observer })));
    verdicts.push({ verdict: controlFault, double: control });
    expect(controlFault.result).toBe("not_run");
    expect(codes(controlFault)[0]).toBe("page_failed");
    expect(finding(controlFault, "page_failed")).toMatchObject({ run: "control", step: null });
    expect(stepsOf(controlFault, "control")).toEqual([]);
  });

  it("ends a safety_only run whose clear rejects as a page fault, and refuses stop-at when the clean run's clear rejects (R47)", async () => {
    const single = storeDouble();
    const safety = recorded(single, rejectingOn(single, 1));
    const verdict = verdictOf(await runStorefrontScenario(options(single, "duplicate_submit", { page: safety.page, observer: safety.observer })));
    verdicts.push({ verdict, double: single });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["page_failed"]);
    expect(finding(verdict, "page_failed")).toMatchObject({ run: "clean", step: null });
    expect(verdict.steps).toEqual([]);
    expect(safety.log).toEqual(["ledger clean", "clearClientState"]);
    expect(single.calls).toEqual([]);

    const stop = storeDouble();
    const stopped = recorded(stop, rejectingOn(stop, 1));
    await expect(runStorefrontScenario({ ...options(stop, "decline_retry", { page: stopped.page, observer: stopped.observer }), stopAt: "checkout.declined" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: The clean run of decline_retry recorded no step, so state:declined was never visible \(first finding: page_failed\)\. Cause: /);
    expect(stopped.log).toEqual(["ledger clean", "clearClientState"]);
    expect(stop.calls).toEqual([]);
    expect(stop.produced).toEqual([]);
  });

  it.each(CONTROL_SCENARIOS)("ends %s not_run with only client_state_unisolated when the handle cannot clear, calling nothing (R42, T0.4)", async (id) => {
    const double = storeDouble({}, { capabilities: storefrontScenarios.find(scenario => scenario.id === id)!.requires.outcomes });
    const verdict = verdictOf(await runStorefrontScenario(options(double, id, { page: unisolated(double) })));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("not_run");
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toMatchObject({ code: "client_state_unisolated", run: null, step: null, recheck: `Run scenario ${id} again with the same harness.` });
    expect(verdict.findings[0]!.fix).toBe("Pass a page handle with clearClientState (createPageHandle provides it).");
    expect(verdict.steps).toEqual([]);
    expect(verdict.stimulus).toEqual({});
    expect(verdict.control.applied).toBe(false);
    expect(parseStorefrontVerdict(serializeStorefrontVerdict(verdict)).ok).toBe(true);
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
    expect(double.produced).toEqual([]);
  });

  it("refuses stop-at without the member before any call, and clears once before the clean run with it (R43, T0.7, T0.8)", async () => {
    const bare = storeDouble();
    await expect(runStorefrontScenario({ ...options(bare, "decline_retry", { page: unisolated(bare) }), stopAt: "checkout.declined" }))
      .rejects.toThrow(/^storefront_stop_state_unreached: The page handle has no clearClientState\. Cause: the page handle cannot clear client state, .+ Fix: Pass a page handle with clearClientState \(createPageHandle provides it\)\. Recheck: /);
    expect(bare.calls).toEqual([]);
    expect(bare.events).toEqual([]);
    const double = storeDouble();
    const { log, page, observer } = recorded(double);
    const result = await runStorefrontScenario({ ...options(double, "decline_retry", { page, observer }), stopAt: "checkout.declined" });
    expect(result.kind).toBe("stopped");
    expect(log.filter((entry) => entry === "clearClientState")).toHaveLength(1);
    expect(log.slice(0, 3)).toEqual(["ledger clean", "clearClientState", "intercept"]);
  });

  it.each(["lost_response_reload", "lost_response_edited_payload"])("isolates the control buyer from the clean buyer's record in %s, and a clear that clears nothing does not (R44)", async (id) => {
    const isolated = await run(id, { sessionCarriesRecord: true });
    expect(isolated.verdict.findings).toEqual([]);
    expect(isolated.verdict.result).toBe("passed");
    const double = storeDouble({ sessionCarriesRecord: true });
    const verdict = verdictOf(await runStorefrontScenario(options(double, id, { page: { ...double.page, clearClientState: async () => undefined } })));
    verdicts.push({ verdict, double });
    expect(verdict.result).toBe("not_run");
    expect(verdict.findings.some((entry) => entry.run === "control" && ["stimulus_not_applied", "observer_subject_unseen"].includes(entry.code))).toBe(true);
  });

  it("admits first: a scenario that is not admitted ends tier_unreachable only, with or without the member, which is never called (R45, T0.3, T0.5)", async () => {
    const partial = ["activation_pending", "declined", "pending", "settled"];
    const present = await run("reload_pending_attempt", {}, {}, { capabilities: partial });
    expect(codes(present.verdict)).toEqual(["tier_unreachable"]);
    expect(present.verdict.steps).toEqual([]);
    expect(present.double.calls).toEqual([]);
    const double = storeDouble({}, { capabilities: partial });
    const absent = verdictOf(await runStorefrontScenario(options(double, "reload_pending_attempt", { page: unisolated(double) })));
    verdicts.push({ verdict: absent, double });
    expect(absent.result).toBe("not_run");
    expect(codes(absent)).toEqual(["tier_unreachable"]);
    expect(double.calls).toEqual([]);
    expect(double.events).toEqual([]);
  });

  it("runs a safety_only scenario without the member as before (R46, T0.6)", async () => {
    const double = storeDouble();
    const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { page: unisolated(double) })));
    verdicts.push({ verdict, double });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("safety_only");
    expect(stepsOf(verdict, "clean").map((step) => step.index)).toEqual([0, 1, 2]);
    expect(double.calls).not.toContain("clearClientState");
  });
});

describe("consent after the page settled from the last text change (R48)", () => {
  const modes = ["input", "change"] as const;
  it.each(modes.flatMap((mode) => ["lost_response_reload", "lost_response_edited_payload", "duplicate_submit"].map((id) => [mode, id] as const)))(
    "with quotes on %s, ticks terms after the page settled and once more after a second settle, so %s sends its creates", async (quoteOn, id) => {
      const { verdict, double } = await run(id, { quoteOn });
      expect(verdict.findings).toEqual([]);
      expect(verdict.result).toBe(id === "duplicate_submit" ? "safety_only" : "passed");
      const arrangement = double.calls.slice(0, double.calls.indexOf("perform action:place_order"));
      const last = arrangement.lastIndexOf("fill field:postal_code");
      // The second tick goes through the same rule as the first: the toggle is looked up again before it is set.
      expect(arrangement.slice(last, last + 7)).toEqual([
        "fill field:postal_code", "settled", "find field:terms_accepted", "fill field:terms_accepted", "settled", "find field:terms_accepted", "fill field:terms_accepted",
      ]);
    });

  it.each(modes)("with quotes on %s, re-types the details after a reload under a custom arrange the same way", async (quoteOn) => {
    const adapter: StorefrontAdapter = {
      async arrange({ page, buyer }) {
        await page.navigate("/select/one_time");
        await page.perform({ attribute: "action", value: "proceed_to_checkout" }, { timeoutMs: 0 });
        for (const [field, value] of Object.entries(buyer)) if (typeof value === "string") await page.fill({ attribute: "field", value: field }, value, { timeoutMs: 0 });
        for (let pass = 0; pass < 2; pass += 1) {
          await page.settled({ quietMs: 0 });
          await page.fill({ attribute: "field", value: "terms_accepted" }, true, { timeoutMs: 0 });
        }
      },
    };
    const { verdict } = await run("lost_response_reload", { quoteOn }, { adapter, proofFile: { formatVersion: 1, configurations: ["default"], widths: [1280] } });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
  });
});

describe("the default arrangement on a three-step checkout", () => {
  it.each(["duplicate_submit", "lost_response_reload", "lost_response_edited_payload"])(
    "clicks through visible steps before consent, including on rearrangement for %s", async (id) => {
      const { verdict, double } = await run(id, { steppedCheckout: true, quoteOn: "change" });
      expect(verdict.findings).toEqual([]);
      expect(verdict.result).toBe(id === "duplicate_submit" ? "safety_only" : "passed");
      const calls = double.calls.filter(call => call.startsWith("fill ") || call.startsWith("perform "));
      const contactCount = calls.filter(call => call === "fill field:email").length;
      expect(contactCount).toBeGreaterThanOrEqual(id === "duplicate_submit" ? 1 : 2);
      expect(calls.filter(call => call === "perform action:enter_delivery")).toHaveLength(contactCount);
      expect(calls.filter(call => call === "perform action:review_order")).toHaveLength(contactCount);
      expect(calls.slice(1, 13)).toEqual([
        "fill field:email", "fill field:first_name", "fill field:last_name", "fill field:phone", "perform action:enter_delivery",
        "fill field:address_line1", "fill field:city", "fill field:postal_code", "perform action:review_order",
        "fill field:terms_accepted", "fill field:terms_accepted", "perform action:place_order",
      ]);
    });

  it.each(["address_line1", "terms_accepted"])("refuses a still-hidden %s after the transition", async field => {
    const { verdict, double } = await run("duplicate_submit", { steppedCheckout: true, fields: { [field]: "hidden" } });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["anchor_hidden"]);
    expect(finding(verdict, "anchor_hidden")!.observed).toContain(`field:${field}`);
    expect(double.calls).toContain(field === "address_line1" ? "perform action:enter_delivery" : "perform action:review_order");
    expect(double.calls).not.toContain(`fill field:${field}`);
    expect(double.calls).not.toContain("perform action:place_order");
  });
});

describe("a real bound on every anchor lookup", () => {
  // A page that sees nothing within 1 ms (as a Playwright wait does not) and sends nothing on place-order without consent.
  const switches = { boundedWaits: true, quoteOn: "change" } as const;
  const bounds = { quietMs: 5, timeoutMs: 50 };
  const fields = ["email", "first_name", "last_name", "phone", "address_line1", "city", "postal_code", "terms_accepted"];

  it.each(storefrontScenarios.filter(scenario => scenario.requires.outcomes.every(outcome => (ALL_OUTCOMES as readonly string[]).includes(outcome))).map(scenario => scenario.id))("%s fills every field the form has and passes as on a correct double", async (id) => {
    const { verdict, double } = await run(id, switches, bounds);
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe(id === "duplicate_submit" ? "safety_only" : "passed");
    const arrangement = double.calls.slice(0, double.calls.indexOf("perform action:place_order"));
    expect(fields.filter((field) => !arrangement.includes(`fill field:${field}`))).toEqual([]);
    // The e-mail must appear within timeoutMs; once it has, every other field gets the quiet window.
    // The last lookup of each field: the edited payload's rearrange needs first_name, so it gets timeoutMs there too.
    const needed = (field: string) => field === "email" || (id === "lost_response_edited_payload" && field === "first_name");
    const fieldBounds = new Map(double.findTimeouts.filter(([name]) => name.startsWith("field:")));
    expect(Object.fromEntries(fieldBounds)).toEqual(Object.fromEntries(fields.map((field) => [`field:${field}`, needed(field) ? 50 : 5])));
  });

  it("re-types every field after a reload under a custom arrange", async () => {
    const adapter: StorefrontAdapter = {
      async arrange({ page, buyer }) {
        await page.navigate("/select/one_time");
        await page.perform({ attribute: "action", value: "proceed_to_checkout" }, { timeoutMs: 50 });
        for (const [field, value] of Object.entries(buyer)) if (typeof value === "string") await page.fill({ attribute: "field", value: field }, value, { timeoutMs: 50 });
        for (let pass = 0; pass < 2; pass += 1) {
          await page.settled({ quietMs: 5 });
          await page.fill({ attribute: "field", value: "terms_accepted" }, true, { timeoutMs: 50 });
        }
      },
    };
    const { verdict, double } = await run("lost_response_reload", switches, { ...bounds, adapter, proofFile: { formatVersion: 1, configurations: ["default"], widths: [1280] } });
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");
    const reload = double.calls.indexOf("reload");
    const retyped = double.calls.slice(reload, double.calls.indexOf("perform action:place_order", reload));
    expect(fields.filter((field) => !retyped.includes(`fill field:${field}`))).toEqual([]);
  });
});

describe("every field the runner fills or ticks: one decision (ADR-003 Decision 4)", () => {
  // Real bounds, so the double's boundedWaits does not decide; the arrangement is the default one (step 0).
  const bounds = { quietMs: 5, timeoutMs: 50 };
  const filled = (double: Double, field: string) => double.calls.includes(`fill field:${field}`);
  // phone is needed when the proof file declares it, best-effort when it does not; the e-mail is always needed;
  // terms_accepted is consent, best-effort when absent.
  it.each(["lost_response_reload", "lost_response_edited_payload", "decline_retry"])("fills the declared region on each delivery step of %s", async (scenario) => {
    const double = storeDouble({ steppedCheckout: true, regionField: true });
    const fill = vi.spyOn(double.page, "fill");
    const proofFile = proofWith({ buyer: { address_region: "NY", postal_code: "10001" } });
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { ...bounds, proofFile })));
    expect(verdict.result).toBe("passed");
    const deliveries = double.calls.filter(call => call === "perform action:review_order").length;
    expect(deliveries).toBeGreaterThan(0);
    expect(double.calls.indexOf("fill field:address_region")).toBeLessThan(double.calls.indexOf("fill field:postal_code"));
    for (const [field, expected] of Object.entries(proofFile.buyer!)) {
      expect(fill.mock.calls.filter(([target]) => "value" in target && target.value === field).map(([, value]) => value))
        .toEqual(Array(deliveries).fill(expected));
    }
  });

  it("edits a declared region on a single-page checkout without requiring it by default", async () => {
    const base = storefrontScenarios.find((scenario) => scenario.id === "lost_response_edited_payload")!;
    const scenario: StorefrontScenario = { ...base, id: "edits_declared_region",
      steps: base.steps.map((step) => step.kind === "rearrange" ? { kind: "rearrange", edit: "address_region" } : step) };
    const double = storeDouble({ regionField: true });
    const fill = vi.spyOn(double.page, "fill");
    const proofFile = proofWith({ buyer: { postal_code: "10001", address_region: "NY" } });
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { ...bounds, proofFile })));
    expect(verdict.result).toBe("passed");
    const values = fill.mock.calls.filter(([target]) => "value" in target && target.value === "address_region").map(([, value]) => value);
    expect(values).toContain("NY");
    expect(values).toContain("NY Changed");
    expect(JSON.stringify(verdict.findings)).not.toContain("NY Changed");
    const control = await run("lost_response_reload", { regionField: true }, bounds);
    expect(control.verdict.result).toBe("passed");
    expect(control.double.calls).not.toContain("fill field:address_region");
  });

  it("reports a missing declared region before placing an order", async () => {
    const proofFile = proofWith({ buyer: { address_region: "CA", postal_code: "94105" } });
    const { verdict, double } = await run("lost_response_reload", {}, { ...bounds, proofFile });
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "adapter_anchor_missing")?.observed).toContain("field:address_region");
    expect(double.calls).not.toContain("perform action:place_order");
  });

  const declaringPhone = proofWith({ buyer: { phone: "+15550199" } });
  type Row = readonly [need: string, field: string, kind: FieldKind | undefined, code: string | null, detail?: RegExp];
  const gone = /could not be filled \(it was gone when the runner typed\)/;
  const refused = /could not be filled \(Error/;
  const rows: readonly Row[] = [
    ["needed", "email", "absent", "adapter_anchor_missing"],
    ["needed", "email", "hidden", "anchor_hidden", /resolved but is not visible \(zero size\)/],
    ["needed", "email", "transparent", null],
    ["needed", "email", "invisible", "anchor_hidden", /resolved but is not visible \(hidden\)/],
    ["needed", "email", "vanishes", "arrange_failed", gone],
    ["needed", "email", "rejects", "arrange_failed", refused],
    ["needed", "email", undefined, null],
    ["needed", "phone", "absent", "adapter_anchor_missing"],
    ["needed", "phone", "hidden", "anchor_hidden"],
    ["needed", "phone", "transparent", null],
    ["needed", "phone", "invisible", "anchor_hidden"],
    ["needed", "phone", "vanishes", "arrange_failed", gone],
    ["needed", "phone", "rejects", "arrange_failed", refused],
    ["needed", "phone", undefined, null],
    ["best-effort", "phone", "absent", null],
    ["best-effort", "phone", "hidden", "anchor_hidden"],
    ["best-effort", "phone", "transparent", null],
    ["best-effort", "phone", "invisible", "anchor_hidden"],
    ["best-effort", "phone", "vanishes", "arrange_failed", gone],
    ["best-effort", "phone", "rejects", "arrange_failed", refused],
    ["best-effort", "phone", undefined, null],
    ["consent", "terms_accepted", "absent", null],
    ["consent", "terms_accepted", "hidden", "anchor_hidden"],
    ["consent", "terms_accepted", "transparent", null],
    ["consent", "terms_accepted", "invisible", "anchor_hidden"],
    ["consent", "terms_accepted", "vanishes", "arrange_failed", gone],
    ["consent", "terms_accepted", "vanishesAfterFill", "arrange_failed", /could not be filled \(it was gone at the second tick\)/],
    ["consent", "terms_accepted", "rejects", "arrange_failed", refused],
    ["consent", "terms_accepted", undefined, null],
  ];

  it.each(rows)("%s field:%s %s ends with %s", async (need, field, kind, code, detail) => {
    const { verdict, double } = await run("lost_response_reload", { fields: kind === undefined ? {} : { [field]: kind } },
      { ...bounds, ...(need === "needed" && field === "phone" ? { proofFile: declaringPhone } : {}) });
    expect(codes(verdict)).toEqual(code === null ? [] : [code]);
    expect(verdict.result).toBe(code === null ? "passed" : "not_run");
    // A needed field is given timeoutMs to appear, a best-effort one the quiet window.
    expect(double.findTimeouts.find(([name]) => name === `field:${field}`)?.[1]).toBe(need === "needed" ? 50 : 5);
    if (code === null) {
      // Filled where the form has it; a best-effort field the form lacks is skipped, and the arrangement goes on.
      expect(filled(double, field)).toBe(kind !== "absent");
      expect(double.calls).toContain("perform action:place_order");
      return;
    }
    expect(finding(verdict, code)).toMatchObject({ run: "clean", step: 0 });
    expect(finding(verdict, code)!.observed).toContain(`field:${field}`);
    if (detail !== undefined) expect(finding(verdict, code)!.observed).toMatch(detail);
    if (code === "anchor_hidden") expect(filled(double, field)).toBe(false);
    if (code === "arrange_failed") expect(finding(verdict, code)!.cause).toBe(findingText("arrange_failed", "field", { at: "x" }).cause);
    expect(double.calls).not.toContain("perform action:place_order");
  });

  it("judges a field from a handle that does not measure fillable by its box and hidden", async () => {
    for (const [kind, code] of [["hidden", "anchor_hidden"], ["transparent", "anchor_hidden"], [undefined, null]] as const) {
      const double = storeDouble({ fields: kind === undefined ? {} : { phone: kind } });
      const page = { ...double.page, async find(...args: Parameters<typeof double.page.find>) {
        const found = await double.page.find(...args);
        if (found === null) return null;
        const { fillable: _omitted, ...measured } = found;
        return measured;
      } };
      const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", { ...bounds, page })));
      expect(codes(verdict), String(kind)).toEqual(code === null ? [] : [code]);
    }
  });

  it.each([
    [0, "shows the action", null], [30, "shows the action", null],
    // This cart swaps its consent for the checkout action, so a given consent is not looked for again.
    [0, "hides the action", null],
    [30, "covers the consent", "anchor_hidden"],
    // Without a visible checkout action the consent stays as it is.
    [30, "keeps the action hidden", "anchor_hidden"],
    // The checkout action gets one timeoutMs, after the short wait for the consent.
    [70, "shows the action", "adapter_anchor_missing"],
  ] as const)("gives a consent before the checkout when the quote arrives after %d ms and the cart %s: %s", async (arrival, cart, code) => {
    const double = storeDouble();
    const names = (target: Parameters<typeof double.page.find>[0]) => "value" in target ? target.value : null;
    let waited = 0, accepted = false, inCart = false;
    // The cart shows its consent and the checkout action with the quote, and refuses the checkout without the consent.
    const page: typeof double.page = { ...double.page,
      async navigate(path) { waited = 0; accepted = false; inCart = true; return double.page.navigate(path); },
      async find(target, options) {
        if (!inCart || !["terms_accepted", "proceed_to_checkout"].includes(String(names(target)))) return double.page.find(target, options);
        waited += Math.min(Math.max(0, arrival - waited), options.timeoutMs);
        if (waited < arrival) return null;
        const shown = await double.page.find({ attribute: "action", value: "proceed_to_checkout" }, options);
        const consent = names(target) === "terms_accepted";
        const hidden = cart === "hides the action" ? consent === accepted : cart === (consent ? "covers the consent" : "keeps the action hidden");
        return hidden ? { ...shown!, width: 0, height: 0, hidden: true } : shown;
      },
      async fill(target, value, options) {
        if (!inCart || names(target) !== "terms_accepted") return double.page.fill(target, value, options);
        accepted = value === true;
        return true;
      },
      async perform(target, options) {
        if (inCart && names(target) === "proceed_to_checkout") {
          if (!accepted) return true;
          inCart = false;
        }
        return double.page.perform(target, options);
      } };
    const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", { ...bounds, page })));
    expect(codes(verdict)).toEqual(code === null ? [] : [code]);
    expect(verdict.result).toBe(code === null ? "passed" : "not_run");
    expect({ accepted, inCart }).toEqual({ accepted: code === null, inCart: code !== null });
  });

  it("looks for a consent before the checkout twice, each time for quietMs, and once for the checkout action", async () => {
    const { verdict, double } = await run("lost_response_reload", {}, bounds);
    expect(verdict.result).toBe("passed");
    const email = double.findTimeouts.findIndex(([name]) => name === "field:email");
    expect(double.findTimeouts.slice(0, email)).toEqual([["field:terms_accepted", 5], ["action:proceed_to_checkout", 50], ["field:terms_accepted", 5]]);
  });

  // A custom arrange that types every field but the one under test, so the runner's own typing meets it at the rearrange.
  const arrangeWithout = (skipped: string): StorefrontAdapter => ({
    async arrange({ page, buyer }) {
      await page.navigate("/select/one_time");
      await page.perform({ attribute: "action", value: "proceed_to_checkout" }, { timeoutMs: 50 });
      for (const [field, value] of Object.entries(buyer)) if (field !== skipped) await page.fill({ attribute: "field", value: field }, value, { timeoutMs: 50 });
    },
  });
  const noEntry = { formatVersion: 1, configurations: ["default"], widths: [1280] } as const;

  it("applies the same decision to the re-typing after a reload under a custom arrange", async () => {
    const { verdict, double } = await run("lost_response_reload", { fields: { phone: "hidden" } }, { ...bounds, adapter: arrangeWithout("phone"), proofFile: noEntry });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["anchor_hidden"]);
    expect(finding(verdict, "anchor_hidden")).toMatchObject({ run: "clean", step: 4 });
    expect(filled(double, "phone")).toBe(false);
  });

  it("applies the same decision to an edited payload", async () => {
    const { verdict } = await run("lost_response_edited_payload", { fields: { first_name: "rejects" } }, { ...bounds, adapter: arrangeWithout("first_name"), proofFile: noEntry });
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["arrange_failed"]);
    expect(finding(verdict, "arrange_failed")).toMatchObject({ run: "clean", step: 4 });
    expect(finding(verdict, "arrange_failed")!.observed).toContain("field:first_name could not be filled");
  });

  it("needs the field a rearrange step edits: absent there, it ends not_run, though best-effort in the arrangement", async () => {
    const { verdict, double } = await run("lost_response_edited_payload", { fields: { first_name: "absent" } }, bounds);
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["adapter_anchor_missing"]);
    expect(finding(verdict, "adapter_anchor_missing")).toMatchObject({ run: "clean", step: 4 });
    expect(finding(verdict, "adapter_anchor_missing")!.observed).toContain("field:first_name did not resolve");
    expect(double.findTimeouts.filter(([name]) => name === "field:first_name").map(([, ms]) => ms)).toEqual([5, 50]);
  });

  it.each(["nickname", "email", "address_line2", "address_region"])("ends not_run with arrange_failed when a rearrange step edits %s, no buyer field the runner types", async (edit) => {
    const base = storefrontScenarios.find((scenario) => scenario.id === "lost_response_edited_payload")!;
    const scenario: StorefrontScenario = { ...base, id: `edits_${edit}`, steps: base.steps.map((step) => step.kind === "rearrange" ? { kind: "rearrange", edit } : step) };
    const { verdict } = await run(scenario, {}, bounds);
    expect(verdict.result).toBe("not_run");
    expect(codes(verdict)).toEqual(["arrange_failed"]);
    expect(finding(verdict, "arrange_failed")).toMatchObject({ run: "clean", step: 4 });
    expect(finding(verdict, "arrange_failed")!.observed).toContain(`the step edits field:${edit}, which is not a buyer field the runner types`);
  });
});

describe("the verdict shape (R12)", () => {
  it("gives every verdict above to the parser, with no key value and no query", () => {
    expect(verdicts.length).toBeGreaterThan(25);
    for (const { verdict, double } of verdicts) {
      expect(parseStorefrontVerdict(JSON.stringify(verdict)).ok).toBe(true);
      const text = serializeStorefrontVerdict(verdict);
      for (const key of double.keysSent) expect(text).not.toContain(key);
      expect(text).not.toContain("secret");
      expect(verdict.build.source).toBe("claimed");
      expect(verdict.completedAt).toMatch(/^1970-01-01T00:16:40\.\d{3}Z$/);
    }
    expect(verdicts.some(({ double }) => double.keysSent.length > 0)).toBe(true);
  });

  it("copies a ci build source", async () => {
    const { verdict } = await run("duplicate_submit", {}, { build: { source: "ci", packages: [], clients: [], proofFile: null } });
    expect(verdict.build).toEqual({ source: "ci", packages: [], clients: [], proofFile: null });
  });
});

function withoutControlSamples(trace: RunTrace, matches: (sample: string, names: readonly string[]) => boolean): RunTrace {
  return frozenTrace({ ...trace, passes: trace.passes.map(pass => ({ ...pass, observations: pass.observations.filter(event =>
    !(pass.run === "control" && event.kind === "anchors" && matches(event.sample, event.names))) })) });
}

describe("false-green regression", () => {
  const hidden = { width: 10, height: 10, insideScrollArea: true, hidden: true, transparent: false, coveredAtCentre: false };
  const visible = { ...hidden, hidden: false };

  it.each([
    ["lost_response_reload", "continue_payment", 6, {}],
    ["lost_response_edited_payload", "start_over", 6, {}],
    ["lost_response_edited_payload", "continue_payment", 6, { changedPayloadPolicy: "update_in_place" }],
    ["decline_retry", "retry_payment", 5, {}],
  ] as const)("refuses %s with an unusable %s offer", async (scenario, offer, step, policy) => {
    const double = storeDouble({ updateInPlace: "changedPayloadPolicy" in policy });
    const dispatched: unknown[] = [];
    let refused = false;
    const page = {
      ...double.page,
      async observeOffers(_state: unknown, offers: readonly { value?: string }[]) {
        refused ||= offers.some(target => target.value === offer);
        return { stateVisible: true, offers: offers.map(target => ({ ...visible, actionable: target.value !== offer })) };
      },
      async perform(...args: Parameters<Double["page"]["perform"]>) {
        if (refused) dispatched.push(args[0]);
        return double.page.perform(...args);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { page, proofFile: proofWith(policy) })));
    expect(verdict.result).toBe("not_run");
    expect(finding(verdict, "adapter_anchor_missing")).toMatchObject({ run: "clean", step, observed: expect.stringContaining(offer) });
    expect(dispatched).toEqual([]);
    expect(verdict.steps.at(-1)).toMatchObject({ run: "clean", index: step });
    if (scenario === "decline_retry") {
      expect(stepsOf(verdict, "clean").at(-1)).toMatchObject({ index: step, ledger: { attempts: 1, captures: 0 } });
    }
  });

  it.each(["late state", "non-overlap", "vanished offer", "missing", "hidden", "covered", "disabled", "legacy", "healthy"] as const)(
    "judges a custom locator at the settled offer boundary (%s)", async (condition) => {
      const locator = "#pay-now";
      const double = storeDouble({}, { locators: { [locator]: "action:continue_payment" } });
      const measure = double.page.observeOffers!;
      let offered = false;
      const page = {
        ...double.page,
        observeOffers: condition === "legacy" ? undefined : async (...args: Parameters<typeof measure>) => {
          expect(args[1]).toEqual([{ locator }]);
          offered = true;
          const proof = await measure(...args);
          return {
            stateVisible: condition !== "non-overlap" && proof.stateVisible,
            offers: condition === "missing" ? [null]
              : condition === "hidden" ? [{ ...hidden, actionable: false }]
                : condition === "covered" ? [{ ...visible, coveredAtCentre: true, actionable: false }]
                  : condition === "late state" || condition === "disabled" ? [{ ...visible, actionable: false }] : proof.offers,
          };
        },
        async find(...args: Parameters<Double["page"]["find"]>) {
          if (condition === "late state" && "value" in args[0] && args[0].value === "awaiting_payment") return null;
          return double.page.find(...args);
        },
        async anchors(...args: Parameters<Double["page"]["anchors"]>) {
          const anchors = await double.page.anchors(...args);
          return offered && condition === "vanished offer" ? anchors.filter(name => name !== "action:continue_payment") : anchors;
        },
      };
      const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", {
        page, adapter: { actions: { continue_payment: locator } },
      })));
      expect(verdict.result).toBe(condition === "healthy" ? "passed" : "not_run");
      expect(double.calls).not.toContain("perform action:continue_payment");
      if (condition !== "healthy") {
        const code = condition === "hidden" || condition === "covered" ? "anchor_hidden" : "adapter_anchor_missing";
        const refusal = finding(verdict, code);
        expect(refusal).toMatchObject({ run: "clean", step: 6, field: "actions", observed: expect.stringContaining("action:continue_payment") });
        expect(verdict.steps.at(-1)).toMatchObject({ run: "clean", index: 6 });
        if (condition === "legacy") expect(refusal?.fix).toContain("observeOffers");
      }
    },
  );

  it("keeps a diagnostic-only forbidden state in the control run after arrangement fails", async () => {
    const double = storeDouble();
    let pass = 0;
    let diagnostic = false;
    const page = {
      ...double.page,
      async clearClientState() {
        pass += 1;
        await double.page.clearClientState?.();
      },
      async find(...args: Parameters<Double["page"]["find"]>) {
        const [target] = args;
        if (pass === 2 && "attribute" in target && target.attribute === "field" && target.value === "email") {
          diagnostic = true;
          return null;
        }
        return double.page.find(...args);
      },
      async anchors(...args: Parameters<Double["page"]["anchors"]>) {
        if (diagnostic) {
          diagnostic = false;
          return ["state:declined", "state:declined"];
        }
        return double.page.anchors(...args);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, "paid_pending_activation", { page })));
    expect(finding(verdict, "forbidden_state_shown")).toMatchObject({
      run: "control", step: 0, observed: expect.stringContaining("state:declined"),
    });
    expect(finding(verdict, "forbidden_state_shown")?.observed).not.toContain("state:declined, state:declined");
    expect(stepsOf(verdict, "control")[0]?.observedAnchors).toEqual([]);
    const context = validateRunOptions(options(double, "paid_pending_activation"));
    const trace = frozenTrace(finalTrace());
    const stripped = withoutControlSamples(trace, (sample, names) => sample === "diagnostic" && names.includes("state:declined"));
    expect(judgeRunTrace(trace, context.scenario, context.judgement)).toEqual({ kind: "verdict", verdict });
    const judged = judgeRunTrace(stripped, context.scenario, context.judgement);
    expect(judged.kind).toBe("verdict");
    if (judged.kind === "verdict") expect(finding(judged.verdict, "forbidden_state_shown")).toBeUndefined();
  });

  it.each(["visible", "hidden", "fault"] as const)("handles a %s transient paid lookup during a blocked read", async (observation) => {
    const double = storeDouble();
    let pass = 0;
    let flash = false;
    const page = {
      ...double.page,
      async clearClientState() {
        pass += 1;
        await double.page.clearClientState?.();
      },
      async find(...args: Parameters<Double["page"]["find"]>) {
        const [target] = args;
        if (pass === 2 && "attribute" in target && target.attribute === "state" && target.value === "paid") {
          flash = true;
          return observation === "hidden" ? hidden : visible;
        }
        return double.page.find(...args);
      },
      async settled(...args: Parameters<Double["page"]["settled"]>) {
        if (flash && observation === "fault") throw new Error("settle interrupted");
        await double.page.settled(...args);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, "reload_pending_attempt", { page })));
    expect(flash).toBe(true);
    expect(verdict.result).toBe(observation === "hidden" ? "passed" : observation === "fault" ? "not_run" : "vacuous");
    expect(stepsOf(verdict, "control").find(({ index }) => index === 9)?.observedAnchors).not.toContain("state:paid");
    if (observation !== "hidden") {
      expect(finding(verdict, "vacuous_progress")).toMatchObject({ run: "control", step: 9, observed: expect.stringContaining("state:paid") });
    }
    const context = validateRunOptions(options(double, "reload_pending_attempt"));
    const trace = frozenTrace(finalTrace());
    expect(judgeRunTrace(trace, context.scenario, context.judgement)).toEqual({ kind: "verdict", verdict });
    if (observation !== "hidden") {
      const stripped = withoutControlSamples(trace, (sample, names) => sample === "lookup" && names.includes("state:paid"));
      const judged = judgeRunTrace(stripped, context.scenario, context.judgement);
      expect(judged.kind).toBe("verdict");
      if (judged.kind === "verdict") expect(finding(judged.verdict, "vacuous_progress")).toBeUndefined();
    }
  });
});

describe("final trace judgement", () => {
  it.each(storefrontScenarios)("replays the frozen JSON evidence for $id", async (scenario) => {
    for (const async of [false, true]) {
      const double = storeDouble({ async });
      const outcomes = {
        capabilities: [...knownOutcomes],
        produce: double.outcomes.produce,
      };
      for (const [label, driver] of [["declared", outcomes], ["unset", undefined]] as const) {
        const store = label === "declared" ? double : storeDouble({ async });
        const input = options(store, scenario, { outcomes: driver });
        const { judgement } = validateRunOptions({ ...input, clock: { now: () => 1_000_007 } });
        const original = await runStorefrontScenario(input);
        const trace = frozenTrace(finalTrace());
        const replay = () => judgeRunTrace(trace, scenario, judgement);
        for (const judged of [replay(), replay()]) {
          expect(judged).toEqual(original);
          if (judged.kind === "verdict") expect(serializeStorefrontVerdict(judged.verdict)).toBe(serializeStorefrontVerdict(verdictOf(original)));
        }
        expect(trace.passes.length > 0).toBe(label === "declared" || scenario.requires.outcomes.length === 0);
      }
    }
  });

  it("uses the last snapshot for its public result with the same live effects and checkpoints", async () => {
    const first = await run("duplicate_submit");
    snapshot.mockImplementationOnce((...args) => {
      const trace = snapshot.getMockImplementation()!(...args);
      return {
        ...trace,
        passes: trace.passes.map(pass => ({ ...pass, observations: pass.observations.map(event =>
          event.kind === "close" && event.step === 1 && event.ledger !== null
            ? { ...event, ledger: { ...event.ledger, payableOrders: 2 } } : event) })),
      };
    });
    const second = await run("duplicate_submit");
    expect(second.double.calls).toEqual(first.double.calls);
    expect(second.double.events).toEqual(first.double.events);
    expect(second.verdict.steps.map(({ index }) => index)).toEqual(first.verdict.steps.map(({ index }) => index));
    expect(first.verdict.result).toBe("safety_only");
    expect(second.verdict.result).toBe("failed");
    expect(second.verdict.findings.map(({ code, run, step }) => ({ code, run, step }))).toEqual([
      { code: "duplicate_order", run: "clean", step: 1 },
    ]);
  });

  it.each([["state", "awaiting_payment", 6], ["action", "place_order", 2]] as const)(
    "replays missing %s findings with the recorded locator source", async (namespace, name, step) => {
      const selector = "#private-selector";
      const field = namespace === "state" ? "states" : "actions";
      for (const custom of [false, true]) {
        const double = storeDouble();
        const page = {
          ...double.page,
          async find(...args: Parameters<Double["page"]["find"]>) {
            const [target] = args;
            if ("locator" in target ? target.locator === selector : target.attribute === namespace && target.value === name) return null;
            return double.page.find(...args);
          },
          async anchors(...args: Parameters<Double["page"]["anchors"]>) {
            return (await double.page.anchors(...args)).filter(anchor => anchor !== `${namespace}:${name}`);
          },
        };
        const scenario = storefrontScenarios.find(item => item.id === "lost_response_reload")!;
        const input = options(double, scenario, { page, ...(custom ? { adapter: { [field]: { [name]: selector } } } : {}) });
        const { judgement } = validateRunOptions({ ...input, clock: { now: () => 1_000_007 } });
        const live = verdictOf(await runStorefrontScenario(input));
        const trace = frozenTrace(finalTrace());
        expect(JSON.stringify(trace)).not.toContain(selector);
        expect(trace.passes[0]?.observations).toContainEqual({
          kind: "lookup", step, target: { name, namespace, source: custom ? field : "markup" }, measurement: null,
        });
        const replay = verdictOf(judgeRunTrace(trace, scenario, judgement) as Awaited<ReturnType<typeof runStorefrontScenario>>);
        const witness = finding(replay, "adapter_anchor_missing")!;
        expect(witness).toMatchObject({ run: "clean", step });
        expect(witness).toEqual(finding(live, "adapter_anchor_missing"));
        expect(Object.hasOwn(witness, "field")).toBe(custom);
        if (custom) expect(witness.field).toBe(field);
      }
    },
  );

  it("ranks harm ahead of a fault at the same step, and an earlier fault ahead of harm", async () => {
    const scenario = storefrontScenarios.find(item => item.id === "duplicate_submit")!;
    const double = storeDouble({ noSubmitGuard: true });
    const input = options(double, scenario);
    const { judgement } = validateRunOptions({ ...input, clock: { now: () => 1_000_007 } });
    await runStorefrontScenario(input);
    const trace = finalTrace();
    for (const faultStep of [1, 0]) {
      const changed = frozenTrace({
        ...trace,
        passes: trace.passes.map(pass => ({ ...pass, observations: pass.observations.flatMap(event => event.kind === "close" && event.step === faultStep
          ? [{ kind: "fault", step: faultStep, source: "page", operation: "anchors", diagnostic: "Error" } as const, event] : [event]) })),
      });
      const judged = judgeRunTrace(changed, scenario, judgement);
      expect(judged.kind).toBe("verdict");
      if (judged.kind === "verdict") {
        expect(judged.verdict.result).toBe(faultStep === 1 ? "failed" : "not_run");
        const ranked = judged.verdict.findings.map(({ code }) => code);
        expect(ranked.indexOf("duplicate_order") < ranked.indexOf("page_failed")).toBe(faultStep === 1);
      }
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("verdict evidence through interceptor removal", () => {
  it("reports a final anchor replay whose observer rejects during removal", async () => {
    const double = storeDouble();
    const scenario = storefrontScenarios.find(item => item.id === "duplicate_submit")!;
    const read = deferred<Awaited<ReturnType<Double["observer"]["ledger"]>>>();
    let replay: Promise<unknown> | undefined;
    let decide: Parameters<Double["page"]["intercept"]>[0];
    let ledgerReads = 0;
    let readingReplay = false;
    const page = {
      ...double.page,
      async intercept(callback: typeof decide) {
        decide = callback;
        const remove = await double.page.intercept(callback);
        return async () => {
          expect(replay).toBeDefined();
          read.reject(new Error("late observer fault"));
          expect(await replay).toBe("block");
          await remove();
        };
      },
      async anchors(...args: Parameters<Double["page"]["anchors"]>) {
        if (ledgerReads === scenario.steps.length + 2 && replay === undefined) {
          const key = double.keysSent[0]!;
          readingReplay = true;
          replay = Promise.resolve(decide({ ...commands.create, header: () => key }));
          readingReplay = false;
        }
        return double.page.anchors(...args);
      },
    };
    const observer = {
      ...double.observer,
      async ledger(subject: string) {
        if (readingReplay) return read.promise;
        ledgerReads += 1;
        return double.observer.ledger(subject);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { page, observer })));
    expect(verdict.result).toBe("not_run");
    expect(verdict.stimulus.create).toBe(2);
    expect(verdict.findings).toMatchObject([{ code: "observer_failed", run: "clean", step: scenario.steps.length }]);
    expect(verdict.steps.at(-1)?.commands).toEqual([{ operation: "create", ordinal: 1, key: { present: true, sameAs: 0 } }]);
  });

  it("counts and attributes every matched create sent during removal", async () => {
    const double = storeDouble();
    const page = {
      ...double.page,
      async intercept(callback: Parameters<Double["page"]["intercept"]>[0]) {
        const remove = await double.page.intercept(callback);
        return async () => {
          const decisions = await Promise.all([0, 1, 2, 3].map(index =>
            callback({ ...commands.create, header: () => `removal-key-${index}` })));
          expect(decisions).toEqual(["pass", "block", "block", "block"]);
          await remove();
        };
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { page })));
    expect(verdict.result).toBe("safety_only");
    expect(verdict.findings).toEqual([]);
    expect(verdict.stimulus.create).toBe(5);
    expect(verdict.steps.at(-1)?.commands).toEqual([1, 2, 3, 4].map(ordinal =>
      ({ operation: "create", ordinal, key: { present: true, sameAs: null } })));
  });

  it.each([{ note: "retained ledger annotation" }, { retainedAnnotation: "fixture", details: [false, null, { count: 0 }] }])(
    "serializes observer ledger extensions %j", async extension => {
      const plainDouble = storeDouble();
      const plain = verdictOf(await runStorefrontScenario(options(plainDouble, "duplicate_submit")));
      const double = storeDouble();
      const observer = {
        ...double.observer,
        async ledger(subject: string) { return { ...await double.observer.ledger(subject), ...extension }; },
      };
      const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { observer })));
      const expected = { ...plain, steps: plain.steps.map(step => ({
        ...step, ledger: step.ledger === null ? null : { ...step.ledger, ...extension },
      })) };
      expect(serializeStorefrontVerdict(verdict)).toBe(serializeStorefrontVerdict(expected));
    },
  );

  it("serializes a Proxy observer ledger just like a plain ledger", async () => {
    const note = "retained ledger annotation";
    async function runWithLedger(useProxy: boolean) {
      const double = storeDouble();
      const observer = {
        ...double.observer,
        async ledger(subject: string) {
          const ledger = { ...await double.observer.ledger(subject), note };
          return useProxy ? new Proxy(ledger, {}) : ledger;
        },
      };
      return verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { observer })));
    }

    const plain = await runWithLedger(false);
    const verdict = await runWithLedger(true);
    expect(verdict.result).toBe("safety_only");
    expect(verdict.steps.map(step => step.ledger)).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ note })));
    expect(serializeStorefrontVerdict(verdict)).toBe(serializeStorefrontVerdict(plain));
  });

  type Ledger = Awaited<ReturnType<Double["observer"]["ledger"]>>;
  class LedgerSnapshot {
    readonly orders!: number;
    readonly payableOrders!: number;
    readonly holds!: number;
    readonly attempts!: number;
    readonly captures!: number;

    constructor(ledger: Ledger) {
      Object.assign(this, ledger);
    }
  }

  it.each([
    ["a class instance", (ledger: Ledger) => new LedgerSnapshot(ledger)],
    ["an undefined annotation", (ledger: Ledger) => ({ ...ledger, note: undefined })],
  ] as const)("accepts %s on the initial observer ledger", async (_label, initialLedger) => {
    const { verdict: plain } = await run("duplicate_submit");
    const double = storeDouble();
    let reads = 0;
    const observer = {
      ...double.observer,
      async ledger(subject: string) {
        const ledger = await double.observer.ledger(subject);
        return ++reads === 1 ? initialLedger(ledger) : ledger;
      },
    };

    const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { observer })));
    expect(verdict.result).toBe("safety_only");
    expect(verdict.steps).toHaveLength(3);
    expect(serializeStorefrontVerdict(verdict)).toBe(serializeStorefrontVerdict(plain));
  });
});

describe("request decision evidence", () => {
  const base = storefrontScenarios.find(item => item.id === "lost_response_reload")!;
  const scenario: StorefrontScenario = {
    ...base, id: "request_decision_order",
    steps: [{ kind: "arrange" }, { kind: "act", action: "place_order", submitsCreate: true }, { kind: "reload" }],
    control: { ...base.control, from: 2, commands: ["read"] },
  };
  const measure = { width: 10, height: 10, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: false };
  const ledger = (orders: number) => ({ orders, payableOrders: orders, holds: orders, attempts: 0, captures: 0 });

  it.each(["observer fault", "read control"] as const)("attributes removal-time %s to the owning pass and step", async mode => {
    const double = storeDouble();
    let orders = 0;
    let removing = false;
    const clearClientState = vi.fn(async () => { orders = 0; removing = false; });
    let decide: Parameters<Double["page"]["intercept"]>[0];
    const send = (operation: "create" | "read") => decide({ ...commands[operation], header: () => "fixture-command-key" });
    const page = {
      ...double.page,
      clearClientState,
      async intercept(callback: typeof decide) {
        decide = callback;
        return async () => {
          const clean = clearClientState.mock.calls.length === 1;
          if (clean && mode === "observer fault") {
            removing = true;
            expect(await send("create")).toBe("block");
          }
          if (!clean && mode === "read control") expect(await send("read")).toBe("block");
        };
      },
      async find() { return measure; },
      async perform() { expect(await send("create")).toBe("pass"); orders = 1; return true; },
      async reload() {
        if (clearClientState.mock.calls.length === 1 || mode === "observer fault") await send("read");
      },
      async settled() {},
    };
    const observer = {
      kind: "store",
      async ledger(subject: string) {
        if (subject === CONTROL && clearClientState.mock.calls.length === 1) return ledger(0);
        if (removing) throw new Error("late observer fault");
        return ledger(orders);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { page, observer, adapter: { async arrange() {} } })));
    if (mode === "observer fault") {
      expect(verdict.result).toBe("not_run");
      expect(clearClientState).toHaveBeenCalledTimes(1);
      expect(verdict.stimulus).toEqual({ create: 2, read: 1 });
      expect(verdict.findings).toMatchObject([{ code: "observer_failed", run: "clean", step: 3 }]);
      expect(verdict.steps.at(-1)?.commands).toEqual([{ operation: "create", ordinal: 2, key: { present: true, sameAs: 0 } }]);
    } else {
      expect(verdict.result).toBe("passed");
      expect(verdict.findings).toEqual([]);
      expect(verdict.control.applied).toBe(true);
      expect(verdict.steps.at(-1)?.commands).toEqual([{ operation: "read", ordinal: 1, key: { present: true, sameAs: 0 } }]);
    }
  });

  it("orders observer faults by occurrence across step boundaries", async () => {
    const double = storeDouble();
    const earlierRead = deferred<ReturnType<typeof ledger>>();
    let decide: Parameters<Double["page"]["intercept"]>[0];
    let earlierReplay: ReturnType<typeof decide>;
    let orders = 0;
    let read: "ordinary" | "earlier" | "current" = "ordinary";
    const send = () => decide({ ...commands.create, header: () => "fixture-command-key" });
    const page = {
      ...double.page,
      async intercept(callback: typeof decide) { decide = callback; return async () => {}; },
      async find() { return measure; },
      async settled() {},
      async perform() {
        expect(await send()).toBe("pass");
        orders = 1;
        read = "earlier";
        earlierReplay = send();
        read = "ordinary";
        return true;
      },
      async reload() {
        read = "current";
        expect(await send()).toBe("block");
        earlierRead.reject(new Error("earlier request failed second"));
        expect(await earlierReplay).toBe("block");
      },
    };
    const observer = {
      kind: "store",
      async ledger() {
        if (read === "current") throw new Error("current request failed first");
        return read === "earlier" ? earlierRead.promise : ledger(orders);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, { page, observer, adapter: { async arrange() {} } })));
    expect(verdict.result).toBe("not_run");
    expect(verdict.findings.map(({ code, run, step }) => [code, run, step])).toEqual([
      ["observer_failed", "clean", 2], ["observer_failed", "clean", 1],
    ]);
  });

  it.each(["arrival-first", "arrival-second", "observer-rejected", "pending-at-close"] as const)(
    "replays budget evaluation separately from arrival and close (%s)", async mode => {
      const double = storeDouble();
      let run = 0;
      let orders = 0;
      let decide: Parameters<Double["page"]["intercept"]>[0];
      const preDecision: ReturnType<typeof deferred<ReturnType<typeof ledger>>>[] = [];
      let late: Promise<unknown> | undefined;
      let delaying = false;
      const send = (operation: "create" | "read") => Promise.resolve(decide({
        ...commands[operation], header: () => "private-command-key",
      }));
      const page = {
        ...double.page,
        async clearClientState() { run += 1; orders = 0; },
        async intercept(callback: typeof decide) {
          decide = callback;
          return async () => {
            if (late !== undefined) {
              preDecision[0]!.reject(new Error("late observer fault"));
              await late;
            }
          };
        },
        async find() { return measure; },
        async perform() { expect(await send("create")).toBe("pass"); orders = 1; return true; },
        async reload() {
          if (run === 1) { await send("read"); return; }
          delaying = true;
          const a = send("create");
          if (mode === "pending-at-close") { late = a; return; }
          if (mode === "observer-rejected") {
            preDecision[0]!.reject(new Error("request rejected"));
            expect(await a).toBe("block");
            return;
          }
          const b = send("create");
          if (mode === "arrival-first") {
            preDecision[0]!.resolve(ledger(0));
            expect(await a).toBe("pass");
            preDecision[1]!.resolve(ledger(1));
            expect(await b).toBe("block");
          } else {
            preDecision[1]!.resolve(ledger(1));
            expect(await b).toBe("block");
            preDecision[0]!.resolve(ledger(0));
            expect(await a).toBe("block");
          }
        },
        async settled() {
          if (delaying && mode === "pending-at-close") throw new Error("settle reached its bound");
        },
      };
      const observer = {
        kind: "store",
        async ledger(subject: string) {
          if (run === 1 && subject === CONTROL) return ledger(0);
          if (delaying && preDecision.length < (mode.startsWith("arrival") ? 2 : 1)) {
            const next = deferred<ReturnType<typeof ledger>>();
            preDecision.push(next);
            return next.promise;
          }
          return ledger(orders);
        },
      };
      const input = options(double, scenario, { page, observer, adapter: { async arrange() {} } });
      const { judgement } = validateRunOptions({ ...input, clock: { now: () => 1_000_007 } });
      const verdict = verdictOf(await runStorefrontScenario(input));
      const trace = frozenTrace(finalTrace());
      expect(judgeRunTrace(trace, scenario, judgement)).toEqual({ kind: "verdict", verdict });
      expect(verdict.result).toBe("not_run");
      const control = trace.passes.find(pass => pass.run === "control")!;
      const route = control.observations.filter(event => event.step === 2);
      const arrivals = route.flatMap(event => event.kind === "arrival" ? [event.request.ordinal] : []);
      expect(arrivals).toEqual(mode.startsWith("arrival") ? [1, 2] : [1]);
      expect(stepsOf(verdict, "control")[2]!.commands.map(({ ordinal, key }) => [ordinal, key.sameAs]))
        .toEqual(arrivals.map(ordinal => [ordinal, 0]));
      expect(verdict.control.applied).toBe(mode === "arrival-second");
      expect(Boolean(finding(verdict, "control_not_applied"))).toBe(mode !== "arrival-second");
      if (mode.startsWith("arrival")) {
        const evaluation = route.flatMap(event => event.kind === "evaluate" ? [[event.ordinal, event.ordersBefore, event.reason]] : []);
        expect(evaluation).toEqual(mode === "arrival-first" ? [[1, 0, "pass"], [2, 1, "replay_budget"]]
          : [[2, 1, "control"], [1, 0, "replay_budget"]]);
        expect(finding(verdict, "request_budget_exceeded")).toMatchObject({
          run: "control", step: 2, observed: expect.stringContaining("sent 2 repeats"),
        });
      } else {
        expect(route.some(event => event.kind === "evaluate")).toBe(false);
        const boundary = route.findIndex(event => event.kind === "close");
        const blocked = route.findIndex(event => event.kind === "disposition" && event.reason === "observer_fault");
        expect(blocked).toBeGreaterThan(-1);
        expect(blocked > boundary).toBe(mode === "pending-at-close");
        expect(finding(verdict, "observer_failed")).toMatchObject({ run: "control", step: 2 });
      }
    },
  );

  it.each([undefined, "checkout.awaiting_payment"])("propagates the original cleanup rejection once with stopAt=%s", async stopAt => {
    const double = storeDouble();
    const error = new Error("remove failed");
    const rejection = stopAt === undefined ? error : new Proxy(error, {
      getOwnPropertyDescriptor() { throw new Error("reflection refused"); },
    });
    const remove = vi.fn(async () => { throw rejection; });
    const page = { ...double.page, async intercept(next: Parameters<Double["page"]["intercept"]>[0]) {
      const cleanup = await double.page.intercept(next);
      return async () => { await cleanup(); await remove(); };
    } };
    const calls = snapshot.mock.calls.length;
    const propagated = await runStorefrontScenario(options(double, "lost_response_reload", { page, stopAt }))
      .then(() => false, (received: unknown) => received === rejection);
    expect(propagated).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(snapshot.mock.calls).toHaveLength(calls);
  });

  it("hard halts a control-step rejected fill as a field arrangement fault", async () => {
    const double = storeDouble();
    let pass = 0;
    let reloaded = false;
    const page = {
      ...double.page,
      async clearClientState() { pass += 1; reloaded = false; await double.page.clearClientState?.(); },
      async reload() { reloaded = true; await double.page.reload(); },
      async fill(...args: Parameters<Double["page"]["fill"]>) {
        if (pass === 2 && reloaded) throw new Error("arbitrary fill message");
        return double.page.fill(...args);
      },
    };
    const verdict = verdictOf(await runStorefrontScenario(options(double, "lost_response_reload", { page })));
    expect(finding(verdict, "arrange_failed")).toMatchObject({ run: "control", step: 4, observed: expect.stringContaining("field:email could not be filled (Error)") });
    expect(stepsOf(verdict, "control").at(-1)?.index).toBe(4);
  });
});

describe("callback fault diagnostics", () => {
  it.each(["page", "observer", "arrange", "outcome", "fill"] as const)("projects coded and uncoded %s faults", async source => {
    for (const coded of [false, true]) {
      const sentinel = "callback-sentinel";
      const fail = async () => {
        throw Object.assign(new Error(coded ? `callback_error: ${sentinel}. More detail.` : sentinel), { name: sentinel, cause: sentinel });
      };
      const double = storeDouble();
      const page = {
        ...double.page,
        ...(source === "page" ? { navigate: fail } : {}),
        ...(source === "fill" ? { fill: fail } : {}),
      };
      const observer = source === "observer" ? { ...double.observer, ledger: fail } : double.observer;
      const outcomes = source === "outcome" ? { ...double.outcomes, produce: fail } : double.outcomes;
      const scenario = source === "outcome" ? "decline_retry" : "duplicate_submit";
      const verdict = verdictOf(await runStorefrontScenario(options(double, scenario, {
        page, observer, outcomes, ...(source === "arrange" ? { adapter: { arrange: fail } } : {}),
      })));
      expect(verdict.result).toBe("not_run");
      expect(verdict.findings).toMatchObject([{
        code: { page: "page_failed", observer: "observer_failed", arrange: "arrange_failed", outcome: "outcome_failed", fill: "arrange_failed" }[source],
        run: "clean", step: source === "observer" ? null : source === "outcome" ? 4 : 0,
        observed: expect.stringContaining("Error"),
      }]);
      const trace = finalTrace();
      expect(trace.passes[0]?.observations).toContainEqual(expect.objectContaining({
        kind: "fault", diagnostic: "Error", source: source === "fill" ? "page" : source,
      }));
      expect(JSON.stringify({ trace, verdict })).not.toMatch(/callback-sentinel|callback_error/u);
    }
  });
});

it("retains a sampling rejection after the step's observer fault without adding a second finding", async () => {
  const double = storeDouble();
  let reads = 0;
  const observer = {
    ...double.observer,
    async ledger(subject: string) {
      if (++reads === 2) throw new Error("ledger refused");
      return double.observer.ledger(subject);
    },
  };
  const page = {
    ...double.page,
    async anchors() {
      if (reads >= 2) throw new Error("anchors refused");
      return double.page.anchors();
    },
  };
  const verdict = verdictOf(await runStorefrontScenario(options(double, "duplicate_submit", { page, observer })));
  expect(verdict.findings).toMatchObject([{ code: "observer_failed", run: "clean", step: 0 }]);
  const faults = finalTrace().passes[0]!.observations.filter(event => event.kind === "fault");
  expect(faults).toMatchObject([
    { step: 0, source: "observer", operation: "step_ledger", diagnostic: "Error" },
    { step: 0, source: "page", operation: "anchors", diagnostic: "Error", afterSettle: true },
  ]);
});

describe("non-payment pre-checkout judgement and zero-create budgets", () => {
  const quoteScenario: StorefrontScenario = {
    id: "pre_checkout_quote",
    title: "Pre-checkout non-payment judgement scenario",
    purchaseMode: "one_time",
    requires: { outcomes: ["quote_expired"] },
    budget: { creates: 0 },
    text: {
      stimulus: "The quote expires before submit and the buyer retries refresh.",
      safety: "No order, hold, attempt, or capture is created.",
      progress: "The page shows declined, offers retry_payment, and advances to awaiting_payment.",
      control: "Without retry_payment, the page must not show awaiting_payment.",
    },
    steps: [
      { kind: "arrange" },
      { kind: "outcome", outcome: "quote_expired" },
      { kind: "expect", state: "declined", offers: ["retry_payment"] },
      { kind: "act", action: "retry_payment", submitsCreate: false },
      { kind: "expect", state: "awaiting_payment", offers: ["continue_payment"] },
    ],
    safety: { maxPayableOrders: 0, maxHolds: 0, maxAttempts: 0, maxCaptures: 0 },
    control: { kind: "omit_action", action: "retry_payment", negates: "awaiting_payment", outcomes: "kept" },
  };
  const measured = { width: 120, height: 40, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: false } as const;

  function makePreCheckoutOptions(overrides: {
    scenario?: StorefrontScenario;
    ledgerOverride?: (pass: number, produced: boolean) => { orders: number; payableOrders: number; holds: number; attempts: number; captures: number };
  } = {}) {
    let pass = 0;
    let produced = false;
    let refreshed = false;
    const double = storeDouble();
    const keyOf = (target: Parameters<Double["page"]["find"]>[0]) =>
      "locator" in target ? target.locator : `${target.attribute}:${target.value}`;
    const anchorsFor = () => {
      if (pass === 1 && refreshed) return ["state:awaiting_payment", "action:continue_payment"];
      if (produced) return ["state:declined", "action:retry_payment"];
      return ["state:awaiting_payment", "action:continue_payment"];
    };
    const page: RunOptions["page"] = {
      ...double.page,
      async clearClientState() { pass += 1; produced = false; refreshed = false; await double.page.clearClientState?.(); },
      async navigate() {},
      async anchors() { return anchorsFor(); },
      async find(target) {
        return anchorsFor().includes(keyOf(target)) ? measured : null;
      },
      async observeOffers(state, offers) {
        const present = anchorsFor();
        return {
          stateVisible: present.includes(keyOf(state)),
          offers: offers.map((target) => (present.includes(keyOf(target)) ? { ...measured, actionable: true } : null)),
        };
      },
      async perform(target) {
        if (!anchorsFor().includes(keyOf(target))) return false;
        if (keyOf(target) === "action:retry_payment") refreshed = true;
        return true;
      },
      async fill() { return true; },
      async reload() {},
    };
    const observer: RunOptions["observer"] = {
      ...double.observer,
      async ledger(subject) {
        return overrides.ledgerOverride
          ? overrides.ledgerOverride(pass, produced)
          : double.observer.ledger(subject);
      },
    };
    const outcomes: RunOptions["outcomes"] = {
      capabilities: ["quote_expired"],
      async produce(name) {
        if (name === "quote_expired") produced = true;
      },
    };
    let now = 2_000_000;
    return {
      scenario: overrides.scenario ?? quoteScenario,
      adapter: { arrange: async () => {} },
      page,
      observer,
      outcomes,
      tier: "fixture_preview" as const,
      profile: "default",
      width: 1280,
      commands,
      proofFile: proofWith({}),
      build: { packages: [{ name: "@openlup/platform", version: "1.3.0" }], clients: [], proofFile: null },
      harness: { runnerVersion: "1.3.0" },
      runId: "run-0002-quote",
      clock: { now: () => (now += 7) },
      quietMs: 0,
      timeoutMs: 0,
    } satisfies RunOptions;
  }

  it("passes a zero-create-budget non-payment scenario without requiring a create request", async () => {
    const input = makePreCheckoutOptions();
    const verdict = verdictOf(await runStorefrontScenario(input));
    expect(verdict.findings).toEqual([]);
    expect(verdict.result).toBe("passed");

    // Raising budget.creates > 0 on the same 0-create trace must emit adapter_matcher_unmatched:create
    const strictScenario: StorefrontScenario = { ...quoteScenario, id: "stale_quote_requires_create", budget: { creates: 1 } };
    const { judgement } = validateRunOptions({ ...input, scenario: strictScenario });
    const trace = frozenTrace(finalTrace());
    const strictVerdict = verdictOf(judgeRunTrace(trace, strictScenario, judgement) as Awaited<ReturnType<typeof runStorefrontScenario>>);
    expect(strictVerdict.result).toBe("not_run");
    expect(finding(strictVerdict, "adapter_matcher_unmatched")).toMatchObject({ run: "clean", field: "commands.create" });
  });

  it("refuses unexpected payment attempts or captures during a NON_PAYMENT_OUTCOMES step", async () => {
    // Under full stale_quote safety (maxAttempts: 0), proven ledger harm outranks outcome_failed:unexpected_attempt (R33)
    const rankedWithHarm = verdictOf(await runStorefrontScenario(makePreCheckoutOptions({
      ledgerOverride: (_pass, produced) => ({ orders: 0, payableOrders: 0, holds: 0, attempts: produced ? 1 : 0, captures: 0 }),
    })));
    expect(rankedWithHarm.result).toBe("failed");
    expect(rankedWithHarm.findings.map((item) => item.code)).toEqual(["second_attempt", "outcome_failed"]);

    const attemptScenario: StorefrontScenario = { ...quoteScenario, safety: { maxPayableOrders: 0, maxHolds: 0, maxCaptures: 0 } };
    const withAttempt = verdictOf(await runStorefrontScenario(makePreCheckoutOptions({
      scenario: attemptScenario,
      ledgerOverride: (_pass, produced) => ({ orders: 0, payableOrders: 0, holds: 0, attempts: produced ? 1 : 0, captures: 0 }),
    })));
    expect(withAttempt.result).toBe("not_run");
    expect(finding(withAttempt, "outcome_failed")).toMatchObject({
      run: "clean",
      step: 1,
      field: "outcomes",
      observed: expect.stringContaining("1 payment attempts against 0"),
    });

    const captureScenario: StorefrontScenario = { ...quoteScenario, safety: { maxPayableOrders: 0, maxHolds: 0, maxAttempts: 0 } };
    const withCapture = verdictOf(await runStorefrontScenario(makePreCheckoutOptions({
      scenario: captureScenario,
      ledgerOverride: (_pass, produced) => ({ orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: produced ? 1 : 0 }),
    })));
    expect(withCapture.result).toBe("not_run");
    expect(finding(withCapture, "outcome_failed")).toMatchObject({
      run: "clean",
      step: 1,
      field: "outcomes",
      observed: expect.stringContaining("1 captures"),
    });
  });

  it("default-arranges a zero-create-budget scenario at selectionEntry without proceeding to checkout", async () => {
    const input = makePreCheckoutOptions();
    const { adapter: _unused, ...withoutAdapter } = input;
    const navigations: string[] = [];
    const spyingPage: typeof input.page = {
      ...input.page,
      async navigate(url) { navigations.push(url); },
      async perform(target) {
        if (!("locator" in target) && target.attribute === "action" && target.value === "proceed_to_checkout") {
          throw new Error("unexpected_proceed_to_checkout_during_default_arrange");
        }
        return input.page.perform(target);
      },
      async fill() { throw new Error("unexpected_fill_during_default_arrange"); },
    };
    const verdict = verdictOf(await runStorefrontScenario({ ...withoutAdapter, page: spyingPage }));
    expect(verdict.result).toBe("passed");
    expect(navigations).toEqual([withoutAdapter.proofFile!.routes!.selectionEntry!.one_time, withoutAdapter.proofFile!.routes!.selectionEntry!.one_time]);
  });
});
