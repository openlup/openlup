import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { buildSelectionFlags, extractAclTocLines, quoteIdent } from "./public-ci-managed-services.mjs";
import {
  assertDistinctRestoreClusters, parseRestoreArgs, publishRestoreRecord, readDocument, readRestoreInputs, RestoreInputError,
} from "./managed-restore-input.mjs";
import { RestoreFailure, RestorePostgres } from "./managed-restore-pg.mjs";
import {
  authorityDigest, inspectGlobals, inspectProfile, inspectRoutineBodies, orderedMemberships, projectAuthority,
  projectRoles, proveFenceDelta, providerSideKeys, selectSchemas, settingPrefixDenylist, stockNativeRoutine, triggerSignature,
} from "./managed-restore-authority.mjs";
import {
  canonical, collectCatalogue, effectiveAuthority, effectiveObjects, equal, evidence, extensionFailure, extensionPairReceipts, hash, inspectDeclaredExtensions,
  inspectSelection, readCounters, readData, SERIALIZATION_GUCS, sortRows,
} from "./managed-restore-catalog.mjs";
import { archiveGrammar, archiveToc, inspectArchiveAcl, readArchive } from "./managed-restore-stream.mjs";
import {
  applyTarget, assertVerifyExpectation, checkSettingGuards, compareDeclaredTarget, expectedTarget, inspectTarget, targetPlan, verifyTarget,
} from "./managed-restore-target.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOSTED_PROFILE = "config/managed-restore/hosted-supabase-v1.json";
const roleName = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 63;
const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/u;
// A provider setting names a profile role (or null for a database-wide row),
// its exact scope, its exact value (null: any) and, to translate, the exact replacement.
const providerSetting = (entry, roles) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
  && Object.keys(entry).every((key) => ["role", "database", "name", "value", "to"].includes(key))
  && (entry.role === null ? entry.database === true : roles.has(entry.role) && typeof entry.database === "boolean")
  && typeof entry.name === "string" && SETTING_NAME.test(entry.name)
  && (entry.value === null || typeof entry.value === "string")
  && (!Object.hasOwn(entry, "to") || typeof entry.to === "string");
const settingPrefix = (entry) => entry !== null && typeof entry === "object" && Object.keys(entry).length === 2
  && [entry.prefix, entry.module].every((name) => typeof name === "string" && /^[a-z_][a-z0-9_]{0,62}$/u.test(name));
const PROVIDER_ATTRIBUTES = new Set(["createRole", "createDb", "replication"]);
// Optional role fields: providerAttributes (G1C-30) and one preserved providerOwner (G1C-19).
const profileRole = (entry) => entry !== null && typeof entry === "object" && roleName(entry.name)
  && (entry.providerAttributes === undefined || Array.isArray(entry.providerAttributes) && entry.providerAttributes.length > 0
    && new Set(entry.providerAttributes).size === entry.providerAttributes.length
    && entry.providerAttributes.every((name) => PROVIDER_ATTRIBUTES.has(name)))
  && (entry.providerOwner === undefined || entry.providerOwner === true && entry.action === "preserve");
const excludedExtension = (entry) => entry !== null && typeof entry === "object" && typeof entry.name === "string"
  && Array.isArray(entry.schemas) && entry.schemas.every((name) => typeof name === "string")
  && (entry.rootSchema === undefined || typeof entry.rootSchema === "string" && !entry.schemas.includes(entry.rootSchema));
export const profileShape = (value) => value?.version === 1 && value.pgMajor === 17
  && typeof value.databaseOwner === "string" && typeof value.bootstrapRole === "string"
  && [value.roles, value.providerGrantors, value.providerMemberships, value.excludedExtensions, value.excludedSchemas,
    value.eventTriggers, value.optionalSchemas, value.bypassTranslations, value.pgTrgmVersions, value.routineExceptions].every(Array.isArray)
  && value.eventTriggers.every((entry) => triggerSignature(entry) === entry.definitionSha256 && /^[a-f0-9]{64}$/u.test(entry.routineSha256))
  && value.roles.every(profileRole) && value.roles.filter(({ providerOwner }) => providerOwner).length <= 1
  && value.excludedExtensions.every(excludedExtension)
  && (value.extensionHostRoles === undefined || Array.isArray(value.extensionHostRoles) && value.extensionHostRoles.every(roleName))
  && (value.providerSettings === undefined || Array.isArray(value.providerSettings)
    && value.providerSettings.every((entry) => providerSetting(entry, new Set(value.roles.map(({ name }) => name)))))
  && (value.settingPrefixes === undefined || Array.isArray(value.settingPrefixes) && value.settingPrefixes.every(settingPrefix));

function readProfile(path) {
  return readDocument(path, profileShape, "document", "source profile");
}

async function startSnapshot(session, readOnly = true) {
  await session.command("BEGIN ISOLATION LEVEL REPEATABLE READ " + (readOnly ? "READ ONLY" : "READ WRITE") + ";\n" + SERIALIZATION_GUCS, "catalogue");
}

async function sourceSelection(session, options, profile, declarations) {
  const namespaces = await session.rows("SELECT pg_catalog.to_json(nspname)::text FROM pg_catalog.pg_namespace;");
  const extensions = await session.rows("SELECT pg_catalog.to_json(extname)::text FROM pg_catalog.pg_extension;");
  const trgmSchema = extensions.includes("pg_trgm") ? await session.value(`SELECT pg_catalog.to_json(n.nspname)::text
    FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm';`) : null;
  for (const [index, { schema }] of (declarations.namespaces ?? []).entries()) {
    if (!namespaces.includes(schema)) extensionFailure("source", "namespace " + (index + 1), "identity");
  }
  return {
    namespaces, schemas: selectSchemas(namespaces, [...options.schemas, ...(declarations.namespaces ?? []).map(({ schema }) => schema)],
      profile, trgmSchema ? [{ name: "pg_trgm", schema: trgmSchema }] : []),
  };
}

export function checkDeclarationExclusions(profile, declarations) {
  const excludedSchemas = new Set([...profile.excludedSchemas, ...profile.excludedExtensions.flatMap(({ schemas }) => schemas)]);
  for (const [index, root] of declarations.targetProvidedExtensions.entries()) {
    if (profile.excludedExtensions.some(({ name }) => name === root.extname)
      || [root, ...root.members, ...(root.companions ?? [])].some(({ schema }) => excludedSchemas.has(schema))
      || root.members.some(({ type, name }) => type === "event trigger" && profile.eventTriggers.some((entry) => entry.name === name))) {
      extensionFailure("source", "extension " + (index + 1), "profile exclusion");
    }
  }
}

async function captureSource(session, options, profile, declarations) {
  const identity = await session.identity(true);
  const { schemas, namespaces } = await sourceSelection(session, options, profile, declarations);
  const names = declarations.targetProvidedExtensions.map(({ extname }) => extname);
  const catalogue = await collectCatalogue(session, schemas, names);
  const declared = await inspectDeclaredExtensions(session, catalogue, declarations, "source");
  inspectProfile(catalogue, profile, declarations);
  // Pinned, uncallable provider event-trigger handlers are never restored (G1C-15).
  const providerSide = providerSideKeys(catalogue, profile);
  catalogue.objects = catalogue.objects.filter(({ key }) => !providerSide.has(canonical(key)));
  await inspectSelection(session, schemas, profile.excludedExtensions.map(({ name }) => name), names);
  const { authority, definitionSha256: catalogueDigest } = evidence(catalogue);
  const definitionSha256 = declared ? hash([catalogueDigest, declared.entries, sortRows(catalogue.objects
    .filter(({ key }) => declared.keys.has(canonical(key)))
    .map(({ key, initialAcl, initialPrivilegeType }) => [key, initialAcl, initialPrivilegeType]))]) : catalogueDigest;
  return { identity, schemas, namespaces, catalogue, authority, definitionSha256, declared, providerSide: [...providerSide.values()] };
}

// Classifies roles for one phase: adopter exclusions, predefined roles and reach for dropped grantees.
const classify = (source, profile, inputs, options, signature, receipts = []) => projectRoles(source.authority.roles, profile, inputs.roleMap.value, {
  ...signature, memberships: source.authority.memberships, adopterRoles: options.adopterRoles ?? [],
  predefinedRoles: source.catalogue.predefinedRoles ?? [], receipts,
});

function planInputs(options, source, profile, { roleMap, declarations }) {
  return {
    pgMajor: 17, schemas: source.schemas, requestedSchemas: options.schemas, adopterRoles: options.adopterRoles,
    targetProfile: options.targetProfile, sourceProfile: options.sourceProfile, sourceProfileSha256: profile.sha256,
    roleMapSha256: roleMap.sha256, extensionDeclarationsSha256: declarations.sha256,
    ...(source.declared ? { extensions: source.catalogue.extensions.filter(({ name }) => name === "pg_trgm"
      || declarations.value.targetProvidedExtensions.some(({ extname }) => extname === name)).map(({ name }) => name).sort() } : {}),
  };
}

function assertF0(source, f0, plan) {
  if (!equal(f0.source, source.identity) || !equal({ extensionDeclarationsSha256: null, ...f0.plan }, plan)
    || !equal(f0.databaseProperties, source.catalogue.database.properties)) {
    throw new RestoreFailure("identity", "F0 binding");
  }
  if (f0.definitionSha256 !== source.definitionSha256) throw new RestoreFailure("definition", "F0 fingerprint");
}

async function collectStability(session, source) {
  const data = await readData(session, source.catalogue.objects);
  const counters = await readCounters(session, source.schemas);
  return { definitionSha256: source.definitionSha256, authoritySha256: authorityDigest(source.authority), data, counters };
}

function checkF5(actual, expected) {
  if (actual.definitionSha256 !== expected.definitionSha256) throw new RestoreFailure("stability", "definitions");
  if (actual.authoritySha256 !== expected.authoritySha256) throw new RestoreFailure("stability", "authority");
  if (!equal(actual.data.sequences, expected.data.sequences)) throw new RestoreFailure("stability", "sequence states");
  if (!equal(actual.data.tables, expected.data.tables)) throw new RestoreFailure("stability", "relation data");
  if (!equal(actual.counters, expected.counters)) throw new RestoreFailure("stability", "write counters or server epoch");
}

async function checkFresh(postgres, options, profile, declarations, previous, f5) {
  const session = postgres.session("source");
  try {
    await startSnapshot(session);
    const fresh = await captureSource(session, options, profile, declarations);
    if (!equal(fresh.identity, previous.identity)) throw new RestoreFailure("identity", "fresh source");
    checkF5(await collectStability(session, fresh), f5);
  } finally {
    await session.close();
  }
}

function storagePath(captureDir) {
  try {
    // An interrupted process can leave a private identified run directory.
    // The operator retains the source fence and decides when to discard it.
    const parent = resolve(captureDir, "..");
    return mkdtempSync(join(parent, ".openlup-restore-"));
  } catch {
    throw new RestoreFailure("filesystem", "private run directory");
  }
}

function writePrivate(path, contents) {
  try { writeFileSync(path, contents, { flag: "wx", mode: 0o600 }); } catch { throw new RestoreFailure("filesystem", "spool"); }
}

async function admitTransport(postgres, sourceSession, source, profile, projector, directory, target, phase, hook) {
  const archive = join(directory, "source.dump");
  const toc = join(directory, "source.toc");
  const selected = join(directory, "restore.list");
  const spool = join(directory, "selected.sql");
  const aclList = join(directory, "acl.list");
  const aclSql = join(directory, "acl.sql");
  const data = phase === "apply";
  const declaredNames = new Set(source.declared?.entries.filter(({ kind }) => kind === "root").map(({ name }) => name));
  const extensions = new Map(source.catalogue.extensions.filter(({ name }) => name === "pg_trgm" || declaredNames.has(name)).map((entry) => [entry.name, entry]));
  const snapshot = await sourceSession.value("SELECT pg_catalog.to_json(pg_catalog.pg_export_snapshot())::text;");
  if (typeof snapshot !== "string" || !/^[0-9A-Fa-f-]+$/u.test(snapshot)) throw new RestoreFailure("catalogue", "snapshot");
  await hook?.("source-snapshot", { session: sourceSession });
  await postgres.spool("pg_dump", [
    "-w", "--format=custom", "--no-publications", "--no-subscriptions", "--encoding=UTF8", "--snapshot=" + snapshot,
    ...(!data ? ["--schema-only"] : []),
    ...buildSelectionFlags({ schemas: source.schemas, includePgTrgm: extensions.has("pg_trgm") }),
    ...[...declaredNames].map((name) => "--extension=" + quoteIdent(name)),
  ], "source", archive);
  await postgres.spool("pg_restore", ["--list", archive], null, toc);
  await hook?.("archive-toc", { toc });
  const tocText = readFileSync(toc, "utf8");
  const acls = extractAclTocLines(tocText);
  if (acls.length) {
    writePrivate(aclList, acls.join("\n") + "\n");
    await postgres.spool("pg_restore", ["--exit-on-error", "-L", aclList, "-f", "-", archive], null, aclSql);
    inspectArchiveAcl(readFileSync(aclSql, "utf8"), projector.roleNames);
  }
  const inventory = archiveToc(tocText, projector.roleNames, profile, source.catalogue.objects, source.declared, source.providerSide);
  writePrivate(selected, inventory.keep.join("\n") + "\n");
  await postgres.spool("pg_restore", ["--exit-on-error", "--no-publications", "--no-subscriptions", "-L", selected, "-f", "-", archive], null, spool);
  await hook?.("archive-rendered", { spool });
  const grammar = () => archiveGrammar({
    objects: source.catalogue.objects, defaults: source.catalogue.defaults, extensions, projectRole: (name) => projector.mapping.get(name),
    data, targetProfile: target.plan.targetProfile,
    preinstalledKeys: source.declared?.keys, declaredNames, admin: target.signature.name,
    dropGrantee: projector.dropGrantee, bootstrapRole: profile.bootstrapRole, translated: target.translatedSchemas ?? new Map(),
    stripGrantor: (from, to, context) => {
      if (!profile.providerGrantors.includes(from)) return false;
      if ((context ?? target.signature.name) !== to) throw new RestoreFailure("envelope", "implicit ACL grantor");
      return true;
    },
  });
  const admissionHash = createHash("sha256");
  for await (const _frame of readArchive(spool, grammar(), (chunk) => admissionHash.update(chunk))) { /* admission only */ }
  const digest = admissionHash.digest("hex");
  rmSync(archive);
  return async function* admittedStream() {
    const readback = createHash("sha256");
    yield* readArchive(spool, grammar(), (chunk) => readback.update(chunk));
    if (readback.digest("hex") !== digest) throw new RestoreFailure("stream", "spool digest");
  };
}

const semanticDefinitions = (objects) => sortRows(objects.map(({ key, definition, comment, extension }) => ({ key, definition, comment, extension })));

// One side of the set_config prefix denylist: installed extensions and preload libraries.
const settingSide = (catalogue) => ({ extensions: catalogue.extensions.map(({ name }) => name), libraries: catalogue.libraries });

// Declared extensions Cloud SQL installs under the admin, measured on
// PostgreSQL 17, where a hosted source installs them under its bootstrap role.
const ADMIN_INSTALLED_EXTENSIONS = new Set(["pgaudit"]);
const rootOf = (ref) => ref.split(" ").slice(0, 2).join(" ");

// The binding of declared entries the source bootstrap role owns. They bind to
// the target bootstrap, except on Cloud SQL for an admin-installed root whose
// target owner is the admin: there every such entry may declare the admin when
// each bootstrap-owned function member matches its pinned native handler
// inventory (G1C-36). Returns the bootstrap and the refs bound to the admin.
export function bindDeclaredOwners(declared, profile, { admin, bootstrap, sourceOnly = false, cloud = false, objects = [], extensions = [], receipts = [] }) {
  const entries = declared?.entries ?? [];
  const bootstrapOwned = entries.filter(({ owner, kind }) => owner === profile.bootstrapRole && kind !== "namespace");
  const adminRoots = new Set(entries.filter(({ kind, name, targetOwner }) => cloud && kind === "root"
    && ADMIN_INSTALLED_EXTENSIONS.has(name) && targetOwner === admin).map(({ ref }) => ref).filter((root) => {
    const owned = bootstrapOwned.filter(({ ref }) => rootOf(ref) === root);
    const refs = new Set(owned.map(({ ref }) => ref));
    const routines = objects.filter(({ key }) => refs.has(declared.keys.get(canonical(key))) && key[0] === "routine");
    return owned.length && owned.every(({ targetOwner }) => targetOwner === admin) && routines.length
      && routines.every((object) => stockNativeRoutine(object, declared.keys, extensions));
  }));
  const adminBound = new Set(bootstrapOwned.filter(({ ref }) => adminRoots.has(rootOf(ref))).map(({ ref }) => ref));
  const hostPins = new Set(bootstrapOwned.filter(({ ref }) => !adminBound.has(ref)).map(({ targetOwner }) => targetOwner));
  if (hostPins.size > 1 || hostPins.has(admin)) extensionFailure("source", "declaration", "bootstrap identity");
  for (const root of [...adminRoots].sort()) {
    receipts.push("restore/admin-installed-extension " + JSON.stringify({ extension: entries.find(({ ref }) => ref === root).name }));
  }
  const adminExtensions = [...adminRoots].map((root) => entries.find(({ ref }) => ref === root).name).sort();
  return { bootstrap: sourceOnly ? [...hostPins][0] ?? bootstrap : bootstrap, adminBound, adminExtensions };
}

function sourceProjection(source, profile, inputs, signature, f0, sourceOnly = false, targetCatalogue = null, cloud = false) {
  const before = f0?.authority ?? source.authority;
  const entries = source.declared?.entries ?? [];
  const receipts = [];
  const { bootstrap, adminBound, adminExtensions } = bindDeclaredOwners(source.declared, profile, { admin: signature.name, bootstrap: signature.bootstrap,
    sourceOnly, cloud, objects: source.catalogue.objects, extensions: source.catalogue.extensions, receipts });
  // Classify the live F5 inventory as well. F0 cannot authorize an unknown
  // principal merely because the fence later removes or excludes its edge.
  const actual = classify(source, profile, inputs, { adopterRoles: inputs.adopterRoles }, { admin: signature.name, bootstrap }, receipts);
  for (const [key, ref] of source.declared?.keys ?? []) if (adminBound.has(ref)) actual.adminInstalled.add(key);
  for (const { owner, targetOwner, kind, ref } of entries) {
    if (adminBound.has(ref)) continue;
    if (kind !== "namespace" && owner === profile.bootstrapRole) {
      if (targetOwner !== bootstrap) extensionFailure("target", ref, "bootstrap identity");
    } else if (owner !== null && actual.mapping.get(owner) !== targetOwner) {
      extensionFailure("source", ref, "owner");
    }
  }
  // Extensions bound to the admin leave the effective digest with the trigram members (G1C-40).
  const facts = { adminExtensions };
  // Pre-fence capture reads only the source; every phase with a target adds the target side.
  const sides = [settingSide(source.catalogue), ...(targetCatalogue ? [settingSide(targetCatalogue)] : [])];
  inspectRoutineBodies(source.catalogue.objects, actual, profile, source.namespaces, source.declared?.keys,
    source.catalogue.extensions, {
      routineExceptions: inputs.roleMap.value.routineExceptions ?? [], settingPrefixes: settingPrefixDenylist(profile, sides), receipts,
    });
  const expected = projectAuthority(before, actual, profile, {
    preinstalledKeys: source.declared?.keys, roleMap: inputs.roleMap.value, definitions: source.catalogue.objects,
    receipts, facts, existingRoles: targetCatalogue?.roles.map(({ name }) => name) ?? [], cloud,
    // Only a role the target does not already hold with BYPASSRLS is translated (G1C-25).
    targetBypass: new Set(targetCatalogue?.roles.filter(({ bypass }) => bypass).map(({ name }) => name) ?? []),
  });
  // Source definitions plus the restore-created bypass policies (G1C-25): the
  // one list F0 binding, the target plan, apply and verify read.
  const definitions = [...source.catalogue.objects, ...(expected.bypassPolicies ?? [])];
  return { actual, expected, receipts, facts, definitions };
}

// Retained source roles that inherit the provider owner: their cells on a
// translated schema gain the owner's rights on the target (G1C-19).
function providerOwnerHeirs(memberships, owner, roles) {
  const heirs = new Set();
  for (const role of roles) {
    const seen = new Set([role]);
    for (const queue = [role]; queue.length;) {
      const current = queue.shift();
      for (const edge of memberships) {
        if (edge.member !== current || !edge.inherit || seen.has(edge.role)) continue;
        seen.add(edge.role);
        queue.push(edge.role);
      }
    }
    if (seen.has(owner) && role !== owner) heirs.add(role);
  }
  return [...heirs].sort();
}

async function capturedEffective(session, source, roles, translatedSchemas, cloud, adminExtensions = []) {
  const keys = new Set([...translatedSchemas.keys()].map((name) => canonical(["schema", name, name, ""])));
  const { digest, translated } = await effectiveAuthority(session, effectiveObjects(source.catalogue.objects, cloud, adminExtensions), roles, keys);
  const omitted = adminExtensions.length ? { adminExtensions } : {};
  if (!keys.size) return { roles, digest, ...omitted };
  const owner = [...translatedSchemas.values()][0];
  return { roles, digest, ...omitted, translated: { owner, inheriting: providerOwnerHeirs(source.authority.memberships, owner, roles), cells: translated } };
}

export function mappedEffective(f0, projector, translatedSchemas = new Map(), adminExtensions = []) {
  const { roles, digest, translated } = f0.authority.effective ?? {};
  if (!Array.isArray(roles) || typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw new RestoreFailure("authority", "F0 effective privileges");
  }
  // The capture must have left out exactly the extensions this run binds to the admin (G1C-40).
  if (!equal(f0.authority.effective.adminExtensions ?? [], adminExtensions)) throw new RestoreFailure("authority", "F0 effective privileges");
  const keys = [...translatedSchemas.keys()].map((name) => ["schema", name, name, ""]);
  if (!equal(sortRows(keys), sortRows((translated?.cells ?? []).map(({ key }) => key)))) {
    throw new RestoreFailure("authority", "F0 effective privileges");
  }
  const mapped = { roles: roles.map((name) => projector.role(name)), digest, ...(adminExtensions.length ? { adminExtensions } : {}) };
  if (!translated) return mapped;
  const principal = (name) => name === null ? null : projector.role(name);
  return { ...mapped, translated: {
    owners: [translated.owner, ...translated.inheriting].map(principal).sort(),
    cells: translated.cells.map(({ key, cells }) => ({ key, cells: cells.map(([name, bits]) => [principal(name), bits]) })),
  } };
}

export async function runFencedRestore(argv, overrides = {}) {
  const options = parseRestoreArgs(argv);
  const inputs = { ...readRestoreInputs(options), adopterRoles: options.adopterRoles };
  const profile = readProfile(overrides.profilePath ?? join(ROOT, HOSTED_PROFILE));
  const declarations = inputs.declarations.value;
  checkDeclarationExclusions(profile.value, declarations);
  const postgres = new RestorePostgres(overrides.environment ?? processEnvironment, overrides.spawn);
  const checkpoint = overrides.checkpoint;
  const log = overrides.log ?? console.log;
  // Validate both phase-scoped environments and document bindings first.
  postgres.env("source");
  const usesTarget = !["pre-fence", "baseline"].includes(options.phase);
  if (usesTarget) postgres.env("target");
  if (inputs.f0 && (inputs.f0.value.plan.roleMapSha256 !== inputs.roleMap.sha256
    || inputs.f0.value.plan.sourceProfileSha256 !== profile.sha256
    || inputs.f0.value.plan.sourceProfile !== options.sourceProfile
    || inputs.f0.value.plan.targetProfile !== options.targetProfile
    || !equal(inputs.f0.value.plan.requestedSchemas, options.schemas)
    || !equal(inputs.f0.value.plan.adopterRoles, options.adopterRoles))) {
    throw new RestoreFailure("identity", "F0 plan");
  }
  await postgres.localToolchain();
  let runDirectory;
  let sourceSession;
  let targetSession;
  let crossedWrites = false;
  try {
    sourceSession = postgres.session("source");
    await startSnapshot(sourceSession);
    const source = await captureSource(sourceSession, options, profile.value, declarations);
    const plan = planInputs(options, source, profile, inputs);
    const f0 = inputs.f0?.value;
    const f5 = inputs.f5?.value;
    if (f0) assertF0(source, f0, plan);

    const explicitOwner = inputs.roleMap.value.roles.find(({ source }) => source === profile.value.databaseOwner);
    const captureSignature = { name: explicitOwner?.target ?? profile.value.databaseOwner, bootstrap: "restore_bootstrap" };
    let fenceProjection;
    if (options.phase === "pre-fence" || options.phase === "baseline" && source.declared) {
      fenceProjection = sourceProjection(source, profile.value, inputs, captureSignature, f0, true, null, options.targetProfile === "cloudsql");
    }
    if (options.phase === "pre-fence") {
      const { actual } = fenceProjection;
      const roles = source.authority.roles.map(({ name }) => name).filter((name) => actual.mapping.get(name)).sort();
      const effective = await capturedEffective(sourceSession, source, roles, fenceProjection.facts.translatedSchemas,
        options.targetProfile === "cloudsql", fenceProjection.facts.adminExtensions);
      await checkpoint?.("f0-snapshot", { session: sourceSession });
      const { globals } = await inspectGlobals(postgres, source.authority, actual.mapping, actual.predefined);
      await sourceSession.close(true);
      sourceSession = null;
      publishRestoreRecord(options.captureDir, "f0.json", {
        version: 1, source: source.identity, plan, definitionSha256: source.definitionSha256,
        databaseProperties: source.catalogue.database.properties, authority: { ...source.authority, effective }, globals,
      });
      log("restore/pre-fence complete");
      return;
    }
    if (inputs.delta) {
      const classifier = classify(source, profile.value, inputs, options, { admin: captureSignature.name, bootstrap: captureSignature.bootstrap });
      proveFenceDelta(f0.authority, source.authority, inputs.delta.value, source.identity.databaseName, classifier, profile.value);
    } else if (f0) {
      const { effective: _effective, ...before } = f0.authority;
      if (!equal(before, source.authority)) throw new RestoreFailure("authority", "F0 inventory");
    }
    if (options.phase === "baseline") {
      const stability = await collectStability(sourceSession, source);
      await sourceSession.close(true);
      sourceSession = null;
      publishRestoreRecord(options.captureDir, "f5.json", {
        version: 1, captureId: randomUUID(), f0Sha256: inputs.f0.sha256, deltaSha256: inputs.delta.sha256, stability,
      });
      log("restore/baseline complete");
      return;
    }
    const context = {
      schemas: source.schemas, databaseProperties: source.catalogue.database.properties, extensions: source.catalogue.extensions,
      targetProfile: options.targetProfile, collationVersionDelta: options.collationVersionDelta, declarations, preinstalledKeys: source.declared?.keys,
    };
    targetSession = postgres.session("target");
    await overrides.beforeTargetAdmission?.(targetSession);
    await startSnapshot(targetSession);
    const targetIdentity = await targetSession.identity(true);
    assertDistinctRestoreClusters(source.identity, targetIdentity);
    const verifying = options.phase === "verify";
    if (verifying && (!equal(inputs.restored.value.target, targetIdentity)
      || source.declared && !Array.isArray(inputs.restored.value.expected.extensionAddresses))) {
      throw new RestoreFailure("identity", "restored target or extension addresses");
    }
    const target = await inspectTarget(targetSession, context, { empty: !verifying });
    const { actual, expected, receipts, facts, definitions } = sourceProjection(source, profile.value, inputs, target.signature, f0, false, target.catalogue,
      options.targetProfile === "cloudsql");
    await checkSettingGuards(targetSession, facts);
    await compareDeclaredTarget(targetSession, source, target, actual,
      verifying ? { addresses: inputs.restored.value.expected.extensionAddresses, parity: true } : {});
    if (f5) checkF5(await collectStability(sourceSession, source), f5.stability);
    else await readData(sourceSession, source.catalogue.objects);

    if (verifying) {
      const restore = inputs.restored.value;
      assertVerifyExpectation(restore.expected, expected, target, definitions, profile.value, actual,
        context, mappedEffective(f0, actual, facts.translatedSchemas, facts.adminExtensions), f5.stability.data);
      await targetSession.close(true);
      // Inspection may require temporary SET or FORCE changes. This connection
      // is independently identified and its transaction is always rolled back.
      targetSession = postgres.session("target", { readOnly: false });
      await overrides.beforeTargetAdmission?.(targetSession);
      await startSnapshot(targetSession, false);
      const identity = await targetSession.identity(false);
      assertDistinctRestoreClusters(source.identity, identity);
      if (!equal(identity, targetIdentity)) throw new RestoreFailure("identity", "target inspection session");
      const verify = await inspectTarget(targetSession, context, { empty: false });
      await compareDeclaredTarget(targetSession, source, verify, actual, { addresses: restore.expected.extensionAddresses, parity: true });
      await verifyTarget(targetSession, verify, restore.expected, overrides);
      await targetSession.command("ROLLBACK;", "parity");
      await targetSession.close(true);
      targetSession = null;
      await checkFresh(postgres, options, profile.value, declarations, source, f5.stability);
      log("restore/verify complete");
      return;
    }

    const globals = f0 ? f0.globals : (await inspectGlobals(postgres, source.authority, actual.mapping, actual.predefined)).globals;
    const ordered = orderedMemberships(globals, f0?.authority.memberships ?? source.authority.memberships);
    const targetAdmission = targetPlan(target, expected, ordered, profile.value, actual, context, definitions);
    await checkpoint?.("target-plan", { plan: targetAdmission });
    const effective = f0 && mappedEffective(f0, actual, facts.translatedSchemas, facts.adminExtensions);
    runDirectory = storagePath(options.captureDir);
    if (f5) {
      await checkpoint?.("before-transport", {});
      await checkFresh(postgres, options, profile.value, declarations, source, f5.stability);
    }
    const stream = await admitTransport(postgres, sourceSession, source, profile.value, actual, runDirectory,
      { signature: target.signature, plan, translatedSchemas: facts.translatedSchemas }, options.phase, checkpoint);
    await sourceSession.close(true);
    sourceSession = null;
    await checkpoint?.("archive-closed", {});
    if (f5) await checkFresh(postgres, options, profile.value, declarations, source, f5.stability);
    if (options.phase === "preflight") {
      await targetSession.close(true);
      targetSession = null;
      for (const receipt of receipts) log(receipt);
      log("restore/preflight " + JSON.stringify({
        schemas: source.schemas,
        extensions: plan.extensions,
        roles: sortRows([...actual.mapping].map(([source, target]) => ({
          source, target, disposition: target === null ? "exclude" : source === target ? "preserve" : "map",
        }))),
      }));
      return;
    }

    if (source.declared) {
      await targetSession.command("ROLLBACK;", "target");
    } else {
      await targetSession.close(true);
      targetSession = postgres.session("target", { readOnly: false });
      await overrides.beforeTargetAdmission?.(targetSession);
    }
    // Choose the final snapshot under the session lock. A waiting attempt
    // must recheck the footprint after the preceding attempt commits.
    const writeIdentity = await targetSession.identity(Boolean(source.declared));
    assertDistinctRestoreClusters(source.identity, writeIdentity);
    if (!equal(writeIdentity, targetIdentity)) throw new RestoreFailure("identity", "target write session");
    await targetSession.command("SELECT pg_catalog.pg_advisory_lock(715638217576202017);", "target");
    // The source can change while this attempt waits for the lock.
    await checkFresh(postgres, options, profile.value, declarations, source, f5.stability);
    const recheck = async () => {
      const observed = await inspectTarget(targetSession, context);
      await compareDeclaredTarget(targetSession, source, observed, actual, { addresses: target.declared?.addresses });
      if (!equal(observed.signature, target.signature) || !equal(observed.settings, target.settings)
        || !equal(evidence(observed.catalogue), evidence(target.catalogue))) {
        throw new RestoreFailure("target", "admission changed");
      }
      return observed;
    };
    if (source.declared) {
      await startSnapshot(targetSession);
      await recheck();
      await targetSession.command("ROLLBACK;", "target");
    }
    await startSnapshot(targetSession, false);
    const transactionIdentity = await targetSession.identity(false);
    assertDistinctRestoreClusters(source.identity, transactionIdentity);
    if (!equal(transactionIdentity, targetIdentity)) throw new RestoreFailure("identity", "target transaction");
    const freshTarget = await recheck();
    crossedWrites = true;
    await applyTarget(targetSession, targetAdmission, stream(), overrides);
    const finalExpectation = {
      ...expectedTarget(targetAdmission, semanticDefinitions(definitions.filter(({ key }) => !source.declared?.keys.has(canonical(key)))),
        f5.stability, effective),
      extensionDeclarationsSha256: inputs.declarations.sha256,
      ...(freshTarget.declared ? { extensionAddresses: freshTarget.declared.addresses } : {}),
    };
    await checkpoint?.("before-parity", { session: targetSession });
    const restoredTarget = await inspectTarget(targetSession, context, { empty: false });
    await compareDeclaredTarget(targetSession, source, restoredTarget, actual, { addresses: finalExpectation.extensionAddresses, parity: true });
    await verifyTarget(targetSession, restoredTarget, finalExpectation, overrides);
    await checkpoint?.("before-commit", { session: targetSession });
    await checkFresh(postgres, options, profile.value, declarations, source, f5.stability);
    await targetSession.command("COMMIT;", "commit");
    await targetSession.close(true);
    targetSession = null;
    publishRestoreRecord(options.captureDir, "restored.json", { version: 1, f5Sha256: inputs.f5.sha256, target: targetIdentity, expected: finalExpectation });
    log("restore/apply complete");
    for (const receipt of [...receipts, ...extensionPairReceipts(declarations)]) log(receipt);
  } catch (error) {
    if (crossedWrites) log("restore/target sealed. Discard this restore attempt.");
    if (error instanceof RestoreFailure || error instanceof RestoreInputError) throw error;
    throw new RestoreFailure("filesystem", "restore");
  } finally {
    if (sourceSession) await sourceSession.close();
    if (targetSession) await targetSession.close();
    if (runDirectory) rmSync(runDirectory, { recursive: true, force: true });
  }
}
