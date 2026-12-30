import {
  checkReadiness,
  type ReadinessInput,
  type ReadinessIssue,
  type ReadinessReport,
  type RequiredSchema,
  type SchemaObservation,
  type StorefrontReadinessObservation,
} from "@openlup/core/readiness";
import type { CheckoutGoal } from "./checkoutGoal.js";
import { describeStorefrontVerification, type StorefrontVerificationReport } from "./storefrontVerification.js";

/** Explicit commercial-profile exclusion reported separately from readiness failures. @experimental */
export interface ReadinessProfileExclusion { readonly id: string; readonly reason: string }
/** Digest-bound proof metadata summarized on readiness reports. @experimental */
export interface ReadinessProofSummary { readonly buildDigest: string | null; readonly configDigest: string | null; readonly origin: string | null; readonly mode: string | null; readonly version: string | null; readonly time: string | null; readonly scope: string | null; readonly matched: boolean }
/** Category of a required readiness checklist item. @experimental */
export type ReadinessChecklistKind = "provider" | "schedule" | "worker" | "proof" | "target" | "inventory" | "composition";
/** One required readiness item distinguishing support, binding and witnessed proof. @experimental */
export interface ReadinessChecklistItem { readonly id: string; readonly kind: ReadinessChecklistKind; readonly label: string; readonly supported: boolean; readonly bound: boolean; readonly passed: boolean | null; readonly code?: string; readonly observed?: string; readonly cause?: string; readonly fix?: string; readonly recheck?: string; readonly proof?: ReadinessProofSummary }
/** Single deterministically prioritized next action when readiness is not satisfied. @experimental */
export interface ReadinessNextAction { readonly type: "configure" | "run" | "owner"; readonly code: string; readonly observed: string; readonly cause: string; readonly file?: string; readonly field?: string; readonly command?: string; readonly decision?: string; readonly recheck: string }

/** Evidence from the existing readiness declarations, bindings and observer only. */
export interface AppVerificationFinding {
  code: ReadinessIssue["code"];
  package: string;
  module?: string;
  subject: string;
  observed: string;
  cause: string;
  fix: string;
  recheck: string;
  /** Present when the store asked for another provider than the one it uses. `file` is the file to correct. @experimental */
  provider?: { kind: string; requested: string; effective: string; file: string };
  /** Present for recurring work such as renewals or the background worker. @experimental */
  schedule?: { kind: string; requested: string; effective: string; file: string };
  evidence: {
    declared: string;
    bound: string;
    checked: string;
    unknown: readonly string[];
  };
}

/** This describes the supplied composition; it is not operational qualification. */
export interface AppVerificationReport {
  formatVersion: 1; mode: "local" | "external"; target: string; status: "satisfied" | "unsatisfied" | "unknown";
  state: ReadinessReport["state"];
  notForLive: boolean; profileExclusions: readonly ReadinessProfileExclusion[]; items: readonly ReadinessChecklistItem[]; proof: ReadinessProofSummary; nextAction: ReadinessNextAction | null;
  boundary: string;
  candidate: ReadinessReport["candidate"];
  loadedPackages: ReadinessReport["loadedPackages"];
  findings: readonly AppVerificationFinding[];
  storefront?: StorefrontVerificationReport;
}

export const APP_VERIFICATION_BOUNDARY = "Read-only diagnosis of supplied composition observations. Only the supplied schema observer is called; handlers, routes, schedules, migrations and installs are never run. Storefront verdicts are read, never produced. Host inventory, bindings and probe honesty remain application-owned. No SQL behavior, ACL, provider delivery or live scheduler execution is proven.";

type SchemaEvidence = Pick<RequiredSchema, "version" | "migration"> & { observation?: SchemaObservation };
type ProviderRow = NonNullable<StorefrontReadinessObservation["providers"]>[number];
type ActionHint = { file?: string; field?: string; command?: string; decision?: string };
const LOCAL_ENVS = new Set(["", "local", "fixture", "demo", "test", "test_store", "development"]);
const LOCAL_PROVIDERS = new Set(["simulator", "capture", "local-test-table", "manual"]);
const rowBound = (r: ProviderRow) => r.bound ?? (r.requested === r.effective);
const rowPassed = (r: ProviderRow): boolean | null => r.passed !== undefined ? r.passed : r.effective === "unknown" ? null : r.requested === r.effective && rowBound(r);
const clientDigestOf = (b?: { readonly clients?: readonly { readonly name: string; readonly digest: string }[] }) => b?.clients?.find(c => c.name === "owned")?.digest ?? b?.clients?.[0]?.digest ?? null;
const concreteProofCommand = (cmd?: string) => cmd?.replace(/\s+--scenario\s+\{scenario\}/gu, "").replace(/\s+--width\s+\{width\}/gu, "").replace(/\s+--\s*$/u, "").trim();

/** Reuses the one readiness evaluator; the caller owns read-only observation. */
export async function verifyApp(input: ReadinessInput, checkoutGoal?: CheckoutGoal): Promise<AppVerificationReport> {
  const observations = new Map<RequiredSchema, SchemaEvidence>();
  const observedInput = typeof input?.schemaProbe?.observe === "function" ? {
    ...input,
    schemaProbe: { async observe(requirement: RequiredSchema) {
      // Only Core can establish a validated requirement, even when the probe fails.
      const evidence: SchemaEvidence = { version: requirement.version, migration: requirement.migration };
      observations.set(requirement, evidence);
      evidence.observation = await input.schemaProbe.observe(requirement);
      return evidence.observation;
    } },
  } : input;
  const report = await checkReadiness(observedInput);
  const storefront = checkoutGoal
    ? describeStorefrontVerification({
        ...input?.storefront,
        configurations: input?.storefront?.configurations?.filter(id => id === report.candidate?.configuration) ?? [],
        // Count the original rows, including malformed duplicates omitted from diagnostics.
        checkoutInventoryComplete: input?.inventoryComplete === true && Array.isArray(input.loadedPackages)
          && input.storefront?.build?.packages.every(pkg => {
            const loaded = input.loadedPackages.filter(item => item?.name === pkg.name);
            return loaded.length === 1 && loaded[0]!.version === pkg.version;
          }) === true,
      }, checkoutGoal)
    : input?.storefront && describeStorefrontVerification(input.storefront);
  const coreFindings = report.issues.map(issue => describeFinding(input, issue, observations)), providerRows = input?.storefront?.providers ?? [];
  const findings = [...coreFindings, ...providerRows.filter(r => rowPassed(r) !== true).map(describeProvider)];
  const meta = input?.storefront?.readinessMeta, localEnv = LOCAL_ENVS.has((report.candidate?.environment ?? "local").toLowerCase());
  const target = meta?.target ?? (localEnv ? "local" : report.candidate?.environment || "external");
  const mode: "local" | "external" = meta?.mode ?? (target === "local" && localEnv ? "local" : "external");
  const notForLive = meta?.notForLive ?? (mode === "local" || target === "local" || localEnv || providerRows.some(r => !r.schedule && LOCAL_PROVIDERS.has(r.effective)));
  const { proof, proofItem } = evaluateProofSummary(input, storefront, mode);
  const { items, hints } = buildChecklist(input, report, coreFindings, providerRows, target, notForLive, proofItem);
  const storefrontFailure = items.some(i => i.kind !== "composition" && i.passed === false);
  const state: ReadinessReport["state"] = storefrontFailure ? "unsatisfied" : report.state !== "ready" ? report.state
    : items.some(i => i.passed === false) ? "unsatisfied" : items.some(i => i.passed === null) ? "unknown" : "ready";
  const status: AppVerificationReport["status"] = state === "ready" ? "satisfied" : state;
  return {
    formatVersion: 1, mode, target, status, state, notForLive, profileExclusions: deriveProfileExclusions(input), items, proof,
    nextAction: status === "satisfied" ? null : selectNextAction(items, hints),
    boundary: APP_VERIFICATION_BOUNDARY,
    candidate: report.candidate,
    loadedPackages: report.loadedPackages,
    findings,
    ...(storefront ? { storefront } : {}),
  };
}

function deriveProfileExclusions(input: ReadinessInput): readonly ReadinessProfileExclusion[] {
  if (input?.storefront?.readinessMeta?.profileExclusions) return [...input.storefront.readinessMeta.profileExclusions];
  const entries = Object.values(input?.storefront?.purchaseModes ?? {}).filter(m => m.length > 0);
  if (!entries.length) return [];
  if (entries.every(m => !m.includes("subscription"))) return [{ id: "subscriptions", reason: "Commercial profile one_time_only excludes subscriptions and scheduled renewals." }];
  return entries.every(m => !m.includes("one_time")) ? [{ id: "one_time_checkout", reason: "Commercial profile subscription_only excludes one-time checkout." }] : [];
}

function evaluateProofSummary(input: ReadinessInput, storefront: StorefrontVerificationReport | undefined, mode: "local" | "external"):
  { proof: ReadinessProofSummary; proofItem?: ReadinessChecklistItem } {
  const sf = input?.storefront;
  if (!sf || !storefront) return { proof: { buildDigest: null, configDigest: null, origin: null, mode: null, version: null, time: null, scope: null, matched: false } };
  const exp = sf.readinessMeta?.proofExpected, flows = storefront.flows, present = flows.flatMap(f => f.proven.tiers.flatMap(t => t.present));
  const expected = { buildDigest: exp?.buildDigest !== undefined ? exp.buildDigest : clientDigestOf(sf.build), configDigest: exp?.configDigest !== undefined ? exp.configDigest : (sf.build?.proofFile ?? null), origin: exp?.origin ?? null, mode: exp?.mode !== undefined ? exp.mode : mode, version: exp?.version !== undefined ? exp.version : (sf.build?.packages.find(p => p.name === "@openlup/platform")?.version ?? input.loadedPackages?.find(p => p?.name === "@openlup/platform")?.version ?? null) };
  const raw = (Array.isArray(sf.judgedVerdicts) ? sf.judgedVerdicts : sf.verdicts ?? []) as readonly { completedAt?: unknown }[];
  const latest = present.at(-1), latestTime = raw.map(v => typeof v?.completedAt === "string" ? v.completedAt : "").filter(Boolean).sort().at(-1) ?? null;
  const observed = sf.readinessMeta?.proofObserved !== undefined ? sf.readinessMeta.proofObserved : latest ? { buildDigest: clientDigestOf(latest.build), configDigest: latest.build.proofFile ?? null, origin: null, mode, version: latest.build.packages.find(p => p.name === "@openlup/platform")?.version ?? null, time: latestTime, scope: [...new Set(flows.filter(f => f.proven.tiers.some(t => t.present.length > 0)).map(f => f.id))].join(",") || null } : null;
  const mismatches = observed ? (["buildDigest", "configDigest", "origin", "mode", "version"] as const).filter(k => expected[k] !== null && (observed[k] ?? null) !== expected[k]) : [];
  const allFlowsMet = flows.length > 0 && flows.every(f => f.supported.state === "met" && f.bound.state === "met" && f.proven.state === "met");
  const reqPresent = flows.flatMap(f => f.proven.tiers.flatMap(t => t.present.filter(p => t.required.includes(p.scenario))));
  const hasStale = reqPresent.some(i => i.freshness === "stale" || i.freshness === "unknown");
  const checkoutFindings = storefront.checkoutGoal?.findings ?? [];
  const checkoutWitnessed = checkoutFindings.find(f => f.code !== "checkout_proof_missing" && f.code !== "checkout_inventory_incomplete");
  const checkoutMissing = storefront.checkoutGoal?.ok === false && !checkoutWitnessed ? checkoutFindings[0] : undefined;
  const failure = checkoutWitnessed ?? (!allFlowsMet ? reqPresent.find(i => i.freshness === "current" && (Boolean(i.refusal) || i.result === "failed" || i.result === "vacuous"))?.refusal ?? (reqPresent.some(i => i.freshness === "current" && (i.result === "failed" || i.result === "vacuous")) ? flows.flatMap(f => f.proven.findings)[0] : undefined) : undefined);
  const matched = observed !== null && mismatches.length === 0 && !hasStale && !sf.proofFileRefusal && !checkoutMissing && !checkoutWitnessed && (flows.length === 0 || allFlowsMet);
  const proof: ReadinessProofSummary = { buildDigest: observed?.buildDigest ?? null, configDigest: observed?.configDigest ?? null, origin: observed?.origin ?? null, mode: observed?.mode ?? null, version: observed?.version ?? null, time: observed?.time ?? null, scope: observed?.scope ?? null, matched };
  const first = flows.flatMap(f => f.proven.findings)[0], base = { id: "proof:storefront", kind: "proof" as const, label: "Storefront proof", supported: flows.every(f => f.supported.state === "met"), bound: flows.every(f => f.bound.state === "met"), proof };
  const mismatchTier = observed?.scope?.split(":")[0];
  const mismatchRecheck = (mismatchTier && sf.recheckByTier && Object.hasOwn(sf.recheckByTier, mismatchTier) ? sf.recheckByTier[mismatchTier] : undefined) ?? first?.recheck ?? sf.recheck;
  const proofItem: ReadinessChecklistItem = sf.proofFileRefusal
    ? { ...base, passed: false, code: "OPENLUP_E_PROOF_FAILED", observed: sf.proofFileRefusal.observed, cause: sf.proofFileRefusal.cause, fix: sf.proofFileRefusal.fix, recheck: concreteProofCommand(sf.proofFileRefusal.recheck) }
    : mismatches.length > 0 ? { ...base, passed: null, code: "OPENLUP_E_PROOF_MISMATCH", observed: `Retained proof does not match the current store (${mismatches.join(", ")}).`, cause: `Proof evidence is bound to ${mismatches.join(", ")}; mismatched proof cannot satisfy readiness.`, fix: "Rerun storefront proof against the current build, configuration, origin, mode and version.", recheck: concreteProofCommand(mismatchRecheck) }
      : failure ? { ...base, passed: false, code: "OPENLUP_E_PROOF_FAILED", observed: failure.observed ?? "Storefront proof recorded a failure.", cause: failure.cause ?? "A current proof verdict failed its scenario or checkout expectation.", fix: failure.fix ?? "Repair the failing storefront behavior and rerun proof.", recheck: concreteProofCommand(failure.recheck ?? sf.recheck) }
        : hasStale ? { ...base, passed: null, code: "OPENLUP_E_PROOF_STALE", observed: first?.observed ?? "Retained storefront proof is stale for the current build.", cause: first?.cause ?? "The verdict must identify the current package set, served client and proof file.", fix: first?.fix ?? "Rerun storefront proof on the current build.", recheck: concreteProofCommand(first?.recheck ?? sf.recheck) }
          : checkoutMissing || !matched ? { ...base, passed: null, code: "OPENLUP_E_PROOF_UNVERIFIED", observed: checkoutMissing?.observed ?? first?.observed ?? "No matching current storefront proof was observed.", cause: checkoutMissing?.cause ?? first?.cause ?? "Readiness requires current storefront proof verdicts matching the current build and configuration.", fix: checkoutMissing?.fix ?? first?.fix ?? "Run storefront proof on the current build and rerun verification.", recheck: concreteProofCommand(checkoutMissing?.recheck ?? first?.recheck ?? sf.recheck) }
            : { ...base, supported: true, bound: true, passed: true };
  return { proof, proofItem };
}

function buildChecklist(input: ReadinessInput, report: ReadinessReport, coreFindings: readonly AppVerificationFinding[],
  providerRows: readonly ProviderRow[], target: string, notForLive: boolean, proofItem: ReadinessChecklistItem | undefined) {
  const items: ReadinessChecklistItem[] = [], hints = new Map<string, ActionHint>();
  if (target !== "local" && notForLive) {
    items.push({ id: `target:${target}`, kind: "target", label: `Target qualification (${target})`, supported: target !== "live", bound: false, passed: false, code: "OPENLUP_E_TARGET_UNQUALIFIED", observed: `Target ${JSON.stringify(target)} was requested, but this store is configured for local/non-live use only.`, cause: "A local, demo, simulator, or local-test-table store is not qualified for external or live targets.", fix: 'Keep target "local" for local verification, or qualify real provider adapters and external deployment before targeting an external environment.', recheck: concreteProofCommand(input?.storefront?.recheck) ?? "./lifecycle verify --json" });
    hints.set(`target:${target}`, { decision: `Qualify external providers and deployment for target ${target}, or verify against local.` });
  } else if (input?.storefront) items.push({ id: `target:${target}`, kind: "target", label: target === "local" ? "Local target qualification" : `Target qualification (${target})`, supported: true, bound: true, passed: true });
  if (!coreFindings.length) items.push({ id: "composition:readiness", kind: "composition", label: "Application composition and schema", supported: true, bound: true, passed: true });
  for (const f of coreFindings) {
    const unknown = f.subject === "inventory_incomplete" || (f.code === "OPENLUP_E_SCHEMA_BEHIND" && f.evidence.checked.startsWith("Unknown")) || (report.state === "unknown" && f.code === "OPENLUP_E_SET_MISMATCH" && !f.subject.includes("version") && !f.observed.includes("version"));
    const bound = f.subject !== "inventory_incomplete" && !["OPENLUP_E_PORT_MISSING", "OPENLUP_E_SCHEDULE_UNBOUND", "OPENLUP_E_ENV_MISSING"].includes(f.code), id = `composition:${f.code}:${f.subject}`;
    items.push({ id, kind: "composition", label: `${f.package}${f.module ? `/${f.module}` : ""} (${f.subject})`, supported: true, bound, passed: unknown ? null : false, code: f.code, observed: f.observed, cause: f.cause, fix: f.fix, recheck: f.recheck });
    hints.set(id, { command: f.recheck });
  }
  const inv = input?.storefront?.readinessMeta?.inventory;
  if (inv) {
    if (inv.sellableCount > 0) items.push({ id: "inventory:sellable-stock", kind: "inventory", label: "Sellable stock", supported: true, bound: true, passed: true });
    else {
      const id = "inventory:sellable-stock", file = inv.file ?? "owned/store.config.ts", field = inv.field ?? "purchase.stock.quantities";
      items.push({ id, kind: "inventory", label: "Sellable stock", supported: true, bound: true, passed: null, code: "OPENLUP_E_INVENTORY_EMPTY", observed: `All ${inv.totalCount} offered SKU(s) have 0 stock${inv.emptySkus?.length ? ` (${inv.emptySkus.join(", ")})` : ""}, so no sale can be proved.`, cause: "Checkout and storefront proofs require at least one offered product with stock above 0.", fix: `Replenish stock above 0 for at least one offered SKU in ${file} (${field}) and rerun verification.`, recheck: inv.recheck ?? "./lifecycle verify --json" });
      hints.set(id, { file, field });
    }
  }
  for (const r of providerRows) {
    const kind: ReadinessChecklistKind = r.schedule ? (r.kind === "worker" ? "worker" : "schedule") : "provider", bound = rowBound(r), passed = rowPassed(r), id = `${kind}:${r.kind}`;
    items.push({ id, kind, label: `${r.kind} (${r.requested})`, supported: r.supported ?? true, bound, passed, ...(passed === true ? {} : { code: r.code ?? (r.schedule ? "OPENLUP_E_SCHEDULE_UNBOUND" : "OPENLUP_E_PORT_MISSING"), observed: r.observed, cause: r.cause, fix: r.fix, recheck: r.recheck }) });
    if (passed !== true) hints.set(id, kind === "provider" ? { file: r.file, ...(r.file === "brief.json" || r.file === "owned/brief.ts" ? { field: `providers.${r.kind}` } : {}) } : kind === "schedule" ? { file: r.file, field: "renewal.enabled" } : { file: r.file, command: r.effective === "held" ? "./lifecycle jobs" : "./lifecycle up" });
  }
  if (proofItem) { items.push(proofItem); if (proofItem.passed !== true) hints.set(proofItem.id, { command: proofItem.recheck }); }
  return { items, hints };
}

function selectNextAction(items: readonly ReadinessChecklistItem[], hints: ReadonlyMap<string, ActionHint>): ReadinessNextAction | null {
  const rank = (i: ReadinessChecklistItem) => i.passed === true ? 99 : i.kind === "target" && i.passed === false ? 1 : i.kind === "inventory" ? 2 : i.kind === "provider" && i.passed === false ? 3 : i.kind === "composition" && i.passed === false ? 4 : i.kind === "schedule" && i.passed === false ? 5 : i.kind === "worker" && i.passed === false ? 6 : i.kind === "proof" && i.passed === false ? 7 : i.kind === "proof" ? 8 : (i.kind === "worker" || i.kind === "provider") ? 9 : 10;
  const top = [...items].filter(i => i.passed !== true).sort((a, b) => rank(a) - rank(b))[0];
  if (!top) return null;
  const h = hints.get(top.id) ?? {};
  return { type: top.kind === "target" ? "owner" : top.kind === "proof" || top.kind === "worker" ? "run" : "configure", code: top.code ?? "OPENLUP_E_APP_UNKNOWN", observed: top.observed ?? `${top.label} is not satisfied.`, cause: top.cause ?? "Readiness prerequisite is not satisfied.", ...(h.file ? { file: h.file } : {}), ...(h.field ? { field: h.field } : {}), ...(h.command ? { command: h.command } : {}), ...(h.decision ? { decision: h.decision } : {}), recheck: top.recheck ?? "Run openlup verify --json after repair." };
}

/** The difference between what the store asked for and what it uses. Says nothing about whether the requested one would work. */
function describeProvider({ kind, requested, effective, file, schedule, observed, cause, fix, recheck }: ProviderRow): AppVerificationFinding {
  const diff = { kind, requested, effective, file };
  return schedule
    ? { code: "OPENLUP_E_SCHEDULE_UNBOUND", package: "@openlup/platform", subject: `schedule:${kind}`, observed, cause, fix, recheck, schedule: diff, evidence: { declared: `The store needs ${kind}: ${requested}.`, bound: `Observed for ${kind}: ${effective}.`, checked: "Compared the need with the configuration or with the answer of the running store.", unknown: ["No recurring work was started."] } }
    : { code: "OPENLUP_E_PORT_MISSING", package: "@openlup/platform", subject: `provider:${kind}`, observed, cause, fix, recheck, provider: diff, evidence: { declared: `The store requests ${requested} for ${kind}.`, bound: `The composition uses ${effective} for ${kind}.`, checked: "Compared the requested name with the composed provider.", unknown: [`No connection to ${requested} was tried.`, "Proof with one provider is no evidence about another."] } };
}

function describeFinding(input: ReadinessInput, issue: ReadinessIssue, observations: ReadonlyMap<RequiredSchema, SchemaEvidence>): AppVerificationFinding {
  const contributions: ReadinessInput["contributions"] = Array.isArray(input?.contributions) ? input.contributions : [];
  // Issues identify an owner, not a row. Never choose between duplicate owners by input order.
  const matches = contributions.filter(item => item?.manifest?.name === issue.package && item?.manifest?.module?.id === issue.module);
  const contribution = matches.length === 1 ? matches[0] : undefined;
  const manifest = contribution?.manifest;
  const owner = issue.module ? `${issue.package}/${issue.module}` : issue.package;
  let observed = issue.observation ?? "The selected composition does not satisfy this readiness requirement.";
  let cause = "A declaration and the supplied host observations do not agree.";
  let fix = issue.fix;
  let declared = manifest ? `Selected contribution ${owner}.` : matches.length > 1
    ? "Multiple contributions match this owner." : "No valid matching contribution established.";
  let bound = "Not established for this finding.";
  let checked = "Readiness comparison of supplied observations only.";
  const unknown = ["Actual execution, permissions and external effects were not checked."];

  // Core's stable issue code covers both missing observations and conflicts.
  // A duplicate core has the same subject but carries its own observation.
  if (issue.code === "OPENLUP_E_SET_MISMATCH" && issue.package === "@openlup/core" && issue.subject === "inventory"
    && !issue.observation && input.inventoryComplete !== true) {
    return {
      code: issue.code, package: issue.package, subject: "inventory_incomplete",
      observed: "The application package inventory is incomplete.",
      cause: "The loader has not confirmed every loaded package. A dependency list alone cannot establish what the host loaded.",
      fix: "Pass a read-only host module with --app. Its createVerificationInput() must supply loadedPackages including core, selected contributions, actual bindings and a schema observer. Set inventoryComplete to true only after the loader accounts for every package.",
      recheck: "Run openlup verify --app ./application-observations.mjs with the path to your module.",
      evidence: {
        declared: "The application loader must account for every loaded package.",
        bound: "A complete inventory was not supplied.",
        checked: "Only supplied observations were compared.",
        unknown: ["The full package set and its composition.", ...unknown],
      },
    };
  }
  if (issue.code === "OPENLUP_E_PORT_MISSING" && Array.isArray(manifest?.requiredPorts)
    && Array.isArray(manifest.routes) && Array.isArray(contribution?.routes)) {
    const key = `${owner}:${issue.subject}`;
    const portDeclared = manifest.requiredPorts.includes(issue.subject);
    const routeDeclared = manifest.routes.includes(issue.subject);
    const port = input.bindings?.ports?.[key];
    const portBound = typeof port === "function" || (port !== null && typeof port === "object" && !Array.isArray(port));
    const routes = contribution.routes.filter(item => item?.id === issue.subject);
    const routeBound = routes.length === 1 && typeof routes[0]?.handle === "function" && input.bindings?.routes?.[key] === routes[0].handle;
    const declarations: string[] = [], bindings: string[] = [];
    if (portDeclared) {
      declarations.push(`Port ${issue.subject} is required.`);
      bindings.push(`bindings.ports[${JSON.stringify(key)}]: ${portBound ? "object/function supplied" : "missing usable port"}.`);
      if (!portBound) fix += ` Supply the adapter through the application binder and expose its returned object or function at bindings.ports[${JSON.stringify(key)}]. Do not use a declaration string.`;
    }
    if (routeDeclared) {
      declarations.push(`Route ${issue.subject} is declared.`);
      bindings.push(`bindings.routes[${JSON.stringify(key)}]: ${routeBound ? "matches composed handler" : "missing/mismatched handler"}.`);
      if (!routeBound) fix += ` Set bindings.routes[${JSON.stringify(key)}] to the actual contribution.routes handler for this id.`;
    }
    if (declarations.length) declared = declarations.join(" ");
    if (bindings.length) observed = bindings.join(" ");
    bound = bindings.length ? bindings.join(" ") : "No usable host binding established.";
    const missing = [portDeclared && !portBound ? "the required adapter port" : "", routeDeclared && !routeBound ? "the selected route handler" : ""].filter(Boolean);
    cause = missing.length ? `Application composition is missing or mismatches ${missing.join(" and ")}.` : "Host binding metadata does not satisfy the selected contribution.";
  } else if (issue.code === "OPENLUP_E_SCHEDULE_UNBOUND" && Array.isArray(manifest?.schedules)) {
    const key = `${owner}:${issue.subject}`;
    const schedules = manifest.schedules.filter(item => item?.id === issue.subject);
    const cadence = schedules.length === 1 ? schedules[0]?.cadenceSeconds : undefined;
    if (typeof cadence === "number" && Number.isFinite(cadence) && cadence > 0) declared = `Schedule ${issue.subject}, cadenceSeconds=${cadence}.`;
    observed = `The declared schedule, contribution.schedules callable/cadence and bindings.triggers[${JSON.stringify(key)}] do not all match.`;
    cause = "The selected job is absent, has a different cadence, or is not wired to its actual host trigger.";
    bound = "Not established: all three schedule observations must agree.";
    fix += ` Keep the declared cadence in contribution.schedules; register that same run function with the host scheduler and expose it at bindings.triggers[${JSON.stringify(key)}]. Merely copying a function into the report does not register a timer.`;
    unknown.push("Timer registration and job execution require the host's own observation.");
  } else if (issue.code === "OPENLUP_E_SCHEMA_BEHIND") {
    const requirement = issue.observation && manifest?.requiredSchema ? observations.get(manifest.requiredSchema) : undefined;
    declared = requirement ? `Schema version ${requirement.version}; migration ${requirement.migration}.` : "Schema observation is required.";
    observed = issue.observation ?? "No valid schema observer or bounded observation was supplied.";
    const observation = requirement?.observation;
    if (issue.observation === "version_mismatch" && typeof observation?.version === "string" && /^[a-zA-Z0-9_./:-]{1,240}$/u.test(observation.version)) {
      observed = `Observed migration identity ${JSON.stringify(observation.version)} differs from required ${JSON.stringify(requirement?.version)} (version_mismatch).`;
    }
    cause = issue.observation === "version_mismatch" ? "The observed migration identity differs from the selected contribution's schema requirement." : issue.observation === "object_absent" ? "A required schema object was observed absent." : "Schema evidence is missing, unavailable, incomplete or does not identify the candidate database.";
    bound = typeof input?.schemaProbe?.observe === "function" ? "A schema observation function was supplied." : "No callable schema observer was supplied.";
    checked = ["version_mismatch", "object_absent"].includes(issue.observation ?? "") ? "A bounded observation returned a concrete mismatch." : "Unknown; this finding is not proof of a stale database.";
    unknown.push("Catalog presence does not prove SQL bodies, privileges or migration safety.");
  } else if (issue.code === "registry_missing_referenced_version") {
    declared = "Every live product type reference requires equal installed and composed definition digests.";
    observed = issue.observation ?? "Catalogue registry evidence is unavailable.";
    cause = "The supplied catalogue observation is incomplete, identifies another database, or lacks an equal composed version.";
    bound = "Application-supplied read-only catalogue observation; no installer or boot hook runs.";
    checked = "Compared live type references and definition digests with the composed code registry.";
  } else if (issue.code === "OPENLUP_E_ENV_MISSING") {
    declared = `Environment name ${issue.subject} is required; values are never reported.`;
    observed = "The required environment entry is absent or blank.";
    cause = "The selected application configuration lacks a required setting.";
    bound = "No nonblank setting was observed.";
  } else if (issue.code === "OPENLUP_E_EVENT_UNHANDLED" || issue.code === "OPENLUP_E_EVENT_DUPLICATE") {
    cause = "The event's declared producer, actual consumer descriptors or owned exemption are missing or ambiguous.";
    observed = issue.observation ?? `Readiness refused event/descriptor ${issue.subject}.`;
    bound = "No unambiguous complete handler/exemption mapping established.";
  }
  return {
    code: issue.code, package: issue.package, ...(issue.module ? { module: issue.module } : {}), subject: issue.subject,
    observed, cause, fix, recheck: "Run openlup verify with the same explicit --app module after repairing the application composition or migration chain.",
    evidence: { declared, bound, checked, unknown },
  };
}
