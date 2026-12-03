import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BASE_SELECTED_SCHEMAS, DEFAULT_GUARDED_WRITER_ROLE, EMPTY_DATABASE_CATALOGUES, EMPTY_DATABASE_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK, GUIDE_PAGE_RELATIVE_PATH, SQL_BLOCK_NAMES, assertMatchingDataDigests,
  assertMatchingDatabaseProperties, buildAuthHostGrantAllowlistStatements, buildClosedGlobalsAllowlist,
  buildClosedSchemaAllowlist, buildManagedRoleSet, buildOpenlupAdminAllowlistStatements, buildSelectionFlags,
  diffNormalizedStatements, extractRoleSafetyBlock, extractSqlBlocks, filterRestoreToc, normalizeGlobalsDump,
  normalizeSchemaDump, parseCliArgs, readGuideSqlBlocks, readManagedMigrationChain, splitSqlStatements,
} from "./public-ci-managed-services.mjs";

const NL = String.fromCharCode(10);
const FENCE = "```";
const runnerSource = readFileSync("scripts/public-ci-managed-services.mjs", "utf8");
const guideMarkdown = readFileSync(GUIDE_PAGE_RELATIVE_PATH, "utf8");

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
  });
});

describe("public-ci-managed-services dump-diff parity engine", () => {
  it("parses CLI role flags, builds shared selection flags, and defines J1 emptiness SQL", () => {
    expect(parseCliArgs([])).toEqual({ adopterRoles: [], guardedWriterRole: DEFAULT_GUARDED_WRITER_ROLE });
    expect(parseCliArgs(["--adopter-roles", "app_owner,app_ro", "--guarded-writer-role=custom_writer"])).toEqual({ adopterRoles: ["app_owner", "app_ro"], guardedWriterRole: "custom_writer" });
    expect(() => parseCliArgs(["--adopter-roles", "bad;role"])).toThrow(/invalid role name/u);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/unknown argument/u);
    expect(buildManagedRoleSet({ guardedWriterRole: "custom_writer", adopterRoles: ["app_owner"] })).toContain("custom_writer");
    expect(buildSelectionFlags({ schemas: [...BASE_SELECTED_SCHEMAS, "extensions"], includePgTrgm: true })).toEqual([
      "--schema=public", "--schema=private", "--schema=auth", "--schema=supabase_migrations", "--schema=openlup_admin", "--schema=extensions", "--extension=pg_trgm",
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

  it("normalizes schema dumps deterministically (DB token scope, COMMENT ON, CHECK AND, metadata sorting)", () => {
    const dumpA = [
      "-- Dumped by pg_dump version 17.5", "\\restrict tokA",
      "CREATE DATABASE src_db WITH TEMPLATE = template0 ENCODING = 'UTF8';", "\\connect src_db",
      "CREATE TABLE public.a (id int, CONSTRAINT c CHECK ((((id >= 0) AND (id <= 9)) AND (id <> 5))));",
      "CREATE TABLE public.b (id int);", "COMMENT ON TABLE public.a IS 'mentions src_db literally';",
      "CREATE POLICY p_z ON public.a TO anon USING (true);", "CREATE POLICY p_a ON public.a TO authenticated USING (true);",
      "GRANT SELECT ON TABLE public.a TO authenticated;", "GRANT SELECT ON TABLE public.a TO anon;",
      "GRANT CONNECT ON DATABASE src_db TO anon;", "\\unrestrict tokA",
    ].join(NL);
    const dumpB = [
      "-- Dumped by pg_dump version 17.6", "\\restrict tokB",
      "CREATE DATABASE dst_db WITH TEMPLATE = template0 ENCODING = 'UTF8';", "\\connect dst_db",
      "CREATE TABLE public.a (id int, CONSTRAINT c CHECK (((id >= 0) AND (id <= 9) AND (id <> 5))));",
      "CREATE TABLE public.b (id int);", "COMMENT ON TABLE public.a IS 'mentions src_db literally';",
      "CREATE POLICY p_a ON public.a TO authenticated USING (true);", "CREATE POLICY p_z ON public.a TO anon USING (true);",
      "GRANT CONNECT ON DATABASE dst_db TO anon;", "GRANT SELECT ON TABLE public.a TO anon;",
      "GRANT SELECT ON TABLE public.a TO authenticated;", "\\unrestrict tokB",
    ].join(NL);
    const normA = normalizeSchemaDump(dumpA, { databaseName: "src_db" });
    expect(normA).toEqual(normalizeSchemaDump(dumpB, { databaseName: "dst_db" }));
    expect(normA).toContain("COMMENT ON TABLE public.a IS 'mentions src_db literally';");
    expect(normA).toContain("GRANT CONNECT ON DATABASE __DB__ TO anon;");
  });

  it("normalizes globals dumps by role set and canonicalizes ALTER ROLE WITH option order", () => {
    const norm = normalizeGlobalsDump([
      "\\restrict x", "CREATE ROLE ci_bootstrap;", "ALTER ROLE ci_bootstrap WITH SUPERUSER LOGIN;",
      "CREATE ROLE adopter_a;", "ALTER ROLE adopter_a WITH NOLOGIN CONNECTION LIMIT 5 NOINHERIT VALID UNTIL '2099-01-01';",
      "ALTER ROLE adopter_a SET statement_timeout TO '12s';", "GRANT adopter_a TO postgres GRANTED BY ci_bootstrap;", "\\unrestrict x",
    ].join(NL), buildManagedRoleSet({ adopterRoles: ["adopter_a"] }));
    expect(norm).not.toContain("CREATE ROLE ci_bootstrap;");
    expect(norm).toContain("ALTER ROLE adopter_a WITH CONNECTION LIMIT 5 NOINHERIT NOLOGIN VALID UNTIL '2099-01-01';");
    expect(norm).toContain("ALTER ROLE adopter_a SET statement_timeout TO '12s';");
  });

  it("enforces closed directional allowlists for schema and globals", () => {
    const allow = buildClosedSchemaAllowlist({
      bypassRoles: ["postgres", "service_role"],
      rowSecuredTables: [{ schema: "public", table: "clients" }],
      openlupAdminStatements: buildOpenlupAdminAllowlistStatements(readGuideSqlBlocks()["bypass-policies"]),
      authHostGrantStatements: buildAuthHostGrantAllowlistStatements(),
    });
    const src = ["CREATE TABLE public.clients (id uuid);"];
    const dst = [
      "CREATE TABLE public.clients (id uuid);",
      "CREATE POLICY openlup_bypass_postgres ON public.clients TO postgres USING (true) WITH CHECK (true);",
      "CREATE POLICY openlup_bypass_service_role ON public.clients TO service_role USING (true) WITH CHECK (true);",
    ];
    expect(() => diffNormalizedStatements(src, dst, allow, "ok")).not.toThrow();
    expect(() => diffNormalizedStatements(dst, src, allow, "flip")).toThrow(/parity_diff_failed/u);
    expect(() => diffNormalizedStatements(src, [...dst, "CREATE POLICY openlup_bypass_rogue ON public.clients TO anon USING (true);"], allow, "rogue")).toThrow(/openlup_bypass_rogue/u);
    expect(() => diffNormalizedStatements(src, [...dst, "GRANT CREATE ON DATABASE __DB__ TO anon;"], allow, "dbacl")).toThrow(/ON DATABASE __DB__/u);
    expect(() => diffNormalizedStatements(src, dst.slice(0, 2), allow, "missing")).toThrow(/missing expected target statement/u);

    const srcG = ["ALTER ROLE authenticated SET statement_timeout TO '8s';", "ALTER ROLE postgres WITH BYPASSRLS CREATEDB CREATEROLE INHERIT LOGIN NOSUPERUSER REPLICATION;", "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY src_boot;"];
    const dstG = ["ALTER ROLE authenticated SET statement_timeout TO '8s';", "ALTER ROLE postgres WITH CREATEDB CREATEROLE INHERIT LOGIN NOBYPASSRLS NOREPLICATION NOSUPERUSER;", "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY dst_boot;"];
    const gAllow = buildClosedGlobalsAllowlist({ sourceGlobals: srcG, sourceGrantor: "src_boot", targetGrantor: "dst_boot" });
    expect(() => diffNormalizedStatements(srcG, dstG, gAllow, "g-ok")).not.toThrow();
    expect(() => diffNormalizedStatements(srcG, ["ALTER ROLE authenticated SET statement_timeout TO '9s';", ...dstG.slice(1)], gAllow, "g-set")).toThrow(/9s/u);
  });

  it("compares pg_database properties, data digests, TOC roles, and extracts the committed role-safety block", () => {
    const props = { encoding: "UTF8", datlocprovider: "i", datcollate: "en_US.utf8", datctype: "en_US.utf8", datlocale: "en-US", daticurules: "", datcollversion: "153.120" };
    expect(() => assertMatchingDatabaseProperties(props, { ...props })).not.toThrow();
    expect(() => assertMatchingDatabaseProperties(props, { ...props, datcollversion: "153.121" })).toThrow(/datcollversion/u);
    expect(() => assertMatchingDatabaseProperties(props, { ...props, daticurules: "&a < b" })).toThrow(/daticurules/u);
    expect(() => assertMatchingDataDigests(new Map([["public.t", { relkind: "r", populated: true, rowCount: "2", contentHash: "a" }]]), new Map([["public.t", { relkind: "r", populated: true, rowCount: "3", contentHash: "b" }]]), "rows")).toThrow(/data_parity_mismatch/u);
    const toc = ["; hdr", "1; 1 1 SCHEMA - auth supabase_auth_admin", "2; 2 2 SCHEMA - public pg_database_owner", "3; 3 3 EXTENSION - pg_trgm ", "4; 4 4 TABLE public clients postgres", "5; 5 5 TABLE public rogue_tbl unlisted_role"].join(NL);
    expect(() => filterRestoreToc(toc, { allowedRoles: buildManagedRoleSet(), excludeHostProvidedPgTrgm: true })).toThrow(/restore_archive_unlisted_roles: unlisted_role/u);
    expect(filterRestoreToc(toc.split(NL).slice(0, 5).join(NL), { allowedRoles: buildManagedRoleSet(), excludeHostProvidedPgTrgm: true })).toEqual(["4; 4 4 TABLE public clients postgres"]);
    const safety = extractRoleSafetyBlock(readManagedMigrationChain(), "custom_writer");
    expect(safety).toContain("custom_writer");
    expect(safety).toContain("channel_purchase_writer_role_unsafe");
  });
});
