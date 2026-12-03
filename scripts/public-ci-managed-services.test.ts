import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_DATABASE_URL_PARAMS,
  BOOTSTRAP_MANAGED_ROLES,
  DATABASE_URL_PARAM_TO_PG_ENV,
  EMPTY_DATABASE_CATALOGUES,
  EMPTY_DATABASE_CHECK_SQL,
  EXISTING_BOOTSTRAP_ROLES_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUIDE_PAGE_RELATIVE_PATH,
  SQL_BLOCK_NAMES,
  buildPostgresUri,
  buildPsqlArgs,
  extractSqlBlocks,
  isLoopbackHost,
  main,
  parseCliArgs,
  parseDatabaseUrl,
  readGuideSqlBlocks,
  redactSensitiveText,
} from "./public-ci-managed-services.mjs";

const NL = String.fromCharCode(10);
const FENCE = "```";
const runnerSource = readFileSync("scripts/public-ci-managed-services.mjs", "utf8");
const guideMarkdown = readFileSync(GUIDE_PAGE_RELATIVE_PATH, "utf8");
const ciChecksMarkdown = readFileSync("docs/platform/contributing/ci-checks.md", "utf8");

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
  it("deduplicates Auth migrate, migration replay, and witness seed fixture (S1) and omits the restore leg", () => {
    expect(runnerSource.match(/"auth",\s*"migrate"/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/for \(const migration of migrations\)/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'ops1@example\.test'/gu)?.length ?? 0).toBe(2); // 1 in seedWitnessRows, 1 in evalAdminEmailPolicy
    expect(runnerSource.match(/'ops2@example\.test'/gu)?.length ?? 0).toBe(1);
    expect(runnerSource.match(/'svc-witness-1@example\.test'/gu)?.length ?? 0).toBe(1);
    expect(runnerSource).not.toContain("pg_dump");
    expect(runnerSource).not.toContain("pg_restore");
    expect(runnerSource).not.toContain("runRestoreLeg");
  });

  it("replaces Restore a managed dump with the two-sentence pointer and documents blob-s3-versity and --database-url in ci-checks.md", () => {
    const restoreStart = guideMarkdown.indexOf("## Restore a managed dump");
    const parityStart = guideMarkdown.indexOf("## Parity checklist");
    expect(restoreStart).toBeGreaterThan(0);
    expect(parityStart).toBeGreaterThan(restoreStart);

    const restoreSection = guideMarkdown.slice(restoreStart, parityStart).trim();
    const restoreBody = restoreSection.replace(/^## Restore a managed dump\s+/u, "").replace(/\s+/gu, " ");
    expect(restoreBody).toBe(
      "Restoring a managed dump onto a target with a restricted administrator is covered by a later recipe. Until then, compare source and target with the [parity checklist](#parity-checklist) before resuming writes.",
    );
    expect(guideMarkdown).not.toContain("pg_dump");
    expect(guideMarkdown).not.toContain("pg_restore");

    expect(ciChecksMarkdown).toContain("blob-s3-versity");
    expect(ciChecksMarkdown).toContain("--database-url");
    expect(ciChecksMarkdown).not.toContain("restore leg");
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
      searchParams: remoteV6.searchParams,
      user: remoteV6.user,
      password: remoteV6.password,
    });
    const hostFlagIdx = psqlArgs.indexOf("-h");
    expect(hostFlagIdx).toBeGreaterThan(-1);
    expect(psqlArgs[hostFlagIdx + 1]).toBe("2001:db8::1");
    expect(psqlArgs).toContain("PGSSLMODE=require");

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

  it("forwards every allowed TLS and connection parameter to psql and to Auth/PostgREST URIs (R11B-3)", () => {
    const sampleValues: Record<string, string> = {
      sslmode: "verify-full",
      sslnegotiation: "direct",
      sslcompression: "0",
      sslcert: "/etc/ssl/client.crt",
      sslkey: "/etc/ssl/client.key",
      sslcertmode: "require",
      sslrootcert: "/etc/ssl/certs/ca.pem",
      sslcrl: "/etc/ssl/certs/revoked.crl",
      sslcrldir: "/etc/ssl/crl.d",
      sslsni: "1",
      ssl_min_protocol_version: "TLSv1.3",
      ssl_max_protocol_version: "TLSv1.3",
      channel_binding: "require",
      connect_timeout: "15",
      application_name: "openlup_managed_services",
    };
    expect(Object.keys(sampleValues).sort()).toEqual([...ALLOWED_DATABASE_URL_PARAMS].sort());
    expect(Object.keys(DATABASE_URL_PARAM_TO_PG_ENV).sort()).toEqual([...ALLOWED_DATABASE_URL_PARAMS].sort());

    const query = new URLSearchParams(sampleValues).toString();
    const parsed = parseDatabaseUrl(`postgresql://postgres:s3cr3t@db.example.test:5432/appdb?${query}`);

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
    expect(envPairs.get("PGSSLROOTCERT")).toBe("/etc/ssl/certs/ca.pem");
    expect(envPairs.get("PGSSLCERT")).toBe("/etc/ssl/client.crt");
    expect(envPairs.get("PGSSLKEY")).toBe("/etc/ssl/client.key");
    expect(envPairs.get("PGSSLMODE")).toBe("verify-full");
    for (const [param, value] of Object.entries(sampleValues)) {
      const envVar = DATABASE_URL_PARAM_TO_PG_ENV[param as keyof typeof DATABASE_URL_PARAM_TO_PG_ENV];
      expect(envPairs.get(envVar), `missing ${envVar} for ${param}`).toBe(value);
    }

    const uriBase = { host: parsed.host, port: parsed.port, database: parsed.database, searchParams: parsed.searchParams };
    const authUri = new URL(buildPostgresUri({ ...uriBase, user: "supabase_auth_admin", password: "authpw", extraParams: { search_path: "auth" } }));
    const pgrstUri = new URL(buildPostgresUri({ ...uriBase, user: "authenticator", password: "restpw" }));

    expect(authUri.searchParams.get("search_path")).toBe("auth");
    expect(authUri.searchParams.get("sslrootcert")).toBe("/etc/ssl/certs/ca.pem");
    expect(pgrstUri.searchParams.get("sslrootcert")).toBe("/etc/ssl/certs/ca.pem");
    for (const [param, value] of Object.entries(sampleValues)) {
      expect(authUri.searchParams.get(param), `Auth URI missing ${param}`).toBe(value);
      expect(pgrstUri.searchParams.get(param), `PostgREST URI missing ${param}`).toBe(value);
    }

    // Fail closed if an unsupported parameter is passed directly to buildPsqlArgs.
    expect(() => buildPsqlArgs({
      container: "c-supplied",
      user: "postgres",
      searchParams: new URLSearchParams({ dbname: "other_db" }),
    })).toThrow(/database_url_invalid.*dbname/u);

    // Structural check: supplied mode passes parsed.searchParams to createDockerPsqlClient and buildPostgresUri.
    const suppliedFn = runnerSource.slice(
      runnerSource.indexOf("async function runSuppliedDatabaseMode"),
      runnerSource.indexOf("export async function main"),
    );
    expect(suppliedFn).toContain("createDockerPsqlClient({");
    expect(suppliedFn).toContain("searchParams: parsed.searchParams");
    expect(suppliedFn).not.toContain("sslmode: parsed.sslmode");
  });

  it("validates database URLs and redacts URLs and passwords from all output (P4)", () => {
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

  it("checks all 32 catalogues by FirstNormalObjectId (oid >= 16384) in EMPTY_DATABASE_CHECK_SQL (J1) and checks all six bootstrap roles for supplied-mode isolation (S3)", () => {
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
