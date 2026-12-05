import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { sameStorefrontBuild } from "./storefrontBuildIdentity.js";
import type { StorefrontVerdict } from "./storefrontVerdict.js";

/** The installed requirements for one flow, independent of any workspace proof file. @experimental */
export interface StorefrontFlowDescriptor {
  id: string;
  supported: boolean;
  operations: readonly string[];
  channels: readonly { id: string; widths?: readonly number[] }[];
  tiers: readonly { id: string; scenarios: readonly { id: string; result: "passed" | "safety_only" }[] }[];
  gaps?: readonly Finding[];
}

type Finding = { observed: string; cause: string; fix: string; recheck: string; file?: string };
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

/** @internal */
export function hasStorefrontRecipeReceipt(input: Pick<StorefrontReadinessObservation, "recipeReceipts">, binding: string): boolean {
  return input.recipeReceipts?.some(receipt =>
    receipt?.binding === binding && receipt.bindingRechecked === true &&
    typeof receipt.mountProof === "string" && receipt.mountProof.trim() !== "") ?? false;
}

/** Compare only supplied observations. No route, binding or runner is invoked. @experimental */
export function evaluateStorefrontFlow(
  descriptor: StorefrontFlowDescriptor,
  input: Omit<StorefrontReadinessObservation, "verdicts"> & { readonly verdicts?: readonly StorefrontVerdict[] },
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
  const evidence = new Map<string, Evidence>();
  const command = (tier: string, scenario: string, width: number | undefined) => {
    const template = input.recheckByTier && Object.hasOwn(input.recheckByTier, tier) ? input.recheckByTier[tier] : undefined;
    return (template?.replaceAll("{width}", String(width ?? "")) ?? recheck).replaceAll("{scenario}", scenario);
  };
  for (const [id, verdict] of newest) {
    const { scenario, tier, profile, channel, width, result, control, harness } = verdict;
    const observers = compatibleObservers(tier);
    const refusal = observers && !observers.includes(harness.observer) ? {
      observed: `${scenario} for ${profile} via ${channel}${width === undefined ? "" : ` at ${width}px`} used observer ${harness.observer}.`,
      cause: `The ${tier} tier requires a compatible observer.`,
      fix: `Rerun the proof with observer ${observers.join(" or ")} and verify again.`,
      recheck: command(tier, scenario, width),
    } : input.verdictRefusals && Object.hasOwn(input.verdictRefusals, verdict.runId)
      ? input.verdictRefusals[verdict.runId] : undefined;
    evidence.set(id, {
      scenario, tier, profile, channel, ...(width === undefined ? {} : { width }), result,
      control: { kind: control.kind, negates: control.negates, applied: control.applied, ...(control.action === undefined ? {} : { action: control.action }) },
      source: verdict.build.source, workspaceClaim: true, observer: harness.observer,
      build: {
        source: verdict.build.source, proofFile: verdict.build.proofFile,
        packages: verdict.build.packages.map(({ name, version, integrity }) => ({ name, version, ...(integrity === undefined ? {} : { integrity }) })),
        clients: verdict.build.clients.map(({ name, digest }) => ({ name, digest })),
      },
      adapterDigest: harness.adapter.digest, autoProgress: harness.autoProgress,
      freshness: !build?.clients.length || !build.packages.length ? "unknown" : sameStorefrontBuild(verdict.build, build) ? "current" : "stale",
      ...(refusal ? { refusal } : {}),
    });
  }
  const findings: Finding[] = [];
  const configurations = [...new Set(input.configurations)];
  if (!configurations.length) findings.push({
    observed: "The host supplied no configuration ids.", cause: "The required proof set needs the host's configuration ids.",
    fix: "Declare the configurations the host serves.", recheck,
  });
  const requiredSlots = new Set<string>();
  const credited = new Set<string>();
  const tiers = descriptor.tiers.map(tier => {
    const present = [...evidence.values()].filter(item => item.tier === tier.id);
    const previous = findings.length;
    for (const { id: scenario, result } of tier.scenarios) {
      for (const profile of configurations) {
        for (const channel of descriptor.channels) {
          for (const width of channel.widths ?? [undefined]) {
            const id = key({ scenario, tier: tier.id, profile, channel: channel.id, ...(width === undefined ? {} : { width }) });
            requiredSlots.add(id);
            const item = evidence.get(id);
            const place = `${scenario} at ${tier.id} for ${profile} via ${channel.id}${width === undefined ? "" : ` at ${width}px`}`;
            if (item?.freshness === "current") {
              if (item.refusal) {
                findings.push(item.refusal);
                continue;
              }
              if (item.result === result && (result === "safety_only" ? item.control.kind === "none" : item.control.kind !== "none" && item.control.applied)) {
                credited.add(id);
                continue;
              }
            }
            findings.push({
              observed: `${place}: ${!item ? "no verdict" : item.freshness === "current" ? item.result : `${item.freshness === "stale" ? "stale" : "build identity unavailable for"} verdict`}.`,
              cause: !item ? "The flow requires a verdict for this scenario, configuration, channel and width."
                : item.freshness !== "current" ? "The verdict must identify the current package set, served client and proof file."
                : `The scenario requires ${result}${result === "passed" ? " with its control applied" : ""}.`,
              fix: item?.freshness === "unknown" ? "Supply the current package and served client identities." : `Run the proof for ${place} on the current build and supply the resulting verdict.`,
              recheck: command(tier.id, scenario, width),
            });
          }
        }
      }
    }
    const state: Result = !present.length ? "not_run" : !configurations.length || findings.length > previous ? "unmet" : "met";
    return { id: tier.id, state, required: tier.scenarios.map(scenario => scenario.id), present };
  });
  const plantedDefects: StorefrontFlowReadiness["plantedDefects"] = [...evidence.entries()].flatMap(([id, item]) => {
    const { scenario, tier, profile, channel, width, control, result } = item;
    if (!requiredSlots.has(id) || item.freshness !== "current" || control.kind === "none") return [];
    const vacuous = result === "vacuous" || newest.get(id)?.findings.some(finding => finding.code === "vacuous_progress");
    const controlResult = !control.applied ? "not_planted" : vacuous ? "not_caught" : credited.has(id) ? "caught" : "unconfirmed";
    return [{ scenario, tier, profile, channel, ...(width === undefined ? {} : { width }), control, result: controlResult }];
  });
  return {
    id: descriptor.id, build: build ?? null, supported,
    bound: { state: bindingFindings.length ? "unmet" : "met", findings: bindingFindings,
      scope: "Host bindings only. Client bindings are demonstrated through the required proof channel." },
    proven: { state: evidence.size === 0 ? "not_run" : findings.length ? "unmet" : "met",
      tiers, channels: descriptor.channels, configurations, findings, ...(descriptor.gaps ? { gaps: descriptor.gaps } : {}) },
    plantedDefects,
  };
}
