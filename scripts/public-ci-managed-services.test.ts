import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { credentialsScoped, fingerprint } from "./fixtures/managed-restore/clients.mjs";
import { archiveEnvironment, assertDistinctRestoreClusters, extensionDeclarationShape, parseRestoreArgs, readRestoreInputs, restoreConnectionEnvironment, roleMapShape, sha256Bytes } from "./managed-restore-input.mjs";
import { RestorePostgres } from "./managed-restore-pg.mjs";
import { bindDeclaredOwners, checkDeclarationExclusions, mappedEffective, profileShape } from "./managed-restore.mjs";
import { aclDefault, checkExtensionInventory, checkExtensionRoot, checkSettings, effectiveObjects, effectivePrivileges, extensionPairReceipts, inspectComment } from "./managed-restore-catalog.mjs";
import { archiveGrammar, archiveToc, frameArchive, inspectArchiveAcl, readSettingTokens, sqlTokens } from "./managed-restore-stream.mjs";
import {
  admitSettings, inspectProfile, inspectRoutineBodies, projectAuthority, projectRoles, proveFenceDelta, providerOwnerSchemas, providerSideKeys,
  restoreBypassPolicies, roleGrantSql, roleRevokeSql, selectSchemas, settingPrefixDenylist, settingReaders, triggerSignature,
} from "./managed-restore-authority.mjs";
import { applyTarget, checkRoleBinding, checkSettingGuards, checkTranslatedCells, compareDeclaredTarget, inspectTarget, providerRecorded, targetPlan, withPredefined } from "./managed-restore-target.mjs";
import {
  ADMIN_ROLE_ATTRIBUTES_CHECK_SQL,
  ALLOWED_DATABASE_URL_PARAMS,
  ALLOWED_PROVIDER_PROFILES,
  ALLOWED_SSLMODES,
  BOOTSTRAP_MANAGED_ROLES,
  CLOUDSQL_ENVELOPE_ADAPTATION,
  DATABASE_NAME_PATTERN,
  DATABASE_URL_PARAM_TO_PG_ENV,
  EMPTY_DATABASE_CATALOGUES,
  EMPTY_DATABASE_CHECK_SQL,
  EXISTING_MANAGED_ROLES_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUIDE_PAGE_RELATIVE_PATH,
  MANAGED_CLUSTER_ROLES,
  MANAGED_SERVICES_LEGS,
  SQL_BLOCK_NAMES,
  adaptChannelPurchasedSourceForCloudSql,
  applyProviderProfileToMigrations,
  assertAuthGrantResponse,
  assertNoVolumeMounts,
  assertSuppliedAdminRole,
  buildPostgresUri,
  buildPsqlArgs,
  extractBootstrapRoles,
  extractSqlBlocks,
  formatSuppliedSubprocessFailure,
  isLoopbackHost,
  main,
  parseCliArgs,
  parseDatabaseUrl,
  parseManagedServicesLegs,
  readGuideSqlBlocks,
  readManagedMigrationChain,
  redactSensitiveText,
  BASE_SELECTED_SCHEMAS, DEFAULT_GUARDED_WRITER_ROLE, assertMatchingDataDigests, assertMatchingDatabaseProperties,
  assertMatchingExtensions, assertTargetExtensionVersionAvailable, buildClosedGlobalsAllowlist, buildClosedSchemaAllowlist,
  buildCreateDatabaseSql, buildDatabaseAclSyncSql, buildEnvelopeRoleGrantsSql, buildExpectedBypassRoleSet,
  buildManagedRoleSet, buildManagedRolesSql, buildOpenlupAdminAllowlistStatements, buildPreCreateSchemaSql,
  buildRestoreEnvelopeRevokesSql, buildSelectionFlags, buildStreamedRestoreArgs, buildTemporarySchemaCreateGrantSql,
  buildTemporarySchemaCreatePlanSql, captureDataDigests, diffNormalizedStatements, extractAclRoles, extractAclTocLines,
  extractDbSettingsAndAclsFromDump, extractRoleSafetyBlock, filterGlobalsStatements, filterRestoreToc, normalizeGlobalsDump, normalizeSchemaDump,
  quoteIdent, removeSchemaEntriesByDumpId, splitSqlStatements,
  AUTH_LEDGER_SQL, AUTH_LEGACY_PRE_SQUASH_IDS, SESSION_GUARD_REFUSAL, assertAuthLedgerCompatibility, isGuardedSession, sessionGuardSql, assertAuthReplayInventory, diffAuthLedger, parseAuthLedger, validateAuthInventory,
  DB_PROPERTIES_SQL, assertDatabaseObservation, assertDatabaseObservationUnchanged, parseCollationVersionDelta, parseOperatorCheckArgs, runOperatorCheck,
} from "./public-ci-managed-services.mjs";

const NL = String.fromCharCode(10);
const FENCE = "```";
const LEDGER_CONNECTION = { database: "appdb", user: "postgres", serverAddr: "10.0.0.5/32", serverPort: 5432 };
const AUTH_LEDGER_FIXTURE = `${JSON.stringify({ rows: [{ version: "1", digest: "0".repeat(32) }], otherSessions: 0, connection: LEDGER_CONNECTION })}\n`;
// Operator checks take an injected environment and passfile stat; tests never read the real process environment.
const OPERATOR_ENV = { PGPASSFILE: "/fixture/restore.pgpass", PGPASSWORD: "inherited-override", PGSERVICEFILE: "/fixture/other.conf", HOME: "/fixture" };
const passfileStat = (mode = 0o100600, file = true) => () => ({ isFile: () => file, mode });
const GUARD_LINE = JSON.stringify({ defaultReadOnly: "on", readOnly: "on", rowSecurity: "off" });
const OPERATOR_DEPS = { env: OPERATOR_ENV, statFile: passfileStat() };
const testPinWithInventory = (name: string) => ({ name, tag: "v1.0.0", digest: "sha256:test", ...(name === "managed-services-auth" ? { migrationVersions: ["1"] } : {}) });
const runnerSource = readFileSync("scripts/public-ci-managed-services.mjs", "utf8");
const guideMarkdown = readFileSync(GUIDE_PAGE_RELATIVE_PATH, "utf8");
const ciChecksMarkdown = readFileSync("docs/platform/contributing/ci-checks.md", "utf8");
const emptyRoot = { extname: "empty_probe", schema: "public", extversion: "2.1", targetOwner: "fixture_owner", members: [] };
const pairRoot = { ...emptyRoot, versionPair: { targetExtversion: "2.0", ownerDecisionRef: "OD-fixture-1" } };
const declaration = (...roots: unknown[]) => ({ version: 1, targetProvidedExtensions: roots });

describe("target-provided extension declarations", () => {
  it("checks the target-provided version-pair contract", () => {
    const source = { name: "empty_probe", schema: "public", version: "2.1", oid: 18000 };
    const older = { ...source, version: "2.0" };
    expect(extensionDeclarationShape(declaration(pairRoot))).toBe(true);
    expect(() => checkExtensionRoot(emptyRoot, source, "target", "extension 1")).not.toThrow();
    expect(() => checkExtensionRoot(pairRoot, source, "source", "extension 1")).not.toThrow();
    expect(() => checkExtensionRoot(pairRoot, older, "target", "extension 1")).not.toThrow();
    for (const [actual, side, field] of [
      [{ ...source, version: "2.2" }, "source", "version"], [{ ...older, version: "1.9" }, "target", "version"],
      [older, "source", "version"], [source, "target", "version"], [{ ...source, name: "another" }, "source", "root"],
      [{ ...source, schema: "other" }, "source", "schema"], [{ ...older, config: true }, "target", "configuration relations"],
    ] as const) {
      expect(() => checkExtensionRoot(pairRoot, actual, side, "extension 1")).toThrow(side + " extension 1 " + field);
    }
    const otherRoot = { ...emptyRoot, extname: "second_probe" };
    expect(extensionDeclarationShape(declaration(pairRoot, otherRoot))).toBe(true);
    expect(() => checkExtensionRoot(otherRoot, { ...older, name: "second_probe" }, "target", "extension 2")).toThrow("extension 2 version");
    for (const invalid of [
      declaration({ ...pairRoot, versionPair: { targetExtversion: "2.0" } }),
      declaration({ ...pairRoot, versionPair: { ...pairRoot.versionPair, targetExtversion: "2.1" } }),
      declaration({ ...pairRoot, versionPair: { ...pairRoot.versionPair, ownerDecisionRef: "OD with spaces" } }),
      declaration({ ...pairRoot, unexpected: true }), declaration(pairRoot, emptyRoot),
      declaration(pairRoot, { ...pairRoot, extname: "another" }),
      { ...declaration(emptyRoot), namespaces: [{ schema: "unused", targetOwner: "fixture_owner" }] },
    ]) expect(extensionDeclarationShape(invalid)).toBe(false);
  });

  it("refuses target-provided reserved pg_trgm with or without a pair", () => {
    for (const root of [emptyRoot, pairRoot]) {
      expect(extensionDeclarationShape(declaration({ ...root, extname: "pg_trgm" }))).toBe(false);
    }
    expect(buildSelectionFlags({ schemas: ["public", "extensions"] })).toEqual(['--schema="public"', '--schema="extensions"', "--extension=pg_trgm"]);
  });

  it("checks target-provided TOC selection by verified addresses and scans roles before dropping entries", () => {
    const root = "11; 3079 18000 EXTENSION - empty_probe ";
    const schema = "12; 2615 18001 SCHEMA - probe_schema fixture_owner";
    const sameName = "13; 1255 18002 FUNCTION public empty_probe() fixture_owner";
    const metadata = ["14; 0 0 COMMENT - EXTENSION empty_probe ", "15; 0 0 COMMENT - SCHEMA probe_schema fixture_owner",
      "16; 0 0 ACL - SCHEMA probe_schema fixture_owner"];
    const admitted = { entries: [
      { address: [3079, 18000, 0], kind: "root", ref: "extension 1", name: "empty_probe" },
      { address: [2615, 18001, 0], kind: "namespace", ref: "namespace 1", name: "probe_schema", owner: "fixture_owner" },
      { address: [1255, 18003, 0], kind: "member", ref: "extension 1 member 1" },
      { address: [1259, 18004, 0], kind: "member", ref: "extension 1 member 2" },
    ] };
    const filter = (...lines: string[]) => archiveToc(lines.join("\n"), new Set(["fixture_owner"]), { excludedExtensions: [] }, [], admitted);
    expect(filter(root, schema, sameName, ...metadata)).toEqual({ keep: [sameName, ...metadata] });
    expect(() => filter(root, schema.replace("fixture_owner", "unlisted"), ...metadata)).toThrow("archive inventory");
    expect(() => filter(root.replace("empty_probe", "other_probe"), schema)).toThrow("unexpected entry");
    expect(() => filter(root, schema, "21; 1255 18003 FUNCTION public member() fixture_owner")).toThrow("unexpected entry");
    expect(() => filter(root, schema, "22; 0 18004 TABLE DATA public member fixture_owner")).toThrow("configuration data");
    expect(() => filter(root)).toThrow("missing creation entry");
    expect(() => filter(root, schema, root.replace("11;", "21;"))).toThrow("unexpected entry");
    expect(() => inspectArchiveAcl("GRANT USAGE ON SCHEMA probe_schema TO unlisted;", new Set(["fixture_owner"]))).toThrow("archive ACL");
  });

  it("skips archive comment and member ACL entries of a host-owned declared root instead of replaying them (R1B-1)", () => {
    const comment = "cryptographic functions";
    const pgcrypto = { name: "pgcrypto", schema: "extensions", owner: "host_admin", comment };
    const digest = { key: ["routine", "extensions", "digest", "text, text"], owner: "host_admin",
      definition: { kind: "f", arguments: "text, text", identityArguments: "text, text" },
      acl: [{ grantor: "host_admin", grantee: "reader", privilege: "EXECUTE", grantOption: false }], initialAcl: [] };
    const statement = (sql: string, owner = "host_admin", declared = ["pgcrypto"]) => archiveGrammar({
      objects: [{ ...digest, owner, acl: digest.acl.map((row) => ({ ...row, grantor: owner })) }],
      // As in admitTransport, the map holds only pg_trgm and declared roots.
      extensions: new Map(declared.map((name) => [name, { ...pgcrypto, name, owner }])),
      projectRole: (name: string) => new Map([["before_owner", "after_owner"], ["reader", "reader"]]).get(name),
      targetProfile: "stock", stripGrantor: () => false, data: false,
      preinstalledKeys: new Set([JSON.stringify(digest.key)]), declaredNames: new Set(declared), admin: "after_owner",
    }).statement(sql, "statement 1");
    const rootComment = "COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';";
    const memberGrant = "GRANT EXECUTE ON FUNCTION extensions.digest(text, text) TO reader;";
    expect(statement(rootComment).sql).toBe("");
    expect(statement(memberGrant).sql).toBe("");
    // An administrator-owned root keeps replaying its comment and member ACLs.
    expect(statement(rootComment, "before_owner").sql).toBe(rootComment);
    expect(statement(memberGrant, "before_owner").sql).toBe(memberGrant);
    for (const sql of [
      "COMMENT ON EXTENSION other IS 'cryptographic functions';",
      "COMMENT ON EXTENSION pgcrypto IS 'altered';",
      "SECURITY LABEL FOR fixture ON EXTENSION pgcrypto IS 'label';",
      "GRANT EXECUTE ON FUNCTION extensions.digest(text, text) TO unlisted;",
    ]) expect(() => statement(sql)).toThrow(/^restore\/stream \(statement 1 /u);
    expect(() => statement(rootComment, "host_admin", [])).toThrow(/^restore\/stream \(statement 1 /u);
  });

  it("refuses a host-owned declared root whose target comment differs before writes (R1B-1)", async () => {
    const root = { address: [3079, 18000, 0], kind: "root", name: "pgcrypto", ref: "extension 1", owner: "host_admin", targetOwner: "target_host", shape: "s" };
    const side = (comment: string | null, owner = "fixture_owner") => ({
      declared: { entries: [root], keys: new Map(), addresses: [root.address] },
      catalogue: { database: { owner: "after_owner" }, objects: [], extensions: [{ name: "pgcrypto", owner, comment }] },
    });
    const session = { value: async () => true, rows: async () => [] };
    const projector = { role: () => "after_owner", mapping: new Map(), extensionRole: (name: string) => name };
    const target = (comment: string | null) => ({ ...side(comment, "target_host"), signature: { name: "after_owner", bootstrap: "target_host" } });
    await expect(compareDeclaredTarget(session, side("cryptographic functions"), target("cryptographic functions"), projector)).resolves.toBeUndefined();
    for (const comment of [null, "altered"]) {
      await expect(compareDeclaredTarget(session, side("cryptographic functions"), target(comment), projector))
        .rejects.toThrow("target extension 1 comment");
    }
  });

  it("validates the optional extension host roles as role-name strings (R1A-1)", () => {
    const profile = JSON.parse(readFileSync("config/managed-restore/hosted-supabase-v1.json", "utf8"));
    expect(profileShape(profile)).toBe(true);
    expect(profileShape({ ...profile, extensionHostRoles: ["supabase_admin"] })).toBe(true);
    for (const extensionHostRoles of ["supabase_admin", [1], [""], ["x".repeat(64)], [["supabase_admin"]], { 0: "supabase_admin" }, null]) {
      expect(profileShape({ ...profile, extensionHostRoles })).toBe(false);
    }
  });

  const member = { type: "function", identity: "public.probe()", schema: "public", targetOwner: "fixture_owner", definitionSha256: sha256Bytes("original") };
  const memberRow = { ...member, classid: 1255, oid: 18001, subid: 0, dependsOn: null, returnsEventTrigger: true };
  const memberObject = (sql: string) => new Map([[JSON.stringify([1255, 18001, 0]), { owner: "fixture_owner", definition: { sql } }]]);

  it("distinguishes null tags from empty tags and refuses unverified companion dependencies or view defaults", () => {
    const trigger = { type: "event trigger", identity: "probe_trigger", schema: null, name: "probe_trigger", targetOwner: "fixture_owner",
      event: "ddl_command_end", enabled: "O", tags: null, handler: member.identity };
    const row = { ...trigger, classid: 3466, oid: 18002, subid: 0,
      trigger: { ...trigger, handlerOid: memberRow.oid, owner: trigger.targetOwner, tags: [] } };
    expect(() => checkExtensionInventory({ ...emptyRoot, members: [member, trigger] }, [memberRow, row], memberObject("original"), "target", "extension 1"))
      .toThrow("member 2 tags");
    const view = { type: "view", identity: "public.probe_view", schema: "public", targetOwner: member.targetOwner, definitionSha256: "a".repeat(64) };
    const rule = { type: "rule", identity: '"_RETURN" on public.probe_view', schema: null, dependencyType: "i", dependsOn: { type: "view", identity: view.identity } };
    const inspect = (unsupportedView: boolean, dependencyType: string) => checkExtensionInventory({ ...emptyRoot, members: [view], companions: [rule] },
      [{ ...view, classid: 1259, oid: 18003, subid: 0, unsupportedView }, { ...rule, classid: 2618, oid: 18004, subid: 0, dependencyType, generated: false }],
      new Map(), "target", "extension 1");
    expect(() => inspect(true, "i")).toThrow("attached view structure");
    const viewDef = [" SELECT 1 AS value;", [["value", "integer", -1, null]], []];
    const projection = new Map([["[1259,18003,0]", { owner: view.targetOwner, definition: {} }]]);
    const viewRoot = { ...emptyRoot, members: [{ ...view, definitionSha256: sha256Bytes(JSON.stringify(viewDef)) }], companions: [rule] };
    const viewRow = { ...view, classid: 1259, oid: 18003, subid: 0, viewDefinition: viewDef };
    const ruleRow = { ...rule, classid: 2618, oid: 18004, subid: 0, generated: true, extensionMember: false };
    expect(() => checkExtensionInventory(viewRoot, [viewRow, { ...ruleRow, dependencyType: "a" }], projection, "target", "extension 1"))
      .toThrow("companion 1 dependency");
    expect(() => checkExtensionInventory(viewRoot, [viewRow, { ...ruleRow, extensionMember: true }], projection, "target", "extension 1"))
      .toThrow("companion 1 membership");
    expect(checkExtensionInventory(viewRoot, [viewRow, ruleRow], projection, "target", "extension 1")).toHaveLength(2);
  });

  it("admits native routines only from the pinned stock pgcrypto inventory", () => {
    const profile = { excludedSchemas: [], excludedExtensions: [], routineExceptions: [] };
    const projector = { mapping: new Map([["fixture_owner", "mapped_owner"]]) };
    const key = ["routine", "a3", "digest", "text, text"];
    // pg_get_functiondef bytes of stock pgcrypto 1.3 digest(text, text) on PostgreSQL 17.
    const sql = "CREATE OR REPLACE FUNCTION a3.digest(text, text)\n RETURNS bytea\n LANGUAGE c\n IMMUTABLE PARALLEL SAFE STRICT\n"
      + "AS '$libdir/pgcrypto', $function$pg_digest$function$\n";
    const definition = { kind: "f", language: "c", settings: null, body: "pg_digest", parsed: false, sql, arguments: "text, text" };
    const stock = { key, definition, extension: "pgcrypto" };
    const inspect = (object: object, { preinstalled = [key], version = "1.3" } = {}) => () => inspectRoutineBodies([object], projector, profile, [],
      new Set(preinstalled.map((entry) => JSON.stringify(entry))), [{ name: "pgcrypto", version }]);
    expect(inspect(stock)).not.toThrow();
    for (const schema of ["Mixed Case", "select", 'quo"te']) {
      const quoted = ["routine", schema, "digest", "text, text"];
      const rendered = '"' + schema.replaceAll('"', '""') + '"';
      expect(inspect({ ...stock, key: quoted, definition: { ...definition, sql: sql.replace("a3.", rendered + ".") } },
        { preinstalled: [quoted] })).not.toThrow();
      expect(inspect({ ...stock, key: quoted, definition: { ...definition, sql: sql.replace("a3.", "a3_other.") } },
        { preinstalled: [quoted] })).toThrow("restore/dependency (routine 1 ");
    }
    const unlisted = ["routine", "a3", "digest", "text, integer"];
    const withDefault = "text, text DEFAULT 'fixture_owner'::text";
    for (const refused of [
      inspect({ ...stock, extension: "another_probe" }), inspect(stock, { preinstalled: [] }), inspect(stock, { version: "1.2" }),
      inspect({ ...stock, key: unlisted }, { preinstalled: [unlisted] }),
      inspect({ ...stock, definition: { ...definition, sql: sql.replace("pg_digest", "pg_hmac") } }),
      inspect({ ...stock, definition: { ...definition, sql: sql.replace("$libdir/pgcrypto", "$libdir/other") } }),
      inspect({ ...stock, definition: { ...definition, arguments: withDefault, sql: sql.replace("(text, text)", "(" + withDefault + ")") } }),
      inspect({ ...stock, definition: { ...definition, sql: sql.replace("IMMUTABLE", "VOLATILE") } }),
    ]) expect(refused).toThrow("restore/dependency (routine 1 ");
  });

  it("keeps target-provided safe diagnostics and receipts free of raw child output and definitions", async () => {
    const marker = "A3_SYNTHETIC_DIAGNOSTIC_MARKER";
    expect(() => checkExtensionInventory({ ...pairRoot, members: [member] }, [memberRow], memberObject(marker), "target", "extension 1"))
      .toThrow(/^restore\/extension \(target extension 1 member 1 definition\)\./u);
    const postgres = new RestorePostgres({}, (_command, _args, options) =>
      spawn(process.execPath, ["-e", "console.log(process.argv[1]); console.error(process.argv[1]); process.exitCode = 7;", marker], options));
    await expect(postgres.localToolchain()).rejects.toThrow(/^restore\/client \(psql, exit 7\)\. Use the pinned PostgreSQL 17 tools and check the connection configuration\.$/u);
    const failed = new RestorePostgres({}, () => { throw new Error(marker); });
    await expect(failed.localToolchain()).rejects.toThrow(/^restore\/client \(psql, unavailable\)\. Use the pinned PostgreSQL 17 tools and check the connection configuration\.$/u);
    const receipts = extensionPairReceipts(declaration({ ...pairRoot, members: [{ ...member, definitionSha256: sha256Bytes(marker) }] }));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toContain("OD-fixture-1");
    expect(receipts[0]).not.toContain(marker);
  });
});

describe("public-ci-managed-services fenced restore input contracts", () => {
  const delta = { version: 1, memberships: [], databaseAcl: [] };
  const roleMap = { version: 1, roles: [] };

  function withCapture(run: (fixture: { dir: string; args: string[]; deltaArgs: string[]; write: (name: string, value: string) => string }) => void) {
    const root = mkdtempSync(join(tmpdir(), "managed-restore-inputs-"));
    const dir = mkdtempSync(join(root, "capture-"));
    const mapPath = join(root, "map.json");
    const deltaPath = join(root, "delta.json");
    const write = (name: string, value: string) => {
      writeFileSync(join(dir, name), value, { mode: 0o600 });
      return sha256Bytes(value);
    };
    writeFileSync(mapPath, JSON.stringify(roleMap));
    writeFileSync(deltaPath, JSON.stringify(delta));
    try {
      run({ dir, args: ["--restore", "--source-profile", "hosted-supabase-v1", "--capture-dir", dir, "--role-map", mapPath],
        deltaArgs: ["--temporary-source-grants", deltaPath], write });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }

  const source = { systemIdentifier: "18446744073709551615", databaseOid: 16384, databaseName: "fixture_source" };
  const f0 = { version: 1, source, plan: {}, definitionSha256: "a".repeat(64), databaseProperties: {}, authority: {}, globals: [] };
  const f5 = (f0Sha256: string) => ({ version: 1, captureId: "5cd0df9e-2508-4cb0-b4c1-8d511782254d", f0Sha256, deltaSha256: sha256Bytes(JSON.stringify(delta)), stability: {} });

  it("checks target extension declaration binding across all five phases", () => {
    withCapture(({ dir, args, deltaArgs, write }) => {
      const path = join(dir, "..", "extensions.json");
      const option = ["--target-extension-declarations", path];
      const bytes = JSON.stringify(declaration(emptyRoot));
      const digest = sha256Bytes(bytes);
      writeFileSync(path, bytes);
      const read = (...tail: string[]) => readRestoreInputs(parseRestoreArgs([...args, ...option, ...tail]));
      expect(read("--preflight-only").declarations.sha256).toBe(digest);
      expect(read("--pre-fence-capture").declarations.sha256).toBe(digest);
      expect(readRestoreInputs(parseRestoreArgs([...args, "--preflight-only"])).declarations.value.targetProvidedExtensions).toEqual([]);
      writeFileSync(path, JSON.stringify(declaration()));
      expect(read("--preflight-only").declarations.value.targetProvidedExtensions).toEqual([]);
      expect(() => parseRestoreArgs([...args, "--preflight-only", ...option, ...option])).toThrow("restore/input/arguments");
      expect(() => parseCliArgs(option)).toThrow();
      expect(() => parseCliArgs(["--database-url", "placeholder", ...option])).toThrow();
      for (const root of [emptyRoot, pairRoot]) {
        writeFileSync(path, JSON.stringify(declaration({ ...root, extname: "pg_trgm" })));
        expect(() => read("--preflight-only")).toThrow("document (target-extension-declarations)");
      }
      const profile = JSON.parse(readFileSync("config/managed-restore/hosted-supabase-v1.json", "utf8"));
      expect(() => checkDeclarationExclusions(profile, declaration({ ...emptyRoot, extname: profile.excludedExtensions[0].name })))
        .toThrow("profile exclusion");
      writeFileSync(path, bytes);
      const f0Hash = write("f0.json", JSON.stringify({ ...f0, plan: { extensionDeclarationsSha256: digest } }));
      expect(read("--capture-fence-baseline", ...deltaArgs).declarations.sha256).toBe(digest);
      writeFileSync(path, bytes + "\n");
      expect(() => read("--capture-fence-baseline", ...deltaArgs)).toThrow("lineage (target-extension-declarations)");
      expect(() => read("--preflight-only")).toThrow("lineage (target-extension-declarations)");
      writeFileSync(path, bytes);
      const f5Hash = write("f5.json", JSON.stringify(f5(f0Hash)));
      expect(read(...deltaArgs).declarations.sha256).toBe(digest);
      writeFileSync(path, bytes + "\n");
      expect(() => read("--preflight-only", ...deltaArgs)).toThrow("lineage (target-extension-declarations)");
      expect(() => read(...deltaArgs)).toThrow("lineage (target-extension-declarations)");
      writeFileSync(path, bytes);
      write("restored.json", JSON.stringify({ version: 1, f5Sha256: f5Hash, target: source,
        expected: { extensionDeclarationsSha256: digest, extensionAddresses: [[3079, 18000, 0]] } }));
      expect(read("--verify-only", ...deltaArgs).restored?.value.expected.extensionAddresses).toEqual([[3079, 18000, 0]]);
      writeFileSync(path, bytes + "\n");
      expect(() => read("--verify-only", ...deltaArgs)).toThrow("lineage (target-extension-declarations)");
    });
  });

  it("checks the A1-10 phase matrix before any connection fields are needed", () => {
    withCapture(({ args, deltaArgs, write }) => {
      const read = (...more: string[]) => readRestoreInputs(parseRestoreArgs([...args, ...more]));
      expect(read("--preflight-only").roleMap.value).toEqual(roleMap);
      expect(read("--pre-fence-capture").f0).toBeUndefined();
      expect(() => read()).toThrow("restore/input/arguments");
      expect(() => read("--pre-fence-capture", ...deltaArgs)).toThrow("restore/input/arguments");
      expect(() => read("--preflight-only", ...deltaArgs)).toThrow("restore/input/arguments");
      expect(() => read("--capture-fence-baseline", ...deltaArgs)).toThrow("restore/input/directory");

      const f0Hash = write("f0.json", JSON.stringify(f0));
      expect(read("--preflight-only").f0?.value.source).toEqual(source);
      expect(read("--capture-fence-baseline", ...deltaArgs).delta?.value).toEqual(delta);
      expect(() => read("--pre-fence-capture")).toThrow("restore/input/directory");
      expect(() => read(...deltaArgs)).toThrow("restore/input/directory");

      const f5Hash = write("f5.json", JSON.stringify(f5(f0Hash)));
      expect(read("--preflight-only", ...deltaArgs).f5?.sha256).toBe(f5Hash);
      expect(read(...deltaArgs).f5?.sha256).toBe(f5Hash);
      expect(() => read("--preflight-only")).toThrow("restore/input/arguments");
      expect(() => read("--verify-only", ...deltaArgs)).toThrow("restore/input/directory");

      write("restored.json", JSON.stringify({ version: 1, f5Sha256: f5Hash, target: { ...source, databaseName: "fixture_target" }, expected: {} }));
      expect(read("--verify-only", ...deltaArgs).restored?.value.f5Sha256).toBe(f5Hash);
      expect(() => read(...deltaArgs)).toThrow("restore/input/directory");
      expect(() => read("--preflight-only", ...deltaArgs)).toThrow("restore/input/directory");
    });
  });

  it("refuses mixed, repeated and inline arguments and interprets schema names literally", () => {
    withCapture(({ args }) => {
      const read = (...more: string[]) => parseRestoreArgs([...args, "--preflight-only", ...more]);
      expect(read('--schema=More*"Data', "--schema=More Data", "--provider-profile=cloudsql")).toMatchObject({
        schemas: ["More Data", 'More*"Data'], targetProfile: "cloudsql",
      });
      for (const extra of [
        ["--database-url", "placeholder"], ["--restore"], ["--verify-only"], ["--preflight-only"],
        ["--provider-profile=unknown"], ["--provider-profile=stock", "--provider-profile=stock"],
        ["--schema=public", "--schema", "public"], ["--adopter-roles=worker,worker"],
        ['--temporary-source-grants={"version":1}'], ["--temporary-source-grants", "-"],
      ]) expect(() => read(...extra)).toThrow("restore/input/arguments");
      expect(() => parseRestoreArgs([...args.slice(0, -1), '{"version":1,"roles":[]}', "--preflight-only"])).toThrow("restore/input/arguments");
    });
  });

  describe("declared collation-version delta on the fenced restore path (A7)", () => {
    // Hosted source ICU 153.120 restored onto a target image that ships ICU 153.112.
    const icu = { encoding: "UTF8", datlocprovider: "i", datlocale: "und", datcollate: "C.UTF-8", datctype: "C.UTF-8", daticurules: null };
    const srcProps = { ...icu, datcollversion: "153.120", actualcollversion: "153.120" };
    const dstProps = { ...icu, datcollversion: "153.112", actualcollversion: "153.112" };
    const declared = "153.120:153.112";
    const plpgsql = { name: "plpgsql", version: "1.0", schema: "pg_catalog", owner: "postgres", config: false, oid: 13000, comment: null };
    const signature = { name: "postgres", session: "postgres", login: true, createRole: true, createDb: true, owner: true, bootstrap: "supabase_admin", bootstrapSuper: true, super: false, replication: false, bypass: false };
    // A catalogue-boundary stub: the target answers only the reads inspectTarget makes.
    const targetSession = (properties: object) => ({
      async command() {},
      async value(sql: string, _check?: string, reference?: string) {
        if (reference === "database") return { name: "fixture_target", owner: "postgres", properties, comment: null, explicit: false, acl: [] };
        return sql.includes("'bootstrapSuper'") ? signature : false;
      },
      async rows(_sql: string, _check?: string, reference?: string) { return reference === "extensions" ? [plpgsql] : []; },
    });
    const admit = (phase: "preflight" | "verify", target: object, collationVersionDelta: string | null, source: object = srcProps) =>
      inspectTarget(targetSession(target), { schemas: ["public"], databaseProperties: source, extensions: [plpgsql], targetProfile: "stock", collationVersionDelta, declarations: { targetProvidedExtensions: [] } }, { empty: phase === "preflight" });
    const REFUSAL = "restore/target (creation properties)";

    it("takes the --check declaration flag in the target phases only and validates it before any connection", () => {
      withCapture(({ args, deltaArgs }) => {
        const flag = `--collation-version-delta=${declared}`;
        expect(parseRestoreArgs([...args, "--preflight-only", flag]).collationVersionDelta).toBe(declared);
        expect(parseRestoreArgs([...args, ...deltaArgs, "--collation-version-delta", declared]).collationVersionDelta).toBe(declared);
        expect(parseRestoreArgs([...args, "--verify-only", ...deltaArgs, flag]).collationVersionDelta).toBe(declared);
        expect(parseRestoreArgs([...args, "--preflight-only"]).collationVersionDelta).toBeNull();
        expect(() => parseRestoreArgs([...args, "--pre-fence-capture", flag])).toThrow("restore/input/arguments (cli)");
        expect(() => parseRestoreArgs([...args, "--capture-fence-baseline", ...deltaArgs, flag])).toThrow("restore/input/arguments (cli)");
        expect(() => parseRestoreArgs([...args, "--preflight-only", flag, flag])).toThrow("restore/input/arguments (cli)");
        expect(() => parseRestoreArgs([...args, "--preflight-only", "--collation-version-delta="])).toThrow("restore/input/arguments (cli)");
        for (const bad of ["153.120", "153.120:153.120", "153.120:", "153.*:153.112", "153.120 :153.112", "153.120:153.112:153.100", "153.120..153.112"]) {
          expect(() => parseRestoreArgs([...args, "--preflight-only", `--collation-version-delta=${bad}`])).toThrow("restore/input/arguments (collation-version-delta)");
        }
      });
      expect(readFileSync("scripts/managed-restore.mjs", "utf8")).toContain("collationVersionDelta: options.collationVersionDelta");
    });

    it.each(["preflight", "verify"] as const)("admits exactly the declared delta in %s and refuses everything else with the existing code", async (phase) => {
      await expect(admit(phase, dstProps, declared)).resolves.toMatchObject({ signature });
      await expect(admit(phase, { ...srcProps }, null)).resolves.toMatchObject({ signature });
      // Undeclared delta.
      await expect(admit(phase, dstProps, null)).rejects.toThrow(REFUSAL);
      // A declaration that differs in either version, or reverses them.
      for (const other of ["153.119:153.112", "153.120:153.113", "153.112:153.120"]) await expect(admit(phase, dstProps, other)).rejects.toThrow(REFUSAL);
      // The declaration covers only the version: provider and collation fields stay exact.
      for (const drift of [{ datlocprovider: "c" }, { datlocale: "en-US" }, { datcollate: "en_US.UTF-8" }, { datctype: "en_US.UTF-8" }, { encoding: "LATIN1" }, { daticurules: "" }]) {
        await expect(admit(phase, { ...dstProps, ...drift }, declared)).rejects.toThrow(REFUSAL);
      }
      // A declaration while the stored versions are equal is stale and refuses (A7: equal-ended or stale declarations fail).
      await expect(admit(phase, { ...srcProps }, declared)).rejects.toThrow(REFUSAL);
      // A stale stored version refuses on either side, even when it matches the declared endpoint.
      await expect(admit(phase, { ...dstProps, actualcollversion: "153.100" }, declared)).rejects.toThrow(REFUSAL);
      await expect(admit(phase, dstProps, declared, { ...srcProps, actualcollversion: "153.100" })).rejects.toThrow(REFUSAL);
    });
  });

  it("refuses invalid versions, duplicate keys and entries, unknown fields, and non-file documents", () => {
    withCapture(({ args, deltaArgs, write }) => {
      const opts = parseRestoreArgs([...args, "--preflight-only"]);
      for (const document of [
        '{"version":2,"roles":[]}', '{"version":1,"roles":[],"unknown":true}',
        '{"version":1,"roles":[],"r\\u006fles":[]}',
        '{"version":1,"roles":[{"source":"reader","action":"preserve","target":"other"}]}',
        '{"version":1,"roles":[{"source":"reader","action":"preserve"},{"source":"reader","action":"exclude"}]}',
      ]) {
        writeFileSync(opts.roleMapPath, document);
        expect(() => readRestoreInputs(opts)).toThrow("restore/input/document (role-map)");
      }
      writeFileSync(opts.roleMapPath, Buffer.from([0xc3, 0x28]));
      expect(() => readRestoreInputs(opts)).toThrow("restore/input/document (role-map)");
      const positiveMap = { version: 1, roles: [{ source: "before_owner", action: "map", target: "after_owner" }] };
      writeFileSync(opts.roleMapPath, JSON.stringify(positiveMap));
      expect(readRestoreInputs(opts).roleMap.value).toEqual(positiveMap);
      expect(() => readRestoreInputs({ ...opts, roleMapPath: opts.captureDir })).toThrow("restore/input/document (role-map)");

      write("f0.json", JSON.stringify(f0));
      const baseline = parseRestoreArgs([...args, "--capture-fence-baseline", ...deltaArgs]);
      const edge = { role: "reader", member: "loader", grantor: "installer", before: null, after: { admin: false, inherit: true, set: false } };
      const acl = { database: "fixture_source", grantor: "owner", grantee: null, privilege: "CONNECT", before: { grantOption: false }, after: null };
      for (const document of [
        { ...delta, memberships: [edge, edge] }, { ...delta, databaseAcl: [acl, acl] },
        { ...delta, databaseAcl: [{ ...acl, privilege: "CREATE" }] },
        { ...delta, memberships: [{ ...edge, before: edge.after }] },
        { ...delta, memberships: [{ ...edge, after: { ...edge.after, admin: null } }] },
      ]) {
        writeFileSync(baseline.deltaPath, JSON.stringify(document));
        expect(() => readRestoreInputs(baseline)).toThrow("restore/input/document (temporary-source-grants)");
      }
      const positiveDelta = { ...delta, memberships: [edge], databaseAcl: [acl] };
      writeFileSync(baseline.deltaPath, JSON.stringify(positiveDelta));
      expect(readRestoreInputs(baseline).delta?.value).toEqual(positiveDelta);
    });
  });

  it("binds private records to exact file bytes and refuses prior success after F5 replacement (A1-10)", () => {
    withCapture(({ args, deltaArgs, dir, write }) => {
      const f0Bytes = `${JSON.stringify(f0)}\n`;
      const f0Hash = write("f0.json", f0Bytes);
      const f5Hash = write("f5.json", JSON.stringify(f5(f0Hash)));
      const success = JSON.stringify({ version: 1, f5Sha256: f5Hash, target: { ...source, databaseName: "fixture_target" }, expected: {} });
      write("restored.json", success);
      const verify = parseRestoreArgs([...args, "--verify-only", ...deltaArgs]);
      expect(readRestoreInputs(verify).f0?.sha256).toBe(f0Hash);
      write("f0.json", f0Bytes.trim());
      expect(() => readRestoreInputs(verify)).toThrow("restore/input/lineage (f5.json)");
      write("f0.json", f0Bytes);

      const replacement = mkdtempSync(join(dir, "replacement-"));
      writeFileSync(join(replacement, "f0.json"), f0Bytes, { mode: 0o600 });
      writeFileSync(join(replacement, "f5.json"), JSON.stringify({ ...f5(f0Hash), captureId: "d7f0e0fb-4a98-4b54-837d-29f8eb92c339" }), { mode: 0o600 });
      const apply = parseRestoreArgs([...args, ...deltaArgs]);
      expect(readRestoreInputs({ ...apply, captureDir: replacement }).f0?.sha256).toBe(f0Hash);
      expect(readFileSync(join(replacement, "f0.json")).equals(readFileSync(join(dir, "f0.json")))).toBe(true);
      writeFileSync(join(replacement, "restored.json"), success, { mode: 0o600 });
      expect(() => readRestoreInputs({ ...verify, captureDir: replacement })).toThrow("restore/input/lineage (restored.json)");
      chmodSync(join(replacement, "f0.json"), 0o644);
      expect(() => readRestoreInputs({ ...verify, captureDir: replacement })).toThrow("restore/input/lineage (f0.json)");
    });
  });

  it("scopes the A1-02 libpq and offline environments without inheriting options", () => {
    const sourceSecret = 'source !;$(sentinel)"';
    const passfile = "/caller/private/test passfile";
    const env = {
      PATH: "/bin", PGPASSWORD: "inherited-sentinel", PGOPTIONS: "-c default_transaction_read_only=off", PGSERVICE: "other",
      SOURCE_PGHOST: "127.0.0.1", SOURCE_PGPORT: "5432", SOURCE_PGUSER: "source_reader", SOURCE_PGDATABASE: "fixture_source",
      SOURCE_PGSSLMODE: "disable", SOURCE_PGPASSWORD: sourceSecret, SOURCE_PGOPTIONS: "-c row_security=on",
      TARGET_PGHOST: "::1", TARGET_PGPORT: "5433", TARGET_PGUSER: "target_admin", TARGET_PGDATABASE: "fixture_target",
      TARGET_PGSSLMODE: "verify-full", TARGET_PGSSLROOTCERT: "/caller/private/root-cert", TARGET_PGPASSFILE: passfile,
      GOTRUE_DB_DATABASE_URL: "auth-transport-sentinel", GOTRUE_JWT_SECRET: "jwt-sentinel",
    };
    const sourceEnv = restoreConnectionEnvironment(env, "source", { readOnly: false });
    const targetEnv = restoreConnectionEnvironment(env, "target");
    const offline = archiveEnvironment(env);
    expect(sourceEnv.PGPASSWORD === sourceSecret).toBe(true);
    expect(targetEnv.PGPASSFILE === passfile).toBe(true);
    expect(sourceEnv.PGOPTIONS).toBe("-c default_transaction_read_only=on -c row_security=off");
    expect(targetEnv.PGOPTIONS).toBe(sourceEnv.PGOPTIONS);
    expect(restoreConnectionEnvironment(env, "target", { readOnly: false }).PGOPTIONS).toContain("default_transaction_read_only=off");
    expect(sourceEnv).not.toHaveProperty("PGPASSFILE");
    expect(targetEnv).not.toHaveProperty("PGPASSWORD");
    expect(sourceEnv).not.toHaveProperty("PGSERVICE");
    expect(Object.values(sourceEnv).includes(env.GOTRUE_DB_DATABASE_URL)).toBe(false);
    expect(Object.values(targetEnv).includes(env.GOTRUE_JWT_SECRET)).toBe(false);
    expect(offline).toEqual({ PATH: "/bin", LC_ALL: "C" });
    expect(() => restoreConnectionEnvironment({ ...env, SOURCE_PGPASSFILE: passfile }, "source")).toThrow("restore/input/source_connection (SOURCE_PGPASSWORD/PGPASSFILE)");
    for (const database of ["postgresql://sentinel@example.test/db", "host=sentinel dbname=db"]) {
      expect(() => restoreConnectionEnvironment({ ...env, SOURCE_PGDATABASE: database }, "source")).toThrow("restore/input/source_connection (SOURCE_PGDATABASE)");
    }
  });

  it("checks each credential sentinel in argv and environment with only its assigned transport allowed (B-6)", () => {
    const values = { source: "source-sentinel", target: "target-sentinel", jwt: "JWT-sentinel", auth: "Auth-sentinel" };
    const sentinels = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, fingerprint(value)]));
    const environment = { PGPASSWORD: values.source };
    const allowed = { source: "PGPASSWORD" };
    expect(credentialsScoped(sentinels, ["psql"], environment, allowed)).toBe(true);
    for (const value of Object.values(values)) {
      expect(credentialsScoped(sentinels, ["psql", "-v", "unused=" + value], environment, allowed)).toBe(false);
      expect(credentialsScoped(sentinels, ["psql"], { ...environment, UNUSED: value }, allowed)).toBe(false);
    }
    expect(credentialsScoped(sentinels, ["psql"], { PGPASSWORD: values.target }, allowed)).toBe(false);
  });

  it("exercises identity admission through the production psql child seam (A1-09)", async () => {
    const env = {
      SOURCE_PGHOST: "127.0.0.1", SOURCE_PGPORT: "5432", SOURCE_PGUSER: "source_reader", SOURCE_PGDATABASE: source.databaseName,
      SOURCE_PGSSLMODE: "disable", SOURCE_PGPASSWORD: "transport-sentinel",
    };
    const honoured = { defaultReadOnly: "on", readOnly: "on", rowSecurity: "off" };
    const read = async (readOnly: boolean, fail = false, guard: object = honoured, sessionOptions = { readOnly: true }) => {
      const postgres = new RestorePostgres(env, (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        expect(command).toBe("psql");
        expect(args).toEqual(["-X", "-w", "-qAt", "-P", "pager=off", "-v", "ON_ERROR_STOP=1"]);
        expect(options.env.PGOPTIONS).toContain("default_transaction_read_only=on");
        // Answers each framed command in order: the session guard first, then the identity read.
        return spawn(process.execPath, ["-e", `
          let received = "";
          process.stdin.on("data", (chunk) => {
            received += chunk;
            for (let match; (match = received.match(/echo (restore_[a-f0-9]{48})/u));) {
              const frame = received.slice(0, match.index);
              received = received.slice(match.index + match[0].length);
              if (frame.includes("SET default_transaction_read_only = on;") && frame.includes("SET row_security = off;")) {
                console.log(${JSON.stringify(JSON.stringify(guard))});
              } else if (frame.includes("FROM pg_catalog.pg_control_system()") && frame.includes("d.oid::bigint")) {
                if (${fail}) {
                  console.error("transport-sentinel");
                  process.exit(3);
                }
                console.log(${JSON.stringify(JSON.stringify({ ...source, readOnly, pgMajor: 17 }))});
              } else process.exit(4);
              console.log(match[1]);
            }
          });
        `], options);
      });
      const session = postgres.session("source", sessionOptions);
      try { return await session.identity(true); } finally { await session.close(); }
    };
    const readSource = await read(true);
    expect(readSource).toEqual(source);
    expect(() => assertDistinctRestoreClusters(readSource, { ...source, databaseOid: 16385, databaseName: "same_cluster_target" })).toThrow("restore/input/separation");
    expect(() => assertDistinctRestoreClusters(readSource, { ...source, systemIdentifier: "18446744073709551614" })).not.toThrow();
    await expect(read(true, true)).rejects.toThrow(
      /^restore\/identity \(source, exit 3\)\. Arrange existing read authority for pg_control_system and use a separate PostgreSQL 17 instance\.$/u,
    );
    await expect(read(false)).rejects.toThrow("restore/identity (source)");
    // A source session stays read-only even when a caller asks for a writable one.
    expect(await read(true, false, honoured, { readOnly: false })).toEqual(source);
    // A session-mode pooler that drops PGOPTIONS and does not keep the session settings refuses before any other statement.
    for (const guard of [{ ...honoured, defaultReadOnly: "off" }, { ...honoured, readOnly: "off" }, { ...honoured, rowSecurity: "on" }, {}]) {
      await expect(read(true, false, guard)).rejects.toThrow(
        /^restore\/session \(source\)\. Connect directly or through a session-mode pooler that keeps session settings\.$/u,
      );
    }
  });
});

describe("public-ci-managed-services fenced archive admission", () => {
  const objects = [
    { key: ["schema", "private", "private", ""] },
    { key: ["r", "private", "before_owner", ""], owner: "before_owner", definition: { partitionKey: null, persistence: "p" }, comment: "GRANTED BY before_owner",
      acl: [{ grantor: "before_owner", grantee: "reader", privilege: "SELECT", grantOption: false }] },
    { key: ["column", "private", "before_owner", "value"],
      definition: { type: "text", collation: null, default: "'before_owner'", notNull: false } },
    { key: ["column", "private", "before_owner", "threshold"], definition: { type: "boolean", collation: null, default: "(1 >= 2)", notNull: true } },
    { key: ["column", "private", "before_owner", "escaped"], definition: { default: String.raw`E'\\\\141'::text` } },
    { key: ["column", "private", "before_owner", "status"], definition: { type: "public.generated", collation: null, default: null, notNull: false } },
    { key: ["policy", "private", "before_owner", "fixture_read"], subjects: ["before_owner"],
      definition: { command: "*", permissive: true, using: "true", check: null } },
    { key: ["S", "private", "fixture_seq", ""] },
  ];
  const role = (name: string) => new Map([["before_owner", "after_owner"], ["reader", "reader"]]).get(name);
  const grammar = (targetProfile = "stock", stripGrantor = (from: string, to: string, context: string) => from === "before_owner" && to === context) => archiveGrammar({
    objects,
    extensions: new Map(),
    projectRole: role,
    targetProfile,
    stripGrantor,
    data: true,
  });
  const sql = [
    "-- unrelated before_owner marker",
    "\\restrict fixtureToken",
    "SET client_encoding = 'UTF8';",
    'CREATE TABLE private."before_owner" (value text DEFAULT \'before_owner\');',
    'ALTER TABLE private."before_owner" OWNER TO before_owner;',
    'CREATE POLICY fixture_read ON private."before_owner" TO before_owner USING (true);',
    'COPY private."before_owner" (value) FROM stdin;',
    "before_owner",
    "\\echo this belongs to COPY",
    "\\.",
    "SELECT pg_catalog.setval('private.fixture_seq', 6, false);",
    "\\unrestrict fixtureToken",
    "",
  ].join(NL);
  const consume = async (input: string, dialect = "stock", stripGrantor?: Parameters<typeof grammar>[1]) => {
    async function* split() {
      const bytes = Buffer.from(input);
      for (let offset = 0; offset < bytes.length; offset += 3) yield bytes.subarray(offset, offset + 3);
    }
    const output = [];
    for await (const chunk of frameArchive(split(), grammar(dialect, stripGrantor))) output.push(chunk);
    return Buffer.concat(output).toString("utf8");
  };

  it("keeps COPY bytes and unrelated role-name text while mapping parsed operands (A1-01, A1-11)", async () => {
    const output = await consume(sql);
    expect(output).toContain('-- unrelated before_owner marker');
    expect(output).toContain('CREATE TABLE private."before_owner" (value text DEFAULT \'before_owner\');');
    expect(output).toContain('ALTER TABLE private."before_owner" OWNER TO "after_owner";');
    expect(output).toContain('CREATE POLICY fixture_read ON private."before_owner" TO "after_owner" USING (true);');
    const copy = 'COPY private."before_owner" (value) FROM stdin;\nbefore_owner\n\\echo this belongs to COPY\n\\.\n';
    expect(output).toContain(copy);
    expect(output).not.toContain("fixtureToken");
  });

  it("refuses an unsupported-stream-command after COPY and incomplete frames (A1-11)", async () => {
    for (const candidate of [
      sql.replace("SELECT pg_catalog.setval", "\\echo unsupported\nSELECT pg_catalog.setval"),
      sql.replace("\\unrestrict fixtureToken", "\\unrestrict wrongToken"),
      sql.replace("\\.\n", ""), sql.replace("COPY private", "COPY unknown"),
      sql.replace("FROM stdin;", "FROM PROGRAM 'sentinel';"), sql.slice(0, -4),
      sql.replace("SELECT pg_catalog.setval", "COMMIT;\nSELECT pg_catalog.setval"),
      sql.replace("USING (true)", "USING (:fixture_variable)"),
    ]) await expect(consume(candidate)).rejects.toThrow(/^restore\/stream \(statement \d+[ )]/u);
  });

  it.each([
    ["threshold", "(1 >= 2)", ["(1 > = 2)", "(1>=2)", "/* comment */ (1 >= 2)", "(1 >= 2) /* comment */"]],
    ["escaped", String.raw`E'\\\\141'::text`, [String.raw`E'\\\\\\141'::text`]],
  ] as const)("admits only the catalogue bytes for the %s default (A-1, B-3)", async (column, exact, variants) => {
    const statement = (expression: string) => 'ALTER TABLE ONLY private."before_owner" ALTER COLUMN ' + column + " SET DEFAULT " + expression + ";";
    await expect(consume(statement(exact) + NL)).resolves.toBe(statement(exact));
    for (const expression of variants) {
      await expect(consume(statement(expression) + NL)).rejects.toThrow(/^restore\/stream \(statement 1 ALTER TABLE private\.before_owner\)/u);
    }
  });

  it("admits only the catalogue bytes for an inline CREATE TABLE default", async () => {
    const statement = (column: string) => 'CREATE TABLE private."before_owner" (' + column + ");";
    for (const exact of ["threshold boolean DEFAULT (1 >= 2)", "threshold boolean DEFAULT (1 >= 2) NOT NULL", "threshold boolean NOT NULL"]) {
      await expect(consume(statement(exact) + NL)).resolves.toBe(statement(exact));
    }
    for (const column of ["threshold boolean DEFAULT (1>=2)", "threshold boolean DEFAULT (1 > = 2)", "threshold boolean DEFAULT (1 >= 2)  NOT NULL",
      "threshold boolean DEFAULT (1 >= 2) /* comment */", "threshold boolean DEFAULT /* comment */ (1 >= 2)"]) {
      await expect(consume(statement(column) + NL)).rejects.toThrow("restore/stream (statement 1 CREATE TABLE private.before_owner column threshold default)");
    }
  });

  it("reads a column type named generated as a type, not a generated-column clause (R2A-1)", async () => {
    const statement = (column: string) => 'CREATE TABLE private."before_owner" (' + column + ");";
    await expect(consume(statement("status public.generated") + NL)).resolves.toBe(statement("status public.generated"));
    for (const [column, clause] of [["status public.generated NOT NULL", "not null"], ["status public.generated DEFAULT 'ready'::public.generated", "default"],
      ["status public.generated GENERATED ALWAYS AS (1) STORED", "generated"]]) {
      await expect(consume(statement(column) + NL)).rejects.toThrow("restore/stream (statement 1 CREATE TABLE private.before_owner column status " + clause + ")");
    }
  });

  it("names a CREATE TABLE's failing clause and admits name columns in their pg_dump 17 form (G1C-38)", async () => {
    // The shape pg_dump 17 writes for a table with a session default, a JSON path check and a ? operator check.
    const checks = [
      ["audit_shape_code_check", "CHECK ((code = ANY (ARRAY['a'::text, 'b'::text])))"],
      ["audit_shape_doc_check2", `CHECK ((NOT jsonb_path_exists(doc, '$.*?(@.type() == "object" || @.type() == "array")'::jsonpath)))`],
      ["audit_shape_doc_check3", "CHECK (((NOT (doc ? 'y'::text)) OR ((doc ->> 'y'::text) = ANY (ARRAY['p'::text, 'q'::text]))))"],
    ];
    const column = (name: string, definition: object) => ({ key: ["column", "ledger", "audit_shape", name], definition });
    const rows = [
      { key: ["schema", "ledger", "ledger", ""] },
      { key: ["r", "ledger", "audit_shape", ""], owner: "before_owner", definition: { partitionKey: null, persistence: "p" }, acl: null },
      column("at", { type: "timestamp with time zone", collation: null, typeCollation: null, default: "CURRENT_TIMESTAMP", notNull: true }),
      column("actor", { type: "name", collation: '"C"', typeCollation: '"C"', default: "SESSION_USER", notNull: true }),
      column("code", { type: "text", collation: '"default"', typeCollation: '"default"', default: null, notNull: true }),
      column("label", { type: "text", collation: '"C"', typeCollation: '"default"', default: null, notNull: false }),
      column("doc", { type: "jsonb", collation: null, typeCollation: null, default: null, notNull: true }),
      ...checks.map(([name, sql]) => ({ key: ["constraint", "ledger", "audit_shape", name], definition: { sql } })),
    ];
    const tableGrammar = () => archiveGrammar({ objects: rows, extensions: new Map(), projectRole: role, targetProfile: "stock", data: false });
    const run = async (input: string) => {
      const output = [];
      async function* once() { yield Buffer.from(input + NL); }
      for await (const chunk of frameArchive(once(), tableGrammar())) output.push(chunk);
      return Buffer.concat(output).toString("utf8");
    };
    const fields = ["at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL", "actor name DEFAULT SESSION_USER NOT NULL",
      "code text NOT NULL", 'label text COLLATE pg_catalog."C"', "doc jsonb NOT NULL", ...checks.map(([name, sql]) => "CONSTRAINT " + name + " " + sql)];
    const table = (list: string[]) => "CREATE TABLE ledger.audit_shape (\n    " + list.join(",\n    ") + "\n);";
    await expect(run(table(fields))).resolves.toBe(table(fields));
    const refusal = (clause: string) => "restore/stream (statement 1 CREATE TABLE ledger.audit_shape " + clause + ")";
    for (const [from, to, clause] of [
      // A name column whose collation equals its type's is written without COLLATE.
      ["actor name DEFAULT", 'actor name COLLATE pg_catalog."C" DEFAULT', "column actor type"],
      ['label text COLLATE pg_catalog."C"', "label text", "column label type"],
      ['label text COLLATE pg_catalog."C"', 'label text COLLATE "C"', "column label type"],
      ['label text COLLATE pg_catalog."C"', 'label text COLLATE pg_catalog."C" NOT NULL', "column label not null"],
      ["code text NOT NULL", "code varchar NOT NULL", "column code type"],
      ["DEFAULT SESSION_USER", "DEFAULT CURRENT_USER", "column actor default"],
      ["'p'::text", "'r'::text", "constraint audit_shape_doc_check3"],
      ["doc jsonb NOT NULL", "rogue jsonb NOT NULL", "unknown rogue"],
    ] as const) {
      await expect(run(table(fields.map((field) => field.replace(from, to))))).rejects.toThrow(refusal(clause));
    }
  });

  it("streams a COPY row larger than the previous subprocess buffer limit (A1-02)", async () => {
    const block = Buffer.alloc(64 * 1024, "x");
    const count = 2049;
    async function* input() {
      yield Buffer.from('COPY private."before_owner" (value) FROM stdin;\n');
      for (let position = 0; position < count; position += 1) yield block;
      yield Buffer.from("\n\\.\n");
    }
    let bytes = 0;
    for await (const frame of frameArchive(input(), grammar())) {
      expect(frame.length).toBeLessThanOrEqual(block.length);
      bytes += frame.length;
    }
    expect(bytes).toBeGreaterThan(128 * 1024 * 1024);
  });

  it("strips a provider GRANTED BY clause only in the approved execution context (A2-02)", async () => {
    const text = "SET SESSION AUTHORIZATION before_owner;\n"
      + 'GRANT SELECT ON TABLE private."before_owner" TO reader GRANTED BY before_owner;\n'
      + 'REVOKE SELECT ON TABLE private."before_owner" FROM reader GRANTED BY before_owner;\n'
      + "RESET SESSION AUTHORIZATION;\n"
      + '-- untouched GRANTED BY before_owner\nCOMMENT ON TABLE private."before_owner" IS \'GRANTED BY before_owner\';\n';
    const cloud = await consume(text, "cloudsql");
    const stock = await consume(text);
    expect(cloud).toContain('SET ROLE "after_owner";');
    expect(cloud).not.toContain('GRANTED BY "after_owner"');
    expect(stock).toContain('GRANTED BY "after_owner"');
    expect(cloud).toContain("-- untouched GRANTED BY before_owner");
    expect(cloud).toContain("'GRANTED BY before_owner'");
    const edge = { role: "writer", member: "postgres", grantor: "cloudsqladmin", admin: false, inherit: true, set: true };
    expect(roleGrantSql(edge, true)).toBe('GRANT "writer" TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE;');
    expect(roleRevokeSql(edge, true)).toBe('REVOKE "writer" FROM "postgres";');
    expect(roleGrantSql(edge, false)).toContain('GRANTED BY "cloudsqladmin"');
  });

  it.each([
    { selector: "implicit", flags: [] }, { selector: "explicit", flags: ["--provider-profile", "stock"] },
  ])("pins the $selector stock restore envelope (A2-03)", async ({ flags }) => {
    const { targetProfile } = parseRestoreArgs(["--restore", "--source-profile", "hosted-supabase-v1",
      "--capture-dir", "capture", "--role-map", "roles.json", "--temporary-source-grants", "delta.json", ...flags]);
    const unexpectedCloud = () => { throw new Error("stock renderer entered the Cloud SQL path"); };
    const archive = await consume('SET SESSION AUTHORIZATION before_owner;\n'
      + 'GRANT SELECT ON TABLE private."before_owner" TO reader GRANTED BY before_owner;\n'
      + 'RESET SESSION AUTHORIZATION;\n', targetProfile, unexpectedCloud);
    const admin = "postgres";
    const tempEdges = ["order", 'role"x'].map((role) => ({
      role, member: admin, grantor: admin, admin: false, inherit: true, set: true,
    }));
    const active = new Map<string, typeof tempEdges[number]>();
    const schema = { name: 'other"schema', owner: "order", acl: [] };
    const database = { owner: admin, comment: null, acl: [] };
    const commands: string[] = [];
    await applyTarget({
      async command(sql: string) { commands.push(sql); },
      async rows(sql: string) { return [...active.values()].filter(({ role }) => sql.includes("r.rolname='" + role + "'")); },
      async value(sql: string) {
        return sql.includes("has_schema_privilege") && commands.some((statement) => statement.includes("GRANT CREATE ON SCHEMA"));
      },
    }, {
      admin, cloud: targetProfile === "cloudsql", initial: { memberships: [] }, creation: [], tempEdges,
      earlyReplay: [], lateReplay: [], laterMetadata: new Set(), expected: { roles: [], settings: [], memberships: [], database },
      dbBefore: database, schemas: [schema], temporary: [{ schema: schema.name, schemaOwner: schema.owner, role: 'role"x' }],
    }, archive, {
      oid10: unexpectedCloud,
      checkpoint(name: string, { edge }: { edge: typeof tempEdges[number] }) {
        if (name === "scratch-granted") active.set(edge.role, edge);
        if (name === "scratch-revoked") active.delete(edge.role);
      },
    });
    expect(commands).toEqual([
      'GRANT "order" TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY "postgres";',
      'GRANT "role""x" TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY "postgres";',
      'CREATE SCHEMA "other""schema" AUTHORIZATION "order";',
      'SET ROLE "order"; GRANT CREATE ON SCHEMA "other""schema" TO "role""x"; RESET ROLE;',
      'SET ROLE "after_owner";\nGRANT SELECT ON TABLE private."before_owner" TO reader GRANTED BY "after_owner";\nRESET ROLE;',
      'SET ROLE "order"; REVOKE CREATE ON SCHEMA "other""schema" FROM "role""x"; RESET ROLE;',
      'REVOKE "order" FROM "postgres" GRANTED BY "postgres";',
      'REVOKE "role""x" FROM "postgres" GRANTED BY "postgres";',
    ]);
  });

  it("includes PUBLIC in the ordered effective ACL checks without treating it as a membership role (B-4)", async () => {
    const queries = new Map<string, string>();
    const session = {
      async value() { return 1; },
      async command(sql: string, _check: string, capture: (line: string) => void, reference: string) {
        queries.set(reference, sql);
        capture("0");
      },
    };
    const objects = [
      { key: ["schema", "public", "public", ""], oid: 2200, subid: 0 },
      { key: ["r", "public", "fixture", ""], oid: 16384, subid: 0 },
      { key: ["column", "public", "fixture", "value"], oid: 16384, subid: 1 },
      { key: ["S", "public", "sequence", ""], oid: 16385, subid: 0 },
      { key: ["routine", "public", "routine", "integer"], oid: 16386, subid: 0 },
      { key: ["type", "public", "type", ""], oid: 16387, subid: 0 },
    ];
    await effectivePrivileges(session, objects, ["fixture_role"]);
    for (const family of ["database", "schema", "table", "column", "sequence", "function", "type"]) {
      expect(queries.get("effective " + family)).toContain("UNION ALL SELECT 0::oid,0");
      expect(queries.get("effective " + family)).toContain("FROM principals r");
    }
    expect(queries.get("effective role paths")).not.toContain("SELECT 0::oid");
  });

  it("checks exact trigger tag variants and both directions of the declared fence delta (A1-03, A1-07)", () => {
    const profile = JSON.parse(readFileSync("config/managed-restore/hosted-supabase-v1.json", "utf8"));
    for (const trigger of profile.eventTriggers) expect(triggerSignature(trigger)).toBe(trigger.definitionSha256);
    const noTags = profile.eventTriggers.find(({ tags }: { tags: string[] | null }) => tags === null);
    expect(triggerSignature({ ...noTags, tags: [] })).not.toBe(noTags.definitionSha256);
    const db = { owner: "postgres", comment: null, explicit: false, acl: [{ grantor: "postgres", grantee: null, privilege: "CONNECT", grantOption: false }] };
    const key = { role: "reader", member: "loader", grantor: "postgres" };
    const before = { admin: true, inherit: false, set: false };
    const after = { ...before, inherit: true };
    const declared = { memberships: [{ ...key, before, after }], databaseAcl: [{ ...db.acl[0], database: "src", before: { grantOption: false }, after: null }] };
    const baseline = { database: db, memberships: [{ ...key, ...before }] };
    const fenced = { database: { ...db, explicit: true, acl: [] }, memberships: [{ ...key, ...after }] };
    const roles = [{ name: "supabase_admin", bootstrap: true, super: true }, ...["postgres", "reader", "loader", "dashboard_user", "authenticated"].map((name) => ({ name }))];
    const projector = projectRoles(roles, profile, { roles: ["reader", "loader"].map((source) => ({ source, action: "preserve" })) },
      { admin: "postgres", bootstrap: "restore_bootstrap" });
    const prove = (after: typeof fenced, delta: typeof declared) => () => proveFenceDelta(baseline, after, delta, "src", projector, profile);
    expect(prove(fenced, declared)).not.toThrow();
    expect(prove(fenced, { ...declared, memberships: [] })).toThrow("restore/authority (membership delta)");
    expect(prove(baseline, declared)).toThrow("restore/authority (membership delta)");
    // An exactly declared addition still refuses when an endpoint is excluded by the profile.
    const excluded = { role: "authenticated", member: "dashboard_user", grantor: "supabase_admin" };
    const none = { admin: false, inherit: false, set: false };
    const addition = { ...declared, memberships: [...declared.memberships, { ...excluded, before: null, after: none }] };
    expect(prove({ ...fenced, memberships: [...fenced.memberships, { ...excluded, ...none }] }, addition)).toThrow("restore/profile (excluded membership dashboard_user in authenticated (grantor supabase_admin))");
  });

  it("names a pre-write Cloud SQL plan refusal as leaving the target untouched", () => {
    const database = { owner: "postgres", comment: null, explicit: false, acl: [] };
    const target = {
      signature: { name: "postgres", bootstrap: "cloudsqladmin" }, settings: [],
      catalogue: { roles: [], memberships: [], settings: [], objects: [], database },
    };
    const projected = {
      roles: [], memberships: [], objects: [], defaults: [], database,
      settings: [{ role: "postgres", database: null, name: "log_statement", value: "none" }],
    };
    const projector = { mapping: new Map(), role: (name: string) => name, grantor: (name: string) => name };
    const plan = () => targetPlan(target, projected, [], { bypassTranslations: [] }, projector, { targetProfile: "cloudsql" }, []);
    expect(plan).toThrow("restore/plan (role setting authority postgres: log_statement). Resolve the target role or schema authority. No target write occurred; reuse the empty target.");
  });
});

describe("public-ci-managed-services SQL block extraction and contracts", () => {
  it("extracts every named SQL block from the reader guide byte-for-byte", () => {
    const allBlockNames = [...SQL_BLOCK_NAMES, GUARDED_FIX_CALL_BLOCK];
    const blocks = readGuideSqlBlocks();
    expect(SQL_BLOCK_NAMES).toEqual([
      "host-provided",
      "bootstrap-roles",
      "auth-host-grants",
      "bypass-policies",
    ]);
    expect(Object.keys(blocks)).toEqual(allBlockNames);

    for (const name of allBlockNames) {
      const marker = `<!-- openlup-sql: ${name} -->${NL}${FENCE}sql${NL}`;
      const start = guideMarkdown.indexOf(marker);
      expect(start, `missing marker for ${name}`).toBeGreaterThanOrEqual(0);
      const bodyStart = start + marker.length;
      const bodyEnd = guideMarkdown.indexOf(`${NL}${FENCE}${NL}`, bodyStart);
      expect(bodyEnd, `missing closing fence for ${name}`).toBeGreaterThan(bodyStart);
      const exactBytes = `${guideMarkdown.slice(bodyStart, bodyEnd)}${NL}`;
      expect(blocks[name]).toBe(exactBytes);
      expect(Buffer.from(blocks[name], "utf8").equals(Buffer.from(exactBytes, "utf8"))).toBe(true);
    }
  });

  it("preserves exact bytes including indentation, blank lines, comments, and dollar quoting", () => {
    const sampleSql = [
      "  -- leading spaces",
      "",
      "DO $$",
      "BEGIN",
      "  PERFORM 'a''b';",
      "END $$;",
      "",
    ].join(NL);
    const markdown = [
      "# Sample",
      "",
      "<!-- openlup-sql: alpha -->",
      `${FENCE}sql`,
      sampleSql.slice(0, -1),
      FENCE,
      "",
      "<!-- openlup-sql: beta -->",
      `${FENCE}sql`,
      "SELECT 1;",
      FENCE,
      "",
    ].join(NL);

    const extracted = extractSqlBlocks(markdown, ["alpha", "beta"]);
    expect(extracted.alpha).toBe(sampleSql);
    expect(extracted.beta).toBe(`SELECT 1;${NL}`);
  });

  it("refuses missing, duplicate, misplaced, or unterminated SQL blocks", () => {
    expect(() => extractSqlBlocks(`# Empty${NL}`, ["host-provided"])).toThrow(/missing required openlup-sql block: host-provided/u);

    const duplicate = [
      "<!-- openlup-sql: a -->",
      `${FENCE}sql`,
      "SELECT 1;",
      FENCE,
      "<!-- openlup-sql: a -->",
      `${FENCE}sql`,
      "SELECT 2;",
      FENCE,
    ].join(NL);
    expect(() => extractSqlBlocks(duplicate, ["a"])).toThrow(/duplicate openlup-sql block: a/u);

    const misplaced = [
      "<!-- openlup-sql: a -->",
      "",
      `${FENCE}sql`,
      "SELECT 1;",
      FENCE,
    ].join(NL);
    expect(() => extractSqlBlocks(misplaced, ["a"])).toThrow(/immediately followed by a ```sql fence/u);

    const unterminated = [
      "<!-- openlup-sql: a -->",
      `${FENCE}sql`,
      "SELECT 1;",
    ].join(NL);
    expect(() => extractSqlBlocks(unterminated, ["a"])).toThrow(/unterminated sql fence/u);
  });

  it("keeps bootstrap-roles free of superuser-only settings, predefined-role grants, parameter grants, and migration-created roles", () => {
    const { "bootstrap-roles": bootstrapSql } = readGuideSqlBlocks();
    expect(bootstrapSql).not.toMatch(/\b(?:NO)?(?:SUPERUSER|REPLICATION|BYPASSRLS)\b/iu);
    expect(bootstrapSql).not.toMatch(/\blog_statement\b/iu);
    expect(bootstrapSql).not.toMatch(/\bpg_(?:read|write|execute|monitor|stat|signal|checkpoint|create_subscription)/iu);
    expect(bootstrapSql).not.toMatch(/\bGRANT\s+SET\s+ON\s+PARAMETER\b/iu);
    expect(bootstrapSql).not.toMatch(/\bopenlup_channel_purchase_writer\b/iu);
  });

  it("reads all container pins from config/ci-images.json with no hardcoded digests or registries", () => {
    expect(runnerSource).not.toMatch(/sha256:[a-f0-9]{64}/u);
    expect(runnerSource).not.toMatch(/(?:ghcr\.io|docker\.io|public\.ecr\.aws)\//u);
    expect(runnerSource).toContain('readCiImage("install-proof-postgres")');
    expect(runnerSource).toContain('readCiImage("managed-services-auth")');
    expect(runnerSource).toContain('readCiImage("managed-services-postgrest")');
  });

  it("states the distinct bootstrap superuser precondition before host-provided and refuses early on postgres or oid 10", () => {
    const markerIndex = guideMarkdown.indexOf("<!-- openlup-sql: host-provided -->");
    expect(markerIndex).toBeGreaterThan(0);
    const beforeHostProvided = guideMarkdown.slice(0, markerIndex);
    expect(beforeHostProvided).toMatch(/Precondition:/u);
    expect(beforeHostProvided).toMatch(/distinct\s+bootstrap superuser/u);
    expect(beforeHostProvided).toMatch(/POSTGRES_USER/u);
    expect(beforeHostProvided).toMatch(/restricted administrator/u);
    expect(beforeHostProvided).toMatch(/managed host/u);

    const { "host-provided": hostSql } = readGuideSqlBlocks();
    const refusalIdx = hostSql.indexOf("host_provided_requires_distinct_bootstrap_superuser");
    const extIdx = hostSql.indexOf("CREATE EXTENSION");
    expect(refusalIdx).toBeGreaterThanOrEqual(0);
    expect(extIdx).toBeGreaterThan(refusalIdx);
    expect(hostSql).toMatch(/current_user\s*=\s*'postgres'/u);
    expect(hostSql).toMatch(/oid\s*=\s*10\b/u);
  });

  it("guards in-migration bypass fix calls with to_regprocedure and documents fresh-replay order", () => {
    const blocks = readGuideSqlBlocks();
    const guardedSql = blocks[GUARDED_FIX_CALL_BLOCK];
    expect(guardedSql).toMatch(/to_regprocedure\('openlup_admin\.apply_bypass_policies\(boolean\)'\)\s+IS\s+NOT\s+NULL/iu);
    expect(guardedSql).toContain("openlup_admin.apply_bypass_policies(true)");
    expect(guideMarkdown).toMatch(/bypass-policies`\s+stays\s+after\s+the\s+migration\s+chain/u);
  });

  it("distinguishes malformed bypass policies from missing policies without dropping them in fix mode", () => {
    const { "bypass-policies": bypassSql } = readGuideSqlBlocks();
    expect(bypassSql).toContain("missing bypass policy");
    expect(bypassSql).toContain("malformed bypass policy");
    expect(bypassSql).not.toMatch(/\b(?:DROP|ALTER)\s+POLICY\b/iu);
  });

  it("mounts PostgreSQL data on tmpfs and removes owned containers with docker rm -f -v", () => {
    expect(runnerSource).toContain('"--tmpfs", "/var/lib/postgresql/data"');
    expect(runnerSource).toContain('["rm", "-f", "-v", container]');
    expect(runnerSource).not.toMatch(/\["rm",\s*"-f",\s*container\]/u);
    expect(runnerSource).not.toMatch(/\bprocess\.env\b/u);
  });
});

describe("public-ci-managed-services supplied database mode and guide sections", () => {
  it("documents Restore a managed dump with dump-diff parity and documents blob-s3-versity, restore leg, and --database-url in ci-checks.md", () => {
    const restoreStart = guideMarkdown.indexOf("## Restore a managed dump");
    const parityStart = guideMarkdown.indexOf("## Parity checklist");
    expect(restoreStart).toBeGreaterThan(0);
    expect(parityStart).toBeGreaterThan(restoreStart);

    const restoreSection = guideMarkdown.slice(restoreStart, parityStart).trim();
    expect(restoreSection).toContain("### Variables and refusal preconditions");
    expect(restoreSection).toContain("### Capture, restore, and verify");
    expect(restoreSection).toContain("pg_dump");
    expect(restoreSection).toContain("pg_restore");
    expect(restoreSection).toContain("Discard rule:");

    expect(ciChecksMarkdown).toContain("blob-s3-versity");
    expect(ciChecksMarkdown).toContain("--database-url");
    expect(ciChecksMarkdown).toContain("restore leg");
  });

  it("documents every required item in Parity checklist and Cloud SQL / Cloud Storage without support claim, OPTIONS in CORS (S10), or inherited-attribute wording (R11B-4)", () => {
    const parityStart = guideMarkdown.indexOf("## Parity checklist");
    const cloudSqlStart = guideMarkdown.indexOf("## First target: Cloud SQL and Cloud Storage");
    expect(parityStart).toBeGreaterThan(0);
    expect(cloudSqlStart).toBeGreaterThan(parityStart);

    const paritySection = guideMarkdown.slice(parityStart, cloudSqlStart);
    const requiredParityPatterns = [
      /`apikey` enforcement/u,
      /\*\*CORS:\*\*/u,
      /PostgREST `max_rows`/u,
      /\*\*Search path:\*\*/u,
      /\*\*Pool:\*\*/u,
      /\*\*Schemas:\*\*/u,
      /\*\*Path prefixes:\*\*/u,
      /\*\*Auth external URL:\*\*/u,
      /Rate limits including OTP/u,
      /\*\*Redirects:\*\*/u,
      /\*\*Site URL:\*\*/u,
      /\*\*Send-email hook:\*\*/u,
      /\*\*SMTP:\*\*/u,
      /\*\*Issuer:\*\*/u,
      /\*\*Signing keys:\*\*/u,
      /\*\*Token rotation:\*\*/u,
      /\*\*MFA secrets:\*\*/u,
      /\*\*Session storage key:\*\*/u,
      /\*\*Schema reload:\*\*/u,
      /\*\*Connection budget:\*\*/u,
      /\*\*Backups:\*\*/u,
      /\*\*Logs:\*\*/u,
      /\*\*Alerts:\*\*/u,
      /\*\*Dashboard workflows:\*\*/u,
      /\*\*CI tied to a project reference:\*\*/u,
    ];
    for (const pattern of requiredParityPatterns) {
      expect(paritySection).toMatch(pattern);
    }
    expect(paritySection).toMatch(
      /back up with the provider's backups, because a\s+complete logical dump needs a role that bypasses row security, which the\s+target administrator is not\./u,
    );

    const cloudSqlSection = guideMarkdown.slice(cloudSqlStart);
    expect(cloudSqlSection).toMatch(/is \*\*not\*\* a support claim/u);
    expect(cloudSqlSection).toContain("Enterprise");
    expect(cloudSqlSection).toContain("PostgreSQL 17");
    expect(cloudSqlSection).toContain("cloudsqlsuperuser");
    expect(cloudSqlSection).toContain("Cloud SQL Auth Proxy");
    expect(cloudSqlSection).toContain("https://storage.googleapis.com");
    expect(cloudSqlSection).toContain("HMAC");
    expect(cloudSqlSection).toContain("BLOB_S3_CHECKSUMS=when_required");

    // R11B-4: LOGIN, CREATEROLE, and CREATEDB are direct attributes of postgres; cloudsqlsuperuser membership is a separate fact.
    const adminAttrsBullet = cloudSqlSection.slice(
      cloudSqlSection.indexOf("- **Administrator attributes:**"),
      cloudSqlSection.indexOf("- **Connector:**"),
    );
    expect(adminAttrsBullet).toMatch(/`postgres` user has the `LOGIN`,\s+`CREATEROLE`, and `CREATEDB` role attributes directly/u);
    expect(adminAttrsBullet).toMatch(/membership in\s+`cloudsqlsuperuser` is a separate fact/u);
    expect(adminAttrsBullet).not.toMatch(/inherits\s+`cloudsqlsuperuser`,\s+which provides/u);

    // SM4: Connector recommends the Cloud SQL Auth Proxy on loopback.
    const connectorBullet = cloudSqlSection.slice(
      cloudSqlSection.indexOf("- **Connector:**"),
      cloudSqlSection.indexOf("- **XML endpoint:**"),
    );
    expect(connectorBullet).toMatch(/Cloud SQL Auth Proxy on loopback/u);
    expect(connectorBullet).toMatch(/recommended/u);

    // SM8: HMAC key inherits the service account's IAM grants, so bucket scope comes from a bucket-level IAM binding.
    const hmacBullet = cloudSqlSection.slice(
      cloudSqlSection.indexOf("- **HMAC keys:**"),
      cloudSqlSection.indexOf("- **`BLOB_S3_CHECKSUMS`:**"),
    );
    expect(hmacBullet).toMatch(/HMAC key inherits the service account's IAM\s+grants/u);
    expect(hmacBullet).toMatch(/bucket scope comes from a bucket-level IAM binding/u);

    // S10: Bucket CORS lists GET, HEAD, PUT without OPTIONS and explains Cloud Storage handles preflight.
    const corsBullet = cloudSqlSection.slice(cloudSqlSection.indexOf("- **Bucket CORS:**"));
    expect(corsBullet).toContain("(`GET`, `HEAD`, `PUT`)");
    expect(corsBullet).not.toMatch(/`PUT`,\s*`OPTIONS`/u);
    expect(corsBullet).toMatch(/Cloud Storage answers the preflight itself and\s+matches the requested method/u);
  });

  it("parses --database-url strictly with fixed parse-time diagnostics that never echo caller text (SM6, S4)", () => {
    expect(ALLOWED_PROVIDER_PROFILES).toEqual(["stock", "cloudsql", "rds"]);
    expect(parseCliArgs([])).toEqual({ databaseUrl: null, adopterRoles: [], providerProfile: "stock" });
    expect(parseCliArgs(["--database-url", "postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
      adopterRoles: [],
      providerProfile: "stock",
    });
    expect(parseCliArgs(["--database-url=postgresql://postgres:pw@127.0.0.1:5432/postgres", "--provider-profile", "cloudsql"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
      adopterRoles: [],
      providerProfile: "cloudsql",
    });
    expect(parseCliArgs(["--provider-profile=cloudsql", "--database-url", "postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
      adopterRoles: [],
      providerProfile: "cloudsql",
    });
    expect(parseCliArgs(["--provider-profile=stock"])).toEqual({ databaseUrl: null, adopterRoles: [], providerProfile: "stock" });
    expect(() => parseCliArgs(["--provider-profile", "cloudsql"])).toThrow("cli_invalid: cloudsql profile requires --database-url");
    expect(() => parseCliArgs(["--provider-profile=cloudsql"])).toThrow("cli_invalid: cloudsql profile requires --database-url");
    const rdsUrl = "postgresql://postgres:pw@db.internal.test:5432/postgres?sslmode=require";
    for (const profileArgs of [["--provider-profile", "rds"], ["--provider-profile=rds"]]) {
      expect(parseCliArgs([...profileArgs, "--database-url", rdsUrl])).toEqual({ databaseUrl: rdsUrl, adopterRoles: [], providerProfile: "rds" });
      expect(() => parseCliArgs(profileArgs)).toThrow("cli_invalid: rds profile requires --database-url");
    }
    expect(() => parseCliArgs(["--database-url"])).toThrow("missing value for --database-url");
    expect(() => parseCliArgs(["--database-url="])).toThrow("missing value for --database-url");
    expect(() => parseCliArgs(["--database-url", "a", "--database-url=b"])).toThrow("duplicate --database-url option");
    expect(() => parseCliArgs(["--provider-profile"])).toThrow("missing value for --provider-profile");
    expect(() => parseCliArgs(["--provider-profile="])).toThrow("missing value for --provider-profile");
    expect(() => parseCliArgs(["--provider-profile", "stock", "--provider-profile=cloudsql"])).toThrow("duplicate --provider-profile option");
    const badProfileCanary = "fixture-bad-profile";
    let badProfileMsg = "";
    try { parseCliArgs(["--provider-profile", badProfileCanary]); } catch (error) { badProfileMsg = error instanceof Error ? error.message : String(error); }
    expect(badProfileMsg).toBe("cli_invalid: unsupported --provider-profile value");
    expect(badProfileMsg).not.toContain(badProfileCanary);

    const canaryOpt = "--canary-secret-opt-99";
    const mistypedSecret = "MistypedS3cret!99";
    const mistypedHost = "secret-db-host.internal.test";
    const mistypedUser = "secret_caller_user";
    const mistypedUrl = `postgresql://${mistypedUser}:${mistypedSecret}@${mistypedHost}:5432/postgres`;
    let unknownOptMsg = "";
    try {
      parseCliArgs([`${canaryOpt}=${mistypedUrl}`]);
    } catch (error) {
      unknownOptMsg = error instanceof Error ? error.message : String(error);
    }
    expect(unknownOptMsg).toBe("cli_invalid: unknown CLI option");
    expect(unknownOptMsg).not.toContain(canaryOpt);
    expect(unknownOptMsg).not.toContain(mistypedUrl);
    expect(unknownOptMsg).not.toContain(mistypedSecret);
    expect(unknownOptMsg).not.toContain(mistypedHost);
    expect(unknownOptMsg).not.toContain(mistypedUser);

    const extraSecret = "ExtraPosS3cret!88";
    const extraUrl = `postgresql://postgres:${extraSecret}@db.example.test:5432/other`;
    let extraPosMsg = "";
    try {
      parseCliArgs(["--database-url", mistypedUrl, extraUrl]);
    } catch (error) {
      extraPosMsg = error instanceof Error ? error.message : String(error);
    }
    expect(extraPosMsg).toBe("cli_invalid: unexpected CLI positional argument");
    expect(extraPosMsg).not.toContain(extraUrl);
    expect(extraPosMsg).not.toContain(extraSecret);
    expect(extraPosMsg).not.toContain(mistypedUrl);
    expect(extraPosMsg).not.toContain(mistypedSecret);

    // Subprocess CLI checks for mistyped option, extra positional arg, and bad URL query key/value.
    for (const cliArgs of [
      [`${canaryOpt}=${mistypedUrl}`],
      ["--database-url", mistypedUrl, extraUrl],
      ["--provider-profile", mistypedSecret],
      ["--database-url", `postgresql://${mistypedUser}:${mistypedSecret}@${mistypedHost}:5432/postgres?canaryKey=canaryVal`],
    ]) {
      const res = spawnSync(process.execPath, ["scripts/public-ci-managed-services.mjs", ...cliArgs], { encoding: "utf8" });
      const combined = `${res.stdout}${NL}${res.stderr}`;
      expect(res.status).not.toBe(0);
      for (const leak of [canaryOpt, mistypedUrl, mistypedSecret, mistypedHost, mistypedUser, extraUrl, extraSecret, "canaryKey", "canaryVal"]) {
        expect(combined, `CLI diagnostic leaked ${leak}`).not.toContain(leak);
      }
    }
  });

  it("strips brackets from IPv6 hosts for psql, treats ::1 as loopback, re-brackets for URIs, and passes database via PGDATABASE without -d (SM5, S5)", () => {
    const loopbackV6 = parseDatabaseUrl("postgresql://postgres:s3cr3t@[::1]:5432/postgres?sslmode=disable");
    expect(loopbackV6.host).toBe("::1");
    expect(loopbackV6.isLoopback).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);

    const remoteV6 = parseDatabaseUrl("postgresql://postgres:s3cr3t@[2001:db8::1]:5433/appdb?sslmode=require");
    expect(remoteV6.host).toBe("2001:db8::1");
    expect(remoteV6.isLoopback).toBe(false);
    expect(isLoopbackHost("2001:db8::1")).toBe(false);

    const psqlArgs = buildPsqlArgs({
      container: "c1",
      host: remoteV6.host,
      port: remoteV6.port,
      database: remoteV6.database,
      searchParams: remoteV6.searchParams,
      user: remoteV6.user,
      password: remoteV6.password,
    });
    const hostFlagIdx = psqlArgs.indexOf("-h");
    expect(hostFlagIdx).toBeGreaterThan(-1);
    expect(psqlArgs[hostFlagIdx + 1]).toBe("2001:db8::1");
    expect(psqlArgs).toContain("PGSSLMODE=require");
    expect(psqlArgs).toContain("PGDATABASE=appdb");
    expect(psqlArgs).not.toContain("-d");

    // SM5 + SM9: valid database names pass via PGDATABASE (never bare -d); conninfo-like or URI-like names are refused fail-closed.
    for (const validDb of ["a", "_", "_App_DB-09", "a".repeat(63)]) {
      const validArgs = buildPsqlArgs({
        container: "c1",
        host: "127.0.0.1",
        database: validDb,
        user: "postgres",
      });
      expect(validArgs).toContain(`PGDATABASE=${validDb}`);
      expect(validArgs).not.toContain("-d");
    }
    for (const trickyDb of ["dbname=other host=evil.example", "postgresql://evil.example/other", "supplied_eq=literal"]) {
      expect(() => buildPsqlArgs({
        container: "c1",
        host: "127.0.0.1",
        database: trickyDb,
        user: "postgres",
      })).toThrow("database_url_invalid: invalid database name");
    }

    const psqlArgsFromBracketed = buildPsqlArgs({ container: "c1", host: "[::1]", user: "postgres" });
    expect(psqlArgsFromBracketed[psqlArgsFromBracketed.indexOf("-h") + 1]).toBe("::1");

    expect(
      buildPostgresUri({
        user: "authenticator",
        password: "pw",
        host: remoteV6.host,
        port: remoteV6.port,
        database: remoteV6.database,
        searchParams: remoteV6.searchParams,
      }),
    ).toBe("postgres://authenticator:pw@[2001:db8::1]:5433/appdb?sslmode=require");
  });

  it("restricts URL params to sslmode=disable|require, connect_timeout, and application_name and RFC 3986 percent-encodes URI values for libpq and Go (SM4, SM6)", () => {
    expect(ALLOWED_DATABASE_URL_PARAMS).toEqual(["sslmode", "connect_timeout", "application_name"]);
    expect(ALLOWED_SSLMODES).toEqual(["disable", "require"]);
    expect(DATABASE_URL_PARAM_TO_PG_ENV).toEqual({
      sslmode: "PGSSLMODE",
      connect_timeout: "PGCONNECT_TIMEOUT",
      application_name: "PGAPPNAME",
    });

    const rawAppName = "openlup ci+v1's &x=y%20z";
    const parsed = parseDatabaseUrl(
      `postgresql://postgres:s3cr3t@db.example.test:5432/appdb?sslmode=require&connect_timeout=15&application_name=${encodeURIComponent(rawAppName)}`,
    );
    expect(parsed.sslmode).toBe("require");
    expect(parsed.searchParams.get("connect_timeout")).toBe("15");
    expect(parsed.searchParams.get("application_name")).toBe(rawAppName);

    // Literal '+' in input query stays '+' (RFC 3986/libpq semantics, not form-urlencoded space).
    const literalPlus = parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/appdb?sslmode=disable&application_name=openlup+ci");
    expect(literalPlus.searchParams.get("application_name")).toBe("openlup+ci");

    const psqlArgs = buildPsqlArgs({
      container: "c-supplied",
      host: parsed.host,
      port: parsed.port,
      database: parsed.database,
      searchParams: parsed.searchParams,
      user: parsed.user,
      password: parsed.password,
    });
    const envPairs = new Map<string, string>();
    for (let i = 0; i < psqlArgs.length - 1; i++) {
      if (psqlArgs[i] === "-e") {
        const entry = psqlArgs[i + 1];
        const eq = entry.indexOf("=");
        envPairs.set(entry.slice(0, eq), entry.slice(eq + 1));
      }
    }
    expect(envPairs.get("PGDATABASE")).toBe("appdb");
    expect(envPairs.get("PGSSLMODE")).toBe("require");
    expect(envPairs.get("PGCONNECT_TIMEOUT")).toBe("15");
    expect(envPairs.get("PGAPPNAME")).toBe(rawAppName);

    const uriBase = { host: parsed.host, port: parsed.port, database: parsed.database, searchParams: parsed.searchParams };
    const authUriStr = buildPostgresUri({ ...uriBase, user: "supabase_auth_admin", password: "authpw", extraParams: { search_path: "auth" } });
    const pgrstUriStr = buildPostgresUri({ ...uriBase, user: "authenticator", password: "restpw" });

    // SM4: query values are percent-encoded (%20 for space, %2B for '+', never form-urlencoded '+'),
    // so both libpq (RFC 3986 percent-decoding) and Go net/url.QueryUnescape recover the exact bytes.
    for (const uriStr of [authUriStr, pgrstUriStr]) {
      const rawQuery = uriStr.slice(uriStr.indexOf("?") + 1);
      const rawAppPair = rawQuery.split("&").find((segment) => segment.startsWith("application_name="));
      expect(rawAppPair).toBeDefined();
      const rawEncodedApp = rawAppPair!.slice("application_name=".length);
      expect(rawEncodedApp).not.toContain("+");
      expect(rawEncodedApp).toContain("%20");
      expect(rawEncodedApp).toContain("%2B");
      // Libpq RFC 3986 decode:
      expect(decodeURIComponent(rawEncodedApp)).toBe(rawAppName);
      // Go net/url.QueryUnescape decode ('+' -> space, then percent-decode):
      expect(decodeURIComponent(rawEncodedApp.replaceAll("+", " "))).toBe(rawAppName);
    }
    expect(authUriStr).toContain("search_path=auth");

    // Refuse every removed TLS key and forbidden libpq key with a fixed diagnostic that echoes no key/value.
    const secretPw = "ConflictPw!42";
    const secretUser = "caller_user_secret";
    const secretHost = "caller-host.internal.test";
    for (const forbidden of [
      "sslrootcert", "sslcert", "sslkey", "sslcrl", "sslcrldir", "sslnegotiation",
      "sslcompression", "sslcertmode", "sslsni", "ssl_min_protocol_version",
      "ssl_max_protocol_version", "channel_binding", "dbname", "host", "hostaddr",
      "port", "user", "password", "service", "options", "sslpassword", "search_path",
      "passfile", "target_session_attrs", "DBNAME", "canaryQueryKey99",
    ]) {
      const secretVal = `SecretVal_${forbidden}_99`;
      const badUrl = `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/postgres?sslmode=require&${forbidden}=${secretVal}`;
      let errMsg = "";
      try {
        parseDatabaseUrl(badUrl);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg, `expected fixed refusal for ${forbidden}`).toBe("database_url_invalid: unsupported URL query parameter");
      for (const leak of [secretVal, secretPw, secretUser, secretHost, badUrl]) {
        expect(errMsg).not.toContain(leak);
      }
    }

    // Refuse unsupported sslmode values without echoing the value.
    for (const badSslmode of ["prefer", "allow", "verify-ca", "verify-full", "REQUIRE", "", "canarySslMode"]) {
      let errMsg = "";
      try {
        parseDatabaseUrl(`postgresql://${secretUser}:${secretPw}@${secretHost}:5432/postgres?sslmode=${badSslmode}`);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg, `expected refusal for sslmode=${badSslmode}`).toBe("database_url_invalid: unsupported sslmode value");
      if (badSslmode) expect(errMsg).not.toContain(badSslmode);
      expect(errMsg).not.toContain(secretPw);
      expect(errMsg).not.toContain(secretHost);
    }

    // Refuse invalid connect_timeout, duplicate query keys, fragments, malformed percent-encoding, and bare query keys.
    expect(() => parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/db?connect_timeout=canary_bad")).toThrow(
      "database_url_invalid: invalid connect_timeout value",
    );
    expect(() => parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/db?sslmode=disable&sslmode=require")).toThrow(
      "database_url_invalid: duplicate URL query parameter",
    );
    expect(() => parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/db?sslmode=disable#canaryFrag")).toThrow(
      "database_url_invalid: URL fragment is not allowed",
    );
    expect(() => parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/db?application_name=%ZZ")).toThrow(
      "database_url_invalid: malformed percent-encoding in URL",
    );
    expect(() => parseDatabaseUrl("postgresql://postgres:pw@127.0.0.1:5432/db?sslmode")).toThrow(
      "database_url_invalid: malformed URL query parameter",
    );

    // Fail closed with fixed diagnostic if an unsupported parameter or sslmode is passed directly to buildPsqlArgs.
    expect(() => buildPsqlArgs({
      container: "c-supplied",
      user: "postgres",
      searchParams: new URLSearchParams({ dbname: "other_db" }),
    })).toThrow("database_url_invalid: unsupported URL query parameter");
    expect(() => buildPsqlArgs({
      container: "c-supplied",
      user: "postgres",
      sslmode: "verify-full",
    })).toThrow("database_url_invalid: unsupported sslmode value");

    // Redaction still strips raw and decoded passwords and URLs from runtime error output.
    const rawUrl = "postgresql://postgres:s3cr%40t!pw@db.example.test:5432/appdb?sslmode=require";
    const parsedForRedact = parseDatabaseUrl(rawUrl);
    const leaky = `failed connecting to ${rawUrl} with PGPASSWORD=s3cr@t!pw and raw s3cr%40t!pw`;
    const redacted = redactSensitiveText(leaky, parsedForRedact.secrets);
    expect(redacted).not.toContain("s3cr@t!pw");
    expect(redacted).not.toContain("s3cr%40t!pw");
    expect(redacted).not.toContain("db.example.test");
    expect(redacted).toContain("<redacted>");

    // Structural check: supplied mode passes parsed.searchParams to createDockerPsqlClient and buildPostgresUri.
    const suppliedFn = runnerSource.slice(
      runnerSource.indexOf("async function runSuppliedDatabaseMode"),
      runnerSource.indexOf("export async function main"),
    );
    expect(suppliedFn).toContain("createDockerPsqlClient({");
    expect(suppliedFn).toContain("searchParams: parsed.searchParams");
    expect(suppliedFn).not.toContain("sslmode: parsed.sslmode");
  });

  it("checks all 32 catalogues (J1) and derives existing-role checks from one constant covering bootstrap and migration-created roles including openlup_channel_purchase_writer (SM3)", () => {
    const expectedCatalogues = [
      "pg_class", "pg_proc", "pg_type", "pg_namespace", "pg_collation",
      "pg_operator", "pg_opclass", "pg_opfamily", "pg_amop", "pg_amproc",
      "pg_conversion", "pg_extension", "pg_language", "pg_cast",
      "pg_ts_config", "pg_ts_dict", "pg_ts_parser", "pg_ts_template",
      "pg_foreign_data_wrapper", "pg_foreign_server", "pg_user_mapping",
      "pg_event_trigger", "pg_publication", "pg_subscription",
      "pg_default_acl", "pg_policy", "pg_trigger", "pg_rewrite",
      "pg_constraint", "pg_statistic_ext", "pg_transform", "pg_largeobject_metadata",
    ];
    expect(EMPTY_DATABASE_CATALOGUES).toEqual(expectedCatalogues);
    expect(EMPTY_DATABASE_CATALOGUES).toHaveLength(32);
    for (const name of expectedCatalogues) {
      expect(EMPTY_DATABASE_CHECK_SQL).toContain(`SELECT '${name}' AS catalogue`);
      if (name === "pg_user_mapping") {
        expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_catalog.pg_user_mappings WHERE umid >= 16384");
      } else if (name === "pg_subscription") {
        expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_catalog.pg_subscription WHERE oid >= 16384 AND subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())");
      } else {
        expect(EMPTY_DATABASE_CHECK_SQL).toContain(`pg_catalog.${name} WHERE oid >= 16384`);
      }
    }

    const blocks = readGuideSqlBlocks();
    expect(extractBootstrapRoles(blocks["bootstrap-roles"])).toEqual(BOOTSTRAP_MANAGED_ROLES);
    expect(MANAGED_CLUSTER_ROLES).toEqual([
      ...BOOTSTRAP_MANAGED_ROLES,
      "openlup_channel_purchase_writer",
    ]);

    // Every CREATE ROLE in supabase/migrations/*.sql must be covered by MANAGED_CLUSTER_ROLES.
    const migrationRoles = new Set<string>();
    for (const file of readdirSync("supabase/migrations").filter((name) => name.endsWith(".sql")).sort()) {
      const sql = readFileSync(join("supabase/migrations", file), "utf8");
      for (const match of sql.matchAll(/\bCREATE\s+ROLE\s+"?([a-z0-9_]+)"?/giu)) {
        migrationRoles.add(match[1].toLowerCase());
      }
    }
    expect(migrationRoles.has("openlup_channel_purchase_writer")).toBe(true);
    for (const role of migrationRoles) {
      expect(MANAGED_CLUSTER_ROLES, `migration role ${role} missing from MANAGED_CLUSTER_ROLES`).toContain(role);
    }
    for (const role of MANAGED_CLUSTER_ROLES) {
      expect(EXISTING_MANAGED_ROLES_CHECK_SQL).toContain(`'${role}'`);
    }
  });

  it("asserts rolsuper/rolreplication/rolbypassrls false AND rolcreaterole/rolcreatedb true before any database change (SM2)", () => {
    expect(ADMIN_ROLE_ATTRIBUTES_CHECK_SQL).toContain("rolsuper");
    expect(ADMIN_ROLE_ATTRIBUTES_CHECK_SQL).toContain("rolreplication");
    expect(ADMIN_ROLE_ATTRIBUTES_CHECK_SQL).toContain("rolbypassrls");
    expect(ADMIN_ROLE_ATTRIBUTES_CHECK_SQL).toContain("rolcreaterole");
    expect(ADMIN_ROLE_ATTRIBUTES_CHECK_SQL).toContain("rolcreatedb");

    expect(() => assertSuppliedAdminRole("postgres|f|f|f|t|t")).not.toThrow();
    expect(() => assertSuppliedAdminRole("postgres|t|f|f|t|t")).toThrow(/admin_role_invalid.*rolsuper=false/u);
    expect(() => assertSuppliedAdminRole("postgres|f|t|f|t|t")).toThrow(/admin_role_invalid.*rolreplication=false/u);
    expect(() => assertSuppliedAdminRole("postgres|f|f|t|t|t")).toThrow(/admin_role_invalid.*rolbypassrls=false/u);
    expect(() => assertSuppliedAdminRole("postgres|f|f|f|f|t")).toThrow(/admin_role_invalid.*rolcreaterole=true/u);
    expect(() => assertSuppliedAdminRole("postgres|f|f|f|t|f")).toThrow(/admin_role_invalid.*rolcreatedb=true/u);
    expect(() => assertSuppliedAdminRole("other_admin|f|f|f|t|t")).toThrow(/admin_role_invalid.*must be postgres/u);
    expect(() => assertSuppliedAdminRole("postgres|f|f|f")).toThrow(/admin_role_invalid/u);
  });

  it("restores exact base password-grant access_token and refresh-grant refresh_token assertions (SM7)", () => {
    const uid = "11111111-2222-3333-4444-555555555555";
    expect(() => assertAuthGrantResponse({ user: { id: uid }, access_token: "a", refresh_token: "r" }, uid, "password grant")).not.toThrow();
    expect(() => assertAuthGrantResponse({ user: { id: uid }, refresh_token: "r" }, uid, "password grant")).toThrow(/password grant missing tokens/u);
    expect(() => assertAuthGrantResponse({ user: { id: uid }, access_token: "a" }, uid, "refresh grant")).toThrow(/refresh grant missing tokens/u);
    expect(() => assertAuthGrantResponse({ user: { id: "other" }, access_token: "a", refresh_token: "r" }, uid, "refresh grant")).toThrow(/refresh grant user mismatch/u);

    const witnessFn = runnerSource.slice(
      runnerSource.indexOf("async function runBypassAndServiceWitnesses"),
      runnerSource.indexOf("async function replayChainAndVerify"),
    );
    expect(witnessFn).toContain("assertAuthGrantResponse(passwordGrant, ownerUser.id");
    expect(witnessFn).toContain("assertAuthGrantResponse(refreshGrant, ownerUser.id");
  });

  it("refuses invalid CLI args and --database-url before any image, and resolves Auth/PostgREST only after emptiness, cluster-role, and admin-attribute checks pass (SM1)", async () => {
    const resolved: string[] = [];
    const pulled: string[] = [];
    const dockerCalls: string[][] = [];
    const failDeps = {
      readCiImage: (name: string) => {
        resolved.push(name);
        throw new Error(`unexpected readCiImage(${name})`);
      },
      pullWithRetry: async () => {
        pulled.push("pulled");
        throw new Error("unexpected pullWithRetry");
      },
      runSubprocess: (_command: string, args: string[]) => {
        dockerCalls.push(args);
        throw new Error("unexpected subprocess call");
      },
    };
    await expect(main(["--unknown"], failDeps)).rejects.toThrow("cli_invalid: unknown CLI option");
    await expect(main(["--database-url", "not-a-url"], failDeps)).rejects.toThrow("database_url_invalid: invalid PostgreSQL URL");
    await expect(main(["--provider-profile", "cloudsql"], failDeps)).rejects.toThrow("cli_invalid: cloudsql profile requires --database-url");
    await expect(main(["--provider-profile=cloudsql"], failDeps)).rejects.toThrow("cli_invalid: cloudsql profile requires --database-url");
    await expect(main(["--provider-profile=rds"], failDeps)).rejects.toThrow("cli_invalid: rds profile requires --database-url");
    expect(resolved).toEqual([]);
    expect(pulled).toEqual([]);
    expect(dockerCalls).toEqual([]);

    // Structural check: supplied mode resolves Auth and PostgREST only after emptiness, cluster-role, and admin checks,
    // and only installs pg_trgm after all three checks pass.
    const suppliedFn = runnerSource.slice(
      runnerSource.indexOf("async function runSuppliedDatabaseMode"),
      runnerSource.indexOf("export async function main"),
    );
    const emptinessIdx = suppliedFn.indexOf("EMPTY_DATABASE_CHECK_SQL");
    const clusterRolesIdx = suppliedFn.indexOf("EXISTING_MANAGED_ROLES_CHECK_SQL");
    const adminCheckIdx = suppliedFn.indexOf("ADMIN_ROLE_ATTRIBUTES_CHECK_SQL");
    const authResolveIdx = suppliedFn.indexOf('readCiImage("managed-services-auth")');
    const postgrestResolveIdx = suppliedFn.indexOf('readCiImage("managed-services-postgrest")');
    const createPgTrgmIdx = suppliedFn.indexOf("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    expect(emptinessIdx).toBeGreaterThan(0);
    expect(clusterRolesIdx).toBeGreaterThan(emptinessIdx);
    expect(adminCheckIdx).toBeGreaterThan(clusterRolesIdx);
    expect(authResolveIdx).toBeGreaterThan(adminCheckIdx);
    expect(postgrestResolveIdx).toBeGreaterThan(adminCheckIdx);
    expect(createPgTrgmIdx).toBeGreaterThan(adminCheckIdx);
  });

  it("enforces single-segment URL path and ^[A-Za-z_][A-Za-z0-9_-]{0,62}$ database name shape after percent-decoding and feeds PGDATABASE and service URIs (SM9)", async () => {
    expect(DATABASE_NAME_PATTERN.source).toBe("^[A-Za-z_][A-Za-z0-9_-]{0,62}$");

    // Valid shapes at boundaries and after percent-decoding.
    const maxLenDb = `A${"b0_-".repeat(15)}cd`;
    expect(maxLenDb).toHaveLength(63);
    for (const [rawSegment, expectedDb] of [
      ["a", "a"],
      ["_", "_"],
      ["postgres", "postgres"],
      ["_App_DB-09", "_App_DB-09"],
      ["%5FApp_%44B%2D09", "_App_DB-09"],
      [maxLenDb, maxLenDb],
    ]) {
      const parsed = parseDatabaseUrl(`postgresql://postgres:pw@127.0.0.1:5432/${rawSegment}?sslmode=disable`);
      expect(parsed.database).toBe(expectedDb);

      const psqlArgs = buildPsqlArgs({
        container: "c-sm9",
        host: parsed.host,
        port: parsed.port,
        database: parsed.database,
        searchParams: parsed.searchParams,
        user: parsed.user,
        password: parsed.password,
      });
      expect(psqlArgs).toContain(`PGDATABASE=${expectedDb}`);
      expect(psqlArgs).not.toContain("-d");

      const uriBase = { host: parsed.host, port: parsed.port, database: parsed.database, searchParams: parsed.searchParams };
      expect(buildPostgresUri({ ...uriBase, user: "supabase_auth_admin", password: "apw", extraParams: { search_path: "auth" } }))
        .toBe(`postgres://supabase_auth_admin:apw@127.0.0.1:5432/${expectedDb}?sslmode=disable&search_path=auth`);
      expect(buildPostgresUri({ ...uriBase, user: "authenticator", password: "rpw" }))
        .toBe(`postgres://authenticator:rpw@127.0.0.1:5432/${expectedDb}?sslmode=disable`);
    }

    const secretUser = "sm9_secret_user";
    const secretPw = "Sm9Secret!Pw";
    const secretHost = "sm9-secret-host.internal.test";

    // Reject missing, empty, multi-segment, trailing-slash, double-slash, and dot-segment URL paths with fixed diagnostic.
    const badPathUrls = [
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432?sslmode=disable`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432//canary_db`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/canary_db/`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/canary_a/canary_b`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/canary_a/../canary_b`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/./canary_b`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/..`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/.`,
      `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/%2e%2e`,
    ];
    for (const badUrl of badPathUrls) {
      let errMsg = "";
      try {
        parseDatabaseUrl(badUrl);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg, `expected single-segment refusal for ${badUrl}`).toBe("database_url_invalid: URL path must be a single segment");
      for (const leak of [secretUser, secretPw, secretHost, "canary_db", "canary_a", "canary_b", badUrl]) {
        expect(errMsg).not.toContain(leak);
      }
    }

    // Reject disallowed decoded database names with fixed diagnostic and no caller text.
    const overLenDb = `a${"b".repeat(63)}`;
    expect(overLenDb).toHaveLength(64);
    const badDbSegments = [
      "1canary",
      "-canary",
      overLenDb,
      "supplied_eq=literal",
      "canary%3Dval",
      "canary%2Fsub",
      "canary%20space",
      "canary.dot",
      "canary;semi",
      "canary'quote",
      "canary%09tab",
      "canary%C4%85",
    ];
    for (const badSegment of badDbSegments) {
      const badUrl = `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/${badSegment}?sslmode=disable`;
      let errMsg = "";
      try {
        parseDatabaseUrl(badUrl);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg, `expected invalid database name refusal for ${badSegment}`).toBe("database_url_invalid: invalid database name");
      for (const leak of [secretUser, secretPw, secretHost, badSegment, "canary", "supplied_eq", badUrl]) {
        expect(errMsg).not.toContain(leak);
      }
    }

    // Reject percent-encoded NUL in database name without leaking caller text.
    expect(() => parseDatabaseUrl(`postgresql://${secretUser}:${secretPw}@${secretHost}:5432/canary%00db`)).toThrow(
      "database_url_invalid: control characters are not allowed in URL",
    );

    // Fail-closed validation in buildPostgresUri and buildPsqlArgs.
    for (const badDb of ["", "1bad", "-bad", overLenDb, "a/b", "supplied_eq=literal"]) {
      expect(() => buildPostgresUri({ user: "authenticator", password: "pw", host: "127.0.0.1", port: 5432, database: badDb })).toThrow(
        "database_url_invalid: invalid database name",
      );
      expect(() => buildPsqlArgs({ container: "c1", user: "postgres", database: badDb })).toThrow(
        "database_url_invalid: invalid database name",
      );
    }

    // Refuses before resolving or pulling any image when invoked via main().
    const resolved: string[] = [];
    await expect(
      main(["--database-url", `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/a/b`], {
        readCiImage: (name: string) => {
          resolved.push(name);
          throw new Error(`unexpected readCiImage(${name})`);
        },
        pullWithRetry: async () => {
          throw new Error("unexpected pullWithRetry");
        },
      }),
    ).rejects.toThrow("database_url_invalid: URL path must be a single segment");
    expect(resolved).toEqual([]);
  });

  it("reports supplied-mode runtime subprocess failures with fixed step-named diagnostics and exit status, never command args, env, or captured output (SM10)", async () => {
    expect(formatSuppliedSubprocessFailure("emptiness check", { status: 2, stderr: "leaky stderr" }, { isPsql: true }))
      .toBe("supplied database: connection failed during emptiness check (exit 2)");
    expect(formatSuppliedSubprocessFailure("emptiness check", { status: 3, stderr: "leaky stderr" }, { isPsql: true }))
      .toBe("supplied database: subprocess failed during emptiness check (exit 3)");
    expect(formatSuppliedSubprocessFailure("auth migrate", { status: 125, stdout: "leaky stdout" }))
      .toBe("supplied database: subprocess failed during auth migrate (exit 125)");
    expect(formatSuppliedSubprocessFailure("auth migrate", { status: null, signal: "SIGKILL" }))
      .toBe("supplied database: subprocess failed during auth migrate (signal SIGKILL)");
    expect(formatSuppliedSubprocessFailure("docker network creation", { status: null, error: new Error("spawn docker ENOENT secret-canary") }))
      .toBe("supplied database: subprocess failed during docker network creation (exit unknown)");

    const secretUser = "sm10_admin_user";
    const secretPw = "Sm10S3cret!Pass";
    const secretHost = "sm10-db-host.internal.test";
    const secretApp = "sm10_canary_app_name";
    const secretDb = "sm10_target_db";
    const suppliedUrl = `postgresql://${secretUser}:${secretPw}@${secretHost}:5432/${secretDb}?sslmode=require&connect_timeout=12&application_name=${secretApp}`;
    const leakyStderr = `FATAL: connection to ${secretHost} as ${secretUser} failed; PGAPPNAME=${secretApp} STDERR_CANARY_TOKEN`;
    const leakyStdout = `STDOUT_CANARY_TOKEN ${secretDb} ${secretPw}`;
    const canaries = [
      secretUser,
      secretPw,
      secretHost,
      secretApp,
      secretDb,
      suppliedUrl,
      "STDERR_CANARY_TOKEN",
      "STDOUT_CANARY_TOKEN",
      "PGDATABASE",
      "PGAPPNAME",
      "PGSSLMODE",
      "PGCONNECT_TIMEOUT",
      "GOTRUE_DB_DATABASE_URL",
      "GOTRUE_JWT_SECRET",
      "docker exec",
      "docker run",
      "docker network create",
      "openlup-managed-services-",
    ];

    const assertNoLeaks = (message: string) => {
      for (const canary of canaries) {
        expect(message, `diagnostic leaked ${canary}`).not.toContain(canary);
      }
    };

    const baseDeps = {
      readCiImage: (name: string) => ({ name, tag: "v1.0.0", digest: "sha256:test" }),
      pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
      readManagedMigrationChain: () => [{ name: "0001_init.sql", sql: "SELECT 1;" }],
    };

    // Helper that succeeds through container start/inspect and lets each case fail a chosen step.
    const makeSubprocessStub = (onExec: (args: string[], options: { input?: string }) => { status: number | null; stdout?: string; stderr?: string; signal?: string | null; error?: Error }) =>
      (_command: string, args: string[], options: { input?: string } = {}) => {
        if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
        if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
        if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
        if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
        return onExec(args, options);
      };

    // Case 1: psql connection failure (exit 2) during emptiness check.
    let errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub(() => ({ status: 2, stdout: leakyStdout, stderr: leakyStderr })),
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: connection failed during emptiness check (exit 2)");
    assertNoLeaks(errMsg);

    // Case 2: psql SQL error (exit 3) during existing cluster roles check.
    errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((_args, options) => {
          if (options.input === EMPTY_DATABASE_CHECK_SQL) return { status: 0, stdout: "", stderr: "" };
          return { status: 3, stdout: leakyStdout, stderr: leakyStderr };
        }),
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: subprocess failed during existing cluster roles check (exit 3)");
    assertNoLeaks(errMsg);

    // Case 3: psql failure (exit 3) during administrator role attributes check.
    errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((_args, options) => {
          if (options.input === EMPTY_DATABASE_CHECK_SQL || options.input === EXISTING_MANAGED_ROLES_CHECK_SQL) {
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 3, stdout: leakyStdout, stderr: leakyStderr };
        }),
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: subprocess failed during administrator role attributes check (exit 3)");
    assertNoLeaks(errMsg);

    // Case 4: auth migrate container fails (exit 125) with secret DB URL and JWT secret in docker run args.
    errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((args, options) => {
          if (args[0] === "run" && args.includes("migrate")) {
            return { status: 125, stdout: leakyStdout, stderr: leakyStderr };
          }
          if (options.input === EMPTY_DATABASE_CHECK_SQL || options.input === EXISTING_MANAGED_ROLES_CHECK_SQL) {
            return { status: 0, stdout: "", stderr: "" };
          }
          if (options.input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) {
            return { status: 0, stdout: "postgres|f|f|f|t|t\n", stderr: "" };
          }
          if (options.input?.includes("pg_extension")) {
            return { status: 0, stdout: "public\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }),
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: subprocess failed during auth migrate (exit 125)");
    assertNoLeaks(errMsg);

    // Case 5: docker network creation spawn error (status null, leaky error.message).
    errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        runSubprocess: (_command: string, args: string[]) => {
          if (args[0] === "network" && args[1] === "create") {
            return { status: null, stdout: "", stderr: "", error: new Error(`spawn docker ENOENT ${leakyStderr}`) };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: subprocess failed during docker network creation (exit unknown)");
    assertNoLeaks(errMsg);

    // Case 6: image pull failure in supplied mode reports fixed step diagnostic + exit status, never pull args/stderr.
    errMsg = "";
    try {
      await main(["--database-url", suppliedUrl], {
        ...baseDeps,
        pullWithRetry: async () => {
          const pullErr = Object.assign(new Error(`Command failed: docker pull ${leakyStderr}`), { code: 1 });
          throw pullErr;
        },
      });
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toBe("supplied database: subprocess failed during postgres client image pull (exit 1)");
    assertNoLeaks(errMsg);

    // Case 7: cleanup subprocess failure in supplied mode logs fixed diagnostic + exit status, never raw stderr.
    const loggedErrors: string[] = [];
    const origConsoleError = console.error;
    const origExitCode = process.exitCode;
    console.error = (...parts: unknown[]) => {
      loggedErrors.push(parts.map(String).join(" "));
    };
    try {
      await expect(
        main(["--database-url", suppliedUrl], {
          ...baseDeps,
          runSubprocess: (_command: string, args: string[]) => {
            if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net\n", stderr: "" };
            if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
            if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
            if (args[0] === "exec") return { status: 2, stdout: leakyStdout, stderr: leakyStderr };
            if (args[0] === "rm") return { status: 1, stdout: "", stderr: leakyStderr };
            if (args[0] === "network" && args[1] === "rm") return { status: 1, stdout: "", stderr: leakyStderr };
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow("supplied database: connection failed during emptiness check (exit 2)");
    } finally {
      console.error = origConsoleError;
      process.exitCode = origExitCode;
    }
    const cleanupOutput = loggedErrors.join(NL);
    expect(cleanupOutput).toContain("supplied database: subprocess failed during container cleanup (exit 1)");
    expect(cleanupOutput).toContain("supplied database: subprocess failed during network cleanup (exit 1)");
    assertNoLeaks(cleanupOutput);
  });

  it("keeps fixed supplied-mode diagnostics intact when password is a single character or matches a step name, while still redacting non-fixed errors (SM11)", async () => {
    const baseDeps = {
      readCiImage: (name: string) => ({ name, tag: "v1.0.0", digest: "sha256:test" }),
      pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
      readManagedMigrationChain: () => [{ name: "0001_init.sql", sql: "SELECT 1;" }],
    };

    const makeSubprocessStub = (onExec: (args: string[], options: { input?: string }) => { status: number | null; stdout?: string; stderr?: string; signal?: string | null; error?: Error }) =>
      (_command: string, args: string[], options: { input?: string } = {}) => {
        if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
        if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
        if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
        if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
        return onExec(args, options);
      };

    // One-character password "2" must not corrupt "(exit 2)" in fixed diagnostics.
    await expect(
      main(["--database-url", "postgresql://postgres:2@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub(() => ({ status: 2, stdout: "", stderr: "FATAL: password auth failed" })),
      }),
    ).rejects.toThrow("supplied database: connection failed during emptiness check (exit 2)");

    // Password equal to a step name ("emptiness check") must not corrupt the fixed diagnostic.
    await expect(
      main(["--database-url", "postgresql://postgres:emptiness%20check@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub(() => ({ status: 2, stdout: "", stderr: "FATAL: password auth failed" })),
      }),
    ).rejects.toThrow("supplied database: connection failed during emptiness check (exit 2)");

    // One-character password "1" and step-name password "container cleanup" must not corrupt cleanup diagnostics.
    for (const encodedPassword of ["1", "container%20cleanup"]) {
      const loggedErrors: string[] = [];
      const origConsoleError = console.error;
      const origExitCode = process.exitCode;
      console.error = (...parts: unknown[]) => {
        loggedErrors.push(parts.map(String).join(" "));
      };
      try {
        await expect(
          main(["--database-url", `postgresql://postgres:${encodedPassword}@db.internal.test:5432/appdb?sslmode=require`], {
            ...baseDeps,
            runSubprocess: (_command: string, args: string[]) => {
              if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net\n", stderr: "" };
              if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
              if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
              if (args[0] === "exec") return { status: 2, stdout: "", stderr: "STDERR_CANARY" };
              if (args[0] === "rm") return { status: 1, stdout: "", stderr: "STDERR_CANARY" };
              if (args[0] === "network" && args[1] === "rm") return { status: 1, stdout: "", stderr: "STDERR_CANARY" };
              return { status: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow("supplied database: connection failed during emptiness check (exit 2)");
      } finally {
        console.error = origConsoleError;
        process.exitCode = origExitCode;
      }
      const cleanupOutput = loggedErrors.join(NL);
      expect(cleanupOutput).toContain("supplied database: subprocess failed during container cleanup (exit 1)");
      expect(cleanupOutput).toContain("supplied database: subprocess failed during network cleanup (exit 1)");
      expect(cleanupOutput).not.toContain("<redacted>");
      expect(cleanupOutput).not.toContain("STDERR_CANARY");
    }

    // Constant refusal diagnostics (emptiness, cluster roles, admin role) stay intact when password matches a constant token.
    await expect(
      main(["--database-url", "postgresql://postgres:pg_collation@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((_args, options) => {
          if (options.input === EMPTY_DATABASE_CHECK_SQL) return { status: 0, stdout: "pg_collation\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        }),
      }),
    ).rejects.toThrow("database_not_empty: refused --database-url because database already contains user objects in catalogues (pg_collation); the mode needs a fresh, disposable instance");

    await expect(
      main(["--database-url", "postgresql://postgres:postgres@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((_args, options) => {
          if (options.input === EMPTY_DATABASE_CHECK_SQL || options.input === EXISTING_MANAGED_ROLES_CHECK_SQL) {
            return { status: 0, stdout: "", stderr: "" };
          }
          if (options.input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) {
            return { status: 0, stdout: "other_admin|f|f|f|t|t\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }),
      }),
    ).rejects.toThrow("admin_role_invalid: connecting role must be postgres");

    // Non-fixed runtime errors still redact secrets.
    const secretPw = "fixture-password";
    let nonFixedErr = "";
    try {
      await main(["--database-url", `postgresql://postgres:${secretPw}@db.internal.test:5432/appdb?sslmode=require`], {
        ...baseDeps,
        runSubprocess: makeSubprocessStub((_args, options) => {
          if (options.input === EMPTY_DATABASE_CHECK_SQL || options.input === EXISTING_MANAGED_ROLES_CHECK_SQL) {
            return { status: 0, stdout: "", stderr: "" };
          }
          if (options.input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) {
            return { status: 0, stdout: "postgres|f|f|f|t|t\n", stderr: "" };
          }
          if (options.input?.includes("pg_extension")) {
            return { status: 0, stdout: `bad_schema_${secretPw}\n`, stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }),
      });
    } catch (error) {
      nonFixedErr = error instanceof Error ? error.message : String(error);
    }
    expect(nonFixedErr).toContain("pg_trgm_wrong_schema:");
    expect(nonFixedErr).toContain("<redacted>");
    expect(nonFixedErr).not.toContain(secretPw);
  });

  it("carries the last pull attempt exit status or signal when pullWithRetry exhausts all pull attempts (SM11)", async () => {
    const testPin = (name: string) => ({
      name,
      repository: `openlup/${name}`,
      tag: "17.6",
      digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      sources: [`ghcr.io/openlup/${name}`, `docker.io/library/${name}`],
    });

    const makeExhaustedIo = (pullErrors: Array<Error & { code?: number | null; signal?: string | null; killed?: boolean }>) => {
      let pullIndex = 0;
      let tick = 0;
      return {
        exec: async (args: string[]) => {
          if (args[0] === "image" && args[1] === "inspect") {
            throw Object.assign(new Error("Error: No such image"), { code: 1, stderr: "No such image" });
          }
          if (args[0] === "pull") {
            const next = pullErrors[Math.min(pullIndex, pullErrors.length - 1)];
            pullIndex += 1;
            throw next;
          }
          return "";
        },
        sleep: async () => {},
        now: () => {
          tick += 10;
          return tick;
        },
      };
    };

    // Exhausted pull with exit 1 across all sources/attempts reports exit 1 even when password is "1" or the step name.
    for (const encodedPassword of ["1", "postgres%20client%20image%20pull"]) {
      let errMsg = "";
      try {
        await main(["--database-url", `postgresql://postgres:${encodedPassword}@db.internal.test:5432/appdb?sslmode=require`], {
          readCiImage: testPin,
          imageIo: makeExhaustedIo([
            Object.assign(new Error("503 Service Unavailable PULL_CANARY"), { code: 1, stderr: "503 Service Unavailable PULL_CANARY" }),
          ]),
        });
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg).toBe("supplied database: subprocess failed during postgres client image pull (exit 1)");
      expect(errMsg).not.toContain("PULL_CANARY");
    }

    // Multiple pull attempts with different exit statuses report the last attempt's exit status.
    await expect(
      main(["--database-url", "postgresql://postgres:125@db.internal.test:5432/appdb?sslmode=require"], {
        readCiImage: testPin,
        imageIo: makeExhaustedIo([
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("503 Service Unavailable"), { code: 125 }),
        ]),
      }),
    ).rejects.toThrow("supplied database: subprocess failed during postgres client image pull (exit 125)");

    // Last pull attempt terminated by timeout signal reports that signal.
    await expect(
      main(["--database-url", "postgresql://postgres:SIGTERM@db.internal.test:5432/appdb?sslmode=require"], {
        readCiImage: testPin,
        imageIo: makeExhaustedIo([
          Object.assign(new Error("503 Service Unavailable"), { code: 1 }),
          Object.assign(new Error("Command timed out"), { code: null, signal: "SIGTERM", killed: true }),
        ]),
      }),
    ).rejects.toThrow("supplied database: subprocess failed during postgres client image pull (signal SIGTERM)");

    // Auth image pull exhaustion after preflight checks also reports exit 1.
    await expect(
      main(["--database-url", "postgresql://postgres:auth%20image%20pull@db.internal.test:5432/appdb?sslmode=require"], {
        readCiImage: testPin,
        imageIo: {
          exec: async (args: string[]) => {
            if (args[0] === "image" && args[1] === "inspect") {
              if (args[2]?.includes("install-proof-postgres")) {
                return JSON.stringify([`ghcr.io/openlup/install-proof-postgres@${testPin("install-proof-postgres").digest}`]);
              }
              throw Object.assign(new Error("Error: No such image"), { code: 1, stderr: "No such image" });
            }
            if (args[0] === "pull") {
              throw Object.assign(new Error("503 Service Unavailable AUTH_CANARY"), { code: 1, stderr: "503 Service Unavailable AUTH_CANARY" });
            }
            return "";
          },
          sleep: async () => {},
          now: () => 10,
        },
        runSubprocess: (_command: string, args: string[], options: { input?: string } = {}) => {
          if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
          if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
          if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
          if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
          if (options.input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) return { status: 0, stdout: "postgres|f|f|f|t|t\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow("supplied database: subprocess failed during auth image pull (exit 1)");
  });

  function bypassWitnessFixture() {
    const baseDeps = {
      readCiImage: testPinWithInventory,
      pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
      readManagedMigrationChain: () => [{ name: "0001_init.sql", sql: "SELECT 1;" }],
    };

    const makeRefusalWitnessSubprocess = (
      overrides: Partial<Record<"gap" | "malformed-false" | "malformed-true" | "restrictive" | "two-hop", { status: number | null; stdout?: string; stderr?: string; signal?: string | null; error?: Error }>> = {},
      { adminCount = 0, serviceCount = 0, emailAllowed = false, adminRls = "t|f|f", runtimeRdsMember = false } = {},
    ) => {
      let fixApplied = false;
      return (_command: string, args: string[], options: { input?: string } = {}) => {
        if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
        if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
        if (args[0] === "run" && args.includes("migrate")) return { status: 0, stdout: "", stderr: "" };
        if (args[0] === "run" && args.includes("PGRST_DB_SCHEMAS=public")) return { status: 17, stdout: "", stderr: "" };
        if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
        if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
        const input = options.input ?? "";
        if (input.includes("auth.schema_migrations")) return { status: 0, stdout: AUTH_LEDGER_FIXTURE, stderr: "" };
        if (input === EMPTY_DATABASE_CHECK_SQL || input === EXISTING_MANAGED_ROLES_CHECK_SQL) {
          return { status: 0, stdout: "", stderr: "" };
        }
        if (input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) return { status: 0, stdout: "postgres|f|f|f|t|t\n", stderr: "" };
        if (input.includes("pg_extension")) return { status: 0, stdout: "public\n", stderr: "" };
        if (input.includes("to_regnamespace('openlup_admin') IS NULL")) return { status: 0, stdout: "t\n", stderr: "" };
        if (input.includes("DELETE FROM openlup_admin.bypass_role")) return { status: 0, stdout: "0\n0\n", stderr: "" };
        if (input.includes("INSERT INTO public.notification_recipients")) {
          return { status: 0, stdout: "00000000-0000-0000-0000-000000000001\n00000000-0000-0000-0000-000000000002\n", stderr: "" };
        }
        if (input.includes("pg_catalog.pg_has_role(runtime.oid, rds.oid, 'MEMBER')")) {
          expect(input).toContain("('authenticator', 'anon', 'authenticated', 'service_role', 'supabase_auth_admin')");
          return { status: 0, stdout: runtimeRdsMember ? "t\n" : "f\n", stderr: "" };
        }
        if (input.includes("pg_catalog.row_security_active('public.notification_recipients'::regclass)")) {
          expect(input).toContain("pg_catalog.pg_has_role(admin.oid, rds.oid, 'MEMBER')");
          expect(input).toContain("admin.rolbypassrls");
          return { status: 0, stdout: `${adminRls}${NL}`, stderr: "" };
        }
        if (input.includes("SELECT count(*) FROM public.notification_recipients")) {
          return { status: 0, stdout: `${fixApplied ? 2 : adminCount}${NL}`, stderr: "" };
        }
        if (input.includes("SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients")) {
          return { status: 0, stdout: `${fixApplied ? 2 : serviceCount}${NL}`, stderr: "" };
        }
        if (input.includes("communication_evaluate_email_policy")) {
          return {
            status: 0,
            stdout: fixApplied || emailAllowed ? '{"allowed":true,"reason":"allowed"}\n' : '{"allowed":false,"reason":"admin_recipient_inactive"}\n',
            stderr: "",
          };
        }
        if (input.trim() === "SELECT openlup_admin.apply_bypass_policies(true);") {
          fixApplied = true;
          return { status: 0, stdout: "", stderr: "" };
        }
        if (input.includes("witness_guarded_rls")) {
          return { status: 0, stdout: "openlup_bypass_postgres,openlup_bypass_service_role\n", stderr: "" };
        }
        if (input.includes("DROP POLICY openlup_bypass_service_role") && !input.includes("CREATE POLICY openlup_bypass_service_role")) {
          return overrides.gap ?? { status: 3, stdout: "", stderr: "ERROR: missing bypass policy openlup_bypass_service_role on public.notification_recipients" };
        }
        if (input.includes("CREATE POLICY openlup_bypass_service_role") && input.includes("apply_bypass_policies(false)")) {
          return overrides["malformed-false"] ?? { status: 3, stdout: "", stderr: "ERROR: malformed bypass policy openlup_bypass_service_role on public.notification_recipients: USING is false, expected true" };
        }
        if (input.includes("CREATE POLICY openlup_bypass_service_role") && input.includes("apply_bypass_policies(true)")) {
          return overrides["malformed-true"] ?? { status: 3, stdout: "", stderr: "ERROR: malformed bypass policy openlup_bypass_service_role on public.notification_recipients: USING is false, expected true" };
        }
        if (input.includes("witness_restrictive_auth")) {
          return overrides.restrictive ?? { status: 3, stdout: "", stderr: "ERROR: restrictive policies witness_restrictive_auth, witness_restrictive_public" };
        }
        if (input.includes("witness_hop_one")) {
          return overrides["two-hop"] ?? { status: 3, stdout: "", stderr: "ERROR: inheriting roles witness_hop_one, witness_hop_two" };
        }
        return { status: 0, stdout: "", stderr: "" };
      };
    };
    return { baseDeps, makeRefusalWitnessSubprocess };
  }

  it("checks the RDS administrator exemption, runtime isolation and bypass policy repair before starting services", async () => {
    const { baseDeps, makeRefusalWitnessSubprocess } = bypassWitnessFixture();
    const measured = { adminCount: 2, adminRls: "f|t|f", emailAllowed: true };
    const runWitness = (observations = {}, profileArgs = ["--provider-profile", "rds"]) => main([
      "--database-url", "postgresql://postgres:fixture-pw@db.internal.test:5432/appdb?sslmode=require", ...profileArgs,
    ], { ...baseDeps, runSubprocess: makeRefusalWitnessSubprocess({}, { ...measured, ...observations }) });

    // The fixture stops at PostgREST start, after fix mode, post-fix checks, planted defects and Auth start.
    await expect(runWitness()).rejects.toThrow("supplied database: subprocess failed during postgrest container start (exit 17)");
    await expect(runWitness({ runtimeRdsMember: true })).rejects.toThrow("rds_runtime_role_unsafe: revoke direct or indirect rds_superuser membership");
    await expect(runWitness({ adminCount: 0 })).rejects.toThrow("expected pre-fix RDS administrator notification_recipients count 2");
    for (const adminRls of ["t|t|f", "f|f|f", "f|t|t"]) {
      await expect(runWitness({ adminRls })).rejects.toThrow("rds_admin_rls_mismatch");
    }
    await expect(runWitness({ serviceCount: 2 })).rejects.toThrow("expected pre-fix service_role clients count to differ from 2");
    await expect(runWitness({ emailAllowed: false })).rejects.toThrow("unexpected pre-fix eval");
    await expect(runWitness({}, [])).rejects.toThrow("rds_profile_required: postgres is exempt from row security through rds_superuser; run with --provider-profile rds");
    await expect(runWitness({ adminRls: "f|f|f" }, [])).rejects.toThrow("expected pre-fix owner notification_recipients count to differ from 2");
  });

  it("reports the psql exit status when a supplied-mode refusal witness fails for an unexpected reason (SM11)", async () => {
    const { baseDeps, makeRefusalWitnessSubprocess } = bypassWitnessFixture();

    // Unexpected SQL error (psql exit 3) during planted gap witness reports exit 3 even with password "3" or step name.
    for (const encodedPassword of ["3", "planted%20gap%20witness"]) {
      let errMsg = "";
      try {
        await main(["--database-url", `postgresql://postgres:${encodedPassword}@db.internal.test:5432/appdb?sslmode=require`], {
          ...baseDeps,
          runSubprocess: makeRefusalWitnessSubprocess({
            gap: { status: 3, stdout: "", stderr: "ERROR: permission denied LEAK_CANARY_TOKEN" },
          }),
        });
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg).toBe("supplied database: planted gap witness did not report missing bypass policy (exit 3)");
      expect(errMsg).not.toContain("LEAK_CANARY_TOKEN");
    }

    // Connection failure (psql exit 2) during planted malformed policy witness (fix=false) reports exit 2 with password "2".
    await expect(
      main(["--database-url", "postgresql://postgres:2@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeRefusalWitnessSubprocess({
          "malformed-false": { status: 2, stdout: "", stderr: "psql: error: connection lost" },
        }),
      }),
    ).rejects.toThrow("supplied database: connection failed during planted malformed policy witness (fix=false) (exit 2)");

    // Unexpected SQL error (psql exit 3) during malformed (fix=true) reports exit 3, and password "false" does not corrupt fix=false matching.
    await expect(
      main(["--database-url", "postgresql://postgres:false@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeRefusalWitnessSubprocess({
          "malformed-true": { status: 3, stdout: "", stderr: "ERROR: unrelated failure" },
        }),
      }),
    ).rejects.toThrow("supplied database: planted malformed policy witness (fix=true) did not match expected diagnostic (exit 3)");

    // Fatal psql error (exit 1) during planted restrictive policy witness reports exit 1.
    await expect(
      main(["--database-url", "postgresql://postgres:1@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeRefusalWitnessSubprocess({
          restrictive: { status: 1, stdout: "", stderr: "psql: fatal error" },
        }),
      }),
    ).rejects.toThrow("supplied database: subprocess failed during planted restrictive policy witness (exit 1)");

    // Unexpected success (exit 0) and unexpected SQL error (exit 3) during planted two-hop role witness report their exit statuses.
    await expect(
      main(["--database-url", "postgresql://postgres:0@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeRefusalWitnessSubprocess({
          "two-hop": { status: 0, stdout: "", stderr: "" },
        }),
      }),
    ).rejects.toThrow("supplied database: expected psql statement to fail during planted two-hop role witness (exit 0)");

    await expect(
      main(["--database-url", "postgresql://postgres:3@db.internal.test:5432/appdb?sslmode=require"], {
        ...baseDeps,
        runSubprocess: makeRefusalWitnessSubprocess({
          "two-hop": { status: 3, stdout: "", stderr: "ERROR: unrelated failure" },
        }),
      }),
    ).rejects.toThrow("supplied database: planted two-hop role witness did not match expected diagnostic (exit 3)");
  });

  it("stops with the fixed invalid-inspection diagnostic when docker inspect returns non-array JSON such as {\"Type\":\"volume\"} before any SQL runs (R4A-1/R4B-1)", async () => {
    const inspectStub = (stdout: string) => (_command: string, args: string[]) => {
      if (args[0] === "inspect") return { status: 0, stdout, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };

    // Non-supplied mode stops on non-array JSON (including {"Type":"volume"}) instead of treating it as [].
    for (const nonArrayStdout of ['{"Type":"volume"}\n', "null\n", "123\n", '"[]"\n']) {
      expect(() =>
        assertNoVolumeMounts("c-non-supplied", "postgres (replay)", {
          suppliedMode: false,
          runSubprocess: inspectStub(nonArrayStdout),
        }),
      ).toThrow(TypeError);
    }
    expect(() =>
      assertNoVolumeMounts("c-non-supplied", "postgres (replay)", {
        suppliedMode: false,
        runSubprocess: inspectStub('[{"Type":"volume"}]\n'),
      }),
    ).toThrow(/expected zero Docker volumes on postgres \(replay\) container c-non-supplied/u);
    expect(() =>
      assertNoVolumeMounts("c-non-supplied", "postgres (replay)", {
        suppliedMode: false,
        runSubprocess: inspectStub('[{"Type":"tmpfs"}]\n'),
      }),
    ).not.toThrow();

    // Supplied mode stops with the exact fixed invalid-inspection diagnostic on {"Type":"volume"} and other non-array JSON,
    // before any SQL (docker exec) runs, and preserves the fixed diagnostic even when password equals the step name.
    for (const badStdout of ['{"Type":"volume"}\n', "null\n", "42\n", "not-json\n"]) {
      let execCalls = 0;
      let errMsg = "";
      try {
        await main(
          ["--database-url", "postgresql://postgres:psql%20client%20container%20inspection@db.internal.test:5432/appdb?sslmode=require"],
          {
            readCiImage: (name: string) => ({ name, tag: "v1.0.0", digest: "sha256:test" }),
            pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
            runSubprocess: (_command: string, args: string[]) => {
              if (args[0] === "exec") {
                execCalls += 1;
                return { status: 0, stdout: "", stderr: "" };
              }
              if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
              if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
              if (args[0] === "inspect") return { status: 0, stdout: badStdout, stderr: "" };
              if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
              return { status: 0, stdout: "", stderr: "" };
            },
          },
        );
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg).toBe("supplied database: invalid inspection output during psql client container inspection");
      expect(errMsg).not.toContain('{"Type":"volume"}');
      expect(execCalls).toBe(0);
    }

    // Valid array with a volume mount still stops with the unexpected-volume fixed diagnostic before any SQL runs.
    let volumeExecCalls = 0;
    await expect(
      main(["--database-url", "postgresql://postgres:secret@db.internal.test:5432/appdb?sslmode=require"], {
        readCiImage: (name: string) => ({ name, tag: "v1.0.0", digest: "sha256:test" }),
        pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
        runSubprocess: (_command: string, args: string[]) => {
          if (args[0] === "exec") {
            volumeExecCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net-id\n", stderr: "" };
          if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
          if (args[0] === "inspect") return { status: 0, stdout: '[{"Type":"volume"}]\n', stderr: "" };
          if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm")) return { status: 0, stdout: "", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow("supplied database: unexpected Docker volume mount during psql client container inspection");
    expect(volumeExecCalls).toBe(0);
  });

  it("pins Cloud SQL envelope digests and replacement count, keeps stock replay byte-identical, refuses drift before writes, and documents the profile (D1-D4)", async () => {
    const committedSql = readFileSync(CLOUDSQL_ENVELOPE_ADAPTATION.migrationPath, "utf8");
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    expect(sha256(committedSql)).toBe(CLOUDSQL_ENVELOPE_ADAPTATION.sourceSha256);

    const chain = [{ name: "0001_first.sql", sql: "SELECT 1;" }, { name: CLOUDSQL_ENVELOPE_ADAPTATION.migrationName, sql: committedSql }];
    const stockResult = applyProviderProfileToMigrations(chain, "stock");
    expect(stockResult).toEqual({ migrations: chain, adaptation: null });
    expect(stockResult.migrations[1].sql).toBe(committedSql);

    const cloudSqlResult = applyProviderProfileToMigrations(chain, "cloudsql");
    expect(cloudSqlResult.adaptation).toEqual({
      path: CLOUDSQL_ENVELOPE_ADAPTATION.migrationPath, ordinal: 2,
      sourceSha256: CLOUDSQL_ENVELOPE_ADAPTATION.sourceSha256, derivedSha256: CLOUDSQL_ENVELOPE_ADAPTATION.derivedSha256,
    });
    expect(cloudSqlResult.migrations[0]).toBe(chain[0]);
    const derivedSql = cloudSqlResult.migrations[1].sql;
    expect(sha256(derivedSql)).toBe(CLOUDSQL_ENVELOPE_ADAPTATION.derivedSha256);
    expect(derivedSql.split(NL).slice(17, 31)).toEqual(committedSql.split(NL).slice(17, 31));
    expect(derivedSql).not.toContain("GRANTED BY %I");
    for (const token of ["channel_purchase_writer_role_unsafe", "m.grantor=10::oid AND NOT m.admin_option AND m.set_option AND NOT m.inherit_option", "channel_purchase_writer_grant_edge_mismatch", "channel_purchase_writer_revoke_incomplete", "pg_catalog.pg_has_role(installer,'openlup_channel_purchase_writer','SET')"]) {
      expect(derivedSql).toContain(token);
    }

    // Refusals: source drift, missing/duplicate target, replacement count mismatch, derived digest mismatch.
    expect(() => adaptChannelPurchasedSourceForCloudSql(`${committedSql} `)).toThrow("provider_profile_adaptation_failed: source migration sha256 mismatch");
    expect(() => applyProviderProfileToMigrations([chain[0]], "cloudsql")).toThrow("provider_profile_adaptation_failed: target migration missing or duplicated");
    expect(() => applyProviderProfileToMigrations([chain[1], chain[1]], "cloudsql")).toThrow("provider_profile_adaptation_failed: target migration missing or duplicated");
    expect(() => adaptChannelPurchasedSourceForCloudSql(committedSql, { ...CLOUDSQL_ENVELOPE_ADAPTATION, expectedReplacements: 3 })).toThrow("provider_profile_adaptation_failed: unexpected envelope replacement count");
    expect(() => adaptChannelPurchasedSourceForCloudSql(committedSql, { ...CLOUDSQL_ENVELOPE_ADAPTATION, derivedSha256: "0".repeat(64) })).toThrow("provider_profile_adaptation_failed: derived migration sha256 mismatch");
    const dupSource = `${committedSql}${NL}${CLOUDSQL_ENVELOPE_ADAPTATION.replacements[0].from}`;
    expect(() => adaptChannelPurchasedSourceForCloudSql(dupSource, { ...CLOUDSQL_ENVELOPE_ADAPTATION, sourceSha256: sha256(dupSource) })).toThrow("provider_profile_adaptation_failed: unexpected envelope replacement count");

    // Supplied-mode drift refuses before any DB write; stock sends committed bytes and cloudsql sends derived bytes.
    const writeInputs: string[] = [];
    const suppliedBaseDeps = {
      readCiImage: testPinWithInventory,
      pullWithRetry: async (pin: { name: string }) => `mirror/${pin.name}:v1.0.0`,
    };
    const makeSuppliedStub = (stopAtReplay: boolean) => (_command: string, args: string[], options: { input?: string } = {}) => {
      if (args[0] === "network" && args[1] === "create") return { status: 0, stdout: "net\n", stderr: "" };
      if (args[0] === "run" && args.includes("sleep")) return { status: 0, stdout: "cid\n", stderr: "" };
      if (args[0] === "inspect") return { status: 0, stdout: "[]\n", stderr: "" };
      if (args[0] === "run" || args[0] === "rm" || args[0] === "network") return { status: 0, stdout: "", stderr: "" };
      const input = options.input ?? "";
      if (input === EMPTY_DATABASE_CHECK_SQL || input === EXISTING_MANAGED_ROLES_CHECK_SQL) return { status: 0, stdout: "", stderr: "" };
      if (input === ADMIN_ROLE_ATTRIBUTES_CHECK_SQL) return { status: 0, stdout: "postgres|f|f|f|t|t\n", stderr: "" };
      if (input.includes("auth.schema_migrations")) return { status: 0, stdout: AUTH_LEDGER_FIXTURE, stderr: "" };
      writeInputs.push(input);
      if (input.includes("pg_extension")) return { status: 0, stdout: "public\n", stderr: "" };
      if (stopAtReplay && input.includes("SELECT public.similarity")) return { status: 3, stdout: "", stderr: "stop-after-capture" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const suppliedUrl = "postgresql://postgres:fixture-pw@db.internal.test:5432/appdb?sslmode=require";
    await expect(main(["--database-url", suppliedUrl, "--provider-profile", "cloudsql"], {
      ...suppliedBaseDeps,
      readManagedMigrationChain: () => [{ name: CLOUDSQL_ENVELOPE_ADAPTATION.migrationName, sql: `${committedSql} ` }],
      runSubprocess: makeSuppliedStub(false),
    })).rejects.toThrow("provider_profile_adaptation_failed: source migration sha256 mismatch");
    expect(writeInputs).toEqual([]);

    const modifiedSql = `${committedSql}${NL}-- fixture differs from pinned Cloud SQL digest`;
    const modifiedChain = [{ name: "0001_first.sql", sql: "SELECT 1;" }, { name: CLOUDSQL_ENVELOPE_ADAPTATION.migrationName, sql: modifiedSql }];
    const throwingSpec = new Proxy(CLOUDSQL_ENVELOPE_ADAPTATION, {
      get() { throw new Error("stock path must not read Cloud SQL adaptation spec or digests"); },
    });
    expect(applyProviderProfileToMigrations(modifiedChain, "stock", throwingSpec)).toEqual({ migrations: modifiedChain, adaptation: null });
    expect(applyProviderProfileToMigrations(modifiedChain, "rds", throwingSpec)).toEqual({ migrations: modifiedChain, adaptation: null });

    const noUrlRes = spawnSync(process.execPath, ["scripts/public-ci-managed-services.mjs", "--provider-profile", "cloudsql"], { encoding: "utf8" });
    expect(noUrlRes.status).not.toBe(0);
    expect(`${noUrlRes.stdout}${NL}${noUrlRes.stderr}`).toContain("cloudsql profile requires --database-url");

    for (const [extraArgs, fixtureSql, expectedSql] of [
      [[], committedSql, committedSql],
      [[], modifiedSql, modifiedSql],
      [["--provider-profile", "stock"], modifiedSql, modifiedSql],
      [["--provider-profile", "rds"], modifiedSql, modifiedSql],
      [["--provider-profile", "cloudsql"], committedSql, derivedSql],
    ] as const) {
      writeInputs.length = 0;
      await expect(main(["--database-url", suppliedUrl, ...extraArgs], {
        ...suppliedBaseDeps,
        readManagedMigrationChain: () => [{ name: CLOUDSQL_ENVELOPE_ADAPTATION.migrationName, sql: fixtureSql }],
        runSubprocess: makeSuppliedStub(true),
      })).rejects.toThrow("supplied database: subprocess failed during managed migration replay (exit 3)");
      expect(writeInputs.at(-1)).toBe(`SELECT public.similarity('a', 'a');${NL}${expectedSql}${NL}`);
    }

    // D6 / R1A-2: non-supplied stock replay path performs no Cloud SQL digest computation and accepts modified fixture bytes.
    await expect(main([], {
      ...suppliedBaseDeps,
      readGuideSqlBlocks: () => ({}),
      readManagedMigrationChain: () => [{ name: CLOUDSQL_ENVELOPE_ADAPTATION.migrationName, sql: modifiedSql }],
      pullWithRetry: async () => { throw new Error("stop-before-docker"); },
    })).rejects.toThrow("stop-before-docker");
    const replayLegFn = runnerSource.slice(
      runnerSource.indexOf("async function runReplayLeg"),
      runnerSource.indexOf("async function runSuppliedDatabaseMode"),
    );
    const replayVerifyFn = runnerSource.slice(
      runnerSource.indexOf("async function replayChainAndVerify"),
      runnerSource.indexOf("async function runReplayLeg"),
    );
    const mainStockStart = runnerSource.indexOf("await runSuppliedDatabaseMode(");
    const mainStockBranch = runnerSource.slice(
      mainStockStart,
      runnerSource.indexOf("} catch (error)", mainStockStart),
    );
    expect(replayLegFn).toContain("replayChainAndVerify");
    expect(replayVerifyFn).toContain("replayMigrations");
    expect(mainStockBranch).toContain("runReplayLeg(ctx)");
    for (const stockSection of [replayLegFn, replayVerifyFn, mainStockBranch]) {
      for (const forbidden of ["adaptChannelPurchasedSourceForCloudSql", "applyProviderProfileToMigrations", "CLOUDSQL_ENVELOPE_ADAPTATION", "sha256Hex", "createHash"]) {
        expect(stockSection).not.toContain(forbidden);
      }
    }

    for (const token of [
      "--provider-profile cloudsql",
      "together with `--database-url <admin-url>`",
      "refused without `--database-url`",
      "`cloudsqladmin` is OID 10",
      "no creator `ADMIN` row",
      "plain `GRANT`/`REVOKE`",
      "20261030122000_channel_purchased_source.sql",
    ]) {
      expect(guideMarkdown).toContain(token);
    }
    expect(ciChecksMarkdown).toContain("--provider-profile cloudsql");
  });
});

describe("public-ci-managed-services dump-diff parity engine", () => {
  it("parses CLI role flags without --guarded-writer-role (T5), builds selection flags, and defines J1 emptiness SQL", () => {
    expect(parseCliArgs([])).toEqual({ databaseUrl: null, adopterRoles: [], providerProfile: "stock" });
    expect(parseCliArgs(["--adopter-roles", "app_owner,app_ro"])).toEqual({ databaseUrl: null, adopterRoles: ["app_owner", "app_ro"], providerProfile: "stock" });
    expect(() => parseCliArgs(["--adopter-roles", "bad;role"])).toThrow("cli_invalid: invalid role name in --adopter-roles");
    expect(() => parseCliArgs(["--guarded-writer-role=custom_writer"])).toThrow("cli_invalid: unknown CLI option");
    expect(() => parseCliArgs(["--unknown"])).toThrow("cli_invalid: unknown CLI option");
    expect(buildManagedRoleSet({ adopterRoles: ["app_owner"] })).toEqual(expect.arrayContaining([DEFAULT_GUARDED_WRITER_ROLE, "app_owner"]));
    expect(buildSelectionFlags({ schemas: [...BASE_SELECTED_SCHEMAS, "extensions", "adopter app", "order"], includePgTrgm: true })).toEqual([
      '--schema="public"', '--schema="private"', '--schema="auth"', '--schema="supabase_migrations"', '--schema="openlup_admin"', '--schema="extensions"', '--schema="adopter app"', '--schema="order"', "--extension=pg_trgm",
    ]);
    expect(EMPTY_DATABASE_CATALOGUES).toHaveLength(32);
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_user_mappings WHERE umid >= 16384");
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_subscription WHERE oid >= 16384 AND subdbid");
  });

  it("lexes SQL statements respecting dollar quotes, escapes, nested comments, and \\restrict", () => {
    const stmts = splitSqlStatements([
      "-- Dumped from database version 17.5", "\\restrict abc123", "/* outer /* nested ; */ comment */",
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE plpgsql AS $fn$\nBEGIN\n  -- body; still one\n  RETURN 'a''b;c' || E'x\\';y';\nEND;\n$fn$;",
      "COMMENT ON FUNCTION public.f() IS 'keep ; comment';", "\\unrestrict abc123",
    ].join(NL));
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toContain("RETURN 'a''b;c'");
    expect(stmts[1]).toBe("COMMENT ON FUNCTION public.f() IS 'keep ; comment';");
  });

  it("normalizes schema dumps and flattens PG 17 CHECK AND without ever touching string literals (T3/X5)", () => {
    const dumpA = [
      "-- Dumped by pg_dump version 17.5", "\\restrict tokA", "CREATE DATABASE src_db WITH TEMPLATE = template0 ENCODING = 'UTF8';", "\\connect src_db",
      "COMMENT ON DATABASE src_db IS 'source db comment';",
      "CREATE TABLE public.a (id int, note text DEFAULT 'x CHECK ((a) AND (b))', tag text DEFAULT $$y CHECK ((c) AND (d))$$, CONSTRAINT c CHECK ((((id >= 0) AND (id <= 9)) AND (note <> 'p AND q'))));",
      "CREATE TABLE public.b (id int);", "COMMENT ON TABLE public.a IS 'mentions src_db literally';",
      "CREATE POLICY p_z ON public.a TO anon USING (true);", "CREATE POLICY p_a ON public.a TO authenticated USING (true);",
      "GRANT SELECT ON TABLE public.a TO authenticated;", "GRANT SELECT ON TABLE public.a TO anon;", "GRANT CONNECT ON DATABASE src_db TO anon;", "\\unrestrict tokA",
    ].join(NL);
    const dumpB = [
      "-- Dumped by pg_dump version 17.6", "\\restrict tokB", "CREATE DATABASE dst_db WITH TEMPLATE = template0 ENCODING = 'UTF8';", "\\connect dst_db",
      "COMMENT ON DATABASE dst_db IS 'source db comment';",
      "CREATE TABLE public.a (id int, note text DEFAULT 'x CHECK ((a) AND (b))', tag text DEFAULT $$y CHECK ((c) AND (d))$$, CONSTRAINT c CHECK (((id >= 0) AND (id <= 9) AND (note <> 'p AND q'))));",
      "CREATE TABLE public.b (id int);", "COMMENT ON TABLE public.a IS 'mentions src_db literally';",
      "CREATE POLICY p_a ON public.a TO authenticated USING (true);", "CREATE POLICY p_z ON public.a TO anon USING (true);",
      "GRANT CONNECT ON DATABASE dst_db TO anon;", "GRANT SELECT ON TABLE public.a TO anon;", "GRANT SELECT ON TABLE public.a TO authenticated;", "\\unrestrict tokB",
    ].join(NL);
    const normA = normalizeSchemaDump(dumpA, { databaseName: "src_db" });
    expect(normA).toEqual(normalizeSchemaDump(dumpB, { databaseName: "dst_db" }));
    for (const s of ["DEFAULT 'x CHECK ((a) AND (b))'", "DEFAULT $$y CHECK ((c) AND (d))$$", "note <> 'p AND q'"]) expect(normA.join(NL)).toContain(s);
    for (const s of ["COMMENT ON TABLE public.a IS 'mentions src_db literally';", "COMMENT ON DATABASE __DB__ IS 'source db comment';", "GRANT CONNECT ON DATABASE __DB__ TO anon;"]) expect(normA).toContain(s);
    expect(normA).not.toEqual(normalizeSchemaDump(dumpB.replace("id <= 9", "id <= 8"), { databaseName: "dst_db" }));
  });

  it("retains role comments (Y1) and memberships with either endpoint listed including pg_* predefined roles (T1)", () => {
    const raw = [
      "\\restrict x", "CREATE ROLE ci_bootstrap;", "ALTER ROLE ci_bootstrap WITH SUPERUSER LOGIN;", "COMMENT ON ROLE ci_bootstrap IS 'drop unlisted comment';",
      "CREATE ROLE adopter_a;", "ALTER ROLE adopter_a WITH NOLOGIN CONNECTION LIMIT 5 NOINHERIT VALID UNTIL '2099-01-01';",
      "ALTER ROLE adopter_a SET statement_timeout TO '12s';", "COMMENT ON ROLE adopter_a IS 'keep listed comment';",
      "GRANT pg_read_all_data TO adopter_a GRANTED BY postgres;", "GRANT adopter_a TO rogue_member GRANTED BY postgres;", "GRANT rogue_a TO rogue_b GRANTED BY ci_bootstrap;", "\\unrestrict x",
    ].join(NL);
    const norm = normalizeGlobalsDump(raw, buildManagedRoleSet({ adopterRoles: ["adopter_a"] }));
    for (const s of ["ALTER ROLE adopter_a WITH CONNECTION LIMIT 5 NOINHERIT NOLOGIN VALID UNTIL '2099-01-01';", "ALTER ROLE adopter_a SET statement_timeout TO '12s';", "COMMENT ON ROLE adopter_a IS 'keep listed comment';", "GRANT pg_read_all_data TO adopter_a GRANTED BY postgres;", "GRANT adopter_a TO rogue_member GRANTED BY postgres;"]) expect(norm).toContain(s);
    for (const s of ["CREATE ROLE ci_bootstrap;", "COMMENT ON ROLE ci_bootstrap IS 'drop unlisted comment';", "GRANT rogue_a TO rogue_b GRANTED BY ci_bootstrap;"]) expect(norm).not.toContain(s);
  });

  it("enforces closed allowlists with zero auth-host-grants exemption (T6), envelope globals allowlist (Y7), and verbatim DB settings/ACLs/comments (T7/X5)", () => {
    const allow = buildClosedSchemaAllowlist({ bypassRoles: ["postgres", "service_role"], rowSecuredTables: [{ schema: "public", table: "clients" }], openlupAdminStatements: buildOpenlupAdminAllowlistStatements(readGuideSqlBlocks()["bypass-policies"]) });
    const src = ["CREATE TABLE public.clients (id uuid);"];
    const dst = ["CREATE TABLE public.clients (id uuid);", "CREATE POLICY openlup_bypass_postgres ON public.clients TO postgres USING (true) WITH CHECK (true);", "CREATE POLICY openlup_bypass_service_role ON public.clients TO service_role USING (true) WITH CHECK (true);"];
    expect(() => diffNormalizedStatements(src, dst, allow, "ok")).not.toThrow();
    expect(() => diffNormalizedStatements(dst, src, allow, "flip")).toThrow(/parity_diff_failed/u);
    expect(() => diffNormalizedStatements(src, [...dst, "GRANT ALL ON TABLE auth.users TO postgres;"], allow, "no-auth-host-allow")).toThrow(/auth\.users/u);
    expect(() => diffNormalizedStatements(src, [...dst, "CREATE POLICY openlup_bypass_rogue ON public.clients TO anon USING (true);"], allow, "rogue")).toThrow(/openlup_bypass_rogue/u);
    expect(() => diffNormalizedStatements(src, [...dst, "GRANT CREATE ON DATABASE __DB__ TO anon;"], allow, "dbacl")).toThrow(/ON DATABASE __DB__/u);
    expect(() => diffNormalizedStatements(src, dst.slice(0, 2), allow, "missing")).toThrow(/missing expected target statement/u);

    const srcG = ["ALTER ROLE authenticated SET statement_timeout TO '8s';", "ALTER ROLE postgres WITH BYPASSRLS CREATEDB CREATEROLE INHERIT LOGIN NOSUPERUSER REPLICATION;", "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY src_boot;"];
    const dstG = ["ALTER ROLE authenticated SET statement_timeout TO '8s';", "ALTER ROLE postgres WITH CREATEDB CREATEROLE INHERIT LOGIN NOBYPASSRLS NOREPLICATION NOSUPERUSER;", "GRANT adopter_owner TO postgres WITH INHERIT TRUE GRANTED BY postgres;", "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY dst_boot;"];
    const gAllow = buildClosedGlobalsAllowlist({ sourceGlobals: srcG, sourceGrantor: "src_boot", targetGrantor: "dst_boot", envelopeRoles: ["adopter_owner"] });
    expect(() => diffNormalizedStatements(srcG, dstG, gAllow, "g-ok")).not.toThrow();
    expect(() => diffNormalizedStatements(srcG, ["ALTER ROLE authenticated SET statement_timeout TO '9s';", ...dstG.slice(1)], gAllow, "g-set")).toThrow(/9s/u);
    expect(() => diffNormalizedStatements(srcG, [...dstG, "GRANT pg_read_all_data TO postgres GRANTED BY ci_bootstrap;"], gAllow, "g-pg")).toThrow(/pg_read_all_data/u);
    expect(() => diffNormalizedStatements(srcG, [...dstG, "GRANT rogue_role TO postgres WITH INHERIT TRUE GRANTED BY postgres;"], gAllow, "g-env")).toThrow(/rogue_role/u);

    const crlfSet = "ALTER DATABASE src_db SET app.banner TO 'line1\r\nline2';", crlfRole = "ALTER ROLE adopter_a SET app.banner TO 'line1\r\nline2';";
    const replayed = extractDbSettingsAndAclsFromDump([
      "CREATE DATABASE src_db WITH TEMPLATE = template0;", "ALTER DATABASE src_db OWNER TO postgres;", `ALTER DATABASE src_db SET search_path TO '"$user"', 'public';`, crlfSet,
      "ALTER ROLE adopter_a IN DATABASE src_db SET statement_timeout TO '11s';", "COMMENT ON DATABASE src_db IS 'db comment';", "COMMENT ON DATABASE other_db IS 'ignore me';",
      "REVOKE CONNECT,TEMPORARY ON DATABASE src_db FROM PUBLIC;", "GRANT CONNECT ON DATABASE src_db TO adopter_a;", "ALTER DATABASE other_db SET statement_timeout TO '5s';", "GRANT CONNECT ON DATABASE other_db TO anon;",
      'CREATE TABLE public."report ON DATABASE src_db" (id int);', 'GRANT SELECT ON TABLE public."report ON DATABASE src_db" TO anon;', 'GRANT ALL ON TABLE public."report ON DATABASE src_db" TO anon;',
      `COMMENT ON TABLE public."report ON DATABASE src_db" IS 'COMMENT ON DATABASE src_db IS ''fake''; ALTER DATABASE src_db SET work_mem = ''1MB'';';`,
    ].join(NL), { sourceDb: "src_db", targetDb: "dst_db" });
    expect(replayed).toBe([`ALTER DATABASE "dst_db" SET search_path TO '"$user"', 'public';`, 'ALTER DATABASE "dst_db" SET app.banner TO \'line1\r\nline2\';', 'ALTER ROLE adopter_a IN DATABASE "dst_db" SET statement_timeout TO \'11s\';', 'COMMENT ON DATABASE "dst_db" IS \'db comment\';', 'REVOKE CONNECT,TEMPORARY ON DATABASE "dst_db" FROM PUBLIC;', 'GRANT CONNECT ON DATABASE "dst_db" TO adopter_a;'].join(NL));
    expect(normalizeSchemaDump(['GRANT SELECT ON TABLE public."report ON DATABASE src_db" TO anon;', crlfSet].join(NL), { databaseName: "src_db" })).toEqual(['GRANT SELECT ON TABLE public."report ON DATABASE src_db" TO anon;', "ALTER DATABASE __DB__ SET app.banner TO 'line1\r\nline2';"]);
    expect(normalizeSchemaDump(crlfSet, { databaseName: "src_db" })).not.toEqual(normalizeSchemaDump(crlfSet.replace("\r\n", NL), { databaseName: "src_db" }));
    expect(normalizeGlobalsDump(crlfRole, ["adopter_a"])).toEqual([crlfRole]);
    expect(normalizeGlobalsDump(crlfRole, ["adopter_a"])).not.toEqual(normalizeGlobalsDump(crlfRole.replace("\r\n", NL), ["adopter_a"]));
  });

  it("double-quotes SQL identifiers (W2), replays role comments (Y1) & memberships in pg_dumpall order (X3/Y5), reconciles DB ACL (Y9), and emits ICU_RULES '' (Y4)", () => {
    expect([quoteIdent("public"), quoteIdent("order"), quoteIdent('a"b')]).toEqual(['"public"', '"order"', '"a""b"']);
    expect(buildSelectionFlags({ schemas: ["order", 'my"schema'], includePgTrgm: false })).toEqual(['--schema="order"', '--schema="my""schema"']);
    const propsNull = { encoding: "UTF8", datlocprovider: "i", datcollate: "en_US.utf8", datctype: "en_US.utf8", datlocale: "en-US", daticurules: null, datcollversion: "153.120" };
    expect(buildCreateDatabaseSql("order", propsNull, "postgres")).toBe(`CREATE DATABASE "order" WITH OWNER "postgres" TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8';`);
    expect(buildCreateDatabaseSql("order", { ...propsNull, daticurules: "" }, "postgres")).toBe(`CREATE DATABASE "order" WITH OWNER "postgres" TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8';`);
    expect(extractDbSettingsAndAclsFromDump("ALTER DATABASE src_db SET work_mem TO '4MB';\nGRANT CONNECT ON DATABASE src_db TO anon;", { sourceDb: "src_db", targetDb: "order" })).toBe(`ALTER DATABASE "order" SET work_mem TO '4MB';\nGRANT CONNECT ON DATABASE "order" TO anon;`);
    expect(buildDatabaseAclSyncSql("order", [
      { grantee: "postgres", privilege: "CONNECT", grantable: false }, { grantee: "adopter_owner", privilege: "CONNECT", grantable: true },
    ], [
      { grantee: "postgres", privilege: "CONNECT", grantable: false }, { grantee: "PUBLIC", privilege: "TEMPORARY", grantable: false },
      { grantee: "supabase_auth_admin", privilege: "CREATE", grantable: false }, { grantee: "adopter_owner", privilege: "CONNECT", grantable: false },
    ])).toBe([
      'REVOKE TEMPORARY ON DATABASE "order" FROM PUBLIC;', 'REVOKE CREATE ON DATABASE "order" FROM "supabase_auth_admin";', 'GRANT CONNECT ON DATABASE "order" TO "adopter_owner" WITH GRANT OPTION;',
    ].join(NL));
    expect(buildDatabaseAclSyncSql("order", [{ grantee: "anon", privilege: "CONNECT", grantable: false }], [{ grantee: "anon", privilege: "CONNECT", grantable: true }])).toBe('REVOKE GRANT OPTION FOR CONNECT ON DATABASE "order" FROM "anon";');
    expect(buildDatabaseAclSyncSql("order", [{ grantee: "anon", privilege: "CONNECT", grantable: false }], [{ grantee: "anon", privilege: "CONNECT", grantable: false }])).toBe("");

    const rawGlobals = [
      'CREATE ROLE "order";', 'ALTER ROLE "order" WITH NOLOGIN BYPASSRLS;', 'ALTER ROLE "order" SET statement_timeout TO \'5s\';', 'COMMENT ON ROLE "order" IS \'order role comment\';', 'COMMENT ON ROLE ci_bootstrap IS \'ignore unlisted\';',
      "GRANT adopter_reader TO supabase_auth_admin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;",
      "GRANT adopter_reader TO adopter_member WITH INHERIT FALSE, SET TRUE GRANTED BY supabase_auth_admin;",
      "GRANT anon TO postgres WITH INHERIT TRUE, SET TRUE GRANTED BY postgres;", "GRANT anon TO authenticator WITH INHERIT FALSE, SET TRUE GRANTED BY postgres;",
      "GRANT adopter_reader TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY ci_bootstrap;", "GRANT pg_read_all_data TO adopter_member GRANTED BY ci_bootstrap;", "GRANT adopter_reader TO unlisted_member GRANTED BY postgres;",
    ].join(NL);
    const y5Roles = ["postgres", "anon", "authenticator", "supabase_auth_admin", "order", "adopter_reader", "adopter_member"];
    const sortedG = normalizeGlobalsDump(rawGlobals, y5Roles);
    expect(sortedG.indexOf("GRANT adopter_reader TO adopter_member WITH INHERIT FALSE, SET TRUE GRANTED BY supabase_auth_admin;")).toBeLessThan(sortedG.indexOf("GRANT adopter_reader TO supabase_auth_admin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;"));
    expect(buildManagedRolesSql(filterGlobalsStatements(rawGlobals, y5Roles), y5Roles)).toBe([
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'order') THEN CREATE ROLE "order"; END IF; END $$;`,
      'ALTER ROLE "order" WITH NOLOGIN;', 'ALTER ROLE "order" SET statement_timeout TO \'5s\';', 'COMMENT ON ROLE "order" IS \'order role comment\';',
      "GRANT adopter_reader TO supabase_auth_admin WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY postgres;",
      "GRANT adopter_reader TO adopter_member WITH INHERIT FALSE, SET TRUE GRANTED BY supabase_auth_admin;",
    ].join(NL));
    expect(buildEnvelopeRoleGrantsSql(["order", 'role"x'])).toBe(['GRANT "order" TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY "postgres";', 'GRANT "role""x" TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY "postgres";'].join(NL));
    expect([buildPreCreateSchemaSql("order", "postgres"), buildPreCreateSchemaSql('bad"schema', "order")]).toEqual(['CREATE SCHEMA "order" AUTHORIZATION "postgres";', 'CREATE SCHEMA "bad""schema" AUTHORIZATION "order";']);
    expect(buildTemporarySchemaCreateGrantSql({ schema: "order", schemaOwner: "postgres", role: "adopter_owner" })).toBe('GRANT CREATE ON SCHEMA "order" TO "adopter_owner";');
    expect(buildTemporarySchemaCreateGrantSql({ schema: "order", schemaOwner: "adopter_owner", role: "adopter_pub_nocreate" })).toBe('SET ROLE "adopter_owner"; GRANT CREATE ON SCHEMA "order" TO "adopter_pub_nocreate"; RESET ROLE;');
    expect(buildRestoreEnvelopeRevokesSql({ tempCreates: [{ schema: "order", schemaOwner: "postgres", role: "adopter_owner", keepAfterRestore: false }, { schema: "order", schemaOwner: "adopter_owner", role: "adopter_pub_nocreate", keepAfterRestore: false }], envelopeRoles: ["adopter_owner", "order"], restoreSucceeded: true })).toBe([
      'REVOKE CREATE ON SCHEMA "order" FROM "adopter_owner";', 'SET ROLE "adopter_owner"; REVOKE CREATE ON SCHEMA "order" FROM "adopter_pub_nocreate"; RESET ROLE;',
      'REVOKE "adopter_owner" FROM "postgres" GRANTED BY "postgres";', 'REVOKE "order" FROM "postgres" GRANTED BY "postgres";',
    ].join(NL));
    expect(runnerSource).not.toMatch(/\bpgIdent\b/u);
    const restoreGuideSection = guideMarkdown.slice(guideMarkdown.indexOf("## Restore a managed dump"), guideMarkdown.indexOf("## Parity checklist"));
    const cloudSqlGuideSection = guideMarkdown.slice(guideMarkdown.indexOf("## First target: Cloud SQL and Cloud Storage"));
    for (const s of ["The shell commands in this section are **Bash** commands.", "SELECTION=(--schema=public --schema=private --schema=auth --schema=supabase_migrations --schema=openlup_admin)", 'if [[ -n "$PG_TRGM_SCHEMA" ]]; then SELECTION+=(--extension=pg_trgm); fi', 'pg_dump -w --format=custom --no-publications --no-subscriptions "${SELECTION[@]}" "service=$SOURCE_SERVICE" > source.dump', 'pg_dump -w --schema-only --create --format=plain --encoding=UTF8 --no-publications --no-subscriptions "${SELECTION[@]}" "service=$SOURCE_SERVICE" > source.schema.sql', 'pg_dumpall -w --globals-only --no-role-passwords --encoding=UTF8 -d "service=$SOURCE_SERVICE" > source.globals.sql', 'pg_dump -w --schema-only --create --format=plain --encoding=UTF8 --no-publications --no-subscriptions "${SELECTION[@]}" "service=$TARGET_SERVICE"', 'pg_dumpall -w --globals-only --no-role-passwords --encoding=UTF8 -d "service=$TARGET_SERVICE"', "extra_float_digits = 3", "COMMENT ON DATABASE", "COMMENT ON ROLE", "Before revoking the Step 3 envelope, capture target", "NO FORCE ROW LEVEL SECURITY", "FROM ONLY", "### Supported inputs and limits", "pg_shdepend", "row_to_json", "openlup_admin.bypass_role"]) expect(restoreGuideSection).toContain(s);
    expect(restoreGuideSection).not.toMatch(/SOURCE_URL|TARGET_ADMIN_URL/u);
    expect(restoreGuideSection).not.toContain("SELECTION_FLAGS"); expect(restoreGuideSection).not.toMatch(/(?<!")\$SELECTION\b/u);
    expect(restoreGuideSection).not.toContain("SELECTION=(--schema=public --schema=private --schema=auth --schema=supabase_migrations --schema=openlup_admin --extension=pg_trgm)");
    expect(restoreGuideSection).not.toContain("grant `BYPASSRLS`");
    expect(cloudSqlGuideSection).toContain("can grant `BYPASSRLS` may grant it to `service_role` and");
  });

  it("handles JSON/FROM ONLY/forced-RLS digests (T2/X1/X4/Y3/Y6/Z5/AA1), preflight refusals (T4/X2/Y3/Y8/Y10/Z1), encoding/properties/extensions (Z2/Z3/Z4), extension comment TOC (Y2), envelope order (Y7), and guide contracts (Z6/AA2/AA3)", () => {
    const queries: string[] = [];
    const digests = captureDataDigests((sql: string) => {
      queries.push(sql);
      return queries.length === 1
        ? JSON.stringify([
          { qname: 'adopter_app."pipe|widget"', relkind: "r", populated: true, owner: "adopter_owner", forced: false, isOwner: false, canSetRole: true },
          { qname: "private.pg_forced_rows", relkind: "r", populated: true, owner: "postgres", forced: true, isOwner: true, canSetRole: true },
          { qname: "public.adopter_rows", relkind: "r", populated: true, owner: "adopter_pub_create", forced: true, isOwner: false, canSetRole: true },
          { qname: "public.empty_mv", relkind: "m", populated: false, owner: "postgres", forced: false, isOwner: true, canSetRole: true },
        ])
        : [
          JSON.stringify({ qname: 'adopter_app."pipe|widget"', rowCount: "1", contentHash: "abc123" }),
          JSON.stringify({ qname: "private.pg_forced_rows", rowCount: "2", contentHash: "priv22" }),
          JSON.stringify({ qname: "public.adopter_rows", rowCount: "1", contentHash: "def456" }),
        ].join(NL);
    }, ["adopter_app", "private", "public"]);
    expect(queries[0]).toContain("json_agg"); expect(queries[0]).toContain("'owner', r.rolname"); expect(queries[0]).toContain("'forced', c.relforcerowsecurity"); expect(queries[0]).toContain("'isOwner', r.rolname = current_user"); expect(queries[0]).toContain("'canSetRole'");
    expect(queries[0]).not.toContain("bypass_role");
    expect(queries[1]).toContain("SET extra_float_digits = 3;");
    expect(queries[1]).toContain('SET ROLE "adopter_owner"; SELECT json_build_object'); expect(queries[1]).toContain('md5(ROW(x.*)::text) AS h FROM ONLY adopter_app."pipe|widget" AS x) AS rows; RESET ROLE;');
    expect(queries[1]).toContain("ALTER TABLE private.pg_forced_rows NO FORCE ROW LEVEL SECURITY; SELECT json_build_object");
    expect(queries[1]).toContain("FROM ONLY private.pg_forced_rows AS x) AS rows; ALTER TABLE private.pg_forced_rows FORCE ROW LEVEL SECURITY;");
    expect(queries[1]).not.toContain('SET ROLE "postgres";');
    expect(queries[1]).toContain('SET ROLE "adopter_pub_create"; ALTER TABLE public.adopter_rows NO FORCE ROW LEVEL SECURITY; SELECT json_build_object');
    expect(queries[1]).toContain("FROM ONLY public.adopter_rows AS x) AS rows; ALTER TABLE public.adopter_rows FORCE ROW LEVEL SECURITY; RESET ROLE;");
    expect(digests.get('adopter_app."pipe|widget"')).toEqual({ relkind: "r", populated: true, rowCount: "1", contentHash: "abc123" });
    expect(digests.get("private.pg_forced_rows")).toEqual({ relkind: "r", populated: true, rowCount: "2", contentHash: "priv22" });
    expect(digests.get("public.adopter_rows")).toEqual({ relkind: "r", populated: true, rowCount: "1", contentHash: "def456" });
    expect(() => captureDataDigests(() => JSON.stringify([{ qname: "public.unassumable", relkind: "r", populated: true, owner: "openlup_mcp_reader", forced: true, isOwner: false, canSetRole: false }]), ["public"])).toThrow(/restore_forced_rls_owner_unassumable: public\.unassumable \(owner: openlup_mcp_reader\)/u);
    expect(() => captureDataDigests(() => JSON.stringify([{ qname: "public.unassumable", relkind: "r", populated: true, owner: "openlup_mcp_reader", forced: true, isOwner: false, canSetRole: true }]), ["public"], { assumableOwners: ["postgres"] })).toThrow(/restore_forced_rls_owner_unassumable: public\.unassumable \(owner: openlup_mcp_reader\)/u);
    for (const s of ["unlisted_shdepend_role", "pg_catalog.pg_shdepend", "row_to_json(t)", "delegated_database_grant", "a.grantor <> d.datdba", "unlisted_database_acl_role", "cross_selection_inherit", "preexisting_admin_membership", "unlisted_membership_endpoint"]) expect(runnerSource).toContain(s);
    const preflightFn = runnerSource.slice(runnerSource.indexOf("function preflightSourceDatabase"), runnerSource.indexOf("export function captureDataDigests"));
    expect(preflightFn).not.toContain("c.relowner = r.oid"); expect(preflightFn).not.toContain("p.proowner = r.oid"); expect(preflightFn).not.toContain("n.nspowner = r.oid");

    const props = { encoding: "UTF8", datlocprovider: "i", datcollate: "en_US.utf8", datctype: "en_US.utf8", datlocale: "en-US", daticurules: null, datcollversion: "153.120", actualcollversion: "153.120" };
    expect(() => assertMatchingDatabaseProperties(props, { ...props })).not.toThrow();
    expect(() => assertMatchingDatabaseProperties({ ...props, daticurules: "" }, { ...props, daticurules: "" })).not.toThrow();
    expect(() => assertMatchingDatabaseProperties(props, { ...props, daticurules: "" })).toThrow(/restore_db_property_mismatch: daticurules: source=<null> vs target=$/u);
    expect(() => assertMatchingDatabaseProperties({ ...props, daticurules: "" }, props)).toThrow(/daticurules: source= vs target=<null>/u);
    expect(() => assertMatchingDatabaseProperties({ ...props, datlocale: null }, { ...props, datlocale: "" })).toThrow(/datlocale: source=<null> vs target=/u);
    expect(() => assertMatchingDatabaseProperties({ ...props, datcollversion: null, actualcollversion: null }, { ...props, datcollversion: "", actualcollversion: "" })).toThrow(/restore_db_property_mismatch: datcollversion: source=<null> vs target=$/u);
    expect(() => assertMatchingDatabaseProperties(props, { ...props, datcollversion: "153.121", actualcollversion: "153.121" })).toThrow(/restore_db_property_mismatch: datcollversion: source=153\.120 vs target=153\.121/u);
    expect(() => assertMatchingDatabaseProperties(props, { ...props, daticurules: "&a < b" })).toThrow(/daticurules/u);
    expect(buildCreateDatabaseSql("z3", { ...props, datlocale: "", daticurules: "", datcollate: "", datctype: "" }, "postgres")).toBe(`CREATE DATABASE "z3" WITH OWNER "postgres" TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE '' ICU_RULES '' LC_COLLATE '' LC_CTYPE '';`);
    expect(() => assertMatchingExtensions([{ extname: "pg_trgm", extversion: "1.5", schema: "public" }, { extname: "plpgsql", extversion: "1.0", schema: "pg_catalog" }], [{ extname: "pg_trgm", extversion: "1.5", schema: "public" }, { extname: "plpgsql", extversion: "1.0", schema: "pg_catalog" }], "ok")).not.toThrow();
    expect(() => assertMatchingExtensions([{ extname: "pg_trgm", extversion: "1.5", schema: "public" }], [{ extname: "pg_trgm", extversion: "1.6", schema: "public" }], "ver")).toThrow(/pg_trgm: source=1\.5@public vs target=1\.6@public/u);
    expect(() => assertMatchingExtensions([{ extname: "pg_trgm", extversion: "1.5", schema: "public" }], [{ extname: "pg_trgm", extversion: "1.5", schema: "extensions" }], "sch")).toThrow(/pg_trgm: source=1\.5@public vs target=1\.5@extensions/u);
    expect(() => assertTargetExtensionVersionAvailable(["1.5", "1.6"], { extname: "pg_trgm", extversion: "1.5" })).not.toThrow();
    expect(() => assertTargetExtensionVersionAvailable(["1.6"], { extname: "pg_trgm", extversion: "1.5" })).toThrow(/restore_extension_version_unavailable: target cannot install pg_trgm version 1\.5/u);
    expect(buildExpectedBypassRoleSet([])).toEqual(["postgres", "service_role"]);
    expect(buildExpectedBypassRoleSet(["adopter_owner", "postgres"])).toEqual(["adopter_owner", "postgres", "service_role"]);
    expect(() => assertMatchingDataDigests(new Map([["public.mv", { relkind: "m", populated: true, rowCount: "2", contentHash: "h1" }]]), new Map([["public.mv", { relkind: "m", populated: true, rowCount: "2", contentHash: "h2" }]]), "hash-only")).toThrow(/public\.mv \(contentHash\):/u);
    const expBypass = { relkind: "r", populated: true, rowCount: "2", contentHash: "hb2" };
    expect(() => assertMatchingDataDigests(new Map(), new Map([["openlup_admin.bypass_role", expBypass]]), "z5-ok", { expectedBypassRoleDigest: expBypass })).not.toThrow();
    expect(() => assertMatchingDataDigests(new Map(), new Map([["openlup_admin.bypass_role", { ...expBypass, rowCount: "3", contentHash: "hb3" }]]), "z5-extra", { expectedBypassRoleDigest: expBypass })).toThrow(/openlup_admin\.bypass_role/u);
    expect(() => assertMatchingDataDigests(new Map(), new Map(), "z5-missing", { expectedBypassRoleDigest: expBypass })).toThrow(/data_parity_inventory_mismatch/u);

    const toc = ["; hdr", "1; 1 1 SCHEMA - auth supabase_auth_admin", "2; 2 2 SCHEMA - public pg_database_owner", "3; 3 3 EXTENSION - pg_trgm ", "31; 0 0 COMMENT - EXTENSION pg_trgm ", "4; 4 4 TABLE public clients postgres", "5; 0 0 ACL public TABLE clients postgres", "6; 0 0 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres"].join(NL);
    expect(extractAclTocLines(toc)).toHaveLength(2);
    expect(filterRestoreToc(toc, { allowedRoles: buildManagedRoleSet(), excludeHostProvidedPgTrgm: true })).toEqual(toc.split(NL).slice(4));
    expect(() => filterRestoreToc("1; 1 1 SCHEMA - public dropped_rogue_owner", { allowedRoles: buildManagedRoleSet() })).toThrow(/restore_archive_unlisted_roles: dropped_rogue_owner/u);
    expect(() => filterRestoreToc("9; 9 9 EVENT TRIGGER - my_evt evt_rogue", { allowedRoles: buildManagedRoleSet() })).toThrow(/restore_archive_unlisted_roles: evt_rogue/u);
    expect(() => filterRestoreToc(toc, { allowedRoles: buildManagedRoleSet(), excludeHostProvidedPgTrgm: true, aclSql: ['GRANT SELECT ON TABLE public."tbl TO trap" TO unlisted_grantee, "quoted,role" GRANTED BY postgres;', "ALTER DEFAULT PRIVILEGES FOR ROLE unlisted_def_owner IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC;"].join(NL) })).toThrow(/restore_archive_unlisted_roles: quoted,role, unlisted_def_owner, unlisted_grantee/u);
    expect(extractAclRoles('REVOKE ALL ON FUNCTION public.fn(a text, "FROM" int) FROM PUBLIC;')).toEqual([]);

    const v1Sql = buildTemporarySchemaCreatePlanSql({ selectedSchemas: ["public", "private", "adopter app", "shared space"], allowedRoles: ["postgres", "adopter_owner"] });
    for (const frag of ["'adopter app'", "'shared space'", "aclexplode(CASE WHEN cardinality(n.nspacl) > 0 THEN n.nspacl END)", "a.grantor = n.nspowner AND a.privilege_type = 'CREATE'", "json_agg(pairs ORDER BY schema, role)", "pg_catalog.pg_class", "pg_catalog.pg_proc", "pg_catalog.pg_type", "pg_catalog.pg_operator", "pg_catalog.pg_opclass", "pg_catalog.pg_opfamily", "pg_catalog.pg_collation", "pg_catalog.pg_conversion", "pg_catalog.pg_ts_config", "pg_catalog.pg_ts_dict", "pg_catalog.pg_statistic_ext"]) expect(v1Sql).toContain(frag);
    expect(runnerSource).not.toContain("TOC_ENTRY_RE"); expect(runnerSource).not.toContain("extractSchemaCreateGrants");
    const v2Toc = ["6; 2615 16387 SCHEMA - adopter app adopter_owner", '3439; 0 0 COMMENT - SCHEMA "adopter app" adopter_owner', "7; 2615 16391 SCHEMA - shared space postgres", '3442; 0 0 COMMENT - SCHEMA "shared space" postgres', '3443; 0 0 ACL - SCHEMA "shared space" postgres', "8; 2615 16395 SCHEMA - private postgres", "3441; 0 0 COMMENT - SCHEMA private postgres", "3445; 0 0 ACL - SCHEMA private postgres", "221; 1259 16392 TABLE shared space adopter_tbl adopter_owner"];
    expect(removeSchemaEntriesByDumpId(v2Toc, new Set(["16391", "16395"]))).toEqual(["6; 2615 16387 SCHEMA - adopter app adopter_owner", '3439; 0 0 COMMENT - SCHEMA "adopter app" adopter_owner', '3442; 0 0 COMMENT - SCHEMA "shared space" postgres', '3443; 0 0 ACL - SCHEMA "shared space" postgres', "3441; 0 0 COMMENT - SCHEMA private postgres", "3445; 0 0 ACL - SCHEMA private postgres", "221; 1259 16392 TABLE shared space adopter_tbl adopter_owner"]);
    expect(() => removeSchemaEntriesByDumpId(v2Toc, new Set(["99999"]))).toThrow(/restore_toc_missing_schema_entry/u);

    const restoreFn = runnerSource.slice(runnerSource.indexOf("function restoreAndVerifyDatabase"), runnerSource.indexOf("async function runRestoreLeg"));
    expect(restoreFn.indexOf("buildTemporarySchemaCreatePlanSql(")).toBeGreaterThan(0);
    expect(restoreFn.indexOf("buildTemporarySchemaCreatePlanSql(")).toBeLessThan(restoreFn.indexOf("runPgDump("));
    expect(restoreFn.indexOf("filterRestoreToc(")).toBeGreaterThan(0);
    expect(restoreFn.indexOf("filterRestoreToc(")).toBeLessThan(restoreFn.indexOf("buildCreateDatabaseSql("));
    expect(restoreFn.indexOf("filterRestoreToc(")).toBeLessThan(restoreFn.indexOf("applyManagedRolesFromGlobals("));
    expect(restoreFn.match(/--encoding=UTF8/gu)).toHaveLength(4);
    expect(restoreFn).toContain("sourceGlobals: srcGlobalsOrdered");
    expect(restoreFn.indexOf("captureDataDigests(dstAdmin")).toBeLessThan(restoreFn.indexOf("} finally {"));
    expect(restoreFn.indexOf("dstSchemaDump = runPgDump(dstContainer")).toBeLessThan(restoreFn.indexOf("} finally {"));
    expect(restoreFn.indexOf("dstGlobals = normalizeGlobalsDump(")).toBeLessThan(restoreFn.indexOf("} finally {"));
    expect(restoreFn).not.toContain('user: "ci_bootstrap", password: dstBootstrapPassword');
    expect(restoreFn).not.toContain("const restoreSql");
    const streamCmd = buildStreamedRestoreArgs({ container: "c1", database: "db1", password: "pw", listPath: "/tmp/a.list", dumpPath: "/tmp/a.dump", preloadPgTrgm: true }).join(" ");
    for (const frag of ["set -euo pipefail", "SELECT public.similarity('a', 'a');", 'pg_restore --exit-on-error --no-publications --no-subscriptions -L "$1" -f - "$2"', "| psql -v ON_ERROR_STOP=1"]) expect(streamCmd).toContain(frag);

    const safety = extractRoleSafetyBlock(readManagedMigrationChain());
    expect(safety).toContain(DEFAULT_GUARDED_WRITER_ROLE); expect(safety).toContain("channel_purchase_writer_role_unsafe");
    for (const frag of ["substitutes that role name in place of `openlup_channel_purchase_writer`", "already carries the `auth-host-grants` privileges", "query the source catalogues once (returning exact identifiers and `pg_namespace.oid` as JSON)", "remove only that schema's `SCHEMA` entry from `restore.list` by its dump ID", "pg_restore --exit-on-error --no-publications --no-subscriptions -L restore.list -f - source.dump", 'psql -v ON_ERROR_STOP=1 -X -q -w "service=$TARGET_SERVICE"', "discard applies only after the first target write"]) expect(guideMarkdown).toContain(frag);
  });

  it("admits only the declared collation version pair and refuses every other database property drift (A7.1/A7.2)", () => {
    const src = { encoding: "UTF8", datlocprovider: "i", datlocale: "en-US", datcollate: "en_US.utf8", datctype: "en_US.utf8", daticurules: null, datcollversion: "153.120", actualcollversion: "153.120" };
    const dst = { ...src, datcollversion: "153.121", actualcollversion: "153.121" };
    const check = (a: object, b: object, delta: string | null = null) => () => assertMatchingDatabaseProperties(a, b, { collationVersionDelta: delta });
    expect(check(src, dst, "153.120:153.121")).not.toThrow();
    expect(check(src, dst)).toThrow(/^restore_db_property_mismatch: datcollversion: source=153\.120 vs target=153\.121$/u);
    expect(check(src, dst, "153.121:153.120")).toThrow(/^restore_db_collation_delta_mismatch: declared 153\.121:153\.120 vs observed source=153\.120 target=153\.121$/u);
    expect(check(src, dst, "153.119:153.121")).toThrow(/restore_db_collation_delta_mismatch/u);
    expect(check(src, dst, "153.120:153.122")).toThrow(/restore_db_collation_delta_mismatch/u);
    expect(check(src, { ...src }, "153.120:153.121")).toThrow(/restore_db_collation_delta_mismatch/u);
    for (const bad of ["", ":", "153.120", "153.120:", ":153.121", "153.120:153.120", "153.120:153.121:153.122", "153.120 :153.121", "153.*:153.121", "153.120:153..121", "153.120-153.121:1", "153.120:>=153.121", "153.120:[153.121]"]) {
      expect(() => parseCollationVersionDelta(bad)).toThrow(/^restore_db_collation_delta_invalid:/u);
      expect(check(src, dst, bad)).toThrow(/^restore_db_collation_delta_invalid:/u);
    }
    expect(parseCollationVersionDelta(null)).toBeNull();
    expect(parseCollationVersionDelta("153.120:153.121")).toEqual({ source: "153.120", target: "153.121" });
    expect(check(src, { ...src })).not.toThrow();
    const libcC = { encoding: "LATIN1", datlocprovider: "c", datlocale: null, datcollate: "C", datctype: "C", daticurules: null, datcollversion: null, actualcollversion: null };
    expect(check(libcC, { ...libcC })).not.toThrow();
    expect(check(libcC, { ...libcC }, "1:2")).toThrow(/restore_db_collation_delta_mismatch: declared 1:2 vs observed source=<null> target=<null>/u);
    const plants: Array<[string, unknown]> = [["encoding", "LATIN1"], ["datlocprovider", "c"], ["datlocale", "en-GB"], ["datcollate", "C"], ["datctype", "C"], ["daticurules", "&a < b"]];
    for (const [field, value] of plants) expect(check(src, { ...dst, [field]: value }, "153.120:153.121")).toThrow(new RegExp(`^restore_db_property_mismatch: ${field}: `, "u"));
    expect(check({ ...src, daticurules: "" }, dst, "153.120:153.121")).toThrow(/^restore_db_property_mismatch: daticurules: source= vs target=<null>$/u);
    for (const side of ["source", "target"] as const) {
      const pick = (o: Record<string, unknown>) => (side === "source" ? [o, dst] : [src, o]) as [object, object];
      const base = side === "source" ? src : dst;
      const { actualcollversion: _omitActual, ...missingActual } = base;
      const { daticurules: _omitRules, ...missingRules } = base;
      expect(check(...pick(missingActual), "153.120:153.121")).toThrow(new RegExp(`^restore_db_observation_invalid: ${side} actualcollversion missing or unreadable$`, "u"));
      expect(check(...pick(missingRules), "153.120:153.121")).toThrow(new RegExp(`^restore_db_observation_invalid: ${side} daticurules missing or unreadable$`, "u"));
      expect(check(...pick({ ...base, actualcollversion: 153.12 }), "153.120:153.121")).toThrow(/restore_db_observation_invalid/u);
      expect(check(...pick({ ...base, actualcollversion: "999.1" }), "153.120:153.121")).toThrow(new RegExp(`^restore_db_collation_version_mismatch: ${side} datcollversion=${base.datcollversion.replace(".", "\\.")} actual=999\\.1$`, "u"));
      expect(check(...pick({ ...base, actualcollversion: null }), "153.120:153.121")).toThrow(new RegExp(`^restore_db_collation_version_mismatch: ${side} `, "u"));
    }
    expect(() => assertDatabaseObservation(null, "source")).toThrow(/^restore_db_observation_invalid: source observation missing or unreadable$/u);
    expect(() => assertDatabaseObservationUnchanged(src, { ...src }, "source")).not.toThrow();
    expect(() => assertDatabaseObservationUnchanged(src, { ...src, datcollversion: "900.7", actualcollversion: "900.7" }, "target")).toThrow(/^restore_db_collation_observation_changed: target datcollversion, actualcollversion$/u);
    expect(() => assertDatabaseObservationUnchanged(src, null, "source")).toThrow(/restore_db_collation_observation_changed: source encoding/u);
    expect(DB_PROPERTIES_SQL).toContain("pg_catalog.pg_database_collation_actual_version(d.oid) AS actualcollversion");
    expect(DB_PROPERTIES_SQL).not.toMatch(/COALESCE/iu);
    const restoreFn = runnerSource.slice(runnerSource.indexOf("function restoreAndVerifyDatabase"), runnerSource.indexOf("async function runRestoreLeg"));
    expect(restoreFn.indexOf('observe(srcBoot, "source", "initial")')).toBeLessThan(restoreFn.indexOf("preflightSourceDatabase("));
    expect(restoreFn.indexOf('observe(srcBoot, "source", "initial")')).toBeLessThan(restoreFn.indexOf("REFRESH MATERIALIZED VIEW"));
    expect(restoreFn.indexOf("assertMatchingDatabaseProperties(srcProps, dstProps")).toBeLessThan(restoreFn.indexOf("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public"));
    // A pre-created target passes the two-sided check over the bootstrap connection before host preparation writes to the cluster.
    expect(restoreFn.indexOf('if (preExistingTargetDb) assertMatchingDatabaseProperties(srcProps, observe(dbExec(dstContainer, dstDb, "ci_bootstrap"')).toBeGreaterThan(-1);
    expect(restoreFn.indexOf("if (preExistingTargetDb) assertMatchingDatabaseProperties(")).toBeLessThan(restoreFn.indexOf('dispatch("target-host-preparation")'));
    expect(runnerSource).toContain('const preWriteSteps = ["target-host-preparation", "target-extension-role-setup", "archive-replay"];');
    expect(runnerSource).toContain("assert(!hostPreparationRan, `[${tag}] target host preparation ran before refusal`);");
    for (const frag of ["source.prefence.sql", "source.prefence.datacl", "never from the fenced `source.schema.sql`"]) expect(guideMarkdown).toContain(frag);
    expect(guideMarkdown.indexOf("--collation-version-delta=$COLLATION_VERSION_DELTA\"} > source.db-observation.json")).toBeLessThan(guideMarkdown.indexOf("Now establish the writer fence."));
    expect(guideMarkdown.indexOf("source.prefence.datacl 2>/dev/null")).toBeLessThan(guideMarkdown.indexOf("Now establish the writer fence."));
    expect(restoreFn.indexOf("assertMatchingDatabaseProperties(srcProps, dstProps")).toBeLessThan(restoreFn.indexOf("applyManagedRolesFromGlobals("));
    expect(restoreFn.indexOf("assertDatabaseObservationUnchanged(srcProps, srcFinal")).toBeGreaterThan(restoreFn.indexOf("assertMatchingDataDigests("));
    expect(runnerSource).not.toMatch(/REFRESH COLLATION VERSION/u);
    for (const frag of ["restore_db_collation_version_mismatch", "restore_db_collation_delta_mismatch", "restore_db_collation_observation_changed", "COLLATION_VERSION_DELTA", "### Rehearse a collation version change", "--check=database-properties", "--admitted=db-observations.json", "PGPASSFILE", "mode `0600`"]) expect(guideMarkdown).toContain(frag);
  });

  it("reads operator database observations through a password-free service selector with fixed diagnostics (A7.5)", () => {
    const canaryPassword = "A7_CANARY_PASSWORD_91f3", canaryUrl = `postgresql://postgres:${canaryPassword}@db.canary.test:5432/source`;
    const calls: Array<{ command: string; args: string[]; input?: string; env?: Record<string, string> }> = [];
    const outputs: string[] = [];
    const failing = (command: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) => {
      calls.push({ command, args, input: options.input, env: options.env });
      return { status: 2, stdout: `password=${canaryPassword} ${canaryUrl}`, stderr: `psql: error: ${canaryUrl} password=${canaryPassword}` };
    };
    const messageOf = (fn: () => unknown) => { try { fn(); return ""; } catch (error) { return error instanceof Error ? error.message : String(error); } };
    let message = messageOf(() => runOperatorCheck(["--check=database-properties", "--source-service=restore_source"], { ...OPERATOR_DEPS, runSubprocess: failing, writeOut: (t: string) => outputs.push(t) }));
    expect(message).toBe("restore_db_observation_invalid: source observation read failed (exit 2)");
    expect(calls.map(({ command, args, input }) => ({ command, args, input }))).toEqual([{ command: "psql", args: ["-X", "-w", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", "service=restore_source"], input: `${sessionGuardSql()}${DB_PROPERTIES_SQL}` }]);
    expect(calls[0].env).toEqual({ PGPASSFILE: "/fixture/restore.pgpass", HOME: "/fixture" });
    expect(outputs).toEqual([]);
    for (const text of [message, ...outputs, ...calls.flatMap((c) => c.args)]) { expect(text).not.toContain(canaryPassword); expect(text).not.toContain("postgresql://"); }
    message = messageOf(() => runOperatorCheck(["--check=database-properties", "--source-service=restore_source"], { ...OPERATOR_DEPS, runSubprocess: () => ({ status: null, signal: "SIGKILL", stdout: canaryUrl, stderr: canaryUrl }), writeOut: (t: string) => outputs.push(t) }));
    expect(message).toBe("restore_db_observation_invalid: source observation read failed (exit unknown)");
    for (const [env, statFile] of [[{}, passfileStat()], [OPERATOR_ENV, passfileStat(0o100644)], [OPERATOR_ENV, passfileStat(0o100600, false)], [OPERATOR_ENV, () => { throw new Error(canaryUrl); }]] as const) {
      const before = calls.length;
      message = messageOf(() => runOperatorCheck(["--check=database-properties", "--source-service=restore_source"], { env, statFile, runSubprocess: failing, writeOut: () => {} }));
      expect(message).toBe("restore_passfile_invalid: PGPASSFILE must name a regular file with mode 0600");
      expect(calls.length).toBe(before);
    }

    const row = { encoding: "UTF8", datlocprovider: "i", datlocale: "en-US", datcollate: "en_US.utf8", datctype: "en_US.utf8", daticurules: null, datcollversion: "153.120", actualcollversion: "153.120" };
    let rows: Record<string, unknown> = { "service=restore_source": row, "service=restore_target": { ...row, datcollversion: "153.121", actualcollversion: "153.121" } };
    const serving = (_command: string, args: string[]) => ({ status: 0, stdout: `${GUARD_LINE}\n${JSON.stringify(rows[args[args.length - 1]])}\n`, stderr: "" });
    const deps = { ...OPERATOR_DEPS, runSubprocess: serving, writeOut: (t: string) => outputs.push(t) };
    const twoSided = ["--check=database-properties", "--source-service=restore_source", "--target-service", "restore_target"];
    const evidence = runOperatorCheck([...twoSided, "--collation-version-delta=153.120:153.121"], deps);
    expect(evidence).toMatchObject({ check: "database-properties", collationVersionDelta: "153.120:153.121", verdict: "admitted" });
    expect(JSON.parse(outputs[outputs.length - 1])).toEqual(evidence);
    expect(() => runOperatorCheck(twoSided, deps)).toThrow(/restore_db_property_mismatch: datcollversion/u);
    // A-1: the source-only check validates the declaration and its source endpoint before any refresh or capture.
    let served = 0;
    const counting = (c: string, a: string[]) => { served++; return serving(c, a); };
    for (const bad of ["", "153.120", "153.120:153.120"]) expect(() => runOperatorCheck(["--check=database-properties", "--source-service=restore_source", `--collation-version-delta=${bad}`], { ...deps, runSubprocess: counting })).toThrow(/^restore_db_collation_delta_invalid:/u);
    expect(served).toBe(0);
    expect(runOperatorCheck(["--check=database-properties", "--source-service=restore_source", "--collation-version-delta=153.120:153.121"], deps).verdict).toBe("admitted");
    expect(() => runOperatorCheck(["--check=database-properties", "--source-service=restore_source", "--collation-version-delta=153.119:153.121"], deps)).toThrow(/^restore_db_collation_delta_mismatch: declared source 153\.119 vs observed source=153\.120$/u);
    // A-5: a requested target must yield a valid observation.
    for (const bad of [null, {}, "not-an-object"]) {
      rows = { ...rows, "service=restore_target": bad };
      expect(() => runOperatorCheck([...twoSided, "--collation-version-delta=153.120:153.121"], deps)).toThrow(/^restore_db_observation_invalid: target /u);
    }
    rows = { ...rows, "service=restore_target": { ...row, datcollversion: "153.121", actualcollversion: "153.121" } };
    const admitted = JSON.stringify(evidence);
    expect(runOperatorCheck([...twoSided, "--collation-version-delta=153.120:153.121", "--admitted=db.json"], { ...deps, readFile: () => admitted }).verdict).toBe("admitted");
    rows = { ...rows, "service=restore_target": { ...row, datcollversion: "153.122", actualcollversion: "153.122" } };
    expect(() => runOperatorCheck([...twoSided, "--collation-version-delta=153.120:153.121", "--admitted=db.json"], { ...deps, readFile: () => admitted })).toThrow(/^restore_db_collation_observation_changed: target datcollversion, actualcollversion$/u);
    expect(() => runOperatorCheck([...twoSided, "--admitted=db.json"], { ...deps, readFile: () => admitted })).toThrow(/restore_db_collation_observation_changed: admitted evidence/u);
    expect(messageOf(() => runOperatorCheck([...twoSided, `--admitted=${canaryUrl}`], { ...deps, readFile: () => { throw new Error(`ENOENT ${canaryUrl}`); } }))).toBe("restore_db_observation_invalid: admitted evidence file unreadable");
    expect(() => parseOperatorCheckArgs(["--check=database-properties", "--source-service=postgresql://u:p@h/db"])).toThrow("cli_invalid: invalid libpq service name");
    expect(() => parseOperatorCheckArgs(["--check=database-properties"])).toThrow("cli_invalid: --source-service is required");
    expect(() => parseOperatorCheckArgs(["--check=database-properties", "--source-service=s", "--admitted=x"])).toThrow("cli_invalid: --admitted needs --target-service");
    expect(() => parseOperatorCheckArgs(["--check=other", "--source-service=s"])).toThrow("cli_invalid: unsupported --check value");
    expect(() => parseOperatorCheckArgs(["--check=database-properties", "--source-service=s", "--database-url=x"])).toThrow("cli_invalid: unknown operator check option");
  });

  it("pins the Auth migration inventory and admits only a source ledger the digest knows without gaps (A4.1)", () => {
    const pin = { name: "managed-services-auth", tag: "v9.9.9", digest: "sha256:pinned", migrationVersions: ["1", "2", "3"] };
    expect(assertAuthLedgerCompatibility({ pin, sourceVersions: ["1", "2", "3"] })).toEqual({ head: "3", pending: [] });
    expect(assertAuthLedgerCompatibility({ pin, sourceVersions: ["1", "2"] })).toEqual({ head: "2", pending: ["3"] });
    expect(() => assertAuthLedgerCompatibility({ pin, sourceVersions: ["1", "3"] })).toThrow(/^restore_auth_migration_gap: source head 3 lacks earlier Auth v9\.9\.9@sha256:pinned migration 2$/u);
    expect(() => assertAuthLedgerCompatibility({ pin, sourceVersions: ["2", "3"] })).toThrow(/restore_auth_migration_gap: .* migration 1$/u);
    expect(() => assertAuthLedgerCompatibility({ pin: { ...pin, migrationVersions: ["1", "3", "5"] }, sourceVersions: ["1", "2", "3"] })).toThrow(/^restore_auth_unknown_migration: Auth v9\.9\.9@sha256:pinned does not know source migration 2 \(source head 3\)$/u);
    expect(() => assertAuthLedgerCompatibility({ pin, sourceVersions: ["1", "2", "3", "99999999999999"] })).toThrow(/restore_auth_unknown_migration: .*sha256:pinned.* 99999999999999/u);
    expect(() => assertAuthLedgerCompatibility({ pin, sourceVersions: ["1", "02"] })).toThrow(/restore_auth_unknown_migration: .* 02 /u);
    const zeroPin = { ...pin, migrationVersions: ["00", "20210710035447", "20210722035447"] };
    expect(assertAuthLedgerCompatibility({ pin: zeroPin, sourceVersions: ["00", "20210710035447"] })).toEqual({ head: "20210710035447", pending: ["20210722035447"] });
    expect(() => assertAuthLedgerCompatibility({ pin: zeroPin, sourceVersions: ["0", "20210710035447"] })).toThrow(/restore_auth_unknown_migration: .* 0 /u);
    expect(assertAuthLedgerCompatibility({ pin: { ...pin, migrationVersions: ["9", "10", "100000000000000000000000001"] }, sourceVersions: ["9", "10"] })).toEqual({ head: "10", pending: ["100000000000000000000000001"] });
    // Pre-squash GoTrue IDs recorded by a long-lived hosted source are admitted only from the closed list, only below the
    // pin's first ID after the squashed initial "00", and only when the pin starts with "00"; head, gap and pending checks hold.
    const legacy = ["20171026211738", "20171026211808", "20171026211834", "20180103212743", "20180108183307", "20180119214651", "20180125194653"];
    expect(AUTH_LEGACY_PRE_SQUASH_IDS).toEqual(legacy);
    expect(Object.isFrozen(AUTH_LEGACY_PRE_SQUASH_IDS)).toBe(true);
    const currentPin = JSON.parse(readFileSync("config/ci-images.json", "utf8")).images.find(({ name }: { name: string }) => name === "managed-services-auth");
    expect(assertAuthLedgerCompatibility({ pin: currentPin, sourceVersions: [...legacy, ...currentPin.migrationVersions] }).pending).toEqual([]);
    const squashed = { ...pin, migrationVersions: ["00", "20210710035447", "20210722035447", "20261116120000"] };
    expect(assertAuthLedgerCompatibility({ pin: squashed, sourceVersions: [...legacy, ...squashed.migrationVersions] })).toEqual({ head: "20261116120000", pending: [] });
    expect(assertAuthLedgerCompatibility({ pin: squashed, sourceVersions: [...legacy.slice(0, 3), "00", "20210710035447"] })).toEqual({ head: "20210710035447", pending: ["20210722035447", "20261116120000"] });
    expect(() => assertAuthLedgerCompatibility({ pin: squashed, sourceVersions: [...legacy, "00", "20210722035447"] })).toThrow(/^restore_auth_migration_gap: source head 20210722035447 lacks earlier Auth .* migration 20210710035447$/u);
    expect(() => assertAuthLedgerCompatibility({ pin: squashed, sourceVersions: [...legacy, "20210710035447"] })).toThrow(/^restore_auth_migration_gap: .* migration 00$/u);
    // An unknown ID inside or above the pinned range, or a legacy-looking ID not on the list, still refuses.
    for (const unknownId of ["20210715000000", "20261116120001", "99999999999999", "20180125194654", "20171026211737", "20190101000000", "0020171026211738"]) {
      expect(() => assertAuthLedgerCompatibility({ pin: squashed, sourceVersions: [...legacy, ...squashed.migrationVersions, unknownId] })).toThrow(new RegExp(`^restore_auth_unknown_migration: Auth v9\\.9\\.9@sha256:pinned does not know source migration ${unknownId} \\(source head `, "u"));
    }
    // A listed ID at or above the pin's first later ID, or a pin without the squashed "00" start, gets no admission.
    expect(() => assertAuthLedgerCompatibility({ pin: { ...squashed, migrationVersions: ["00", "20180101000000", "20261116120000"] }, sourceVersions: ["00", "20180101000000", "20180103212743", "20261116120000"] })).toThrow(/restore_auth_unknown_migration: .* 20180103212743 /u);
    expect(() => assertAuthLedgerCompatibility({ pin: { ...squashed, migrationVersions: ["00", "20171026211738", "20261116120000"] }, sourceVersions: ["00", "20171026211738", "20261116120000"] })).not.toThrow();
    expect(() => assertAuthLedgerCompatibility({ pin: { ...squashed, migrationVersions: ["20210710035447", "20261116120000"] }, sourceVersions: [legacy[0], "20210710035447", "20261116120000"] })).toThrow(/restore_auth_unknown_migration: .* 20171026211738 /u);
    for (const bad of [[], ["1", "1"], ["x"], [1], null, undefined, ["1 "]]) {
      expect(() => assertAuthLedgerCompatibility({ pin, sourceVersions: bad as never })).toThrow(/^restore_auth_ledger_unavailable:/u);
      expect(() => validateAuthInventory({ ...pin, migrationVersions: bad })).toThrow(/^restore_auth_inventory_invalid: Auth v9\.9\.9@sha256:pinned/u);
    }
    expect(() => assertAuthLedgerCompatibility({ pin: { ...pin, migrationVersions: undefined }, sourceVersions: ["1"] })).toThrow(/^restore_auth_inventory_invalid:/u);
    expect(() => assertAuthReplayInventory(pin, ["3", "1", "2"])).not.toThrow();
    expect(() => assertAuthReplayInventory(pin, ["1", "2"])).toThrow(/^restore_auth_inventory_invalid: .*missing: 3; unexpected: <none>/u);
    expect(() => assertAuthReplayInventory(pin, ["1", "2", "3", "4"])).toThrow(/missing: <none>; unexpected: 4/u);
    expect(() => assertAuthReplayInventory(pin, ["01", "2", "3"])).toThrow(/missing: 1; unexpected: 01/u);
    const ledgerJson = (rows: Array<[string, string]>, otherSessions = 0) => JSON.stringify({ rows: rows.map(([version, digest]) => ({ version, digest })), otherSessions, connection: LEDGER_CONNECTION });
    const h = (c: string) => c.repeat(32);
    const admitted = parseAuthLedger(ledgerJson([["1", h("a")], ["2", h("b")]]));
    expect(admitted).toEqual({ versions: ["1", "2"], digests: { 1: h("a"), 2: h("b") }, otherSessions: 0, connection: LEDGER_CONNECTION });
    for (const bad of ["", "not json", ledgerJson([]), ledgerJson([["1", "short"]]), ledgerJson([["x", h("a")]]), ledgerJson([["1", h("a")], ["1", h("b")]]), JSON.stringify({ rows: [{ version: "1", digest: h("a") }], otherSessions: 0 }), JSON.stringify({ rows: [{ version: "1", digest: h("a") }], connection: LEDGER_CONNECTION })]) {
      expect(() => parseAuthLedger(bad)).toThrow(/^restore_auth_ledger_unavailable:/u);
    }
    expect(diffAuthLedger(admitted, admitted)).toEqual([]);
    expect(diffAuthLedger(admitted, parseAuthLedger(ledgerJson([["1", h("a")], ["2", h("b")], ["3", h("c")]])))).toEqual(["added 3"]);
    expect(diffAuthLedger(admitted, parseAuthLedger(ledgerJson([["1", h("a")]])))).toEqual(["removed 2"]);
    expect(diffAuthLedger(admitted, parseAuthLedger(ledgerJson([["1", h("a")], ["2", h("c")]])))).toEqual(["changed 2"]);
    expect(diffAuthLedger(admitted, parseAuthLedger(ledgerJson([["1", h("a")], ["2", h("b")], ["3", h("c")]])), ["3"])).toEqual([]);
    expect(diffAuthLedger(admitted, admitted, ["3"])).toEqual(["pending 3 not applied"]);
    expect(diffAuthLedger(admitted, parseAuthLedger(ledgerJson([["1", h("a")], ["2", h("b")], ["3", h("c")], ["4", h("d")]])), ["3"])).toEqual(["added 4"]);
    expect(AUTH_LEDGER_SQL.startsWith("BEGIN READ ONLY;")).toBe(true);
    expect(AUTH_LEDGER_SQL).toContain("md5(ROW(s.*)::text)");

    const pinned = JSON.parse(readFileSync("config/ci-images.json", "utf8")).images.find((i: { name: string }) => i.name === "managed-services-auth");
    expect(validateAuthInventory(pinned)).toEqual([...pinned.migrationVersions].sort());
    expect(pinned.migrationVersions[0]).toBe("00");
    const replayFn = runnerSource.slice(runnerSource.indexOf("async function replayChainAndVerify"), runnerSource.indexOf("async function runReplayLeg"));
    expect(replayFn.indexOf("assertAuthReplayInventory(ctx.authPin")).toBeGreaterThan(replayFn.indexOf("runAuthMigrate("));
    expect(replayFn.indexOf("assertAuthReplayInventory(ctx.authPin")).toBeLessThan(replayFn.indexOf("replayMigrations("));
    const restoreFn = runnerSource.slice(runnerSource.indexOf("function restoreAndVerifyDatabase"), runnerSource.indexOf("async function runRestoreLeg"));
    expect(restoreFn.indexOf("assertAuthLedgerCompatibility(")).toBeGreaterThan(restoreFn.indexOf("REFRESH MATERIALIZED VIEW"));
    expect(restoreFn.indexOf("assertAuthLedgerCompatibility(")).toBeLessThan(restoreFn.indexOf('dispatch("archive-capture")'));
    expect(restoreFn.indexOf("const recheck = readSourceLedger()")).toBeGreaterThan(restoreFn.indexOf("captureDataDigests(srcBoot"));
    expect(restoreFn.indexOf("const recheck = readSourceLedger()")).toBeLessThan(restoreFn.indexOf('dispatch("target-host-preparation")'));
    expect(restoreFn.indexOf('dispatch("target-host-preparation")')).toBeLessThan(restoreFn.indexOf("cat > ${stem}.dump"));
    // A-2/B-3: stock CI refuses pending Auth migrations at source admission, before capture and any target work.
    expect(restoreFn.indexOf("restore_auth_pending_unrehearsed")).toBeGreaterThan(restoreFn.indexOf("assertAuthLedgerCompatibility("));
    expect(restoreFn.indexOf("restore_auth_pending_unrehearsed")).toBeLessThan(restoreFn.indexOf('dispatch("archive-capture")'));
    expect(restoreFn.indexOf("assertSourceFenced(authLedger)")).toBeLessThan(restoreFn.indexOf('dispatch("archive-capture")'));
    expect(runnerSource).toContain('"auth:pending-unrehearsed"');
    for (const frag of ["restore_passfile_invalid", "set -euo pipefail", "restore_auth_pending_unrehearsed", "is not a fence", '} 2>/dev/null | psql -v ON_ERROR_STOP=1 -X -q -w "service=$TARGET_SERVICE" >/dev/null 2>&1 || fail "target archive replay"']) expect(guideMarkdown).toContain(frag);
    expect(guideMarkdown).not.toContain("Alternatively, set `default_transaction_read_only");
    for (const line of guideMarkdown.match(/pg_dumpall [^`\n]*/gu) ?? []) if (/--globals-only/u.test(line)) expect(line).toMatch(/^pg_dumpall -w --globals-only --no-role-passwords /u);
    for (const frag of ["--check=auth-ledger", "migrationVersions", "restore_auth_source_changed", "restore_auth_migration_gap", "restore_auth_unknown_migration", "--allow-pending", "### Qualify an Auth image"]) expect(guideMarkdown).toContain(frag);
    expect(ciChecksMarkdown).toContain("migrationVersions");
  });

  it("reads the operator Auth ledger through a password-free selector with fixed diagnostics and checks continuity (A4.4)", () => {
    const canaryPassword = "A4_CANARY_PASSWORD_5c2e", canaryUrl = `postgres://supabase_auth_admin:${canaryPassword}@auth.canary.test/source`, canaryRow = "20240427152123|INSERT_CANARY_ROW_payload";
    const pin = { name: "managed-services-auth", tag: "v9.9.9", digest: "sha256:pinned", migrationVersions: ["1", "2", "3"] };
    const calls: Array<{ command: string; args: string[]; input?: string; env?: Record<string, string> }> = [];
    const outputs: string[] = [];
    const messageOf = (fn: () => unknown) => { try { fn(); return ""; } catch (error) { return error instanceof Error ? error.message : String(error); } };
    const message = messageOf(() => runOperatorCheck(["--check=auth-ledger", "--source-service=restore_source"], {
      ...OPERATOR_DEPS, readPin: () => pin, writeOut: (t: string) => outputs.push(t),
      runSubprocess: (command: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) => { calls.push({ command, args, input: options.input, env: options.env }); return { status: 3, stdout: `${canaryRow}\n${canaryUrl}`, stderr: `ERROR: password=${canaryPassword} ${canaryUrl} ${canaryRow}` }; },
    }));
    expect(message).toBe("restore_auth_ledger_unavailable: source ledger read failed (exit 3)");
    expect(calls.map(({ command, args, input }) => ({ command, args, input }))).toEqual([{ command: "psql", args: ["-X", "-w", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", "service=restore_source"], input: `${sessionGuardSql()}${AUTH_LEDGER_SQL}` }]);
    expect(calls[0].env).toEqual({ PGPASSFILE: "/fixture/restore.pgpass", HOME: "/fixture" });
    expect(outputs).toEqual([]);
    for (const text of [message, ...calls.flatMap((c) => c.args)]) for (const canary of [canaryPassword, "postgres://", "INSERT_CANARY_ROW"]) expect(text).not.toContain(canary);

    const h = (c: string) => c.repeat(32);
    let rows: Array<[string, string]> = [["1", h("a")], ["2", h("b")]];
    let otherSessions = 0, connection: Record<string, unknown> = LEDGER_CONNECTION;
    let guardLine = GUARD_LINE;
    const serving = () => ({ status: 0, stdout: `${guardLine}\n${JSON.stringify({ rows: rows.map(([version, digest]) => ({ version, digest })), otherSessions, connection, rawRow: canaryRow })}`, stderr: "" });
    const deps = { ...OPERATOR_DEPS, readPin: () => pin, runSubprocess: serving, writeOut: (t: string) => outputs.push(t) };
    const evidence = runOperatorCheck(["--check=auth-ledger", "--source-service=restore_source"], deps);
    expect(evidence).toEqual({ check: "auth-ledger", pin: { tag: "v9.9.9", digest: "sha256:pinned", inventory: ["1", "2", "3"] }, sourceService: "restore_source", connection: LEDGER_CONNECTION, head: "2", pending: ["3"], ledger: { versions: ["1", "2"], digests: { 1: h("a"), 2: h("b") } }, verdict: "admitted" });
    expect(JSON.parse(outputs[outputs.length - 1])).toEqual(evidence);
    expect(outputs.join("")).not.toContain("INSERT_CANARY_ROW");
    // A session-mode pooler that ignores startup options: the session guard must read back its own settings first.
    for (const bad of ['{"defaultReadOnly":"off","readOnly":"off","rowSecurity":"on"}', '{"defaultReadOnly":"on","readOnly":"on","rowSecurity":"on"}', "", canaryRow]) {
      guardLine = bad;
      expect(messageOf(() => runOperatorCheck(["--check=auth-ledger", "--source-service=restore_source"], deps))).toBe(SESSION_GUARD_REFUSAL);
    }
    guardLine = GUARD_LINE;
    const saved = JSON.stringify(evidence), withAdmitted = (text = saved) => ({ ...deps, readFile: () => text });
    const source = ["--check=auth-ledger", "--source-service=restore_source", "--admitted=auth-ledger.json"], target = ["--check=auth-ledger", "--target-service=restore_target", "--admitted=auth-ledger.json"];
    expect(runOperatorCheck(source, withAdmitted()).verdict).toBe("unchanged");
    expect(runOperatorCheck(target, withAdmitted()).verdict).toBe("unchanged");
    otherSessions = 1;
    expect(() => runOperatorCheck(source, withAdmitted())).toThrow(/^restore_auth_source_changed: other sessions are connected/u);
    otherSessions = 0;
    // A-4: admission and recheck bind one source service and one server connection.
    expect(() => runOperatorCheck(["--check=auth-ledger", "--source-service=other_source", "--admitted=auth-ledger.json"], withAdmitted())).toThrow(/^restore_auth_source_changed: the admitted evidence/u);
    connection = { ...LEDGER_CONNECTION, serverAddr: "10.0.0.6/32" };
    expect(() => runOperatorCheck(source, withAdmitted())).toThrow(/^restore_auth_source_changed: the source connection differs/u);
    connection = LEDGER_CONNECTION;
    rows = [["1", h("a")], ["2", h("c")]];
    expect(() => runOperatorCheck(source, withAdmitted())).toThrow(/^restore_auth_source_changed: the source ledger changed since the admitted read \(changed 2\)/u);
    rows = [["1", h("a")], ["2", h("b")], ["3", h("c")]];
    expect(() => runOperatorCheck(target, withAdmitted())).toThrow(/^restore_auth_target_ledger_mismatch: added 3$/u);
    expect(runOperatorCheck([...target, "--allow-pending"], withAdmitted()).verdict).toBe("admitted-after-auth-start");
    // A-3/B-2: saved evidence binds the exact inventory; head and pending are recomputed; tampered evidence refuses.
    expect(() => runOperatorCheck([...target, "--allow-pending"], { ...withAdmitted(), readPin: () => ({ ...pin, migrationVersions: ["1", "2", "4"] }) })).toThrow(/^restore_auth_source_changed: the admitted evidence/u);
    for (const tamper of [{ pending: ["999"] }, { head: "1" }, { pin: { ...evidence.pin, digest: "sha256:other" } }, { pin: { tag: "v9.9.9", digest: "sha256:pinned" } }, { ledger: { ...evidence.ledger, versions: ["1"] } }, { sourceService: "postgresql://u:p@h/db" }, { connection: null }, { check: "database-properties" }]) {
      expect(messageOf(() => runOperatorCheck([...target, "--allow-pending"], withAdmitted(JSON.stringify({ ...evidence, ...tamper }))))).toMatch(/^restore_auth_source_changed: the admitted evidence/u);
    }
    expect(messageOf(() => runOperatorCheck(source, { ...deps, readFile: () => { throw new Error(`EACCES ${canaryUrl}`); } }))).toBe("restore_auth_source_changed: admitted evidence file unreadable");
    // A-3: the connection address is a bare IP with an optional prefix; a credential-bearing value refuses without echo.
    for (const serverAddr of [canaryUrl, `${canaryPassword}@10.0.0.5`, "10.0.0.5:5432", "db.canary.test", "10.0.0.5/33", "10.0.0.5/32?x=1", ""]) {
      const tampered = messageOf(() => runOperatorCheck(target, withAdmitted(JSON.stringify({ ...evidence, connection: { ...LEDGER_CONNECTION, serverAddr } }))));
      expect(tampered).toBe("restore_auth_source_changed: the admitted evidence is inconsistent or names another Auth pin, inventory or source; take a fresh fenced read");
      connection = { ...LEDGER_CONNECTION, serverAddr };
      const live = messageOf(() => runOperatorCheck(["--check=auth-ledger", "--source-service=restore_source"], deps));
      expect(live).toBe("restore_auth_ledger_unavailable: the auth.schema_migrations ledger is missing, empty, unreadable or malformed");
      connection = LEDGER_CONNECTION;
    }
    for (const serverAddr of [null, "127.0.0.1", "::1/128", "fd00::5"]) expect(parseAuthLedger(JSON.stringify({ rows: [{ version: "1", digest: h("a") }], otherSessions: 0, connection: { ...LEDGER_CONNECTION, serverAddr } })).connection.serverAddr).toBe(serverAddr);
    expect(() => runOperatorCheck(["--check=auth-ledger", "--source-service=restore_source"], { ...deps, readPin: () => ({ ...pin, migrationVersions: [] }) })).toThrow(/^restore_auth_inventory_invalid:/u);
    expect(() => parseOperatorCheckArgs(["--check=auth-ledger", "--source-service=a", "--target-service=b"])).toThrow("cli_invalid: --check=auth-ledger takes exactly one of --source-service or --target-service");
    expect(() => parseOperatorCheckArgs(["--check=auth-ledger", "--target-service=b"])).toThrow("cli_invalid: a target auth-ledger check needs --admitted");
    expect(() => parseOperatorCheckArgs(["--check=auth-ledger", "--source-service=a", "--allow-pending"])).toThrow("cli_invalid: --allow-pending applies only to a target auth-ledger check");
  });
});

describe("managed restore settings, routine scanner and refusal identity (G1C-1..G1C-11)", () => {
  const hosted = JSON.parse(readFileSync("config/managed-restore/hosted-supabase-v1.json", "utf8"));
  const roleRows = [
    { name: "supabase_admin", bootstrap: true, super: true },
    ...["postgres", "authenticator", "supabase_auth_admin", "dashboard_user", "app_role"].map((name) => ({ name })),
  ];
  const baseMap = { version: 1, roles: [{ source: "app_role", action: "preserve" }] };
  const projectorFor = (map: object = baseMap) => projectRoles(roleRows, hosted, map, { admin: "after_admin", bootstrap: "restore_bootstrap" });
  const row = (role: string | null, name: string, value: string, database = role === null) => ({ role, database, name, value });
  const admit = (settings: object[], map: object = baseMap, receipts: string[] = []) => admitSettings(settings, projectorFor(map), hosted, map, receipts);
  const authority = (settings: object[], objects: object[] = [{ key: ["schema", "public", "public", ""], owner: "postgres", explicit: false, acl: null, subjects: null, extension: null }]) => ({
    database: { owner: "postgres", comment: null, explicit: false, acl: [] },
    roles: roleRows.map(({ name }) => ({ name })), memberships: [], settings, objects, defaults: [],
  });
  const LEGACY_PATH = '"$user", public, extensions';
  // The hosted database owner's path as stored: a quoted element with a literal backslash.
  const STORED_PATH = String.raw`"\$user", public, extensions`;

  it("checks only the settings rows the restore writes (G1C-1)", () => {
    const excluded = row("dashboard_user", "pgrst.db_schemas", "public, graphql_public");
    expect(admit([excluded]).settings).toEqual([]);
    expect(() => admit([excluded, row("app_role", "work_mem", "abc")])).toThrow("restore/catalogue (setting 2 app_role: work_mem)");
    expect(admit([row("app_role", "work_mem", "64MB")]).settings).toEqual([row("app_role", "work_mem", "64MB")]);
    // The value grammar itself is unchanged: the legacy path stays admitted and no list GUC is added.
    expect(() => checkSettings([row("app_role", "search_path", LEGACY_PATH)])).not.toThrow();
    for (const [name, value] of [["search_path", 'public, "Mixed"'], ["search_path", "public,"], ["session_preload_libraries", "supautils"], ["pgaudit.log", "all"]]) {
      expect(() => checkSettings([row("app_role", name, value)])).toThrow("restore/catalogue (setting 1 app_role: " + name + ")");
    }
  });

  it("drops or translates only exactly pinned provider settings and guards their runtime effect (G1C-2, G1C-34)", () => {
    const receipts: string[] = [];
    const preload = row("authenticator", "session_preload_libraries", "supautils, safeupdate");
    const jwt = row(null, "app.settings.jwt_exp", "3600");
    const auth = row("supabase_auth_admin", "log_statement", "none");
    const legacy = row("postgres", "search_path", STORED_PATH);
    const admitted = admit([preload, jwt, auth, legacy], baseMap, receipts);
    expect(admitted.settings).toEqual([row("after_admin", "search_path", "public, extensions")]);
    expect(admitted.dropped).toEqual(["app.settings.jwt_exp", "log_statement", "session_preload_libraries"]);
    expect(admitted.translated).toBe(true);
    expect(receipts).toEqual([
      'restore/provider-setting {"role":"authenticator","name":"session_preload_libraries","action":"drop"}',
      'restore/provider-setting {"role":null,"name":"app.settings.jwt_exp","action":"drop"}',
      'restore/provider-setting {"role":"supabase_auth_admin","name":"log_statement","action":"drop"}',
      'restore/provider-setting {"role":"postgres","name":"search_path","action":"translate"}',
    ]);
    for (const [variant, refusal] of [
      [row("authenticator", "session_preload_libraries", "supautils"), "restore/profile (provider setting 1 authenticator: session_preload_libraries)"],
      [row("authenticator", "session_preload_libraries", "supautils, safeupdate", true), "restore/profile (provider setting 1 authenticator in database: session_preload_libraries)"],
      [row("supabase_auth_admin", "log_statement", "all"), "restore/profile (provider setting 1 supabase_auth_admin: log_statement)"],
      [row("postgres", "search_path", '"$user", public,extensions'), "restore/profile (provider setting 1 postgres: search_path)"],
      // The pin compares the stored bytes exactly: the form without the backslash refuses (G1C-34).
      [row("postgres", "search_path", LEGACY_PATH), "restore/profile (provider setting 1 postgres: search_path)"],
      [row("postgres", "search_path", String.raw`"\\$user", public, extensions`), "restore/profile (provider setting 1 postgres: search_path)"],
    ] as const) expect(() => admit([variant])).toThrow(refusal);
    const shape = (entry: object) => profileShape({ ...hosted, providerSettings: [entry] });
    expect(shape({ role: null, database: true, name: "app.settings.jwt_exp", value: null })).toBe(true);
    expect(shape({ role: null, database: false, name: "app.settings.jwt_exp", value: null })).toBe(false);
    expect(shape({ role: "unlisted_role", database: false, name: "work_mem", value: null })).toBe(false);
    expect(profileShape(hosted)).toBe(true);

    // "$user" resolves to current_user: no restored schema may carry the name
    // of a restored source role or a target role. Unselected source schemas
    // never reach the target, so they are not compared.
    const schema = (name: string) => ({ key: ["schema", name, name, ""], owner: "postgres", explicit: false, acl: null, subjects: null, extension: null });
    const translate = (namespaces: string[], extra: object[] = [], map: object = baseMap) => () => projectAuthority(
      authority([legacy], [...authority([]).objects, ...extra]), projectorFor(map), hosted, { namespaces, roleMap: map });
    expect(translate(["public", "extensions"])).not.toThrow();
    // An unselected provider schema named like a provider role, and a selected one named like an excluded role.
    expect(translate(["public", "dashboard_user", "authenticator"])).not.toThrow();
    expect(translate(["public", "dashboard_user"], [schema("dashboard_user")])).not.toThrow();
    expect(translate(["public", "postgres"], [schema("postgres")])).toThrow("restore/catalogue (setting translation schema postgres)");
    expect(translate(["public", "app_role"], [schema("app_role")])).toThrow("restore/catalogue (setting translation schema app_role)");
    const mapped = { version: 1, roles: [{ source: "app_role", action: "map", target: "app_target" }] };
    expect(translate(["public", "app_target"], [schema("app_target")], mapped))
      .toThrow("restore/catalogue (setting translation schema app_target)");
    expect(translate(["public", "app_target"], [], mapped)).not.toThrow();
    // A selected schema named after a role that already exists on the target refuses at preflight (R2A-4).
    const existing = (roles: string[]) => () => projectAuthority(authority([legacy], [...authority([]).objects, schema("target_only")]),
      projectorFor(baseMap), hosted, { namespaces: ["public", "target_only"], roleMap: baseMap, existingRoles: roles });
    expect(existing(["other_role"])).not.toThrow();
    expect(existing(["other_role", "target_only"])).toThrow("restore/catalogue (setting translation schema target_only)");
    const facts: { logStatementRoles?: string[] } = {};
    projectAuthority(authority([auth]), projectorFor(), hosted, { facts });
    expect(facts.logStatementRoles).toEqual(["supabase_auth_admin"]);
  });

  it("refuses any selected definition that reads a dropped setting through a literal (G1C-2 reader guard)", () => {
    const reads = "pg_catalog.current_setting('app.settings.jwt_exp', true)";
    const plpgsql = { key: ["routine", "public", "expiry", ""], definition: { kind: "f", language: "plpgsql", parsed: false,
      body: "BEGIN RETURN " + reads + "; END", sql: "CREATE OR REPLACE FUNCTION public.expiry()\n RETURNS text\n LANGUAGE plpgsql\nAS $function$BEGIN RETURN " + reads + "; END$function$\n" } };
    const atomic = { key: ["routine", "public", "expiry_sql", ""], definition: { kind: "f", language: "sql", parsed: true, body: "",
      sql: "CREATE OR REPLACE FUNCTION public.expiry_sql()\n RETURNS text\n LANGUAGE sql\nRETURN " + reads.replace("app.settings", "APP.settings") + "\n" } };
    const policy = { key: ["policy", "public", "fixture", "expiring"], definition: { command: "r", permissive: true, using: "(" + reads + " IS NOT NULL)", check: null } };
    const view = { key: ["v", "public", "expiring", ""], definition: { definition: " SELECT " + reads + " AS value;" } };
    const quiet = { ...plpgsql, key: ["routine", "public", "quiet", ""], definition: { ...plpgsql.definition, body: "BEGIN RETURN 'app.settings.other'; END", sql: "CREATE FUNCTION public.quiet()" } };
    expect(() => settingReaders([quiet], ["app.settings.jwt_exp"])).not.toThrow();
    expect(() => settingReaders([plpgsql], [])).not.toThrow();
    expect(() => settingReaders([quiet, plpgsql], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 2 routine public.expiry())");
    expect(() => settingReaders([atomic], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 routine public.expiry_sql())");
    expect(() => settingReaders([policy], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 policy expiring on public.fixture)");
    expect(() => settingReaders([view], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 view public.expiring)");
    // Escape and Unicode-escape literals compare after PostgreSQL's decoding.
    const reader = (literal: string) => ({ ...view, definition: { definition: " SELECT current_setting(" + literal + ") AS value;" } });
    for (const literal of [String.raw`E'app.settings.jwt\x5fexp'`, String.raw`E'app.settings.jwt\137exp'`, String.raw`e'APP.settings.jwt\u005Fexp'`,
      String.raw`E'app.settings.jwt\U0000005fexp'`, String.raw`E'app.settings.jwt\_exp'`, "E'app.settings.' \n 'jwt_exp'",
      String.raw`U&'app.settings.jwt\005Fexp'`, String.raw`U&'app.settings.jwt\+00005Fexp'`, String.raw`U&'app.settings.jwt!005Fexp' UESCAPE '!'`]) {
      expect(() => settingReaders([reader(literal)], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 view public.expiring)");
    }
    for (const literal of [String.raw`E'app.settings.jwt\x5gexp'`, String.raw`U&'app.settings.jwt!005Fexp'`, String.raw`E'app.settings.jwt\x5f'`]) {
      expect(() => settingReaders([reader(literal)], ["app.settings.jwt_exp"])).not.toThrow();
    }
    // An escape PostgreSQL rejects refuses rather than compare.
    for (const literal of [String.raw`E'\u12'`, String.raw`E'\uD800'`, String.raw`E'\0'`, String.raw`E'\xff'`, String.raw`U&'\12'`, String.raw`U&'\0000'`,
      String.raw`U&'\DC00'`, String.raw`U&'x' UESCAPE '+'`, String.raw`U&'x' UESCAPE 'ab'`]) {
      expect(() => settingReaders([reader(literal)], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 view public.expiring undecodable literal)");
    }
    // projectAuthority scans the dropped names only; the translated path is not scanned.
    const pathReader = { ...view, definition: { definition: " SELECT current_setting('search_path') AS value;" } };
    expect(() => projectAuthority(authority([row("postgres", "search_path", STORED_PATH)]), projectorFor(), hosted, { definitions: [pathReader], namespaces: ["public"] })).not.toThrow();
    expect(() => projectAuthority(authority([row(null, "app.settings.jwt_exp", "60")]), projectorFor(), hosted, { definitions: [policy] }))
      .toThrow("restore/dependency (dropped setting reader 1 policy expiring on public.fixture)");
  });

  it("requires a quiet target log_statement and no role-named target schema while a guard applies (G1C-2)", async () => {
    const session = (observed: object, clash: string | null = null) => ({
      async value(_sql: string, _check: string, reference: string) { return reference === "setting translation" ? (clash === null ? [] : [clash]) : observed; },
    });
    const quiet = { server: { value: "ddl", source: "configuration file" }, rows: [["", "none"], ["supabase_auth_admin", "ddl"]] };
    const guards = { logStatementRoles: ["supabase_auth_admin"] };
    await expect(checkSettingGuards(session(quiet), guards)).resolves.toBeUndefined();
    await expect(checkSettingGuards(session({ ...quiet, server: { value: "mod", source: "default" } }), guards))
      .rejects.toThrow("restore/target (provider setting log_statement server)");
    await expect(checkSettingGuards(session({ ...quiet, server: { value: "none", source: "user" } }), guards))
      .rejects.toThrow("restore/target (provider setting log_statement server)");
    await expect(checkSettingGuards(session({ ...quiet, rows: [["", "all"]] }), guards)).rejects.toThrow("restore/target (provider setting log_statement database)");
    await expect(checkSettingGuards(session({ ...quiet, rows: [["supabase_auth_admin", "mod"]] }), guards))
      .rejects.toThrow("restore/target (provider setting log_statement supabase_auth_admin)");
    await expect(checkSettingGuards(session(quiet, "after_admin"), { translated: true })).rejects.toThrow("restore/catalogue (setting translation schema after_admin)");
    await expect(checkSettingGuards(session(quiet, null), { translated: true })).resolves.toBeUndefined();
    await expect(checkSettingGuards(session({ server: { value: "all", source: "default" } }), {})).resolves.toBeUndefined();
  });

  it("parses a literal list for any setting name in the globals dump (G1C-4)", () => {
    const tokens = (text: string) => sqlTokens(text, "fixture", { complete: false }).flat();
    expect(readSettingTokens("session_preload_libraries", tokens("'supautils', 'safeupdate'"), "statement 1", "globals")).toBe("supautils, safeupdate");
    expect(readSettingTokens("search_path", tokens("'$user', 'public', 'extensions'"), "statement 1", "globals")).toBe(LEGACY_PATH);
    expect(readSettingTokens("default_transaction_isolation", tokens("'read committed'"), "statement 1", "globals")).toBe("read committed");
    expect(() => readSettingTokens("session_preload_libraries", tokens("'supautils' 'safeupdate'"), "statement 1", "globals")).toThrow("restore/globals (statement 1)");
    expect(() => readSettingTokens("session_preload_libraries", tokens("'supautils', 'safeupdate',"), "statement 1", "globals")).toThrow("restore/globals (statement 1)");
    expect(() => readSettingTokens("session_preload_libraries", tokens("'supautils' , safeupdate"), "statement 1", "globals")).toThrow("restore/globals (statement 1)");
  });

  it("defers exactly declared adopter settings and binds the role-map fields (G1C-5)", () => {
    const deferred = { role: "app_role", database: false, name: "pgaudit.log", value: "all" };
    const map = { ...baseMap, deferredSettings: [deferred] };
    expect(roleMapShape(map)).toBe(true);
    const receipts: string[] = [];
    const admitted = admit([row("app_role", "pgaudit.log", "all")], map, receipts);
    expect(admitted.settings).toEqual([]);
    expect(admitted.deferred).toEqual([row("app_role", "pgaudit.log", "all")]);
    expect(receipts).toEqual(['restore/deferred-setting {"role":"app_role","name":"pgaudit.log"}']);
    const projected = projectAuthority(authority([row("app_role", "pgaudit.log", "all")]), projectorFor(map), hosted, { roleMap: map });
    expect(projected.deferredSettings).toEqual([row("app_role", "pgaudit.log", "all")]);
    expect(() => admit([row("app_role", "pgaudit.log", "ddl")], map)).toThrow("restore/profile (deferred setting 1 app_role: pgaudit.log)");
    expect(() => admit([row("app_role", "pgaudit.log", "all", true)], { ...map, deferredSettings: [deferred] }))
      .toThrow("restore/profile (deferred setting 1 app_role: pgaudit.log)");
    expect(() => admit([], { ...baseMap, deferredSettings: [{ ...deferred, role: "dashboard_user" }] }))
      .toThrow("restore/profile (deferred setting 1 dashboard_user: pgaudit.log)");
    for (const invalid of [{ ...deferred, extra: true }, { ...deferred, database: "no" }, { ...deferred, value: "a\nb" }, { ...deferred, name: "bad name" }]) {
      expect(roleMapShape({ ...baseMap, deferredSettings: [invalid] })).toBe(false);
    }
    expect(roleMapShape({ ...baseMap, deferredSettings: [deferred, deferred] })).toBe(false);
    expect(roleMapShape({ ...baseMap, unknown: [] })).toBe(false);
  });

  it("names the secret-carrier class of a refused comment and never its text (G1C-6)", () => {
    for (const [cls, text] of [["url", "see postgresql://host/db"], ["bearer", "Bearer abc"], ["pem", "-----BEGIN PRIVATE KEY-----"], ["keyword", "token: hashed"]]) {
      const run = () => inspectComment(text, "object comment 3", "table private.events");
      expect(run).toThrow("restore/catalogue (object comment 3 table private.events matches " + cls + ")");
      try { run(); } catch (error) { expect((error as Error).message).not.toContain(text); }
    }
    for (const text of [null, "postgres database", "bearer", "token hashed", "BEGIN KEY"]) {
      expect(() => inspectComment(text, "object comment 1", "table public.t")).not.toThrow();
    }
  });

  // A plpgsql routine as pg_get_functiondef renders it, with a pinned path unless stated otherwise.
  const routine = (body: string, { name = "f", language = "plpgsql", path = true, definer = false } = {}) => {
    const sql = "CREATE OR REPLACE FUNCTION public." + name + "()\n RETURNS void\n LANGUAGE " + language + "\n"
      + (definer ? " SECURITY DEFINER\n" : "") + (path ? " SET search_path TO 'pg_catalog'\n" : "") + "AS $function$" + body + "$function$\n";
    return { key: ["routine", "public", name, ""], extension: null,
      definition: { kind: "f", language, parsed: false, body, sql, settings: path ? ["search_path=pg_catalog"] : null } };
  };
  const schemaRow = { key: ["schema", "public", "public", ""], definition: null };
  const scanner = { mapping: new Map([["app_role", "app_role"], ["before_owner", "after_owner"]]) };
  const readable = settingPrefixDenylist(hosted, [{ extensions: ["plpgsql", "pg_trgm", "hstorex"], libraries: { readable: true, names: ["pg_stat_statements"] } }]);
  const scan = (object: object, options: object = { settingPrefixes: readable }) => () =>
    inspectRoutineBodies([schemaRow, object], scanner, hosted, [], new Set(), [], options);

  it("admits DO only as the ON CONFLICT action (G1C-7)", () => {
    for (const clause of ["ON CONFLICT DO NOTHING", "ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", "ON CONFLICT ON CONSTRAINT c DO NOTHING", "ON CONFLICT (k) WHERE p DO NOTHING"]) {
      expect(scan(routine("BEGIN INSERT INTO public.t (k, v) VALUES (1, 2) " + clause + "; END"))).not.toThrow();
    }
    for (const body of ["BEGIN DO $x$ BEGIN END $x$; END", "BEGIN DO 'x'; END", "BEGIN DO LANGUAGE plpgsql $x$ $x$; END",
      "BEGIN INSERT INTO public.t VALUES (1) ON CONFLICT DO $x$ $x$; END", "BEGIN INSERT INTO public.t VALUES (1); DO NOTHING; END"]) {
      expect(scan(routine(body))).toThrow(/^restore\/dependency \(routine 2 public\.f\(\) DO [a-f0-9]{64}\)/u);
    }
  });

  it("characterization: comments and literals carry no schema authority (G1C-8)", () => {
    expect(scan(routine("BEGIN -- cron.schedule('x', 'y')\n /* net.http_post( /* nested */ */ PERFORM 'vault.secrets'; END"))).not.toThrow();
    expect(scan(routine("BEGIN PERFORM cron.schedule('x', 'y'); END"))).toThrow("routine 2 public.f() excluded schema cron ");
    expect(scan(routine("BEGIN PERFORM net.http_post('x'); END"))).toThrow("routine 2 public.f() excluded schema net ");
    expect(scan(routine("BEGIN PERFORM vault.secrets; END"))).toThrow("routine 2 public.f() excluded schema vault ");
  });

  it("admits set_config only for a custom placeholder literal outside every refused prefix (G1C-9)", () => {
    for (const call of ["set_config('app.actor', v, true)", "pg_catalog.set_config('request.jwt.claims', v, true)", "set_config('App.Actor', v, true)"]) {
      expect(scan(routine("BEGIN PERFORM " + call + "; END"))).not.toThrow();
    }
    const refused = [
      "set_config('pgaudit.log', 'none', true)", "set_config('pg_stat_statements.track', 'none', true)", "set_config('Cron.x', 'y', true)",
      "set_config('hstorex.x', 'y', true)", "set_config('supautils.x', 'y', true)", "set_config('role', 'x', true)",
      "set_config('work_mem', '1MB', true)", "set_config(name, 'x', true)", String.raw`set_config(E'pg\x61udit.log', 'x', true)`,
      String.raw`set_config(U&'r\006Fle', 'x', true)`, "set_config('app.' 'actor', 'x', true)".replace("'app.' 'actor'", "'app.actor'||''"),
      "public.set_config('app.actor', 'x', true)", "set_config('app..actor', 'x', true)", "set_config($$app.actor$$, 'x', true)",
    ];
    for (const call of refused) expect(scan(routine("BEGIN PERFORM " + call + "; END"))).toThrow(" set_config ");
    expect(scan(routine("BEGIN PERFORM set_config('search_path', 'x', true); END"))).toThrow(" search_path change ");
    // Either side's unreadable preload libraries refuse every dotted name.
    const unreadable = settingPrefixDenylist(hosted, [{ extensions: [], libraries: { readable: true, names: [] } }, { extensions: [], libraries: { readable: false, names: [] } }]);
    expect(unreadable).toBeNull();
    expect(scan(routine("BEGIN PERFORM set_config('app.actor', v, true); END"), { settingPrefixes: unreadable })).toThrow(" set_config ");
    expect(scan(routine("BEGIN PERFORM set_config('app.actor', v, true); END"), {})).toThrow(" set_config ");
  });

  it("prints a receipt for each upsert and placeholder admission, names only (I-2)", () => {
    const receipts: string[] = [];
    const upsert = routine("BEGIN INSERT INTO public.t (k) VALUES (1) ON CONFLICT DO NOTHING; END", { name: "u" });
    const claims = routine("BEGIN PERFORM set_config('App.Actor', v, true); SET LOCAL request.jwt.claims = 'x'; PERFORM set_config('app.actor', v, true); END", { name: "c" });
    expect(() => inspectRoutineBodies([schemaRow, upsert, claims, routine("BEGIN RETURN; END", { name: "q" })], scanner, hosted, [], new Set(), [],
      { settingPrefixes: readable, receipts })).not.toThrow();
    expect(receipts).toEqual([
      'restore/routine-on-conflict {"key":["routine","public","u",""]}',
      'restore/routine-placeholder {"key":["routine","public","c",""],"names":["app.actor","request.jwt.claims"]}',
    ]);
  });

  it("applies the set_config name rule to SET, RESET, ALTER SYSTEM and pg_settings writes, without waiver (G1C-10)", () => {
    const exception = (object: { key: string[]; definition: { sql: string } }) =>
      ({ key: object.key, definitionSha256: sha256Bytes(object.definition.sql), waive: ["EXECUTE", "set_config"], reviewRef: "RV-1" });
    for (const [statement, rule] of [
      ["SET LOCAL session_replication_role = replica", "setting change session_replication_role"],
      ["SET session_replication_role TO replica", "setting change session_replication_role"],
      ["SET SESSION row_security TO off", "setting change row_security"], ["SET row_security = off", "setting change row_security"],
      ['SET LOCAL "row_security" = off', "setting change row_security"], ["RESET row_security", "setting change row_security"],
      ["SET LOCAL log_statement = 'none'", "setting change log_statement"], ["SET LOCAL pgaudit.log = 'none'", "setting change pgaudit.log"],
      ["SET LOCAL Cron.x = 1", "setting change cron.x"], ["SET LOCAL hstorex.x = 1", "setting change hstorex.x"],
      ["SET LOCAL app..x = 1", "setting change"], [String.raw`SET LOCAL U&"row\005Fsecurity" = off`, "setting change row_security"],
      ["SET LOCAL row_security FROM CURRENT", "setting change row_security"], ["ALTER SYSTEM SET log_min_messages = panic", "setting change log_min_messages"],
      ["ALTER ROLE app_role SET row_security TO off", "setting change row_security"],
      ["SET LOCAL ROLE app_role", "role change"], ["SET SESSION AUTHORIZATION DEFAULT", "role change"], ["RESET SESSION AUTHORIZATION", "role change"],
      ["SET LOCAL session_authorization = 'app_role'", "role change"], ["SET SCHEMA 'public'", "search_path change"],
      ["UPDATE pg_settings SET setting = 'off' WHERE name = 'row_security'", "setting change row_security"],
      ["UPDATE ONLY pg_catalog.pg_settings SET setting = 'replica' WHERE name = 'session_replication_role'", "setting change session_replication_role"],
      ["UPDATE pg_settings SET setting = 'off' WHERE name = 'work_mem' OR true", "pg_settings write"],
      ["UPDATE pg_settings s SET setting = 'off' WHERE name = 'work_mem'", "pg_settings write"],
      ["INSERT INTO pg_catalog.pg_settings (name, setting) VALUES ('row_security', 'off')", "pg_settings write"],
      ["IF update THEN SET row_security = off; END IF", "setting change row_security"],
    ] as const) {
      const object = routine("BEGIN " + statement + "; END");
      const refusal = "restore/dependency (routine 2 public.f() " + rule + " " + sha256Bytes(object.definition.sql) + ")";
      expect(scan(object)).toThrow(refusal);
      expect(scan(object, { settingPrefixes: readable, routineExceptions: [exception(object)] })).toThrow(refusal);
    }
    for (const statement of ["SET LOCAL app.actor = 'x'", "SET request.jwt.claims TO 'x'", "SET LOCAL statement_timeout = '5s'", "RESET statement_timeout",
      "SET TIME ZONE 'UTC'", "SET CONSTRAINTS ALL DEFERRED", "UPDATE public.t SET log_level = 1, row_security = 2",
      "UPDATE ONLY public.t AS x SET row_security = 2", "INSERT INTO public.t VALUES (1) ON CONFLICT (k) DO UPDATE SET log_level = EXCLUDED.log_level",
      "UPDATE pg_settings SET setting = '5s' WHERE name = 'statement_timeout'", "UPDATE pg_settings SET setting = 'x' WHERE name = 'app.actor';",
      "PERFORM setting FROM pg_settings WHERE name = 'row_security'", "UPDATE public.t SET v = (SELECT setting FROM pg_settings WHERE name = 'row_security')",
      "ALTER TABLE public.t SET SCHEMA app", "ALTER TABLE public.t ALTER COLUMN c SET DEFAULT 1", "ALTER TABLE public.t SET (fillfactor = 70)",
      "ALTER TABLE public.t RESET (fillfactor)"]) {
      expect(scan(routine("BEGIN " + statement + "; END"))).not.toThrow();
    }
    // Unreadable preload libraries refuse every dotted name, as for set_config.
    const unreadable = settingPrefixDenylist(hosted, [{ extensions: [], libraries: { readable: false, names: [] } }]);
    expect(scan(routine("BEGIN SET LOCAL app.actor = 'x'; END"), { settingPrefixes: unreadable })).toThrow(" setting change app.actor ");
  });

  it("treats CR, FF and VT as whitespace and prints an excluded schema only by safe name (G1C-11)", () => {
    expect(sqlTokens("SET\rLOCAL\fROLE\vx; -- c\rSELECT 1", "fixture", { complete: false }).map((tokens) => tokens.map(({ value }) => value)))
      .toEqual([["SET", "LOCAL", "ROLE", "x", ";"], ["SELECT", "1"]]);
    for (const [body, rule] of [["BEGIN SET\rROLE app_role; END", "role change"], ["BEGIN RESET\fROLE; END", "role change"],
      ["BEGIN SET\vSESSION\rAUTHORIZATION DEFAULT; END", "role change"], ["BEGIN PERFORM cron\r.schedule('x', 'y'); END", "excluded schema cron"],
      ["BEGIN PERFORM net\f.http_post('x'); END", "excluded schema net"], ["BEGIN SET\fsearch_path\rTO public; END", "search_path change"],
      ["BEGIN SET\rLOCAL\fsession_replication_role = replica; END", "setting change session_replication_role"]]) {
      expect(scan(routine(body))).toThrow("routine 2 public.f() " + rule + " ");
    }
    const odd = routine(`BEGIN PERFORM "we'ird".f(); END`);
    const run = () => inspectRoutineBodies([schemaRow, odd], scanner, hosted, ["we'ird"], new Set(), [], { settingPrefixes: readable });
    expect(run).toThrow("restore/dependency (routine 2 public.f() excluded schema " + sha256Bytes(odd.definition.sql) + ")");
  });

  it("waives only listed rules for the exact reviewed routine body (G1C-10)", () => {
    const dynamic = routine("BEGIN EXECUTE 'SELECT 1'; END");
    const exception = (object: { key: string[]; definition: { sql: string } }, waive: string[]) =>
      ({ key: object.key, definitionSha256: sha256Bytes(object.definition.sql), waive, reviewRef: "RV-1" });
    const receipts: string[] = [];
    expect(scan(dynamic)).toThrow(/^restore\/dependency \(routine 2 public\.f\(\) EXECUTE [a-f0-9]{64}\)/u);
    expect(scan(dynamic, { settingPrefixes: readable, routineExceptions: [exception(dynamic, ["EXECUTE"])], receipts })).not.toThrow();
    expect(receipts).toEqual(['restore/routine-exception {"key":["routine","public","f",""],"waive":["EXECUTE"],"reviewRef":"RV-1"}']);
    const changed = routine("BEGIN EXECUTE 'SELECT 2'; END");
    expect(scan(changed, { settingPrefixes: readable, routineExceptions: [exception(dynamic, ["EXECUTE"])] })).toThrow(" EXECUTE ");
    expect(scan(dynamic, { settingPrefixes: readable, routineExceptions: [exception(dynamic, ["set_config"])] })).toThrow(" EXECUTE ");
    const network = routine("BEGIN EXECUTE 'SELECT 1'; PERFORM net.http_post('x'); END");
    expect(scan(network, { settingPrefixes: readable, routineExceptions: [exception(network, ["EXECUTE"])] })).toThrow(" excluded schema net ");
    const waivable = routine("BEGIN PERFORM set_config('statement_timeout', '5s', true); END");
    expect(scan(waivable)).toThrow(" set_config ");
    expect(scan(waivable, { settingPrefixes: readable, routineExceptions: [exception(waivable, ["set_config"])] })).not.toThrow();
    for (const call of ["set_config('role', 'x', true)", "set_config('session_replication_role', 'replica', true)", "set_config('ROLE', 'x', true)",
      "set_config('row_security', 'off', true)", "set_config('log_min_messages', 'panic', true)", "set_config('pgaudit.log', 'none', true)",
      String.raw`set_config(E'pg\x61udit.log', 'x', true)`, String.raw`set_config(U&'r\006Fle', 'x', true)`]) {
      const denied = routine("BEGIN PERFORM " + call + "; END");
      expect(scan(denied, { settingPrefixes: readable, routineExceptions: [exception(denied, ["set_config"])] })).toThrow(" set_config ");
    }
    const invoker = routine("BEGIN RETURN; END", { path: false });
    expect(scan(invoker)).toThrow(" unpinned search_path ");
    expect(scan(invoker, { settingPrefixes: readable, routineExceptions: [exception(invoker, ["unpinned-search-path"])] })).not.toThrow();
    const definer = routine("BEGIN RETURN; END", { path: false, definer: true });
    expect(scan(definer, { settingPrefixes: readable, routineExceptions: [exception(definer, ["unpinned-search-path"])] })).toThrow(" unpinned search_path ");
    const unused = { ...exception(dynamic, ["EXECUTE"]), key: ["routine", "public", "g", "text[]"] };
    expect(scan(routine("BEGIN RETURN; END"), { settingPrefixes: readable, routineExceptions: [unused] }))
      .toThrow("restore/dependency (unused routine exception 1 public.g(text[]))");
    expect(roleMapShape({ ...baseMap, routineExceptions: [exception(dynamic, ["EXECUTE"])] })).toBe(true);
    for (const invalid of [exception(dynamic, []), exception(dynamic, ["DO"]), exception(dynamic, ["EXECUTE", "EXECUTE"]),
      { ...exception(dynamic, ["EXECUTE"]), definitionSha256: "x" }, { ...exception(dynamic, ["EXECUTE"]), reviewRef: "a b" },
      { ...exception(dynamic, ["EXECUTE"]), key: ["table", "public", "f", ""] }, { ...exception(dynamic, ["EXECUTE"]), searchPath: null }]) {
      expect(roleMapShape({ ...baseMap, routineExceptions: [invalid] })).toBe(false);
    }
  });

  it("admits pg_temp only as the last element of a pinned routine path (G1C-31)", () => {
    const pinned = (path: string, definer = true) => {
      const object = routine("BEGIN RETURN; END", { definer });
      return { ...object, definition: { ...object.definition, settings: ["search_path=" + path] } };
    };
    for (const path of ["public, pg_temp", "pg_catalog, public, pg_temp", "public,pg_temp", "pg_temp"]) expect(scan(pinned(path))).not.toThrow();
    for (const path of ["pg_temp, public", "public, pg_temp, pg_catalog", '"pg_catalog, pg_temp"', "public, pg_temp_1", "public, PG_TEMP"]) {
      expect(scan(pinned(path))).toThrow(" unpinned search_path ");
    }
  });

  it("reads an UPDATE assignment to a column named role as a column, never as SET ROLE (G1C-32)", () => {
    for (const statement of ["UPDATE public.t SET role = v", "UPDATE ONLY public.t AS a SET role = v WHERE a.k = 1",
      'UPDATE public.t SET "authorization" = v', "UPDATE public.t SET v = 1, role = v",
      "INSERT INTO public.t (k, role) VALUES (1, v) ON CONFLICT (k) DO UPDATE SET role = EXCLUDED.role"]) {
      expect(scan(routine("BEGIN " + statement + "; END"))).not.toThrow();
    }
    for (const [statement, rule] of [["SET ROLE app_role", "role change"], ["SET LOCAL role = 'app_role'", "role change"],
      ["RESET ROLE", "role change"], ["SET SESSION AUTHORIZATION DEFAULT", "role change"],
      // The raw-text path guard matches `SET search_path` with plain whitespace, so this column assignment refuses (fail-closed).
      ["UPDATE public.t SET search_path = v", "search_path change"]] as const) {
      expect(scan(routine("BEGIN " + statement + "; END"))).toThrow(" " + rule + " ");
    }
    // A comment between SET and the name escapes the raw-text guard; the token rule then reads a column assignment.
    expect(scan(routine("BEGIN UPDATE public.t SET /*x*/ search_path = 1; END"))).not.toThrow();
  });

  it("admits routine-level SET only for the closed list with valid values (G1C-33)", () => {
    const withSettings = (settings: string[]) => {
      const object = routine("BEGIN RETURN; END");
      return { ...object, definition: { ...object.definition, settings } };
    };
    const trgm = [{ name: "pg_trgm", version: "1.6" }];
    const run = (settings: string[], extensions: object[] = trgm, receipts: string[] = []) => () =>
      inspectRoutineBodies([schemaRow, withSettings(settings)], scanner, hosted, [], new Set(), extensions, { settingPrefixes: readable, receipts });
    const receipts: string[] = [];
    expect(run(["search_path=public, pg_temp", "lock_timeout=5s", "statement_timeout=30000", "idle_in_transaction_session_timeout=1min",
      "TimeZone=Etc/UTC", "pg_trgm.similarity_threshold=0.2", "client_encoding=UTF8"], trgm, receipts)).not.toThrow();
    expect(receipts).toEqual(['restore/routine-setting {"key":["routine","public","f",""],"names":["TimeZone","client_encoding",'
      + '"idle_in_transaction_session_timeout","lock_timeout","pg_trgm.similarity_threshold","statement_timeout"]}']);
    // The path may follow another setting; the threshold takes the closed interval.
    for (const settings of [["TimeZone=UTC", "search_path=pg_catalog"], ["search_path=pg_catalog", "pg_trgm.similarity_threshold=1"],
      ["search_path=pg_catalog", "pg_trgm.similarity_threshold=0"], ["search_path=pg_catalog", "client_encoding=utf-8"]]) {
      expect(run(settings)).not.toThrow();
    }
    for (const [settings, extensions] of [
      [["search_path=pg_catalog", "work_mem=64MB"]], [["search_path=pg_catalog", "role=app_role"]], [["search_path=pg_catalog", "row_security=off"]],
      [["search_path=pg_catalog", "log_statement=none"]], [["search_path=pg_catalog", "app.unknown=x"]], [["search_path=pg_catalog", "lock_timeout=soon"]],
      [["search_path=pg_catalog", "timezone=UTC"]], [["search_path=pg_catalog", "TimeZone=UTC; x"]], [["search_path=pg_catalog", "pg_trgm.similarity_threshold=2"]],
      [["search_path=pg_catalog", "pg_trgm.similarity_threshold=0.2"], []], [["search_path=pg_catalog", "search_path=public"]],
      [["search_path=pg_catalog", "client_encoding=LATIN1"]], [["search_path=pg_catalog", "client_encoding=SQL_ASCII"]],
    ] as const) {
      expect(run([...settings], extensions ? [...extensions] : trgm)).toThrow("routine 2 public.f() settings ");
    }
    // A target-provided pg_trgm is not created in the apply session, so the threshold refuses.
    const declaredMember = { key: ["routine", "public", "similarity", "text, text"], extension: "pg_trgm", definition: { kind: "f", language: "c" } };
    expect(() => inspectRoutineBodies([schemaRow, declaredMember, withSettings(["search_path=pg_catalog", "pg_trgm.similarity_threshold=0.2"])], scanner,
      hosted, [], new Set([JSON.stringify(declaredMember.key)]), trgm, { settingPrefixes: readable })).toThrow("routine 3 public.f() settings ");
  });

  it("names the refused routine's rule and digest, and profile, authority and target refusals' identities (G1C-11)", () => {
    const digest = (object: { definition: { sql: string } }) => sha256Bytes(object.definition.sql);
    for (const [body, rule] of [["BEGIN CALL public.p(); END", "CALL"], ["BEGIN PREPARE q AS SELECT 1; END", "PREPARE"],
      ["BEGIN CREATE TABLE public.x (); END", "CREATE"], ["BEGIN SET ROLE app_role; END", "role change"],
      ["BEGIN SET LOCAL search_path TO public; END", "search_path change"], ["BEGIN PERFORM 'after_owner'; PERFORM 'before_owner'; END", "mapped role literal"]]) {
      const object = routine(body);
      expect(scan(object)).toThrow("restore/dependency (routine 2 public.f() " + rule + " " + digest(object) + ")");
    }
    expect(scan(routine("SELECT 1", { language: "c" }))).toThrow("routine 2 public.f() language ");
    expect(scan({ ...routine("BEGIN END"), definition: { ...routine("BEGIN END").definition, settings: ["work_mem=1MB"] } })).toThrow("routine 2 public.f() settings ");
    expect(scan({ ...routine("BEGIN EXECUTE 'x'; END"), key: ["routine", "public", "we'ird", ""] })).toThrow(/^restore\/dependency \(routine 2 EXECUTE /u);

    const catalogue = (overrides: object) => ({ extensions: [], eventTriggers: [], roles: [], ...overrides });
    const declarations = { targetProvidedExtensions: [] };
    expect(() => inspectProfile(catalogue({ extensions: [{ name: "pg_cron", schema: "public", owner: "supabase_admin", config: true, version: "1.6" }] }), hosted, declarations))
      .toThrow("restore/profile (extension 1 pg_cron)");
    expect(() => inspectProfile(catalogue({ roles: [{ name: "rogue_admin", super: true }] }), hosted, declarations)).toThrow("restore/profile (superuser role 1 rogue_admin)");
    const trigger = { name: "fixture_watch", owner: "supabase_admin", event: "ddl_command_end", enabled: "O", tags: null, routine: "extensions.w()", extension: null, routineDefinition: "body" };
    expect(() => inspectProfile(catalogue({ eventTriggers: [trigger] }), hosted, declarations))
      .toThrow("restore/profile (event trigger 1 fixture_watch " + triggerSignature(trigger) + " " + sha256Bytes("body") + ")");
    expect(() => projectRoles([...roleRows, { name: "unlisted_role" }], hosted, baseMap, { admin: "after_admin", bootstrap: "b" }))
      .toThrow("restore/profile (role 7 unlisted_role)");
    expect(() => projectRoles([...roleRows, { name: "we'ird" }], hosted, baseMap, { admin: "after_admin", bootstrap: "b" })).toThrow("restore/profile (role 7)");
    const owned = (key: string[], owner: string, extension: string | null = null, acl: object[] | null = null) =>
      ({ key, owner, explicit: Boolean(acl), acl, subjects: null, extension });
    const project = (objects: object[]) => () => projectAuthority(authority([], objects), projectorFor(), hosted);
    expect(project([owned(["routine", "extensions", "audit_handler", "text[]"], "supabase_admin", "audit_ext")]))
      .toThrow("restore/profile (retained object owner routine extensions.audit_handler(text[]) [member of audit_ext] owner supabase_admin)");
    // A grant to the bootstrap role is never dropped (G1C-17).
    expect(project([owned(["r", "public", "t", ""], "postgres", null, [{ grantor: "postgres", grantee: "supabase_admin", privilege: "SELECT", grantOption: false }])]))
      .toThrow("restore/profile (ACL grantee table public.t grantee supabase_admin)");
    expect(project([{ ...owned(["policy", "public", "t", "p"], "postgres"), owner: null, subjects: ["dashboard_user"] }]))
      .toThrow("restore/profile (policy subject policy p on public.t subject dashboard_user)");
  });

  it("names target and plan refusals by role, edge, setting or object, never by value (G1C-11)", () => {
    const database = { owner: "postgres", comment: null, explicit: false, acl: [] };
    const role = (name: string, overrides: object = {}) => ({ name, bootstrap: false, super: false, inherit: true, createRole: false, createDb: false,
      login: false, replication: false, bypass: false, connectionLimit: -1, validUntil: null, comment: null, ...overrides });
    const plan = ({ roles = [] as object[], existing = [] as object[], memberships = [] as object[], targetEdges = [] as object[],
      objects = [] as object[], settings = [] as object[], definitions = [] as object[], translations = [] as string[], mapping = new Map<string, string>(),
      ordered = [] as object[] } = {}) => () => targetPlan(
      { signature: { name: "postgres", bootstrap: "cloudsqladmin" }, settings: ["work_mem"],
        catalogue: { roles: existing, memberships: targetEdges, settings: [], objects: [], database } },
      { roles, memberships, objects, defaults: [], database, settings }, ordered, { bypassTranslations: translations },
      { mapping, role: (name: string) => name, grantor: (name: string) => name }, { targetProfile: "cloudsql" }, definitions);
    expect(plan({ roles: [role("r1")], existing: [role("r1", { login: true, connectionLimit: 7 })] })).toThrow("restore/target (role attributes r1 (login, connectionLimit))");
    expect(plan({ roles: [role("r1", { replication: true })] })).toThrow("restore/target (role attributes r1 (replication))");
    expect(plan({ roles: [role("r1", { createRole: true })] })).toThrow("restore/target (new role attributes r1 (createRole))");
    const bypass = role("r1", { bypass: true });
    const mapping = new Map([["source_role", "r1"]]);
    expect(plan({ roles: [bypass] })).toThrow("restore/target (BYPASSRLS attributes r1: not translated)");
    const table = { key: ["r", "public", "t", ""], definition: { rls: true, force: true } };
    expect(plan({ roles: [bypass], translations: ["source_role"], mapping, definitions: [table] })).toThrow("restore/target (BYPASSRLS attributes r1: FORCE RLS on table public.t)");
    expect(plan({ roles: [bypass], translations: ["source_role"], mapping, memberships: [{ role: "r1", member: "m1", grantor: "postgres", admin: false, inherit: true, set: false }] }))
      .toThrow("restore/target (BYPASSRLS attributes r1: inheriting member m1)");
    expect(plan({ roles: [bypass], translations: ["source_role"], mapping, definitions: [{ ...table, definition: { rls: true, force: false } }],
      objects: [{ key: table.key, owner: "postgres" }] })).toThrow("restore/target (BYPASSRLS behavior r1 on table public.t)");
    expect(plan({ roles: [role("r1")], existing: [role("r1")], targetEdges: [{ role: "r1", member: "m1", grantor: "postgres", admin: false, inherit: true, set: true }] }))
      .toThrow("restore/target (preexisting membership m1 in r1 (grantor postgres))");
    expect(plan({ roles: [role("r1", { comment: "c" })], existing: [role("r1")] })).toThrow("restore/plan (role metadata authority r1)");
    const edge = { role: "r1", member: "m1", grantor: "g1", admin: false, inherit: true, set: false };
    expect(plan({ roles: [role("r1"), role("m1"), role("g1")], existing: [role("r1"), role("m1"), role("g1")], memberships: [edge], ordered: [edge] }))
      .toThrow("restore/plan (membership grant authority m1 in r1 (grantor g1))");
    expect(plan({ roles: [role("r1")], existing: [role("r1")], settings: [{ role: "r1", database: false, name: "work_mem", value: "1MB" }] }))
      .toThrow("restore/plan (role metadata authority r1: work_mem)");
    expect(plan({ roles: [role("r1")], settings: [{ role: "r1", database: true, name: "lock_timeout", value: "1s" }] }))
      .toThrow("restore/plan (role setting authority r1 in database: lock_timeout)");
    expect(plan({ objects: [{ key: ["schema", "private", "private", ""], owner: "postgres", explicit: false, acl: [] }, { key: ["r", "private", "t", ""], owner: "r2" }] }))
      .toThrow("restore/target (temporary CREATE with default schema ACL table private.t)");
  });

  it("treats the Cloud SQL admin's built-in membership as a provider edge, on cloudsql only (G1C-35)", () => {
    const database = { owner: "postgres", comment: null, explicit: false, acl: [] };
    const admin = { name: "postgres", bootstrap: false, super: false, inherit: true, createRole: true, createDb: true,
      login: true, replication: false, bypass: false, connectionLimit: -1, validUntil: null, comment: null };
    const builtIn = { role: "cloudsqlsuperuser", member: "postgres", grantor: "cloudsqladmin", admin: false, inherit: true, set: true };
    const plan = (edge: object, targetProfile = "cloudsql", kept: object[] = []) => () => targetPlan(
      { signature: { name: "postgres", bootstrap: "cloudsqladmin" }, settings: [],
        catalogue: { roles: [admin], memberships: [edge], settings: [], objects: [], database } },
      { roles: [admin, ...kept], memberships: [], objects: [], defaults: [], database, settings: [] }, [], { bypassTranslations: [] },
      { mapping: new Map(), role: (name: string) => name, grantor: (name: string) => name }, { targetProfile }, []);
    const planned = plan(builtIn)();
    // Neither refused nor replayed: verify expects it unchanged among the foreign edges.
    expect(planned.oldForeignEdges).toEqual([builtIn]);
    expect([...planned.earlyReplay, ...planned.lateReplay]).toEqual([]);
    expect(planned.expected.memberships).toEqual([]);
    const refusal = (edge: { grantor: string; role: string }) => "restore/target (preexisting membership postgres in " + edge.role + " (grantor " + edge.grantor + "))";
    for (const variant of [{ ...builtIn, admin: true }, { ...builtIn, inherit: false }, { ...builtIn, set: false },
      { ...builtIn, grantor: "postgres" }, { ...builtIn, role: "cloudsqlagent" }]) {
      expect(plan(variant)).toThrow(refusal(variant));
    }
    expect(plan(builtIn, "stock")).toThrow(refusal(builtIn));
    // A provider role the restore keeps or creates loses the exemption.
    expect(plan(builtIn, "cloudsql", [{ ...admin, name: "cloudsqlsuperuser", login: false }])).toThrow(refusal(builtIn));
    // Verify binds the applied record to the plan: the provider edge recorded among the kept
    // foreign edges names the admin as member, yet stays outside the role binding (hosted lane).
    const recorded = { ...planned.expected, memberships: [...planned.expected.memberships, ...planned.oldForeignEdges] };
    const signature = { name: "postgres", bootstrap: "cloudsqladmin" };
    const wanted = { roles: [admin], memberships: [], settings: [] };
    expect(() => checkRoleBinding(recorded, wanted, signature, true)).not.toThrow();
    const binding = (detail: string) => "restore/parity (restored role binding " + detail + ")";
    expect(() => checkRoleBinding(recorded, wanted, signature, false))
      .toThrow(binding("unexpected membership postgres in cloudsqlsuperuser (grantor cloudsqladmin)"));
    expect(() => checkRoleBinding(recorded, { ...wanted, roles: [admin, { ...admin, name: "cloudsqlsuperuser" }] }, signature, true))
      .toThrow(binding("role cloudsqlsuperuser"));
    // Each other mismatch names its role, membership or setting.
    const edge = { role: "app_role", member: "postgres", grantor: "cloudsqladmin", admin: false, inherit: true, set: true };
    const appRole = { ...admin, name: "app_role", login: false };
    expect(() => checkRoleBinding({ ...recorded, roles: [admin, appRole] }, { ...wanted, roles: [admin, appRole], memberships: [edge] }, signature, true))
      .toThrow(binding("missing membership postgres in app_role (grantor cloudsqladmin)"));
    expect(() => checkRoleBinding({ ...recorded, roles: [{ ...admin, createDb: false }] }, wanted, signature, true)).toThrow(binding("role postgres"));
    expect(() => checkRoleBinding(recorded, { ...wanted, settings: [{ role: "postgres", database: false, name: "lock_timeout", value: "5s" }] }, signature, true))
      .toThrow(binding("setting postgres: lock_timeout"));
  });
  it("reads Unicode-escaped quoted identifiers by their decoded names (R2B-1)", () => {
    for (const [body, rule] of [
      [String.raw`BEGIN PERFORM U&"set\005Fconfig"('role', 'x', true); END`, " set_config "],
      [String.raw`BEGIN PERFORM pg_catalog.U&"set!005Fconfig" UESCAPE '!'('pgaudit.log', 'x', true); END`, " set_config "],
      [String.raw`BEGIN UPDATE U&"pg\005Fsettings" SET setting = 'off' WHERE name = 'row_security'; END`, " setting change row_security "],
      [String.raw`BEGIN INSERT INTO pg_catalog.U&"pg\+00005Fsettings" (name, setting) VALUES ('x', 'y'); END`, " pg_settings write "],
      [String.raw`BEGIN PERFORM U&"n\0065t".http_post('x'); END`, " excluded schema net "],
      [String.raw`BEGIN PERFORM U&"\0063ron".schedule('x', 'y'); END`, " excluded schema cron "],
    ] as const) expect(scan(routine(body))).toThrow("routine 2 public.f()" + rule);
    // An identifier PostgreSQL would reject refuses rather than read as something else.
    for (const body of [String.raw`BEGIN PERFORM U&"\12".f(); END`, String.raw`BEGIN PERFORM U&"x" UESCAPE '+'.f(); END`, String.raw`BEGIN PERFORM U&"\D800".f(); END`]) {
      expect(scan(routine(body))).toThrow("restore/dependency (routine 2 public.f() undecodable identifier)");
    }
    // A decoded identifier is no longer a literal: it neither carries a mapped role name nor refuses as one.
    expect(scan(routine(String.raw`BEGIN PERFORM U&"app\005Fs".x; END`))).not.toThrow();
    expect(scan(routine(String.raw`BEGIN PERFORM U&"before\005Fowner"; END`))).not.toThrow();
  });

  it("refuses dynamic SQL functions that run a text query without EXECUTE, without waiver (R2B-2)", () => {
    for (const call of ["query_to_xml('SELECT 1', true, false, '')", "pg_catalog.query_to_xml_and_xmlschema(q, true, false, '')",
      "query_to_xmlschema(q, true, false, '')", "cursor_to_xml(c, 1, true, false, '')", "cursor_to_xmlschema(c, true, false, '')",
      "ts_stat('SELECT v FROM public.t')", "ts_rewrite('a'::tsquery, 'SELECT t, s FROM public.aliases')", "QUERY_TO_XML (q, true, false, '')",
      String.raw`U&"ts\005Fstat"('SELECT 1')`,
      // R1B-3: these run a query over a table, schema or database chosen by a runtime name.
      "schema_to_xml('cron', true, false, '')", "schema_to_xmlschema(n, true, false, '')", "schema_to_xml_and_xmlschema(n, true, false, '')",
      "table_to_xml('public.t'::regclass, true, false, '')", "table_to_xmlschema(r, true, false, '')", "table_to_xml_and_xmlschema(r, true, false, '')",
      "database_to_xml(true, false, '')", "database_to_xmlschema(true, false, '')", "database_to_xml_and_xmlschema(true, false, '')"]) {
      const object = routine("BEGIN PERFORM " + call + "; END");
      expect(scan(object)).toThrow(/routine 2 public\.f\(\) dynamic SQL [a-z_]+ [a-f0-9]{64}\)/u);
      const waiver = { key: object.key, definitionSha256: sha256Bytes(object.definition.sql), waive: ["EXECUTE", "set_config", "unpinned-search-path"], reviewRef: "RV-2" };
      expect(scan(object, { settingPrefixes: readable, routineExceptions: [waiver] })).toThrow(" dynamic SQL ");
    }
    // An argument default runs at call time, so the rendered header is scanned too; the routine's own name is not a call.
    const header = routine("BEGIN RETURN; END");
    header.definition.sql = header.definition.sql.replace("public.f()", "public.f(q text DEFAULT query_to_xml('SELECT 1', true, false, ''))");
    expect(scan(header)).toThrow(" dynamic SQL query_to_xml ");
    expect(scan(routine("BEGIN RETURN; END", { name: "ts_stat" }))).not.toThrow();
    for (const body of ["BEGIN UPDATE public.t SET ts_stat = 1; END", "BEGIN PERFORM public.t.query_to_xml; END", "BEGIN PERFORM 'query_to_xml(q)'; END"]) {
      expect(scan(routine(body))).not.toThrow();
    }
  });

  it("joins literal continuation across a newline after vertical tab, as PostgreSQL 17 does (R2A-1)", () => {
    const view = (literal: string) => ({ key: ["v", "public", "expiring", ""], definition: { definition: " SELECT current_setting(" + literal + ") AS value;" } });
    for (const gap of ["\v\n", " \t\f\v\r", "\v-- c\n\v"]) {
      expect(() => settingReaders([view("'app.settings.'" + gap + "'jwt_exp'")], ["app.settings.jwt_exp"]))
        .toThrow("restore/dependency (dropped setting reader 1 view public.expiring)");
    }
    // Without a newline the two literals are not joined, as in PostgreSQL.
    expect(() => settingReaders([view("'app.settings.'\v'jwt_exp'")], ["app.settings.jwt_exp"])).not.toThrow();
  });

  it("refuses settings that change how literals are read, without waiver (R2A-2)", () => {
    for (const name of ["standard_conforming_strings", "escape_string_warning", "Backslash_Quote"]) {
      for (const statement of ["PERFORM set_config('" + name + "', 'off', true)", "SET LOCAL " + name + " = off"]) {
        const object = routine("BEGIN " + statement + "; END");
        const waiver = { key: object.key, definitionSha256: sha256Bytes(object.definition.sql), waive: ["EXECUTE", "set_config"], reviewRef: "RV-3" };
        expect(scan(object)).toThrow(/ (set_config|setting change [a-z_]+) [a-f0-9]{64}\)/u);
        expect(scan(object, { settingPrefixes: readable, routineExceptions: [waiver] })).toThrow(/ (set_config|setting change [a-z_]+) [a-f0-9]{64}\)/u);
      }
    }
  });

  it("compares a backslash-decoded plain literal under standard_conforming_strings off (R2B-3)", () => {
    const view = (literal: string) => ({ key: ["v", "public", "expiring", ""], definition: { definition: " SELECT current_setting(" + literal + ") AS value;" } });
    for (const literal of [String.raw`'app.settings.jwt\x5fexp'`, String.raw`'app.settings.jwt\137exp'`, String.raw`'APP.settings.jwt\_exp'`]) {
      expect(() => settingReaders([view(literal)], ["app.settings.jwt_exp"])).toThrow("restore/dependency (dropped setting reader 1 view public.expiring)");
    }
    for (const literal of [String.raw`'app.settings.jwt\x5gexp'`, String.raw`'C:\path'`, String.raw`'\u12'`]) {
      expect(() => settingReaders([view(literal)], ["app.settings.jwt_exp"])).not.toThrow();
    }
  });
});

describe("managed restore provider-side classification (G1C-10, G1C-12..G1C-21, G1C-30)", () => {
  const hosted = JSON.parse(readFileSync("config/managed-restore/hosted-supabase-v1.json", "utf8"));
  const providerRoles = ["supabase_admin", "postgres", "authenticator", "supabase_auth_admin", "dashboard_user", "service_role", "anon"];
  const roleRows = providerRoles.map((name) => ({ name, bootstrap: name === "supabase_admin", super: name === "supabase_admin" }));
  const map = (roles: object[] = []) => ({ version: 1, roles: [{ source: "app_role", action: "preserve" }, ...roles] });
  const edge = (role: string, member: string, options: Partial<{ grantor: string; admin: boolean; inherit: boolean; set: boolean }> = {}) =>
    ({ role, member, grantor: "supabase_admin", admin: false, inherit: true, set: true, ...options });
  const classify = ({ extra = [] as string[], roles = [] as object[], memberships = [] as object[], adopterRoles = [] as string[],
    predefinedRoles = [] as string[], receipts = [] as string[] } = {}) => projectRoles(
    [...roleRows, ...["app_role", ...extra].map((name) => ({ name }))], hosted, map(roles),
    { admin: "after_admin", bootstrap: "restore_bootstrap", memberships, adopterRoles, predefinedRoles, receipts });
  const schemaRow = (name: string, owner = "postgres", acl: object[] | null = null) =>
    ({ key: ["schema", name, name, ""], owner, explicit: Boolean(acl), acl, subjects: null, extension: null });
  const table = (schema: string, name: string, owner = "postgres", acl: object[] | null = null) =>
    ({ key: ["r", schema, name, ""], owner, explicit: Boolean(acl), acl, subjects: null, extension: null });
  const grant = (grantor: string, grantee: string | null, privilege: string, grantOption = false) => ({ grantor, grantee, privilege, grantOption });
  const authority = ({ objects = [schemaRow("public")] as object[], memberships = [] as object[], defaults = [] as object[],
    roles = roleRows.map(({ name }) => ({ name })) as object[], database = { owner: "postgres", comment: null, explicit: false, acl: [] } as object } = {}) =>
    ({ database, roles: [...roles, { name: "app_role" }], memberships, settings: [], objects, defaults });
  const project = (input: object, projector = classify(), receipts: string[] = [], facts: Record<string, unknown> = {}) =>
    projectAuthority(authority(input), projector, hosted, { receipts, facts });

  it("pins the Auth helper routines without a role-map entry (G1C-10)", () => {
    const helpers = hosted.routineExceptions.map(({ key }: { key: string[] }) => key[2]).sort();
    expect(helpers).toEqual(["email", "jwt", "role", "uid"]);
    for (const entry of hosted.routineExceptions) {
      expect(entry).toMatchObject({ searchPath: null, authMigration: "20261116120000" });
      expect(entry.definitionSha256).toMatch(/^[a-f0-9]{64}$/u);
    }
    // Same body, unpinned: the path rule refuses; the profile pin admits it with no role-map exception.
    const body = "\n  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid\n";
    const sql = "CREATE OR REPLACE FUNCTION auth.uid()\n RETURNS uuid\n LANGUAGE sql\n STABLE\nAS $function$" + body + "$function$\n";
    const object = { key: ["routine", "auth", "uid", ""], extension: null, definition: { kind: "f", language: "sql", parsed: false, body, sql, settings: null } };
    const scan = (profile: object) => () => inspectRoutineBodies([schemaRow("auth"), object], classify(), profile, [], new Set(), [], { settingPrefixes: null });
    expect(scan({ ...hosted, routineExceptions: [] })).toThrow(" unpinned search_path ");
    expect(scan({ ...hosted, routineExceptions: [{ key: object.key, searchPath: null, definitionSha256: sha256Bytes(sql) }] })).not.toThrow();
    expect(scan({ ...hosted, routineExceptions: [{ key: object.key, searchPath: null, definitionSha256: sha256Bytes(sql + " ") }] })).toThrow(" unpinned search_path ");
  });

  it("excludes pg_cron and pg_net roots in their pinned root namespace and refuses a member outside the excluded schemas (G1C-12)", () => {
    const declarations = { targetProvidedExtensions: [] };
    const cron = { name: "pg_cron", schema: "pg_catalog", owner: "supabase_admin", config: true, version: "1.6" };
    const net = { name: "pg_net", schema: "extensions", owner: "supabase_admin", config: false, version: "0.14" };
    const member = (extension: string, schema: string | null, identity: string) => ({ extension, type: "function", identity, schema });
    const inspect = (extensions: object[], extensionMembers: object[]) => () =>
      inspectProfile({ extensions, eventTriggers: [], roles: [], objects: [], extensionMembers }, hosted, declarations);
    expect(inspect([cron, net], [member("pg_cron", "cron", "cron.schedule(text,text)"), member("pg_net", "net", "net.http_get(text)")])).not.toThrow();
    expect(inspect([{ ...cron, schema: "public" }], [])).toThrow("restore/profile (extension 1 pg_cron)");
    expect(inspect([cron], [member("pg_cron", "cron", "cron.job"), member("pg_cron", "pg_catalog", "pg_catalog.cron_x()")]))
      .toThrow("restore/profile (excluded extension member 2 pg_cron: function pg_catalog.cron_x())");
    expect(inspect([net], [member("pg_net", "extensions", "extensions.http_get(text)")]))
      .toThrow("restore/profile (excluded extension member 1 pg_net: function extensions.http_get(text))");
    expect(inspect([net], [{ extension: "pg_net", type: "event trigger", identity: "x", schema: null }])).toThrow("restore/profile (excluded extension member 1 pg_net: event trigger x)");
    expect(inspect([net], [{ extension: "pg_net", type: "cast", identity: "(net.t AS json)", schema: null }])).not.toThrow();
    // R1B-1: the schema an install script creates is a member whose schema column is NULL (measured on PostgreSQL 17).
    const schemaMember = (extension: string, identity: string) => ({ extension, type: "schema", identity, schema: null });
    expect(inspect([cron, net], [schemaMember("pg_cron", "cron"), member("pg_cron", "cron", "cron.job"),
      schemaMember("pg_net", "net"), member("pg_net", "net", "net.http_get(text)")])).not.toThrow();
    expect(inspect([net], [schemaMember("pg_net", "extensions")])).toThrow("restore/profile (excluded extension member 1 pg_net: schema extensions)");
    expect(inspect([net], [schemaMember("pg_net", '"net"x')])).toThrow("restore/profile (excluded extension member 1 pg_net: schema");
    // PostgreSQL's quote_ident quotes a name containing $, so pg_identify_object reports "net$x" quoted.
    const dollar = { ...hosted, excludedExtensions: hosted.excludedExtensions.map((entry: { name: string }) =>
      entry.name === "pg_net" ? { ...entry, schemas: ["net$x"] } : entry) };
    const inspectDollar = (identity: string) => () => inspectProfile({ extensions: [net], eventTriggers: [], roles: [], objects: [],
      extensionMembers: [schemaMember("pg_net", identity)] }, dollar, declarations);
    expect(inspectDollar('"net$x"')).not.toThrow();
    // The unquoted form is not the excluded schema; its refusal withholds the unsafe identity.
    expect(inspectDollar("net$x")).toThrow("restore/profile (excluded extension member 1)");
    // Every other namespace-less member kind PostgreSQL 17 records for an extension refuses.
    for (const [type, identity] of [["event trigger", "x"], ["language", "x"], ["foreign-data wrapper", "x"], ["server", "x"],
      ["access method", "x"], ["transform", "for net.t language plpgsql"]]) {
      expect(inspect([net], [{ extension: "pg_net", type, identity, schema: null }])).toThrow("restore/profile (excluded extension member 1 pg_net: " + type + " ");
    }
    // Selection is unchanged: the root namespace stays selectable, a member schema does not.
    expect(profileShape({ ...hosted, excludedExtensions: [{ name: "pg_net", schemas: ["net"], rootSchema: "net" }] })).toBe(false);
    const namespaces = ["public", "private", "auth", "supabase_migrations", "openlup_admin", "extensions", "cron"];
    expect(selectSchemas(namespaces, ["extensions"], hosted, [])).toContain("extensions");
    expect(() => selectSchemas(namespaces, ["cron"], hosted, [])).toThrow("restore/selection (requested schema)");
    // A routine that references cron. still refuses.
    const sql = "CREATE OR REPLACE FUNCTION public.f()\n RETURNS void\n LANGUAGE plpgsql\n SET search_path TO 'pg_catalog'\nAS $function$BEGIN PERFORM cron.schedule('x', 'y'); END$function$\n";
    const routine = { key: ["routine", "public", "f", ""], extension: null, definition: { kind: "f", language: "plpgsql", parsed: false, body: "BEGIN PERFORM cron.schedule('x', 'y'); END", sql, settings: ["search_path=pg_catalog"] } };
    expect(() => inspectRoutineBodies([schemaRow("public"), routine], classify(), hosted, [], new Set(), [], { settingPrefixes: null })).toThrow(" excluded schema cron ");
  });

  it("admits a trigram root owned by the bootstrap role; member ACLs stay default (G1C-13)", () => {
    const declarations = { targetProvidedExtensions: [] };
    const trgm = (owner: string) => ({ name: "pg_trgm", schema: "public", owner, config: false, version: hosted.pgTrgmVersions[0] });
    const inspect = (owner: string) => () => inspectProfile({ extensions: [trgm(owner)], eventTriggers: [], roles: [], objects: [], extensionMembers: [] }, hosted, declarations);
    expect(inspect("postgres")).not.toThrow();
    expect(inspect("supabase_admin")).not.toThrow();
    expect(inspect("app_role")).toThrow("restore/profile (extension 1 pg_trgm)");
    // An explicit member ACL refuses unless it is exactly the provider's grant-option entry on Cloud SQL (G1C-37).
    const base = aclDefault("routine", "supabase_admin");
    const fn = { key: ["routine", "public", "similarity", "text, text"], owner: "supabase_admin", explicit: true,
      acl: [...base, grant("supabase_admin", "app_role", "EXECUTE")], subjects: null, extension: "pg_trgm" };
    expect(() => project({ objects: [schemaRow("public"), fn] }))
      .toThrow("restore/profile (trusted extension member authority routine public.similarity(text, text) [member of pg_trgm])");
  });

  it("projects trigram members to the bootstrap on stock and to the administrator on cloudsql (G1C-39)", () => {
    const member = { key: ["routine", "public", "similarity", "text, text"], owner: "supabase_admin", explicit: false, acl: null, subjects: null, extension: "pg_trgm" };
    const owner = (cloud: boolean) => projectAuthority(authority({ objects: [schemaRow("public"), member] }), classify(), hosted, { cloud })
      .objects.find(({ key }: { key: string[] }) => key[2] === "similarity").owner;
    expect([owner(false), owner(true)]).toEqual(["restore_bootstrap", "after_admin"]);
    // The effective digest leaves the members out on cloudsql only; owner and ACL parity still pins them.
    const objects = [schemaRow("public"), member];
    expect(effectiveObjects(objects, false)).toEqual(objects);
    expect(effectiveObjects(objects, true)).toEqual([schemaRow("public")]);
  });

  it("leaves the members of an extension bound to the Cloud SQL admin out of the effective digest (G1C-40)", () => {
    const handler = { key: ["routine", "extensions", "pgaudit_sql_drop", ""], owner: "supabase_admin", extension: "pgaudit" };
    const other = { ...handler, key: ["routine", "extensions", "pgaudit_ddl", ""], extension: "pgaudit_fork" };
    const objects = [schemaRow("public"), handler, other];
    expect(effectiveObjects(objects, true, ["pgaudit"])).toEqual([schemaRow("public"), other]);
    expect(effectiveObjects(objects, false, ["pgaudit"])).toEqual(objects);
    expect(effectiveObjects(objects, true)).toEqual(objects);
    // The capture records the left-out extensions; a run that binds others refuses.
    const f0 = (extra: object = {}) => ({ authority: { effective: { roles: ["app_role"], digest: "a".repeat(64), ...extra } } });
    const projector = classify();
    expect(mappedEffective(f0({ adminExtensions: ["pgaudit"] }), projector, new Map(), ["pgaudit"]))
      .toEqual({ roles: ["app_role"], digest: "a".repeat(64), adminExtensions: ["pgaudit"] });
    expect(mappedEffective(f0(), projector)).toEqual({ roles: ["app_role"], digest: "a".repeat(64) });
    for (const [captured, bound] of [[{}, ["pgaudit"]], [{ adminExtensions: ["pgaudit"] }, []]] as const) {
      expect(() => mappedEffective(f0(captured), projector, new Map(), [...bound])).toThrow("restore/authority (F0 effective privileges)");
    }
  });

  it("admits only the provider's grant-option entry on trigram members, on cloudsql, without reproducing it (G1C-37)", () => {
    const base = aclDefault("routine", "supabase_admin");
    const provider = grant("supabase_admin", "postgres", "EXECUTE", true);
    const member = (acl: object[], overrides: object = {}) => ({ key: ["routine", "public", "similarity", "text, text"], owner: "supabase_admin",
      explicit: true, acl, subjects: null, extension: "pg_trgm", ...overrides });
    const run = (row: object, cloud = true, receipts: string[] = []) => () =>
      projectAuthority(authority({ objects: [schemaRow("public"), row] }), classify(), hosted, { cloud, receipts });
    const receipts: string[] = [];
    const projected = run(member([...base, provider]), true, receipts)();
    expect(projected.objects.find(({ key }: { key: string[] }) => key[2] === "similarity")).toMatchObject({ explicit: false, acl: null, owner: "after_admin" });
    expect(receipts).toContain('restore/trigram-grant-option {"members":1}');
    const refusal = "restore/profile (trusted extension member authority routine public.similarity(text, text) [member of pg_trgm])";
    for (const acl of [
      [...base, { ...provider, grantOption: false }], [...base, { ...provider, grantee: "app_role" }], [...base, { ...provider, grantor: "postgres" }],
      [...base, { ...provider, privilege: "USAGE" }], [...base, provider, grant("supabase_admin", "app_role", "EXECUTE")],
      [...base.filter(({ grantee }: { grantee: string | null }) => grantee !== null), provider], [provider],
    ]) expect(run(member(acl))).toThrow(refusal);
    expect(run(member([...base, provider], { owner: "postgres" }))).toThrow(refusal);
    // On a target where the bootstrap owns the members the admin would lose the grant option: refused off cloudsql.
    expect(run(member([...base, provider]), false)).toThrow(refusal);
    // The archive's ACL entry for the admitted member is skipped, never replayed.
    const row = member([...base, provider]);
    const toc = (owner: string) => "1; 1255 9 ACL public FUNCTION similarity(text, text) " + owner + "\n";
    expect(archiveToc(toc("supabase_admin"), ["supabase_admin"], hosted, [row], null).keep).toEqual([]);
    expect(archiveToc(toc("supabase_admin"), ["supabase_admin"], hosted, [member([...base, grant("supabase_admin", "app_role", "EXECUTE")])], null).keep).toHaveLength(1);
  });

  it("admits stock native routines of pinned declared extension versions only (G1C-14)", () => {
    const native = (schema: string, name: string, args: string, signature: string, sql: string, extension: string) => ({
      key: ["routine", schema, name, signature], extension,
      definition: { kind: "f", language: "c", parsed: false, body: "", sql, settings: null, arguments: args },
    });
    const nil = native("extensions", "uuid_nil", "", "", "CREATE OR REPLACE FUNCTION extensions.uuid_nil()\n RETURNS uuid\n LANGUAGE c\n IMMUTABLE PARALLEL SAFE STRICT\nAS '$libdir/uuid-ossp', $function$uuid_nil$function$\n", "uuid-ossp");
    const resetArgs = "userid oid DEFAULT 0, dbid oid DEFAULT 0, queryid bigint DEFAULT 0, minmax_only boolean DEFAULT false";
    const reset = native("extensions", "pg_stat_statements_reset", resetArgs, "oid, oid, bigint, boolean",
      "CREATE OR REPLACE FUNCTION extensions.pg_stat_statements_reset(" + resetArgs + ")\n RETURNS timestamp with time zone\n LANGUAGE c\n PARALLEL SAFE STRICT\nAS '$libdir/pg_stat_statements', $function$pg_stat_statements_reset_1_11$function$\n", "pg_stat_statements");
    const extensions = [{ name: "uuid-ossp", version: "1.1" }, { name: "pg_stat_statements", version: "1.11" }];
    const scan = (object: { key: string[] }, versions = extensions) => () => inspectRoutineBodies([schemaRow("extensions"), object], classify(), hosted, [],
      new Set([JSON.stringify(object.key)]), versions, { settingPrefixes: null });
    expect(scan(nil)).not.toThrow();
    expect(scan(reset)).not.toThrow();
    expect(scan({ ...nil, definition: { ...nil.definition, sql: nil.definition.sql.replace("STRICT", "STRICT ") } })).toThrow(" language ");
    expect(scan({ ...nil, key: ["routine", "extensions", "uuid_rogue", ""], definition: { ...nil.definition, sql: nil.definition.sql.replaceAll("uuid_nil", "uuid_rogue") } }))
      .toThrow(" language ");
    expect(scan(nil, [{ name: "uuid-ossp", version: "1.0" }])).toThrow(" language ");
    expect(scan(reset, [{ name: "pg_stat_statements", version: "1.10" }])).toThrow(" language ");
    // DEFAULT stays refused for an inventory without `defaults`.
    const defaulted = { ...nil, definition: { ...nil.definition, arguments: "x integer DEFAULT 0" } };
    expect(scan(defaulted)).toThrow(" language ");
    // pgaudit handlers carry SECURITY DEFINER and a pinned path; both versions share the measured bytes.
    const handlerSql = "CREATE OR REPLACE FUNCTION extensions.pgaudit_sql_drop()\n RETURNS event_trigger\n LANGUAGE c\n SECURITY DEFINER\n"
      + " SET search_path TO 'pg_catalog, pg_temp'\nAS '$libdir/pgaudit', $function$pgaudit_sql_drop$function$\n";
    const drop = { ...native("extensions", "pgaudit_sql_drop", "", "", handlerSql, "pgaudit"),
      definition: { kind: "f", language: "c", parsed: false, body: "", sql: handlerSql, settings: ["search_path=pg_catalog, pg_temp"], arguments: "" } };
    expect(scan(drop, [{ name: "pgaudit", version: "17.0" }])).not.toThrow();
    expect(scan(drop, [{ name: "pgaudit", version: "17.1" }])).not.toThrow();
    expect(scan(drop, [{ name: "pgaudit", version: "16.0" }])).toThrow(" language ");
    expect(scan({ ...drop, definition: { ...drop.definition, sql: handlerSql.replace("pg_temp", "public") } }, [{ name: "pgaudit", version: "17.0" }]))
      .toThrow(" language ");
    // Settings stay refused for a pinned inventory without `handlers`.
    expect(scan({ ...nil, definition: { ...nil.definition, settings: ["search_path=pg_catalog"] } })).toThrow(" language ");
  });

  it("binds a bootstrap-installed audit extension to the Cloud SQL admin only with pinned handlers (G1C-36)", () => {
    const handlerSql = "CREATE OR REPLACE FUNCTION extensions.pgaudit_sql_drop()\n RETURNS event_trigger\n LANGUAGE c\n SECURITY DEFINER\n"
      + " SET search_path TO 'pg_catalog, pg_temp'\nAS '$libdir/pgaudit', $function$pgaudit_sql_drop$function$\n";
    const handler = { key: ["routine", "extensions", "pgaudit_sql_drop", ""], owner: "supabase_admin", extension: "pgaudit",
      definition: { kind: "f", language: "c", parsed: false, body: "", sql: handlerSql, settings: ["search_path=pg_catalog, pg_temp"], arguments: "" } };
    const declared = (name = "pgaudit", targetOwner = "postgres") => ({
      entries: [
        { kind: "root", name, ref: "extension 1", owner: "postgres", targetOwner },
        { kind: "member", ref: "extension 1 member 1", owner: "supabase_admin", targetOwner, triggerName: "pgaudit_sql_drop" },
        { kind: "member", ref: "extension 1 member 2", owner: "supabase_admin", targetOwner },
        // Another root keeps the bootstrap binding.
        { kind: "root", name: "other", ref: "extension 2", owner: "supabase_admin", targetOwner: "cloudsqladmin" },
      ],
      keys: new Map([[JSON.stringify(handler.key), "extension 1 member 2"]]),
    });
    const bind = (input = declared(), { cloud = true, object = handler, version = "17.1" } = {}, receipts: string[] = []) => () =>
      bindDeclaredOwners(input, hosted, { admin: "postgres", bootstrap: "cloudsqladmin", cloud, objects: [object], extensions: [{ name: "pgaudit", version }], receipts });
    const receipts: string[] = [];
    expect(bind(declared(), {}, receipts)()).toEqual({ bootstrap: "cloudsqladmin", adminBound: new Set(["extension 1 member 1", "extension 1 member 2"]),
      adminExtensions: ["pgaudit"] });
    expect(receipts).toEqual(['restore/admin-installed-extension {"extension":"pgaudit"}']);
    const refusal = "restore/extension (source declaration bootstrap identity)";
    expect(bind(declared(), { cloud: false })).toThrow(refusal);
    expect(bind(declared("pgaudit_fork"))).toThrow(refusal);
    expect(bind(declared(), { object: { ...handler, definition: { ...handler.definition, sql: handlerSql.replace("pg_temp", "public") } } })).toThrow(refusal);
    expect(bind(declared(), { version: "16.0" })).toThrow(refusal);
    // Without the admin as the declared target owner the entries keep the bootstrap binding.
    expect(bind(declared("pgaudit", "cloudsqladmin"))()).toEqual({ bootstrap: "cloudsqladmin", adminBound: new Set(), adminExtensions: [] });
    // A projector binds only the proven keys to the admin.
    const projector = classify();
    projector.adminInstalled.add(JSON.stringify(handler.key));
    expect(projector.preinstalledRole(handler.key)("supabase_admin")).toBe("after_admin");
    expect(projector.preinstalledRole(["routine", "extensions", "other", ""])("supabase_admin")).toBe("restore_bootstrap");
  });

  it("classifies only pinned, uncallable, bootstrap-owned event-trigger handlers as provider-side (G1C-15)", () => {
    // R1B-6: an extension member trigger is skipped when declared and its root refuses first when not, so no pin names one.
    expect(hosted.eventTriggers.filter(({ extension }: { extension: string | null }) => extension !== null)).toEqual([]);
    const routineDefinition = "CREATE OR REPLACE FUNCTION extensions.watch()\n RETURNS event_trigger\n LANGUAGE plpgsql\nAS $function$BEGIN END$function$\n";
    const trigger = { name: "watch", owner: "supabase_admin", event: "ddl_command_end", enabled: "O", tags: null, routine: "extensions.watch()",
      extension: null, routineDefinition, returnsEventTrigger: true, handlerOid: 9001 };
    const handler = { key: ["routine", "extensions", "watch", ""], oid: 9001, owner: "supabase_admin", extension: null, definition: { sql: routineDefinition } };
    const profile = { ...hosted, eventTriggers: [{ ...trigger, definitionSha256: triggerSignature(trigger), routineSha256: sha256Bytes(routineDefinition) }] };
    const keys = (catalogue: object, pins = profile) => [...providerSideKeys({ eventTriggers: [trigger], objects: [handler], ...catalogue }, pins).keys()];
    expect(keys({})).toEqual([JSON.stringify(handler.key)]);
    expect(keys({ eventTriggers: [{ ...trigger, returnsEventTrigger: false }] })).toEqual([]);
    expect(keys({ objects: [{ ...handler, owner: "postgres" }] })).toEqual([]);
    expect(keys({ objects: [{ ...handler, definition: { sql: routineDefinition + " " } }] })).toEqual([]);
    expect(keys({}, hosted)).toEqual([]);
    expect(keys({ eventTriggers: [{ ...trigger, enabled: "D" }] })).toEqual([]);
    // Drift still refuses at the profile check.
    expect(() => inspectProfile({ extensions: [], roles: [], objects: [], eventTriggers: [{ ...trigger, routineDefinition: routineDefinition + " " }] }, profile,
      { targetProvidedExtensions: [] })).toThrow("restore/profile (event trigger 1 watch ");
    // The archive drops the handler's FUNCTION, ACL and COMMENT entries and nothing else.
    const toc = ["1; 1255 9001 FUNCTION extensions watch() supabase_admin", "2; 0 0 ACL extensions FUNCTION watch() supabase_admin",
      "3; 0 0 COMMENT extensions FUNCTION watch() supabase_admin", "4; 1255 9002 FUNCTION extensions other() supabase_admin"].join("\n");
    expect(archiveToc(toc, new Set(["supabase_admin"]), hosted, [], null, [handler]).keep).toEqual(["4; 1255 9002 FUNCTION extensions other() supabase_admin"]);
    expect(archiveToc(toc, new Set(["supabase_admin"]), hosted, [], null, []).keep).toHaveLength(4);
  });

  it("excludes an adopter-declared unlisted role with a path-closure guard (G1C-16)", () => {
    const receipts: string[] = [];
    const exclude = [{ source: "legacy_role", action: "exclude" }];
    const projector = classify({ extra: ["legacy_role"], roles: exclude, receipts });
    expect(projector.mapping.get("legacy_role")).toBeNull();
    expect(receipts).toEqual(['restore/adopter-exclusion {"role":"legacy_role"}']);
    expect(() => classify({ extra: ["legacy_role"] })).toThrow("restore/profile (role 9 legacy_role)");
    expect(() => classify({ extra: ["legacy_role"], roles: exclude, adopterRoles: ["legacy_role"] })).toThrow("restore/profile (role exclusion 9 legacy_role)");
    expect(() => classify({ roles: [{ source: "authenticator", action: "exclude" }] })).toThrow("restore/profile (role exclusion 3 authenticator)");
    const legacy = (memberships: object[], objects: object[] = [schemaRow("public")]) => () =>
      project({ memberships, objects }, classify({ extra: ["legacy_role"], roles: exclude, memberships }));
    expect(legacy([edge("legacy_role", "app_role", { grantor: "postgres" })])).not.toThrow();
    // A -> R -> B: the retained path from app_role to authenticator runs through the excluded role.
    expect(legacy([edge("legacy_role", "app_role", { grantor: "postgres" }), edge("authenticator", "legacy_role", { grantor: "postgres" })]))
      .toThrow("restore/profile (dropped membership path 1 app_role to authenticator (inherit))");
    expect(legacy([edge("legacy_role", "app_role", { grantor: "postgres", inherit: false }), edge("authenticator", "legacy_role", { grantor: "postgres", inherit: false })]))
      .toThrow("restore/profile (dropped membership path 1 app_role to authenticator (set))");
    // A reference from a selected object still refuses; the grantee is not dropped.
    expect(legacy([], [table("public", "t", "postgres", [...aclDefault("r", "postgres"), grant("postgres", "legacy_role", "SELECT")])]))
      .toThrow("restore/profile (ACL grantee table public.t grantee legacy_role)");
  });

  it("drops grants to profile-excluded provider roles no retained role reaches (G1C-17)", () => {
    const receipts: string[] = [];
    const acl = [...aclDefault("r", "postgres"), grant("postgres", "dashboard_user", "SELECT")];
    const projected = project({ objects: [schemaRow("public"), table("public", "t", "postgres", acl)],
      defaults: [{ schema: "public", owner: "postgres", kind: "r", acl: [grant("postgres", "dashboard_user", "SELECT")] }],
      database: { owner: "postgres", comment: null, explicit: true, acl: [...aclDefault("database", "postgres"), grant("postgres", "dashboard_user", "CONNECT")] } }, classify(), receipts);
    expect(projected.objects.find(({ key }: { key: string[] }) => key[0] === "r")).toMatchObject({ explicit: false });
    expect(projected.defaults).toEqual([]);
    expect(projected.database.explicit).toBe(false);
    expect(receipts).toContain('restore/dropped-grantee {"role":"dashboard_user","entries":3}');
    // A remainder that differs from the default keeps the object explicit.
    const kept = project({ objects: [schemaRow("public"), table("public", "t", "postgres", [...acl, grant("postgres", "anon", "SELECT")])] });
    expect(kept.objects.find(({ key }: { key: string[] }) => key[0] === "r")).toMatchObject({ explicit: true });
    // Reachable through any edge, including an admin-only one: refuses.
    for (const options of [{}, { inherit: false, set: false, admin: true }]) {
      const memberships = [edge("dashboard_user", "anon", { grantor: "supabase_admin", ...options })];
      expect(() => project({ objects: [schemaRow("public"), table("public", "t", "postgres", acl)], memberships: [] }, classify({ memberships })))
        .toThrow("restore/profile (ACL grantee table public.t grantee dashboard_user)");
    }
    // The archive renders a grant to dropped grantees as empty and refuses a mixed list.
    const statement = (sql: string) => archiveGrammar({
      objects: [{ ...table("public", "t", "postgres", [...acl, grant("postgres", "anon", "SELECT")]), definition: {}, initialAcl: [] }],
      extensions: new Map(), projectRole: (name: string) => ({ anon: "anon", postgres: "after_admin" } as Record<string, string>)[name],
      targetProfile: "stock", stripGrantor: () => false, data: false, admin: "after_admin",
      dropGrantee: classify().dropGrantee, bootstrapRole: "supabase_admin",
    }).statement(sql, "statement 1");
    expect(statement("GRANT SELECT ON TABLE public.t TO dashboard_user;").sql).toBe("");
    expect(() => statement("GRANT SELECT ON TABLE public.t TO dashboard_user,anon;")).toThrow("restore/stream (statement 1");
    expect(statement("GRANT SELECT ON TABLE public.t TO anon;").sql).toContain("anon");
  });

  it("drops bootstrap-owned default ACL rows only (G1C-18)", () => {
    const receipts: string[] = [];
    const rows = [{ schema: "public", owner: "supabase_admin", kind: "r", acl: [grant("supabase_admin", "anon", "SELECT")] },
      { schema: "public", owner: "postgres", kind: "r", acl: [grant("postgres", "anon", "SELECT")] }];
    expect(project({ defaults: rows }, classify(), receipts).defaults).toEqual([{ ...rows[1], owner: "after_admin", acl: [grant("after_admin", "anon", "SELECT")] }]);
    expect(receipts).toContain('restore/bootstrap-default-acl {"rows":1}');
    expect(() => project({ defaults: [{ ...rows[0], owner: "dashboard_user", acl: [grant("dashboard_user", "anon", "SELECT")] }] }))
      .toThrow("restore/profile (default ACL owner default ACL public r owner dashboard_user)");
    const statement = (sql: string) => archiveGrammar({
      objects: [schemaRow("public")], defaults: rows, extensions: new Map(),
      projectRole: (name: string) => ({ anon: "anon", postgres: "after_admin" } as Record<string, string>)[name],
      targetProfile: "stock", stripGrantor: () => false, data: false, admin: "after_admin", bootstrapRole: "supabase_admin",
    }).statement(sql, "statement 1");
    expect(statement("ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT SELECT ON TABLES TO anon;").sql).toBe("");
    expect(() => statement("ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT INSERT ON TABLES TO anon;")).toThrow("restore/stream");
    expect(statement("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO anon;").sql).toContain("after_admin");
  });

  it("translates a bootstrap-owned schema to the provider owner only when it owns every object (G1C-19)", () => {
    const receipts: string[] = [];
    const facts: Record<string, unknown> = {};
    const authAcl = [...aclDefault("n", "supabase_admin"), grant("supabase_admin", "supabase_auth_admin", "USAGE"), grant("supabase_admin", "anon", "USAGE")];
    const objects = [schemaRow("public"), schemaRow("auth", "supabase_admin", authAcl), table("auth", "users", "supabase_auth_admin")];
    const projected = project({ objects }, classify(), receipts, facts);
    expect(receipts).toContain('restore/provider-owner {"schema":"auth"}');
    const auth = projected.objects.find(({ key }: { key: string[] }) => key[1] === "auth" && key[0] === "schema");
    expect(auth.owner).toBe("supabase_auth_admin");
    expect(auth.acl).toEqual([grant("supabase_auth_admin", "anon", "USAGE"), ...aclDefault("n", "supabase_auth_admin")].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    expect([...(facts.translatedSchemas as Map<string, string>)]).toEqual([["auth", "supabase_auth_admin"]]);
    expect(() => providerOwnerSchemas([...objects, table("auth", "audit", "app_role")], hosted))
      .toThrow("restore/profile (provider owner translation 1 auth: table auth.audit)");
    // R1A-2: an empty bootstrap-owned schema shows no provider ownership and refuses.
    expect(() => providerOwnerSchemas([schemaRow("public"), schemaRow("graphql_public", "supabase_admin")], hosted))
      .toThrow("restore/profile (provider owner translation 1 graphql_public: empty schema)");
    expect(providerOwnerSchemas(objects, { ...hosted, roles: hosted.roles.map(({ providerOwner: _owner, ...role }: { providerOwner?: boolean }) => role) }).size).toBe(0);
    expect(profileShape({ ...hosted, roles: hosted.roles.map((role: { name: string }) => role.name === "anon" ? { ...role, providerOwner: true } : role) })).toBe(false);
    expect(profileShape({ ...hosted, roles: hosted.roles.map((role: { name: string }) => role.name === "dashboard_user" ? { ...role, providerOwner: true } : role) })).toBe(false);
    // Cell rule: owners and frozen heirs hold every right; every other role equals F0.
    const key = ["schema", "auth", "auth", ""];
    const translated = { owners: ["supabase_auth_admin"], cells: [{ key, cells: [["anon", "0100"], ["supabase_auth_admin", "0000"], [null, "0000"]] }] };
    expect(() => checkTranslatedCells([{ key, cells: [["anon", "0100"], ["supabase_auth_admin", "1111"], [null, "0000"]] }], translated)).not.toThrow();
    expect(() => checkTranslatedCells([{ key, cells: [["anon", "1111"], ["supabase_auth_admin", "1111"], [null, "0000"]] }], translated))
      .toThrow("restore/parity (translated schema privileges auth anon)");
    expect(() => checkTranslatedCells([{ key, cells: [["anon", "0100"], ["supabase_auth_admin", "0111"], [null, "0000"]] }], translated))
      .toThrow("restore/parity (translated schema privileges auth supabase_auth_admin)");
  });

  it("admits predefined-role edges as target preconditions or exact pins, never replays (G1C-20, G1C-21)", () => {
    const monitor = edge("pg_monitor", "service_role", { grantor: "supabase_admin", inherit: true, set: true });
    const projected = project({ memberships: [monitor] }, classify({ predefinedRoles: ["pg_monitor"], memberships: [monitor] }));
    expect(projected.memberships).toEqual([]);
    expect(projected.predefinedMemberships).toEqual([{ role: "pg_monitor", member: "service_role", admin: false, inherit: true, set: true }]);
    expect(() => project({ memberships: [monitor] }, classify({ memberships: [monitor] }))).toThrow("restore/profile (membership authority service_role in pg_monitor (grantor supabase_admin))");
    const excluded = edge("pg_monitor", "dashboard_user");
    expect(() => project({ memberships: [excluded] }, classify({ predefinedRoles: ["pg_monitor"] }))).toThrow("restore/profile (excluded membership dashboard_user in pg_monitor (grantor supabase_admin))");
    const pinned = { ...hosted, providerMemberships: [excluded] };
    expect(projectAuthority(authority({ memberships: [excluded] }), classify({ predefinedRoles: ["pg_monitor"] }), pinned).memberships).toEqual([]);
    expect(() => projectAuthority(authority({ memberships: [{ ...excluded, admin: true }] }), classify({ predefinedRoles: ["pg_monitor"] }), pinned))
      .toThrow("restore/profile (excluded membership dashboard_user in pg_monitor");
    // Provider edge with an excluded endpoint (G1C-21): exact pin only.
    const provider = edge("authenticator", "dashboard_user");
    expect(projectAuthority(authority({ memberships: [provider] }), classify(), { ...hosted, providerMemberships: [provider] }).memberships).toEqual([]);
    expect(() => projectAuthority(authority({ memberships: [{ ...provider, set: false }] }), classify(), { ...hosted, providerMemberships: [provider] }))
      .toThrow("restore/profile (excluded membership dashboard_user in authenticator");
    // Target precondition: a direct edge with equal options.
    const wanted = { roles: [], memberships: [], predefinedMemberships: projected.predefinedMemberships };
    const row = { role: "pg_monitor", member: "service_role", grantor: "target_admin", admin: false, inherit: true, set: true };
    expect(withPredefined(wanted, [row]).expected.memberships).toEqual([row]);
    for (const rows of [[], [{ ...row, admin: true }], [{ ...row, inherit: false }], [{ ...row, role: "pg_read_all_data" }]]) {
      expect(() => withPredefined(wanted, rows)).toThrow("restore/target (predefined membership 1 service_role in pg_monitor)");
    }
    const adminWanted = { ...wanted, predefinedMemberships: [{ ...wanted.predefinedMemberships[0], admin: true }] };
    expect(() => withPredefined(adminWanted, [row])).toThrow("restore/target (predefined membership 1 service_role in pg_monitor)");
    // R1A-1: a retained role must not lose a predefined membership reached through a dropped excluded role.
    const viaExcluded = edge("dashboard_user", "anon");
    const toPredefined = edge("pg_read_all_data", "dashboard_user");
    const bothPinned = { ...hosted, providerMemberships: [viaExcluded, toPredefined] };
    expect(() => projectAuthority(authority({ memberships: [viaExcluded, toPredefined] }), classify({ predefinedRoles: ["pg_read_all_data"] }), bothPinned))
      .toThrow("restore/profile (dropped membership path 1 anon to pg_read_all_data (inherit))");
    expect(projectAuthority(authority({ memberships: [toPredefined] }), classify({ predefinedRoles: ["pg_read_all_data"] }), bothPinned).memberships).toEqual([]);
    // Predefined roles are not added to the role mapping, so ACLs naming them still refuse.
    expect(() => project({ objects: [schemaRow("public"), table("public", "t", "postgres", [...aclDefault("r", "postgres"), grant("postgres", "pg_monitor", "SELECT")])] },
      classify({ predefinedRoles: ["pg_monitor"] }))).toThrow("restore/profile (ACL grantee table public.t grantee pg_monitor)");
  });

  it("strips only listed provider role attributes (G1C-30)", () => {
    const receipts: string[] = [];
    const roles = roleRows.map(({ name }) => ({ name, createRole: name === "supabase_auth_admin", replication: name === "postgres", createDb: name === "authenticator" }));
    const projected = project({ roles }, classify(), receipts);
    const byName = (name: string) => projected.roles.find((role: { name: string }) => role.name === name);
    expect(byName("supabase_auth_admin")).toMatchObject({ createRole: false });
    expect(byName("after_admin")).toMatchObject({ replication: false });
    expect(byName("authenticator")).toMatchObject({ createDb: true });
    expect(receipts).toEqual(expect.arrayContaining(['restore/provider-attribute {"role":"supabase_auth_admin","attribute":"createRole"}',
      'restore/provider-attribute {"role":"postgres","attribute":"replication"}']));
    const withAttributes = (name: string, providerAttributes: unknown) => profileShape({ ...hosted,
      roles: hosted.roles.map((role: { name: string }) => role.name === name ? { ...role, providerAttributes } : role) });
    expect(withAttributes("anon", ["createDb"])).toBe(true);
    for (const value of [["super"], ["bypass"], [], ["createDb", "createDb"], "createDb"]) expect(withAttributes("anon", value)).toBe(false);
  });
});

describe("managed restore BYPASSRLS translation, provider grantor and stream forms (G1C-22..G1C-29)", () => {
  const database = { owner: "postgres", comment: null, explicit: false, acl: [] };
  const role = (name: string, overrides: object = {}) => ({ name, bootstrap: false, super: false, inherit: true, createRole: false, createDb: false,
    login: false, replication: false, bypass: false, connectionLimit: -1, validUntil: null, comment: null, ...overrides });
  const bypassPolicy = { command: "*", permissive: true, using: "true", check: "true" };
  const edge = (roleName: string, member: string, grantor: string, overrides: object = {}) => ({
    role: roleName, member, grantor, admin: false, inherit: true, set: false, ...overrides });
  const plan = ({ roles = [] as object[], existing = [] as object[], memberships = [] as object[], targetEdges = [] as object[], objects = [] as object[],
    settings = [] as object[], definitions = [] as object[], translations = [] as string[], mapping = new Map<string, string>(), ordered = memberships,
    bypassPolicies = undefined as object[] | undefined, targetProfile = "cloudsql" } = {}) => targetPlan(
    { signature: { name: "postgres", bootstrap: "cloudsqladmin" }, settings: ["work_mem"],
      catalogue: { roles: existing, memberships: targetEdges, settings: [], objects: [], database } },
    { roles, memberships, objects, defaults: [], database, settings, ...(bypassPolicies ? { bypassPolicies } : {}) }, ordered,
    { bypassTranslations: translations }, { mapping, role: (name: string) => name, grantor: (name: string) => name }, { targetProfile }, definitions);
  const table = (schema: string, name: string, definition: object = { rls: true, force: false }) => ({ key: ["r", schema, name, ""], definition });
  const policy = (schema: string, tableName: string, name: string, definition: object = bypassPolicy) => ({ key: ["policy", schema, tableName, name], definition });
  const subjects = (schema: string, tableName: string, name: string, names: (string | null)[]) => ({ key: ["policy", schema, tableName, name], owner: null, subjects: names });
  const schemaRow = (name: string) => ({ key: ["schema", name, name, ""], owner: "postgres", explicit: true, acl: [] });
  const bypass = { roles: [role("r1", { bypass: true })], translations: ["source_role"], mapping: new Map([["source_role", "r1"]]) };

  it("translates BYPASSRLS through exact bypass policies in any schema (G1C-22)", () => {
    const definitions = [table("private", "t"), policy("private", "t", "openlup_bypass_source_role")];
    const objects = [schemaRow("private"), { key: ["r", "private", "t", ""], owner: "postgres" }, subjects("private", "t", "openlup_bypass_source_role", ["r1"])];
    expect(plan({ ...bypass, definitions, objects }).expected.roles).toEqual([expect.objectContaining({ name: "r1", bypass: false })]);
    expect(() => plan({ ...bypass, definitions: [table("private", "t")], objects })).toThrow("restore/target (BYPASSRLS behavior r1 on table private.t)");
  });

  it("admits an inheriting member only while it is itself a translated role (G1C-23)", () => {
    const roles = [role("r1", { bypass: true }), role("r2", { bypass: true })];
    const mapping = new Map([["source_role", "r1"], ["other_role", "r2"]]);
    const inherited = [edge("r1", "r2", "postgres")];
    expect(plan({ roles, mapping, translations: ["source_role", "other_role"], memberships: inherited }).expected.roles.map(({ bypass: flag }) => flag))
      .toEqual([false, false]);
    // r2's own translation fails, so r1's inheriting member is not translated; r2's own failure comes first.
    expect(() => plan({ roles, mapping, translations: ["source_role"], memberships: inherited })).toThrow("restore/target (BYPASSRLS attributes r2: not translated)");
    expect(() => plan({ ...bypass, memberships: [edge("r1", "m1", "postgres")] })).toThrow("restore/target (BYPASSRLS attributes r1: inheriting member m1)");
    expect(() => plan({ ...bypass, memberships: [edge("r1", "m1", "postgres", { inherit: false })] })).not.toThrow();
    // Chains collapse: r3 inherits r2, which is not translated.
    const chain = [role("r1", { bypass: true }), role("r3", { bypass: true })];
    expect(() => plan({ roles: chain, mapping: new Map([["source_role", "r1"], ["third", "r3"]]), translations: ["source_role", "third"],
      memberships: [edge("r1", "r3", "postgres"), edge("r3", "r2", "postgres")] })).toThrow("restore/target (BYPASSRLS attributes r1: inheriting member r3)");
  });

  it("refuses a restrictive policy only when it reaches the translated role (G1C-24)", () => {
    const restrictive = { command: "*", permissive: false, using: "false", check: null };
    const base = [table("app", "t"), policy("app", "t", "openlup_bypass_source_role"), policy("app", "t", "narrow", restrictive)];
    const objects = (names: (string | null)[]) => [schemaRow("app"), { key: ["r", "app", "t", ""], owner: "postgres" },
      subjects("app", "t", "openlup_bypass_source_role", ["r1"]), subjects("app", "t", "narrow", names)];
    expect(() => plan({ ...bypass, definitions: base, objects: objects(["other"]) })).not.toThrow();
    for (const names of [[null], ["r1"], ["other", "r1"]]) {
      expect(() => plan({ ...bypass, definitions: base, objects: objects(names) })).toThrow("restore/target (BYPASSRLS behavior r1 on table app.t)");
    }
    // A role r1 inherits on the planned graph, from the source or on the target.
    const withParent = { ...bypass, roles: [...bypass.roles, role("parent")] };
    expect(() => plan({ ...withParent, definitions: base, objects: objects(["parent"]), memberships: [edge("parent", "r1", "postgres")] }))
      .toThrow("restore/target (BYPASSRLS behavior r1 on table app.t)");
    expect(() => plan({ ...withParent, definitions: base, objects: objects(["parent"]), memberships: [edge("parent", "r1", "postgres", { inherit: false })] }))
      .not.toThrow();
    expect(() => plan({ ...bypass, definitions: base, objects: objects(["parent"]), existing: [role("parent")],
      targetEdges: [edge("parent", "r1", "cloudsqladmin")] })).toThrow("restore/target (BYPASSRLS behavior r1 on table app.t)");
  });

  it("records the exact bypass policy for each provider-owned row-security table from source facts (G1C-25)", () => {
    const profile = { roles: [{ name: "owner_role", providerOwner: true }], bypassTranslations: ["service", "unused"] };
    const mapping = new Map([["owner_role", "owner_role"], ["service", "svc"], ["unused", "u"]]);
    const objects = [
      { key: ["r", "auth", "a", ""], owner: "owner_role", definition: { rls: true }, extension: null },
      { key: ["r", "auth", "b", ""], owner: "owner_role", definition: { rls: true }, extension: null },
      { key: ["policy", "auth", "b", "openlup_bypass_service"], definition: bypassPolicy },
      { key: ["r", "auth", "c", ""], owner: "owner_role", definition: { rls: false }, extension: null },
      { key: ["r", "auth", "d", ""], owner: "adopter", definition: { rls: true }, extension: null },
      { key: ["r", "auth", "e", ""], owner: "owner_role", definition: { rls: true }, extension: "ext" },
    ];
    const roles = [{ name: "service", bypass: true }, { name: "unused", bypass: false }];
    expect(restoreBypassPolicies({ objects, roles }, profile, mapping)).toEqual([{ key: ["policy", "auth", "a", "openlup_bypass_service"], owner: null,
      explicit: false, acl: null, subjects: ["svc"], extension: null, definition: bypassPolicy, comment: null, tableOwner: "owner_role" }]);
    expect(restoreBypassPolicies({ objects, roles }, profile, new Map([["service", "svc"]]))).toEqual([]);
    // The plan admits each record only through a temporary INHERIT edge on the table owner, without FORCE,
    // malformed openlup_bypass_* policies or a restrictive policy reaching the subject.
    const record = { key: ["policy", "auth", "a", "openlup_bypass_service"], subjects: ["svc"], tableOwner: "owner_role", definition: bypassPolicy };
    const definitions = [{ key: ["r", "auth", "a", ""], definition: { rls: true, force: false } }, record];
    const owned = { roles: [role("svc", { bypass: true })], existing: [role("owner_role")], bypassPolicies: [record], definitions,
      translations: ["service"], mapping: new Map([["service", "svc"]]),
      objects: [{ key: ["schema", "auth", "auth", ""], owner: "owner_role", explicit: true, acl: [] }, { key: ["r", "auth", "a", ""], owner: "owner_role" },
        subjects("auth", "a", "openlup_bypass_service", ["svc"])] };
    expect(plan(owned).bypassPolicies).toEqual([record]);
    expect(plan(owned).tempEdges).toEqual([expect.objectContaining({ role: "owner_role", inherit: true })]);
    const refused = "restore/plan (bypass policy authority svc on table auth.a)";
    expect(() => plan({ ...owned, objects: owned.objects.filter(({ key }) => key[0] === "policy") })).toThrow(refused);
    expect(() => plan({ ...owned, definitions: [{ ...definitions[0], definition: { rls: true, force: true } }, record] }))
      .toThrow("restore/target (BYPASSRLS attributes svc: FORCE RLS on table auth.a)");
    expect(() => plan({ ...owned, definitions: [...definitions, policy("auth", "a", "openlup_bypass_other", { ...bypassPolicy, using: "false" })],
      objects: [...owned.objects, subjects("auth", "a", "openlup_bypass_other", ["svc"])] })).toThrow(refused);
    expect(() => plan({ ...owned, definitions: [...definitions, policy("auth", "a", "narrow", { ...bypassPolicy, permissive: false })],
      objects: [...owned.objects, subjects("auth", "a", "narrow", [null])] })).toThrow("restore/target (BYPASSRLS behavior svc on table auth.a)");
  });

  it("creates bypass policies only for a role the plan translates, never for a target-held BYPASSRLS role (G1C-23, G1C-25)", () => {
    const profile = { roles: [{ name: "owner_role", providerOwner: true }], bypassTranslations: ["service"] };
    const mapping = new Map([["owner_role", "owner_role"], ["service", "svc"], ["m1", "m1"]]);
    const source = [{ key: ["r", "auth", "a", ""], owner: "owner_role", definition: { rls: true, force: false }, extension: null }];
    const roles = [{ name: "service", bypass: true }];
    const inherits = edge("svc", "m1", "postgres");
    const objects = [{ key: ["schema", "auth", "auth", ""], owner: "owner_role", explicit: true, acl: [] }, { key: ["r", "auth", "a", ""], owner: "owner_role" }];
    // On Cloud SQL a preexisting svc needs the administrator's direct ADMIN edge to grant m1.
    const adminEdge = edge("svc", "postgres", "cloudsqladmin", { admin: true, inherit: false });
    const base = { roles: [role("svc", { bypass: true }), role("m1")], memberships: [adminEdge, inherits], targetEdges: [adminEdge],
      translations: ["service"], mapping };
    // The target already holds svc with BYPASSRLS: svc is not translated, so no policy reaches its inheriting member m1.
    expect(restoreBypassPolicies({ objects: source, roles }, profile, mapping, new Set(["svc"]))).toEqual([]);
    const held = plan({ ...base, existing: [role("owner_role"), role("m1"), role("svc", { bypass: true })], definitions: source, objects });
    expect(held.bypassPolicies).toEqual([]);
    expect(held.expected.roles).toEqual(expect.arrayContaining([expect.objectContaining({ name: "svc", bypass: true })]));
    // A record for an untranslated subject never reaches the schedule.
    const [record] = restoreBypassPolicies({ objects: source, roles }, profile, mapping);
    expect(() => plan({ ...base, existing: [role("owner_role"), role("m1"), role("svc", { bypass: true })], bypassPolicies: [record],
      definitions: [...source, record], objects: [...objects, subjects("auth", "a", "openlup_bypass_service", ["svc"])] }))
      .toThrow("restore/plan (bypass policy authority svc on table auth.a)");
    // A translated svc still refuses its inheriting member, with or without a restore-created policy on its path.
    expect(() => plan({ ...base, existing: [role("owner_role"), role("m1")], targetEdges: [], bypassPolicies: [record], definitions: [...source, record],
      objects: [...objects, subjects("auth", "a", "openlup_bypass_service", ["svc"])] })).toThrow("restore/target (BYPASSRLS attributes svc: inheriting member m1)");
    expect(() => plan({ ...base, existing: [role("m1")], targetEdges: [] })).toThrow("restore/target (BYPASSRLS attributes svc: inheriting member m1)");
  });

  it("expects the bootstrap as grantor of an edge the Cloud SQL administrator grants (G1C-28)", () => {
    const projected = { memberships: [edge("r1", "m1", "postgres"), edge("r1", "m2", "g1")] };
    const { projected: recorded, granted } = providerRecorded(projected, { name: "postgres", bootstrap: "cloudsqladmin" }, true);
    expect(recorded.memberships).toEqual([edge("r1", "m1", "cloudsqladmin"), edge("r1", "m2", "g1")]);
    expect([...granted.values()]).toEqual([edge("r1", "m1", "postgres")]);
    expect(providerRecorded(projected, { name: "postgres", bootstrap: "cloudsqladmin" }, false).projected).toBe(projected);
    expect(() => providerRecorded({ memberships: [edge("r1", "m1", "postgres"), edge("r1", "m1", "cloudsqladmin")] },
      { name: "postgres", bootstrap: "cloudsqladmin" }, true)).toThrow("restore/plan (membership grantor collision m1 in r1 (grantor postgres))");
    // A created role is granted by the administrator early, recorded under the bootstrap.
    const granting = edge("r1", "m1", "postgres");
    const created = plan({ roles: [role("r1"), role("m1")], memberships: [granting], ordered: [granting] });
    expect(created.earlyReplay).toEqual([edge("r1", "m1", "cloudsqladmin")]);
    expect(created.expected.memberships).toEqual([edge("r1", "m1", "cloudsqladmin")]);
    // A preexisting role needs the administrator's direct ADMIN edge; the refusal names the source grantor.
    expect(() => plan({ roles: [role("r1"), role("m1")], existing: [role("r1")], memberships: [granting], ordered: [granting] }))
      .toThrow("restore/plan (membership grant authority m1 in r1 (grantor postgres))");
    const adminEdge = edge("r1", "postgres", "cloudsqladmin", { admin: true, inherit: false });
    expect(plan({ roles: [role("r1"), role("m1")], existing: [role("r1")], memberships: [adminEdge, granting], ordered: [adminEdge, granting],
      targetEdges: [adminEdge] }).earlyReplay).toEqual([edge("r1", "m1", "cloudsqladmin")]);
  });

  it("writes role metadata on Cloud SQL for a role the administrator creates (G1C-29)", () => {
    const settings = [{ role: "r1", database: false, name: "work_mem", value: "1MB" }];
    const created = plan({ roles: [role("r1", { comment: "c" })], settings });
    expect([...created.creationMetadata]).toEqual(["r1"]);
    expect(() => plan({ roles: [role("r1", { comment: "c" })], existing: [role("r1")] })).toThrow("restore/plan (role metadata authority r1)");
  });

  it("admits composite types, view options and constraint triggers only in their pg_dump 17 form (G1C-27)", async () => {
    // Catalogue rows and statements below are real PostgreSQL 17 output: the catalogue read under
    // search_path '' and pg_dump --schema-only of the same objects.
    const column = (type: string, name: string, definition: object) => ({ key: ["column", "public", type, name], definition });
    const objects = [
      { key: ["schema", "public", "public", ""] },
      { key: ["type", "public", "pair", ""], owner: "o", definition: { kind: "c" } },
      column("pair", "a", { type: "integer", collation: null, typeCollation: null, position: 1 }),
      column("pair", "b", { type: "text", collation: '"C"', typeCollation: '"default"', position: 2 }),
      column("pair", "c", { type: "text[]", collation: '"default"', typeCollation: '"default"', position: 3 }),
      column("pair", "d", { type: "name", collation: '"C"', typeCollation: '"C"', position: 4 }),
      column("pair", "e", { type: "public.dc", collation: '"C"', typeCollation: '"C"', position: 5 }),
      column("pair", "f", { type: "public.dc", collation: '"default"', typeCollation: '"C"', position: 6 }),
      column("pair", "g", { type: "text", collation: "public.ci", typeCollation: '"default"', position: 7 }),
      column("pair", "h", { type: "name", collation: '"default"', typeCollation: '"C"', position: 8 }),
      { key: ["type", "public", "empty", ""], owner: "o", definition: { kind: "c" } },
      { key: ["v", "public", "w", ""], owner: "o", definition: { definition: " SELECT x\n   FROM public.t\n  WHERE (x > 0);",
        options: ["security_invoker=true", "security_barrier=true", "check_option=local"] } },
      { key: ["v", "public", "wc", ""], owner: "o", definition: { definition: " SELECT x\n   FROM public.t;", options: ["check_option=cascaded"] } },
      { key: ["v", "public", "wo", ""], owner: "o", definition: { definition: " SELECT x\n   FROM public.t;", options: ["security_barrier=false"] } },
      { key: ["r", "public", "t", ""], owner: "o", definition: {} },
      { key: ["trigger", "public", "t", "d"], definition: { sql: "CREATE CONSTRAINT TRIGGER d AFTER INSERT ON public.t DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.f()" } },
    ];
    const consume = async (statement: string, catalogue: object[] = objects) => {
      const output = [];
      for await (const chunk of frameArchive([Buffer.from(statement + NL)], archiveGrammar({ objects: catalogue, extensions: new Map(),
        projectRole: (name: string) => name, targetProfile: "stock", stripGrantor: () => false, data: true }))) output.push(chunk);
      return Buffer.concat(output).toString("utf8");
    };
    const composite = 'CREATE TYPE public.pair AS (\n\ta integer,\n\tb text COLLATE pg_catalog."C",\n\tc text[],\n\td name,\n\te public.dc,\n'
      + '\tf public.dc COLLATE pg_catalog."default",\n\tg text COLLATE public.ci,\n\th name COLLATE pg_catalog."default"\n);';
    const empty = "CREATE TYPE public.empty AS (\n);";
    const view = "CREATE VIEW public.w WITH (security_invoker='true', security_barrier='true') AS\n SELECT x\n   FROM public.t\n  WHERE (x > 0)\n  WITH LOCAL CHECK OPTION;";
    const cascaded = "CREATE VIEW public.wc AS\n SELECT x\n   FROM public.t\n  WITH CASCADED CHECK OPTION;";
    const plain = "CREATE VIEW public.wo WITH (security_barrier='false') AS\n SELECT x\n   FROM public.t;";
    const trigger = "CREATE CONSTRAINT TRIGGER d AFTER INSERT ON public.t DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.f();";
    for (const exact of [composite, empty, view, view.replace("security_invoker='true'", "security_invoker=true"), cascaded, plain, trigger]) {
      await expect(consume(exact)).resolves.toContain(exact);
    }
    for (const variant of [composite.replace("a integer", "a bigint"), composite.replace(' COLLATE pg_catalog."C"', ""),
      composite.replace("b text", "x text"), composite.replace(",\n\tc text[]", ""), composite.replace("c text[]", "c text[] COLLATE pg_catalog.\"C\""),
      composite.replace("d name", 'd name COLLATE pg_catalog."C"'), composite.replace("e public.dc", 'e public.dc COLLATE pg_catalog."C"'),
      composite.replace('f public.dc COLLATE pg_catalog."default"', "f public.dc"), composite.replace('h name COLLATE pg_catalog."default"', "h name"),
      composite.replace("COLLATE public.ci", 'COLLATE pg_catalog."C"'), composite.replace('COLLATE pg_catalog."C"', 'COLLATE "C"'),
      composite.replace('COLLATE pg_catalog."default"', 'COLLATE "default"')]) {
      await expect(consume(variant)).rejects.toThrow(/^restore\/stream \(statement 1 CREATE TYPE public\.pair\)/u);
    }
    // A catalogue that lacks the type's collation expects every collation and so refuses the pg_dump form.
    const untyped = objects.map((row) => row.key[0] === "column" ? { ...row, definition: { ...(row as { definition: object }).definition, typeCollation: undefined } } : row);
    await expect(consume(composite, untyped)).rejects.toThrow(/^restore\/stream \(statement 1 CREATE TYPE public\.pair\)/u);
    await expect(consume("CREATE TYPE public.empty AS (\n\ta integer\n);")).rejects.toThrow(/^restore\/stream \(statement 1 CREATE TYPE public\.empty\)/u);
    for (const variant of [view.replace("'true'", "'false'"), view.replace(", security_barrier='true'", ""),
      view.replace("WITH (security_invoker='true', security_barrier='true') ", ""), view.replace("SELECT x", "SELECT 2 AS x"),
      view.replace("security_invoker='true'", "security_invoker=True"), view.replace("\n  WITH LOCAL CHECK OPTION", ""),
      view.replace("LOCAL CHECK", "CASCADED CHECK"), view.replace("security_barrier='true')", "security_barrier='true', check_option='local')"),
      view.replace("security_barrier='true') AS", "security_barrier='true', check_option='local') AS").replace("\n  WITH LOCAL CHECK OPTION", "")]) {
      await expect(consume(variant)).rejects.toThrow(/^restore\/stream \(statement 1 CREATE VIEW public\.w\)/u);
    }
    for (const variant of [cascaded.replace("CASCADED", "LOCAL"), cascaded.replace("\n  WITH CASCADED CHECK OPTION", "")]) {
      await expect(consume(variant)).rejects.toThrow(/^restore\/stream \(statement 1 CREATE VIEW public\.wc\)/u);
    }
    await expect(consume(plain + "\n").then(() => consume(plain.replace(";", "\n  WITH LOCAL CHECK OPTION;"))))
      .rejects.toThrow(/^restore\/stream \(statement 1 CREATE VIEW public\.wo\)/u);
    for (const variant of [trigger.replace("INITIALLY DEFERRED", "INITIALLY IMMEDIATE"), trigger.replace("CONSTRAINT TRIGGER d", "CONSTRAINT TRIGGER e")]) {
      await expect(consume(variant)).rejects.toThrow(/^restore\/stream \(statement 1 /u);
    }
  });
});

describe("public-ci-managed-services --legs selection and workflow matrix", () => {
  it("exports the canonical five legs and preserves default behavior when --legs is omitted", () => {
    expect(MANAGED_SERVICES_LEGS).toEqual([
      "replay",
      "restore",
      "fenced-stock",
      "fenced-cloudsql",
      "fenced-provided",
    ]);
    expect(parseManagedServicesLegs([], {})).toEqual(["replay", "restore"]);
    expect(parseManagedServicesLegs([], { OPENLUP_TEST_FENCED_RESTORE: "0" })).toEqual(["replay", "restore"]);
    expect(parseManagedServicesLegs([], { OPENLUP_TEST_FENCED_RESTORE: "1" })).toEqual([...MANAGED_SERVICES_LEGS]);
  });

  it("parses explicit --legs lists in both space and equals forms directly regardless of env", () => {
    expect(parseManagedServicesLegs(["--legs", "fenced-stock"], {})).toEqual(["fenced-stock"]);
    expect(parseManagedServicesLegs(["--legs=restore,fenced-cloudsql"], {})).toEqual(["restore", "fenced-cloudsql"]);
    expect(parseManagedServicesLegs(["--legs", "replay, fenced-provided"], {})).toEqual(["replay", "fenced-provided"]);
    expect(parseManagedServicesLegs(["--adopter-roles", "app_owner", "--legs", "replay"], {})).toEqual(["replay"]);
    expect(parseManagedServicesLegs(["--legs=restore", "--adopter-roles=app_owner"], {})).toEqual(["restore"]);
  });

  it("fails closed with actionable valid-leg hints on invalid, empty, duplicate, or combined flags", () => {
    const validHint = "valid legs: replay, restore, fenced-stock, fenced-cloudsql, fenced-provided";
    expect(() => parseManagedServicesLegs(["--legs"], {})).toThrow(`missing value for --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs="], {})).toThrow(`missing value for --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "   "], {})).toThrow(`missing value for --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "--adopter-roles", "app_owner"], {})).toThrow(`missing value for --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "replay,"], {})).toThrow(`cli_invalid: empty leg in --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", ",replay"], {})).toThrow(`cli_invalid: empty leg in --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "replay,,restore"], {})).toThrow(`cli_invalid: empty leg in --legs (${validHint})`);
    const secretCanary = "postgresql://user:canary_pw_99@host/db";
    let unknownErr = "";
    try {
      parseManagedServicesLegs([`--legs=${secretCanary}`], {});
    } catch (error) {
      unknownErr = error instanceof Error ? error.message : String(error);
    }
    expect(unknownErr).toBe(`cli_invalid: unknown leg in --legs (${validHint})`);
    expect(unknownErr).not.toContain(secretCanary);
    expect(() => parseManagedServicesLegs(["--legs", "replay,replay"], {})).toThrow(`cli_invalid: duplicate leg "replay" in --legs (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "replay", "--legs=restore"], {})).toThrow("duplicate --legs option");
    expect(() => parseManagedServicesLegs(["--legs", "replay", "--unknown"], {})).toThrow(`cli_invalid: unknown CLI option (${validHint})`);
    expect(() => parseManagedServicesLegs(["--legs", "replay", "positional"], {})).toThrow("cli_invalid: unexpected CLI positional argument");
    expect(() => parseManagedServicesLegs(["--database-url", "postgresql://u:p@127.0.0.1:5432/db", "--legs", "replay"], {})).toThrow("cli_invalid: --legs cannot be combined with --database-url");
  });

  it("pulls only postgres and auth images for fenced-only legs without reading guide blocks or migrations", async () => {
    const pulled: string[] = [];
    await expect(main(["--legs", "fenced-stock"], {
      readGuideSqlBlocks: () => { throw new Error("should-not-read-guide-blocks"); },
      readManagedMigrationChain: () => { throw new Error("should-not-read-migrations"); },
      readCiImage: (name: string) => {
        if (name === "managed-services-postgrest") throw new Error("should-not-resolve-postgrest");
        return testPinWithInventory(name);
      },
      pullWithRetry: async (pin: { name: string }) => {
        pulled.push(pin.name);
        if (pulled.length === 2) throw new Error("stop-after-fenced-image-pulls");
        return `${pin.name}:pulled`;
      },
    })).rejects.toThrow("stop-after-fenced-image-pulls");
    expect(pulled).toEqual(["install-proof-postgres", "managed-services-auth"]);
  });

  it("partitions every canonical managed-services leg exactly once across the workflow matrix", () => {
    const workflow = readFileSync(".github/workflows/published-tree-ci.yml", "utf8");
    const legJob = workflow.split("\n  managed-services-leg:\n")[1]?.split("\n  managed-services:\n")[0] ?? "";
    const match = /^\s+legs:\s*\[([^\]]+)\]\s*$/mu.exec(legJob);
    expect(match).not.toBeNull();
    const shards = match![1].split(/',\s*'/u).map((entry) => entry.replace(/^'|'$/gu, "").trim());
    expect(shards).toEqual(["fenced-stock", "restore,fenced-cloudsql", "replay,fenced-provided"]);
    const covered = shards.flatMap((shard) => parseManagedServicesLegs(["--legs", shard], {}));
    expect(new Set(covered).size).toBe(covered.length);
    expect([...covered].sort()).toEqual([...MANAGED_SERVICES_LEGS].sort());
  });
});
