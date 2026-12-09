import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { buildSelectionFlags } from "./public-ci-managed-services.mjs";
import {
  assertDistinctRestoreClusters, parseRestoreArgs, publishRestoreRecord, readDocument, readRestoreInputs, RestoreInputError,
} from "./managed-restore-input.mjs";
import { RestoreFailure, RestorePostgres } from "./managed-restore-pg.mjs";
import {
  authorityDigest, inspectGlobals, inspectProfile, inspectRoutineBodies, orderedMemberships, projectAuthority,
  projectRoles, proveFenceDelta, selectSchemas, triggerSignature,
} from "./managed-restore-authority.mjs";
import {
  collectCatalogue, effectivePrivileges, equal, evidence, inspectSelection, readCounters, readData, SERIALIZATION_GUCS, sortRows,
} from "./managed-restore-catalog.mjs";
import { archiveGrammar, archiveToc, inspectArchiveAcl, readArchive } from "./managed-restore-stream.mjs";
import { applyTarget, assertVerifyExpectation, expectedTarget, inspectTarget, targetPlan, verifyTarget } from "./managed-restore-target.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOSTED_PROFILE = "config/managed-restore/hosted-supabase-v1.json";
const profileShape = (value) => value?.version === 1 && value.pgMajor === 17
  && typeof value.databaseOwner === "string" && typeof value.bootstrapRole === "string"
  && [value.roles, value.providerGrantors, value.providerMemberships, value.excludedExtensions, value.excludedSchemas,
    value.eventTriggers, value.optionalSchemas, value.bypassTranslations, value.pgTrgmVersions, value.routineExceptions].every(Array.isArray)
  && value.eventTriggers.every((entry) => triggerSignature(entry) === entry.definitionSha256 && /^[a-f0-9]{64}$/u.test(entry.routineSha256));

function readProfile(path) {
  return readDocument(path, profileShape, "document", "source profile");
}

async function startSnapshot(session, readOnly = true) {
  await session.command("BEGIN ISOLATION LEVEL REPEATABLE READ " + (readOnly ? "READ ONLY" : "READ WRITE") + ";\n" + SERIALIZATION_GUCS, "catalogue");
}

async function sourceSelection(session, options, profile) {
  const namespaces = await session.rows("SELECT pg_catalog.to_json(nspname)::text FROM pg_catalog.pg_namespace;");
  const extensions = await session.rows("SELECT pg_catalog.to_json(extname)::text FROM pg_catalog.pg_extension;");
  const trgmSchema = extensions.includes("pg_trgm") ? await session.value(`SELECT pg_catalog.to_json(n.nspname)::text
    FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm';`) : null;
  return {
    namespaces, schemas: selectSchemas(namespaces, options.schemas, profile, trgmSchema ? [{ name: "pg_trgm", schema: trgmSchema }] : []),
  };
}

async function captureSource(session, options, profile) {
  const identity = await session.identity(true);
  const { schemas, namespaces } = await sourceSelection(session, options, profile);
  const catalogue = await collectCatalogue(session, schemas);
  inspectProfile(catalogue, profile);
  await inspectSelection(session, schemas, profile.excludedExtensions.map(({ name }) => name));
  const { authority, definitionSha256 } = evidence(catalogue);
  return { identity, schemas, namespaces, catalogue, authority, definitionSha256 };
}

function planInputs(options, source, profile, roleMap) {
  return {
    pgMajor: 17, schemas: source.schemas, requestedSchemas: options.schemas, adopterRoles: options.adopterRoles,
    targetProfile: options.targetProfile, sourceProfile: options.sourceProfile, sourceProfileSha256: profile.sha256,
    roleMapSha256: roleMap.sha256,
  };
}

function assertF0(source, f0, plan) {
  if (!equal(f0.source, source.identity) || !equal(f0.plan, plan)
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

async function checkFresh(postgres, options, profile, previous, f5) {
  const session = postgres.session("source");
  try {
    await startSnapshot(session);
    const fresh = await captureSource(session, options, profile);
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
  const extensions = new Map(source.catalogue.extensions.filter(({ name }) => name === "pg_trgm").map((entry) => [entry.name, entry]));
  const snapshot = await sourceSession.value("SELECT pg_catalog.to_json(pg_catalog.pg_export_snapshot())::text;");
  if (typeof snapshot !== "string" || !/^[0-9A-Fa-f-]+$/u.test(snapshot)) throw new RestoreFailure("catalogue", "snapshot");
  await hook?.("source-snapshot", { session: sourceSession });
  await postgres.spool("pg_dump", [
    "-w", "--format=custom", "--no-publications", "--no-subscriptions", "--encoding=UTF8", "--snapshot=" + snapshot,
    ...(!data ? ["--schema-only"] : []),
    ...buildSelectionFlags({ schemas: source.schemas, includePgTrgm: extensions.has("pg_trgm") }),
  ], "source", archive);
  await postgres.spool("pg_restore", ["--list", archive], null, toc);
  await hook?.("archive-toc", { toc });
  const inventory = archiveToc(readFileSync(toc, "utf8"), projector.roleNames, profile, source.catalogue.objects);
  if (inventory.acls.length) {
    writePrivate(aclList, inventory.acls.join("\n") + "\n");
    await postgres.spool("pg_restore", ["--exit-on-error", "-L", aclList, "-f", "-", archive], null, aclSql);
    inspectArchiveAcl(readFileSync(aclSql, "utf8"), projector.roleNames);
  }
  writePrivate(selected, inventory.keep.join("\n") + "\n");
  await postgres.spool("pg_restore", ["--exit-on-error", "--no-publications", "--no-subscriptions", "-L", selected, "-f", "-", archive], null, spool);
  await hook?.("archive-rendered", { spool });
  const grammar = () => archiveGrammar({
    objects: source.catalogue.objects, defaults: source.catalogue.defaults, extensions, projectRole: (name) => projector.mapping.get(name),
    data, targetProfile: target.plan.targetProfile,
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

function sourceProjection(source, profile, inputs, signature, f0) {
  const before = f0?.authority ?? source.authority;
  // Classify the live F5 inventory as well. F0 cannot authorize an unknown
  // principal merely because the fence later removes or excludes its edge.
  const actual = projectRoles(source.authority.roles, profile, inputs.roleMap.value, {
    admin: signature.name, bootstrap: signature.bootstrap,
  });
  inspectRoutineBodies(source.catalogue.objects, actual, profile, source.namespaces);
  const expected = projectAuthority(before, actual, profile);
  return { actual, expected };
}

function mappedEffective(f0, projector) {
  const { roles, digest } = f0.authority.effective ?? {};
  if (!Array.isArray(roles) || typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw new RestoreFailure("authority", "F0 effective privileges");
  }
  return { roles: roles.map((name) => projector.role(name)), digest };
}

export async function runFencedRestore(argv, overrides = {}) {
  const options = parseRestoreArgs(argv);
  const inputs = readRestoreInputs(options);
  const profile = readProfile(overrides.profilePath ?? join(ROOT, HOSTED_PROFILE));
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
    const source = await captureSource(sourceSession, options, profile.value);
    const plan = planInputs(options, source, profile, inputs.roleMap);
    const f0 = inputs.f0?.value;
    const f5 = inputs.f5?.value;
    if (f0) assertF0(source, f0, plan);

    const explicitOwner = inputs.roleMap.value.roles.find(({ source }) => source === profile.value.databaseOwner);
    const captureSignature = { name: explicitOwner?.target ?? profile.value.databaseOwner, bootstrap: "restore_bootstrap" };
    if (options.phase === "pre-fence") {
      const { actual } = sourceProjection(source, profile.value, inputs, captureSignature);
      const roles = source.authority.roles.map(({ name }) => name).filter((name) => actual.mapping.get(name)).sort();
      const effective = { roles, digest: await effectivePrivileges(sourceSession, source.catalogue.objects, roles) };
      await checkpoint?.("f0-snapshot", { session: sourceSession });
      const { globals } = await inspectGlobals(postgres, source.authority, actual.mapping);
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
      const classifier = projectRoles(source.authority.roles, profile.value, inputs.roleMap.value, {
        admin: captureSignature.name, bootstrap: captureSignature.bootstrap,
      });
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
      targetProfile: options.targetProfile, collationVersionDelta: options.collationVersionDelta,
    };
    targetSession = postgres.session("target");
    await overrides.beforeTargetAdmission?.(targetSession);
    await startSnapshot(targetSession);
    const targetIdentity = await targetSession.identity(true);
    assertDistinctRestoreClusters(source.identity, targetIdentity);
    const verifying = options.phase === "verify";
    const target = await inspectTarget(targetSession, context, { empty: !verifying });
    const { actual, expected } = sourceProjection(source, profile.value, inputs, target.signature, f0);
    if (f5) checkF5(await collectStability(sourceSession, source), f5.stability);
    else await readData(sourceSession, source.catalogue.objects);

    if (verifying) {
      const restore = inputs.restored.value;
      if (!equal(restore.target, targetIdentity)) throw new RestoreFailure("identity", "restored target");
      assertVerifyExpectation(restore.expected, expected, target, source.catalogue.objects, profile.value, actual,
        context, mappedEffective(f0, actual), f5.stability.data);
      await targetSession.close(true);
      // Inspection may require temporary SET or FORCE changes. This connection
      // is independently identified and its transaction is always rolled back.
      targetSession = postgres.session("target", { readOnly: false });
      await overrides.beforeTargetAdmission?.(targetSession);
      await startSnapshot(targetSession, false);
      const identity = await targetSession.identity(false);
      assertDistinctRestoreClusters(source.identity, identity);
      if (!equal(identity, targetIdentity)) throw new RestoreFailure("identity", "target inspection session");
      await verifyTarget(targetSession, await inspectTarget(targetSession, context, { empty: false }), restore.expected, overrides);
      await targetSession.command("ROLLBACK;", "parity");
      await targetSession.close(true);
      targetSession = null;
      await checkFresh(postgres, options, profile.value, source, f5.stability);
      log("restore/verify complete");
      return;
    }

    const globals = f0 ? f0.globals : (await inspectGlobals(postgres, source.authority, actual.mapping)).globals;
    const ordered = orderedMemberships(globals, f0?.authority.memberships ?? source.authority.memberships);
    const targetAdmission = targetPlan(target, expected, ordered, profile.value, actual, context, source.catalogue.objects);
    const effective = f0 && mappedEffective(f0, actual);
    runDirectory = storagePath(options.captureDir);
    if (f5) {
      await checkpoint?.("before-transport", {});
      await checkFresh(postgres, options, profile.value, source, f5.stability);
    }
    const stream = await admitTransport(postgres, sourceSession, source, profile.value, actual, runDirectory, { signature: target.signature, plan }, options.phase, checkpoint);
    await sourceSession.close(true);
    sourceSession = null;
    await checkpoint?.("archive-closed", {});
    if (f5) await checkFresh(postgres, options, profile.value, source, f5.stability);
    await targetSession.close(true);
    targetSession = null;
    if (options.phase === "preflight") {
      log("restore/preflight " + JSON.stringify({
        schemas: source.schemas,
        roles: sortRows([...actual.mapping].map(([source, target]) => ({
          source, target, disposition: target === null ? "exclude" : source === target ? "preserve" : "map",
        }))),
      }));
      return;
    }

    targetSession = postgres.session("target", { readOnly: false });
    await overrides.beforeTargetAdmission?.(targetSession);
    // Acquire the session lock before choosing the snapshot. A concurrent
    // attempt cannot reuse an old empty snapshot after its predecessor commits.
    const writeIdentity = await targetSession.identity(false);
    assertDistinctRestoreClusters(source.identity, writeIdentity);
    if (!equal(writeIdentity, targetIdentity)) throw new RestoreFailure("identity", "target write session");
    await targetSession.command("SELECT pg_catalog.pg_advisory_lock(715638217576202017);", "target");
    await startSnapshot(targetSession, false);
    const transactionIdentity = await targetSession.identity(false);
    assertDistinctRestoreClusters(source.identity, transactionIdentity);
    if (!equal(transactionIdentity, targetIdentity)) throw new RestoreFailure("identity", "target transaction");
    const freshTarget = await inspectTarget(targetSession, context);
    if (!equal(freshTarget.signature, target.signature) || !equal(freshTarget.settings, target.settings) || !equal(evidence(freshTarget.catalogue), evidence(target.catalogue))) {
      throw new RestoreFailure("target", "admission changed");
    }
    crossedWrites = true;
    await applyTarget(targetSession, targetAdmission, stream(), overrides);
    const finalExpectation = expectedTarget(targetAdmission, semanticDefinitions(source.catalogue.objects), f5.stability, effective);
    await checkpoint?.("before-parity", { session: targetSession });
    await verifyTarget(targetSession, await inspectTarget(targetSession, context, { empty: false }), finalExpectation, overrides);
    await checkpoint?.("before-commit", { session: targetSession });
    await checkFresh(postgres, options, profile.value, source, f5.stability);
    await targetSession.command("COMMIT;", "commit");
    await targetSession.close(true);
    targetSession = null;
    publishRestoreRecord(options.captureDir, "restored.json", { version: 1, f5Sha256: inputs.f5.sha256, target: targetIdentity, expected: finalExpectation });
    log("restore/apply complete");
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
