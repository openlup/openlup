import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { storefrontRegistry } from "../storefront/registry/index.js";
import { sameStorefrontBuild } from "./storefrontBuildIdentity.js";
import type { Finding, StorefrontFlowDescriptor } from "./storefrontContracts.js";
import { parseStorefrontVerdict, type StorefrontVerdict } from "./storefrontVerdict.js";

export type { StorefrontFlowDescriptor } from "./storefrontContracts.js";

type Result = "met" | "unmet" | "not_run";
type Level = { state: Result; findings: readonly Finding[] };
type Evidence = {
  scenario: string;
  tier: string;
  profile: string;
  channel: string;
  width?: number;
  result: string;
  source: string;
  workspaceClaim: true;
  freshness: "current" | "stale" | "unknown";
  observer: string;
  adapterDigest: string | null;
  autoProgress: readonly string[];
  build: StorefrontVerdict["build"];
  control: StorefrontVerdict["control"];
  refusal?: Finding;
};

/** Separate installed, host and proof facts for one flow. @experimental */
export interface StorefrontFlowReadiness {
  id: string;
  build: NonNullable<StorefrontReadinessObservation["build"]> | null;
  supported: Level;
  bound: Level & { scope: string };
  proven: Level & {
    tiers: readonly { id: string; state: Result; required: readonly string[]; present: readonly Evidence[] }[];
    channels: StorefrontFlowDescriptor["channels"];
    configurations: readonly string[];
    gaps?: readonly Finding[];
  };
  plantedDefects: readonly (Pick<Evidence, "scenario" | "tier" | "profile" | "channel" | "width" | "control"> & {
    result: "caught" | "not_caught" | "not_planted" | "unconfirmed";
  })[];
}

function key(row: Pick<StorefrontVerdict, "scenario" | "tier" | "profile" | "channel" | "width">): string {
  return JSON.stringify([row.scenario, row.tier, row.profile, row.channel, row.width ?? null]);
}

function compatibleObservers(tier: string): readonly string[] | undefined {
  if (tier === "fixture_preview") return ["fixture"];
  if (tier === "postgres_sandbox") return ["package", "store"];
}

function controlRequirement(verdict: StorefrontVerdict, result: "passed" | "safety_only", purchaseModes?: readonly string[]): string | undefined {
  const { control, scenario, harness } = verdict;
  if (result === "safety_only") return control.kind === "none" && !control.applied ? undefined : "no control run";
  const target = Object.hasOwn(storefrontRegistry.scenarioControls, scenario) ? storefrontRegistry.scenarioControls[scenario] : undefined;
  if (!target) return "a catalogue-defined control";
  // A format-1 verdict records the effective control but does not name its changed-payload policy.
  const auto = target.autoProgress;
  const installed = auto && harness.autoProgress.includes(auto.action) ? [auto.expected] : target.expected;
  // Without one-time sales a usable quote always asks for recurring consent, so the same control negates that state.
  const subscriptionOnly = Array.isArray(purchaseModes) && purchaseModes.length > 0 && purchaseModes.every(mode => mode === "subscription");
  const expected = subscriptionOnly
    ? installed.map(item => item.negates === "quote_ready" ? { ...item, negates: "consent_required" } : item) : installed;
  if (control.applied && expected.some(item => control.kind === item.kind && control.action === item.action && control.negates === item.negates)) {
    return undefined;
  }
  return expected.map(item => `applied ${item.kind}${item.action ? ` for ${item.action}` : ""}${item.negates ? ` negating ${item.negates}` : ""}`).join(" or ");
}

function vacuousProgress(verdict: StorefrontVerdict): boolean {
  return verdict.result === "vacuous" || verdict.findings.some(finding => finding.code === "vacuous_progress");
}

/** @internal */
export function hasStorefrontRecipeReceipt(input: Pick<StorefrontReadinessObservation, "recipeReceipts">, binding: string): boolean {
  return input.recipeReceipts?.some(receipt =>
    receipt?.binding === binding && receipt.bindingRechecked === true &&
    typeof receipt.mountProof === "string" && receipt.mountProof.trim() !== "") ?? false;
}

/** @internal Normalize the same judged snapshot for general verification and opt-in checkout assessments. */
export function observeStorefront(input: Partial<StorefrontReadinessObservation>) {
  const snapshot = input.judgedVerdicts;
  const judged = Array.isArray(snapshot);
  const observations = judged ? snapshot : input.verdicts;
  const verdicts = (observations ?? []).flatMap(value => {
    try {
      const text = JSON.stringify(value);
      if (text === undefined) return [];
      const parsed = parseStorefrontVerdict(text);
      return parsed.ok ? [parsed.verdict] : [];
    } catch {
      return [];
    }
  });
  const observation = {
    ...input, verdicts,
    configurations: input.configurations ?? [],
    declaredOperations: input.declaredOperations ?? {},
    boundOperations: input.boundOperations ?? [],
    bindingFile: input.bindingFile ?? "application composition",
    recheck: input.recheck ?? "Run the matching storefront proof, then run openlup verify.",
  };
  return { observation, judged, malformed: verdicts.length !== (observations?.length ?? 0) };
}

/** Compare only supplied observations. No route, binding or runner is invoked. @experimental */
export function evaluateStorefrontFlow(
  descriptor: StorefrontFlowDescriptor,
  input: Omit<StorefrontReadinessObservation, "verdicts"> & { readonly verdicts?: readonly StorefrontVerdict[] },
): StorefrontFlowReadiness {
  return evaluateObservedStorefrontFlow(descriptor, input, true);
}

/** @internal */
export function evaluateObservedStorefrontFlow(
  descriptor: StorefrontFlowDescriptor,
  input: Parameters<typeof evaluateStorefrontFlow>[1],
  judged: boolean,
  checkVerdict?: (verdict: StorefrontVerdict) => string | undefined,
): StorefrontFlowReadiness {
  const { build, recheck } = input;
  const supported: Level = descriptor.supported ? { state: "met", findings: [] } : { state: "unmet", findings: [{
    observed: `The installed version does not support ${descriptor.id}.`,
    cause: "The installed flow descriptor marks the flow unsupported.",
    fix: "Use a version that supports this flow.",
    recheck: "Run openlup verify after changing the installed version.",
  }] };
  const bindingFindings = descriptor.operations.flatMap(operation => {
    const declared = Object.hasOwn(input.declaredOperations, operation);
    if (declared && (input.boundOperations.includes(operation) || hasStorefrontRecipeReceipt(input, operation))) return [];
    const file = declared ? input.declaredOperations[operation]! : input.bindingFile;
    return [{
      file,
      observed: `${operation} is ${declared ? "declared but unbound" : "undeclared"}.`,
      cause: "This flow requires an observed host binding for the operation.",
      fix: `Compose ${operation} in ${file} and report its binding.`,
      recheck: "Run openlup verify with the same application input.",
    }];
  });
  const newest = new Map<string, StorefrontVerdict>();
  const scenarios = new Set(descriptor.tiers.flatMap(tier => tier.scenarios.map(scenario => scenario.id)));
  for (const verdict of input.verdicts ?? []) {
    if (!scenarios.has(verdict.scenario)) continue;
    const id = key(verdict);
    const previous = newest.get(id);
    if (!previous || verdict.completedAt > previous.completedAt ||
      (verdict.completedAt === previous.completedAt && verdict.runId > previous.runId)) newest.set(id, verdict);
  }
  const configurations = [...new Set(input.configurations)];
  const command = (tier: string, scenario: string, width: number | undefined) => {
    const template = input.recheckByTier && Object.hasOwn(input.recheckByTier, tier) ? input.recheckByTier[tier] : undefined;
    return (template?.replaceAll("{width}", String(width ?? "")) ?? recheck).replaceAll("{scenario}", scenario);
  };
  const evidence = new Map<string, Evidence>();
  const admittedExpectedSlots = new Set<string>();
  for (const [id, verdict] of newest) {
    const { scenario, tier, profile, channel, width, result, control, harness } = verdict;
    const observers = compatibleObservers(tier);
    const requiredTier = descriptor.tiers.find(item => item.id === tier);
    const expected = requiredTier?.scenarios.find(item => item.id === scenario);
    const requiredChannel = descriptor.channels.find(item => item.id === channel);
    const effectiveWidths = requiredTier?.widths ?? requiredChannel?.widths;
    const admittedWidths = requiredChannel?.widths || requiredTier?.widths
      ? [...new Set([...(requiredChannel?.widths ?? []), ...(requiredTier?.widths ?? [])])]
      : undefined;
    const requiredWidth = requiredChannel && (admittedWidths ?? [undefined]).some(value => value === width);
    if (expected && requiredChannel && requiredWidth && configurations.includes(profile)) {
      admittedExpectedSlots.add(id);
    }
    const freshness = !build?.clients.length || !build.packages.length ? "unknown" : sameStorefrontBuild(verdict.build, build) ? "current" : "stale";
    const place = `${scenario} at ${tier} for ${profile} via ${channel}${width === undefined ? "" : ` at ${width}px`}`;
    const refuse = (observed: string, cause: string, fix: string, recheckWidth = width): Finding =>
      ({ observed, cause, fix, recheck: command(tier, scenario, recheckWidth) });
    let refusal = input.proofFileRefusal ?? (input.verdictRefusals && Object.hasOwn(input.verdictRefusals, id)
      ? input.verdictRefusals[id] : undefined);
    if (!refusal && freshness === "current") {
      const currentFix = `Run the required proof for ${scenario} on the current build and supply the resulting verdict.`;
      if (!configurations.includes(profile)) {
        refusal = refuse(`${place} names configuration ${profile}.`, "The configuration is outside the host's declared proof slots.",
          `Run the proof for a declared configuration: ${configurations.join(", ") || "declare a configuration first"}.`);
      } else if (!requiredChannel) {
        refusal = refuse(`${place} uses channel ${channel}.`, "The channel is outside the flow's required proof slots.",
          `Use a required channel: ${descriptor.channels.map(item => item.id).join(", ")}.`);
      } else if (!requiredWidth) {
        refusal = refuse(`${place} has an incompatible width.`, "The width is outside the flow's required proof slots.",
          effectiveWidths?.length ? `Run the proof at a required width: ${effectiveWidths.join(", ")}px.` : "Run the proof without specifying a width.",
          effectiveWidths?.[0]);
      } else if (observers && !observers.includes(harness.observer)) {
        refusal = refuse(`${place} used observer ${harness.observer}.`, `The ${tier} tier requires a compatible observer.`,
          `Rerun the proof with observer ${observers.join(" or ")} and verify again.`);
      } else if (expected && vacuousProgress(verdict)) {
        refusal = refuse(`${place}: the control run reached the progress it was meant to prevent.`,
          "Proof requires the scenario to catch its planted defect.", currentFix);
      } else if (expected) {
        const requiredControl = controlRequirement(verdict, expected.result,
          input.purchaseModes && Object.hasOwn(input.purchaseModes, profile) ? input.purchaseModes[profile] : undefined);
        const reason = checkVerdict?.(verdict);
        if (result !== expected.result || requiredControl) {
          const observedControl = `${control.kind}${control.action ? ` for ${control.action}` : ""}${control.negates ? ` negating ${control.negates}` : ""}`;
          refusal = refuse(`${place}: ${result} with control ${observedControl}.`,
            `The scenario requires ${expected.result}${requiredControl ? ` with ${requiredControl}` : ""}.`, currentFix);
        } else if (reason) {
          refusal = refuse(`${place}: the checkout observation did not match.`, reason, currentFix);
        }
      } else if (result !== "not_run" || observers === undefined) {
        const requiring = descriptor.tiers.filter(item => item.scenarios.some(entry => entry.id === scenario)).map(item => item.id);
        refusal = {
          observed: `${place} is outside the required tier coverage.`,
          cause: "The flow does not require this scenario at this tier.",
          fix: `Run ${scenario} at ${requiring.join(" or ")}, the tier that requires it.`,
          recheck: command(requiring[0]!, scenario, width),
        };
      }
    }
    const displayResult = refusal && (result === "passed" || result === "safety_only") ? "failed" : result;
    if (!refusal && !judged && freshness === "current" && expected) {
      refusal = refuse(`${place} has no host judgement.`, "The host supplied a raw verdict without a judged snapshot.",
        "Run the matching proof on the reported build, supply the judged snapshot, and rerun verify.");
    }
    evidence.set(id, {
      scenario, tier, profile, channel, ...(width === undefined ? {} : { width }), result: displayResult,
      control: { kind: control.kind, negates: control.negates, applied: control.applied, ...(control.action === undefined ? {} : { action: control.action }) },
      source: verdict.build.source, workspaceClaim: true, observer: harness.observer,
      build: {
        source: verdict.build.source, proofFile: verdict.build.proofFile,
        packages: verdict.build.packages.map(({ name, version, integrity }) => ({ name, version, ...(integrity === undefined ? {} : { integrity }) })),
        clients: verdict.build.clients.map(({ name, digest }) => ({ name, digest })),
      },
      adapterDigest: harness.adapter.digest, autoProgress: harness.autoProgress,
      freshness,
      ...(refusal ? { refusal } : {}),
    });
  }
  const findings = new Set<Finding>();
  if (input.proofFileRefusal) findings.add(input.proofFileRefusal);
  if (!configurations.length) findings.add({
    observed: "The host supplied no configuration ids.", cause: "The required proof set needs the host's configuration ids.",
    fix: "Declare the configurations the host serves.", recheck,
  });
  const subscriptionScenarios = new Set(storefrontRegistry.scenarios.filter(s => s.purchaseMode === "subscription").map(s => s.id));
  const scenarioExcluded = (scenario: string, profile: string) => {
    const modes = input.purchaseModes && Object.hasOwn(input.purchaseModes, profile) ? input.purchaseModes[profile] : undefined;
    return Array.isArray(modes) && modes.length > 0 && !modes.includes("subscription") && subscriptionScenarios.has(scenario);
  };
  const requiredSlots = new Set<string>();
  const tiers = descriptor.tiers.map(tier => {
    const present = [...evidence.values()].filter(item => item.tier === tier.id);
    const required: string[] = [];
    let complete = configurations.length > 0;
    for (const { id: scenario } of tier.scenarios) {
      let needed = false;
      for (const profile of configurations) {
        if (scenarioExcluded(scenario, profile)) continue;
        needed = true;
        for (const channel of descriptor.channels) {
          for (const width of tier.widths ?? channel.widths ?? [undefined]) {
            const id = key({ scenario, tier: tier.id, profile, channel: channel.id, ...(width === undefined ? {} : { width }) });
            requiredSlots.add(id);
            const item = evidence.get(id);
            if (item?.freshness === "current") {
              if (item.refusal) {
                complete = false;
                findings.add(item.refusal);
              }
              continue;
            }
            complete = false;
            const place = `${scenario} at ${tier.id} for ${profile} via ${channel.id}${width === undefined ? "" : ` at ${width}px`}`;
            findings.add({
              observed: `${place}: ${!item ? "no verdict" : `${item.freshness === "stale" ? "stale" : "build identity unavailable for"} verdict`}.`,
              cause: !item ? "The flow requires a verdict for this scenario, configuration, channel and width."
                : "The verdict must identify the current package set, served client and proof file.",
              fix: item?.freshness === "unknown" ? "Supply the current package and served client identities." : `Run the proof for ${place} on the current build and supply the resulting verdict.`,
              recheck: command(tier.id, scenario, width),
            });
          }
        }
      }
      if (needed) required.push(scenario);
    }
    const state: Result = !required.length && configurations.length > 0 ? "met" : !present.length ? "not_run" : complete ? "met" : "unmet";
    return { id: tier.id, state, required, present };
  });
  for (const item of evidence.values()) {
    if (item.refusal) findings.add(item.refusal);
  }
  for (const id of new Set([...evidence.values()].map(item => item.tier))) {
    if (!tiers.some(tier => tier.id === id)) {
      tiers.push({ id, state: "not_run", required: [], present: [...evidence.values()].filter(item => item.tier === id) });
    }
  }
  const plantedDefects: StorefrontFlowReadiness["plantedDefects"] = [...evidence.entries()].flatMap(([id, item]) => {
    const { scenario, tier, profile, channel, width, control } = item;
    if ((!requiredSlots.has(id) && !admittedExpectedSlots.has(id)) || item.freshness !== "current" || control.kind === "none") return [];
    const controlResult = !control.applied ? "not_planted"
      : vacuousProgress(newest.get(id)!) ? "not_caught" : item.refusal ? "unconfirmed" : "caught";
    return [{ scenario, tier, profile, channel, ...(width === undefined ? {} : { width }), control, result: controlResult }];
  });
  return {
    id: descriptor.id, build: build ?? null, supported,
    bound: { state: bindingFindings.length ? "unmet" : "met", findings: bindingFindings,
      scope: "Host bindings only. Client bindings are demonstrated through the required proof channel." },
    proven: { state: input.proofFileRefusal ? "unmet"
      : configurations.length > 0 && !tiers.some(tier => tier.required.length > 0) ? "met"
      : evidence.size === 0 ? "not_run" : tiers.some(tier => tier.required.length && tier.state !== "met") || !configurations.length ? "unmet" : "met",
      tiers, channels: descriptor.channels, configurations, findings: [...findings], ...(descriptor.gaps ? { gaps: descriptor.gaps } : {}) },
    plantedDefects,
  };
}
