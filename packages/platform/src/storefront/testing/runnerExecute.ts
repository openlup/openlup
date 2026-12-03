import { parseStorefrontVerdict, type StorefrontVerdict } from "../../lifecycle/index.js";
import { findingText, type CauseOf, type FindingCode, type FindingFacts } from "./findings.js";
import { JUDGEMENT } from "./judgement.js";
import { utcInstant } from "./utcInstant.js";
import { judgeRecords, judgeSafety, rankFaultsBelowProvenHarm } from "./runnerJudgement.js";
import { runScenarioPass } from "./runnerPass.js";
import {
  BUYER_FIELDS,
  CATALOGUE_VERSION,
  DEFAULT_KEY_HEADER,
  DEFAULT_QUIET_MS,
  DEFAULT_TIMEOUT_MS,
  KNOWN_OUTCOMES,
  POLICIES,
  RUN_ID,
  type Judged,
  type PageTarget,
  type RunName,
  type RunRecord,
  type ScenarioStep,
  type StorefrontRunOptions,
  type StorefrontRunResult,
} from "./runnerTypes.js";
import {
  anchorLocators,
  describeStep,
  effectiveControl,
  invalid,
  isName,
  isRecord,
  nonNegative,
  progressOf,
  refuse,
  resolveScenario,
  stopStateOf,
} from "./runnerValidation.js";

export async function executeStorefrontScenario(options: StorefrontRunOptions): Promise<StorefrontRunResult> {
  const scenario = resolveScenario(options.scenario);
  const { page, observer, adapter, proofFile, clock, outcomes } = options;
  if (typeof options.runId !== "string" || !RUN_ID.test(options.runId)) {
    throw invalid(`runId is ${JSON.stringify(String(options.runId)).slice(0, 60)}.`, "Pass a runId of 8 to 40 letters, digits and hyphens, new for every run.");
  }
  const channel = options.channel ?? "browser_ui";
  const timeoutMs = nonNegative(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const quietMs = nonNegative(options.quietMs, DEFAULT_QUIET_MS, "quietMs");
  if (channel === "browser_ui" && (typeof options.width !== "number" || !Number.isSafeInteger(options.width) || options.width <= 0)) {
    throw invalid(`width is ${String(options.width)} for the browser_ui channel.`, "Pass the page's viewport width in CSS pixels as a positive integer.");
  }
  if (outcomes !== undefined && (!isRecord(outcomes) || !Array.isArray(outcomes.capabilities) || typeof outcomes.produce !== "function")) {
    throw invalid("outcomes is not an outcome driver.", "Pass outcomes as { capabilities: outcome kinds the driver can produce, produce(outcome, { subject }) }, or leave it out.");
  }
  // A capability is recorded in the verdict, so one that is not a name is refused; a name the runner does not know is ignored.
  const badCapability = outcomes?.capabilities.findIndex((capability) => !isName(capability)) ?? -1;
  if (badCapability >= 0) {
    throw refuse("storefront_run_input_invalid", `outcomes.capabilities[${badCapability}] is ${JSON.stringify(outcomes!.capabilities[badCapability]) ?? String(outcomes!.capabilities[badCapability])}, not a name matching ^[a-z][a-z0-9_]*$.`,
      "the runner records every declared capability in the verdict, so each must be a name.", "Declare each capability as an outcome kind name, such as settled.");
  }
  const policy: string = proofFile?.changedPayloadPolicy === "update_in_place" ? "update_in_place" : POLICIES[0];
  const autoProgress = [...(adapter?.autoProgress ?? proofFile?.autoProgress ?? [])];
  const control = effectiveControl(scenario, policy, autoProgress);
  const expectSteps = scenario.steps.filter((step): step is ScenarioStep & { kind: "expect" } => step.kind === "expect");
  // With declared auto-progress, the state the next expect after the skipped action asks for.
  const nextAfterSkip = control.cleanSkip === null ? undefined
    : scenario.steps.slice(control.cleanSkip + 1).find((step): step is ScenarioStep & { kind: "expect" } => step.kind === "expect");
  const nextProgress = nextAfterSkip === undefined ? null : progressOf(nextAfterSkip, policy).state;
  const stopState = options.stopAt === undefined ? undefined : stopStateOf(options.stopAt, expectSteps);
  const create = adapter?.commands?.create ?? options.commands?.create;
  const read = adapter?.commands?.read ?? options.commands?.read;
  const keyHeader = adapter?.commands?.keyHeader ?? options.commands?.keyHeader ?? DEFAULT_KEY_HEADER;
  if (create === undefined) throw invalid("No create matcher is given.", "Pass commands.create, or give the adapter commands.create.");
  if (control.blocked.includes("read") && read === undefined) throw invalid(`Scenario ${scenario.id} blocks reads but no read matcher is given.`, "Pass commands.read, or give the adapter commands.read.");
  const started = clock.now();
  utcInstant(started);
  const recheck = (adapter?.recheck ?? proofFile?.recheck)?.replaceAll("{scenario}", scenario.id)
    ?? `Run scenario ${scenario.id} again with the same harness.`;
  const adapterFields = adapter === undefined ? [] : Object.keys(adapter).filter((key) => (adapter as Record<string, unknown>)[key] !== undefined).sort();
  const declared = [...(outcomes?.capabilities ?? [])];
  const verdictOf = (rest: Pick<StorefrontVerdict, "result" | "stimulus" | "steps" | "findings" | "durations" | "completedAt"> & { applied: boolean }): StorefrontVerdict => ({
    formatVersion: 1,
    runId: options.runId,
    completedAt: rest.completedAt,
    scenario: scenario.id,
    tier: options.tier,
    profile: options.profile,
    channel,
    ...(options.width === undefined ? {} : { width: options.width }),
    result: rest.result,
    control: { kind: control.kind, ...(control.action === undefined ? {} : { action: control.action }), negates: control.negates, applied: rest.applied },
    stimulus: rest.stimulus,
    steps: rest.steps,
    findings: rest.findings,
    build: { source: options.build.source ?? "claimed", packages: options.build.packages, clients: options.build.clients, proofFile: options.build.proofFile },
    harness: {
      runnerVersion: options.harness.runnerVersion,
      catalogueVersion: CATALOGUE_VERSION,
      adapter: adapter === undefined
        ? { kind: "default", fields: [], digest: null }
        : { kind: "custom", fields: adapterFields, digest: options.harness.adapterDigest ?? null },
      autoProgress,
      observer: observer.kind,
      declaredOutcomes: [...declared].sort(),
    },
    durations: rest.durations,
  });
  // Every option that reaches the verdict is checked by the verdict's own parser before anything is driven.
  const probe = parseStorefrontVerdict(JSON.stringify(verdictOf({
    result: "not_run", stimulus: {}, steps: [], findings: [], durations: { totalMs: 0, byPhase: {} }, completedAt: utcInstant(started), applied: false,
  })));
  if (!probe.ok) throw invalid(`The options give a verdict the parser refuses: ${probe.refusal.observed}`, probe.refusal.fix);

  const judged: Judged[] = [];
  const add = <C extends FindingCode>(code: C, cause: CauseOf<C>, run: RunName | null, step: number | null, facts: FindingFacts, field?: string) => {
    const text = findingText(code, cause, facts);
    const place = JUDGEMENT[`${code}:${cause}`] ?? JUDGEMENT[code]!;
    judged.push({
      ...place,
      order: judged.length,
      key: JUDGEMENT[`${code}:${cause}`] === undefined ? code : `${code}:${cause}`,
      finding: { code, run, step, ...(field === undefined ? {} : { field }), observed: text.observed, cause: text.cause, fix: text.fix, recheck },
    });
  };
  const finish = (rest: Omit<Parameters<typeof verdictOf>[0], "result" | "findings" | "completedAt">) => {
    const ended = clock.now();
    const completedAt = utcInstant(ended);
    const ordered = rankFaultsBelowProvenHarm(judged).sort((a, b) => a.group - b.group || a.rank - b.rank || a.order - b.order);
    const result = ordered[0]?.result ?? (control.kind === "none" ? "safety_only" : "passed");
    const verdict = verdictOf({ ...rest, result, findings: ordered.map((entry) => entry.finding), completedAt,
      durations: { ...rest.durations, totalMs: Math.max(0, Math.round(ended - started)) } });
    const parsed = parseStorefrontVerdict(JSON.stringify(verdict));
    if (!parsed.ok) throw new Error(`storefront runner produced a verdict its parser refuses: ${parsed.refusal.observed}`);
    return { kind: "verdict" as const, verdict };
  };

  // Admission: a required outcome this runner does not know or the driver does not declare ends the scenario before
  // any page, observer or driver call. The tier is not consulted.
  const missing = scenario.requires.outcomes.filter((outcome) => !KNOWN_OUTCOMES.has(outcome) || !declared.includes(outcome));
  if (missing.length > 0) {
    if (stopState !== undefined) {
      throw refuse("storefront_stop_state_unreached", `Scenario ${scenario.id} was not admitted: the outcome driver does not declare ${missing.join(", ")}.`,
        "a scenario runs only where every outcome it requires can be produced.", "Run it with an outcome driver that declares these outcomes.");
    }
    add("tier_unreachable", "only", null, null, { at: `Scenario ${scenario.id}`, detail: missing.join(", ") });
    return finish({ stimulus: {}, steps: [], durations: { totalMs: 0, byPhase: {} }, applied: false });
  }
  // Client state: the clean and control runs are two buyers on one page. A handle that cannot clear client state
  // between them ends every scenario with a control run before any page, observer or driver call; one buyer alone (a
  // safety-only scenario) has no second run to clear for. Stop-at refuses it, as it refuses a scenario not admitted.
  const isolates = typeof page.clearClientState === "function";
  if (!isolates && stopState !== undefined) {
    throw refuse("storefront_stop_state_unreached", "The page handle has no clearClientState.",
      "the page handle cannot clear client state, so the stopped page could show an earlier buyer's state.",
      findingText("client_state_unisolated", "only", { at: `Scenario ${scenario.id}` }).fix);
  }
  if (!isolates && control.kind !== "none") {
    add("client_state_unisolated", "only", null, null, { at: `Scenario ${scenario.id}` });
    return finish({ stimulus: {}, steps: [], durations: { totalMs: 0, byPhase: {} }, applied: false });
  }
  const known = page.width();
  if (channel === "browser_ui" && known !== null && known !== options.width) {
    throw invalid(`width is ${String(options.width)} but the page's viewport is ${known} CSS pixels wide.`, "Pass the width the page is driven at.");
  }

  const selectionEntry = adapter?.routes?.selectionEntry ?? proofFile?.routes?.selectionEntry;
  const entryPath = selectionEntry !== undefined && Object.hasOwn(selectionEntry, scenario.purchaseMode) ? selectionEntry[scenario.purchaseMode] : undefined;
  const locators = anchorLocators(adapter?.actions);
  const targetOf = (group: "action" | "state" | "field", name: string): PageTarget => {
    const locator = group === "field" ? undefined : locators[`${group}:${name}`];
    return locator === undefined ? { attribute: group, value: name } : { locator };
  };
  const fieldOf = (group: "action" | "state", name: string) => locators[`${group}:${name}`] === undefined ? undefined : "actions";
  const byPhase: Record<string, number> = {};
  const elapsed = (from: number) => Math.max(0, Math.round(clock.now() - from));
  const describe = (index: number, run: RunName) => index === scenario.steps.length
    ? `The settle window of the ${run} run`
    : `Step ${index} (${describeStep(scenario.steps[index]!, policy)}) of the ${run} run`;
  // The buyer fields the proof file declares: each is needed wherever the runner types the details.
  const declaredBuyer = Object.entries(proofFile?.buyer ?? {}).filter(([field, value]) => BUYER_FIELDS.has(field) && typeof value === "string").map(([field]) => field);

  const runContext = {
    runId: options.runId, scenario, page, observer, adapter, proofFile, clock, outcomes, policy, control,
    nextProgress, stopState, create, read, keyHeader, timeoutMs, quietMs, isolates, entryPath, locators,
    declaredBuyer, byPhase, judged, targetOf, fieldOf, describe, elapsed, add,
  };
  const clean = await runScenarioPass(runContext, "clean");
  if (stopState !== undefined) {
    if (clean.stoppedAt !== null) {
      // The steps driven to the stop are judged for safety; a safety finding refuses the stop like any other finding.
      const before = judged.length;
      judgeSafety(clean, scenario, describe, add);
      if (judged.length === before) return { kind: "stopped", stoppedAt: options.stopAt!, steps: clean.steps };
    }
    const last = clean.steps.at(-1);
    const first = [...judged].sort((a, b) => a.group - b.group || a.rank - b.rank || a.order - b.order)[0];
    throw refuse("storefront_stop_state_unreached",
      `${last === undefined ? `The clean run of ${scenario.id} recorded no step, so ${stopState} was never visible`
        : first !== undefined ? `${describe(last.index, "clean")} was the last step; stop-at counts ${stopState} only while the run has raised no finding`
          : `${describe(last.index, "clean")} was the last step, and ${stopState} was not visible after any step`}${first === undefined ? "" : ` (first finding: ${first.finding.code})`}.`,
      "stop-at drives the clean run only until the state is visible while the run has raised no finding, and the run ended first.",
      "Fix what the first finding names, or stop at a state this store reaches; run the scenario without stopAt for a full verdict.");
  }
  const records: RunRecord[] = [clean];
  if (!clean.stopped && control.kind !== "none") records.push(await runScenarioPass(runContext, "control"));
  const applied = judgeRecords(records, scenario, control, describe, add);
  return finish({
    stimulus: { create: clean.matched.create, ...(read === undefined ? {} : { read: clean.matched.read }) },
    steps: records.flatMap((record) => record.steps),
    durations: { totalMs: 0, byPhase },
    applied,
  });
}
