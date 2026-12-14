import type { ReadinessInput } from "@openlup/core/readiness";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { digestStorefrontFiles, parseStorefrontProofFile, parseStorefrontVerdict, verifyApp as verifyBaseline, type StorefrontVerdict } from "../../../src/lifecycle/index.js";
import * as commerce from "../../../src/commerce/index.js";
import * as storefront from "../../../src/storefront/index.js";
import { renderStorefrontReference, storefrontReferencePages, storefrontReferencePath } from "../../../scripts/storefront-reference.js";
import { storefrontVerdictFields } from "../../../scripts/storefront-verdict-fields.js";
import { storefrontCapabilities } from "../../../src/lifecycle/storefrontCapabilities.js";
import { storefrontSellStatus } from "../../../src/lifecycle/storefrontVerification.js";
import { knownFindingCodes, knownResults, knownTiers, resultMeanings, tierMeanings } from "../../../src/lifecycle/storefrontVerdictSchema.js";
import { findingTextKeys, partLabels } from "../../../src/storefront/testing/findings.js";
import { knownOutcomes, outcomeMeanings } from "../../../src/storefront/testing/outcomes.js";
import { storefrontScenarios } from "../../../src/storefront/testing/scenarios.js";
import { storefrontFixtureStates } from "../../../src/storefront/testing/fixtureStates.js";
import type { runStorefrontScenario } from "../../../src/storefront/testing/index.js";

import { storefrontRegistryDefinition } from "../../../src/storefront/registry/definition.js";
import type { StorefrontRegistryDefinition } from "../../../src/storefront/registry/types.js";
import { assertStorefrontRegistryDefinition } from "./registryConformance.js";

const rendered = renderStorefrontReference();
const committed = Object.fromEntries(storefrontReferencePages.map((name) => [name, readFileSync(storefrontReferencePath(name), "utf8")])) as Record<(typeof storefrontReferencePages)[number], string>;
const fields = storefrontVerdictFields(readFileSync(new URL("../../../src/lifecycle/storefrontVerdict.ts", import.meta.url), "utf8"));

/** A table row's cells: split on unescaped `|`. */
const cellsOf = (line: string) => line.slice(2, -2).split(/(?<!\\) \| /u);
const isRow = (line: string) => line.startsWith("| ") && line.endsWith(" |");
/** The body rows of every table in a Markdown text, header and separator dropped. */
function rows(markdown: string): string[][] {
  const lines = markdown.split("\n");
  return lines.flatMap((line, index) => isRow(line) && !/^\| ---/u.test(line) && !(lines[index + 1] ?? "").startsWith("| ---") ? [cellsOf(line)] : []);
}
/** The text under each heading of a level, keyed by the heading text. */
function sections(markdown: string, level: "##" | "###"): Map<string, string> {
  const parts = markdown.split(new RegExp(`^${level} `, "mu")).slice(1);
  return new Map(parts.map((part) => [part.slice(0, part.indexOf("\n")), part.slice(part.indexOf("\n") + 1).split(/^#{1,3} /mu)[0]!]));
}
/** A GitHub heading anchor. */
const anchor = (heading: string) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/gu, "-");
const anchors = (markdown: string) => [...markdown.matchAll(/^#{1,6} (.+)$/gmu)].map(([, heading]) => anchor(heading!));
const ticked = (value: string) => `\`${value}\``;
const firstColumn = (markdown: string) => rows(markdown).map(([first]) => first);

it("projects a second declaration through built verification, runner lookup, sell status and reference", async () => {
  const flowId = "reference_flow";
  const scenarioId = "reference_reload";
  const capabilityId = "mixed_purchase_modes_per_order";
  const reason = "A second flow can require its own reload evidence.";
  const base = storefrontRegistryDefinition.flows[0]!;
  const scenario = { ...base.scenarios[0]!.scenario, id: scenarioId };
  const selection = storefrontRegistryDefinition.fixtureStates.find(state => state.id === "cart.with_selection")!;
  const definition: StorefrontRegistryDefinition = {
    ...storefrontRegistryDefinition,
    flows: [...storefrontRegistryDefinition.flows, {
      id: flowId, supported: true, operations: ["checkout.reference"],
      channels: [{ id: "browser_ui", widths: [640] }],
      scenarios: [{ scenario, requiredTiers: ["fixture_preview"], readinessReason: ` ${reason} ` }],
    }],
    fixtureStates: [...storefrontRegistryDefinition.fixtureStates, {
      ...selection, id: "cart.reference_selection", seed: "cart-reference-selection", scenarios: { flow: flowId },
    }],
    capabilities: storefrontRegistryDefinition.capabilities.map(capability => capability.id === capabilityId
      ? { ...capability, level: "supported", meanwhile: null } : capability),
  };
  assertStorefrontRegistryDefinition(definition);

  const storefront = {
    configurations: ["local"], bindingFile: "host.ts", recheck: "Run the fixture proof.",
    declaredOperations: { "checkout.reference": "host.ts" }, boundOperations: ["checkout.reference"],
    build: { packages: [{ name: "@openlup/platform", version: "1.5.1" }],
      clients: [{ name: "web", digest: `sha256:${"ab".repeat(32)}` }], proofFile: null },
    conditions: { mixed_purchase_modes: true },
  };
  // A format-1 fixture verdict already admitted by the host. The platform still checks its slot and control.
  const verdict: StorefrontVerdict = {
    formatVersion: 1, runId: "reference-run", completedAt: "2026-01-01T00:00:00.000Z",
    tier: "fixture_preview", scenario: scenarioId, profile: "local", channel: "browser_ui", width: 640, result: "passed",
    control: { kind: "block_read", negates: "awaiting_payment", applied: true },
    build: { source: "ci", ...storefront.build }, stimulus: {}, steps: [], findings: [],
    harness: { runnerVersion: "1.5.1", catalogueVersion: 1, adapter: { kind: "default", digest: null, fields: [] },
      observer: "fixture", autoProgress: [], declaredOutcomes: [] },
    durations: { totalMs: 0, byPhase: {} },
  };
  const input: ReadinessInput = {
    candidate: { artifact: "app", configuration: "local", environment: "fixture", database: "fixture", schema: "none" },
    inventoryComplete: true, loadedPackages: [], contributions: [], vocabulary: [], exemptions: [],
    schemaProbe: { observe: async () => ({ database: "fixture", version: null, objects: [] }) },
    bindings: { ports: {}, routes: {}, triggers: {}, env: {} }, storefront,
  };
  const baseline = (await verifyBaseline(input)).storefront!.flows[0]!;

  vi.resetModules();
  vi.doMock("../../../dist/storefront/registry/definition.js", () => ({ storefrontRegistryDefinition: definition }));
  try {
    const { verifyApp, storefrontSellStatus } = await import("../../../dist/lifecycle/index.js");
    const { resolveScenario } = await import("../../../dist/storefront/testing/runnerValidation.js");
    const { storefrontScenarios, storefrontFixtureStates } = await import("../../../dist/storefront/testing/index.js");
    const { renderStorefrontReference } = await import("../../../scripts/storefront-reference.js");
    const observation = { ...storefront, judgedVerdicts: [verdict] };
    const report = (await verifyApp({ ...input, storefront: observation })).storefront!;
    expect(report.flows.map(flow => flow.id)).toEqual(["purchase_continuation", "quote_session", flowId]);
    expect(report.flows[0]!.proven.tiers).toEqual(baseline.proven.tiers);
    expect(report.flows[0]!.plantedDefects).toEqual([]);
    expect(report.flows.at(-1)).toMatchObject({
      supported: { state: "met" }, bound: { state: "met" },
      proven: { state: "met", channels: [{ id: "browser_ui", widths: [640] }], configurations: ["local"], tiers: [{
        id: "fixture_preview", required: [scenarioId],
        present: [{ scenario: scenarioId, result: "passed", freshness: "current", width: 640, profile: "local", channel: "browser_ui" }],
      }] },
    });
    expect(resolveScenario(scenarioId)).toEqual(scenario);
    expect(resolveScenario(scenarioId)).toBe(storefrontScenarios.at(-1));
    expect(storefrontFixtureStates.at(-1)?.scenarios).toEqual([scenarioId]);

    const status = storefrontSellStatus(observation);
    const capability = status.capabilities.find(row => row.id === capabilityId);
    expect(capability).toMatchObject({ level: "supported", meanwhile: null, condition: "applies", proof: "not_run" });
    expect(report.sellStatus.capabilities.find(row => row.id === capabilityId)).toEqual(capability);
    const pages = renderStorefrontReference();
    const [unsupported, supported] = pages["storefront-capabilities.md"].split("## What is supported");
    expect(sections(unsupported!, "###").has(ticked(capabilityId))).toBe(false);
    const capabilitySection = sections(supported!, "###").get(ticked(capabilityId));
    expect(capabilitySection?.trimStart()).toMatch(/^One order holds a subscription and a one-time product\./u);
    expect(rows(capabilitySection!)).toContainEqual(["Applies to", `${capability!.appliesTo.text} (${ticked(capability!.appliesTo.id)}).`]);

    expect(rows(capabilitySection!)).toContainEqual(["Level", ticked("supported")]);

    const requirements = sections(pages["storefront-scenarios.md"], "###").get(ticked(flowId));
    expect(rows(requirements ?? "")).toEqual([[ticked("fixture_preview"), ticked(scenarioId), ticked("passed"), reason]]);
    expect(rows(sections(pages["storefront-scenarios.md"], "##").get(ticked(scenarioId))!))
      .toContainEqual(["Readiness reason", reason]);
  } finally {
    vi.doUnmock("../../../dist/storefront/registry/definition.js");
    vi.resetModules();
  }
});

describe("generated storefront reference pages", () => {
  it("documents named matchers in stimulus and step commands", () => {
    const meanings = new Map(rows(sections(rendered["storefront-verdict.md"], "##").get("Fields")!)
      .map(([path, , meaning]) => [path, meaning]));
    expect(meanings.get(ticked("stimulus"))).toMatch(/per configured matcher name, including zero/u);
    expect(meanings.get(ticked("steps[].commands"))).toMatch(/requests the interceptor matched/u);
    expect(meanings.get(ticked("steps[].commands"))).not.toContain("create and read requests");
    expect(meanings.get(ticked("steps[].commands[].operation"))).toMatch(/first matching name/u);
  });

  it("R1 commits every page exactly as the package data renders it", () => {
    for (const name of storefrontReferencePages) expect(committed[name], `${name}: run the generator with --write`).toBe(rendered[name]);
    expect(storefrontCapabilities.at(-1)).toEqual({
      id: "purchase_continuation", level: "supported", meanwhile: null, closedBy: "platform",
      statement: "Buyers can continue a purchase after an interrupted checkout",
      appliesTo: { id: "uses_purchase_continuation", text: "Stores that use purchase continuation at checkout" },
    });
    expect(committed["storefront-capabilities.md"].match(/^### `purchase_continuation`$/gmu)).toHaveLength(1);
    expect(storefrontSellStatus().summary).toMatch(/conditions undeclared [^.]*uses_purchase_continuation/u);
    expect(rendered["storefront-scenarios.md"]).toContain(`## Fixture states\n\n${storefrontSellStatus().summary}\n`);
    for (const name of storefrontReferencePages) {
      const lines = rendered[name].split("\n");
      expect(lines[0]).toMatch(/^# \S/u);
      expect(lines[2]).toBe("<!-- Generated by packages/platform/scripts/storefront-reference.ts. Edit the package data, then run it with --write. -->");
      expect(lines.filter((line) => /^# /u.test(line))).toHaveLength(1);
      expect(rendered[name].endsWith("\n") && !rendered[name].endsWith("\n\n")).toBe(true);
    }
  });

  it("R2 gives every finding code and cause one complete row with its part at fault and result", () => {
    const codes = sections(rendered["storefront-verdict.md"], "###");
    const labels = Object.values(partLabels);
    for (const [code, cause] of findingTextKeys) {
      const matches = rows(codes.get(ticked(code)) ?? "").filter(([first]) => first === ticked(cause));
      expect(matches, `${code} (${cause})`).toHaveLength(1);
      const [, observed, why, fix, part, result] = matches[0]!;
      for (const text of [observed, why, fix, part, result]) expect(text?.trim(), `${code} (${cause})`).not.toBe("");
      expect(labels, `${code} (${cause})`).toContain(part);
      expect(knownResults.map(ticked), `${code} (${cause})`).toContain(result);
    }
    const rendersCauses = [...codes.values()].flatMap((section) => rows(section)).length;
    expect(rendersCauses).toBe(findingTextKeys.length);
  });

  it("R3 renders the finding templates with placeholders, and keeps every cell on one line with `|` escaped", () => {
    for (const section of sections(rendered["storefront-verdict.md"], "###").values()) {
      for (const [, observed, cause, fix] of rows(section)) {
        for (const text of [observed, cause, fix]) expect(text).not.toMatch(/undefined|NaN|\$\{/u);
      }
      expect(rows(section).every(([, observed]) => observed!.startsWith("‹step›"))).toBe(true);
    }
    for (const name of storefrontReferencePages) {
      const lines = rendered[name].split("\n");
      for (const [index, line] of lines.entries()) {
        if (!isRow(line)) continue;
        let header = index;
        while (header > 0 && isRow(lines[header - 1]!)) header -= 1;
        expect(cellsOf(line), `${name}:${index + 1}`).toHaveLength(cellsOf(lines[header]!).length);
      }
      expect(lines.filter((line) => line.startsWith("|") && !isRow(line)), name).toEqual([]);
    }
  });

  it("R4 shows every field, result, tier, outcome, scenario, code and capability, each id and code a heading anchor", () => {
    const verdict = rendered["storefront-verdict.md"];
    const top = sections(verdict, "##");
    expect(firstColumn(top.get("Fields")!)).toEqual(fields.map((field) => ticked(field.path)));
    for (const [section, meaningIndex] of [["Fields", 2], ["Results", 1], ["Tiers", 1], ["Outcome kinds", 1]] as const) {
      for (const row of rows(top.get(section)!)) expect(row[meaningIndex]?.trim(), `${section}: ${row[0]}`).toBeTruthy();
    }
    expect(firstColumn(top.get("Results")!)).toEqual(knownResults.map(ticked));
    expect(firstColumn(top.get("Tiers")!)).toEqual(knownTiers.map(ticked));
    expect(firstColumn(top.get("Outcome kinds")!)).toEqual(knownOutcomes.map(ticked));
    expect(anchors(verdict).filter((id) => (knownFindingCodes as readonly string[]).includes(id))).toEqual([...knownFindingCodes]);

    const scenarios = rendered["storefront-scenarios.md"];
    expect(anchors(scenarios).filter(id => storefrontScenarios.some(scenario => scenario.id === id))).toEqual(storefrontScenarios.map((scenario) => scenario.id));
    for (const scenario of storefrontScenarios) expect(scenarios).toContain(scenario.text.control);
    const fixtureSections = sections(scenarios, "###");
    for (const state of storefrontFixtureStates) {
      const section = fixtureSections.get(ticked(state.id))!;
      expect(rows(section)).toContainEqual(["Expected state anchor", ticked(state.anchor ?? "null")]);
      expect(section).toContain(ticked(String(state.clock)));
      expect(section).toContain(ticked(state.seed));
      for (const obligation of state.obligations) {
        expect(rows(section)).toContainEqual([
          obligation.fact, obligation.offers.map(ticked).join(", ") || "None", ticked(obligation.authority),
        ]);
      }
    }

    const capabilities = rendered["storefront-capabilities.md"];
    const ids = anchors(capabilities).filter((id) => storefrontCapabilities.some((entry) => entry.id === id));
    expect(ids.toSorted()).toEqual(storefrontCapabilities.map((entry) => entry.id).toSorted());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("C3 words each capability neutrally: not yet only while unsupported, each condition as the stores it affects", () => {
    const capabilities = sections(rendered["storefront-capabilities.md"], "###");
    expect(rendered["storefront-capabilities.md"].toLowerCase()).not.toContain("cannot sell");
    for (const entry of storefrontCapabilities) {
      const section = capabilities.get(ticked(entry.id))!;
      expect(["supported", "unsupported"], entry.id).toContain(entry.level);
      expect(section.trimStart().startsWith("Not yet: "), entry.id).toBe(entry.level === "unsupported");
      expect(rows(section).find(([part]) => part === "Applies to")?.[1], entry.id).toMatch(/^Stores (?:that|whose) /u);
    }
    const [cannot, supported] = rendered["storefront-capabilities.md"].split("## What is supported");
    expect(cannot).toContain("## What a store cannot build yet");
    expect(supported).not.toContain("Not yet:");
  });

  it("refuses an open-set capability level outside the two levels this page can describe", () => {
    const capability = storefrontCapabilities[0]!;
    expect(() => renderStorefrontReference({ capabilities: [{ ...capability, level: "planned" }, ...storefrontCapabilities.slice(1)] }))
      .toThrow(`storefront reference: capability ${capability.id} has unsupported level planned.`);
  });

  it("refuses a verdict field whose walker documentation is blank", () => {
    const verdictSource = `/** A verdict fixture. */
export type StorefrontVerdict = {
  /**   */
  formatVersion: 1;
};`;
    expect(() => renderStorefrontReference({ verdictSource }))
      .toThrow("storefront reference: the package data has an empty meaning for the field formatVersion.");
  });

  it.each([
    ["result", knownResults[0]!, { resultMeanings: { ...resultMeanings, [knownResults[0]!]: " \t " } }],
    ["tier", knownTiers[0]!, { tierMeanings: { ...tierMeanings, [knownTiers[0]!]: " \t " } }],
    ["outcome kind", knownOutcomes[0]!, { outcomeMeanings: { ...outcomeMeanings, [knownOutcomes[0]!]: " \t " } }],
  ] as const)("refuses a blank %s meaning", (kind, id, inputs) => {
    expect(() => renderStorefrontReference(inputs))
      .toThrow(`storefront reference: the package data has an empty meaning for the ${kind} ${id}.`);
  });

  it("R7 keeps every lookup row that targets a storefront page pointing at a heading the committed page holds", () => {
    const matrix = readFileSync(new URL("../../../../../scripts/agent-context/evaluate.mjs", import.meta.url), "utf8");
    const targets = [...matrix.matchAll(/target: '([^']+)', guide: 'reference\/(storefront-[a-z]+\.md)'/gu)].map(([, target, guide]) => [target!, guide!] as const);
    expect(targets.map(([, guide]) => guide).toSorted()).toEqual(["storefront-capabilities.md", "storefront-verdict.md", "storefront-verdict.md"]);
    for (const [target, guide] of targets) {
      const heading = new RegExp(target.replaceAll("\\\\", "\\"), "u");
      expect(committed[guide as keyof typeof committed].split("\n").filter((line) => /^#{1,6} /u.test(line) && heading.test(line)), `${guide} ${target}`).toHaveLength(1);
    }
  });
});

const readGuide = (path: string) => readFileSync(new URL(`../../../../core/docs/guide/${path}`, import.meta.url), "utf8");
const guide = readGuide("how-to/build/resume-checkout-in-the-browser.md");

/** Runs the one `ts` fence that contains `marker` as CommonJS with the given globals and returns its exports. */
function runFence(marker: string, globals: Record<string, unknown>): Record<string, unknown> {
  const fences = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gmu)].map(([, body]) => body!).filter((body) => body.includes(marker));
  expect(fences, marker).toHaveLength(1);
  const { outputText } = ts.transpileModule(fences[0]!, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports: Record<string, unknown> = {};
  new Function("exports", ...Object.keys(globals), outputText)(exports, ...Object.values(globals));
  return exports;
}

describe("browser resume guide fences", () => {

  it("G1 retries an expired attempt only while its order stays payable", () => {
    const { classifyCheckoutAnswer } = runFence("export function classifyCheckoutAnswer", {}) as { classifyCheckoutAnswer: (answer: unknown) => string };
    expect(classifyCheckoutAnswer({ status: "expired", orderStatus: "pending_payment" })).toBe("declined");
    expect(classifyCheckoutAnswer({ status: "expired", orderStatus: "expired" })).toBe("unknown");
  });

  it("G2 mints a continuation identity that its identity format accepts", () => {
    let bindings: { identifier: { next(): string; accepts(value: string): boolean } } | undefined;
    const modules: Record<string, unknown> = {
      "@openlup/platform/commerce": commerce,
      "@openlup/platform/storefront": { ...storefront, createPurchaseContinuation: (input: NonNullable<typeof bindings>) => { bindings = input; } },
    };
    runFence("export const checkout = createPurchaseContinuation", { require: (name: string) => modules[name], classifyCheckoutAnswer: () => "unknown", checkoutActivationPending: () => false });
    const minted = bindings!.identifier.next();
    expect(commerce.checkoutContinuationJourneyIdSchema.safeParse(minted).success, minted).toBe(true);
    expect(bindings!.identifier.accepts(minted)).toBe(true);
  });

  it("passes the guide's state selectors and sibling header through the testing contract", async () => {
    type Options = Parameters<typeof runStorefrontScenario>[0];
    const drive = vi.fn((_options: Options) => undefined);
    const observer = { kind: "package" };
    const modules: Record<string, unknown> = {
      "@openlup/platform/storefront/testing": { runStorefrontScenario: drive, createPostgresStorefrontObserver: () => observer },
      "@openlup/platform/lifecycle": { digestStorefrontFiles, parseStorefrontProofFile },
    };
    const { proveScenario } = runFence("export async function proveScenario", {
      require: (name: string) => modules[name],
    }) as { proveScenario: (scenario: string, page: object, session: object, proof: string, client: Uint8Array) => Promise<void> };
    const proof = { formatVersion: 1, configurations: ["example"], widths: [320] };
    await proveScenario("lost_response_reload", {}, {}, JSON.stringify(proof), new Uint8Array([0]));
    expect(drive).toHaveBeenCalledOnce();
    expect(drive.mock.calls[0]?.[0]).toMatchObject({
      profile: "example", width: 320, proofFile: proof, observer,
      adapter: {
        states: { awaiting_payment: "#payment-panel" },
        actions: { place_order: "#checkout-submit" },
        commands: { create: { method: "POST", path: "/api/checkout" }, read: expect.any(Function) },
        keyHeader: "x-command-key",
      },
    });
    const adapter = drive.mock.calls[0]?.[0].adapter;
    expect(Object.keys(adapter?.commands ?? {}).sort()).toEqual(["create", "read"]);
    expect(Object.keys(adapter?.actions ?? {})).toEqual(["place_order"]);
  });
});

describe("E-01 guide verdict admission", () => {
  const { acceptVerdict } = runFence("export function acceptVerdict", {
    require: () => ({ parseStorefrontVerdict }),
  }) as { acceptVerdict: (text: string, scenario: string, build: StorefrontVerdict["build"], required: unknown) => boolean };
  const digest = `sha256:${"ab".repeat(32)}`;
  const required = { tier: "postgres_sandbox", profile: "main", channel: "browser_ui", width: 390, result: "passed" };
  const verdict = {
    ...required,
    formatVersion: 1,
    scenario: "duplicate_submit",
    runId: "guide-witness",
    completedAt: "2026-01-01T00:00:00.000Z",
    control: { kind: "block_read", negates: "awaiting_payment", applied: true },
    stimulus: {},
    steps: [],
    findings: [],
    build: {
      source: "claimed",
      packages: [{ name: "@openlup/core", version: "1.6.0" }, { name: "@openlup/platform", version: "1.6.0", integrity: "sha512-AbC+/x==" }],
      clients: [{ name: "managed", digest }, { name: "owned", digest }],
      proofFile: digest,
    },
    harness: {
      runnerVersion: "1.6.0", catalogueVersion: 1, adapter: { kind: "default", fields: [], digest: null },
      autoProgress: [], observer: "package", declaredOutcomes: [],
    },
    durations: { totalMs: 0, byPhase: {} },
  } satisfies StorefrontVerdict;

  it.each([
    ["tier", "fixture_preview"],
    ["profile", "other"],
    ["channel", "agent_protocol"],
    ["width", 1280],
    ["result", "safety_only"],
    ["scenario", "lost_response_reload"],
  ] as const)("refuses a mismatch in %s", async (key, value) => {
    const text = JSON.stringify({ ...verdict, [key]: value });
    expect(parseStorefrontVerdict(text).ok).toBe(true);
    const outcome = await Promise.resolve().then(() => acceptVerdict(text, verdict.scenario, verdict.build, required))
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({ message: expect.stringContaining(key) });
  });

  it("accepts reordered build entries and either explicitly required green result", () => {
    const ownBuild = { ...verdict.build, packages: verdict.build.packages.toReversed(), clients: verdict.build.clients.toReversed() };
    expect(acceptVerdict(JSON.stringify(verdict), verdict.scenario, ownBuild, required)).toBe(true);
    const safety = { ...required, result: "safety_only" };
    expect(acceptVerdict(JSON.stringify({ ...verdict, result: safety.result }), verdict.scenario, ownBuild, safety)).toBe(true);
  });

  it.each(["failed", "vacuous", "not_run", "future_result"])(
    "refuses %s even when the runtime requirements request that result",
    (result) => {
      const text = JSON.stringify({ ...verdict, result });
      expect(parseStorefrontVerdict(text).ok).toBe(true);
      expect(() => acceptVerdict(text, verdict.scenario, verdict.build, { ...required, result }))
        .toThrow(`Observed result=${JSON.stringify(result)}`);
    },
  );

  it("refuses malformed input and a different proof-file digest", () => {
    expect(() => acceptVerdict("{}", verdict.scenario, verdict.build, required)).toThrow("storefront_verdict_");
    expect(() => acceptVerdict(JSON.stringify(verdict), verdict.scenario, { ...verdict.build, proofFile: null }, required)).toThrow("build");
  });
});

describe("A3 guide continuation storage", () => {
  const payload = { sku: "SKU-1", quantity: 1, email: "buyer@example.test", paymentMethod: "card" };
  const legacyIdentity = "checkout:93351ae7-fcad-496c-9b96-b1650e06ca48";
  const legacy = JSON.stringify({ continuationId: legacyIdentity, fingerprint: JSON.stringify([payload.sku, payload.quantity, payload.email]) });

  function bindCheckout(initial: string | null, denied = false) {
    let stored = initial;
    const setItem = vi.fn((_key: string, value: string) => { stored = value; });
    const removeItem = vi.fn(() => { stored = null; });
    const randomUUID = vi.fn(() => "a9ec47ef-c062-4497-ba70-3cb6bc08e32a");
    const fetch = vi.fn(async (_path: string, _request: RequestInit) => ({ status: 200, json: async () => ({ status: "processing" }) }));
    const modules: Record<string, unknown> = {
      "@openlup/platform/commerce": commerce,
      "@openlup/platform/storefront": storefront,
    };
    const { checkout } = runFence("export const checkout = createPurchaseContinuation", {
      require: (name: string) => modules[name],
      classifyCheckoutAnswer: () => "awaiting_authority",
      checkoutActivationPending: () => false,
      sessionStorage: {
        getItem: () => {
          if (denied) throw new DOMException("denied", "SecurityError");
          return stored;
        },
        setItem,
        removeItem,
      },
      crypto: { randomUUID },
      fetch,
    }) as { checkout: storefront.PurchaseContinuation<typeof payload, unknown> };
    return { checkout, randomUUID, setItem, removeItem, fetch, stored: () => stored };
  }

  it.each([
    ["invalid JSON", "{", false],
    ["invalid record shape", "{}", false],
    ["invalid attempt", JSON.stringify({ ...JSON.parse(legacy), attempt: -1 }), false],
    ["denied storage", legacy, true],
  ] as const)("refuses %s without replacing or dispatching a purchase", async (_label, initial, denied) => {
    const binding = bindCheckout(initial, denied);
    const outcome = await binding.checkout.submit({ payload }).catch((error: unknown) => error);
    expect({ mints: binding.randomUUID.mock.calls.length, writes: binding.setItem.mock.calls.length, clears: binding.removeItem.mock.calls.length, sends: binding.fetch.mock.calls.length })
      .toEqual({ mints: 0, writes: 0, clears: 0, sends: 0 });
    expect(outcome).toMatchObject({ name: "CheckoutRecordUnreadable" });
    expect(binding.stored()).toBe(initial);
  });

  it("creates an absent record and reuses a readable legacy record without rewriting it", async () => {
    const fresh = bindCheckout(null);
    await fresh.checkout.submit({ payload });
    expect(fresh.randomUUID).toHaveBeenCalledOnce();
    expect(fresh.setItem).toHaveBeenCalledOnce();
    expect(fresh.fetch).toHaveBeenCalledOnce();
    const prior = bindCheckout(legacy);
    await prior.checkout.submit({ payload });
    expect(prior.randomUUID).not.toHaveBeenCalled();
    expect(prior.setItem).not.toHaveBeenCalled();
    expect(prior.stored()).toBe(legacy);
    expect(JSON.parse(prior.fetch.mock.calls[0]![1].body as string)).toMatchObject({ commandKey: `${legacyIdentity}:0`, attempt: 0 });
  });
});

const starter = new URL("../../../../../examples/neutral-store/", import.meta.url);
const starterFile = (name: string) => readFileSync(new URL(name, starter), "utf8");

describe("E-03 guide starter requirements", () => {
  const { files: released } = JSON.parse(starterFile("release-inputs/openlup-core-v1.5.1/snapshot.json")) as { files: Record<string, string> };
  const current = Object.fromEntries(["lifecycle.mjs", "package.json", "ownership.json"].map(path => [path, starterFile(path)]));
  const readCapabilities = (files: Record<string, string>) => {
    const lifecycle = files["lifecycle.mjs"]!;
    const { scripts } = JSON.parse(files["package.json"]!);
    const { ownedClient } = JSON.parse(files["ownership.json"]!);
    return {
      fixture: /command === 'proof' && args\[0\] === 'fixture'/u.test(lifecycle) && Boolean(scripts["proof:fixture"]),
      postgres: /command === 'proof' && args\[0\] === 'postgres'/u.test(lifecycle) && Boolean(scripts["proof:postgres"]),
      preview: /command === 'preview'\) \{\n\s+if \(args.length === 2 && args.includes\('--states'\) && json\)/u.test(lifecycle),
      mark: /command === 'mark-disposable'/u.test(lifecycle),
      ownedClient: ownedClient?.directory === "owned/client/",
    };
  };

  it.each([
    ["resume checkout", guide, "1.5.0", "The fixture proof, state-list and `mark-disposable` commands shown here", ["fixture", "preview", "mark"]],
    ["own the client", readGuide("how-to/build/own-the-client.md"), "1.6.0", "The owned-client build integration and the fixture proof and state-list commands shown here", ["fixture", "preview", "ownedClient"]],
  ] as const)("%s names starter 1.6.0 as the first with the required commands", (_label, page, earliest, subject, required) => {
    const [, minimum, warning] = page.split("\n\n");
    expect(minimum).toBe("Requires starter " + earliest + " or later; check `.starter-origin.json`.");
    expect(warning?.replace(/\s+/gu, " ")).toBe(
      `${subject} first ship in the 1.6.0 starter. If you use an older starter, including 1.5.1, upgrade the starter first.`,
    );

    const releasedCapabilities = readCapabilities(released);
    const currentCapabilities = readCapabilities(current);
    expect(releasedCapabilities.postgres).toBe(true);
    expect(currentCapabilities.postgres).toBe(true);
    for (const capability of required) {
      expect(releasedCapabilities[capability], `starter 1.5.1: ${capability}`).toBe(false);
      expect(currentCapabilities[capability], `source starter: ${capability}`).toBe(true);
    }
  });
});

it("E-04 publishes the proof file prerequisite before the fixture proof command", () => {
  const preview = sections(guide, "##").get("Preview and prove without a database")!;
  expect(preview.split("```sh")[0]).toMatch(/requires?[^.]+`owned\/storefront-proof\.json`/u);
});

it("E-06 describes all three experimental exports on the testing subpath", () => {
  // A release bump folds the fragment into the changelog, so read whichever holds the entry.
  const fragmentUrl = new URL("../../../changes/storefront-fixture-bindings.md", import.meta.url);
  const historyUrl = new URL("../../../CHANGELOG-HISTORY.md", import.meta.url);
  const fragment = existsSync(fragmentUrl)
    ? readFileSync(fragmentUrl, "utf8")
    : `${readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8")}\n${existsSync(historyUrl) ? readFileSync(historyUrl, "utf8") : ""}`;
  const api = readFileSync(new URL("../../../api/storefront-testing.api.md", import.meta.url), "utf8");
  const maturity = readGuide("reference/maturity.md");
  for (const symbol of ["createFixtureBindings", "storefrontFixtureStates", "StorefrontFixtureState"]) {
    expect(api).toMatch(new RegExp(`@experimental\\n \\*/\\nexport (?:declare (?:function|const)|type) ${symbol}\\b`, "u"));
    expect(rows(maturity)).toContainEqual([ticked("./storefront/testing"), ticked(symbol), "experimental", "no"]);
    expect(fragment).toContain(ticked(symbol));
  }
  expect(fragment).toMatch(/experimental exports[^.]+`@openlup\/platform\/storefront\/testing`/u);
});
