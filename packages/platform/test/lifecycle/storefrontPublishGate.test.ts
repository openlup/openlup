import { describe, expect, it } from "vitest";
import {
  evaluateStorefrontPublishGate,
  purchaseContinuationFlow,
  quoteSessionFlow,
  type StorefrontVerdict,
} from "../../src/lifecycle/index.js";
import { storefrontScenarios } from "../../src/storefront/testing/index.js";

const expectedBuild: StorefrontVerdict["build"] = {
  source: "ci",
  packages: [
    { name: "@openlup/core", version: "1.11.0", integrity: "sha512-AAAA" },
    { name: "@openlup/outbox", version: "1.11.0", integrity: "sha512-BBBB" },
    { name: "@openlup/platform", version: "1.11.0", integrity: "sha512-CCCC" },
  ],
  clients: [
    { name: "managed", digest: `sha256:${"a".repeat(64)}` },
    { name: "owned", digest: `sha256:${"b".repeat(64)}` },
    { name: "ownedServer", digest: `sha256:${"c".repeat(64)}` },
  ],
  proofFile: `sha256:${"d".repeat(64)}`,
};

function makeVerdict(
  scenario: string,
  tier: "fixture_preview" | "postgres_sandbox",
  width: number,
  result: "passed" | "safety_only",
  overrides: Partial<StorefrontVerdict> = {},
): StorefrontVerdict {
  const def = storefrontScenarios.find(item => item.id === scenario);
  const control: StorefrontVerdict["control"] = result === "safety_only" || !def || def.control.kind === "none"
    ? { kind: "none", negates: null, applied: false }
    : {
        kind: def.control.kind,
        ...(def.control.action ? { action: def.control.action } : {}),
        negates: scenario === "lost_response_edited_payload" ? "awaiting_payment" : def.control.negates ?? null,
        applied: true,
      };
  return {
    formatVersion: 1,
    runId: `${scenario}-${tier}-${width}`,
    completedAt: "2029-01-15T09:00:00.000Z",
    scenario,
    tier,
    profile: "supplements",
    channel: "browser_ui",
    width,
    result,
    control,
    stimulus: {},
    steps: [],
    findings: [],
    build: expectedBuild,
    harness: {
      runnerVersion: "1.11.0",
      catalogueVersion: 1,
      adapter: { kind: "default", fields: [], digest: null },
      autoProgress: [],
      observer: tier === "fixture_preview" ? "fixture" : "package",
      declaredOutcomes: [],
    },
    durations: { totalMs: 100, byPhase: {} },
    ...overrides,
  };
}

function allAdmittedVerdicts(): StorefrontVerdict[] {
  const list: StorefrontVerdict[] = [];
  for (const flow of [purchaseContinuationFlow, quoteSessionFlow]) {
    for (const tier of flow.tiers) {
      const widths = tier.widths ?? [1280];
      for (const scenario of tier.scenarios) {
        for (const width of widths) {
          list.push(makeVerdict(scenario.id, tier.id as "fixture_preview" | "postgres_sandbox", width, scenario.result));
        }
      }
    }
  }
  return list;
}

describe("evaluateStorefrontPublishGate", () => {
  it("admits complete CI verdicts backed by default adapter and trusted observers across both flows", () => {
    const report = evaluateStorefrontPublishGate({
      verdicts: allAdmittedVerdicts(),
      expectedBuild,
      configuration: "supplements",
    });
    expect(report.ok, JSON.stringify(report.findings)).toBe(true);
    expect(report.state).toBe("admitted");
    expect(report.findings).toEqual([]);
    expect(report.flows).toHaveLength(2);
  });

  it("refuses claimed build source, untrusted store observer, custom adapter, mismatched digest, and missing scenario", () => {
    const base = allAdmittedVerdicts();

    const claimed = evaluateStorefrontPublishGate({
      verdicts: base.map((v, i) => i === 0 ? { ...v, build: { ...v.build, source: "claimed" as const } } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(claimed.ok).toBe(false);
    expect(claimed.findings.some(f => f.code === "publish_gate_build_source_untrusted")).toBe(true);

    const storeObserver = evaluateStorefrontPublishGate({
      verdicts: base.map(v => v.tier === "postgres_sandbox"
        ? { ...v, harness: { ...v.harness, observer: "store" as const } } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(storeObserver.ok).toBe(false);
    expect(storeObserver.findings.some(f => f.code === "publish_gate_observer_untrusted")).toBe(true);

    const customAdapter = evaluateStorefrontPublishGate({
      verdicts: base.map((v, i) => i === 0
        ? { ...v, harness: { ...v.harness, adapter: { kind: "custom" as const, fields: ["email"], digest: `sha256:${"e".repeat(64)}` } } } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(customAdapter.ok).toBe(false);
    expect(customAdapter.findings.some(f => f.code === "publish_gate_custom_adapter_forbidden")).toBe(true);

    const wrongServerDigest = evaluateStorefrontPublishGate({
      verdicts: base,
      expectedBuild: {
        ...expectedBuild,
        clients: expectedBuild.clients.map(c => c.name === "ownedServer" ? { ...c, digest: `sha256:${"f".repeat(64)}` } : c),
      },
      configuration: "supplements",
    });
    expect(wrongServerDigest.ok).toBe(false);
    expect(wrongServerDigest.findings.some(f => f.code === "publish_gate_build_mismatch")).toBe(true);

    const missingScenario = evaluateStorefrontPublishGate({
      verdicts: base.filter(v => v.scenario !== "lost_response_reload"),
      expectedBuild,
      configuration: "supplements",
    });
    expect(missingScenario.ok).toBe(false);
    expect(missingScenario.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);
  });

  it("refuses fail-open scopes, malformed verdicts, observer mismatches, negative control gaps, width omissions, and extra slot failures", () => {
    const base = allAdmittedVerdicts();

    const emptyVerdicts = evaluateStorefrontPublishGate({ verdicts: [], expectedBuild, configuration: "supplements" });
    expect(emptyVerdicts.ok).toBe(false);
    expect(emptyVerdicts.findings).toHaveLength(29);

    for (const badInput of [
      { tiers: [] },
      { tiers: ["staging"] },
      { flows: [] },
      { flows: [{ ...purchaseContinuationFlow, supported: false }] },
    ]) {
      const scoped = evaluateStorefrontPublishGate({ verdicts: base, expectedBuild, configuration: "supplements", ...badInput });
      expect(scoped.ok).toBe(false);
      expect(scoped.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);
    }

    const malformed = evaluateStorefrontPublishGate({ verdicts: ["{not json"], expectedBuild, configuration: "supplements" });
    expect(malformed.ok).toBe(false);
    expect(malformed.findings[0]?.code).toBe("publish_gate_verdict_invalid");

    const wrongConfig = evaluateStorefrontPublishGate({ verdicts: base, expectedBuild, configuration: "other-store" });
    expect(wrongConfig.ok).toBe(false);

    const fixtureWrongObserver = evaluateStorefrontPublishGate({
      verdicts: base.map(v => v.tier === "fixture_preview"
        ? { ...v, harness: { ...v.harness, observer: "package" as const } } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(fixtureWrongObserver.ok).toBe(false);
    expect(fixtureWrongObserver.findings.find(f => f.code === "publish_gate_observer_untrusted")?.cause).toContain("Fixture-preview");

    const unappliedControl = evaluateStorefrontPublishGate({
      verdicts: base.map(v => v.scenario === "lost_response_reload"
        ? { ...v, control: { ...v.control, applied: false } } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(unappliedControl.ok).toBe(false);
    expect(unappliedControl.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);

    const vacuous = evaluateStorefrontPublishGate({
      verdicts: base.map(v => v.scenario === "lost_response_reload" ? { ...v, result: "vacuous" as const } : v),
      expectedBuild,
      configuration: "supplements",
    });
    expect(vacuous.ok).toBe(false);

    const missingNarrowWidth = evaluateStorefrontPublishGate({
      verdicts: base.filter(v => !(v.tier === "fixture_preview" && v.width === 320)),
      expectedBuild,
      configuration: "supplements",
    });
    expect(missingNarrowWidth.ok).toBe(false);

    const failedExtraSlot = evaluateStorefrontPublishGate({
      verdicts: [...base, makeVerdict("lost_response_reload", "postgres_sandbox", 320, "passed", { result: "failed" })],
      expectedBuild,
      configuration: "supplements",
    });
    expect(failedExtraSlot.ok).toBe(false);
    expect(failedExtraSlot.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);

    const mismatchPkg = evaluateStorefrontPublishGate({
      verdicts: base,
      expectedBuild: {
        ...expectedBuild,
        packages: expectedBuild.packages.map((p, i) => i === 0 ? { ...p, integrity: "sha512-WRONG" } : p),
      },
      configuration: "supplements",
    });
    expect(mismatchPkg.ok).toBe(false);
    expect(mismatchPkg.findings.some(f => f.code === "publish_gate_build_mismatch")).toBe(true);

    const mismatchProof = evaluateStorefrontPublishGate({
      verdicts: base,
      expectedBuild: { ...expectedBuild, proofFile: `sha256:${"9".repeat(64)}` },
      configuration: "supplements",
    });
    expect(mismatchProof.ok).toBe(false);
    expect(mismatchProof.findings.some(f => f.code === "publish_gate_build_mismatch")).toBe(true);

    const missingOp = evaluateStorefrontPublishGate({
      verdicts: base,
      expectedBuild,
      configuration: "supplements",
      declaredOperations: { create: "checkout.create" },
      boundOperations: [],
    });
    expect(missingOp.ok).toBe(false);

    const duplicateFailure = evaluateStorefrontPublishGate({
      verdicts: [
        ...base,
        makeVerdict("lost_response_reload", "postgres_sandbox", 1280, "passed", {
          runId: "newer-failed-run",
          completedAt: "2029-02-01T00:00:00.000Z",
          result: "failed",
        }),
      ],
      expectedBuild,
      configuration: "supplements",
    });
    expect(duplicateFailure.ok).toBe(false);
    expect(duplicateFailure.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);
  });
});
