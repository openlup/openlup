import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_DATABASE_URL_PARAMS,
  ALL_MANAGED_ROLES,
  BOOTSTRAP_MANAGED_ROLES,
  DATABASE_CREATION_PROPERTY_KEYS,
  EMPTY_DATABASE_CATALOGUES,
  EMPTY_DATABASE_CHECK_SQL,
  EXISTING_BOOTSTRAP_ROLES_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUARDED_RESTORE_ROLE,
  GUIDE_PAGE_RELATIVE_PATH,
  RESTORE_CATALOGUE_SNAPSHOT_BLOCK,
  RESTORE_DB_CREATION_PROPERTIES_BLOCK,
  RESTORE_DB_PROPERTIES_BLOCK,
  RESTORE_EXCLUDED_SCHEMAS,
  RESTORE_PREFLIGHT_QUERY_BLOCK,
  RESTORE_ROW_COUNTS_BLOCK,
  SQL_BLOCK_NAMES,
  TEMP_RESTORE_GRANT_SQL,
  TEMP_RESTORE_REVOKE_SQL,
  assertCatalogueParity,
  assertEqualSnapshots,
  assertMatchingDatabaseCreationProperties,
  buildPostgresUri,
  buildPsqlArgs,
  buildRestoreDumpArgs,
  extractRoleSafetyBlock,
  extractSqlBlocks,
  filterRestoreToc,
  isLoopbackHost,
  main,
  parseCliArgs,
  parseDatabaseCreationProperties,
  parseDatabaseUrl,
  parseRestorePreflightFindings,
  readGuideSqlBlocks,
  readManagedMigrationChain,
  redactSensitiveText,
  splitCatalogueBypassRls,
} from "./public-ci-managed-services.mjs";

const NL = String.fromCharCode(10);
const FENCE = "```";
const runnerSource = readFileSync("scripts/public-ci-managed-services.mjs", "utf8");
const guideMarkdown = readFileSync(GUIDE_PAGE_RELATIVE_PATH, "utf8");
const ciChecksMarkdown = readFileSync("docs/platform/contributing/ci-checks.md", "utf8");

describe("public-ci-managed-services SQL block extraction and contracts", () => {
  it("extracts every named SQL block from the reader guide byte-for-byte", () => {
    const allBlockNames = [
      ...SQL_BLOCK_NAMES,
      GUARDED_FIX_CALL_BLOCK,
      RESTORE_PREFLIGHT_QUERY_BLOCK,
      RESTORE_DB_CREATION_PROPERTIES_BLOCK,
      RESTORE_DB_PROPERTIES_BLOCK,
      RESTORE_CATALOGUE_SNAPSHOT_BLOCK,
      RESTORE_ROW_COUNTS_BLOCK,
    ];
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

describe("public-ci-managed-services PR-1b restore leg, supplied database mode, and guide sections", () => {
  it("deduplicates Auth migrate, migration replay, and witness seed fixture (S1)", () => {
    expect(runnerSource.match(/"auth",\s*"migrate"/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/for \(const migration of migrations\)/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'ops1@example\.test'/gu)?.length ?? 0).toBe(2); // 1 in seedWitnessRows, 1 in evalAdminEmailPolicy
    expect(runnerSource.match(/'ops2@example\.test'/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'svc-witness-1@example\.test'/gu)?.length ?? 0).toBe(1);
  });

  it("documents Restore a managed dump for H1 managed-shape-only preflight, H2/H2a guarded-role-only temp grants, K1 non-precreated extension schema, H4 TOC exclusion of dependent entries, H6 backups, and H7 ci-checks", () => {
    const blocks = readGuideSqlBlocks();
    const preflightQuery = blocks[RESTORE_PREFLIGHT_QUERY_BLOCK];
    expect(preflightQuery).toContain("pg_catalog.pg_namespace");
    expect(preflightQuery).toContain("pg_catalog.pg_class");
    expect(preflightQuery).toContain("pg_catalog.pg_proc");
    expect(preflightQuery).toContain("pg_catalog.pg_type");
    expect(preflightQuery).toContain("dt.typacl");
    expect(preflightQuery).toContain("pg_catalog.pg_default_acl");
    expect(preflightQuery).toContain("pg_catalog.aclexplode");
    expect(preflightQuery).toContain("a.attacl");
    expect(preflightQuery).toContain("pg_catalog.pg_policy");
    expect(preflightQuery).toContain("pg_catalog.pg_auth_members");
    expect(preflightQuery).toContain("unexpected_roles");
    expect(preflightQuery).toContain("expected_memberships");
    expect(preflightQuery).toContain("actual_memberships");
    expect(preflightQuery).toContain("extra_memberships");
    expect(preflightQuery).toContain("missing_memberships");
    expect(preflightQuery).toContain("EXCEPT ALL");
    expect(preflightQuery).toContain("pg_catalog.quote_ident");
    expect(preflightQuery).toContain("LEFT JOIN dumped_schemas");
    expect(preflightQuery).toContain("defaclnamespace = 0");
    expect(preflightQuery).toContain("dep.deptype = 'e'");
    expect(preflightQuery).toContain("left(r.rolname, 3) <> 'pg_'");
    expect(preflightQuery).not.toContain("NOT LIKE 'pg_%'");
    expect(preflightQuery).not.toContain("left(m.rolname, 3) <> 'pg_'");
    // L2: dumped_schemas reads excluded_schemas from psql variable rather than duplicating the schema list.
    const dumpedSchemasCte = preflightQuery.slice(preflightQuery.indexOf("dumped_schemas AS"), preflightQuery.indexOf("dumped_classes AS"));
    expect(dumpedSchemasCte).toContain("pg_catalog.string_to_array(:'excluded_schemas', ' ')");
    expect(dumpedSchemasCte).not.toContain("'extensions'");
    expect(dumpedSchemasCte).not.toContain("'storage'");
    expect(dumpedSchemasCte).not.toContain("'realtime'");
    // L1/P3: invalid_pg_trgm requires pg_trgm owned by postgres and living in public or postgres-owned extensions.
    expect(preflightQuery).toContain("invalid_pg_trgm AS");
    expect(preflightQuery).toContain("pg_catalog.pg_get_userbyid(e.extowner) = 'postgres'");
    expect(preflightQuery).toContain("n.nspname = 'public'");
    expect(preflightQuery).toContain("n.nspname = 'extensions' AND pg_catalog.pg_get_userbyid(n.nspowner) = 'postgres'");
    expect(preflightQuery).toContain("'pg_trgm'::text AS kind");
    // M1: unexpected_extensions refuses any installed extension other than plpgsql and pg_trgm, listing name and schema.
    expect(preflightQuery).toContain("unexpected_extensions AS");
    expect(preflightQuery).toContain("'extension'::text AS kind");
    expect(preflightQuery).toContain("e.extname NOT IN ('plpgsql', 'pg_trgm')");
    expect(preflightQuery).toContain("'name=' || pg_catalog.quote_ident(e.extname)");
    expect(preflightQuery).toContain("', schema=' || pg_catalog.quote_ident(n.nspname)");
    expect(preflightQuery).toContain("SELECT kind, detail FROM unexpected_extensions");
    for (const role of ["postgres", ...BOOTSTRAP_MANAGED_ROLES, GUARDED_RESTORE_ROLE]) {
      expect(preflightQuery).toContain(`'${role}'`);
    }

    const restoreSection = guideMarkdown.slice(
      guideMarkdown.indexOf("## Restore a managed dump"),
      guideMarkdown.indexOf("## Parity checklist"),
    );
    expect(restoreSection).toContain("pg_dump -Fc");
    expect(restoreSection).toContain("BYPASSRLS");
    expect(restoreSection).toContain("platform event triggers");
    expect(restoreSection).toContain("pg_restore");
    expect(restoreSection).toContain("--exit-on-error");
    expect(restoreSection).toContain("--no-publications");
    expect(restoreSection).toContain("--no-subscriptions");
    expect(restoreSection).toContain("supabase_migrations");
    expect(restoreSection).toContain("auth-host-grants");
    expect(restoreSection).toContain("openlup_admin.bypass_role");

    // P1: step 5 re-applies database settings and privileges from the guide's source query; forbidden settings fail loudly (N2).
    const dbPropsSql = readGuideSqlBlocks()[RESTORE_DB_PROPERTIES_BLOCK];
    expect(dbPropsSql).toContain("REVOKE ALL ON DATABASE");
    expect(dbPropsSql).toContain("GRANT %s ON DATABASE");
    expect(dbPropsSql).toContain("ALTER DATABASE");
    expect(dbPropsSql).toContain("ALTER ROLE");
    expect(dbPropsSql).toContain("pg_catalog.pg_db_role_setting");
    expect(restoreSection).toContain("restore-db-properties.sql");
    expect(restoreSection).toContain("apply-db-properties.sql");
    expect(restoreSection).toMatch(/Any setting the administrator\s+may not set .* fails loudly/u);

    // P2: guide tells readers to refresh every materialized view on source after writes freeze and before pg_dump.
    const refreshMvIdx = restoreSection.indexOf("Refresh every materialized view after writes freeze and before the dump");
    const pgDumpCmdIdx = restoreSection.indexOf("pg_dump -Fc \\");
    expect(refreshMvIdx).toBeGreaterThan(0);
    expect(pgDumpCmdIdx).toBeGreaterThan(refreshMvIdx);
    expect(restoreSection).toContain("REFRESH MATERIALIZED VIEW");

    // P5: show pg_restore --list source.dump > restore.list before TOC filtering instructions.
    const listTocIdx = restoreSection.indexOf("pg_restore --list source.dump > restore.list");
    const filterTocIdx = restoreSection.indexOf("# Filter restore.list only for excluded items:");
    expect(listTocIdx).toBeGreaterThan(0);
    expect(filterTocIdx).toBeGreaterThan(listTocIdx);

    // M1: guide documents refusing any extension other than plpgsql and pg_trgm before any dump or restore statement.
    expect(restoreSection).toMatch(/Preflight managed shape before any dump or restore statement/u);
    expect(restoreSection).toMatch(/refuses any installed extension other than\s+`plpgsql` and `pg_trgm`/u);
    expect(restoreSection).toMatch(/remove such extensions\s+from the source first or treat the dump as outside this recipe/u);

    // L2/M2/N1: documented psql preflight, source parity queries, and pg_dump use the exact same
    // RESTORE_EXCLUDED_SCHEMAS list (including storage), with every --exclude-schema flag spelled out
    // literally on pg_dump (no shell variable or word splitting); target parity passes excluded_schemas="".
    const psqlExcludedMatches = [...restoreSection.matchAll(/^\s*-v excluded_schemas="([^"]+)"/gmu)];
    expect(psqlExcludedMatches).toHaveLength(3);
    for (const match of psqlExcludedMatches) {
      expect(match[1].split(" ")).toEqual([...RESTORE_EXCLUDED_SCHEMAS]);
    }
    const targetEmptyExcludedMatches = [...restoreSection.matchAll(/^\s*-v excluded_schemas=""/gmu)];
    expect(targetEmptyExcludedMatches).toHaveLength(2);
    const pgDumpBlock = restoreSection.slice(restoreSection.indexOf("pg_dump -Fc \\"), restoreSection.indexOf("-f source.dump") + "-f source.dump".length);
    const literalExcludeFlags = [...pgDumpBlock.matchAll(/--exclude-schema=([a-z0-9_]+)/gu)].map((m) => m[1]);
    expect(literalExcludeFlags).toEqual([...RESTORE_EXCLUDED_SCHEMAS]);
    expect(RESTORE_EXCLUDED_SCHEMAS).toContain("storage");
    expect(restoreSection).not.toContain("EXCLUDED_SCHEMAS");
    expect(restoreSection).not.toContain("--exclude-schema=$s");
    expect(restoreSection).not.toMatch(/\bfor\s+\w+\s+in\b/u);
    expect(restoreSection).toMatch(/behaves the same in `sh`, `bash`, and `zsh`/u);
    expect(restoreSection).toMatch(/A dump taken with any other options or\s+schema selection is outside this recipe\./u);
    expect(restoreSection).not.toContain("for example `--exclude-schema=");

    // N1: parity step uses exact guide SQL blocks covering every user schema (no allowlist) and discards on mismatch.
    expect(restoreSection).toMatch(/A restore whose parity\s+differs from the source is a failed restore: discard and recreate the\s+target\./u);
    expect(restoreSection).toContain("restore-catalogue-snapshot.sql");
    expect(restoreSection).toContain("restore-row-counts.sql");
    expect(runnerSource).not.toContain("SNAPSHOT_SCHEMAS");
    expect(runnerSource).toContain("blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK]");
    expect(runnerSource).toContain("blocks[RESTORE_ROW_COUNTS_BLOCK]");

    // N2: one sentence stating preflight is a fast, advisory early refusal and correctness rests on pg_restore + parity.
    expect(restoreSection).toMatch(
      /This preflight is a fast, advisory early\s+refusal; correctness rests on `pg_restore --exit-on-error` plus the\s+catalogue and row-count parity check in step 7, so a case that makes the\s+restore or the parity check fail loudly is not a defect of this recipe\./u,
    );

    // N3: record target and source CREATE on public for openlup_channel_purchase_writer; revoke only if neither held it.
    expect(restoreSection).toContain("source_had_create");
    expect(restoreSection).toContain("target_had_create");
    expect(restoreSection).toContain('if [ "${target_had_create}" != "t" ] && { [ "${source_had_create}" != "t" ] || [ "${restore_ok}" -ne 1 ]; }; then');
    expect(runnerSource).toContain("const revokeCreate = !targetHadCreate && (!sourceHadCreate || !restoreSucceeded);");

    // N4: managed target without host-provided creates pg_trgm in public as postgres before the preload call.
    const createTrgmIdx = restoreSection.indexOf("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;");
    const preloadIdx = restoreSection.indexOf("SELECT public.similarity('a', 'a');");
    expect(createTrgmIdx).toBeGreaterThan(0);
    expect(preloadIdx).toBeGreaterThan(createTrgmIdx);
    const step4Script = restoreSection.slice(restoreSection.indexOf("restore_with_temp_grants()"), restoreSection.indexOf("restore_ok=1"));
    const step4CreateTrgmIdx = step4Script.indexOf("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;");
    const step4PreloadIdx = step4Script.indexOf("SELECT public.similarity('a', 'a');");
    expect(step4CreateTrgmIdx).toBeGreaterThan(0);
    expect(step4PreloadIdx).toBeGreaterThan(step4CreateTrgmIdx);

    // H1: managed-shape-only scope; no reader-prepared role procedure or role-creation builder.
    expect(restoreSection).toMatch(/managed-shape dumps only/u);
    expect(restoreSection).toMatch(/outside this recipe and must be reduced/u);
    expect(restoreSection).not.toContain("reader-prepared");
    expect(restoreSection).not.toContain("has_source_public_create");
    expect(runnerSource).not.toContain("buildNonSuperuserCreateRoleSql");
    expect(runnerSource).not.toContain("SAFE_PG_IDENT");
    expect(runnerSource).not.toContain("captureSourceSchemaCreateGrants");

    // G1: single restore pass — no per-owner passes or TOC splitting by owner in guide or runner.
    expect(restoreSection).not.toContain("owner-pass-");
    expect(restoreSection).not.toContain("--role=");
    expect(runnerSource).not.toContain("owner-pass-");
    expect(runnerSource).not.toContain("--role=");

    // H2/H2a/G7: only openlup_channel_purchase_writer gets G7 membership + single CREATE ON SCHEMA public,
    // revoked on EXIT/finally; failed restore means target is discarded and recreated.
    expect(restoreSection).toContain("WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres");
    expect(restoreSection).toContain("GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer");
    expect(restoreSection).toContain("REVOKE CREATE ON SCHEMA public FROM openlup_channel_purchase_writer");
    expect(restoreSection).toContain("No other temporary schema grant exists.");
    expect(restoreSection).toContain("trap revoke_temp_grants EXIT");
    expect(restoreSection).toMatch(/always revokes both temporary grants, including on failure/u);
    expect(restoreSection).toMatch(/failed\s+restore means the target database must be discarded and recreated/u);
    expect(restoreSection).toMatch(/before the target serves traffic/u);
    expect(restoreSection).toContain("pg_has_role");
    expect(restoreSection).toContain("has_schema_privilege");

    // L1/K1/G5: support pg_trgm only in public or postgres-owned extensions; no arbitrary-schema text or precreation.
    expect(restoreSection).not.toContain("ALTER EXTENSION pg_trgm SET SCHEMA");
    expect(restoreSection).not.toContain("SCHEMA - <source_schema>");
    expect(restoreSection).not.toContain("precreated");
    expect(restoreSection).not.toContain("a schema other than `public`");
    expect(restoreSection).not.toContain("non-public schema (such as");
    expect(restoreSection).not.toContain("any non-public");
    expect(runnerSource).not.toContain("precreatedPgTrgmSchema");
    expect(runnerSource).not.toContain("escapeRegex");
    expect(restoreSection).toMatch(/same schema the source uses/u);
    expect(restoreSection).toMatch(/schema-qualified/u);
    expect(restoreSection).toMatch(/never omit `pg_trgm`/u);
    expect(restoreSection).toMatch(/Do \*\*not\*\* precreate `extensions`/u);
    expect(restoreSection).toMatch(/trusted extension/u);
    expect(restoreSection).toMatch(/exact TOC\s+identity, never by name prefix/u);
    expect(restoreSection).toMatch(/treats\s+`extensions`\s+like any other included schema/u);
    expect(restoreSection).toContain("public|extensions)");

    // H4: TOC filter notes dropping COMMENT, SECURITY LABEL, and ACL entries for excluded objects.
    expect(restoreSection).toContain("COMMENT");
    expect(restoreSection).toContain("SECURITY LABEL");
    expect(restoreSection).toContain("ACL");

    // H6: remove claim that administrator's logical dump reads bypassed rows; state provider backups + BYPASSRLS requirement.
    expect(guideMarkdown).not.toContain("--enable-row-security");
    expect(runnerSource).not.toContain("--enable-row-security");
    expect(guideMarkdown).not.toContain("reads only rows its bypass policies");
    expect(guideMarkdown).not.toContain("only covers schemas with bypass policies");
    expect(restoreSection).toMatch(
      /Back up with the provider's backups; a complete logical dump needs a role that\s+bypasses row security, which the target administrator is not\./u,
    );
    const paritySection = guideMarkdown.slice(
      guideMarkdown.indexOf("## Parity checklist"),
      guideMarkdown.indexOf("## First target: Cloud SQL and Cloud Storage"),
    );
    expect(paritySection).toMatch(
      /back up with the provider's backups, because a\s+complete logical dump needs a role that bypasses row security, which the\s+target administrator is not\./u,
    );

    // H7: planted-failure probe passes -d and matches pg_restore missing-archive diagnostic; ci-checks.md states dump vs restore roles.
    expect(runnerSource).toContain('"-d", "postgres", "/nonexistent.dump"');
    expect(runnerSource).toContain(String.raw`could not open input file "\/nonexistent\.dump":\s+No such file or directory`);
    expect(ciChecksMarkdown).toMatch(/`pg_dump` as the bootstrap superuser and `pg_restore` as the\s+non-superuser administrator/u);
    expect(ciChecksMarkdown).toContain("blob-s3-versity");
  });

  it("documents every required item in Parity checklist and Cloud SQL / Cloud Storage without support claim or OPTIONS in CORS (S10)", () => {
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

    const cloudSqlSection = guideMarkdown.slice(cloudSqlStart);
    expect(cloudSqlSection).toMatch(/is \*\*not\*\* a support claim/u);
    expect(cloudSqlSection).toContain("Enterprise");
    expect(cloudSqlSection).toContain("PostgreSQL 17");
    expect(cloudSqlSection).toContain("cloudsqlsuperuser");
    expect(cloudSqlSection).toContain("Cloud SQL Auth Proxy");
    expect(cloudSqlSection).toContain("https://storage.googleapis.com");
    expect(cloudSqlSection).toContain("HMAC");
    expect(cloudSqlSection).toContain("BLOB_S3_CHECKSUMS=when_required");

    // S10: Bucket CORS lists GET, HEAD, PUT without OPTIONS and explains Cloud Storage handles preflight.
    const corsBullet = cloudSqlSection.slice(cloudSqlSection.indexOf("- **Bucket CORS:**"));
    expect(corsBullet).toContain("(`GET`, `HEAD`, `PUT`)");
    expect(corsBullet).not.toMatch(/`PUT`,\s*`OPTIONS`/u);
    expect(corsBullet).toMatch(/Cloud Storage answers the preflight itself and\s+matches the requested method/u);
  });

  it("parses --database-url strictly and never echoes URLs or passwords in CLI errors (S4)", () => {
    expect(parseCliArgs([])).toEqual({ databaseUrl: null });
    expect(parseCliArgs(["--database-url", "postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(parseCliArgs(["--database-url=postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(() => parseCliArgs(["--database-url"])).toThrow(/missing value for --database-url/u);
    expect(() => parseCliArgs(["--database-url="])).toThrow(/missing value for --database-url/u);
    expect(() => parseCliArgs(["--database-url", "a", "--database-url=b"])).toThrow(/duplicate --database-url/u);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/unknown option --unknown \(argument #1\)/u);

    const mistypedSecret = "MistypedS3cret!99";
    const mistypedUrl = `postgresql://postgres:${mistypedSecret}@db.example.test:5432/postgres`;
    expect(() => parseCliArgs([`--databse-url=${mistypedUrl}`])).toThrow(/unknown option --databse-url \(argument #1\)/u);
    try {
      parseCliArgs([`--databse-url=${mistypedUrl}`]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).not.toContain(mistypedUrl);
      expect(msg).not.toContain(mistypedSecret);
    }

    const extraSecret = "ExtraPosS3cret!88";
    const extraUrl = `postgresql://postgres:${extraSecret}@db.example.test:5432/other`;
    expect(() => parseCliArgs(["--database-url", mistypedUrl, extraUrl])).toThrow(/unknown argument #3/u);
    try {
      parseCliArgs(["--database-url", mistypedUrl, extraUrl]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).not.toContain(extraUrl);
      expect(msg).not.toContain(extraSecret);
      expect(msg).not.toContain(mistypedUrl);
      expect(msg).not.toContain(mistypedSecret);
    }

    // Subprocess CLI checks for mistyped option and extra positional argument containing URL+password.
    for (const cliArgs of [
      [`--databse-url=${mistypedUrl}`],
      ["--database-url", mistypedUrl, extraUrl],
    ]) {
      const res = spawnSync(process.execPath, ["scripts/public-ci-managed-services.mjs", ...cliArgs], { encoding: "utf8" });
      const combined = `${res.stdout}${NL}${res.stderr}`;
      expect(res.status).not.toBe(0);
      expect(combined).not.toContain(mistypedUrl);
      expect(combined).not.toContain(mistypedSecret);
      expect(combined).not.toContain(extraUrl);
      expect(combined).not.toContain(extraSecret);
    }
  });

  it("strips brackets from IPv6 hosts for psql, treats ::1 as loopback, and re-brackets for URIs (S5)", () => {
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
      user: remoteV6.user,
      password: remoteV6.password,
    });
    const hostFlagIdx = psqlArgs.indexOf("-h");
    expect(hostFlagIdx).toBeGreaterThan(-1);
    expect(psqlArgs[hostFlagIdx + 1]).toBe("2001:db8::1");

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

  it("validates database URLs and redacts URLs and passwords from all output", () => {
    const rawUrl = "postgresql://postgres:s3cr%40t!pw@db.example.test:5432/appdb?sslmode=require";
    const parsed = parseDatabaseUrl(rawUrl);
    expect(parsed.host).toBe("db.example.test");
    expect(parsed.port).toBe(5432);
    expect(parsed.database).toBe("appdb");
    expect(parsed.user).toBe("postgres");
    expect(parsed.password).toBe("s3cr@t!pw");
    expect(parsed.sslmode).toBe("require");

    const leaky = `failed connecting to ${rawUrl} with PGPASSWORD=s3cr@t!pw and raw s3cr%40t!pw`;
    const redacted = redactSensitiveText(leaky, parsed.secrets);
    expect(redacted).not.toContain("s3cr@t!pw");
    expect(redacted).not.toContain("s3cr%40t!pw");
    expect(redacted).not.toContain("db.example.test");
    expect(redacted).toContain("<redacted>");

    expect(() => parseDatabaseUrl("http://postgres:pw@localhost:5432/postgres")).toThrow(/database_url_invalid/u);
    expect(() => parseDatabaseUrl("not a url")).toThrow(/database_url_invalid/u);
    expect(() => parseDatabaseUrl("postgresql://localhost:5432/postgres")).toThrow(/database_url_invalid/u);

    // P4: refuse conflicting dbname and all other disallowed query parameters without leaking URL, password, or values.
    const conflictSecret = "ConflictPw!42";
    const conflictUrl = `postgresql://postgres:${conflictSecret}@127.0.0.1:5432/postgres?dbname=other_db`;
    let conflictMsg = "";
    try {
      parseDatabaseUrl(conflictUrl);
    } catch (error) {
      conflictMsg = error instanceof Error ? error.message : String(error);
    }
    expect(conflictMsg).toMatch(/database_url_invalid.*dbname/u);
    expect(conflictMsg).not.toContain(conflictSecret);
    expect(conflictMsg).not.toContain("other_db");
    expect(conflictMsg).not.toContain(conflictUrl);

    for (const forbidden of [
      "dbname", "host", "hostaddr", "port", "user", "password", "service", "options",
      "sslpassword", "search_path", "passfile", "target_session_attrs", "DBNAME",
    ]) {
      const secretVal = `SecretVal_${forbidden}_99`;
      const badUrl = `postgresql://postgres:${conflictSecret}@127.0.0.1:5432/postgres?sslmode=require&${forbidden}=${secretVal}`;
      let errMsg = "";
      try {
        parseDatabaseUrl(badUrl);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg, `expected refusal for query parameter ${forbidden}`).toMatch(/database_url_invalid/u);
      expect(errMsg).not.toContain(conflictSecret);
      expect(errMsg).not.toContain(secretVal);
      expect(errMsg).not.toContain(badUrl);
    }

    const allowedQuery = ALLOWED_DATABASE_URL_PARAMS.map((param) => `${param}=value`).join("&");
    const allowedParsed = parseDatabaseUrl(`postgresql://postgres:pw@db.example.test:5432/appdb?${allowedQuery}`);
    expect(allowedParsed.database).toBe("appdb");
    expect(allowedParsed.host).toBe("db.example.test");
    expect(allowedParsed.port).toBe(5432);
    expect(allowedParsed.user).toBe("postgres");
    expect(ALLOWED_DATABASE_URL_PARAMS).toEqual(
      expect.arrayContaining(["sslmode", "sslrootcert", "sslcert", "sslkey", "connect_timeout", "application_name"]),
    );
    expect(ALLOWED_DATABASE_URL_PARAMS).not.toContain("sslpassword");
    expect(ALLOWED_DATABASE_URL_PARAMS).not.toContain("dbname");
  });

  it("checks all 32 catalogues by FirstNormalObjectId (oid >= 16384) in EMPTY_DATABASE_CHECK_SQL (J1) and checks all six bootstrap roles for supplied-mode isolation", () => {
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

    expect(BOOTSTRAP_MANAGED_ROLES).toEqual([
      "anon",
      "authenticated",
      "service_role",
      "authenticator",
      "supabase_auth_admin",
      "openlup_mcp_reader",
    ]);
    for (const role of BOOTSTRAP_MANAGED_ROLES) {
      expect(EXISTING_BOOTSTRAP_ROLES_CHECK_SQL).toContain(`'${role}'`);
    }
  });

  it("covers every non-system user schema without an allowlist, including schema owners/ACLs, RLS/FORCE-RLS flags, global default ACLs, type ACLs, and pg_ endpoints in the guide parity blocks (G4/S9/J2/N1)", () => {
    const blocks = readGuideSqlBlocks();
    const catalogueSql = blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK];
    const rowCountsSql = blocks[RESTORE_ROW_COUNTS_BLOCK];

    for (const sql of [catalogueSql, rowCountsSql]) {
      expect(sql).toContain("n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')");
      expect(sql).toContain("left(n.nspname, 8) <> 'pg_temp_'");
      expect(sql).toContain("left(n.nspname, 14) <> 'pg_toast_temp_'");
      expect(sql).toContain("pg_catalog.string_to_array(:'excluded_schemas', ' ')");
      expect(sql).not.toMatch(/nspname\s+IN\s*\(/iu);
    }
    expect(catalogueSql).toContain("SELECT 'OWNERS_SCHEMA';");
    expect(catalogueSql).toContain("SELECT 'ACL_SCHEMA';");
    expect(catalogueSql).toContain("c.relrowsecurity, c.relforcerowsecurity");
    expect(catalogueSql).toContain("LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace");
    expect(catalogueSql).toContain("d.defaclnamespace = 0");
    expect(catalogueSql).toContain("SELECT 'ACL_TYPE';");
    expect(catalogueSql).toContain("COALESCE(t.typacl, acldefault('T', t.typowner))");
    expect(catalogueSql).toContain("WHERE NOT (left(r.rolname, 3) = 'pg_' AND left(m.rolname, 3) = 'pg_')");
    expect(catalogueSql).not.toContain("NOT LIKE 'pg_%'");
    // P1: database owner, datacl, and every pg_db_role_setting row for this database (including role 0).
    expect(catalogueSql).toContain("SELECT 'DATABASE';");
    expect(catalogueSql).toContain("COALESCE(d.datacl, acldefault('d', d.datdba))");
    expect(catalogueSql).toContain("SELECT 'DB_SETTINGS';");
    expect(catalogueSql).toContain("FROM pg_catalog.pg_db_role_setting s");
    expect(catalogueSql).toContain("s.setrole = 0");
    // P3: pg_extension name, schema, owner, and version.
    expect(catalogueSql).toContain("SELECT 'EXTENSIONS';");
    expect(catalogueSql).toContain("SELECT e.extname, n.nspname, pg_get_userbyid(e.extowner), e.extversion");
    // P2: row counts include materialized views without refreshing.
    expect(rowCountsSql).toContain("AND c.relkind IN ('r', 'p', 'm')");
    expect(rowCountsSql).toContain("c.relispopulated");
    expect(rowCountsSql).not.toMatch(/REFRESH\s+MATERIALIZED\s+VIEW/iu);

    const base = [
      "OWNERS_REL",
      "public|r|notification_recipients|postgres|t|t",
      "ACL_TYPE",
      "public|notification_recipients|c|=U/postgres,postgres=U/postgres",
      "ACL_DEFAULT",
      "<global>|postgres|r|openlup_mcp_reader=r/postgres",
      "DATABASE",
      "postgres|=c/postgres,postgres=CTc/postgres",
      "DB_SETTINGS",
      "<all>|statement_timeout=30s",
      "EXTENSIONS",
      "pg_trgm|public|postgres|1.6",
    ].join(NL);
    const diffForceRls = base.replace("|t|t", "|t|f");
    const diffTypeAcl = base.replace("=U/postgres,postgres=U/postgres", "=U/postgres,openlup_mcp_reader=U/postgres,postgres=U/postgres");
    const diffGlobalDefaultAcl = base.replace("<global>|postgres|r|openlup_mcp_reader=r/postgres", "");
    const diffDbAcl = base.replace("=c/postgres", "=Tc/postgres");
    const diffDbSetting = base.replace("<all>|statement_timeout=30s", "");
    const diffExtOwner = base.replace("pg_trgm|public|postgres|1.6", "pg_trgm|public|supabase_auth_admin|1.6");

    expect(() => assertEqualSnapshots(base, diffForceRls, "force-rls")).toThrow(/force-rls mismatch/u);
    expect(() => assertEqualSnapshots(base, diffTypeAcl, "type-acl")).toThrow(/type-acl mismatch/u);
    expect(() => assertEqualSnapshots(base, diffGlobalDefaultAcl, "global-default-acl")).toThrow(/global-default-acl mismatch/u);
    expect(() => assertEqualSnapshots(base, diffDbAcl, "db-acl")).toThrow(/db-acl mismatch/u);
    expect(() => assertEqualSnapshots(base, diffDbSetting, "db-setting")).toThrow(/db-setting mismatch/u);
    expect(() => assertEqualSnapshots(base, diffExtOwner, "ext-owner")).toThrow(/ext-owner mismatch/u);
  });

  it("covers Q1 cluster globals (role attributes, target-false rolbypassrls, per-role settings across all DBs) and database creation properties in preflight, restore, and parity", () => {
    const blocks = readGuideSqlBlocks();
    const creationSql = blocks[RESTORE_DB_CREATION_PROPERTIES_BLOCK];
    const dbPropsSql = blocks[RESTORE_DB_PROPERTIES_BLOCK];
    const catalogueSql = blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK];
    const restoreSection = guideMarkdown.slice(
      guideMarkdown.indexOf("## Restore a managed dump"),
      guideMarkdown.indexOf("## Parity checklist"),
    );

    // Guide documents database creation properties preflight before any restore statement.
    expect(restoreSection).toContain("restore-db-creation-properties.sql");
    expect(restoreSection).toContain("diff -u source-db-creation.txt target-db-creation.txt");
    expect(restoreSection).toMatch(/before any restore\s+statement/u);
    expect(creationSql).toContain("pg_catalog.pg_encoding_to_char(d.encoding)");
    expect(creationSql).toContain("d.datcollate");
    expect(creationSql).toContain("d.datctype");
    expect(creationSql).toContain("d.datlocprovider");
    expect(creationSql).toContain("to_jsonb(d)->>'datlocale'");
    expect(creationSql).toContain("to_jsonb(d)->>'daticulocale'");
    expect(creationSql).toContain("COALESCE(d.datcollversion, '')");

    // Step 5 resets and re-applies per-role settings (ALTER ROLE ... SET and IN DATABASE ... SET) across all databases including 0.
    expect(dbPropsSql).toContain("ALTER DATABASE %I RESET ALL");
    expect(dbPropsSql).toContain("ALTER ROLE %I RESET ALL");
    expect(dbPropsSql).toContain("ALTER ROLE %I IN DATABASE %I RESET ALL");
    expect(dbPropsSql).toContain("WHEN s.setdatabase = 0::oid THEN");
    expect(dbPropsSql).toContain("'ALTER ROLE %I SET %I TO %s;'");
    expect(dbPropsSql).toContain("'ALTER ROLE %I IN DATABASE %I SET %I TO %s;'");

    // Catalogue snapshot covers DATABASE_CREATION, ROLES, ROLE_SETTINGS, and ROLE_BYPASSRLS (at the end).
    expect(catalogueSql).toContain("SELECT 'DATABASE_CREATION';");
    expect(catalogueSql).toContain("SELECT 'ROLES';");
    expect(catalogueSql).toContain("r.rolinherit");
    expect(catalogueSql).toContain("r.rolcanlogin");
    expect(catalogueSql).toContain("r.rolconnlimit");
    expect(catalogueSql).toContain("r.rolvaliduntil");
    expect(catalogueSql).toContain("SELECT 'ROLE_SETTINGS';");
    expect(catalogueSql).toContain("WHEN s.setdatabase = 0 THEN '<all>'");
    expect(catalogueSql).toContain("WHEN d.datname = current_database() THEN '<current>'");
    expect(catalogueSql).toContain("SELECT 'ROLE_BYPASSRLS';");
    expect(catalogueSql).toContain("r.rolbypassrls");
    expect(catalogueSql.lastIndexOf("SELECT 'ROLE_BYPASSRLS';")).toBeGreaterThan(catalogueSql.lastIndexOf("SELECT 'EXTENSIONS';"));
    expect(restoreSection).toContain("awk '/^ROLE_BYPASSRLS$/{exit} {print}' source-catalogue.txt");
    expect(restoreSection).toContain("count != 8 || bad");

    // Database creation properties parser and preflight mismatch detection across all 6 fields.
    const icuEn = "UTF8|en_US.utf8|en_US.utf8|i|en-US|153.128";
    expect(parseDatabaseCreationProperties(icuEn)).toEqual({
      encoding: "UTF8",
      datcollate: "en_US.utf8",
      datctype: "en_US.utf8",
      datlocprovider: "i",
      datlocale: "en-US",
      datcollversion: "153.128",
    });
    expect(assertMatchingDatabaseCreationProperties(icuEn, icuEn)).toEqual(parseDatabaseCreationProperties(icuEn));
    expect(() => parseDatabaseCreationProperties("")).toThrow(/restore_db_creation_invalid/u);
    expect(() => parseDatabaseCreationProperties("UTF8|en_US.utf8")).toThrow(/restore_db_creation_invalid/u);
    expect(() => assertMatchingDatabaseCreationProperties(icuEn, "UTF8|en_US.utf8|en_US.utf8|i|de-DE|153.128")).toThrow(
      /restore_db_creation_mismatch.*datlocale: source=en-US vs target=de-DE/u,
    );
    const mismatchedFields: Record<string, string> = {
      encoding: "SQL_ASCII|en_US.utf8|en_US.utf8|i|en-US|153.128",
      datcollate: "UTF8|C|en_US.utf8|i|en-US|153.128",
      datctype: "UTF8|en_US.utf8|C|i|en-US|153.128",
      datlocprovider: "UTF8|en_US.utf8|en_US.utf8|c||153.128",
      datlocale: "UTF8|en_US.utf8|en_US.utf8|i|de-DE|153.128",
      datcollversion: "UTF8|en_US.utf8|en_US.utf8|i|en-US|153.120",
    };
    for (const key of DATABASE_CREATION_PROPERTY_KEYS) {
      expect(() => assertMatchingDatabaseCreationProperties(icuEn, mismatchedFields[key])).toThrow(
        new RegExp(`restore_db_creation_mismatch.*${key}:`, "u"),
      );
    }

    // assertCatalogueParity: source reports rolbypassrls=t on postgres/service_role while target reports all f.
    const commonHead = [
      "DATABASE_CREATION",
      "UTF8|en_US.utf8|en_US.utf8|c||2.41",
      "ROLES",
      "anon|t|f|-1|",
      "authenticated|t|f|-1|",
      "authenticator|f|t|-1|",
      "openlup_channel_purchase_writer|f|f|-1|",
      "openlup_mcp_reader|f|f|-1|",
      "postgres|t|t|-1|",
      "service_role|t|f|-1|",
      "supabase_auth_admin|f|t|-1|",
      "ROLE_SETTINGS",
      "authenticator|<all>|statement_timeout=2s",
      "ROLE_BYPASSRLS",
    ].join(NL);
    const srcBypass = ALL_MANAGED_ROLES.map((r) => `${r}|${r === "postgres" || r === "service_role" ? "t" : "f"}`).join(NL);
    const dstBypass = ALL_MANAGED_ROLES.map((r) => `${r}|f`).join(NL);
    const srcSnap = `${commonHead}${NL}${srcBypass}`;
    const dstSnap = `${commonHead}${NL}${dstBypass}`;

    const parityResult = assertCatalogueParity(srcSnap, dstSnap, "q1-ok");
    expect(parityResult.sourceBypassRls).toContain("postgres|t");
    expect(parityResult.sourceBypassRls).toContain("service_role|t");
    expect(parityResult.targetBypassRls.every((line) => line.endsWith("|f"))).toBe(true);

    // Target with rolbypassrls=t fails parity; missing/incomplete ROLE_BYPASSRLS fails; role/setting/creation diffs fail.
    expect(() => assertCatalogueParity(srcSnap, `${commonHead}${NL}${dstBypass.replace("service_role|f", "service_role|t")}`, "q1-bypass")).toThrow(/target rolbypassrls expected false.*service_role=t/u);
    expect(() => splitCatalogueBypassRls("DATABASE_CREATION\nUTF8|C|C|c||")).toThrow(/expected exactly one ROLE_BYPASSRLS/u);
    expect(() => assertCatalogueParity(srcSnap, `${commonHead}${NL}${dstBypass.replace("supabase_auth_admin|f", "").trim()}`, "q1-missing-role")).toThrow(/do not match managed roles/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("authenticator|f|t|-1|", "authenticator|t|t|-1|"), "q1-inherit")).toThrow(/q1-inherit mismatch/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("openlup_mcp_reader|f|f|-1|", "openlup_mcp_reader|f|t|-1|"), "q1-login")).toThrow(/q1-login mismatch/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("authenticator|f|t|-1|", "authenticator|f|t|10|"), "q1-connlimit")).toThrow(/q1-connlimit mismatch/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("authenticator|f|t|-1|", "authenticator|f|t|-1|2030-01-01T00:00:00.000000Z"), "q1-validuntil")).toThrow(/q1-validuntil mismatch/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("statement_timeout=2s", "statement_timeout=8s"), "q1-role-setting")).toThrow(/q1-role-setting mismatch/u);
    expect(() => assertCatalogueParity(srcSnap, dstSnap.replace("c||2.41", "i|de-DE|153.128"), "q1-db-creation")).toThrow(/q1-db-creation mismatch/u);
  });

  it("extracts lines 18-31 role-safety block from the committed channel_purchased_source migration", () => {
    const migrations = readManagedMigrationChain();
    const roleSafetySql = extractRoleSafetyBlock(migrations);
    expect(roleSafetySql).toContain("openlup_channel_purchase_writer");
    expect(roleSafetySql).toContain("channel_purchase_writer_role_unsafe");
    expect(roleSafetySql).toContain("m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option");
  });

  it("filters TOC including dependent entries (H4) and exact public pg_trgm identity without prefix matching (K1), parses findings (H1/J2), and fixes guarded-role temp grants (H2a/G7)", () => {
    const sampleToc = [
      "6; 2615 16486 SCHEMA - auth supabase_auth_admin",
      "7; 2615 16386 SCHEMA - extensions supabase_auth_admin",
      "3478; 0 0 COMMENT - SCHEMA extensions supabase_auth_admin",
      "3479; 0 0 ACL - SCHEMA extensions supabase_auth_admin",
      "8; 2615 16387 SCHEMA - extensions audit postgres",
      "9; 2615 16388 SCHEMA - auth audit postgres",
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "2; 3079 16384 EXTENSION - pg_trgm ",
      "8967; 0 0 COMMENT - EXTENSION pg_trgm ",
      "8968; 0 0 SECURITY LABEL - EXTENSION pg_trgm ",
      "3; 3079 16385 EXTENSION - pg_trgm_extra ",
      "8969; 0 0 COMMENT - EXTENSION pg_trgm_extra ",
      "4; 3079 16386 EXTENSION - pg_trgm extra ",
      "5; 3079 16387 EXTENSION - hstore ",
      "11; 2615 23657 SCHEMA - pg_trgm postgres",
      "8998; 6104 99997 PUBLICATION - supabase_realtime postgres",
      "8998; 0 0 COMMENT - PUBLICATION supabase_realtime postgres",
      "8998; 0 0 SECURITY LABEL - PUBLICATION supabase_realtime postgres",
      "8998; 0 0 ACL - PUBLICATION supabase_realtime postgres",
      "8999; 6100 99998 SUBSCRIPTION - remote_sub postgres",
      "8999; 0 0 COMMENT - SUBSCRIPTION remote_sub postgres",
      "8999; 0 0 SECURITY LABEL - SUBSCRIPTION remote_sub postgres",
      "8999; 0 0 ACL - SUBSCRIPTION remote_sub postgres",
      "9000; 3466 99999 EVENT TRIGGER - pgrst_watch supabase_admin",
      "9001; 0 0 COMMENT - EVENT TRIGGER pgrst_watch supabase_admin",
      "9002; 0 0 SECURITY LABEL - EVENT TRIGGER pgrst_watch supabase_admin",
      "9003; 0 0 ACL - EVENT TRIGGER pgrst_watch supabase_admin",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
      "9200; 0 16500 TABLE DATA public settings postgres",
    ].join(NL);
    expect(filterRestoreToc(sampleToc)).toEqual([
      "7; 2615 16386 SCHEMA - extensions supabase_auth_admin",
      "3478; 0 0 COMMENT - SCHEMA extensions supabase_auth_admin",
      "3479; 0 0 ACL - SCHEMA extensions supabase_auth_admin",
      "8; 2615 16387 SCHEMA - extensions audit postgres",
      "9; 2615 16388 SCHEMA - auth audit postgres",
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "3; 3079 16385 EXTENSION - pg_trgm_extra ",
      "8969; 0 0 COMMENT - EXTENSION pg_trgm_extra ",
      "4; 3079 16386 EXTENSION - pg_trgm extra ",
      "5; 3079 16387 EXTENSION - hstore ",
      "11; 2615 23657 SCHEMA - pg_trgm postgres",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
      "9200; 0 16500 TABLE DATA public settings postgres",
    ]);
    // K1: when pg_trgm is in a non-public schema, keep its schema and EXTENSION entries untouched.
    expect(filterRestoreToc(sampleToc, { excludeHostProvidedPgTrgm: false })).toEqual([
      "7; 2615 16386 SCHEMA - extensions supabase_auth_admin",
      "3478; 0 0 COMMENT - SCHEMA extensions supabase_auth_admin",
      "3479; 0 0 ACL - SCHEMA extensions supabase_auth_admin",
      "8; 2615 16387 SCHEMA - extensions audit postgres",
      "9; 2615 16388 SCHEMA - auth audit postgres",
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "2; 3079 16384 EXTENSION - pg_trgm ",
      "8967; 0 0 COMMENT - EXTENSION pg_trgm ",
      "8968; 0 0 SECURITY LABEL - EXTENSION pg_trgm ",
      "3; 3079 16385 EXTENSION - pg_trgm_extra ",
      "8969; 0 0 COMMENT - EXTENSION pg_trgm_extra ",
      "4; 3079 16386 EXTENSION - pg_trgm extra ",
      "5; 3079 16387 EXTENSION - hstore ",
      "11; 2615 23657 SCHEMA - pg_trgm postgres",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
      "9200; 0 16500 TABLE DATA public settings postgres",
    ]);

    expect(parseRestorePreflightFindings("")).toEqual([]);
    expect(
      parseRestorePreflightFindings([
        'role|"Weird|Mixed;Role"',
        "role|witness_unexpected_owner",
        "extra_membership|openlup_mcp_reader -> pg_monitor (admin=false, inherit=true, set=true)",
        "missing_membership|anon -> authenticator (admin=false, inherit=false, set=true)",
        "pg_trgm|schema=extensions, schema_owner=openlup_mcp_reader, ext_owner=ci_bootstrap",
        "pg_trgm|schema=public, schema_owner=pg_database_owner, ext_owner=supabase_auth_admin",
        "extension|name=hstore, schema=storage",
      ].join(NL)),
    ).toEqual([
      { kind: "role", detail: '"Weird|Mixed;Role"' },
      { kind: "role", detail: "witness_unexpected_owner" },
      { kind: "extra_membership", detail: "openlup_mcp_reader -> pg_monitor (admin=false, inherit=true, set=true)" },
      { kind: "missing_membership", detail: "anon -> authenticator (admin=false, inherit=false, set=true)" },
      { kind: "pg_trgm", detail: "schema=extensions, schema_owner=openlup_mcp_reader, ext_owner=ci_bootstrap" },
      { kind: "pg_trgm", detail: "schema=public, schema_owner=pg_database_owner, ext_owner=supabase_auth_admin" },
      { kind: "extension", detail: "name=hstore, schema=storage" },
    ]);

    // L2: dump args and preflight psql variable both derive from RESTORE_EXCLUDED_SCHEMAS (including storage).
    const dumpArgs = buildRestoreDumpArgs("postgres");
    expect(dumpArgs.slice(0, 2)).toEqual(["pg_dump", "-Fc"]);
    expect(dumpArgs.filter((a) => a.startsWith("--exclude-schema="))).toEqual(
      RESTORE_EXCLUDED_SCHEMAS.map((s) => `--exclude-schema=${s}`),
    );
    expect(dumpArgs).toContain("--exclude-schema=storage");
    const psqlWithVars = buildPsqlArgs({
      container: "c1",
      user: "ci_bootstrap",
      variables: { excluded_schemas: RESTORE_EXCLUDED_SCHEMAS.join(" ") },
    });
    expect(psqlWithVars).toContain(`excluded_schemas=${RESTORE_EXCLUDED_SCHEMAS.join(" ")}`);
    expect(runnerSource.match(/"pg_dump"/gu)?.length ?? 0).toBe(1);
    const preflightFn = runnerSource.slice(
      runnerSource.indexOf("function preflightRestoreManagedShape"),
      runnerSource.indexOf("function withTempRestoreGrants"),
    );
    expect(preflightFn).toContain("RESTORE_EXCLUDED_SCHEMAS");

    expect(TEMP_RESTORE_GRANT_SQL).toBe([
      "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;",
      "GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer;",
      "",
    ].join(NL));
    expect(TEMP_RESTORE_REVOKE_SQL).toBe([
      "REVOKE CREATE ON SCHEMA public FROM openlup_channel_purchase_writer;",
      "REVOKE openlup_channel_purchase_writer FROM postgres GRANTED BY postgres;",
      "",
    ].join(NL));
  });

  it("refuses invalid CLI args and --database-url before resolving or pulling any image (J4)", async () => {
    const resolved: string[] = [];
    const pulled: string[] = [];
    const failDeps = {
      readCiImage: (name: string) => {
        resolved.push(name);
        throw new Error(`unexpected readCiImage(${name})`);
      },
      pullWithRetry: async () => {
        pulled.push("pulled");
        throw new Error("unexpected pullWithRetry");
      },
    };
    await expect(main(["--unknown"], failDeps)).rejects.toThrow(/unknown option --unknown/u);
    await expect(main(["--database-url", "not-a-url"], failDeps)).rejects.toThrow(/database_url_invalid/u);
    expect(resolved).toEqual([]);
    expect(pulled).toEqual([]);

    // Structural check: supplied mode resolves Auth and PostgREST only after emptiness and cluster-role checks.
    const suppliedFn = runnerSource.slice(
      runnerSource.indexOf("async function runSuppliedDatabaseMode"),
      runnerSource.indexOf("export async function main"),
    );
    const emptinessIdx = suppliedFn.indexOf("EMPTY_DATABASE_CHECK_SQL");
    const clusterRolesIdx = suppliedFn.indexOf("EXISTING_BOOTSTRAP_ROLES_CHECK_SQL");
    const authResolveIdx = suppliedFn.indexOf('readCiImage("managed-services-auth")');
    const postgrestResolveIdx = suppliedFn.indexOf('readCiImage("managed-services-postgrest")');
    expect(emptinessIdx).toBeGreaterThan(0);
    expect(clusterRolesIdx).toBeGreaterThan(emptinessIdx);
    expect(authResolveIdx).toBeGreaterThan(clusterRolesIdx);
    expect(postgrestResolveIdx).toBeGreaterThan(clusterRolesIdx);
  });
});
