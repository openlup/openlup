import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EMPTY_DATABASE_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUIDE_PAGE_RELATIVE_PATH,
  RESTORE_OWNER_QUERY_BLOCK,
  SQL_BLOCK_NAMES,
  buildNonSuperuserCreateRoleSql,
  extractRoleSafetyBlock,
  extractSqlBlocks,
  filterRestoreToc,
  parseCliArgs,
  parseDatabaseUrl,
  readGuideSqlBlocks,
  readManagedMigrationChain,
  redactSensitiveText,
} from "./public-ci-managed-services.mjs";

const NL = String.fromCharCode(10);
const FENCE = "```";
const runnerSource = readFileSync("scripts/public-ci-managed-services.mjs", "utf8");
const guideMarkdown = readFileSync(GUIDE_PAGE_RELATIVE_PATH, "utf8");

describe("public-ci-managed-services SQL block extraction and contracts", () => {
  it("extracts every named SQL block from the reader guide byte-for-byte", () => {
    const allBlockNames = [...SQL_BLOCK_NAMES, GUARDED_FIX_CALL_BLOCK, RESTORE_OWNER_QUERY_BLOCK];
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
  it("documents Restore a managed dump with owner query, non-superuser order, and --enable-row-security", () => {
    const blocks = readGuideSqlBlocks();
    const ownerQuery = blocks[RESTORE_OWNER_QUERY_BLOCK];
    expect(ownerQuery).toContain("pg_catalog.pg_namespace");
    expect(ownerQuery).toContain("pg_catalog.pg_class");
    expect(ownerQuery).toContain("pg_catalog.pg_proc");
    expect(ownerQuery).toContain("pg_catalog.pg_type");
    expect(ownerQuery).toContain("dep.deptype = 'e'");
    expect(ownerQuery).toContain("r.rolsuper");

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
    expect(restoreSection).toContain("SET TRUE, INHERIT FALSE");
    expect(restoreSection).toContain("auth-host-grants");
    expect(restoreSection).toContain("openlup_admin.bypass_role");
    expect(restoreSection).toContain("--enable-row-security");
  });

  it("documents every required item in Parity checklist and First target: Cloud SQL and Cloud Storage with no support claim", () => {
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
    expect(cloudSqlSection).toContain("Bucket CORS");
  });

  it("parses --database-url arguments strictly and refuses malformed or unknown flags", () => {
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
    expect(() => parseCliArgs(["--unknown"])).toThrow(/unknown argument/u);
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
  });

  it("checks pg_class kinds r, p, v, m, S outside pg_catalog, information_schema, and pg_toast", () => {
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_catalog.pg_class");
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("c.relkind IN ('r', 'p', 'v', 'm', 'S')");
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')");
  });

  it("extracts lines 18-31 role-safety block from the committed channel_purchased_source migration", () => {
    const migrations = readManagedMigrationChain();
    const roleSafetySql = extractRoleSafetyBlock(migrations);
    expect(roleSafetySql).toContain("openlup_channel_purchase_writer");
    expect(roleSafetySql).toContain("channel_purchase_writer_role_unsafe");
    expect(roleSafetySql).toContain("m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option");
  });

  it("refuses privileged owner roles and filters restore TOC entries cleanly", () => {
    expect(
      buildNonSuperuserCreateRoleSql({
        rolname: "openlup_channel_purchase_writer",
        rolcanlogin: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolsuper: false,
        rolreplication: false,
        rolbypassrls: false,
      }),
    ).toBe("CREATE ROLE openlup_channel_purchase_writer NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;");

    expect(() =>
      buildNonSuperuserCreateRoleSql({
        rolname: "bad_super",
        rolcanlogin: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolsuper: true,
        rolreplication: false,
        rolbypassrls: false,
      }),
    ).toThrow(/refused privileged owner role/u);

    expect(() =>
      buildNonSuperuserCreateRoleSql({
        rolname: "bad;drop",
        rolcanlogin: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolsuper: false,
        rolreplication: false,
        rolbypassrls: false,
      }),
    ).toThrow(/refused unsafe owner role identifier/u);

    const sampleToc = [
      "6; 2615 16486 SCHEMA - auth supabase_auth_admin",
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "2; 3079 16384 EXTENSION - pg_trgm ",
      "8967; 0 0 COMMENT - EXTENSION pg_trgm ",
      "9000; 3466 99999 EVENT TRIGGER - pgrst_watch supabase_admin",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
    ].join(NL);
    const { mainLines, guardedAclByRole } = filterRestoreToc(sampleToc);
    expect(mainLines).toEqual([
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
    ]);
    expect(guardedAclByRole.get("openlup_channel_purchase_writer")).toEqual([
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
    ]);
  });
});
