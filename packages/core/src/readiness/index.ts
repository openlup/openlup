import { validateDeclarations, schemaObjectShape } from "./declarations.js";
import { schemaObjectKey } from "./schemaProbe.js";
import type { ReadinessInput, ReadinessIssue, ReadinessReport, RequiredSchema, SchemaObservation, PackageManifest } from "./contracts.js";
export * from "./contracts.js";
export { schemaObjectKey, buildSchemaObjectProbe, createSchemaProbe, buildGroupedPostgresSchemaProbe, decodeGroupedPostgresSchemaRows, type PostgresSchemaCatalogEntry } from "./schemaProbe.js";
/** @beta Evaluates supplied facts; never performs migration or effect work. */
export async function checkReadiness(input: ReadinessInput): Promise<ReadinessReport> {
  const declarations = validateDeclarations(input);
  const { issues, loaded } = declarations;
  let unknown = issues.some((i) => ["input", "candidate", "inventory", "loaded-package", "schemaProbe", "probeTimeoutMs"].includes(i.subject));
  const add = (code: ReadinessIssue["code"], pkg: string, subject: string, fix: string, observation?: string, module?: string) => {
    issues.push({ code, package: pkg, subject, fix, ...(observation ? { observation } : {}), ...(module ? { module } : {}) });
  };
  const addIssue = add;
  const report = (): ReadinessReport => ({ state: unknown ? "unknown" : issues.length ? "unsatisfied" : "ready", candidate: input?.candidate,
    loadedPackages: loaded, issues: issues.sort((a,b) => [a.code,a.package,a.subject,a.observation ?? ""].join("|").localeCompare([b.code,b.package,b.subject,b.observation ?? ""].join("|"))) });
  if (!input || typeof input !== "object") return report();
  const { selected, probeable } = inspectInventory(input, declarations);
  if (!Array.isArray(input.loadedPackages) || !Array.isArray(input.contributions)) return report();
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
    if (!req || !probeable.has(c.manifest.name)) continue;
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

type Declarations = ReturnType<typeof validateDeclarations>;

function selects(row: Declarations["observed"][number], id: string | undefined) {
  if (id === undefined) return row.modules === undefined;
  if (row.modules === null) return undefined; // Invalid list, membership unknown.
  return row.modules?.includes(id) ?? false;
}

// Compare all the evidence before choosing which contributions can be probed.
// In particular, a rejected row can contradict a valid row but cannot replace it.
function inspectInventory(input: ReadinessInput, declarations: Declarations) {
  const { observed, contributions, rejected, issues } = declarations;
  const packagesComplete = input.inventoryComplete === true && Array.isArray(input.loadedPackages);
  const contributionsComplete = input.inventoryComplete === true && Array.isArray(input.contributions);
  const core = "@openlup/core";
  const kernels = observed.filter(row => row.name === core);
  const mismatch = (pkg: string, subject: string, fix: string, module?: string, observation?: string) => {
    issues.push({ code: "OPENLUP_E_SET_MISMATCH", package: pkg, subject, fix,
      ...(observation ? { observation } : {}), ...(module ? { module } : {}) });
  };
  if (kernels.length ? kernels.length > 1 || kernels[0].kind !== "kernel" : packagesComplete) {
    mismatch(core, "kernel", "Observe exactly one core kernel.");
  }
  const names = new Set(observed.flatMap(row => row.name ? [row.name] : []));
  const versions = new Set(kernels.flatMap(row => row.version ? [row.version] : []));
  const set = versions.size === 1 ? [...versions][0] : undefined;
  const missingCore = packagesComplete && !kernels.length;
  const install = `Align the complete set: npm install ${[...names].sort().map(name => `${name}@${set ?? "<set-version>"}`).join(" ")}`;
  if (!set && !missingCore && new Set(observed.flatMap(row => row.version ? [row.version] : [])).size > 1) {
    mismatch(core, "version", "The observed versions differ. Observe core and align the complete package set with its version.");
  }
  for (const row of observed) {
    if ((row.version && (set || missingCore) && row.version !== set) || (row.name && row.kind === "kernel" && row.name !== core)) {
      mismatch(row.name ?? core, "version", install);
    }
  }

  const layers = { kernel: 0, rail: 1, capability: 2, implementation: 3 };
  const selected = new Set<PackageManifest>();
  const probeable = new Set<string>();
  for (const name of new Set([...names, ...contributions.map(c => c.manifest.name)])) {
    const rows = observed.filter(row => row.name === name);
    const artifact = contributions.filter(c => c.manifest.name === name);
    const declared = artifact.map(c => c.manifest);
    const composedOwners = new Set(artifact.filter(c => c.composed).map(c => c.manifest.module?.id));
    const start = issues.length;
    if (rows.length > 1) {
      mismatch(name, "inventory", "Observe each loaded package exactly once.", undefined,
        !packagesComplete && name === core ? "duplicate_package" : undefined);
    }
    const contributionMismatch = (id?: string) => mismatch(name, "contribution", id
      ? "Compose exactly one contribution for each selected module."
      : "Compose exactly one contribution for each loaded non-kernel package.", id);
    const owners = new Set<string | undefined>();
    for (const m of declared) {
      const id = m.module?.id;
      if (owners.has(id)) contributionMismatch(id);
      owners.add(id);
    }
    if (contributionsComplete) for (const row of rows) {
      if (row.modules === undefined && row.kind && row.kind !== "kernel" && !composedOwners.has(undefined)) contributionMismatch();
      for (const id of row.modules ?? []) if (!composedOwners.has(id)) contributionMismatch(id);
    }

    // Manifests must agree even if the corresponding loader field is unavailable.
    if ((!rows.some(row => row.version) && new Set(declared.map(m => m.version)).size > 1) ||
        (!rows.some(row => row.kind) && new Set(declared.map(m => m.kind)).size > 1)) {
      mismatch(name, "manifest", "Use one artifact version and kind across its contributions.");
    }
    if (!rows.length && owners.has(undefined) && owners.size > 1) {
      mismatch(name, "module-selection", "Use either whole-package or module contributions for one artifact.");
    }
    const bindings = new Map<string, string>();
    for (const m of declared) {
      const id = m.module?.id;
      const drift = rows.some(row => (row.version && row.version !== m.version) || (row.kind && row.kind !== m.kind));
      if (drift || (packagesComplete && rows.length !== 1)) {
        mismatch(name, "manifest", "Match the contribution to its observed installed package.", id);
      }
      if ((!rows.length && packagesComplete && id) || rows.some(row => selects(row, id) === false)) {
        mismatch(name, "module-selection", "Match module contributions to the observed artifact selection.", id);
      }
      // Inert handler and binding diagnosis can outlive composition and probe eligibility.
      if (rows.some(row => selects(row, id)) || (!rows.length && !id)) selected.add(m);
      if (!m.module) continue;
      for (const dependency of m.module.dependsOn) {
        const targets = declared.flatMap(other => other.module?.id === dependency.module ? [other.module] : []);
        const subject = `dependency:${dependency.module}`;
        const excluded = rows.some(row => row.modules && !row.modules.includes(dependency.module));
        if (excluded || (contributionsComplete && !composedOwners.has(dependency.module))) {
          mismatch(name, subject, "Select and compose the required module in the same artifact.", id);
        }
        for (const target of targets) {
          if (layers[target.kind] > layers[m.module.kind]) mismatch(name, subject, "Depend only on modules in the same or an earlier layer.", id);
          for (const entry of dependency.entries) if (!target.provides.includes(entry)) {
            mismatch(name, `${subject}:${entry}`, "Use an entry declared by the dependency's provides contract.", id);
          }
        }
      }
      for (const [type, ids] of [["schedule", m.schedules.map(s => s.id)], ["route", m.routes]] as const) for (const key of ids) {
        const subject = `${type}:${key}`, previous = bindings.get(subject);
        if (previous !== undefined) mismatch(name, subject, "Declare one module owner for each artifact schedule or route.", id, previous);
        else bindings.set(subject, m.module.id);
      }
    }

    if (rows.length === 1 && rows[0].strict && (rows[0].kind === "kernel") === (name === core)
      && !rejected.has(name) && artifact.every(c => c.composed) && issues.length === start) probeable.add(name);
  }
  return { selected: contributions.flatMap(c => c.diagnostic && selected.has(c.manifest) ? [c.diagnostic] : []), probeable };
}
