import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ReadinessInput, StorefrontReadinessObservation } from "@openlup/core/readiness";
import { verifyApp } from "../../src/lifecycle/appVerification.js";
import { effectiveControl, POLICIES, storefrontRegistry, type EffectiveControl } from "../../src/storefront/registry/index.js";
import { purchaseContinuationFlow as lifecycleFlow, storefrontCapabilities, storefrontFlows, storefrontSellStatus, type StorefrontVerdict } from "../../src/lifecycle/index.js";
import { evaluateStorefrontFlow, purchaseContinuationFlow, storefrontScenarios } from "../../src/storefront/testing/index.js";

function composition(): ReadinessInput {
  const neverRun = vi.fn(() => { throw new Error("diagnosis executed an effect"); });
  const requiredSchema = { version: "schema-current", migration: "app-migrations/current.sql", objects: [{ kind: "table" as const, name: "public.orders" }] };
  return {
    candidate: { artifact: "app-1", configuration: "config-1", environment: "local", database: "db-local", schema: "schema-current" },
    inventoryComplete: true,
    loadedPackages: [
      { name: "@openlup/core", version: "0.36.0", kind: "kernel" },
      { name: "@openlup/platform", version: "0.36.0", kind: "rail", modules: ["commerce"] },
    ],
    contributions: [{
      manifest: {
        name: "@openlup/platform", version: "0.36.0", kind: "rail",
        module: { id: "commerce", kind: "capability", provides: ["./commerce"], dependsOn: [] },
        requiredSchema, requiredPorts: ["orders"], emits: [], handles: [], env: [], routes: ["orders"],
        schedules: [{ id: "order-expiry", cadenceSeconds: 60 }],
      },
      handlers: [], schedules: [{ id: "order-expiry", cadenceSeconds: 60, run: neverRun }],
      routes: [{ id: "orders", handle: neverRun }],
    }],
    vocabulary: [], exemptions: [],
    bindings: { ports: {}, routes: { "@openlup/platform/commerce:orders": neverRun }, triggers: {}, env: {} },
    schemaProbe: { observe: vi.fn(async () => ({ database: "db-local", version: "schema-old", objects: [{ object: requiredSchema.objects[0]!, present: true }] })) },
  };
}

function duplicateObservations(reversed: boolean): ReadinessInput {
  const input = composition();
  const [core, platform] = input.loadedPackages;
  const { manifest } = input.contributions[0]!;
  const valid = { manifest: { ...manifest, routes: [], schedules: [] }, handlers: [], routes: [], schedules: [] };
  const malformed = { ...valid, routes: [null as never] };
  return {
    ...input, inventoryComplete: false,
    loadedPackages: [core!, { ...platform!, modules: [] }, platform!],
    contributions: reversed ? [valid, malformed] : [malformed, valid],
  };
}

describe("composed application diagnosis", () => {
  it.each([false, true])("retains the port refusal without attributing it to a duplicate owner (reversed=%s)", async reversed => {
    const input = duplicateObservations(reversed);
    const report = await verifyApp(input);
    expect(report.state).toBe("unknown");
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "inventory_incomplete" }),
      expect.objectContaining({ subject: "module-selection" }),
      expect.objectContaining({ subject: "contribution" }),
      expect.objectContaining({ code: "OPENLUP_E_PORT_MISSING", subject: "@openlup/platform" }),
      expect.objectContaining({
        code: "OPENLUP_E_PORT_MISSING", package: "@openlup/platform", module: "commerce", subject: "orders",
        fix: "Bind the selected adapter port in composition.", recheck: expect.stringContaining("openlup verify"),
      }),
    ]));
    expect(input.schemaProbe.observe).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports the malformed duplicate and port conflict in both CLI formats (reversed=%s)", reversed => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-verify-"));
    const app = join(directory, "app.mjs");
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const input = duplicateObservations(reversed);
    writeFileSync(app, `export const createVerificationInput = () => ({ ...${JSON.stringify(input)}, schemaProbe: { observe() { throw Error("unexpected probe"); } } });`);
    try {
      for (const json of [true, false]) {
        const run = spawnSync(process.execPath, [cli, "verify", "--app", app, ...(json ? ["--json"] : [])], { encoding: "utf8", timeout: 15_000 });
        expect(run.status).toBe(2);
        expect(run.stderr).toBe("");
        const recheck = `openlup verify --app '${app}'${json ? " --json" : ""}`;
        if (json) {
          expect(JSON.parse(run.stdout)).toMatchObject({ state: "unknown", exitCode: 2, findings: expect.arrayContaining([
            expect.objectContaining({ code: "OPENLUP_E_APP_UNKNOWN", subject: "inventory_incomplete", recheck }),
            expect.objectContaining({ code: "OPENLUP_E_PORT_MISSING", module: "commerce", subject: "orders", recheck }),
            expect.objectContaining({ code: "OPENLUP_E_SET_MISMATCH", subject: "module-selection", recheck }),
          ]) });
        } else {
          expect(run.stdout).toContain("OPENLUP_E_APP_UNKNOWN");
          expect(run.stdout).toContain("OPENLUP_E_PORT_MISSING @openlup/platform/commerce orders");
          expect(run.stdout).toContain("OPENLUP_E_SET_MISMATCH @openlup/platform/commerce module-selection");
          expect(run.stdout).toContain(`Recheck: ${recheck}`);
        }
      }
    } finally {
      unlinkSync(app);
      rmdirSync(directory);
    }
  });

  it.each([
    { inventoryComplete: true, port: "schemaProbe", json: true, cliCheck: true },
    { inventoryComplete: true, port: "probeTimeoutMs", json: false, cliCheck: false },
    { inventoryComplete: false, port: "schemaProbe", json: false, cliCheck: true },
    { inventoryComplete: false, port: "probeTimeoutMs", json: true, cliCheck: false },
  ])("keeps an unrelated stale schema in CLI output for an unbound $port (complete=$inventoryComplete, json=$json)", async ({ inventoryComplete, port, json, cliCheck }) => {
    const input = composition();
    const [core, platform] = input.loadedPackages;
    const example = { ...platform!, name: "@openlup/example", modules: undefined };
    const manifest = { ...input.contributions[0]!.manifest, routes: [], schedules: [] };
    const empty = { handlers: [], routes: [], schedules: [] };
    const facts = {
      ...input, inventoryComplete, loadedPackages: [core!, example, { ...platform!, modules: [] }, platform!],
      contributions: [
        { ...empty, manifest: { ...manifest, name: example.name, module: undefined, requiredPorts: [] } },
        { ...empty, manifest: { ...manifest, requiredSchema: undefined, requiredPorts: [port] } },
      ],
    };
    const stale = await input.schemaProbe.observe(manifest.requiredSchema!);
    const state = inventoryComplete ? "unsatisfied" : "unknown";
    const expectedFindings = expect.arrayContaining([
      expect.objectContaining({ code: "OPENLUP_E_SET_MISMATCH", module: "commerce", subject: "module-selection" }),
      expect.objectContaining({ code: "OPENLUP_E_PORT_MISSING", package: "@openlup/platform", module: "commerce", subject: port }),
      expect.objectContaining({ code: "OPENLUP_E_SCHEMA_BEHIND", package: example.name, observed: expect.stringContaining("version_mismatch") }),
    ]);
    if (!cliCheck) {
      const report = await verifyApp({ ...facts, schemaProbe: { async observe() { return stale; } } });
      expect(report).toMatchObject({ state, findings: expectedFindings });
      return;
    }
    const directory = mkdtempSync(join(tmpdir(), "openlup-verify-"));
    const app = join(directory, "app.mjs");
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    writeFileSync(app, `export const createVerificationInput = () => ({ ...${JSON.stringify(facts)}, schemaProbe: { async observe() { return ${JSON.stringify(stale)}; } } });`);
    try {
      const run = spawnSync(process.execPath, [cli, "verify", "--app", app, ...(json ? ["--json"] : [])], { encoding: "utf8", timeout: 15_000 });
      const exitCode = inventoryComplete ? 1 : 2;
      expect(run.status).toBe(exitCode);
      expect(run.stderr).toBe("");
      if (json) {
        expect(JSON.parse(run.stdout)).toMatchObject({ state, exitCode, findings: expectedFindings });
      } else {
        expect(run.stdout).toContain(`verify: ${state}`);
        expect(run.stdout).toContain("OPENLUP_E_SET_MISMATCH @openlup/platform/commerce module-selection");
        expect(run.stdout).toContain(`OPENLUP_E_PORT_MISSING @openlup/platform/commerce ${port}`);
        expect(run.stdout).toContain("OPENLUP_E_SCHEMA_BEHIND @openlup/example schema-current");
        expect(run.stdout).toContain("version_mismatch");
      }
    } finally {
      unlinkSync(app);
      rmdirSync(directory);
    }
  });

  it.each([false, true])("does not borrow a duplicate's route or cadence evidence (reversed=%s)", async reversed => {
    const input = composition();
    const valid = input.contributions[0]!;
    const other = { ...valid, routes: [{ id: "orders", handle: vi.fn() }], manifest: {
      ...valid.manifest, schedules: [{ id: "order-expiry", cadenceSeconds: "private-fixture-value" as never }],
    } };
    const report = await verifyApp({ ...input, contributions: reversed ? [valid, other] : [other, valid] });
    expect(JSON.stringify(report)).not.toContain("private-fixture-value");
    const port = report.findings.find(item => item.code === "OPENLUP_E_PORT_MISSING")!;
    expect(port.observed).not.toContain("handler");
    expect(port.fix).toBe("Bind the selected adapter port in composition.");
    expect(report.findings.find(item => item.code === "OPENLUP_E_SCHEDULE_UNBOUND")?.fix)
      .toBe("Bind the actual schedule with its declared cadence to one host trigger.");
    expect(input.schemaProbe.observe).not.toHaveBeenCalled();
    expect(other.routes[0]!.handle).not.toHaveBeenCalled();
  });

  it("does not attribute a missing observer to a rejected kernel schema", async () => {
    const input = composition();
    const { manifest } = input.contributions[0]!;
    const kernel = { ...manifest, name: "@openlup/core", kind: "kernel" as const, module: undefined,
      requiredSchema: { ...manifest.requiredSchema!, migration: "private-fixture-value?credential" } };
    const report = await verifyApp({ ...input, schemaProbe: undefined as never,
      contributions: [{ manifest: kernel, handlers: [], routes: [], schedules: [] }] });
    expect(report.state).toBe("unknown");
    expect(report.findings.find(item => item.subject === "schemaProbe")?.fix).toBe("Bind a schema observation port.");
    expect(JSON.stringify(report)).not.toContain("private-fixture-value");
  });

  it.each(["empty", "conflict", "both", "duplicate-core", "complete", "malformed", "bad-row"] as const)("keeps the CLI refusal and observed package conflicts distinct: %s", async mode => {
    const { candidate, loadedPackages: [core, platform] } = composition();
    const conflict = mode === "conflict" || mode === "both";
    const inventoryComplete = mode === "conflict" || mode === "complete";
    const loadedPackages = mode === "empty" ? [] : mode === "duplicate-core" ? [core!, core!] :
      [core!, { ...platform!, modules: [], version: conflict ? "0.35.0" : platform!.version }];
    const observations = mode === "bad-row" ? [...loadedPackages, { ...core!, credential: "private-fixture-value" }] : loadedPackages;
    const facts = { candidate, inventoryComplete, loadedPackages: observations, contributions: mode === "malformed" ? {} as never : [], vocabulary: [], exemptions: [],
      bindings: { ports: {}, env: { KEY: "private-fixture-value" }, routes: {}, triggers: {} } };
    const expected = {
      empty: [], conflict: ["version"], both: ["version"], complete: [],
      "duplicate-core": ["inventory", "kernel"], malformed: ["inventory"],
      "bad-row": ["inventory", "kernel", "loaded-package"],
    };
    const expectedState = inventoryComplete ? (conflict ? "unsatisfied" : "ready") : "unknown";
    if (!["complete", "conflict", "both"].includes(mode)) {
      const report = await verifyApp({ ...facts, schemaProbe: { observe() { throw Error("unexpected probe"); } } });
      expect(JSON.stringify(report)).not.toContain("private-fixture-value");
      expect(report).toMatchObject({ formatVersion: 1, state: expectedState });
      const incomplete = report.findings.filter(row => row.subject === "inventory_incomplete");
      expect(incomplete).toHaveLength(inventoryComplete ? 0 : 1);
      const issues = report.findings.filter(row => row.code === "OPENLUP_E_SET_MISMATCH" && row.subject !== "inventory_incomplete");
      expect(issues.map(row => row.subject)).toEqual(expected[mode]);
      if (mode === "malformed") expect(issues[0]!.fix).toContain("arrays");
      return;
    }
    const directory = mkdtempSync(join(tmpdir(), "openlup-verify-"));
    const application = join(directory, "app.mjs");
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    writeFileSync(application, `export const createVerificationInput = () => ({ ...${JSON.stringify(facts)}, schemaProbe: { observe() { throw Error("unexpected probe"); } } });`);
    try {
      const run = spawnSync(process.execPath, [cli, "verify", "--app", application, "--json"], { encoding: "utf8", timeout: 15_000 });
      const exitCode = inventoryComplete ? (conflict ? 1 : 0) : 2;
      expect(run.status).toBe(exitCode);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain("private-fixture-value");
      const report = JSON.parse(run.stdout);
      expect(report).toMatchObject({ formatVersion: 1, command: "verify", exitCode, state: expectedState });
      const unknown = report.findings.filter((row: { code: string }) => row.code === "OPENLUP_E_APP_UNKNOWN");
      expect(unknown).toHaveLength(inventoryComplete ? 0 : 1);
      if (!inventoryComplete) expect(unknown[0]).toMatchObject({
        subject: "inventory_incomplete", recheck: `openlup verify --app '${application}' --json`,
      });
      const issues = report.findings.filter((row: { code: string }) => row.code === "OPENLUP_E_SET_MISMATCH");
      expect(issues.map((row: { subject: string }) => row.subject)).toEqual(expected[mode]);
      if (mode === "complete") expect(report).toMatchObject({ candidate, loadedPackages, findings: [] });
      if (conflict) expect(issues[0]).toMatchObject({ package: "@openlup/platform", fix: expect.stringContaining("@openlup/platform@0.36.0") });
    } finally {
      unlinkSync(application);
      rmdirSync(directory);
    }
  });

  it("explains an incomplete inventory gap in human output with an explicit recheck and omits it for a complete starter", () => {
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const starter = fileURLToPath(new URL("../../../../examples/neutral-store/verification-input.ts", import.meta.url));
    const starterRun = spawnSync(process.execPath, [cli, "verify", "--app", starter], { encoding: "utf8", timeout: 15_000 });
    expect(starterRun.status).toBe(1);
    expect(starterRun.stderr).toBe("");
    expect(starterRun.stdout).toContain("verify: unsatisfied");
    expect(starterRun.stdout).not.toContain("OPENLUP_E_APP_UNKNOWN");
    expect(starterRun.stdout).not.toContain("inventoryComplete");

    const directory = mkdtempSync(join(tmpdir(), "openlup-verify-incomplete-"));
    const app = join(directory, "incomplete.mjs");
    const { candidate, loadedPackages } = composition();
    const facts = { candidate, inventoryComplete: false, loadedPackages, contributions: [], vocabulary: [], exemptions: [],
      bindings: { ports: {}, env: {}, routes: {}, triggers: {} } };
    writeFileSync(app, `export const createVerificationInput = () => ({ ...${JSON.stringify(facts)}, schemaProbe: { observe() { throw Error("unexpected probe"); } } });`);
    try {
      const run = spawnSync(process.execPath, [cli, "verify", "--app", app], { encoding: "utf8", timeout: 15_000 });
      expect(run.status).toBe(2);
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain("verify: unknown");
      expect(run.stdout).toContain("OPENLUP_E_APP_UNKNOWN");
      expect(run.stdout).toContain("createVerificationInput()");
      expect(run.stdout).toContain("inventoryComplete");
      expect(run.stdout).toContain(`Recheck: openlup verify --app '${app}'`);
      expect(run.stdout).not.toContain("OPENLUP_E_SET_MISMATCH");
    } finally {
      unlinkSync(app);
      rmdirSync(directory);
    }
  });

  it.each(["missing", "ambiguous", "matched"])("checks a whole-package schema only for one matching loader row: %s", async mode => {
    const input = composition();
    const [core, platform] = input.loadedPackages;
    const row = { ...platform!, modules: undefined };
    const contribution = input.contributions[0]!;
    const loadedPackages = mode === "missing" ? [core!] : mode === "matched" ? [core!, row]
      : [core!, row, { ...row, kind: "invalid" as never }];
    const report = await verifyApp({
      ...input, loadedPackages,
      contributions: [{ ...contribution, manifest: { ...contribution.manifest, module: undefined } }],
    });
    expect(input.schemaProbe.observe).toHaveBeenCalledTimes(mode === "matched" ? 1 : 0);
    expect(report.findings.some(item => item.code === "OPENLUP_E_SCHEMA_BEHIND")).toBe(mode === "matched");
    expect(report.state).toBe(mode === "ambiguous" ? "unknown" : "unsatisfied");
    if (mode === "ambiguous") expect(report.loadedPackages).toEqual([core, row]);
  });

  it("keeps observed binding and schema refusals alongside an incomplete inventory", async () => {
    const input = composition();
    const report = await verifyApp({ ...input, inventoryComplete: false });
    expect(report.state).toBe("unknown");
    expect(report.findings.map(item => item.code)).toEqual([
      "OPENLUP_E_PORT_MISSING", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_SCHEMA_BEHIND", "OPENLUP_E_SET_MISMATCH",
    ]);
    expect(report.findings.at(-1)).toMatchObject({ subject: "inventory_incomplete", observed: expect.stringContaining("incomplete") });
  });

  it("reports the binder, stale schema and unwired schedule from existing readiness, then turns green after repair", async () => {
    const input = composition();
    const report = await verifyApp(input);
    expect(report.state).toBe("unsatisfied");
    expect(report.findings.map(item => item.code).sort()).toEqual(["OPENLUP_E_PORT_MISSING", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_SCHEMA_BEHIND"]);
    for (const finding of report.findings) {
      expect(finding.observed).toBeTruthy();
      expect(finding.cause).toBeTruthy();
      expect(finding.fix).toBeTruthy();
      expect(finding.recheck).toContain("openlup verify");
      expect(finding.evidence.declared).toBeTruthy();
      expect(finding.evidence.bound).toBeTruthy();
      expect(finding.evidence.checked).toBeTruthy();
      expect(finding.evidence.unknown.length).toBeGreaterThan(0);
    }
    const port = report.findings.find(item => item.code === "OPENLUP_E_PORT_MISSING")!;
    expect(port.fix).toContain('bindings.ports["@openlup/platform/commerce:orders"]');
    const schedule = report.findings.find(item => item.code === "OPENLUP_E_SCHEDULE_UNBOUND")!;
    expect(schedule.fix).toContain('bindings.triggers["@openlup/platform/commerce:order-expiry"]');
    const schema = report.findings.find(item => item.code === "OPENLUP_E_SCHEMA_BEHIND")!;
    expect(schema.fix).toContain("app-migrations/current.sql");
    expect(schema.observed).toContain('"schema-old"');
    expect(schema.observed).toContain('"schema-current"');

    input.bindings = { ...input.bindings,
      ports: { "@openlup/platform/commerce:orders": { read: () => [] } },
      triggers: { "@openlup/platform/commerce:order-expiry": input.contributions[0]!.schedules[0]!.run },
    };
    input.schemaProbe = { observe: async requirement => ({ database: input.candidate.database, version: requirement.version, objects: requirement.objects.map(object => ({ object, present: true })) }) };
    expect((await verifyApp(input)).state).toBe("ready");
    expect((await verifyApp(input)).findings).toEqual([]);
    input.bindings = { ...input.bindings, routes: {} };
    const routeReport = await verifyApp(input);
    expect(routeReport.findings).toHaveLength(1);
    expect(routeReport.findings[0]!.fix).toContain('bindings.routes["@openlup/platform/commerce:orders"]');
    expect(routeReport.findings[0]!.observed).toContain("object/function supplied");
    expect(routeReport.findings[0]!.cause).toContain("route handler");
    expect(input.contributions[0]!.schedules[0]!.run).not.toHaveBeenCalled();
    expect(input.contributions[0]!.routes[0]!.handle).not.toHaveBeenCalled();
  });

  it("does not turn declaration-only ports or different schedule callables into bindings", async () => {
    const input = composition();
    input.bindings = { ...input.bindings,
      ports: { "@openlup/platform/commerce:orders": "orders-adapter" },
      triggers: { "@openlup/platform/commerce:order-expiry": () => undefined },
    };
    const report = await verifyApp(input);
    expect(report.findings.map(item => item.code)).toContain("OPENLUP_E_PORT_MISSING");
    expect(report.findings.map(item => item.code)).toContain("OPENLUP_E_SCHEDULE_UNBOUND");
  });

  it("keeps an unavailable or wrong-database schema unknown without leaking probe errors", async () => {
    const input = composition();
    input.schemaProbe = { observe: async () => { throw new Error("synthetic-private-connection-detail"); } };
    const report = await verifyApp(input);
    expect(report.state).toBe("unknown");
    expect(JSON.stringify(report)).not.toContain("synthetic-private-connection-detail");
    const schema = report.findings.find(item => item.code === "OPENLUP_E_SCHEMA_BEHIND")!;
    expect(schema.observed).toBe("probe_unavailable");
    expect(schema.evidence.checked).toContain("Unknown");
    input.schemaProbe = { observe: async requirement => ({ database: "other-database", version: requirement.version, objects: requirement.objects.map(object => ({ object, present: true })) }) };
    expect((await verifyApp(input)).state).toBe("unknown");
  });
});

const digest = `sha256:${"ab".repeat(32)}`;
const build = { packages: [{ name: "@openlup/platform", version: "1.5.1" }], clients: [{ name: "web", digest }], proofFile: null };
const storefront = {
  configurations: ["local"], bindingFile: "host.ts", recheck: "npm run proof -- --scenario {scenario}",
  declaredOperations: Object.fromEntries(purchaseContinuationFlow.operations.map(id => [id, "checkout.ts"])),
  boundOperations: purchaseContinuationFlow.operations, build,
} satisfies StorefrontReadinessObservation;

function verdicts(): StorefrontVerdict[] {
  return purchaseContinuationFlow.tiers.flatMap(tier => tier.scenarios.flatMap(scenario => (tier.widths ?? [320, 1280]).map(width => {
    const target = storefrontScenarios.find(item => item.id === scenario.id)!;
    const control = effectiveControl(target, "refuse_changed", []);
    return {
      formatVersion: 1, runId: "run-0001", completedAt: "2026-01-01T00:00:00.000Z",
      tier: tier.id, scenario: scenario.id, profile: "local", channel: "browser_ui", width, result: scenario.result,
      control: { kind: control.kind, negates: control.negates, applied: control.kind !== "none",
        ...(control.action ? { action: control.action } : {}) },
      build: { source: "ci", ...structuredClone(build) }, stimulus: {}, steps: [], findings: [],
      harness: { runnerVersion: "1.5.1", catalogueVersion: 1, adapter: { kind: "default", digest: null, fields: [] },
        observer: tier.id === "fixture_preview" ? "fixture" : "package", autoProgress: [], declaredOutcomes: [] },
      durations: { totalMs: 0, byPhase: {} },
    };
  })));
}

describe("storefront verification", () => {
  it("retains the exact installed flow requirements, gap and shared frozen aliases", () => {
    const recovery = [
      { id: "lost_response_reload", result: "passed" },
      { id: "duplicate_submit", result: "safety_only" },
      { id: "lost_response_edited_payload", result: "passed" },
    ];
    expect(lifecycleFlow).toBe(purchaseContinuationFlow);
    expect(purchaseContinuationFlow).toEqual({
      id: "purchase_continuation", supported: true,
      operations: ["checkout.create", "checkout.read", "checkout.continuation", "checkout.payment", "checkout.recovery"],
      channels: [{ id: "browser_ui", widths: [320, 1280] }],
      tiers: [
        { id: "fixture_preview", widths: [320, 1280], scenarios: [...recovery, { id: "paid_pending_activation", result: "passed" }] },
        { id: "postgres_sandbox", widths: [1280], scenarios: [...recovery, { id: "reload_pending_attempt", result: "passed" }, { id: "decline_retry", result: "passed" }] },
      ],
      gaps: [{ observed: "paid_pending_activation is outside the required postgres_sandbox coverage.",
        cause: "The starter PostgreSQL driver does not produce activation_pending.",
        fix: expect.any(String), recheck: expect.any(String) }],
    });
    const frozen = (value: unknown): boolean => value === null || typeof value !== "object"
      || Object.isFrozen(value) && Object.values(value).every(frozen);
    expect(frozen(purchaseContinuationFlow)).toBe(true);
    expect(purchaseContinuationFlow.tiers[0]!.scenarios[0]).toBe(purchaseContinuationFlow.tiers[1]!.scenarios[0]);
  });

  it("prints the nonblocking PostgreSQL activation gap in verify text and JSON when both tiers qualify", () => {
    const directory = mkdtempSync(join(tmpdir(), "openlup-storefront-gap-"));
    const application = join(directory, "app.mjs");
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const evidence = verdicts();
    const activation = evidence.find(row => row.scenario === "paid_pending_activation")!;
    evidence.push({
      ...activation, tier: "postgres_sandbox", result: "not_run", control: { ...activation.control, applied: false },
      harness: { ...activation.harness, observer: "package" },
    });
    writeFileSync(application, `export const createVerificationInput = () => (${JSON.stringify({
      ...composition(), storefront: { ...storefront, judgedVerdicts: evidence },
    })});\n`);
    try {
      const verify = (...options: string[]) => {
        const run = spawnSync(process.execPath, [cli, "verify", "--app", application, ...options], { encoding: "utf8", timeout: 15_000 });
        expect(run.error).toBeUndefined();
        expect(run.stderr).toBe("");
        return run.stdout;
      };
      const json = JSON.parse(verify("--json"));
      expect(json.storefront.flows[0].proven).toMatchObject({
        state: "met",
        tiers: [
          { id: "fixture_preview", state: "met" },
          { id: "postgres_sandbox", state: "met", present: expect.arrayContaining([
            expect.objectContaining({ scenario: "paid_pending_activation", result: "not_run" }),
          ]) },
        ],
        gaps: [{ observed: "paid_pending_activation is outside the required postgres_sandbox coverage." }],
      });
      const output = verify();
      expect(output).toContain("proven met.");
      expect(output).toContain("Observed: paid_pending_activation is outside the required postgres_sandbox coverage.");
      expect(output).toContain("Cause: The starter PostgreSQL driver does not produce activation_pending.");
    } finally {
      unlinkSync(application);
      rmdirSync(directory);
    }
  });

  it("uses the control identities from the scenario catalogue", () => {
    const identity = ({ kind, action, negates }: EffectiveControl) => ({ kind, ...(action === undefined ? {} : { action }), negates });
    const projected = Object.fromEntries(storefrontScenarios.map(scenario => {
      const expected = POLICIES.map(policy => identity(effectiveControl(scenario, policy, [])));
      const unique = [...new Map(expected.map(control => [JSON.stringify(control), control])).values()];
      const action = scenario.control.kind === "omit_action" ? scenario.control.action : undefined;
      const autoProgress = action ? { action, expected: identity(effectiveControl(scenario, POLICIES[0], [action])) } : undefined;
      return [scenario.id, { expected: unique, ...(autoProgress ? { autoProgress } : {}) }];
    }));
    expect(storefrontRegistry.scenarioControls).toEqual(projected);
  });

  it("reports a missing operation with its composition file and accepts a checked recipe receipt only as host evidence", () => {
    const input = { ...storefront, boundOperations: storefront.boundOperations.slice(1) };
    const report = evaluateStorefrontFlow(purchaseContinuationFlow, input);
    expect(report.supported.state).toBe("met");
    expect(report.bound).toMatchObject({ state: "unmet", findings: [{ file: "checkout.ts", observed: "checkout.create is declared but unbound.", fix: expect.stringContaining("checkout.ts") }] });
    expect(report.proven.state).toBe("not_run");
    const receipt = { binding: "checkout.create", mountProof: "recipes/mount-proof.test.ts", bindingRechecked: true };
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...input, recipeReceipts: [{ ...receipt, bindingRechecked: false }] }).bound.state).toBe("unmet");
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...input, recipeReceipts: [receipt] })).toMatchObject({
      bound: { state: "met", scope: expect.stringContaining("Host bindings only") },
      proven: { state: "not_run" },
    });
  });

  it("requires the descriptor widths, channel and every host configuration", () => {
    const evidence = verdicts();
    const evaluate = (input: Partial<typeof storefront> = {}, supplied = evidence) =>
      evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, ...input, verdicts: supplied });
    expect(evaluate().proven.state).toBe("met");
    expect(evaluate().proven.tiers[0]?.present[0]).toMatchObject({
      tier: "fixture_preview", profile: "local", channel: "browser_ui", width: 320,
      source: "ci", workspaceClaim: true, freshness: "current", observer: "fixture", adapterDigest: null, autoProgress: [],
    });
    expect(evaluate({}, evidence.filter(item => item.width === 1280)).proven.findings[0]?.observed).toContain("at 320px: no verdict");
    expect(evaluate({}, evidence.map(item => ({ ...item, channel: "agent_protocol" }))).proven.state).toBe("unmet");
    expect(evaluate({ configurations: ["local", "other"] }).proven.findings[0]?.observed).toContain("for other via browser_ui");
    expect(evaluate({ configurations: [] }).proven.state).toBe("unmet");
  });

  it.each(["packages", "clients", "proofFile"] as const)("marks a verdict for different %s stale and rechecks through the proof command", part => {
    const evidence = verdicts();
    const item = evidence[0]!;
    if (part === "packages") item.build.packages[0]!.version = "1.0.0";
    if (part === "clients") item.build.clients[0]!.digest = `sha256:${"cd".repeat(32)}`;
    if (part === "proofFile") item.build.proofFile = digest;
    const report = evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: evidence });
    expect(report.proven.state).toBe("unmet");
    expect(report.proven.tiers[0]?.present[0]?.freshness).toBe("stale");
    expect(report.proven.findings[0]).toMatchObject({ observed: expect.stringContaining("stale"), recheck: "npm run proof -- --scenario lost_response_reload" });
    expect(report.plantedDefects).not.toContainEqual(expect.objectContaining({ scenario: item.scenario, width: item.width, tier: item.tier }));
  });

  it("uses the newest result, distinguishing vacuity and an unapplied control from a caught defect", () => {
    const evidence = verdicts();
    const item = evidence[0]!;
    const retry = evidence.find(row => row.control.kind === "omit_action")!;
    retry.control.applied = false;
    const tiedAdverse = { ...item, runId: "run-0002", result: "failed" };
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: [tiedAdverse, ...evidence] }).proven.state).toBe("unmet");
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: [...evidence, tiedAdverse] }).proven.state).toBe("unmet");
    const newer = { ...item, completedAt: "2026-01-02T00:00:00.000Z", result: "vacuous" };
    const report = evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: [newer, ...evidence] });
    expect(report.proven.state).toBe("unmet");
    expect(report.plantedDefects).toEqual(expect.arrayContaining([
      expect.objectContaining({ width: item.width, result: "not_caught", control: expect.objectContaining({ kind: "block_read" }) }),
      expect.objectContaining({ width: retry.width, result: "not_planted", control: expect.objectContaining({ kind: "omit_action", action: "retry_payment" }) }),
      expect.objectContaining({ result: "caught", control: expect.objectContaining({ kind: "other_policy" }) }),
    ]));
    const contradicted = { ...newer, result: "passed", findings: [{
      code: "vacuous_progress", run: "control", step: 0,
      observed: "The control run reached the expected state.", cause: "The control did not prevent progress.",
      fix: "Apply the control.", recheck: "Run the proof again.",
    }] } satisfies StorefrontVerdict;
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: [contradicted, ...verdicts()] }).proven.state).toBe("unmet");
    for (const result of ["failed", "not_run", "safety_only", "future_result"]) {
      expect(evaluateStorefrontFlow(purchaseContinuationFlow, { ...storefront, verdicts: [{ ...newer, result }, ...evidence] }).proven.state).toBe("unmet");
    }
  });

  it.each([
    ["postgres_sandbox", "fixture", "package"],
    ["fixture_preview", "package", "fixture"],
  ])("refuses a judged %s verdict from the %s observer", async (tier, observer, compatible) => {
    const evidence = verdicts();
    const changed = evidence.find(row => row.tier === tier && row.control.applied)!;
    changed.harness.observer = observer;
    const verify = async () => (await verifyApp({
      ...composition(), storefront: { ...storefront, judgedVerdicts: evidence },
    })).storefront!;
    const rejectedReport = await verify();
    const rejected = rejectedReport.flows[0]!;
    expect(rejected.proven.state).toBe("unmet");
    expect(rejectedReport.sellStatus.capabilities.find(row => row.id === "purchase_continuation")?.proof).toBe("unmet");
    expect(rejected.proven.tiers.find(row => row.id === tier)?.state).toBe("unmet");
    expect(rejected.proven.findings).toEqual(expect.arrayContaining([expect.objectContaining({
      observed: expect.stringContaining(observer),
      cause: expect.stringContaining(tier),
      fix: expect.stringContaining(compatible),
      recheck: expect.stringContaining(changed.scenario),
    })]));
    const slot = { scenario: changed.scenario, tier, width: changed.width, result: "caught" };
    expect(rejected.plantedDefects).not.toContainEqual(expect.objectContaining(slot));
    expect(rejected.proven.tiers.find(row => row.id === tier)?.present).toContainEqual(
      expect.objectContaining({ observer, result: "failed", freshness: "current" }),
    );
    for (const kind of tier === "postgres_sandbox" ? [compatible, "store"] : [compatible]) {
      changed.harness.observer = kind;
      const acceptedReport = await verify();
      expect(acceptedReport.sellStatus.capabilities.find(row => row.id === "purchase_continuation")?.proof).toBe("proven");
      const accepted = acceptedReport.flows[0]!;
      expect(accepted.proven.state).toBe("met");
      expect(accepted.plantedDefects).toContainEqual(expect.objectContaining(slot));
    }
  });

  it.each([
    [{ profile: "retired" }, "configuration"],
    [{ channel: "agent_protocol" }, "channel"],
    [{ width: 390 }, "width"],
    [{ tier: "retired_tier" }, "tier"],
  ] as const)("diagnoses a current activation verdict outside the required slot %j", async (change, dimension) => {
    const activation = verdicts().find(row => row.scenario === "paid_pending_activation" && row.width === 320)!;
    const row = { ...activation, ...change };
    const report = await verifyApp({ ...composition(), storefront: { ...storefront, verdicts: [row] } });
    const flow = report.storefront!.flows[0]!;
    expect(flow.proven.state).toBe("unmet");
    expect(flow.plantedDefects).toEqual([]);
    const displayed = flow.proven.tiers.find(tier => tier.id === row.tier)!.present[0]!;
    expect(displayed.refusal).toMatchObject({
      observed: expect.stringContaining(activation.scenario),
      cause: expect.stringContaining(dimension),
      fix: expect.any(String),
      recheck: expect.stringContaining(activation.scenario),
    });
    expect(flow.proven.findings).toContainEqual(displayed.refusal);
    expect(displayed.result).toBe("failed");
  });

  it.each([
    ["reload_pending_attempt", "postgres_sandbox", "fixture_preview"],
    ["decline_retry", "postgres_sandbox", "fixture_preview"],
    ["paid_pending_activation", "fixture_preview", "postgres_sandbox"],
  ] as const)("directs %s recorded outside %s to the required proof tier (recorded at %s)", async (scenario, requiredTier, recordedTier) => {
    const width = 1280;
    const row = verdicts().find(item => item.scenario === scenario && item.tier === requiredTier && item.width === width)!;
    row.tier = recordedTier;
    row.harness.observer = recordedTier === "fixture_preview" ? "fixture" : "package";
    const recheckByTier = {
      fixture_preview: "npm run proof:fixture -- --scenario {scenario} --width {width}",
      postgres_sandbox: "npm run proof:postgres -- --scenario {scenario} --width {width}",
    };
    const report = await verifyApp({ ...composition(), storefront: { ...storefront, verdicts: [row], recheckByTier } });
    const displayed = report.storefront!.flows[0]!.proven.tiers.find(tier => tier.id === recordedTier)!.present[0]!;
    expect(displayed).toMatchObject({
      scenario, width, result: "failed", freshness: "current",
      refusal: {
        fix: `Run ${scenario} at ${requiredTier}, the tier that requires it.`,
        recheck: recheckByTier[requiredTier].replace("{scenario}", scenario).replace("{width}", String(width)),
      },
    });
  });

  it.each([
    ["continue_payment", "awaiting_payment"],
    ["retry_payment", "paid"],
  ])("refuses an applied %s control in the activation proof slot", async (action, negates) => {
    const rows = verdicts();
    const activation = rows.find(row => row.scenario === "paid_pending_activation" && row.width === 320)!;
    activation.control = { kind: "omit_action", action, negates, applied: true };
    const report = await verifyApp({ ...composition(), storefront: { ...storefront, judgedVerdicts: rows } });
    const flow = report.storefront!.flows[0]!;
    expect(flow.proven.tiers[0]!.state).toBe("unmet");
    expect(flow.proven.tiers[0]!.present).toContainEqual(expect.objectContaining({
      scenario: activation.scenario, width: 320, refusal: expect.objectContaining({ cause: expect.stringContaining("block_read") }),
    }));
    expect(flow.plantedDefects).not.toContainEqual(expect.objectContaining({ scenario: activation.scenario, width: 320, result: "caught" }));
    expect(flow.plantedDefects).toContainEqual(expect.objectContaining({ scenario: activation.scenario, width: 1280, result: "caught" }));
  });

  it("projects only the host-judged snapshot into sell status and caught defects", async () => {
    const evidence = verdicts();
    const slot = { scenario: "lost_response_reload", tier: "fixture_preview", width: 320,
      control: { kind: "block_read", applied: true, negates: "awaiting_payment" } };
    const base = { ...storefront, conditions: { subscriptions: true, uses_purchase_continuation: true } };
    async function read(input: StorefrontReadinessObservation) {
      const report = (await verifyApp({ ...composition(), storefront: input })).storefront!;
      expect(storefrontSellStatus(input)).toEqual(report.sellStatus);
      const capability = report.sellStatus.capabilities.find(row => row.id === "purchase_continuation")!;
      const pending = report.sellStatus.summary.split(" | ").find(section => section.startsWith("proof pending"))!;
      return { capability, pending, flow: report.flows[0]!, sellStatus: report.sellStatus };
    }
    const judged = await read({ ...base, judgedVerdicts: evidence });
    expect(judged.flow.proven.state).toBe("met");
    expect(judged.capability.proof).toBe("proven");
    expect(judged.pending).not.toContain("purchase_continuation");
    expect(judged.sellStatus.capabilities.filter(row => row.id !== judged.capability.id).every(row => row.proof === "not_run")).toBe(true);
    expect(judged.flow.plantedDefects).toContainEqual(expect.objectContaining({ ...slot, result: "caught" }));

    const legacy = await read({ ...base, verdicts: evidence });
    expect(legacy.flow.proven.state).toBe("unmet");
    expect(legacy.capability.proof).toBe("unmet");
    expect(legacy.pending).toContain("purchase_continuation");
    expect(legacy.flow.proven.tiers[0]!.present).toContainEqual(expect.objectContaining({
      ...slot, result: "passed", freshness: "current",
      refusal: expect.objectContaining({ fix: expect.stringContaining("supply the judged snapshot") }),
    }));
    expect(legacy.flow.plantedDefects.filter(row => row.result === "caught")).toEqual([]);
    const stale = await read({ ...base, verdicts: evidence, build: { ...build, proofFile: digest } });
    expect(stale.flow.proven.findings).toContainEqual(expect.objectContaining({ observed: expect.stringContaining("stale verdict") }));

    const empty = await read({ ...base, verdicts: evidence, judgedVerdicts: [] });
    expect(empty.flow.proven.tiers.flatMap(tier => tier.present)).toEqual([]);
    expect(empty.flow.proven.state).toBe("not_run");
    expect(empty.capability.proof).toBe("not_run");
  });

  it("adds a flow list and sell status only for opt-in consumers", async () => {
    const input = composition();
    expect(await verifyApp(input)).not.toHaveProperty("storefront");
    const evidence = verdicts();
    const report = await verifyApp({ ...input, storefront: { ...storefront, conditions: { subscriptions: true, takes_cards: false },
      boundCapabilities: ["recurring_consent_evidence"], judgedVerdicts: evidence } });
    const parsed = JSON.parse(JSON.stringify(report));
    expect(parsed.storefront.flows).toMatchObject([
      { id: "purchase_continuation", build, proven: { state: "met" } },
      { id: "quote_session", build, proven: { state: "not_run" } },
    ]);
    const another = { ...purchaseContinuationFlow, id: "another_flow" };
    const flows = [purchaseContinuationFlow, another].map(descriptor => evaluateStorefrontFlow(descriptor, { ...storefront, verdicts: evidence }));
    expect(flows[0]).toEqual(parsed.storefront.flows[0]);
    const withOptionalPg320 = evaluateStorefrontFlow(purchaseContinuationFlow, {
      ...storefront,
      verdicts: [...evidence, {
        ...evidence.find(item => item.tier === "postgres_sandbox")!,
        width: 320,
        control: { kind: "block_read", applied: true, negates: "awaiting_payment" },
      }],
    });
    expect(withOptionalPg320.proven.findings).toEqual([]);
    expect(withOptionalPg320.plantedDefects).toContainEqual(expect.objectContaining({
      scenario: "lost_response_reload", tier: "postgres_sandbox", width: 320, result: "caught",
    }));
    expect(evaluateStorefrontFlow(purchaseContinuationFlow, {
      ...storefront,
      verdicts: [...evidence, { ...evidence.find(item => item.tier === "postgres_sandbox")!, width: 500 }],
    }).proven.findings).toContainEqual(expect.objectContaining({
      observed: expect.stringContaining("at 500px has an incompatible width"),
      fix: expect.stringContaining("1280px"),
      recheck: "npm run proof -- --scenario lost_response_reload",
    }));
    expect(flows.map(flow => flow.id)).toEqual(["purchase_continuation", "another_flow"]);
    expect(parsed.storefront.sellStatus.capabilities.map((row: { id: string }) => row.id)).toEqual(storefrontCapabilities.map(row => row.id));
    expect(parsed.storefront.sellStatus.capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "recurring_consent_evidence", condition: "applies", closedBy: "platform", hostBinding: "bound", proof: "not_run" }),
      expect.objectContaining({ id: "embedded_card_element", condition: "does_not_apply", level: "unsupported" }),
      expect.objectContaining({ id: "address_region", condition: "undeclared", level: "supported", guide: expect.stringContaining("#address_region") }),
    ]));
    expect(storefrontSellStatus().summary).toContain("conditions undeclared");
    expect(input.contributions[0]!.routes[0]!.handle).not.toHaveBeenCalled();

    const quoteFlow = parsed.storefront.flows.find((flow: { id: string }) => flow.id === "quote_session");
    expect(quoteFlow).toBeDefined();
    const quoteNotRunReport = await verifyApp({
      ...input,
      storefront: {
        ...storefront,
        conditions: { subscriptions: true, takes_cards: false },
        boundCapabilities: ["recurring_consent_evidence"],
        judgedVerdicts: [
          ...evidence,
          {
            ...evidence.find(item => item.tier === "postgres_sandbox")!,
            scenario: "stale_quote",
            result: "not_run",
            control: { kind: "none", negates: "pricing", applied: false },
            steps: [{ run: "clean", action: "refresh_quote", clientBuild: "owned:digest", commands: [] }],
          },
        ],
      },
    });
    const quoteAfter = quoteAfterParse(quoteNotRunReport);
    expect(quoteAfter.proven.findings.filter((f: { observed: string }) => f.observed.includes("outside the required tier coverage"))).toEqual([]);
  });
});

function quoteAfterParse(report: Awaited<ReturnType<typeof verifyApp>>) {
  return JSON.parse(JSON.stringify(report)).storefront.flows.find((flow: { id: string }) => flow.id === "quote_session");
}

describe("truthful readiness JSON contract", () => {
  const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
  const fullBuild = {
    packages: [
      { name: "@openlup/core", version: "1.23.0" },
      { name: "@openlup/platform", version: "1.23.0" },
    ],
    clients: [{ name: "managed", digest }],
    proofFile: `sha256:${"cd".repeat(32)}`,
  };
  const allOps = [...new Set(storefrontFlows.flatMap(flow => flow.operations))];

  function readyStoreInput(storefrontOverride: Partial<StorefrontReadinessObservation> = {}): ReadinessInput {
    const allVerdicts: StorefrontVerdict[] = storefrontFlows.flatMap(flow =>
      flow.tiers.flatMap(tier => tier.scenarios.flatMap(scenario => (tier.widths ?? [320, 1280]).map(width => {
        const target = storefrontScenarios.find(s => s.id === scenario.id)!;
        const control = effectiveControl(target, "refuse_changed", []);
        return {
          formatVersion: 1 as const, runId: `run-${scenario.id}-${tier.id}-${width}`, completedAt: "2030-01-15T12:00:00.000Z",
          tier: tier.id, scenario: scenario.id, profile: "local", channel: "browser_ui" as const, width, result: scenario.result,
          control: { kind: control.kind, negates: control.negates, applied: control.kind !== "none", ...(control.action ? { action: control.action } : {}) },
          build: { source: "ci" as const, ...structuredClone(fullBuild) }, stimulus: {}, steps: [], findings: [],
          harness: { runnerVersion: "1.23.0", catalogueVersion: 1, adapter: { kind: "default" as const, digest: null, fields: [] }, observer: tier.id === "fixture_preview" ? "fixture" as const : "package" as const, autoProgress: [], declaredOutcomes: [] },
          durations: { totalMs: 10, byPhase: {} },
        };
      }))));

    return {
      candidate: { artifact: digest, configuration: "local", environment: "local", database: "db-local", schema: "schema-current" },
      inventoryComplete: true,
      loadedPackages: [
        { name: "@openlup/core", version: "1.23.0", kind: "kernel" },
        { name: "@openlup/platform", version: "1.23.0", kind: "rail", modules: [] },
      ],
      contributions: [], vocabulary: [], exemptions: [],
      bindings: { ports: {}, routes: {}, triggers: {}, env: {} },
      schemaProbe: { observe: async () => ({ database: "db-local", version: "schema-current", objects: [] }) },
      storefront: {
        configurations: ["local"], bindingFile: "host/native-composition.ts",
        declaredOperations: Object.fromEntries(allOps.map(op => [op, "host/purchase-composition.ts"])),
        boundOperations: allOps, build: fullBuild, judgedVerdicts: allVerdicts,
        recheck: "npm run proof:postgres -- --scenario {scenario}",
        ...storefrontOverride,
      },
    };
  }

  function runVerifyJson(input: ReadinessInput) {
    const dir = mkdtempSync(join(tmpdir(), "openlup-verify-contract-"));
    const app = join(dir, "app.mjs");
    writeFileSync(app, `export const createVerificationInput = () => ({ ...${JSON.stringify(input)}, schemaProbe: { async observe() { return { database: "db-local", version: "schema-current", objects: [] }; } } });\n`);
    try {
      const run = spawnSync(process.execPath, [cli, "verify", "--app", app, "--json"], { encoding: "utf8", timeout: 15_000 });
      expect(run.stderr).toBe("");
      const lines = run.stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      return { exitCode: run.status, body: JSON.parse(lines[0]!) };
    } finally {
      unlinkSync(app);
      rmdirSync(dir);
    }
  }

  async function runVerifyInProcess(input: ReadinessInput) {
    const body = await verifyApp(input);
    const exitCode = body.status === "satisfied" ? 0 : body.status === "unknown" ? 2 : 1;
    return { exitCode, body };
  }

  it("blocks satisfied on unbound payment/tax providers, emits concrete nextAction and exit 1, then flips to satisfied when fixed", async () => {
    const unbound = readyStoreInput({
      providers: [
        { kind: "payments", requested: "card-gateway", effective: "unbound", file: "owned/brief.ts", bound: false, passed: false, code: "starter_payment_provider_unbound", observed: 'Payment provider "card-gateway" is configured, but no matching adapter is bound.', cause: "A provider name alone never binds an adapter.", fix: 'Set providers.payments to "simulator" or mount card-gateway.', recheck: "./lifecycle verify --json" },
        { kind: "tax", requested: "card-gateway-tax", effective: "unbound", file: "owned/brief.ts", bound: false, passed: false, code: "starter_tax_provider_unbound", observed: 'Tax provider "card-gateway-tax" is configured, but no matching adapter is bound.', cause: "A provider name alone never binds a tax adapter.", fix: 'Use local-test-table or mount card-gateway-tax.', recheck: "./lifecycle verify --json" },
      ],
    });
    const failed = runVerifyJson(unbound);
    expect(failed.exitCode).toBe(1);
    expect(failed.body).toMatchObject({ formatVersion: 1, mode: "local", target: "local", status: "unsatisfied", state: "unsatisfied", notForLive: true });
    expect(failed.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "provider:payments", kind: "provider", supported: true, bound: false, passed: false }),
      expect.objectContaining({ id: "provider:tax", kind: "provider", supported: true, bound: false, passed: false }),
    ]));
    expect(failed.body.nextAction).toMatchObject({ type: "configure", code: "starter_payment_provider_unbound", file: "owned/brief.ts", field: "providers.payments" });

    const briefSource = runVerifyJson(readyStoreInput({
      providers: [
        { kind: "payments", requested: "card-gateway", effective: "unbound", file: "brief.json", bound: false, passed: false, code: "starter_payment_provider_unbound", observed: 'Payment provider "card-gateway" is configured, but no matching adapter is bound.', cause: "A provider name alone never binds an adapter.", fix: 'Set providers.payments to "simulator" or mount card-gateway.', recheck: "Run ./lifecycle up --brief <file>, then ./lifecycle readiness --json." },
      ],
    }));
    expect(briefSource.exitCode).toBe(1);
    expect(briefSource.body.nextAction).toMatchObject({ type: "configure", code: "starter_payment_provider_unbound", file: "brief.json", field: "providers.payments", recheck: "Run ./lifecycle up --brief <file>, then ./lifecycle readiness --json." });

    const fixed = runVerifyJson(readyStoreInput({
      providers: [
        { kind: "payments", requested: "simulator", effective: "simulator", file: "owned/brief.ts", bound: true, passed: true, observed: "payments uses simulator.", cause: "", fix: "", recheck: "./lifecycle verify --json" },
        { kind: "tax", requested: "local-test-table", effective: "local-test-table", file: "owned/brief.ts", bound: true, passed: true, observed: "tax uses local-test-table.", cause: "", fix: "", recheck: "./lifecycle verify --json" },
      ],
    }));
    expect(fixed.exitCode).toBe(0);
    expect(fixed.body).toMatchObject({ formatVersion: 1, status: "satisfied", state: "ready", notForLive: true, nextAction: null });
    expect(fixed.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "provider:payments", supported: true, bound: true, passed: true }),
      expect.objectContaining({ id: "provider:tax", supported: true, bound: true, passed: true }),
    ]));
  });

  it("distinguishes disabled renewals and stopped worker (passed: false, exit 1) from unanswered worker (passed: null, exit 2)", async () => {
    const disabledRenewal = await runVerifyInProcess(readyStoreInput({
      providers: [{ kind: "renewals", schedule: true, requested: "on", effective: "off", file: "owned/renewal.config.ts", bound: false, passed: false, observed: "Renewals are off.", cause: "Renewals default off.", fix: "Set enabled: true.", recheck: "./lifecycle verify --json" }],
    }));
    expect(disabledRenewal.exitCode).toBe(1);
    expect(disabledRenewal.body.status).toBe("unsatisfied");
    expect(disabledRenewal.body.items).toContainEqual(expect.objectContaining({ id: "schedule:renewals", kind: "schedule", bound: false, passed: false }));

    const stoppedWorker = await runVerifyInProcess(readyStoreInput({
      providers: [{ kind: "worker", schedule: true, requested: "running", effective: "stopped", file: "compose.yaml", bound: false, passed: false, observed: "Worker is stopped.", cause: "Worker exited.", fix: "Run ./lifecycle up.", recheck: "./lifecycle verify --json" }],
    }));
    expect(stoppedWorker.exitCode).toBe(1);
    expect(stoppedWorker.body.status).toBe("unsatisfied");
    expect(stoppedWorker.body.items).toContainEqual(expect.objectContaining({ id: "worker:worker", kind: "worker", bound: false, passed: false }));
    expect(stoppedWorker.body.nextAction).toMatchObject({ type: "run", command: "./lifecycle up", recheck: "./lifecycle verify --json" });

    const heldWorker = await runVerifyInProcess(readyStoreInput({
      providers: [{ kind: "worker", schedule: true, requested: "running", effective: "held", file: "compose.yaml", bound: false, passed: false, observed: "Worker is held.", cause: "Held until released.", fix: "Run ./lifecycle jobs.", recheck: "./lifecycle verify --json" }],
    }));
    expect(heldWorker.exitCode).toBe(1);
    expect(heldWorker.body.nextAction).toMatchObject({ type: "run", command: "./lifecycle jobs", recheck: "./lifecycle verify --json" });

    const mountedSeam = await runVerifyInProcess(readyStoreInput({
      providers: [{ kind: "payments", requested: "card-gateway", effective: "none", file: "owned/payment-rail.ts", bound: false, passed: false, code: "payment_test_key_required", observed: "Mounted payment adapter refused.", cause: "Non-legacy mode refuses mounted adapters.", fix: "Remove ownedPaymentAdapters.", recheck: "./lifecycle verify --json" }],
    }));
    expect(mountedSeam.exitCode).toBe(1);
    expect(mountedSeam.body.nextAction).toMatchObject({ type: "configure", code: "payment_test_key_required", file: "owned/payment-rail.ts" });
    expect(mountedSeam.body.nextAction?.field).toBeUndefined();

    const unansweredWorker = await runVerifyInProcess(readyStoreInput({
      providers: [{ kind: "worker", schedule: true, requested: "running", effective: "unknown", file: "compose.yaml", bound: false, passed: null, observed: "Worker status unanswered.", cause: "Running store was not reachable.", fix: "Run ./lifecycle up.", recheck: "./lifecycle verify --json" }],
    }));
    expect(unansweredWorker.exitCode).toBe(2);
    expect(unansweredWorker.body.status).toBe("unknown");
    expect(unansweredWorker.body.items).toContainEqual(expect.objectContaining({ id: "worker:worker", kind: "worker", bound: false, passed: null }));
    expect(unansweredWorker.body.nextAction).toMatchObject({ type: "run", command: "./lifecycle up", recheck: "./lifecycle verify --json" });
  });

  it("marks missing, stale and mismatched proof passed: null (exit 2) and witnessed failed verdicts passed: false (exit 1)", async () => {
    const missing = await runVerifyInProcess(readyStoreInput({ judgedVerdicts: [] }));
    expect(missing.exitCode).toBe(2);
    expect(missing.body.status).toBe("unknown");
    expect(missing.body.proof.matched).toBe(false);
    expect(missing.body.items).toContainEqual(expect.objectContaining({ id: "proof:storefront", kind: "proof", passed: null, code: "OPENLUP_E_PROOF_UNVERIFIED" }));

    const staleInput = readyStoreInput();
    (staleInput.storefront!.judgedVerdicts as StorefrontVerdict[])[0]!.build.clients[0]!.digest = `sha256:${"ff".repeat(32)}`;
    const stale = await runVerifyInProcess(staleInput);
    expect(stale.exitCode).toBe(2);
    expect(stale.body.status).toBe("unknown");
    expect(stale.body.proof.matched).toBe(false);
    expect(stale.body.items).toContainEqual(expect.objectContaining({ id: "proof:storefront", passed: null, code: "OPENLUP_E_PROOF_STALE" }));

    for (const field of ["buildDigest", "configDigest", "origin", "mode", "version"] as const) {
      const expected = { buildDigest: digest, configDigest: "sha256:expected", origin: "http://127.0.0.1:4319", mode: "local", version: "1.23.0" };
      const observed = { ...expected, time: "2030-01-15T12:00:00.000Z", scope: "postgres_sandbox:local", [field]: "mismatched-value" };
      const mismatchInput = readyStoreInput({ readinessMeta: { proofExpected: expected, proofObserved: observed } });
      // Even with a verdict failure in the mismatched run, mismatch stays passed: null (never false).
      (mismatchInput.storefront!.judgedVerdicts as StorefrontVerdict[])[0]!.result = "failed";
      const mismatch = await runVerifyInProcess(mismatchInput);
      expect(mismatch.exitCode, field).toBe(2);
      expect(mismatch.body.status, field).toBe("unknown");
      expect(mismatch.body.proof.matched, field).toBe(false);
      expect(mismatch.body.items, field).toContainEqual(expect.objectContaining({ id: "proof:storefront", passed: null, code: "OPENLUP_E_PROOF_MISMATCH", observed: expect.stringContaining(field) }));
      expect(mismatch.body.nextAction?.command, field).not.toContain("{scenario}");
      expect(mismatch.body.nextAction?.recheck, field).not.toContain("{scenario}");
    }

    const recheckByTier = {
      fixture_preview: "npm run proof:fixture -- --scenario {scenario} --width {width}",
      postgres_sandbox: "npm run proof:postgres -- --scenario {scenario} --width {width}",
    };
    const tierExpected = { buildDigest: digest, configDigest: "sha256:expected", origin: "http://127.0.0.1:4319", mode: "local", version: "1.23.0" };
    const fixtureMismatch = await runVerifyInProcess(readyStoreInput({
      recheckByTier,
      readinessMeta: {
        proofExpected: tierExpected,
        proofObserved: { ...tierExpected, buildDigest: "sha256:stale", time: "2030-01-15T12:00:00.000Z", scope: "fixture_preview:local" },
      },
    }));
    expect(fixtureMismatch.exitCode).toBe(2);
    expect(fixtureMismatch.body.items).toContainEqual(expect.objectContaining({
      id: "proof:storefront", passed: null, code: "OPENLUP_E_PROOF_MISMATCH", recheck: "npm run proof:fixture",
    }));
    expect(fixtureMismatch.body.nextAction).toMatchObject({
      code: "OPENLUP_E_PROOF_MISMATCH", command: "npm run proof:fixture", recheck: "npm run proof:fixture",
    });

    const pgMismatch = await runVerifyInProcess(readyStoreInput({
      recheckByTier,
      readinessMeta: {
        proofExpected: tierExpected,
        proofObserved: { ...tierExpected, configDigest: "sha256:stale", time: "2030-01-15T12:00:00.000Z", scope: "postgres_sandbox:local" },
      },
    }));
    expect(pgMismatch.body.nextAction).toMatchObject({
      code: "OPENLUP_E_PROOF_MISMATCH", command: "npm run proof:postgres", recheck: "npm run proof:postgres",
    });

    const unknownTierMismatch = await runVerifyInProcess(readyStoreInput({
      recheckByTier,
      readinessMeta: {
        proofExpected: tierExpected,
        proofObserved: { ...tierExpected, version: "1.22.0", time: "2030-01-15T12:00:00.000Z", scope: "unknown_tier:local" },
      },
    }));
    expect(unknownTierMismatch.body.nextAction).toMatchObject({
      code: "OPENLUP_E_PROOF_MISMATCH", command: "npm run proof:postgres", recheck: "npm run proof:postgres",
    });

    const missingPgTierInput = readyStoreInput({
      recheckByTier: { fixture_preview: "npm run proof:fixture -- --scenario {scenario} --width {width}" },
      recheck: "npm run proof:postgres -- --scenario {scenario}",
      readinessMeta: {
        proofExpected: tierExpected,
        proofObserved: { ...tierExpected, configDigest: "sha256:stale", time: "2030-01-15T12:00:00.000Z", scope: "postgres_sandbox:demo" },
      },
    });
    const firstFixtureVerdict = (missingPgTierInput.storefront!.judgedVerdicts as StorefrontVerdict[]).find(v => v.tier === "fixture_preview")!;
    firstFixtureVerdict.build.clients[0]!.digest = `sha256:${"ee".repeat(32)}`;
    const missingPgTierMismatch = await runVerifyInProcess(missingPgTierInput);
    expect(missingPgTierMismatch.body.storefront?.flows.flatMap(f => f.proven.findings)[0]?.recheck).toContain("proof:fixture");
    expect(missingPgTierMismatch.body.items).toContainEqual(expect.objectContaining({
      id: "proof:storefront", passed: null, code: "OPENLUP_E_PROOF_MISMATCH", recheck: "npm run proof:postgres",
    }));
    expect(missingPgTierMismatch.body.nextAction).toMatchObject({
      code: "OPENLUP_E_PROOF_MISMATCH", command: "npm run proof:postgres", recheck: "npm run proof:postgres",
    });

    const failedInput = readyStoreInput();
    (failedInput.storefront!.judgedVerdicts as StorefrontVerdict[])[0]!.result = "failed";
    const witnessed = await runVerifyInProcess(failedInput);
    expect(witnessed.exitCode).toBe(1);
    expect(witnessed.body.status).toBe("unsatisfied");
    expect(witnessed.body.items).toContainEqual(expect.objectContaining({ id: "proof:storefront", passed: false, code: "OPENLUP_E_PROOF_FAILED" }));

    const checkoutPkgs = [
      { name: "@openlup/core", version: "1.23.0" },
      { name: "@openlup/outbox", version: "1.23.0" },
      { name: "@openlup/platform", version: "1.23.0" },
    ];
    const checkoutInput = readyStoreInput({
      build: { packages: checkoutPkgs, clients: [{ name: "owned", digest }], proofFile: digest },
      judgedVerdicts: [],
      checkoutClient: "owned",
      checkoutSelection: { accepted: true, configuration: "local", lines: [{ sku: "SKU-A", quantity: 1, mode: "one_time" }] },
    });
    const checkoutMissingReport = await verifyApp({
      ...checkoutInput,
      loadedPackages: [
        { name: "@openlup/core", version: "1.23.0", kind: "kernel" },
        { name: "@openlup/outbox", version: "1.23.0", kind: "rail", modules: [] },
        { name: "@openlup/platform", version: "1.23.0", kind: "rail", modules: [] },
      ],
    }, {
      configuration: "local", client: "owned", lines: [{ sku: "SKU-A", quantity: 1, mode: "one_time" }],
    });
    expect(checkoutMissingReport.storefront?.checkoutGoal?.findings.every(f => f.code === "checkout_proof_missing")).toBe(true);
    expect(checkoutMissingReport.status).toBe("unknown");
    expect(checkoutMissingReport.state).toBe("unknown");
    expect(checkoutMissingReport.items).toContainEqual(expect.objectContaining({ id: "proof:storefront", passed: null, code: "OPENLUP_E_PROOF_UNVERIFIED" }));
  });

  it("distinguishes a local-ready store (notForLive: true) from an unqualified external/live target", async () => {
    const localReady = await runVerifyInProcess(readyStoreInput({ readinessMeta: { mode: "local", target: "local", notForLive: true } }));
    expect(localReady.exitCode).toBe(0);
    expect(localReady.body).toMatchObject({ mode: "local", target: "local", status: "satisfied", notForLive: true, nextAction: null });

    const externalTarget = await runVerifyInProcess(readyStoreInput({ readinessMeta: { mode: "external", target: "live", notForLive: true } }));
    expect(externalTarget.exitCode).toBe(1);
    expect(externalTarget.body).toMatchObject({ mode: "external", target: "live", status: "unsatisfied", notForLive: true });
    expect(externalTarget.body.items).toContainEqual(expect.objectContaining({ id: "target:live", kind: "target", supported: false, bound: false, passed: false }));
    expect(externalTarget.body.nextAction).toMatchObject({ type: "owner", code: "OPENLUP_E_TARGET_UNQUALIFIED" });
    expect(externalTarget.body.nextAction?.recheck).not.toContain("{scenario}");
  });

  it("reports commercial profile exclusions separately from failures and empty stock as passed: null with replenish nextAction", async () => {
    const subscriptionIds = new Set(storefrontRegistry.scenarios.filter(s => s.purchaseMode === "subscription").map(s => s.id));
    const oneTimeVerdicts = (readyStoreInput().storefront!.judgedVerdicts as StorefrontVerdict[]).filter(v => !subscriptionIds.has(v.scenario));
    const oneTimeOnly = await runVerifyInProcess(readyStoreInput({ purchaseModes: { local: ["one_time"] }, judgedVerdicts: oneTimeVerdicts }));
    expect(oneTimeOnly.exitCode).toBe(0);
    expect(oneTimeOnly.body.status).toBe("satisfied");
    expect(oneTimeOnly.body.proof.matched).toBe(true);
    expect(oneTimeOnly.body.profileExclusions).toEqual([expect.objectContaining({ id: "subscriptions" })]);
    expect(oneTimeOnly.body.findings).toEqual([]);

    const subOnly = await runVerifyInProcess(readyStoreInput({
      purchaseModes: { local: ["subscription"] },
      readinessMeta: { profileExclusions: [{ id: "one_time_checkout", reason: "Commercial profile subscription_only excludes one-time checkout." }] },
      judgedVerdicts: (readyStoreInput().storefront!.judgedVerdicts as StorefrontVerdict[]).map(v =>
        v.control.negates === "quote_ready" ? { ...v, control: { ...v.control, negates: "consent_required" } } : v),
    }));
    expect(subOnly.exitCode).toBe(0);
    expect(subOnly.body.profileExclusions).toEqual([expect.objectContaining({ id: "one_time_checkout" })]);

    const emptyStock = await runVerifyInProcess(readyStoreInput({
      readinessMeta: { inventory: { sellableCount: 0, totalCount: 2, emptySkus: ["SKU-A", "SKU-B"], file: "owned/brief.ts", field: "purchase.stock.quantities", recheck: "./lifecycle verify --json" } },
    }));
    expect(emptyStock.exitCode).toBe(2);
    expect(emptyStock.body.status).toBe("unknown");
    expect(emptyStock.body.items).toContainEqual(expect.objectContaining({ id: "inventory:sellable-stock", kind: "inventory", passed: null, code: "OPENLUP_E_INVENTORY_EMPTY" }));
    expect(emptyStock.body.nextAction).toMatchObject({ type: "configure", code: "OPENLUP_E_INVENTORY_EMPTY", file: "owned/brief.ts", field: "purchase.stock.quantities" });
  });

  it("emits one pure parseable JSON document on stdout for verify --json without --app and on CLI failures", async () => {
    for (const args of [["verify", "--json"], ["verify", "--app", "/nonexistent/missing-app.mjs", "--json"]]) {
      const run = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15_000 });
      expect(run.stderr).toBe("");
      const lines = run.stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!);
      expect(parsed.formatVersion).toBe(1);
      expect(run.status).toBe(parsed.exitCode);
      expect(run.status).not.toBe(0);
    }
    const incompleteOnly = runVerifyJson({ ...readyStoreInput(), inventoryComplete: false });
    expect(incompleteOnly.exitCode).toBe(2);
    expect(incompleteOnly.body.state).toBe("unknown");
    expect(incompleteOnly.body.items).toContainEqual(expect.objectContaining({ id: "composition:OPENLUP_E_SET_MISMATCH:inventory_incomplete", code: "OPENLUP_E_APP_UNKNOWN" }));

    const mismatchedSet = runVerifyJson({
      ...readyStoreInput(),
      inventoryComplete: false,
      loadedPackages: [
        { name: "@openlup/core", version: "1.23.0", kind: "kernel" },
        { name: "@openlup/platform", version: "1.22.0", kind: "rail", modules: [] },
      ],
    });
    expect(mismatchedSet.body.nextAction.code).toBe("OPENLUP_E_SET_MISMATCH");
  });
});
