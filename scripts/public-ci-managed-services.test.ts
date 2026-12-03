import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BOOTSTRAP_MANAGED_ROLES,
  CATALOGUE_SNAPSHOT_SQL,
  EMPTY_DATABASE_CHECK_SQL,
  EXISTING_BOOTSTRAP_ROLES_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUIDE_PAGE_RELATIVE_PATH,
  RESTORE_OWNER_QUERY_BLOCK,
  SQL_BLOCK_NAMES,
  assertEqualSnapshots,
  buildNonSuperuserCreateRoleSql,
  buildPostgresUri,
  buildPsqlArgs,
  buildTempRestoreGrantSql,
  buildTempRestoreRevokeSql,
  extractRoleSafetyBlock,
  extractSqlBlocks,
  filterRestoreToc,
  findMissingRestoreRoles,
  isLoopbackHost,
  parseCliArgs,
  parseDatabaseUrl,
  parseReferencedRoleRows,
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
  it("deduplicates Auth migrate, migration replay, and witness seed fixture (S1)", () => {
    expect(runnerSource.match(/"auth",\s*"migrate"/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/for \(const migration of migrations\)/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'ops1@example\.test'/gu)?.length ?? 0).toBe(2); // 1 in seedWitnessRows, 1 in evalAdminEmailPolicy
    expect(runnerSource.match(/'ops2@example\.test'/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'svc-witness-1@example\.test'/gu)?.length ?? 0).toBe(1);
  });

  it("documents Restore a managed dump with single-pass restore (G1), full preflight query (G2), source-ACL-preserving EXIT revoke (G3), pg_trgm in source schema (G5), Option A INHERIT TRUE grant (G7), and no --enable-row-security full-backup claim (S2)", () => {
    const blocks = readGuideSqlBlocks();
    const ownerQuery = blocks[RESTORE_OWNER_QUERY_BLOCK];
    expect(ownerQuery).toContain("pg_catalog.pg_namespace");
    expect(ownerQuery).toContain("pg_catalog.pg_class");
    expect(ownerQuery).toContain("pg_catalog.pg_proc");
    expect(ownerQuery).toContain("pg_catalog.pg_type");
    expect(ownerQuery).toContain("dt.typacl");
    expect(ownerQuery).toContain("pg_catalog.pg_default_acl");
    expect(ownerQuery).toContain("pg_catalog.aclexplode");
    expect(ownerQuery).toContain("a.attacl");
    expect(ownerQuery).toContain("pg_catalog.pg_policy");
    expect(ownerQuery).toContain("pg_catalog.pg_auth_members");
    expect(ownerQuery).toContain("LEFT JOIN dumped_schemas");
    expect(ownerQuery).toContain("defaclnamespace = 0");
    expect(ownerQuery).toContain("dep.deptype = 'e'");
    expect(ownerQuery).toContain("left(r.rolname, 3) <> 'pg_'");
    expect(ownerQuery).not.toContain("NOT LIKE 'pg_%'");
    expect(ownerQuery).toContain("r.rolsuper");
    for (const role of ["postgres", ...BOOTSTRAP_MANAGED_ROLES]) {
      expect(ownerQuery).toContain(`'${role}'`);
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

    // G1: single restore pass — no per-owner passes or TOC splitting by owner in guide or runner.
    expect(restoreSection).not.toContain("owner-pass-");
    expect(restoreSection).not.toContain("--role=");
    expect(runnerSource).not.toContain("owner-pass-");
    expect(runnerSource).not.toContain("--role=");

    // G7: Option A temporary INHERIT TRUE grant during pg_restore, revoked in EXIT/finally, before serving traffic.
    expect(restoreSection).toContain("WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres");
    expect(restoreSection).toMatch(/PostgreSQL 17 applies `GRANT`\/`REVOKE` and `COPY` through inherited\s+privileges/u);
    expect(restoreSection).toMatch(/before the\s+target serves traffic/u);
    expect(restoreSection).toContain("'SET'");
    expect(restoreSection).toContain("'USAGE'");

    // G5: never tell readers to omit pg_trgm; create pg_trgm in the same schema the source uses before pg_restore.
    expect(restoreSection).not.toContain("EXTENSION - pg_trgm");
    expect(restoreSection).not.toContain("COMMENT - EXTENSION pg_trgm");
    expect(restoreSection).toMatch(/same schema the source uses/u);
    expect(restoreSection).toMatch(/schema-qualified/u);
    expect(restoreSection).toMatch(/never omit\s+`pg_trgm`/u);
    expect(restoreSection).toContain("ALTER EXTENSION");

    // G3/S8: procedure whose EXIT trap always revokes temporary grants on success and failure while preserving source-ACL CREATE.
    expect(restoreSection).toContain("trap revoke_temp_grants EXIT");
    expect(restoreSection).toMatch(/always revokes.*including on\s+failure/su);
    expect(restoreSection).toContain("has_source_public_create");
    expect(restoreSection).toMatch(/never removes a schema `CREATE` privilege that the archive's own\s+ACL grants/u);
    expect(restoreSection).toContain("pg_has_role");
    expect(restoreSection).toContain("has_schema_privilege");

    // S2: no --enable-row-security full-backup claim in guide or runner; replacement sentence present.
    expect(guideMarkdown).not.toContain("--enable-row-security");
    expect(runnerSource).not.toContain("--enable-row-security");
    expect(restoreSection).toMatch(
      /A later logical dump by the administrator reads only rows its bypass policies\s+cover \(`public` and `auth`\); take full backups with the provider's physical\s+backups or as a role that bypasses row security\./u,
    );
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
  });

  it("checks pg_class kinds r, p, v, m, S, f and checks all six bootstrap roles for supplied-mode isolation (S3)", () => {
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("pg_catalog.pg_class");
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')");
    expect(EMPTY_DATABASE_CHECK_SQL).toContain("n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')");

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

  it("includes RLS/FORCE-RLS flags, global default ACLs, type ACLs (typacl), and literal pg_ prefix filter in the parity snapshot (G4/S9)", () => {
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("c.relrowsecurity, c.relforcerowsecurity");
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace");
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("d.defaclnamespace = 0");
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("SELECT 'ACL_TYPE';");
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("COALESCE(t.typacl, acldefault('T', t.typowner))");
    expect(CATALOGUE_SNAPSHOT_SQL).toContain("left(r.rolname, 3) <> 'pg_' AND left(m.rolname, 3) <> 'pg_'");
    expect(CATALOGUE_SNAPSHOT_SQL).not.toContain("NOT LIKE 'pg_%'");

    const base = [
      "OWNERS_REL",
      "public|r|notification_recipients|postgres|t|t",
      "ACL_TYPE",
      "public|notification_recipients|c|=U/postgres,postgres=U/postgres",
      "ACL_DEFAULT",
      "<global>|postgres|r|openlup_mcp_reader=r/postgres",
    ].join(NL);
    const diffForceRls = base.replace("|t|t", "|t|f");
    const diffTypeAcl = base.replace("=U/postgres,postgres=U/postgres", "=U/postgres,openlup_mcp_reader=U/postgres,postgres=U/postgres");
    const diffGlobalDefaultAcl = base.replace("<global>|postgres|r|openlup_mcp_reader=r/postgres", "");

    expect(() => assertEqualSnapshots(base, diffForceRls, "force-rls")).toThrow(/force-rls mismatch/u);
    expect(() => assertEqualSnapshots(base, diffTypeAcl, "type-acl")).toThrow(/type-acl mismatch/u);
    expect(() => assertEqualSnapshots(base, diffGlobalDefaultAcl, "global-default-acl")).toThrow(/global-default-acl mismatch/u);
  });

  it("extracts lines 18-31 role-safety block from the committed channel_purchased_source migration", () => {
    const migrations = readManagedMigrationChain();
    const roleSafetySql = extractRoleSafetyBlock(migrations);
    expect(roleSafetySql).toContain("openlup_channel_purchase_writer");
    expect(roleSafetySql).toContain("channel_purchase_writer_role_unsafe");
    expect(roleSafetySql).toContain("m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option");
  });

  it("refuses privileged owner roles, filters restore TOC only for excluded items (G1), detects missing roles (G2), and builds Option A source-ACL-preserving temp grants (G3/G7)", () => {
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

    // G1: single-pass TOC filtering excludes only SCHEMA - auth, publications, subscriptions, event triggers, and target-provided pg_trgm entries.
    const sampleToc = [
      "6; 2615 16486 SCHEMA - auth supabase_auth_admin",
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "2; 3079 16384 EXTENSION - pg_trgm ",
      "8967; 0 0 COMMENT - EXTENSION pg_trgm ",
      "8998; 6104 99997 PUBLICATION - supabase_realtime postgres",
      "8999; 6100 99998 SUBSCRIPTION - remote_sub postgres",
      "9000; 3466 99999 EVENT TRIGGER - pgrst_watch supabase_admin",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
      "9200; 0 16500 TABLE DATA public settings postgres",
    ].join(NL);
    expect(filterRestoreToc(sampleToc)).toEqual([
      "10; 2615 23656 SCHEMA - supabase_migrations postgres",
      "8964; 0 0 ACL - SCHEMA auth supabase_auth_admin",
      "9100; 0 0 ACL - FUNCTION channel_ingest_capture_read(uuid, text, uuid) openlup_channel_purchase_writer",
      "9200; 0 16500 TABLE DATA public settings postgres",
    ]);

    // G2: preflight role row parsing and missing-role detection.
    const parsedRoles = parseReferencedRoleRows([
      "openlup_channel_purchase_writer|f|f|f|f|f|f|f",
      "witness_unexpected_owner|f|f|f|f|f|f|f",
      "witness_policy_only|f|f|f|f|f|f|f",
      "witness_grantee_only|f|f|f|f|f|f|f",
    ].join(NL));
    expect(
      findMissingRestoreRoles(parsedRoles, ["postgres", "openlup_channel_purchase_writer"]).map((role) => role.rolname),
    ).toEqual(["witness_unexpected_owner", "witness_policy_only", "witness_grantee_only"]);

    // G3/G7: Option A grant SQL uses SET TRUE, INHERIT TRUE; revoke SQL preserves source-ACL schema CREATE.
    expect(buildTempRestoreGrantSql(["openlup_channel_purchase_writer"])).toBe(
      [
        "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;",
        "GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer;",
      ].join(NL),
    );
    expect(buildTempRestoreRevokeSql(["openlup_channel_purchase_writer"], new Set())).toBe(
      [
        "REVOKE CREATE ON SCHEMA public FROM openlup_channel_purchase_writer;",
        "REVOKE openlup_channel_purchase_writer FROM postgres GRANTED BY postgres;",
      ].join(NL),
    );
    expect(
      buildTempRestoreRevokeSql(["openlup_channel_purchase_writer"], new Set(["public.openlup_channel_purchase_writer"])),
    ).toBe("REVOKE openlup_channel_purchase_writer FROM postgres GRANTED BY postgres;");
  });
});
