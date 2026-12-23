import { z } from "zod";
import type { ReadinessInput, ReadinessIssue, Contribution, LoadedPackage, PackageManifest } from "./contracts.js";
const name = z.string().min(1).max(240).regex(/^[a-zA-Z0-9@_./:-]+$/);
const version = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
const list = z.array(name).refine((items) => new Set(items).size === items.length);
const moduleId = z.string().max(240).regex(/^[a-z0-9][a-z0-9-]*$/);
const modules = z.array(moduleId).refine((items) => new Set(items).size === items.length);
const entries = z.array(z.string().max(240).regex(/^(?:\.|\.(?:\/[a-zA-Z0-9_-]+)+)$/)).refine((items) => new Set(items).size === items.length);
const kind = z.enum(["kernel", "rail", "capability", "implementation"]);
export const schemaObjectShape = z.object({ kind: z.enum(["table", "column", "function"]), name,
  signature: z.string().max(1000).optional() }).strict().refine((o) =>
    o.name.split(".").length === (o.kind === "column" ? 3 : 2) && (o.kind !== "function" || o.signature !== undefined));
const manifestShape = z.object({ name: name.regex(/^@openlup\/[a-z0-9-]+$/), version, kind,
  emits: list, handles: list, schedules: z.array(z.object({ id: name, cadenceSeconds: z.number().finite().positive() }).strict()),
  routes: list, requiredPorts: list, env: list,
  module: z.object({ id: moduleId, kind, provides: entries,
    dependsOn: z.array(z.object({ module: moduleId, entries }).strict()).refine((items) => new Set(items.map((item) => item.module)).size === items.length),
  }).strict().optional(),
  requiredSchema: z.object({ version: name, migration: name, objects: z.array(schemaObjectShape) }).strict().optional(),
}).strict();
// A missing selection means legacy mode. An invalid selection still establishes
// module mode, but says nothing about membership. Never keep raw loader rows.
const packageFacts = z.object({
  name: name.optional().catch(undefined),
  version: version.optional().catch(undefined),
  kind: kind.optional().catch(undefined),
  modules: modules.optional().nullable().catch(null),
});
function observePackage(value: unknown) {
  const fields = packageFacts.safeParse(value).data ?? {};
  const { name, version, kind, modules } = fields;
  // Use the loader only for key order. All values, including an explicitly
  // unset selection, come from the parse so getters are never copied or reread.
  const keys = Object.keys(value ?? {}).filter(key => Object.hasOwn(fields, key));
  const projected: LoadedPackage | undefined = name && version && kind && modules !== null
    ? Object.assign(Object.fromEntries(keys.map(key => [key, undefined])), { name, version, kind },
        Object.hasOwn(fields, "modules") ? { modules } : {})
    : undefined;
  if (projected) for (const key of Object.keys(fields)) {
    if (!keys.includes(key)) Object.defineProperty(projected, key, { enumerable: false });
  }
  // Strict declarations also reject inherited enumerable extras.
  let strict = !!projected;
  for (const key in value ?? {}) if (!Object.hasOwn(fields, key)) strict = false;
  return { name, version, kind, modules, projected, strict } as const;
}

// A broken descriptor prevents inspection. A malformed string identifier can
// be omitted from diagnostics without losing the other registrations.
function inspectDescriptors<T>(values: readonly T[], key: (value: T) => string, usable: (value: T) => boolean) {
  if (!Array.isArray(values)) return;
  const entries: T[] = [];
  for (const value of values) {
    if (!value || !usable(value)) return;
    const id = key(value);
    if (typeof id !== "string") return;
    if (name.safeParse(id).success) entries.push(value);
  }
  return { entries, strict: entries.length === values.length };
}

/** Validate declarations without invoking a handler, schedule, route or probe. */
export function validateDeclarations(input: ReadinessInput) {
  const loaded: LoadedPackage[] = [];
  const observed: ReturnType<typeof observePackage>[] = [];
  const contributions: { manifest: PackageManifest; diagnostic: Contribution | undefined; composed: boolean }[] = [];
  const rejected = new Set<string>();
  const issues: ReadinessIssue[] = [];
  const issue = (subject: string, fix: string, code: ReadinessIssue["code"] = "OPENLUP_E_SET_MISMATCH") => issues.push({ code, package: "@openlup/core", subject, fix });
  const result = { issues, loaded, observed, contributions, rejected, canProbe: false };
  if (!input || typeof input !== "object") { issue("input", "Supply complete candidate observations."); return result; }
  if (!input.candidate || ![input.candidate.artifact, input.candidate.configuration, input.candidate.environment, input.candidate.database, input.candidate.schema].every((v) => typeof v === "string" && /^[a-zA-Z0-9_.:/-]{1,240}$/.test(v))) issue("candidate", "Supply sanitized immutable artifact, configuration, environment and database identities.");
  if (input.inventoryComplete !== true) issue("inventory", "Observe the complete installed package inventory, including core.");
  if (!Array.isArray(input.loadedPackages) || !Array.isArray(input.contributions)) {
    issues.push({ code: "OPENLUP_E_SET_MISMATCH", package: "@openlup/core", subject: "inventory",
      fix: "Supply loaded packages and contributions as arrays.", ...(input.inventoryComplete !== true ? { observation: "invalid_inventory_shape" } : {}) });
  }
  for (const pkg of Array.isArray(input.loadedPackages) ? input.loadedPackages : []) {
    const row = observePackage(pkg);
    observed.push(row);
    if (row.projected) loaded.push(row.projected);
    if (!row.strict) issue("loaded-package", "Supply a valid observed package name, version and kind.");
  }
  const supplied: readonly Contribution[] = Array.isArray(input.contributions) ? input.contributions : [];
  for (const c of supplied) {
    const parsed = manifestShape.safeParse(c?.manifest);
    if (!parsed.success) {
      issue("manifest", "Supply a valid complete manifest with unique declarations.");
      const artifact = name.safeParse(c?.manifest?.name);
      if (artifact.success) rejected.add(artifact.data);
      continue;
    }
    // Keep the original callable and schema requirement identities for host comparisons.
    const manifest = { ...parsed.data, requiredSchema: c.manifest.requiredSchema };
    const handlers = inspectDescriptors(c.handlers, h => h.eventType, h => Number.isFinite(h.timeoutMs) && h.timeoutMs > 0);
    const schedules = inspectDescriptors(c.schedules, s => s.id, s => typeof s.run === "function");
    const routes = inspectDescriptors(c.routes, r => r.id, r => typeof r.handle === "function");
    const start = issues.length;
    if (!handlers?.strict) issue(manifest.name, "Supply valid shared handler descriptors.", "OPENLUP_E_EVENT_UNHANDLED");
    if (!schedules?.strict || schedules.entries.some(s => !Number.isFinite(s.cadenceSeconds) || s.cadenceSeconds <= 0)) issue(manifest.name, "Supply actual runnable schedules.", "OPENLUP_E_SCHEDULE_UNBOUND");
    if (!routes?.strict) issue(manifest.name, "Supply actual route registrations.", "OPENLUP_E_PORT_MISSING");
    const objects = parsed.data.requiredSchema?.objects ?? [];
    if (new Set(objects.map((o) => `${o.kind}:${o.name}:${o.signature ?? ""}`)).size !== objects.length) issue(manifest.name, "Remove duplicate schema requirements.", "OPENLUP_E_SCHEMA_BEHIND");
    if (manifest.module) for (const diagnostic of issues.slice(start)) diagnostic.module = manifest.module.id;
    const diagnostic = handlers && schedules && routes && {
      manifest, handlers: handlers.entries, schedules: schedules.entries, routes: routes.entries,
    };
    contributions.push({ manifest, diagnostic, composed: issues.length === start });
  }
  if (!Array.isArray(input.vocabulary) || input.vocabulary.some((v) => !name.safeParse(v?.eventType).success || !name.safeParse(v?.owner).success)) issue("vocabulary", "Supply explicit vocabulary entries with owners.", "OPENLUP_E_EVENT_UNHANDLED");
  if (!Array.isArray(input.exemptions) || input.exemptions.some((e) => !name.safeParse(e?.pattern).success || typeof e?.prefix !== "boolean" || !name.safeParse(e?.owner).success || typeof e?.reason !== "string" || !e?.reason.trim() || !["ignored", "dormant"].includes(e?.state))) issue("exemptions", "Supply explicit owned exemptions with reasons.", "OPENLUP_E_EVENT_UNHANDLED");
  if (!input.bindings || [input.bindings.ports, input.bindings.routes, input.bindings.triggers, input.bindings.env].some((v) => !v || typeof v !== "object" || Array.isArray(v))) issue("bindings", "Supply actual host bindings.", "OPENLUP_E_PORT_MISSING");
  const validProbe = typeof input.schemaProbe?.observe === "function";
  const timeout = input.probeTimeoutMs;
  const validTimeout = timeout === undefined || (Number.isFinite(timeout) && timeout >= 1 && timeout <= 30000);
  if (!validProbe) issue("schemaProbe", "Bind a schema observation port.", "OPENLUP_E_SCHEMA_BEHIND");
  if (!validTimeout) issue("probeTimeoutMs", "Use a bounded probe timeout from 1 to 30000 ms.", "OPENLUP_E_SCHEMA_BEHIND");
  result.canProbe = validProbe && validTimeout;
  return result;
}
