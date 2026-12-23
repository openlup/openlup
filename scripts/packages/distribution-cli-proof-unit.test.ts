import { afterEach, expect, it, vi } from "vitest";
import assert from "node:assert/strict";
import ts from "typescript";
import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageReference, readCiImage } from "../ci-image-pull.mjs";
import { resolveNpmCli } from "../local-toolchain.mjs";
import { browserContainerArguments, starterBrowserFailure } from "../starter-browser-ci.mjs";
import { proveInstalledCareUpgrade } from "./exact-set-qualification.mjs";
import { retainedVerdictSlotArgs, retainedVerdictSlotPass } from "./distribution-cli-proof/consumer-proof.ts";
import { reconcileRenewalEnablement, targetRenewalEnablementEntry } from "./distribution-cli-proof/starter-reconcile.ts";
import {
  completeStarterRuntimeProof,
  mergeStarterCareFile,
  mountedJobPass,
  needsStarterCareUpgrade,
  previousPublishedSet,
  ProofFailures,
  proveInstalledCatalogueUpgrade,
  resolveProofNpmCli,
  retainedOwnedVerdictPass,
  site,
  starterLifecycle,
  starterUpgradeSnapshot,
} from "./distribution-cli-proof.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

it("resolves npm outside the Node directory using the CLI path supplied by npm", async () => {
  const npm = resolveNpmCli();
  const directory = mkdtempSync(join(tmpdir(), "proof-npm-layout-"));
  try {
    const nodeDirectory = join(directory, "node-bin");
    const npmDirectory = join(directory, "npm-bin");
    mkdirSync(nodeDirectory);
    mkdirSync(npmDirectory);
    const cli = join(npmDirectory, "npm-cli.js");
    symlinkSync(realpathSync(npm), cli);
    vi.stubEnv("npm_execpath", cli);
    const resolved = resolveProofNpmCli(join(nodeDirectory, "node"));
    expect(resolved).toBe(realpathSync(npm));
    expect(execFileSync(process.execPath, [resolved, "--version"], { encoding: "utf8" }).trim()).toMatch(/^\d+\.\d+\.\d+$/u);

    vi.stubEnv("npm_execpath", undefined);
    const adjacent = join(nodeDirectory, process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "npm");
    mkdirSync(dirname(adjacent), { recursive: true });
    symlinkSync(cli, adjacent);
    expect(resolveProofNpmCli(join(nodeDirectory, "node"))).toBe(resolved);
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true });
  }
});

it("explains how to repair an unresolved proof npm CLI without searching PATH", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proof-npm-missing-"));
  try {
    writeFileSync(join(directory, "npm"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
    vi.stubEnv("PATH", directory);
    vi.stubEnv("npm_execpath", undefined);
    expect(() => resolveProofNpmCli(join(directory, "node-bin", "node"))).toThrow(
      /proof_npm_realpath exit=none reason=proof_npm_realpath\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true });
  }
});

it("counts only a pass that the mounted job command reports itself", () => {
  const line = (value: unknown) => `note\n${JSON.stringify(value)}\n`;
  const paidMail = { ok: true, failures: 0 };
  for (const [command, value, pass] of [
    ["renewal", { renewals: [], retries: [], paidMail }, "completed"],
    ["renewal", { paidMail }, "busy"],
    ["renewal", { kind: "refused", code: "disabled", paidMail }, "none"],
    ["care", { autoResume: { scanned: 0 }, messages: { sent: 0 }, retention: { scanned: 0 } }, "completed"],
    ["care", { kind: "refused", code: "busy" }, "busy"],
    ["care", { kind: "refused", code: "disabled" }, "none"],
    ["checkout-recovery", { enqueued: { ok: true, enqueued_1h: 0 }, delivered: paidMail }, "completed"],
    ["checkout-recovery", { enqueued: { ok: true, skipped: true, reason: "lease_active" } }, "busy"],
    ["checkout-recovery", { enqueued: { ok: true, skipped: true, reason: "checkout_recovery_disabled" } }, "none"],
    ["checkout-recovery", { enqueued: { ok: false } }, "none"],
  ] as const) expect(mountedJobPass(command, line(value)), JSON.stringify([command, value])).toBe(pass);
  for (const command of ["renewal", "care", "checkout-recovery"])
    for (const silent of ["", "done", "null", "{}"]) expect(mountedJobPass(command, silent)).toBe("none");
});

it("requires a named retained-verdict test pass even when the runner exits zero", () => {
  const name = "verification refuses the newest retained owned row with a serving mismatch or missing provenance";
  const directory = mkdtempSync(join(tmpdir(), "retained-verdict-test-"));
  directories.push(directory);
  const path = join(directory, "proof.test.cjs");
  const run = (test: string) => {
    writeFileSync(path, `require('node:test')(${JSON.stringify(test)}, () => {});`);
    return execFileSync(process.execPath,
      ["--test", "--test-reporter=tap", `--test-name-pattern=^${name}$`, path], { encoding: "utf8" });
  };
  expect(run("predecessor proof")).not.toMatch(retainedOwnedVerdictPass);
  expect(run(name)).toMatch(retainedOwnedVerdictPass);
});

it("reconciles sandbox renewal discovery in pristine and customized starter settings", () => {
  const candidate = `  entries: {
    'renewal.enabled': {
      key: 'renewal.enabled',
    },
    'renewal.retryBackoffHours': {
      key: 'renewal.retryBackoffHours',
    },
  },
`;
  const guide = "Run the installed settings CLI to show renewal.enabled.";
  const entry = targetRenewalEnablementEntry(candidate, guide);
  expect(entry).toBeDefined();
  const previous = candidate.replace(entry!, "");
  expect(targetRenewalEnablementEntry(previous, undefined)).toBeUndefined();
  expect(() => targetRenewalEnablementEntry(previous, guide)).toThrow("does not register it");
  expect(() => targetRenewalEnablementEntry(undefined, guide)).toThrow("does not register it");
  expect(reconcileRenewalEnablement(previous, entry!)).toBe(candidate);
  const localSetting = "// This host has its own renewal policy.\n";
  const customized = previous + localSetting;
  const reconciled = reconcileRenewalEnablement(customized, entry!);
  expect(reconciled.replace(entry!, "")).toBe(customized);
  expect(reconcileRenewalEnablement(reconciled, entry!)).toBe(reconciled);
});

it("requires the candidate's retained storefront slot witness to pass", () => {
  const result = spawnSync(process.execPath, retainedVerdictSlotArgs, { cwd: resolve("examples/neutral-store"), encoding: "utf8" });
  assert.ifError(result.error);
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toMatch(retainedVerdictSlotPass);
});

const contractFiles = ["distribution-cli-proof.ts", "exact-set-qualification.mjs"];
const contractPaths = contractFiles.map(name => join(dirname(fileURLToPath(import.meta.url)), name));
const tokens = /^[a-z][a-z0-9_]*$/u;
const contractRoots = [["proveStarterRuntimeUpgrade", "runStarterRuntimeUpgrade", "completeStarterRuntimeProof", "resolveProofNpmCli"],
  ["prepareStarterCandidate", "prepareReleasedStarter", "qualifyCandidateOccupied"]];
const commandAdapters = new Set("runCandidate run rawSql compose composeFor composeWithExit container up downProject socket exec jobCount quantity".split(" "));
const adapters = new Set([...commandAdapters, "requireExit", "checked", "digest", "sha256", "recipe", "readRecipeGuide", "validateCandidateLockfile"]);
const filesystem = new Set("mkdirSync readFileSync writeFileSync existsSync readdirSync renameSync rmSync realpathSync mkdtempSync cpSync linkSync".split(" "));
const rootCalls = new Map([
  ["occupied_cli", ["qualifyCandidateOccupied"]],
  ["qualifyCandidateOccupied", ["prepareStarterCandidate", "proveStarterRuntimeUpgrade", "completeStarterRuntimeProof"]],
  ["prepareStarterCandidate", ["prepareReleasedStarter"]],
  ["proveStarterRuntimeUpgrade", ["runStarterRuntimeUpgrade", "completeStarterRuntimeProof"]],
  ["prepareReleasedStarter", ["site"]], ["runStarterRuntimeUpgrade", ["site", "resolveProofNpmCli"]],
  ["completeStarterRuntimeProof", ["site"]], ["resolveProofNpmCli", ["site"]],
]);
const operations = new Set(("assert mkdirSync readFileSync writeFileSync existsSync readdirSync renameSync rmSync realpathSync mkdtempSync cpSync linkSync " +
  "fetch randomBytes randomUUID homedir isolatedConsumerEnv starterUpgradeSnapshot readCurrentPackManifest parsePackagesConfig qualificationReceipt " +
  "prepareRuntimeHandoff resolveBrowserImage browserContainerArguments createHash spawnSync execFileSync JSON.parse JSON.stringify decodeURIComponent process.stdout.write import Date").split(" "));
const isListedOperation = (callee: string) => operations.has(callee) || /^(assert\.|.*\.json$|(?:handoff|rotated)\.cleanup$)/u.test(callee);
const isTerminalOperation = (callee: string) => isListedOperation(callee) ||
  adapters.has(callee) && !["checked", "requireExit"].includes(callee);
const adapterOperations = new Map([
  ["runCandidate", "child,isolatedConsumerEnv"], ["readRecipeGuide", "file"],
  ["recipe", "assert"], ["digest", "createHash"], ["sha256", "createHash"],
  ["validateCandidateLockfile", "assert.equal,assert,assert"],
]);
const pure = new Set("Array.isArray AbortSignal.timeout Object.assign Object.fromEntries Object.keys Object.values Buffer.concat Buffer.from Number String Boolean Math.round performance.now tmpdir join dirname resolve Set isIPv4 npmCliPath mountedJobPass".split(" "));
const methods = new Set("at entries filter find includes indexOf map slice some every sort split startsWith endsWith trim toString test replace match push join equals get has values update digest toISOString".split(" "));
const roles = new Set("identity retained verifier mark checkoutAction proveTrustedProxy createSettledReceipt settledFacts readSettlementContinuity stoppedApplication upgrade identityOfFiles recover cutover fingerprint guard databaseIp tcpClient exerciseJobs refusal".split(" "));
const delegates = new Set([...roles, ...contractRoots.flat(), "attempt", "keep", "finish"]);
const asynchronous = new Set("fetch import json resolveBrowserImage proveStarterRuntimeUpgrade runStarterRuntimeUpgrade qualifyCandidateOccupied checkoutAction proveTrustedProxy createSettledReceipt readSettlementContinuity".split(" "));

function scanDiagnosticContract(texts: string[]) {
  const compilerOptions = { allowJs: true, noLib: true, noResolve: true };
  const host = ts.createCompilerHost(compilerOptions);
  host.getSourceFile = name => {
    const index = contractPaths.indexOf(name);
    return index < 0 ? undefined : ts.createSourceFile(name, texts[index]!, ts.ScriptTarget.Latest, true);
  };
  const program = ts.createProgram(contractPaths, compilerOptions, host), checker = program.getTypeChecker();
  const issues: string[] = [], reasons = new Set<string>();
  const counts = [0, 0];
  let constructors = 0;
  for (const [index, path] of contractPaths.entries()) {
    const source = program.getSourceFile(path)!;
    const roots = new Map<string, ts.Node>(), sites = new Map<ts.Node, number>(), calls = new Map<string, Set<string>>();
    const adapterCalls = new Map<ts.Node, ts.Expression[]>();
    const rootDelegations = new Map<ts.Node, Set<string>>();
    const text = (node?: ts.Node) => node?.getText(source) ?? "";
    function issue(rule: string, node: ts.Node, label = "") {
      issues.push(`${rule} ${contractFiles[index]}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${tokens.test(label) ? label : ""}`.trim());
    }
    function name(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return text(node.name);
      return node.parent && ts.isVariableDeclaration(node.parent) && node.parent.initializer === node ? text(node.parent.name) : "";
    }
    function declaration(node: ts.Node) {
      return (ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node))?.declarations?.[0];
    }
    function isResolvedTerminal(expression: ts.Expression, callee = text(expression)) {
      return isTerminalOperation(callee) &&
        (!ts.isIdentifier(expression) || declaration(expression) || ["assert", "fetch", "Date", "decodeURIComponent"].includes(callee));
    }
    function values(node?: ts.Node): ts.Node[] {
      if (!node) return [];
      if (ts.isSpreadElement(node) || ts.isNonNullExpression(node)) return values(node.expression);
      if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(values);
      if (ts.isConditionalExpression(node)) return [...values(node.whenTrue), ...values(node.whenFalse)];
      const binding = ts.isIdentifier(node) ? declaration(node) : undefined;
      return binding && ts.isVariableDeclaration(binding) && binding.initializer ? values(binding.initializer) : [node];
    }
    function loopIndices(ancestors: ts.Node[]) {
      return ancestors.filter(ts.isForOfStatement).map(loop => {
        const init = loop.initializer;
        const binding = ts.isVariableDeclarationList(init) && init.declarations[0]?.name;
        const first = binding && ts.isArrayBindingPattern(binding) && binding.elements[0];
        return first && ts.isBindingElement(first) && text(loop.expression).endsWith(".entries()") ? text(first.name) : "<ordinal>";
      });
    }
    function options(node?: ts.Node): ts.Node[] {
      if (node && ts.isObjectLiteralExpression(node)) return node.properties.flatMap(property =>
        ts.isSpreadAssignment(property) ? options(property.expression)
          : "name" in property && text(property.name) === "labels" ? values(ts.isPropertyAssignment(property) ? property.initializer : property.name) : []);
      const binding = node && declaration(node);
      return binding && ts.isVariableDeclaration(binding) ? options(binding.initializer) : [];
    }
    function validLabels(labels: ts.Node[], loops: string[]) {
      return loops.every(loop => labels.some(label => text(label) === loop)) && labels.every(label =>
        ts.isStringLiteral(label) ? tokens.test(label.text) : ts.isNumericLiteral(label) || ts.isIdentifier(label) &&
          (loops.includes(label.text) || ((ts.isParameter(declaration(label) ?? label) || ts.isBindingElement(declaration(label) ?? label) && label.text === "labels") && /^(step|role|clientIndex|releaseIndex|labels|ordinals)$/u.test(label.text))));
    }
    function callTarget(node: ts.Expression): ts.Node | undefined {
      const binding = declaration(node);
      return binding && ts.isVariableDeclaration(binding) ? binding.initializer : binding;
    }
    function bindsRoot(target: ts.Node | undefined, callee: string) {
      return target && (ts.isFunctionDeclaration(target) && target.parent === source && name(target) === callee ||
        ts.isImportSpecifier(target) && target.name.text === callee && !target.propertyName &&
        text(target.parent.parent.parent.moduleSpecifier) === "'./distribution-cli-proof.ts'");
    }
    function hasLivePath(call: ts.Node, owner: ts.Node) {
      for (let child = call; child !== owner; child = child.parent) {
        const parent = child.parent;
        if (ts.isIfStatement(parent) &&
          (child === parent.thenStatement && parent.expression.kind === ts.SyntaxKind.FalseKeyword ||
           child === parent.elseStatement && parent.expression.kind === ts.SyntaxKind.TrueKeyword)) return false;
        if (ts.isBlock(parent) && ts.isStatement(child)) {
          for (const previous of parent.statements) {
            if (previous === child) break;
            if (ts.isReturnStatement(previous) || ts.isThrowStatement(previous)) return false;
          }
        }
      }
      return true;
    }
    function isReturnedOrAwaited(expression: ts.Node, callback?: ts.Node) {
      let node = expression;
      for (let parent = node.parent; ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent); parent = node.parent) {
        node = parent;
      }
      return ts.isAwaitExpression(node.parent) && node.parent.expression === node ||
        ts.isReturnStatement(node.parent) && node.parent.expression === node ||
        node.parent === callback && ts.isArrowFunction(callback) && callback.body === node;
    }
    function hasPromiseOwner(ancestors: ts.Node[]) {
      const owner = ancestors.findLast(ts.isFunctionLike);
      return !owner || Boolean(name(owner));
    }
    function terminalCalls(adapter: ts.Node, chain = new Set<ts.Node>()): string[] {
      if (chain.has(adapter)) return ["cycle"];
      return (adapterCalls.get(adapter) ?? []).flatMap(expression => {
        const callee = text(expression), target = callTarget(expression);
        if (["spawnSync", "execFileSync"].includes(callee)) return ["child"];
        if (filesystem.has(callee)) return ["file"];
        if (isListedOperation(callee)) return [callee];
        return target && adapterCalls.has(target) ? terminalCalls(target, new Set([...chain, adapter])) : [];
      });
    }
    function walk(node: ts.Node, ancestors: ts.Node[] = []) {
      const parent = node.parent;
      const adapterName = name(node);
      if (adapters.has(adapterName) && (index === 0 && ancestors.some(ancestor => name(ancestor) === "runStarterRuntimeUpgrade") ||
        index === 1 && ["runCandidate", "sha256", "validateCandidateLockfile"].includes(adapterName))) adapterCalls.set(node, []);
      const root = contractRoots[index]!.includes(name(node)) || ts.isBlock(node) && ts.isIfStatement(parent) && parent.thenStatement === node && text(parent.expression) === "parsed.kind === 'candidate-occupied'";
      if (root) roots.set(name(node) || "occupied_cli", node);
      const scope = ancestors.find(ancestor => [...roots.values()].includes(ancestor));
      const callback = ancestors.find(ancestor => sites.has(ancestor)), lexical = ancestors.findLast(ancestor => adapterCalls.has(ancestor));
      if (scope && ts.isThrowStatement(node) && !(lexical && ["run", "requireExit"].includes(name(lexical)))) issue("unclassified_throw", node);
      if (ts.isIdentifier(node) && node.text === "StarterRuntimeProofError") {
        if (ts.isNewExpression(parent) && parent.expression === node) {
          constructors++;
          if (!ancestors.some(ancestor => name(ancestor) === "proofError")) issue("constructor", node);
        } else if (!(ts.isClassDeclaration(parent) || ts.isImportSpecifier(parent) && parent.name === node || ts.isTypeReferenceNode(parent) ||
          ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword)) issue("constructor_alias", node);
      }
      if (ts.isIdentifier(node) && node.text === "site" && !(ts.isImportSpecifier(parent) && parent.name === node || ts.isFunctionDeclaration(parent) ||
        ts.isCallExpression(parent) && parent.expression === node)) issue("site_alias", node);
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const args = node.arguments ?? [], callee = text(node.expression), member = callee.split(".").at(-1)!;
        const loops = loopIndices(ancestors);
        const references = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          /^(map|forEach|filter|flatMap|some|every|reduce|then)$/u.test(member)
          ? args.slice(0, member === "then" ? 2 : 1).filter(arg =>
            (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg)) && isResolvedTerminal(arg))
          : [];
        if (callback && references.length) sites.set(callback, sites.get(callback)! + references.length);
        if (lexical) {
          adapterCalls.get(lexical)!.push(node.expression, ...references);
          if (!hasLivePath(node, lexical) || ancestors.slice(ancestors.indexOf(lexical) + 1).some(ts.isFunctionLike))
            issue("adapter_primitives", node, name(lexical));
        }
        if (scope && ts.isCallExpression(node) && bindsRoot(callTarget(node.expression), callee) && hasLivePath(node, scope) &&
          ancestors.slice(ancestors.indexOf(scope) + 1).every(ancestor =>
            ancestor === callback || !ts.isFunctionLike(ancestor))) {
          const seen = rootDelegations.get(scope) ?? new Set<string>();
          seen.add(callee);
          rootDelegations.set(scope, seen);
        }
        if (callee === "site") {
          const [step, reason, operation, config] = args, binding = declaration(node.expression);
          const shared = binding && (ts.isImportSpecifier(binding)
            ? text(binding.parent.parent.parent.moduleSpecifier) === "'./distribution-cli-proof.ts'"
            : ts.isFunctionDeclaration(binding) && binding.parent === source);
          if (!step || !reason || !ts.isStringLiteral(step) || !ts.isStringLiteral(reason) || !tokens.test(step.text) ||
            !tokens.test(reason.text) || !operation || !ts.isArrowFunction(operation) || callback || !shared) issue("site_identity", node);
          else {
            if (reasons.has(reason.text)) issue("duplicate_reason", node, reason.text);
            reasons.add(reason.text); counts[index]!++;
            if (!validLabels(options(config), loops)) issue("labels", node, reason.text);
            if (operation.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
              (!isReturnedOrAwaited(node) || !hasPromiseOwner(ancestors))) issue("unawaited", node, reason.text);
            if (reason.text === "occupied_entry_invariant") {
              if (!ts.isCallExpression(operation.body) || text(operation.body.expression) !== "qualifyCandidateOccupied" ||
                args.length !== 3 || !declaration(operation.body.expression)) issue("sentinel", node);
            }
            sites.set(operation, 0);
          }
        } else if (scope || lexical) {
          if (isResolvedTerminal(node.expression, callee)) {
            if (callback) sites.set(callback, sites.get(callback)! + 1);
            else if (!lexical) issue("unwrapped_operation", node, member);
          } else if (!pure.has(callee) && !methods.has(member) && !delegates.has(member) &&
            !["checked", "requireExit", "ProofFailures", "refuse"].includes(callee) && !(callee === "process.stderr.write" && text(args[0]) === "error.message + '\\n'")) issue("unknown_callee", node, member);
          const target = callTarget(node.expression);
          if (asynchronous.has(member) || target && ts.canHaveModifiers(target) && ts.getModifiers(target)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
            if (!isReturnedOrAwaited(node, callback) || callback && ancestors.slice(ancestors.indexOf(callback) + 1).some(ts.isFunctionLike))
              issue(callback ? "detached_promise" : "unawaited", node, member);
            const enclosingScopes = callback ? ancestors.slice(0, ancestors.indexOf(callback)) : ancestors;
            if (callback && !isReturnedOrAwaited(callback.parent) || !hasPromiseOwner(enclosingScopes))
              issue("unawaited", callback?.parent ?? node, member);
          }
          if (roles.has(callee) || callee === "prepareStarterCandidate") {
            const labels = values(args[callee === "prepareStarterCandidate" ? 4 : 0]);
            if (["mark", "tcpClient", "exerciseJobs", "identityOfFiles", "verifier"].includes(callee)) labels.push(...args.slice(1, callee === "mark" ? 1 : undefined).filter(arg => loops.includes(text(arg))));
            if (callee === "mark") labels.push(...args.slice(2));
            const role = labels.find(ts.isStringLiteral)?.text;
            if (!validLabels(labels, loops) || callee === "prepareStarterCandidate" && role !== "from" && role !== "to") issue("forwarded_labels", node, callee);
            const used = calls.get(callee) ?? new Set();
            if (role && used.has(role)) issue("duplicate_role", node, callee);
            if (role) { used.add(role); calls.set(callee, used); }
          }
        }
      }
      ts.forEachChild(node, child => walk(child, [...ancestors, node]));
    }
    if (program.getSyntacticDiagnostics(source).length) issue("syntax", source);
    walk(source);
    for (const [callback, operations] of sites) {
      const siteCall = callback.parent;
      const code = ts.isCallExpression(siteCall) && siteCall.arguments[1];
      const decision = code && ts.isStringLiteral(code) ? code.text : "";
      const decisions = ["occupied_entry_invariant", "receipt_comparison", "settlement_order_input", "starter_dependency_preparation_failed",
        "candidate_locked_package_version", "candidate_generated_lockfile_normalize", "candidate_artifact_lock_binding"];
      if (operations !== (decisions.includes(decision) ? 0 : 1))
        issue("operation_count", callback, decision);
    }
    for (const root of [...contractRoots[index]!, ...(index === 1 ? ["occupied_cli"] : [])]) {
      const node = roots.get(root);
      if (!node || !rootCalls.get(root)?.every(callee => rootDelegations.get(node)?.has(callee))) issue("empty_root", node ?? source);
    }
    for (const adapter of adapterCalls.keys()) {
      const adapterName = name(adapter);
      // Read the guide once. Extracting a recipe from the captured text does no I/O.
      const expected = adapterOperations.get(adapterName) ?? (commandAdapters.has(adapterName) ? "child" : "");
      if (terminalCalls(adapter).join(",") !== expected) issue("adapter_primitives", adapter, adapterName);
    }
    if (!counts[index] || !sites.size) issue("empty_census", source);
  }
  if (constructors !== 1) issues.push("constructor_count");
  return { issues, counts };
}

it("binds proof diagnostics to literal sites and rejects contract mutations", () => {
  const sources = contractPaths.map(path => readFileSync(path, "utf8"));
  const clean = scanDiagnosticContract(sources);
  expect(clean.issues).toEqual([]);
  const startupAdapter = 'const up = (code = 0) => checked(run(from, "./lifecycle", ["up", "--configuration", "coffee", "--json"], undefined, env, code));';
  for (const [index, before, after, rule] of [
    [0, '"candidate_upgrade_snapshot", "candidate_upgrade_snapshot"', '"candidate_upgrade_snapshot", "predecessor_upgrade_snapshot"', "duplicate_reason"],
    [0, 'const predecessor = originMetadata?.sourceRevision;', 'throw new StarterRuntimeProofError([]);', "constructor"],
    [0, 'const originText = site("predecessor_origin_read", "predecessor_origin_read",\n      () => readFileSync(join(from, ".starter-origin.json"), "utf8"));', 'const originBytes = readFileSync(join(from, ".starter-origin.json"), "utf8"); const originText = site("predecessor_origin_read", "predecessor_origin_read", () => originBytes);', "unwrapped_operation"],
    [1, "() => run('tar',", "() => (run('git', ['archive']), run('tar',", "operation_count"],
    [0, '() => run(from, process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=^" + retainedOwnedVerdictTest + "$", proofKitTest])',
      '() => true', "operation_count"],
    [0, '() => assert.match(checked(witness), retainedOwnedVerdictPass)',
      '() => true', "operation_count"],
    [0, '() => assert(\n          verification.storefront.sellStatus.capabilities.some((row: { id: string; condition: string; proof: string }) =>\n            row.id === "purchase_continuation" && row.condition === "applies" && row.proof === "not_run"),\n        )',
      '() => true', "operation_count"],
    [0, 'site("predecessor_identity"', 'site(predecessor', "site_identity"],
    [1, '() => qualifyCandidateOccupied(', '() => fetch(', "sentinel"],
    [0, 'await runStarterRuntimeUpgrade(from, to, port);', 'unknownCall();', "unknown_callee"],
    [0, 'await runStarterRuntimeUpgrade(from, to, port);', 'runStarterRuntimeUpgrade(from, to, port);', "unawaited"],
    [0, 'await runStarterRuntimeUpgrade(from, to, port);\n  if (!deferCompletion) completeStarterRuntimeProof(started);', '', "empty_root"],
    [0, 'const labels = [role, releaseIndex, index], name', 'const labels = [role, releaseIndex], name', "labels"],
    [0, 'exerciseJobs("restored_bind"', 'exerciseJobs("missing_bind"', "duplicate_role"],
    [0, 'const up = (code = 0) => checked(run(from, "./lifecycle", ["up", "--configuration", "coffee", "--json"], undefined, env, code));', 'const up = (code = 0) => { run(from, "docker", ["version"]); return checked(run(from, "./lifecycle", ["up", "--configuration", "coffee", "--json"], undefined, env, code)); };', "adapter_primitives"],
    [0, 'function recipe(heading: string, level = "###") {', 'function recipe(heading: string, level = "###") { readFileSync(from);', "adapter_primitives"],
    [0, 'assert(body);\n      return body;', 'assert(body);\n      return body.split("\\n").map(decodeURIComponent).join("\\n");', "adapter_primitives"],
    [0, '() => response.json() as Promise<CheckoutResult>', '() => { response.json(); return {}; }', "detached_promise"],
    [0, startupAdapter, startupAdapter.replace(/=> (.*);$/u, "=> JSON.parse($1);"), "adapter_primitives"],
    [0, '"unsupported_runner_or_port", () => assert(', '"unsupported_runner_or_port", async () => assert(', "unawaited"],
    [0, 'await runStarterRuntimeUpgrade(from, to, port);', '// await runStarterRuntimeUpgrade(from, to, port);', "empty_root"],
    [0, 'labels: [faultIndex, modeIndex], exit: true', 'labels: [source, faultIndex, modeIndex], exit: true', "labels"],
  ] as const) {
    const modified = sources[index]!.replace(before, after);
    expect(modified).not.toBe(sources[index]);
    const issues = scanDiagnosticContract(sources.with(index, rule === "operation_count" ? modified.replace("'-C', source]),", "'-C', source])),") : modified)).issues;
    expect(issues.some(issue => issue.startsWith(rule + " ")) && !issues.some(issue => issue.startsWith("syntax ")), rule).toBe(true);
  }
});

function guardedDecision(reason: string) {
  const path = contractPaths[0]!;
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const guards: ts.CallExpression[] = [];
  function find(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "site" &&
      node.arguments[1]?.getText(source) === JSON.stringify(reason)) guards.push(node);
    ts.forEachChild(node, find);
  }
  find(source);
  expect(guards).toHaveLength(1);
  return guards[0]!;
}

it.each([
  ["refused payment", "payment_validation", { paid: { ok: false }, orderRef: "original", step: "fixture" }, "payment_validation.fixture exit=none"],
  ["payment for another order", "payment_validation", { paid: { ok: true, value: { status: "paid", orderRef: "other" } }, orderRef: "original", step: "fixture" }, "payment_validation.fixture exit=none"],
  ["missing mount name", "predecessor_volume_missing", { project: "fixture", volume: undefined }, "predecessor_volume_missing exit=none"],
  ["wrong mount name", "predecessor_volume_missing", { project: "fixture", volume: "other_database" }, "predecessor_volume_missing exit=none"],
  ["missing Compose v2", "both_compose_releases_required", { olderCompose: undefined, currentCompose: "v5" }, "both_compose_releases_required exit=none"],
  ["missing Compose v5", "both_compose_releases_required", { olderCompose: "v2", currentCompose: undefined }, "both_compose_releases_required exit=none"],
  ["both Compose paths missing", "both_compose_releases_required", { olderCompose: undefined, currentCompose: undefined }, "both_compose_releases_required exit=none"],
  ["reserved occupied port", "unsafe_occupied_port", { occupied: "4319" }, "unsafe_occupied_port exit=0"],
] as const)("refuses %s at its guarded decision", (_description, reason, bindings, diagnostic) => {
  // Execute the checked-in decision with inert inputs, without duplicating its predicate.
  const evaluate = new Function("site", "assert", ...Object.keys(bindings), `return (${guardedDecision(reason).getText()});`);
  expect(() => evaluate(site, assert, ...Object.values(bindings))).toThrow(expect.objectContaining({
    message: `${diagnostic} reason=${reason}`,
  }));
});

it("keeps an unexpected primary failure before both cleanup diagnostics", () => {
  const failures = new ProofFailures();
  failures.keep(new Error("private fixture output", { cause: new Error("private cause") }));
  failures.attempt(() => site("primary_project_down", "primary_project_down", () => assert.fail(), { exit: 17 }));
  failures.attempt(() => site("replacement_project_down", "replacement_project_down", () => assert.fail(), { exit: 19 }));
  expect(() => failures.finish()).toThrow(expect.objectContaining({
    message: "candidate_occupied_entry exit=none reason=occupied_entry_invariant\n" +
      "primary_project_down exit=17 reason=primary_project_down\nreplacement_project_down exit=19 reason=replacement_project_down",
    stack: undefined,
  }));
});

it("preserves the occupied proof completion line", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(140);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    completeStarterRuntimeProof(100);
    expect(stdout.mock.calls).toEqual([["Starter runtime occupied proof completed in 40 ms PASS\n"]]);
  } finally {
    stdout.mockRestore();
    now.mockRestore();
  }
});

function fixture(ownedDirectory?: string) {
  const directory = ownedDirectory ?? realpathSync(mkdtempSync(join(tmpdir(), "upgrade-pair-unit-")));
  if (ownedDirectory === undefined) directories.push(directory);
  const write = (path: string, content: unknown) => { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), typeof content === "string" ? content : JSON.stringify(content)); };
  write("ownership.json", { managed: ["z.ts", "generated.json", "package.json"], owned: ["owned.ts"], generated: ["generated.json"] });
  write("z.ts", "previous bytes"); write("owned.ts", "local bytes");
  write("package.json", { dependencies: { "@openlup/core": "0.40.0" } });
  write("node_modules/@openlup/core/package.json", { version: "0.40.0" });
  return { directory, write };
}

const browserStartupFailed = "starter_catalogue_browser_startup_failed";
it.each([
  ["mirror", undefined], ["local", undefined], ["release", undefined],
  ["container-failure", browserStartupFailed],
  ["probe-failure", browserStartupFailed],
  ["probe-deadline", "starter_catalogue_browser_server_not_ready"],
  ["server-failure", browserStartupFailed],
  ["module-load-failure", browserStartupFailed],
  ["invalid-endpoint", browserStartupFailed],
  ["recipe-failure", "starter_browser_catalogue_upgrade_failed"],
] as const)("runs the catalogue recipe with %s browser setup", (mode, expectedCode) => {
  const { directory, write } = fixture();
  write("package-lock.json", { packages: Object.fromEntries(
    ["core", "outbox", "platform"].map(name => ["node_modules/@openlup/" + name, { resolved: "https://example.test/" + name }]),
  ) });
  write("node_modules/.bin/playwright", "");
  const image = readCiImage("starter-browser");
  const localImage = mode === "local" ? imageReference(image, "mcr.microsoft.com/playwright") : undefined;
  const reference = localImage ?? imageReference(image);
  const endpoint = "ws://127.0.0.1:43189/test";
  const sentinel = "private-browser-detail";
  const dockerError = Object.assign(new Error("docker failed"), { stderr: sentinel });
  const probeError = Object.assign(new Error("docker unreachable"), { stderr: sentinel, stdout: '"deadline"' });
  if (mode === "module-load-failure") {
    write("node_modules/playwright/index.js", `require(${JSON.stringify(sentinel)});`);
  }
  let readinessMount: string | undefined, readinessDirectory: string | undefined;
  const runMountedScript = (script: string, setup = "") => {
    const resultPath = JSON.stringify(join(readinessDirectory!, "result.json")).slice(1, -1);
    return execFileSync(process.execPath, ["-e", setup + "\n" + script.replaceAll("/catalogue-browser-readiness/result.json", () => resultPath)],
      { cwd: directory, stdio: "pipe", encoding: "utf8" });
  };
  const run = vi.fn((_file: string, args: readonly string[], _options: ExecFileSyncOptionsWithStringEncoding) => {
    if (args[0] === "run") {
      readinessMount = args.find(arg => arg.endsWith(",dst=/catalogue-browser-readiness"));
      const mount = /^type=bind,src=(.+),dst=\/catalogue-browser-readiness$/u.exec(readinessMount ?? "");
      expect(mount).not.toBeNull();
      readinessDirectory = mount![1]!;
      expect(statSync(readinessDirectory).mode & 0o777).toBe(0o700);
      if (mode === "container-failure") throw dockerError;
      if (mode === "module-load-failure") {
        expect(runMountedScript(args.at(-1)!, "globalThis.setTimeout = () => 0;")).toBe("");
      }
    }
    if (args[0] === "rm" && mode === "container-failure") throw new Error("cleanup failed");
    if (args[0] === "exec") {
      if (mode === "probe-failure") throw probeError;
      if (mode === "probe-deadline") {
        return runMountedScript(args.at(-1)!, "let now = 0; Date.now = () => (now += 20_001);");
      }
      if (mode === "module-load-failure") return runMountedScript(args.at(-1)!);
      return JSON.stringify(mode === "server-failure" ? { error: sentinel }
        : { endpoint: mode === "invalid-endpoint" ? sentinel : endpoint });
    }
    if (args[0] === "--test" && mode === "recipe-failure") throw new Error("starter_recipe_compose_failed");
    return args[0] === "--test" ? "✔ up_json_installed_starter_recipe" : "";
  });
  const browser = { reference, localImage, containerArguments: browserContainerArguments };
  try {
    vi.stubEnv("CI", mode === "local" ? "" : "true");
    const prove = () => proveInstalledCatalogueUpgrade(directory, {}, mode === "release" ? undefined : browser, run);
    if (expectedCode) {
      let failure: unknown;
      try { prove(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      const error = starterBrowserFailure(failure, "catalogue_upgrade");
      if (expectedCode === browserStartupFailed) {
        expect(error.message).toBe(expectedCode + "\nFix: Check that the pinned browser image is present or pullable as configured, that its Playwright and browser versions match the app's installed Playwright, and that the Playwright module loads and the browser launches inside the container.");
        const cause = Object.getOwnPropertyDescriptor(error, "cause");
        expect(cause).toMatchObject({ enumerable: false, value: expect.any(Error) });
        if (mode === "container-failure") expect(cause?.value).toBe(dockerError);
        if (mode === "probe-failure") expect(cause?.value).toBe(probeError);
        if (mode === "server-failure" || mode === "module-load-failure") {
          expect(cause?.value.message).toContain(sentinel);
        }
      } else expect(error.message).toBe(expectedCode);
      expect(error.message).not.toContain(sentinel);
      expect(JSON.stringify(error)).not.toContain(sentinel);
    } else prove();
    const recipe = run.mock.calls.find(([file, args]) => file === process.execPath && args[0] === "--test");
    const installs = run.mock.calls.filter(([, args]) => args.includes("install"));
    if (mode === "release") {
      expect(run.mock.calls.every(([file]) => file === process.execPath)).toBe(true);
      expect(installs.map(([, args]) => args)).toEqual([[join(directory, "node_modules/.bin/playwright"), "install", "chromium"]]);
      expect(recipe?.[2].env?.OPENLUP_STARTER_CATALOGUE_RECIPE_WS_ENDPOINT).toBeUndefined();
      return;
    }
    const [file, args] = run.mock.calls[0]!;
    expect(file).toBe("docker");
    const name = args[args.indexOf("--name") + 1]!;
    expect(args).toEqual(["run", "--detach", ...browserContainerArguments(directory, reference, name, localImage, ["--mount", readinessMount!]).slice(1),
      "node", "-e", expect.stringContaining("chromium.launchServer")]);
    expect(args).toEqual(expect.arrayContaining(["--pull=never", "--read-only", "--network=host", "--tmpfs", "/tmp:rw,nosuid,nodev",
      `${process.getuid!()}:${process.getgid!()}`, `type=bind,src=${directory},dst=/app,readonly`, reference]));
    expect(args.filter(arg => arg === "--mount")).toHaveLength(2);
    expect(existsSync(readinessDirectory!)).toBe(false);
    expect(run.mock.calls.at(-1)?.slice(0, 2)).toEqual(["docker", ["rm", "-f", name]]);
    expect(installs).toHaveLength(0);
    if (expectedCode && mode !== "recipe-failure") expect(recipe).toBeUndefined();
    else expect(recipe?.[2].env?.OPENLUP_STARTER_CATALOGUE_RECIPE_WS_ENDPOINT).toBe(endpoint);
  } finally { vi.unstubAllEnvs(); }
});

it("prints a bounded installation hint after the existing refusal and preserves unhinted stderr bytes", () => {
  const { directory, write } = fixture();
  write("package.json", { type: "module" });
  write(starterLifecycle, readFileSync(resolve("examples/neutral-store", starterLifecycle), "utf8"));
  write("lifecycle-refusals.mjs", readFileSync(resolve("examples/neutral-store/lifecycle-refusals.mjs"), "utf8"));
  write("browser-groups.mjs", readFileSync(resolve("examples/neutral-store/browser-groups.mjs"), "utf8"));
  write("host/healthcheck.ts", "export const applicationHealthcheck = () => undefined;");
  write("host/runtime-database.ts", readFileSync(resolve("examples/neutral-store/host/runtime-database.ts"), "utf8"));
  write("owned/store.config.ts", "export const selectConfiguration = () => ({});");
  write("installation/refusals.ts", readFileSync(resolve("examples/neutral-store/installation/refusals.ts"), "utf8"));
  write("shared/refusals.ts", readFileSync(resolve("examples/neutral-store/shared/refusals.ts"), "utf8"));
  write("shared/seed-physical.ts", readFileSync(resolve("examples/neutral-store/shared/seed-physical.ts"), "utf8"));
  write("shared/action-path.ts", readFileSync(resolve("examples/neutral-store/shared/action-path.ts"), "utf8"));
  const message = "checkout_recovery_schedule_change_blocked_open_episodes (2 blocking orders)";
  for (const [fields, expected] of [
    [{ hint: "  Retry after\n those orders\tclose.  " }, "Retry after those orders close.\n"],
    [{ hint: " ", cause: { hint: "Use the owner role." } }, "Use the owner role.\n"],
    [{ hint: "a".repeat(260) }, "a".repeat(240) + "\n"],
    [{}, ""],
  ] as const) {
    write("installation/install.ts", `export const bootstrapDemonstration = () => undefined;
      export async function installDemonstration() {
        throw Object.assign(new Error(${JSON.stringify(message)}), ${JSON.stringify(fields)});
      }`);
    const result = spawnSync(process.execPath, [starterLifecycle, "install"], { cwd: directory, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(message + "\n" + expected);
  }
});

it("selects the greatest numeric stable tagged release visible in the complete npm set", () => {
  const tags = ["0.9.0", "0.10.0", "0.40.1", "0.41.0", "0.41.1-rc.1", "0.42.0"].reverse().map(version => `a refs/tags/openlup-core-v${version}`).join("\n");
  const visible = ["0.9.0", "0.10.0", "0.40.1", "0.41.0", "0.41.1-rc.1", "0.42.0"];
  expect(previousPublishedSet("0.42.0", tags, [visible, visible])).toBe("0.41.0");
  expect(previousPublishedSet("0.42.0", tags, [visible, ["0.9.0", "0.10.0", "0.40.1"]])).toBe("0.40.1");
  expect(previousPublishedSet("0.40.0", tags, [visible])).toBe("0.10.0");
  expect(() => previousPublishedSet("0.42.0", tags, [[]])).toThrow("upgrade_pair_previous_unavailable");
  expect(() => previousPublishedSet("latest", tags, [visible])).toThrow("upgrade_pair_invalid");
});

const checkoutAssets = ["shared/checkout-review.ts", "shared/rosca-disclosure.ts", "templates/owned-client/unit/src/checkout.tsx",
  "shared/cart-draft.ts", "templates/owned-client/unit/src/main.tsx", "templates/owned-client/unit/src/storefront-views.tsx",
  "templates/owned-client/unit/src/configurator.tsx", "templates/owned-client/unit/src/cart.tsx"];

it("checks each managed checkout file present in the occupied upgrade target", () => {
  const loop = ts.findAncestor(guardedDecision("operation_map_installed"), ts.isForOfStatement);
  assert(loop);
  const evaluate = new Function("site", "assert", "readFileSync", "join", "from", "next", loop.getText());
  const { directory, write } = fixture();
  const files: Record<string, string> = {};
  const check = () => evaluate(site, assert, readFileSync, join, directory, { files });
  expect(check).not.toThrow();
  for (const [index, path] of ["shared/operation-types.ts", ...checkoutAssets].entries()) {
    files[path] = path + "\n";
    expect(check, path).toThrow(expect.objectContaining({
      message: `operation_map_read.${index} exit=none reason=operation_map_read`,
    }));
    write(path, path + "\r\n");
    expect(check, path).toThrow(expect.objectContaining({
      message: `operation_map_installed.${index} exit=none reason=operation_map_installed`,
    }));
    write(path, files[path]);
    expect(check, path).not.toThrow();
  }
});

it("derives snapshots from ownership, excludes generated and owned bytes, and admits newly managed paths", () => {
  const { directory, write } = fixture();
  expect(Object.keys(starterUpgradeSnapshot(directory, "0.40.0").files)).toEqual(["package.json", "z.ts"]);
  const ownership = JSON.parse(readFileSync(join(directory, "ownership.json"), "utf8"));
  ownership.managed.push("nested/new.ts"); write("nested/new.ts", "new bytes"); write("ownership.json", ownership);
  expect(starterUpgradeSnapshot(directory, "0.40.0").files["nested/new.ts"]).toBe("new bytes");
  const starter = resolve("examples/neutral-store");
  const { files } = starterUpgradeSnapshot(starter, "1.5.1");
  expect(files["owned/client/src/checkout.tsx"]).toBeUndefined();
  for (const path of ["shared/operation-types.ts", ...checkoutAssets,
    "test/owned-client-imports.ts", "test/import-boundary.test.ts", "browser/storefront-runner.spec.ts"]) {
    expect(files[path], path).toBe(readFileSync(join(starter, path), "utf8"));
  }
  ownership.managed.push("owned.ts"); write("ownership.json", ownership);
  expect(() => starterUpgradeSnapshot(directory, "0.40.0")).toThrow("upgrade_snapshot_ownership_overlap");
});

it("reuses the mounted CX-1R journey for first-cut upgrades and merges adopter copy against both snapshots", () => {
  const { directory, write } = fixture();
  const witness = "ask_first_offer_only_after_yes";
  const previous = join(directory, "previous"), target = join(directory, "target");
  write("target/browser/acquisition.spec.ts", witness);
  expect(needsStarterCareUpgrade(previous, target)).toBe(false);
  write("target/owned/copy.ts", "careOfferYes");
  expect(needsStarterCareUpgrade(previous, target)).toBe(true);
  write("previous/browser/acquisition.spec.ts", witness);
  expect(needsStarterCareUpgrade(previous, target)).toBe(false);
  const calls: unknown[] = [];
  const fixturePath = join(directory, ".context/care-browser/upgrade.json");
  proveInstalledCareUpgrade((...args: unknown[]) => {
    calls.push(args);
    if (args[0] === process.execPath) expect(JSON.parse(readFileSync(fixturePath, "utf8"))).toEqual({ predecessor: "released", customized: true });
  }, directory, "released", true);
  expect(calls.at(-1)).toEqual([process.execPath, ["lifecycle.mjs", "browser", "browser/acquisition.spec.ts", "--grep", witness],
    directory]);
  expect(existsSync(fixturePath)).toBe(false);
  const old = Buffer.from("Cart\n\nTitle\n\nconfirmCancel\n"), local = Buffer.from("Basket\n\nTitle\n\nconfirmCancel\n");
  expect(mergeStarterCareFile(directory, old, local, Buffer.from("Cart\n\nTitle\n\ncareOfferYes\n")).toString())
    .toBe("Basket\n\nTitle\n\ncareOfferYes\n");
  expect(() => mergeStarterCareFile(directory, old, local, Buffer.from("Bag\n\nTitle\n\nconfirmCancel\n")))
    .toThrow("starter_care_upgrade_manual_reconciliation_required");
});
