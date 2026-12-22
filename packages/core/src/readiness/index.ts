import { validateDeclarations, manifestShape, schemaObjectShape } from "./declarations.js";
import { schemaObjectKey } from "./schemaProbe.js";
import type { ReadinessInput, ReadinessIssue, ReadinessReport, RequiredSchema, SchemaObservation, Contribution } from "./contracts.js";
export * from "./contracts.js";
export { schemaObjectKey, buildSchemaObjectProbe, createSchemaProbe, buildGroupedPostgresSchemaProbe, decodeGroupedPostgresSchemaRows, type PostgresSchemaCatalogEntry } from "./schemaProbe.js";
/** @beta Evaluates supplied facts; never performs migration or effect work. */
export async function checkReadiness(input: ReadinessInput): Promise<ReadinessReport> {
  const { issues, loaded, invalidSelections } = validateDeclarations(input);
  let unknown = issues.some((i) => ["input", "candidate", "inventory", "loaded-package", "schemaProbe", "probeTimeoutMs"].includes(i.subject));
  const add = (code: ReadinessIssue["code"], pkg: string, subject: string, fix: string, observation?: string, module?: string) => {
    issues.push({ code, package: pkg, subject, fix, ...(observation ? { observation } : {}), ...(module ? { module } : {}) });
  };
  const addIssue = add;
  const report = (): ReadinessReport => ({ state: unknown ? "unknown" : issues.length ? "unsatisfied" : "ready", candidate: input?.candidate,
    loadedPackages: loaded, issues: issues.sort((a,b) => [a.code,a.package,a.subject,a.observation ?? ""].join("|").localeCompare([b.code,b.package,b.subject,b.observation ?? ""].join("|"))) });
  if (!input || !Array.isArray(input.loadedPackages) || !Array.isArray(input.contributions)) return report();
  const contributions: readonly Contribution[] = input.contributions.filter((c: Contribution) => manifestShape.safeParse(c?.manifest).success && Array.isArray(c.handlers) && c.handlers.every((h) => h && typeof h.eventType === "string" && Number.isFinite(h.timeoutMs) && h.timeoutMs > 0) && Array.isArray(c.schedules) && c.schedules.every((s) => s && typeof s.id === "string" && typeof s.run === "function") && Array.isArray(c.routes) && c.routes.every((r) => r && typeof r.id === "string" && typeof r.handle === "function"));
  const observed = [...loaded, ...invalidSelections];
  const packages = new Map<string, number>();
  for (const p of observed) packages.set(p.name, (packages.get(p.name) ?? 0) + 1);
  // A partial inventory can establish a conflict, but cannot prove a package absent.
  const complete = input.inventoryComplete === true;
  const core = observed.find((p) => p.name === "@openlup/core");
  if (core ? packages.get("@openlup/core") !== 1 || core.kind !== "kernel" : complete) add("OPENLUP_E_SET_MISMATCH", "@openlup/core", "kernel", "Observe exactly one core kernel.");
  const set = core?.version;
  const invalidCount = (count: number) => count > 1 || (complete && count === 0);
  if (!complete && !core && new Set(observed.map(p => p.version)).size > 1) {
    add("OPENLUP_E_SET_MISMATCH", "@openlup/core", "version", "The observed versions differ. Observe core and align the complete package set with its version.");
  }
  const install = `Align the complete set: npm install ${[...new Set(observed.map((p) => p.name))].sort().map((name) => `${name}@${set ?? "<set-version>"}`).join(" ")}`;
  for (const [name,count] of packages) if (count > 1) add("OPENLUP_E_SET_MISMATCH", name, "inventory",
    "Observe each loaded package exactly once.", !complete && name === "@openlup/core" ? "duplicate_package" : undefined);
  for (const p of observed) {
    if (((complete || core) && p.version !== set) || (p.kind === "kernel" && p.name !== "@openlup/core")) add("OPENLUP_E_SET_MISMATCH", p.name, "version", install);
  }
  for (const p of loaded) {
    if (p.modules !== undefined) {
      for (const id of (Array.isArray(p.modules) ? p.modules : [])) {
        if (invalidCount(contributions.filter((c) => c.manifest.name === p.name && c.manifest.module?.id === id).length)) add("OPENLUP_E_SET_MISMATCH", p.name, "contribution", "Compose exactly one contribution for each selected module.", undefined, id);
      }
    } else if (p.kind !== "kernel" && invalidCount(contributions.filter((c) => c.manifest.name === p.name).length)) add("OPENLUP_E_SET_MISMATCH", p.name, "contribution", "Compose exactly one contribution for each loaded non-kernel package.");
  }
  // Selection is observed per artifact. Refused mixed/unselected contributions
  // do not introduce adapter, environment or schema obligations.
  const unobservedOwners = new Set<string>();
  const unobservedManifests = new Map<string, Contribution["manifest"]>();
  const selected = contributions.filter((c) => {
    const m = c.manifest, p = loaded.find((p) => p.name === m.name);
    const rejected = invalidSelections.find(row => row.name === m.name);
    if (rejected || (!complete && !p)) {
      const owner = m.module ? `${m.name}/${m.module.id}` : m.name;
      if (unobservedOwners.has(owner)) add("OPENLUP_E_SET_MISMATCH", m.name, "contribution", "Compose each contribution once.", undefined, m.module?.id);
      unobservedOwners.add(owner);
      if (rejected) {
        if (rejected.version !== m.version || rejected.kind !== m.kind) add("OPENLUP_E_SET_MISMATCH", m.name, "manifest", "Match the contribution to its observed installed package.", undefined, m.module?.id);
        if (!m.module) add("OPENLUP_E_SET_MISMATCH", m.name, "module-selection", "Match module contributions to the observed artifact selection.");
        return false;
      }
      // Even without a package row, contributions must describe one artifact.
      const first = unobservedManifests.get(m.name);
      if (!first) unobservedManifests.set(m.name, m);
      else {
        if (first.version !== m.version || first.kind !== m.kind) add("OPENLUP_E_SET_MISMATCH", m.name, "manifest", "Use one artifact version and kind across its contributions.", undefined, m.module?.id);
        if (Boolean(first.module) !== Boolean(m.module)) add("OPENLUP_E_SET_MISMATCH", m.name, "module-selection", "Use either whole-package or module contributions for one artifact.");
      }
      if (m.module) return false;
    }
    if (m.module ? !Array.isArray(p?.modules) || !p.modules.includes(m.module.id) : p?.modules !== undefined) {
      add("OPENLUP_E_SET_MISMATCH", m.name, "module-selection", "Match module contributions to the observed artifact selection.", undefined, m.module?.id);
      return false;
    }
    return true;
  });
  const layers = { kernel: 0, rail: 1, capability: 2, implementation: 3 };
  const bindings = new Map<string, string>();
  const handlers = new Map<string,string[]>(); const emitters = new Map<string,string[]>();
  const events = new Set<string>();
  for (const v of (Array.isArray(input.vocabulary) ? input.vocabulary : [])) {
    if (v && typeof v.eventType === "string") {
      if (events.has(v.eventType)) add("OPENLUP_E_EVENT_DUPLICATE", v.owner, v.eventType, "Declare each vocabulary identity once.");
      events.add(v.eventType);
    }
  }
  for (const c of selected) {
    const m = c.manifest;
    const add: typeof addIssue = (code, pkg, subject, fix, observation) => addIssue(code, pkg, subject, fix, observation, m.module?.id);
    const owner = m.module ? `${m.name}/${m.module.id}` : m.name;
    const p = loaded.filter((p) => p.name === m.name);
    if (m.module) {
      for (const dependency of m.module.dependsOn) {
        const target = selected.find((other) => other.manifest.name === m.name && other.manifest.module?.id === dependency.module)?.manifest.module;
        if (!target) {
          // A selected dependency may be missing from partial evidence.
          if (complete || !p[0]?.modules?.includes(dependency.module)) {
            add("OPENLUP_E_SET_MISMATCH", m.name, `dependency:${dependency.module}`, "Select and compose the required module in the same artifact.");
          }
        } else {
          if (layers[target.kind] > layers[m.module.kind]) add("OPENLUP_E_SET_MISMATCH", m.name, `dependency:${dependency.module}`, "Depend only on modules in the same or an earlier layer.");
          for (const entry of dependency.entries) if (!target.provides.includes(entry)) add("OPENLUP_E_SET_MISMATCH", m.name, `dependency:${dependency.module}:${entry}`, "Use an entry declared by the dependency's provides contract.");
        }
      }
      for (const [type, ids] of [["schedule", m.schedules.map((s) => s.id)], ["route", m.routes]] as const) for (const id of ids) {
        const key = `${m.name}:${type}:${id}`, previous = bindings.get(key);
        if (previous !== undefined) add("OPENLUP_E_SET_MISMATCH", m.name, `${type}:${id}`, "Declare one module owner for each artifact schedule or route.", previous);
        else bindings.set(key, m.module.id);
      }
    }
    if (invalidCount(p.length) || (p[0] && (p[0].version !== m.version || p[0].kind !== m.kind))) add("OPENLUP_E_SET_MISMATCH", m.name, "manifest", "Match the contribution to its observed installed package.");
    for (const type of m.emits) {
      events.add(type);
      if (m.kind !== "kernel") emitters.set(type, [...(emitters.get(type) ?? []), owner]);
    }
    const actual = c.handlers.map((h) => h?.eventType);
    for (const type of new Set([...m.handles,...actual])) {
      if (m.handles.filter((x) => x === type).length !== 1 || actual.filter((x) => x === type).length !== 1) add("OPENLUP_E_EVENT_DUPLICATE", m.name, type, "Match each declared consumer to exactly one composed handler descriptor.");
      else handlers.set(type, [...(handlers.get(type) ?? []), owner]);
      events.add(type);
    }
    for (const port of m.requiredPorts) if (!isPort(input.bindings?.ports?.[`${owner}:${port}`])) add("OPENLUP_E_PORT_MISSING", m.name, port, "Bind the selected adapter port in composition.");
    for (const env of m.env) if (typeof input.bindings?.env?.[env] !== "string" || !input.bindings.env[env]?.trim()) add("OPENLUP_E_ENV_MISSING", m.name, env, "Supply the named environment variable without exposing its value.");
    for (const id of new Set([...m.schedules.map((s) => s.id),...c.schedules.map((s) => s?.id)])) {
      const declarations = m.schedules.filter((s) => s.id === id), actual = c.schedules.filter((s) => s?.id === id);
      if (declarations.length !== 1 || actual.length !== 1 || declarations[0]?.cadenceSeconds !== actual[0]?.cadenceSeconds || typeof actual[0]?.run !== "function" || input.bindings?.triggers?.[`${owner}:${id}`] !== actual[0]?.run) add("OPENLUP_E_SCHEDULE_UNBOUND", m.name, id, "Bind the actual schedule with its declared cadence to one host trigger.");
    }
    for (const id of new Set([...m.routes,...c.routes.map((r) => r?.id)])) if (m.routes.filter((r) => r === id).length !== 1 || c.routes.filter((r) => r?.id === id && typeof r.handle === "function").length !== 1 || input.bindings?.routes?.[`${owner}:${id}`] !== c.routes.find((r) => r.id === id)?.handle) add("OPENLUP_E_PORT_MISSING", m.name, id, "Bind the declared route to its actual host entry.");
  }
  for (const [type,owners] of [...emitters,...handlers]) if (owners.length > 1) {
    const fix = "Use one non-kernel producer owner and one composed consumer per event.";
    if (owners.some((owner) => selected.some((c) => c.manifest.module && `${c.manifest.name}/${c.manifest.module.id}` === owner))) {
      for (const owner of new Set(owners)) {
        const m = selected.find((c) => c.manifest.module && `${c.manifest.name}/${c.manifest.module.id}` === owner)?.manifest;
        add("OPENLUP_E_EVENT_DUPLICATE", m?.name ?? owner, type, fix, [...owners].sort().join(","), m?.module?.id);
      }
    } else add("OPENLUP_E_EVENT_DUPLICATE", owners.sort().join(","), type, fix);
  }
  for (const type of events) if (!handlers.has(type) && !(Array.isArray(input.exemptions) ? input.exemptions : []).some((e) => e && typeof e.reason === "string" && e.reason.trim() && typeof e.owner === "string" && typeof e.pattern === "string" && ["ignored", "dormant"].includes(e.state) && typeof e.prefix === "boolean" && (e.prefix ? type.startsWith(e.pattern) : type === e.pattern))) {
    const owners = selected.filter((c) => c.manifest.module && c.manifest.emits.includes(type));
    const fix = "Register a handler or an explicit owned ignored/dormant declaration.";
    if (owners.length) for (const c of owners) add("OPENLUP_E_EVENT_UNHANDLED", c.manifest.name, type, fix, undefined, c.manifest.module?.id);
    else add("OPENLUP_E_EVENT_UNHANDLED", "@openlup/core", type, fix);
  }
  for (const c of selected) {
    const add: typeof addIssue = (code, pkg, subject, fix, observation) => addIssue(code, pkg, subject, fix, observation, c.manifest.module?.id);
    const req = c.manifest.requiredSchema;
    if (!req || (!complete && !packages.has(c.manifest.name))) continue;
    if (issues.some((i) => ["schemaProbe", "probeTimeoutMs"].includes(i.subject))) { unknown = true; continue; }
    let observation: unknown;
    try { observation = await boundedObservation(input, req); }
    catch { unknown = true; add("OPENLUP_E_SCHEMA_BEHIND", c.manifest.name, req.version, `Observe the selected adapter and apply ${req.migration} through your migration chain.`, "probe_unavailable"); continue; }
    if (!validObservation(observation, req)) { unknown = true; add("OPENLUP_E_SCHEMA_BEHIND", c.manifest.name, req.version, "Return one valid observation for every requested schema object.", "probe_malformed_or_incomplete"); continue; }
    if (!observation.database || observation.database !== input.candidate?.database || observation.version === null) { unknown = true; add("OPENLUP_E_SCHEMA_BEHIND", c.manifest.name, req.version, "Observe the exact candidate database and applied migration identity.", "identity_or_version_unknown"); }
    else if (observation.version !== req.version) add("OPENLUP_E_SCHEMA_BEHIND", c.manifest.name, req.version, `Apply ${req.migration} and observe its version.`, "version_mismatch");
    for (const {object,present} of observation.objects) if (present !== true) {
      unknown ||= present === null;
      add("OPENLUP_E_SCHEMA_BEHIND", c.manifest.name, schemaObjectKey(object), `Apply ${req.migration} for the selected adapter.`, present === null ? "object_unknown" : "object_absent");
    }
  }
  if (input.catalogRegistry !== undefined) {
    const observation = input.catalogRegistry;
    const valid = observation && observation.database === input.candidate?.database
      && (observation.complete === undefined || observation.complete === true)
      && Array.isArray(observation.referencedVersions) && observation.referencedVersions.every(ref =>
        ref && typeof ref.key === "string" && /^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$/u.test(ref.key)
        && Number.isSafeInteger(ref.version) && ref.version > 0 && ref.version <= 2147483647 && typeof ref.definitionDigest === "string" && /^[a-f0-9]{64}$/u.test(ref.definitionDigest)
        && (ref.registryDigest === null || (typeof ref.registryDigest === "string" && /^[a-f0-9]{64}$/u.test(ref.registryDigest))));
    if (!valid) {
      unknown = true;
      add("registry_missing_referenced_version", "@openlup/platform", "catalogRegistry", "Observe live catalogue references for the exact candidate database.", "probe_malformed_or_identity_unknown", "catalog");
    } else for (const ref of observation.referencedVersions) if (ref.registryDigest !== ref.definitionDigest) {
      add("registry_missing_referenced_version", "@openlup/platform", `${ref.key}@${ref.version}`,
        "Keep every referenced type version in the composed code registry with its installed digest.", ref.registryDigest === null ? "registry_version_missing" : "registry_digest_mismatch", "catalog");
    }
  }
  return report();
}
function validObservation(value: unknown, requirement: RequiredSchema): value is SchemaObservation {
  if (!value || typeof value !== "object") return false;
  const v = value as SchemaObservation;
  if (typeof v.database !== "string" || !(v.version === null || typeof v.version === "string") || !Array.isArray(v.objects)) return false;
  const requested = new Set(requirement.objects.map(schemaObjectKey)), seen = new Set<string>();
  for (const item of v.objects) {
    if (!item || !schemaObjectShape.safeParse(item.object).success || ![true,false,null].includes(item.present)) return false;
    const key = schemaObjectKey(item.object);
    if (!requested.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return seen.size === requested.size;
}
async function boundedObservation(input: ReadinessInput, requirement: RequiredSchema): Promise<unknown> {
  const timers = globalThis as unknown as { setTimeout(callback: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  let timer: unknown;
  try { return await Promise.race([input.schemaProbe.observe(requirement), new Promise((_,reject) => { timer = timers.setTimeout(() => reject(new Error("probe_timeout")), input.probeTimeoutMs ?? 3000); })]); }
  finally { if (timer !== undefined) timers.clearTimeout(timer); }
}

function isPort(value: unknown): boolean { return typeof value === "function" || (value !== null && typeof value === "object" && !Array.isArray(value)); }
