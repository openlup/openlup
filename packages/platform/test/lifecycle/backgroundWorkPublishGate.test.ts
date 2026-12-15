import { describe, expect, it } from "vitest";
import {
  evaluateBackgroundWorkPublishGate,
  parseBackgroundWorkVerdict,
  type BackgroundWorkVerdict,
} from "../../src/lifecycle/index.js";
import type { StorefrontVerdict } from "../../src/lifecycle/index.js";

const EXPECTED_BUILD: StorefrontVerdict["build"] = {
  source: "ci",
  proofFile: "openlup.storefront-proof.json",
  packages: [{ name: "@openlup/platform", version: "1.14.0", integrity: "sha512-abc" }],
  clients: [{ name: "storefront", digest: "sha256:def" }],
};

function makeVerdict(overrides: Partial<BackgroundWorkVerdict> = {}): BackgroundWorkVerdict {
  return {
    formatVersion: 1,
    storeId: "store-coffee",
    profile: "node-postgres",
    buildId: "build-001",
    configDigest: "sha256:cfg1",
    build: EXPECTED_BUILD,
    provenance: "ci",
    tier: "postgres_sandbox",
    observer: "package",
    scenario: "subscription-renewal-and-recovery",
    passed: true,
    completedAt: "2099-01-15T10:00:00.000Z",
    durationMs: 4200,
    negativeControlPassed: true,
    requiredEffectsVerified: ["email", "erp-order-sync"],
    ...overrides,
  };
}

describe("evaluateBackgroundWorkPublishGate", () => {
  it("admits matched CI verdicts with negative control, required effects, and separated tier budgets", () => {
    const reportAll = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({ tier: "fixture_preview", observer: "fixture", durationMs: 950 }),
        makeVerdict({ tier: "postgres_sandbox", observer: "package", durationMs: 4200 }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      expectedStorefrontBuild: EXPECTED_BUILD,
      tiers: ["fixture_preview", "postgres_sandbox"],
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requiredEffects: ["email", "erp-order-sync"],
      maxDurationMsByTier: { fixture_preview: 30_000, postgres_sandbox: 60_000 },
    });

    expect(reportAll.ok).toBe(true);
    expect(reportAll.state).toBe("admitted");
    expect(reportAll.measuredDurationMsByTier).toEqual({
      fixture_preview: 950,
      postgres_sandbox: 4200,
    });
  });

  it("strips own __proto__ keys when parsing raw JSON verdict strings", () => {
    const raw = '{"__proto__":{"polluted":true},"formatVersion":1,"storeId":"s","profile":"p","buildId":"b","configDigest":"d","provenance":"ci","tier":"postgres_sandbox","observer":"package","scenario":"sc1","passed":true,"completedAt":"2099-01-15T10:00:00.000Z"}';
    const parsed = parseBackgroundWorkVerdict(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(Object.hasOwn(parsed.verdict, "__proto__")).toBe(false);
    }
  });

  it("refuses untrusted provenance, store/build/config mismatches, missing negative control, missing effects, and empty expected build", () => {
    const report = evaluateBackgroundWorkPublishGate({
      verdicts: [
        "{invalid-json",
        makeVerdict({
          provenance: "local",
          storeId: "other-store",
          buildId: "old-build",
          configDigest: "sha256:stale",
          observer: "store",
          build: { ...EXPECTED_BUILD, clients: [{ name: "storefront", digest: "sha256:wrong" }] },
          negativeControlPassed: false,
          durationMs: 35_000,
          requiredEffectsVerified: ["email"],
        }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      expectedStorefrontBuild: EXPECTED_BUILD,
      tiers: ["postgres_sandbox"],
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requiredEffects: ["email", "erp-order-sync"],
      maxDurationMsByTier: { postgres_sandbox: 30_000 },
    });

    expect(report.ok).toBe(false);
    expect(report.state).toBe("refused");
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("background_work_gate_verdict_invalid")).toBe(true);
    expect(codes.has("background_work_gate_provenance_untrusted")).toBe(true);
    expect(codes.has("background_work_gate_store_mismatch")).toBe(true);
    expect(codes.has("background_work_gate_build_mismatch")).toBe(true);
    expect(codes.has("background_work_gate_config_digest_mismatch")).toBe(true);
    expect(codes.has("background_work_gate_observer_untrusted")).toBe(true);
    expect(codes.has("background_work_gate_scenario_unmet")).toBe(true);
    expect(codes.has("background_work_gate_effect_unproven")).toBe(true);
    // Untrusted verdicts must not skew trusted duration measurements.
    expect(report.measuredDurationMsByTier.postgres_sandbox).toBe(0);

    const emptyBuildReport = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict()],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      expectedStorefrontBuild: { ...EXPECTED_BUILD, clients: [] },
      requiredScenarios: ["subscription-renewal-and-recovery"],
    });
    expect(emptyBuildReport.ok).toBe(false);
    expect(emptyBuildReport.findings.some((f) => f.code === "background_work_gate_build_mismatch")).toBe(true);
  });

  it("refuses duration budget overrun on a trusted passing verdict", () => {
    const report = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ durationMs: 45_000 })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      tiers: ["postgres_sandbox"],
      requiredScenarios: ["subscription-renewal-and-recovery"],
      maxDurationMsByTier: { postgres_sandbox: 30_000 },
    });

    expect(report.ok).toBe(false);
    expect(report.measuredDurationMsByTier.postgres_sandbox).toBe(45_000);
    expect(report.findings.some((f) => f.code === "background_work_gate_duration_budget_exceeded")).toBe(true);
  });

  it("refuses missing negative control even when verdict passed", () => {
    const report = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ negativeControlPassed: false })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requireNegativeControl: true,
    });

    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.code === "background_work_gate_negative_control_unmet")).toBe(true);
  });

  it("requires requiredEffects on postgres_sandbox when both tiers run, and covers edge branches", () => {
    const crossTierRefusal = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({
          tier: "fixture_preview",
          observer: "fixture",
          requiredEffectsVerified: ["email", "erp-order-sync"],
        }),
        makeVerdict({
          tier: "postgres_sandbox",
          observer: "package",
          requiredEffectsVerified: ["email"],
        }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      tiers: ["fixture_preview", "postgres_sandbox"],
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requiredEffects: ["email", "erp-order-sync"],
    });
    expect(crossTierRefusal.ok).toBe(false);
    expect(crossTierRefusal.findings.some((f) => f.code === "background_work_gate_effect_unproven")).toBe(true);

    const optOutNegativeControl = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ negativeControlPassed: false })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requireNegativeControl: false,
    });
    expect(optOutNegativeControl.ok).toBe(true);

    const failedTrusted = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ passed: false })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
    });
    expect(failedTrusted.ok).toBe(false);
    expect(failedTrusted.findings.some((f) => f.code === "background_work_gate_scenario_unmet")).toBe(true);

    const emptyScenarios = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict()],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: [],
    });
    expect(emptyScenarios.ok).toBe(false);
  });

  it("admits proofFile: null builds and refuses invalid non-string package integrity", () => {
    const nullProofBuild: StorefrontVerdict["build"] = {
      ...EXPECTED_BUILD,
      proofFile: null,
    };
    const parsedNull = parseBackgroundWorkVerdict(makeVerdict({ build: nullProofBuild }));
    expect(parsedNull.ok).toBe(true);

    const reportNull = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ build: nullProofBuild })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      expectedStorefrontBuild: nullProofBuild,
      requiredScenarios: ["subscription-renewal-and-recovery"],
    });
    expect(reportNull.ok).toBe(true);

    const badIntegrity = {
      ...makeVerdict(),
      build: {
        ...EXPECTED_BUILD,
        packages: [{ name: "@openlup/platform", version: "1.14.0", integrity: 123 }],
      },
    };
    const parsedBad = parseBackgroundWorkVerdict(badIntegrity);
    expect(parsedBad.ok).toBe(false);
    if (!parsedBad.ok) {
      expect(parsedBad.refusal.code).toBe("background_work_gate_verdict_invalid");
    }
  });

  it("uses newest verdict per (tier, scenario) and breaks equal timestamps conservatively", () => {
    const newerFailReport = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({ completedAt: "2099-01-15T10:00:00.000Z", passed: true }),
        makeVerdict({ completedAt: "2099-01-15T10:05:00.000Z", passed: false }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requiredEffects: ["email"],
    });
    expect(newerFailReport.ok).toBe(false);
    expect(newerFailReport.findings.some((f) => f.code === "background_work_gate_scenario_unmet")).toBe(true);
    expect(newerFailReport.findings.some((f) => f.code === "background_work_gate_effect_unproven")).toBe(true);

    const newerNegCtrlFail = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({ completedAt: "2099-01-15T10:00:00.000Z", passed: true, negativeControlPassed: true }),
        makeVerdict({ completedAt: "2099-01-15T10:05:00.000Z", passed: true, negativeControlPassed: false }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
    });
    expect(newerNegCtrlFail.ok).toBe(false);
    expect(newerNegCtrlFail.findings.some((f) => f.code === "background_work_gate_negative_control_unmet")).toBe(true);

    const equalTimestampTieBreak = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({ completedAt: "2099-01-15T10:00:00.000Z", passed: true }),
        makeVerdict({ completedAt: "2099-01-15T10:00:00.000Z", passed: false }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
    });
    expect(equalTimestampTieBreak.ok).toBe(false);
    expect(equalTimestampTieBreak.findings.some((f) => f.code === "background_work_gate_scenario_unmet")).toBe(true);
  });

  it("computes durationByTier after slot deduplication, refuses missing durationMs under a budget, and filters negative-control-unmet verdicts from requiredEffects", () => {
    // Retried scenario verdicts must not double-count measuredDurationMsByTier.
    const retryReport = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({ completedAt: "2099-01-15T10:00:00.000Z", durationMs: 20_000 }),
        makeVerdict({ completedAt: "2099-01-15T10:05:00.000Z", durationMs: 22_000 }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      maxDurationMsByTier: { postgres_sandbox: 30_000 },
    });
    expect(retryReport.ok).toBe(true);
    expect(retryReport.measuredDurationMsByTier.postgres_sandbox).toBe(22_000);

    // Passing verdict omitting durationMs when maxDurationMsByTier is configured must refuse.
    const missingDurationReport = evaluateBackgroundWorkPublishGate({
      verdicts: [makeVerdict({ durationMs: undefined })],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      maxDurationMsByTier: { postgres_sandbox: 30_000 },
    });
    expect(missingDurationReport.ok).toBe(false);
    expect(missingDurationReport.findings.some((f) => f.code === "background_work_gate_duration_budget_exceeded")).toBe(true);

    // Extra passing verdict with negativeControlPassed=false must not satisfy requiredEffects when requireNegativeControl !== false.
    const vacuousEffectReport = evaluateBackgroundWorkPublishGate({
      verdicts: [
        makeVerdict({
          scenario: "subscription-renewal-and-recovery",
          negativeControlPassed: true,
          requiredEffectsVerified: ["email"],
        }),
        makeVerdict({
          scenario: "extra-effect-scenario",
          negativeControlPassed: false,
          requiredEffectsVerified: ["erp-order-sync"],
        }),
      ],
      expectedStoreId: "store-coffee",
      expectedBuildId: "build-001",
      configuration: "node-postgres",
      expectedConfigDigest: "sha256:cfg1",
      requiredScenarios: ["subscription-renewal-and-recovery"],
      requiredEffects: ["email", "erp-order-sync"],
    });
    expect(vacuousEffectReport.ok).toBe(false);
    expect(vacuousEffectReport.findings.some((f) => f.code === "background_work_gate_effect_unproven")).toBe(true);
  });
});
