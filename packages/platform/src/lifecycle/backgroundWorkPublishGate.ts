import { sameStorefrontBuild } from "./storefrontBuildIdentity.js";
import type { StorefrontVerdict } from "./storefrontVerdict.js";

/** Actionable finding returned when external background-work publish-gate checks refuse a release. @experimental */
export interface BackgroundWorkPublishGateFinding {
  readonly code:
    | "background_work_gate_verdict_invalid"
    | "background_work_gate_provenance_untrusted"
    | "background_work_gate_store_mismatch"
    | "background_work_gate_build_mismatch"
    | "background_work_gate_config_digest_mismatch"
    | "background_work_gate_observer_untrusted"
    | "background_work_gate_scenario_unmet"
    | "background_work_gate_negative_control_unmet"
    | "background_work_gate_effect_unproven"
    | "background_work_gate_duration_budget_exceeded"
    | (string & {});
  readonly scenario?: string;
  readonly tier?: string;
  readonly observed: string;
  readonly cause: string;
  readonly fix: string;
  readonly recheck: string;
}

/** Trusted background-work scenario verdict emitted by a verification harness. @experimental */
export interface BackgroundWorkVerdict {
  readonly formatVersion: 1;
  readonly storeId: string;
  readonly profile: string;
  readonly buildId: string;
  readonly configDigest: string;
  readonly build?: StorefrontVerdict["build"];
  readonly provenance: "ci" | "local" | (string & {});
  readonly tier: "fixture_preview" | "postgres_sandbox" | (string & {});
  readonly observer: "fixture" | "package" | "store" | (string & {});
  readonly scenario: string;
  readonly passed: boolean;
  readonly completedAt: string;
  readonly durationMs?: number;
  readonly negativeControlPassed?: boolean;
  readonly requiredEffectsVerified?: readonly string[];
}

/** Inputs evaluated by the import-free background-work publish gate. @experimental */
export interface BackgroundWorkPublishGateInput {
  readonly verdicts: readonly unknown[];
  readonly expectedStoreId: string;
  readonly expectedBuildId: string;
  readonly configuration: string;
  readonly expectedConfigDigest: string;
  readonly expectedStorefrontBuild?: StorefrontVerdict["build"];
  readonly tiers?: readonly ("fixture_preview" | "postgres_sandbox" | (string & {}))[];
  readonly requiredScenarios: readonly string[];
  readonly requiredEffects?: readonly string[];
  readonly requireNegativeControl?: boolean;
  readonly maxDurationMsByTier?: Readonly<Partial<Record<string, number>>>;
}

/** Trust-isolation and scenario-proof report for background work before publish/deploy. @experimental */
export interface BackgroundWorkPublishGateReport {
  readonly ok: boolean;
  readonly state: "admitted" | "refused";
  readonly storeId: string;
  readonly buildId: string;
  readonly configuration: string;
  readonly configDigest: string;
  readonly tiers: readonly string[];
  readonly measuredDurationMsByTier: Readonly<Record<string, number>>;
  readonly findings: readonly BackgroundWorkPublishGateFinding[];
}

const DEFAULT_GATE_TIERS = ["postgres_sandbox"] as const;

function trustedObserverForTier(tier: string): "fixture" | "package" | undefined {
  if (tier === "fixture_preview") return "fixture";
  if (tier === "postgres_sandbox") return "package";
  return undefined;
}

function stripProtoKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripProtoKeys);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      if (key === "__proto__") continue;
      clean[key] = stripProtoKeys(record[key]);
    }
    return clean;
  }
  return value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidBuild(raw: unknown): raw is StorefrontVerdict["build"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.source) || !(r.proofFile === null || isNonEmptyString(r.proofFile))) return false;
  if (!Array.isArray(r.packages) || !Array.isArray(r.clients)) return false;
  const validPackages = r.packages.every((pkg) => {
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return false;
    const p = pkg as Record<string, unknown>;
    return isNonEmptyString(p.name)
      && isNonEmptyString(p.version)
      && (p.integrity === undefined || isNonEmptyString(p.integrity));
  });
  const validClients = r.clients.every((cli) => {
    if (!cli || typeof cli !== "object" || Array.isArray(cli)) return false;
    const c = cli as Record<string, unknown>;
    return isNonEmptyString(c.name) && isNonEmptyString(c.digest);
  });
  return validPackages && validClients;
}

/**
 * Parse and validate one background-work verdict without trusting unknown prototypes.
 *
 * @experimental
 */
export function parseBackgroundWorkVerdict(raw: unknown):
  | { readonly ok: true; readonly verdict: BackgroundWorkVerdict }
  | { readonly ok: false; readonly refusal: BackgroundWorkPublishGateFinding } {
  const invalid = (observed: string): { readonly ok: false; readonly refusal: BackgroundWorkPublishGateFinding } => ({
    ok: false,
    refusal: {
      code: "background_work_gate_verdict_invalid",
      observed,
      cause: "An external background-work publish gate accepts only formatVersion 1 JSON verdicts.",
      fix: "Regenerate the background-work verification verdict using the trusted runner.",
      recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
    },
  });

  let parsedRaw: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsedRaw = JSON.parse(raw);
    } catch {
      return invalid("Malformed JSON background-work verdict string.");
    }
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return invalid("Background-work verdict must be a JSON object.");
  }

  const clean = stripProtoKeys(parsedRaw) as Record<string, unknown>;
  if (clean.formatVersion !== 1) return invalid(`Unsupported background-work verdict formatVersion: ${String(clean.formatVersion)}.`);
  if (!isNonEmptyString(clean.storeId)) return invalid("Missing non-empty verdict.storeId.");
  if (!isNonEmptyString(clean.profile)) return invalid("Missing non-empty verdict.profile.");
  if (!isNonEmptyString(clean.buildId)) return invalid("Missing non-empty verdict.buildId.");
  if (!isNonEmptyString(clean.configDigest)) return invalid("Missing non-empty verdict.configDigest.");
  if (!isNonEmptyString(clean.provenance)) return invalid("Missing non-empty verdict.provenance.");
  if (!isNonEmptyString(clean.tier)) return invalid("Missing non-empty verdict.tier.");
  if (!isNonEmptyString(clean.observer)) return invalid("Missing non-empty verdict.observer.");
  if (!isNonEmptyString(clean.scenario)) return invalid("Missing non-empty verdict.scenario.");
  if (typeof clean.passed !== "boolean") return invalid("verdict.passed must be boolean.");
  if (!isNonEmptyString(clean.completedAt) || !Number.isFinite(Date.parse(clean.completedAt))) {
    return invalid("Missing or invalid ISO timestamp verdict.completedAt.");
  }
  if (clean.durationMs !== undefined && (typeof clean.durationMs !== "number" || !Number.isFinite(clean.durationMs) || clean.durationMs < 0)) {
    return invalid("verdict.durationMs must be a non-negative finite number.");
  }
  if (clean.negativeControlPassed !== undefined && typeof clean.negativeControlPassed !== "boolean") {
    return invalid("verdict.negativeControlPassed must be boolean.");
  }
  if (clean.requiredEffectsVerified !== undefined && (!Array.isArray(clean.requiredEffectsVerified) || !clean.requiredEffectsVerified.every(isNonEmptyString))) {
    return invalid("verdict.requiredEffectsVerified must be an array of non-empty strings.");
  }
  if (clean.build !== undefined && !isValidBuild(clean.build)) {
    return invalid("verdict.build does not match the storefront build identity shape.");
  }

  return {
    ok: true,
    verdict: clean as unknown as BackgroundWorkVerdict,
  };
}

/**
 * Evaluate externally collected background-work verdicts against store, build identity,
 * configuration digest, trusted observer provenance, required scenarios/effects, and separate
 * per-tier timing budgets without importing composition or scheduler code.
 *
 * @experimental
 */
export function evaluateBackgroundWorkPublishGate(
  input: BackgroundWorkPublishGateInput,
): BackgroundWorkPublishGateReport {
  const tiers = [...new Set(input.tiers ?? DEFAULT_GATE_TIERS)];
  const selectedTiers = new Set<string>(tiers);
  const findings: BackgroundWorkPublishGateFinding[] = [];
  const validVerdicts: BackgroundWorkVerdict[] = [];

  for (const raw of input.verdicts) {
    const parsed = parseBackgroundWorkVerdict(raw);
    if (!parsed.ok) {
      findings.push(parsed.refusal);
      continue;
    }
    validVerdicts.push(parsed.verdict);
  }

  const scopedVerdicts = validVerdicts.filter(
    (v) => v.profile === input.configuration && selectedTiers.has(v.tier),
  );

  const latestBySlot = new Map<string, BackgroundWorkVerdict>();
  const durationByTier: Record<string, number> = {};
  for (const tier of tiers) durationByTier[tier] = 0;

  for (const verdict of scopedVerdicts) {
    const place = `${verdict.scenario} at ${verdict.tier}`;
    let verdictTrusted = true;

    if (verdict.provenance !== "ci") {
      verdictTrusted = false;
      findings.push({
        code: "background_work_gate_provenance_untrusted",
        scenario: verdict.scenario,
        tier: verdict.tier,
        observed: `${place} recorded provenance=${verdict.provenance}.`,
        cause: "An external background-work publish gate requires trusted CI runner provenance.",
        fix: "Collect verdicts from the trusted CI verification runner.",
        recheck: `Rerun the ${verdict.tier} gate for ${verdict.scenario}.`,
      });
    }
    if (verdict.storeId !== input.expectedStoreId) {
      verdictTrusted = false;
      findings.push({
        code: "background_work_gate_store_mismatch",
        scenario: verdict.scenario,
        tier: verdict.tier,
        observed: `${place} proved storeId=${verdict.storeId} instead of ${input.expectedStoreId}.`,
        cause: "Verification evidence belongs to a different store identity.",
        fix: `Regenerate verification verdicts targeting storeId=${input.expectedStoreId}.`,
        recheck: "Rerun `evaluateBackgroundWorkPublishGate` with store-matched verdicts.",
      });
    }
    if (verdict.buildId !== input.expectedBuildId) {
      verdictTrusted = false;
      findings.push({
        code: "background_work_gate_build_mismatch",
        scenario: verdict.scenario,
        tier: verdict.tier,
        observed: `${place} proved buildId=${verdict.buildId} instead of ${input.expectedBuildId}.`,
        cause: "Code or artifact identity changed after the verdict was collected.",
        fix: `Re-verify build ${input.expectedBuildId} before publishing.`,
        recheck: "Rerun `evaluateBackgroundWorkPublishGate` against the current buildId.",
      });
    }
    if (input.expectedStorefrontBuild) {
      if (
        !input.expectedStorefrontBuild.clients.length
        || !input.expectedStorefrontBuild.packages.length
        || !verdict.build
        || !sameStorefrontBuild(verdict.build, input.expectedStorefrontBuild)
      ) {
        verdictTrusted = false;
        findings.push({
          code: "background_work_gate_build_mismatch",
          scenario: verdict.scenario,
          tier: verdict.tier,
          observed: `${place} is missing or mismatched against expectedStorefrontBuild.`,
          cause: "Paired storefront and background-work publish gates require identical client/package build identity.",
          fix: "Collect background-work and storefront verdicts from the same build artifacts.",
          recheck: "Rerun `evaluateBackgroundWorkPublishGate` with aligned build identity.",
        });
      }
    }
    if (verdict.configDigest !== input.expectedConfigDigest) {
      verdictTrusted = false;
      findings.push({
        code: "background_work_gate_config_digest_mismatch",
        scenario: verdict.scenario,
        tier: verdict.tier,
        observed: `${place} proved configDigest=${verdict.configDigest} instead of ${input.expectedConfigDigest}.`,
        cause: "Store job projection or runtime configuration changed since proof collection.",
        fix: "Re-run verification against the current `definitionDigest` / `configDigest`.",
        recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
      });
    }

    const expectedObserver = trustedObserverForTier(verdict.tier);
    if (!expectedObserver || verdict.observer !== expectedObserver) {
      verdictTrusted = false;
      findings.push({
        code: "background_work_gate_observer_untrusted",
        scenario: verdict.scenario,
        tier: verdict.tier,
        observed: `${place} reported observer=${verdict.observer}${expectedObserver ? ` instead of ${expectedObserver}` : ` for unknown tier ${verdict.tier}`}.`,
        cause: "Publish gate tiers admit only package-controlled observer verdicts.",
        fix: expectedObserver
          ? `Run ${verdict.tier} proof using observer=${expectedObserver}.`
          : "Restrict gate tiers to fixture_preview or postgres_sandbox.",
        recheck: `Rerun the ${verdict.tier} gate for ${verdict.scenario}.`,
      });
    }

    if (verdictTrusted) {
      const slotKey = JSON.stringify([verdict.tier, verdict.scenario]);
      const prev = latestBySlot.get(slotKey);
      if (!prev) {
        latestBySlot.set(slotKey, verdict);
      } else {
        const nextMs = Date.parse(verdict.completedAt);
        const prevMs = Date.parse(prev.completedAt);
        const tieBreaksConservatively = nextMs === prevMs
          && (!verdict.passed || (prev.passed && verdict.negativeControlPassed !== true));
        if (nextMs > prevMs || tieBreaksConservatively) {
          latestBySlot.set(slotKey, verdict);
        }
      }
    }
  }

  for (const verdict of latestBySlot.values()) {
    if (verdict.durationMs !== undefined) {
      durationByTier[verdict.tier] = (durationByTier[verdict.tier] ?? 0) + verdict.durationMs;
    }
  }

  const newestTrustedPassing = [...latestBySlot.values()].filter((v) => v.passed);

  if (tiers.length === 0 || input.requiredScenarios.length === 0) {
    findings.push({
      code: "background_work_gate_scenario_unmet",
      observed: tiers.length === 0 ? "No gate tiers selected." : "No required background-work scenarios provided.",
      cause: "Publish gate must require at least one tier and one scenario proof.",
      fix: "Provide non-empty tiers and requiredScenarios.",
      recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
    });
  }

  for (const tier of tiers) {
    const budgetMs = input.maxDurationMsByTier && Object.hasOwn(input.maxDurationMsByTier, tier)
      ? input.maxDurationMsByTier[tier]
      : undefined;
    if (budgetMs !== undefined && (!Number.isFinite(budgetMs) || budgetMs < 0 || (durationByTier[tier] ?? 0) > budgetMs)) {
      findings.push({
        code: "background_work_gate_duration_budget_exceeded",
        tier,
        observed: `Tier ${tier} measured duration (${durationByTier[tier]}ms) exceeded or violated budget (${String(budgetMs)}ms).`,
        cause: "Verification duration for this tier breached its separated latency budget (or budget was invalid).",
        fix: `Keep ${tier} loop within a finite non-negative budget and measure heavier database/sandbox tiers separately.`,
        recheck: "Rerun timed verification for this tier.",
      });
    }
    if (budgetMs !== undefined) {
      for (const verdict of latestBySlot.values()) {
        if (verdict.tier === tier && verdict.passed && verdict.durationMs === undefined) {
          findings.push({
            code: "background_work_gate_duration_budget_exceeded",
            tier,
            scenario: verdict.scenario,
            observed: `Passing verdict for "${verdict.scenario}" in tier "${tier}" omitted durationMs while maxDurationMsByTier[${tier}]=${budgetMs}ms is configured.`,
            cause: "Omitting durationMs on a passing verdict cannot bypass tier latency budget enforcement.",
            fix: `Record finite non-negative durationMs on every ${tier} verdict when maxDurationMsByTier is configured.`,
            recheck: "Rerun timed verification for this tier.",
          });
        }
      }
    }

    for (const scenario of input.requiredScenarios) {
      const latest = latestBySlot.get(JSON.stringify([tier, scenario]));
      if (!latest || !latest.passed) {
        findings.push({
          code: "background_work_gate_scenario_unmet",
          tier,
          scenario,
          observed: !latest
            ? `Missing trusted verdict for scenario "${scenario}" in tier "${tier}".`
            : `Newest trusted verdict (${latest.completedAt}) for scenario "${scenario}" in tier "${tier}" has passed=false.`,
          cause: "Scenario did not pass, was absent, or failed build/store/digest/observer trust checks.",
          fix: `Execute scenario "${scenario}" on tier "${tier}" for store ${input.expectedStoreId}, build ${input.expectedBuildId}.`,
          recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
        });
        continue;
      }
      if (input.requireNegativeControl !== false && latest.negativeControlPassed !== true) {
        findings.push({
          code: "background_work_gate_negative_control_unmet",
          tier,
          scenario,
          observed: `Newest trusted verdict (${latest.completedAt}) for "${scenario}" in tier "${tier}" has no passing negative control.`,
          cause: "Without negative control confirmation, a passing test may pass vacuously.",
          fix: `Run and record negativeControlPassed=true for "${scenario}".`,
          recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
        });
      }
    }
  }

  if (input.requiredEffects?.length) {
    const requireRuntimeEffectProof = selectedTiers.has("postgres_sandbox");
    const requireNegativeControl = input.requireNegativeControl !== false;
    const effectPool = newestTrustedPassing.filter((v) =>
      (!requireRuntimeEffectProof || v.tier === "postgres_sandbox")
      && (!requireNegativeControl || v.negativeControlPassed === true),
    );
    const verifiedEffects = new Set<string>();
    for (const verdict of effectPool) {
      for (const eff of verdict.requiredEffectsVerified ?? []) {
        verifiedEffects.add(eff);
      }
    }
    for (const effect of input.requiredEffects) {
      if (!verifiedEffects.has(effect)) {
        findings.push({
          code: "background_work_gate_effect_unproven",
          ...(requireRuntimeEffectProof ? { tier: "postgres_sandbox" } : {}),
          observed: `Required effect "${effect}" has no trusted passing ${requireRuntimeEffectProof ? "postgres_sandbox " : ""}verification verdict.`,
          cause: "Shared-event or store-declared side effects must all be proven active before publish.",
          fix: `Include "${effect}" in requiredEffectsVerified of a passing trusted${requireRuntimeEffectProof ? " postgres_sandbox" : ""} verdict.`,
          recheck: "Rerun `evaluateBackgroundWorkPublishGate`.",
        });
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    state: ok ? "admitted" : "refused",
    storeId: input.expectedStoreId,
    buildId: input.expectedBuildId,
    configuration: input.configuration,
    configDigest: input.expectedConfigDigest,
    tiers,
    measuredDurationMsByTier: durationByTier,
    findings,
  };
}
