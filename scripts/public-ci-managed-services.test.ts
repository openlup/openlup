import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADMIN_ROLE_ATTRIBUTES_CHECK_SQL,
  ALLOWED_DATABASE_URL_PARAMS,
  ALLOWED_SSLMODES,
  BOOTSTRAP_MANAGED_ROLES,
  DATABASE_URL_PARAM_TO_PG_ENV,
  EMPTY_DATABASE_CATALOGUES,
  EMPTY_DATABASE_CHECK_SQL,
  EXISTING_MANAGED_ROLES_CHECK_SQL,
  GUARDED_FIX_CALL_BLOCK,
  GUIDE_PAGE_RELATIVE_PATH,
  MANAGED_CLUSTER_ROLES,
  SQL_BLOCK_NAMES,
  assertAuthGrantResponse,
  assertSuppliedAdminRole,
  buildPostgresUri,
  buildPsqlArgs,
  extractBootstrapRoles,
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
    expect(parseCliArgs([])).toEqual({ databaseUrl: null });
    expect(parseCliArgs(["--database-url", "postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(parseCliArgs(["--database-url=postgresql://postgres:pw@127.0.0.1:5432/postgres"])).toEqual({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(() => parseCliArgs(["--database-url"])).toThrow("missing value for --database-url");
    expect(() => parseCliArgs(["--database-url="])).toThrow("missing value for --database-url");
    expect(() => parseCliArgs(["--database-url", "a", "--database-url=b"])).toThrow("duplicate --database-url option");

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

    // SM5: conninfo-like or URI-like database names must stay literal via PGDATABASE, never bare -d.
    for (const trickyDb of ["dbname=other host=evil.example", "postgresql://evil.example/other", "supplied_eq=literal"]) {
      const trickyArgs = buildPsqlArgs({
        container: "c1",
        host: "127.0.0.1",
        database: trickyDb,
        user: "postgres",
      });
      expect(trickyArgs).toContain(`PGDATABASE=${trickyDb}`);
      expect(trickyArgs).not.toContain("-d");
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
    await expect(main(["--unknown"], failDeps)).rejects.toThrow("cli_invalid: unknown CLI option");
    await expect(main(["--database-url", "not-a-url"], failDeps)).rejects.toThrow("database_url_invalid: invalid PostgreSQL URL");
    expect(resolved).toEqual([]);
    expect(pulled).toEqual([]);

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
});
