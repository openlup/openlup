import { describe, expect, it } from "vitest";
import type { ReadinessInput } from "@openlup/core/readiness";
import { verifyApp } from "../../src/lifecycle/appVerification.js";
import {
  checkoutGoalSchema,
  evaluateCheckoutGoal,
  evaluateStorefrontPublishGate,
  storefrontFlows,
  storefrontScenarioResult,
  type CheckoutGoal,
  purchaseContinuationFlow,
  quoteSessionFlow,
  type StorefrontVerdict,
} from "../../src/lifecycle/index.js";
import { describeStorefrontVerification } from "../../src/lifecycle/storefrontVerification.js";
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

  describe("a store that sells only subscriptions", () => {
    // Its usable quote always asks for recurring consent, so the controls of the one-time scenarios negate that state.
    const oneTime = allAdmittedVerdicts();
    const subscription = oneTime.map(verdict => verdict.control.negates === "quote_ready"
      ? { ...verdict, control: { ...verdict.control, negates: "consent_required" } } : verdict);
    const gate = (verdicts: readonly StorefrontVerdict[], purchaseModes?: readonly string[]) =>
      evaluateStorefrontPublishGate({ verdicts, expectedBuild, configuration: "supplements", ...(purchaseModes ? { purchaseModes } : {}) });

    it("is admitted on its own form of the control and refused on the one-time form", () => {
      expect(subscription).not.toEqual(oneTime);
      expect(gate(subscription, ["subscription"]).findings).toEqual([]);
      expect(gate(oneTime, ["subscription"]).ok).toBe(false);
    });

    it.each([{}, { purchaseModes: [] }, { purchaseModes: ["one_time"] }, { purchaseModes: ["one_time", "subscription"] }, { purchaseModes: ["subscription", "future_mode"] }])(
      "does not lend its form to any other store: %j", ({ purchaseModes }: { purchaseModes?: readonly string[] }) => {
        const refused = gate(subscription, purchaseModes);
        expect(refused.ok).toBe(false);
        for (const finding of refused.findings) expect(finding.cause).toContain("negating quote_ready");
        expect(gate(oneTime, purchaseModes).ok).toBe(true);
      });

    it("is judged by its own configuration in the general verification", () => {
      const controls = (purchaseModes: Record<string, readonly string[]>) => describeStorefrontVerification({
        configurations: ["supplements"], purchaseModes, build: expectedBuild, judgedVerdicts: subscription,
      }).flows.flatMap(flow => flow.proven.findings).filter(finding => finding.cause.includes("negating quote_ready"));
      expect(controls({ supplements: ["subscription"] })).toEqual([]);
      expect(controls({ other: ["subscription"] }).length).toBeGreaterThan(0);
      expect(controls({ supplements: ["one_time", "subscription"] }).length).toBeGreaterThan(0);
    });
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

    const singleScenario = base.filter(v => v.scenario === "lost_response_reload");
    expect(singleScenario.length).toBeGreaterThan(0);
    const partial = evaluateStorefrontPublishGate({ verdicts: singleScenario, expectedBuild, configuration: "supplements" });
    expect(partial.ok).toBe(false);
    expect(partial.findings.some(f => f.code === "publish_gate_flow_unmet")).toBe(true);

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

describe("opt-in checkout goal", () => {
  const goal = {
    configuration: "supplements", client: "managed", cadenceDays: 56,
    lines: [{ sku: "A", mode: "subscription", quantity: 1 }],
  } as const satisfies CheckoutGoal;
  const once = { configuration: goal.configuration, client: goal.client,
    lines: [{ sku: "A", mode: "one_time", quantity: 1 }] } as const satisfies CheckoutGoal;
  const mixed: CheckoutGoal = { ...goal, lines: [...goal.lines, ...once.lines] };
  const operations = [...new Set(storefrontFlows.flatMap(flow => flow.operations))];
  const host = {
    checkoutClient: goal.client, checkoutInventoryComplete: true,
    checkoutSelection: { accepted: true, configuration: goal.configuration, lines: goal.lines, cadenceDays: goal.cadenceDays },
    boundOperations: operations, declaredOperations: Object.fromEntries(operations.map(id => [id, "host.ts"])),
  };
  const input = {
    ...host, configurations: [goal.configuration], build: expectedBuild,
  };
  const gate = { ...host, configuration: goal.configuration, expectedBuild, checkoutGoal: goal };
  const purchaseCases = ["disclosures_and_consent", "price_changed", "paid_pending_activation"];

  function fullEvidence() {
    const purchases = purchaseCases.map(scenario => {
      const paid = scenario === "paid_pending_activation" ? 1 : 0;
      return makeVerdict(scenario, "postgres_sandbox", 1280, "passed", {
        purchaseEvidence: {
          client: "managed", purchaseMode: "subscription", lines: [{ sku: "A", quantity: 1 }],
          cadenceDays: 56, currency: "XTS", quotedMinor: 100, displayedMinor: 100, consentRequired: true,
          ...(scenario === "price_changed" ? { previousQuotedMinor: 90, previousDisplayedMinor: 90 } : {}),
          ...(paid ? { submittedMinor: 100, orderMinor: 100, settledMinor: 100, pendingCaptures: 1, completedCaptures: 1,
            activations: 1, acceptances: 1, termsMatch: true } : {}),
        },
        steps: [{ index: 0, run: "clean", phase: "settle", action: null, expectedAnchor: null, observedAnchors: [], path: null,
          elapsedMs: 1, commands: [], ledger: { orders: paid, payableOrders: 0, holds: 0, attempts: paid, captures: paid } }],
      });
    });
    return [...allAdmittedVerdicts(), ...purchases];
  }

  const mixedV2 = { ...mixed, schemaVersion: 2, lines: [{ lineKey: "single", sku: "A", mode: "one_time", quantity: 2 },
    { lineKey: "repeat", sku: "A", mode: "subscription", quantity: 1 }] } as const;
  const checkoutSelection = { ...host.checkoutSelection, schemaVersion: 2, lines: mixedV2.lines } as const;
  const v2Host = { ...input, checkoutSelection }, v2Gate = { ...gate, checkoutSelection, checkoutGoal: mixedV2 };
  function mixedProof() {
    const verdicts = fullEvidence();
    for (const verdict of verdicts) {
      if (!verdict.purchaseEvidence) continue;
      const renewals = ([2, 3] as const).map(cycle => ({ cycle, lines: [{ sku: "A", quantity: 1 }],
        quotedMinor: 40, settledMinor: 40, captures: 1, cadenceDays: 56 }));
      verdict.purchaseEvidence = { ...verdict.purchaseEvidence, schemaVersion: 2, lines: [...mixedV2.lines],
        ...(verdict.scenario === "paid_pending_activation" ? { renewals } : {}) };
    }
    return verdicts;
  }

  it("recognizes the explicit line-key contract and refuses unknown versions or ambiguous lines", () => {
    expect(checkoutGoalSchema.safeParse(mixedV2).success).toBe(true);
    const [first, second] = mixedV2.lines;
    for (const invalid of [{ ...mixedV2, schemaVersion: 3 }, { ...mixedV2, schemaVersion: undefined },
      { ...mixedV2, lines: mixed.lines }, { ...mixedV2, lines: [first, { ...second, lineKey: first.lineKey }] },
      { ...mixedV2, lines: [{ ...first, mode: second.mode }, second] }, { ...mixedV2, lines: [{ ...second, lineKey: "bad key" }] },
      { ...mixedV2, cadenceDays: 3661 }, { ...mixedV2, lines: [{ ...second, quantity: 100 }] }]) {
      expect(checkoutGoalSchema.safeParse(invalid).success).toBe(false);
    }
  });

  function expectSelectionRefusal(requested: CheckoutGoal, malformed: unknown) {
    const checkoutSelection = malformed as typeof host.checkoutSelection;
    const verdicts = requested.schemaVersion === 2 ? mixedProof() : fullEvidence();
    const assessment = evaluateCheckoutGoal(requested, { ...input, checkoutSelection, judgedVerdicts: verdicts });
    const published = evaluateStorefrontPublishGate({ ...gate, checkoutGoal: requested, checkoutSelection, verdicts });
    expect(assessment.ok).toBe(false);
    expect(assessment.findings.map(row => row.code)).toContain("checkout_selection_refused");
    expect(published.ok).toBe(false);
    expect(published.checkoutGoal?.findings).toEqual(assessment.findings);
  }

  it("refuses array-like host lines and malformed groups on otherwise proven purchases", () => {
    expectSelectionRefusal(goal, { ...host.checkoutSelection, lines: { ...goal.lines, length: 1 } });
    expectSelectionRefusal(mixedV2, { ...checkoutSelection, lines: { ...mixedV2.lines, length: 2 } });
    for (const groups of [null, { repeat: 56 }, { cadenceDays: 56, lineKeys: ["repeat"] }]) {
      expectSelectionRefusal(mixedV2, { ...checkoutSelection, groups });
    }
  });

  it("compares the expected total with the actual paid purchase, including currency", () => {
    const verdicts = mixedProof();
    const expectedTotal = { amountMinor: 100, currency: "XTS" };
    const exact = { ...mixedV2, expectedTotal };
    const review = (amount: typeof expectedTotal) => evaluateCheckoutGoal({ ...exact, expectedTotal: amount },
      { ...v2Host, judgedVerdicts: verdicts });
    expect(review(expectedTotal).ok).toBe(true);
    for (const wrong of [{ ...expectedTotal, amountMinor: 99 }, { ...expectedTotal, amountMinor: 101 }, { ...expectedTotal, currency: "USD" }]) {
      const report = review(wrong);
      expect(report.ok).toBe(false);
      expect(report.findings.some(row => row.cause.includes("100 XTS"))).toBe(true);
      expect(evaluateStorefrontPublishGate({ ...v2Gate, checkoutGoal: { ...exact, expectedTotal: wrong }, verdicts }).ok).toBe(false);
    }
    const single = { ...once, schemaVersion: 2, lines: [{ ...once.lines[0], lineKey: "single" }], expectedTotal } as const;
    expect(checkoutGoalSchema.safeParse(single).success).toBe(false);
  });

  it("distinguishes an admitted box from a different selection or missing component evidence", () => {
    const choices = [{ sku: "A", quantity: 2 }, { sku: "B", quantity: 4 }];
    const box = { lineKey: "repeat", bundle: { code: "PICK", choices }, quantity: 1, mode: "subscription" } as const;
    const requested = { ...mixedV2, lines: [mixedV2.lines[0], box] };
    const verdicts = mixedProof();
    const accepted = { ...checkoutSelection, lines: requested.lines };
    const report = evaluateCheckoutGoal(requested, { ...v2Host, checkoutSelection: accepted, judgedVerdicts: verdicts });
    expect(report.ok).toBe(false);
    expect(report.findings.map(row => row.code)).toContain("checkout_bundle_unproven");
    expect(report.findings.map(row => row.code)).not.toContain("checkout_selection_refused");
    expect(report.requirements.every(row => row.configuration === "bound" && row.action !== "ready")).toBe(true);
    expect(evaluateStorefrontPublishGate({ ...v2Gate, checkoutSelection: accepted, checkoutGoal: requested, verdicts }).ok).toBe(false);
    const fixed = { ...box, bundle: { code: "FIXED" } };
    const fixedGoal = { ...requested, lines: [mixedV2.lines[0], fixed] };
    for (const choices of [null, { A: 2 }]) {
      expectSelectionRefusal(fixedGoal, { ...accepted, lines: [mixedV2.lines[0], { ...fixed, bundle: { code: "FIXED", choices } }] });
    }
    expectSelectionRefusal(requested, { ...accepted, lines: [mixedV2.lines[0],
      { ...box, bundle: { code: "PICK", choices: { ...choices, length: 2 } } }] });
    for (const changed of [{ code: "OTHER", choices }, { code: "PICK" }, { code: "PICK", choices: [...choices].reverse() }]) {
      const checkoutSelection = { ...accepted, lines: [requested.lines[0]!, { ...box, bundle: changed }] };
      expect(evaluateCheckoutGoal(requested, { ...v2Host, checkoutSelection }).findings.map(row => row.code))
        .toContain("checkout_selection_refused");
    }
    for (const invalid of [{ ...box, sku: "A" }, { ...box, bundle: { code: "PICK", choices: [] } },
      { ...box, bundle: { code: "PICK", choices: [...choices, choices[0]] } }]) {
      expect(checkoutGoalSchema.safeParse({ ...requested, lines: [invalid] }).success).toBe(false);
    }
  });

  it("does not apply single-plan evidence to grouped lines or an automatic discount", () => {
    const lines = [...mixedV2.lines, { ...mixedV2.lines[1], sku: "B", lineKey: "later" }];
    const groups = [{ cadenceDays: 56, lineKeys: ["repeat"] }, { cadenceDays: 112, lineKeys: ["later"] }];
    const grouped = { ...mixedV2, groups, lines };
    const admitted = { ...checkoutSelection, lines, groups };
    const report = evaluateCheckoutGoal(grouped, { ...v2Host, checkoutSelection: admitted, judgedVerdicts: mixedProof() });
    expect(report.ok).toBe(false);
    expect(report.findings.map(row => row.code)).toContain("checkout_groups_unproven");
    expect(report.findings.map(row => row.code)).not.toContain("checkout_selection_refused");
    expect(evaluateCheckoutGoal({ ...mixedV2, lines }, { ...v2Host, checkoutSelection: admitted }).findings.map(row => row.code))
      .toContain("checkout_selection_refused");
    expectSelectionRefusal(grouped, { ...admitted, groups: { ...groups, length: 2 } });
    for (const lineKeys of [null, { 0: "repeat", length: 1 }]) {
      expectSelectionRefusal(grouped, { ...admitted, groups: [{ ...groups[0], lineKeys }, groups[1]] });
    }
    for (const bad of [groups.slice(1), [...groups].reverse(), [groups[0], { ...groups[1], lineKeys: ["repeat"] }]]) {
      expect(checkoutGoalSchema.safeParse({ ...grouped, groups: bad }).success).toBe(false);
    }
    const promotion = evaluateCheckoutGoal({ ...mixedV2, capabilities: ["mixed_extra"] }, { ...v2Host, judgedVerdicts: mixedProof() });
    expect(promotion.ok).toBe(false);
    expect(promotion.findings.some(row => row.code === "checkout_promotion_unproven" && row.file === "owned/store.config.ts")).toBe(true);
  });

  it("allows extra preview runs without crediting them as required database evidence", () => {
    const extras = ["decline_retry", "reload_pending_attempt"].flatMap(id =>
      [320, 1280].map(width => makeVerdict(id, "fixture_preview", width, "passed")));
    const verdicts = [...mixedProof(), ...extras];
    const assess = (rows: StorefrontVerdict[]) => evaluateCheckoutGoal(mixedV2, { ...v2Host, judgedVerdicts: rows });
    expect(assess(verdicts)).toEqual(assess(mixedProof()));
    expect(evaluateStorefrontPublishGate({ ...v2Gate, verdicts }).ok).toBe(true);
    for (const id of ["decline_retry", "reload_pending_attempt"]) {
      const missing = verdicts.filter(row => row.tier !== "postgres_sandbox" || row.scenario !== id);
      expect(assess(missing).ok).toBe(false);
      expect(evaluateStorefrontPublishGate({ ...v2Gate, verdicts: missing }).ok).toBe(false);
    }
  });

  it("limits the mixed assessment to the observed v2 profile, retaining every publish gate control", () => {
    const verdicts = mixedProof();
    const verification = describeStorefrontVerification({ ...v2Host, judgedVerdicts: verdicts }, mixedV2);
    expect(verification.checkoutGoal).toMatchObject({ ok: true, scope: "local_profile", requirements: expect.arrayContaining([
      expect.objectContaining({ id: "mixed_purchase_modes_per_order", support: "local_only", proof: "proven", action: "ready" }),
    ]) });
    expect(verification.sellStatus.capabilities.find(row => row.id === "mixed_purchase_modes_per_order"))
      .toMatchObject({ level: "local_only", hostBinding: "bound", proof: "proven" });
    const pass = evaluateStorefrontPublishGate({ ...v2Gate, verdicts });
    expect(pass.ok, JSON.stringify(pass.findings)).toBe(true);
    expect(pass.checkoutGoal).toEqual(verification.checkoutGoal);
    for (const patch of [
      { checkoutGoal: mixed }, { checkoutSelection: { accepted: true } }, { checkoutSelection: { ...checkoutSelection, accepted: false } },
      { checkoutGoal: { ...mixedV2, capabilities: ["unsupported_feature"] } }, { boundOperations: [] }, { tiers: ["postgres_sandbox"] },
      { verdicts: fullEvidence() }, { verdicts: verdicts.map(row => ({ ...row, build: { ...row.build, source: "claimed" } })) },
      { verdicts: verdicts.filter(row => row.scenario !== "price_changed") }, { configuration: "other-profile" },
    ]) expect(evaluateStorefrontPublishGate({ ...v2Gate, verdicts, ...patch }).ok).toBe(false);
  });

  it("requires the same source lines and two matching renewals even for equal SKUs", () => {
    const verdicts = mixedProof();
    const paid = verdicts.find(row => row.scenario === "paid_pending_activation" && row.purchaseEvidence)!;
    const purchase = paid.purchaseEvidence!, [first, second] = purchase.renewals!;
    for (const patch of [
      { schemaVersion: undefined }, { schemaVersion: 3 }, { termsMatch: false }, { lines: [...mixedV2.lines].reverse() },
      { lines: mixedV2.lines.map(line => ({ ...line, mode: "subscription" })) },
      { lines: mixedV2.lines.map(line => ({ ...line, lineKey: line.lineKey + "-new" })) },
      { renewals: undefined }, { renewals: [first] }, { renewals: [first, first] },
      ...[{ lines: [{ sku: "A", quantity: 3 }] }, { lines: [...second!.lines, { sku: "B", quantity: 1 }] },
        { captures: 2 }, { settledMinor: 39 }, { quotedMinor: 0, settledMinor: 0 }, { cadenceDays: 28 }]
        .map(change => ({ renewals: [first, { ...second, ...change }] })),
    ]) {
      const bad = verdicts.map(row => row === paid ? { ...row, purchaseEvidence: { ...purchase, ...patch } } : row);
      expect(evaluateCheckoutGoal(mixedV2, { ...v2Host, judgedVerdicts: bad }).ok, JSON.stringify(patch)).toBe(false);
      expect(evaluateStorefrontPublishGate({ ...v2Gate, verdicts: bad }).ok).toBe(false);
    }
  });

  it("uses registry expectations even for an individually selected supplemental scenario", () => {
    expect(storefrontScenarioResult("client_action_pending_reload_return", "fixture_preview")).toBe("passed");
    expect(storefrontScenarioResult("duplicate_submit", "postgres_sandbox")).toBe("safety_only");
    expect(storefrontScenarioResult("price_changed", "postgres_sandbox", goal)).toBe("passed");
    expect(storefrontScenarioResult("unknown", "postgres_sandbox")).toBeUndefined();
    expect(storefrontScenarioResult("duplicate_submit", "unknown")).toBeUndefined();
    expect(storefrontFlows).toEqual([purchaseContinuationFlow, quoteSessionFlow]);
  });

  it("requires cadence for every subscription, forbids one-time cadence and diagnoses the mixed order independently", () => {
    for (const selection of [once, goal, mixed]) expect(checkoutGoalSchema.safeParse(selection).success).toBe(true);
    for (const selection of [{ ...once, cadenceDays: 28 }, { ...goal, cadenceDays: undefined }, { ...mixed, cadenceDays: undefined },
      { ...once, lines: [] }, { ...goal, lines: [{ ...goal.lines[0], price: 10 }] }]) {
      expect(checkoutGoalSchema.safeParse(selection).success).toBe(false);
    }
    const report = evaluateCheckoutGoal(mixed, { ...input, judgedVerdicts: fullEvidence() });
    expect(report.ok).toBe(false);
    expect(report.findings[0]?.code).toBe("checkout_mixed_purchase_modes_unsupported");
    expect(report.requirements.find(row => row.id === "mixed_purchase_modes_per_order")?.action).toBe("change_platform");
    expect(evaluateCheckoutGoal({ ...goal, capabilities: ["embedded_card_element"] }).requirements.at(-1)?.action).toBe("extend_app");
    expect(evaluateCheckoutGoal({ ...goal, capabilities: ["unknown"] }).requirements.at(-1)?.action).toBe("unknown");
    expect(evaluateCheckoutGoal(goal).findings.some(row => row.code === "checkout_inventory_incomplete")).toBe(true);
  });

  it("requires actual bindings and a complete judged observation for both verification and publication", () => {
    const verdicts = fullEvidence();
    const assessment = evaluateCheckoutGoal(goal, { ...input, judgedVerdicts: verdicts });
    expect(assessment.ok, JSON.stringify(assessment.findings)).toBe(true);
    expect(assessment.requirements.map(row => row.proof)).toEqual(["proven", "proven"]);
    const verification = describeStorefrontVerification({ ...input, judgedVerdicts: verdicts }, goal);
    expect(verification.checkoutGoal).toEqual(assessment);
    expect(verification.sellStatus.capabilities.find(row => row.id === "recurring_consent_evidence")?.proof).toBe("proven");
    const published = evaluateStorefrontPublishGate({ ...gate, verdicts });
    expect(published.checkoutGoal).toEqual(assessment);
    expect(published.ok).toBe(true);
    expect(evaluateCheckoutGoal(goal, { ...input, verdicts }).ok).toBe(false);
    const { checkoutSelection: _selection, ...unobserved } = input;
    const { checkoutSelection: _gateSelection, ...unobservedGate } = gate;
    expect(evaluateCheckoutGoal(goal, { ...unobserved, judgedVerdicts: verdicts }).ok).toBe(false);
    expect(evaluateStorefrontPublishGate({ ...unobservedGate, verdicts }).ok).toBe(false);
    for (const missing of [
      { checkoutInventoryComplete: false }, { checkoutSelection: { accepted: false, code: "unknown_sku" } },
      { checkoutSelection: { ...host.checkoutSelection, cadenceDays: 28 } },
      { checkoutClient: "owned" as const }, { boundOperations: [] }, { declaredOperations: {} },
    ]) {
      const checked = evaluateCheckoutGoal(goal, { ...input, judgedVerdicts: verdicts, ...missing });
      const refused = evaluateStorefrontPublishGate({ ...gate, verdicts, ...missing });
      expect(checked.ok).toBe(false);
      expect(refused.ok).toBe(false);
      expect(refused.checkoutGoal?.findings).toEqual(checked.findings);
    }
    const partialBuild = { ...expectedBuild, packages: expectedBuild.packages.slice(1) };
    expect(evaluateCheckoutGoal(goal, { ...input, build: partialBuild,
      judgedVerdicts: verdicts.map(row => ({ ...row, build: partialBuild })) }).ok).toBe(false);
    expect(evaluateStorefrontPublishGate({ ...gate, verdicts: allAdmittedVerdicts() }).ok).toBe(false);
    expect(describeStorefrontVerification(input)).not.toHaveProperty("checkoutGoal");
  });

  it("checks the candidate profile and the loaded package versions against the checkout build", async () => {
    const app: ReadinessInput = {
      candidate: { artifact: "shop", configuration: goal.configuration, environment: "local", database: "db", schema: "current" },
      inventoryComplete: true,
      loadedPackages: expectedBuild.packages.map(({ name, version }) => ({ name, version,
        kind: name === "@openlup/core" ? "kernel" : "rail", modules: [] })),
      contributions: [], vocabulary: [], exemptions: [], bindings: { ports: {}, triggers: {}, routes: {}, env: {} },
      schemaProbe: { async observe() { throw new Error("No schema required"); } },
      storefront: { ...input, bindingFile: "host.ts", recheck: "verify", judgedVerdicts: fullEvidence() },
    };
    expect(await verifyApp(app, goal)).toMatchObject({ state: "ready", storefront: { checkoutGoal: { ok: true } } });
    for (const loadedPackages of [[], app.loadedPackages.slice(0, 2), [...app.loadedPackages, app.loadedPackages[0]!],
      [...app.loadedPackages, { ...app.loadedPackages[0]!, version: "invalid" }],
      app.loadedPackages.map(pkg => ({ ...pkg, version: "1.10.0" }))]) {
      const report = await verifyApp({ ...app, loadedPackages }, goal);
      expect(report.storefront?.checkoutGoal?.ok).toBe(false);
      expect(report.storefront?.checkoutGoal?.findings.map(row => row.code)).toContain("checkout_inventory_incomplete");
      expect(report.state).not.toBe("ready");
    }
    const other = { ...app, candidate: { ...app.candidate, configuration: "other" } };
    expect((await verifyApp(other)).state).toBe("ready");
    const report = await verifyApp(other, goal);
    expect(report).toMatchObject({ state: "unsatisfied", storefront: { checkoutGoal: { ok: false } } });
    expect(report.storefront?.checkoutGoal?.findings.map(row => row.code)).toContain("checkout_profile_unobserved");
  });

  it.each([1, 2] as const)(
    "requires the exact admitted one-time selection and limits its proof for v%i", version => {
      const verdicts = allAdmittedVerdicts();
      const selection = version === 1 ? once : { ...once, schemaVersion: 2, lines: [{ ...once.lines[0], lineKey: "single" }] } as const;
      const acceptance = version === 1 ? { accepted: true } : { accepted: true, schemaVersion: 2 } as const;
      const admitted = { ...acceptance, configuration: selection.configuration, lines: selection.lines };
      const first = selection.lines[0];
      const wrongLines = [{ ...first, sku: "other" }, { ...first, quantity: 99 }, { ...first, lineKey: "other" },
        { ...first, mode: "subscription" as const }];
      for (const checkoutSelection of [
        acceptance, { ...admitted, configuration: "other" }, { ...admitted, lines: [] },
        ...wrongLines.map(line => ({ ...admitted, lines: [line] })),
      ]) {
        const checked = evaluateCheckoutGoal(selection, { ...input, checkoutSelection, judgedVerdicts: verdicts });
        expect(checked.ok, JSON.stringify(checkoutSelection)).toBe(false);
        expect(checked.findings.map(item => item.code)).toContain("checkout_selection_refused");
        expect(evaluateStorefrontPublishGate({ ...gate, checkoutGoal: selection, checkoutSelection, verdicts }).ok).toBe(false);
      }
      const checked = evaluateCheckoutGoal(selection, { ...input, checkoutSelection: admitted, judgedVerdicts: verdicts });
      expect(checked.ok).toBe(true);
      expect(checked.limitations?.join(" ")).toContain("settlement");
      const published = evaluateStorefrontPublishGate({ ...gate, checkoutGoal: selection, checkoutSelection: admitted, verdicts });
      expect(published.ok).toBe(true);
      expect(published.checkoutGoal).toEqual(checked);
    });

  it("never lets filtered proof erase requirements, including entire absent flows, tiers and narrow widths", () => {
    const verdicts = fullEvidence();
    for (const scope of [
      { flows: [purchaseContinuationFlow] }, { flows: [quoteSessionFlow] }, { flows: [] },
      { tiers: ["fixture_preview"] }, { tiers: ["postgres_sandbox"] }, { widths: { fixture_preview: [1280] } },
      { verdicts: verdicts.filter(row => row.scenario === "price_changed") },
    ]) {
      const report = evaluateStorefrontPublishGate({ ...gate, verdicts, ...scope });
      expect(report.ok).toBe(false);
      expect(report.checkoutGoal?.findings.some(item => item.code === "checkout_proof_missing")).toBe(true);
      expect(report.flows.map(flow => flow.id)).toEqual(["purchase_continuation", "quote_session"]);
    }
  });

  it.each(purchaseCases)("refuses publication when PostgreSQL counts contradict %s", scenario => {
    const verdicts = fullEvidence();
    const row = verdicts.find(item => item.scenario === scenario && item.purchaseEvidence)!;
    const step = row.steps[0]!;
    const changes = scenario === "paid_pending_activation"
      ? [{ payableOrders: 1, attempts: 0 }, { payableOrders: 1 }, { attempts: 0 }, { attempts: 2 }, { holds: 1 }, { holds: 2 }, { captures: 2 }]
      : [{ payableOrders: 1 }, { orders: 1 }, { holds: 1 }, { attempts: 1 }, { captures: 1 }];
    for (const change of changes) {
      const altered = { ...row, steps: [{ ...step, ledger: { ...step.ledger!, ...change } }] };
      const bad = verdicts.map(item => item === row ? altered : item);
      expect(evaluateStorefrontPublishGate({ ...gate, verdicts: bad }).ok, JSON.stringify(change)).toBe(false);
    }
  });

  it("reads only matching purchase evidence and honors a newer failed or incomplete observation", () => {
    for (const scenario of purchaseCases) {
      const verdicts = fullEvidence();
      const last = verdicts.find(row => row.scenario === scenario && row.tier === "postgres_sandbox")!;
      for (const change of [
        { result: "not_run" }, { result: "safety_only" }, { purchaseEvidence: undefined }, { profile: "other-shop" },
        { harness: { ...last.harness, runnerVersion: "1.0.0" } }, { build: { ...expectedBuild, proofFile: null } },
        { build: { ...expectedBuild, packages: expectedBuild.packages.map(pkg => ({ ...pkg, version: "1.0.0" })) } },
        { build: { ...expectedBuild, clients: [{ name: "managed", digest: `sha256:${"f".repeat(64)}` }] } },
        { purchaseEvidence: { ...last.purchaseEvidence, displayedMinor: 101 } },
        { purchaseEvidence: { ...last.purchaseEvidence, cadenceDays: 28 } },
        { purchaseEvidence: { ...last.purchaseEvidence, lines: [{ sku: "A", quantity: 2 }] } },
        { purchaseEvidence: { ...last.purchaseEvidence, client: "owned" } },
      ]) {
        const supplied = verdicts.map(row => row === last ? { ...row, ...change } : row);
        const checked = evaluateCheckoutGoal(goal, { ...input, judgedVerdicts: supplied });
        expect(checked.ok, scenario + JSON.stringify(change)).toBe(false);
        expect(evaluateStorefrontPublishGate({ ...gate, verdicts: supplied }).ok).toBe(false);
      }
      const newer = { ...last, purchaseEvidence: undefined, completedAt: "2030-01-15T09:00:00.000Z" };
      expect(evaluateCheckoutGoal(goal, { ...input, judgedVerdicts: [newer, ...verdicts] }).ok).toBe(false);
    }
  });
});
