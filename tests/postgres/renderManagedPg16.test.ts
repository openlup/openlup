import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  assertQualifiedAdminPostgresSelection,
  createPlatformPostgresMigrationRunner,
  qualifiedAdminPostgresCatalogPayload,
  qualifiedAdminPostgresStartupOptions,
  renderControlRoles,
  type PlatformMigrationManifest,
  type QualifiedAdminPostgresInstallation,
} from "@openlup/platform/migrations";
import { selectPlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import {
  closePostgres,
  dockerAvailable,
  postgresSetupTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
} from "../helpers/postgresContainer.js";

const MIGRATION_LOCK_NAME = "openlup:public-platform-migrations:v1";
const PASSWORD = randomBytes(24).toString("hex");

function baseRenderSelection(overrides: Record<string, unknown> = {}): QualifiedAdminPostgresInstallation {
  return {
    generation: "qualified-admin",
    roleMode: "installer-managed",
    target: "render",
    layout: "managed-pg16",
    bootstrapLogin: "render_bootstrap",
    migrationLogin: "openlup_install",
    runtimeLogin: "openlup_runtime",
    restoreLogin: "openlup_restore",
    trustedControlPlane: { roleNames: renderControlRoles },
    ...overrides,
  } as QualifiedAdminPostgresInstallation;
}

describe("Render Managed PostgreSQL 16 selection validation", () => {
  it("exports the frozen sorted stock Render control-plane role inventory", () => {
    expect(Object.isFrozen(renderControlRoles)).toBe(true);
    expect(renderControlRoles).toEqual([
      "datadog",
      "postgres",
      "primaryuser",
      "render_conn",
      "render_mgmt",
    ]);
  });

  it("accepts valid Render managed-pg16 selections with full or subset stock role declarations", () => {
    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection())).not.toThrow();
    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      trustedControlPlane: { roleNames: ["postgres", "datadog"] },
    }))).not.toThrow();
    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      roleMode: "operator-provisioned",
      operatorLogin: "openlup_operator",
    }))).not.toThrow();
  });

  it("refuses invalid target/layout pairings and invalid control-plane declarations", () => {
    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      layout: "serial-cluster",
    }))).toThrow("invalid_selection_keys");

    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      target: "rds",
      layout: "managed-pg16",
    }))).toThrow("invalid_selection_keys");

    const withoutLayout = { ...baseRenderSelection() } as Record<string, unknown>;
    delete withoutLayout.layout;
    expect(() => assertQualifiedAdminPostgresSelection(withoutLayout as QualifiedAdminPostgresInstallation))
      .toThrow("invalid_selection_keys");

    const withoutControlPlane = { ...baseRenderSelection() } as Record<string, unknown>;
    delete withoutControlPlane.trustedControlPlane;
    expect(() => assertQualifiedAdminPostgresSelection(withoutControlPlane as QualifiedAdminPostgresInstallation))
      .toThrow("invalid_control_plane_declaration");

    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      trustedControlPlane: { roleNames: [...renderControlRoles, "outside_role"] },
    }))).toThrow("invalid_control_plane_declaration");

    expect(() => assertQualifiedAdminPostgresSelection(baseRenderSelection({
      trustedControlPlane: { roleNames: ["datadog", "primaryuser"] },
    }))).toThrow("invalid_control_plane_declaration");
  });
});

describe("Render Managed PostgreSQL 16 qualified-admin admission (real PostgreSQL)", () => {
  it("applies all qualified-admin migrations with exact canonical inventory digest and stays fail-closed", async (ctx) => {
    if (!(await dockerAvailable())) {
      ctx.skip("Docker unavailable on this host");
      return;
    }

    const container = await runPostgresContainer({
      name: `render-managed-pg16-${process.pid}-${Date.now()}`,
      password: PASSWORD,
    });
    const pools: Pool[] = [];
    const openPool = (url: string): Pool => {
      const pool = new Pool({ connectionString: url });
      pools.push(pool);
      return pool;
    };
    const dbUrl = (user: string, database: string, options?: string): string => {
      const url = new URL(container.connectionString);
      url.username = user;
      url.password = PASSWORD;
      url.pathname = `/${database}`;
      if (options) url.searchParams.set("options", options);
      return url.toString();
    };

    try {
      expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);

      // 1. Provision the exact Render Managed PG16 cluster topology as superuser postgres.
      const rootCluster = openPool(container.connectionString);
      await rootCluster.query(`
        CREATE ROLE primaryuser NOLOGIN REPLICATION;
        CREATE ROLE datadog NOLOGIN;
        GRANT pg_monitor TO datadog;
        CREATE ROLE render_mgmt NOLOGIN;
        CREATE ROLE render_conn NOLOGIN;
        CREATE ROLE render_bootstrap LOGIN INHERIT NOSUPERUSER CREATEROLE CREATEDB
          NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}';
      `);
      await rootCluster.query("CREATE DATABASE render_default_db OWNER render_bootstrap");

      const rootDefaultDb = openPool(dbUrl("postgres", "render_default_db"));
      await rootDefaultDb.query(`
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO render_bootstrap;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON SEQUENCES TO render_bootstrap;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON FUNCTIONS TO render_bootstrap;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TYPES TO render_bootstrap;
      `);

      // 2. Drop superuser completely and provision installation principals strictly as non-superuser render_bootstrap.
      const bootstrap = openPool(dbUrl("render_bootstrap", "render_default_db"));
      expect((await bootstrap.query(
        "SELECT rolsuper, rolcreaterole, rolcreatedb, rolinherit, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'render_bootstrap'",
      )).rows).toEqual([{
        rolsuper: false,
        rolcreaterole: true,
        rolcreatedb: true,
        rolinherit: true,
        rolbypassrls: false,
      }]);
      expect((await bootstrap.query(
        "SELECT count(*)::integer AS count FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.member WHERE r.rolname = 'render_bootstrap'",
      )).rows).toEqual([{ count: 0 }]);

      await bootstrap.query(`
        CREATE ROLE openlup_install LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB
          NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}';
        CREATE ROLE openlup_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB
          NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}';
        CREATE ROLE openlup_restore_provisioner NOLOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB
          NOREPLICATION NOBYPASSRLS;
        GRANT openlup_restore_provisioner TO CURRENT_USER WITH SET TRUE;
        SET ROLE openlup_restore_provisioner;
        CREATE ROLE openlup_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB
          NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}';
        RESET ROLE;
        REVOKE openlup_restore_provisioner FROM CURRENT_USER GRANTED BY CURRENT_USER;
        DROP ROLE openlup_restore_provisioner;
        GRANT openlup_install TO CURRENT_USER WITH SET TRUE;
        ALTER DATABASE render_default_db OWNER TO openlup_install;
        REVOKE openlup_install FROM CURRENT_USER GRANTED BY CURRENT_USER;
      `);

      // Confirm PG16 recorded the non-revocable admin-only CREATEROLE edges on direct roles
      // while openlup_restore has zero pg_auth_members rows as required by the retained-import unit.
      expect((await bootstrap.query(`
        SELECT granted.rolname AS granted_role, grantor.rolname AS grantor_role,
          m.admin_option, m.inherit_option, m.set_option
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
        JOIN pg_catalog.pg_roles member ON member.oid = m.member
        JOIN pg_catalog.pg_roles grantor ON grantor.oid = m.grantor
        WHERE member.rolname = 'render_bootstrap'
        ORDER BY granted.rolname
      `)).rows).toEqual([
        { granted_role: "openlup_install", grantor_role: "postgres", admin_option: true, inherit_option: false, set_option: false },
        { granted_role: "openlup_runtime", grantor_role: "postgres", admin_option: true, inherit_option: false, set_option: false },
      ]);

      // 3. Apply all qualified-admin migrations as openlup_install using the Render target/layout.
      const selection = baseRenderSelection();
      const manifest = selectPlatformMigrationManifest(
        JSON.parse(readFileSync("config/platform-migration-manifest.json", "utf8")) as PlatformMigrationManifest,
        "qualified-admin",
        { roleMode: "installer-managed" },
      );
      const expectedTotal = 1 + manifest.forward.length;

      const installPool = openPool(dbUrl("openlup_install", "render_default_db", qualifiedAdminPostgresStartupOptions(selection)));
      const runner = createPlatformPostgresMigrationRunner(
        { connectionString: dbUrl("openlup_install", "render_default_db") },
        { installation: selection, poolFactory: () => installPool },
      );

      const beforeStatus = await runner.status();
      expect(beforeStatus.applied).toEqual([]);
      expect(beforeStatus.pending).toHaveLength(expectedTotal);

      const appliedResult = await runner.apply();
      expect(appliedResult.applied).toHaveLength(expectedTotal);

      const afterStatus = await runner.status();
      expect(afterStatus.pending).toEqual([]);
      expect(afterStatus.applied).toHaveLength(expectedTotal);

      // 4. Verify the normalized catalog payload hash matches the canonical pinned manifest digest bit-for-bit.
      const client = await installPool.connect();
      try {
        await client.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))", [MIGRATION_LOCK_NAME]);
        try {
          const payload = await qualifiedAdminPostgresCatalogPayload(client, selection, MIGRATION_LOCK_NAME);
          const digest = createHash("sha256").update(payload).digest("hex");
          expect(digest).toBe(manifest.objectInventorySha256);
        } finally {
          await client.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))", [MIGRATION_LOCK_NAME]);
        }
      } finally {
        client.release();
      }

      // 5. Negative fail-closed checks on the same installed Render cluster.

      // 5a. Running without target: "render" / layout: "managed-pg16" must refuse.
      const withoutRenderProfile: QualifiedAdminPostgresInstallation = {
        generation: "qualified-admin",
        roleMode: "installer-managed",
        bootstrapLogin: "render_bootstrap",
        migrationLogin: "openlup_install",
        runtimeLogin: "openlup_runtime",
        restoreLogin: "openlup_restore",
        trustedControlPlane: { roleNames: renderControlRoles },
      };
      const nonRenderRunner = createPlatformPostgresMigrationRunner(
        { connectionString: dbUrl("openlup_install", "render_default_db") },
        { installation: withoutRenderProfile, poolFactory: () => installPool },
      );
      await expect(nonRenderRunner.status()).rejects.toThrow("canonical_default_privileges_required");

      // 5b. Unauthorized default privilege to openlup_runtime must refuse.
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO openlup_runtime");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE SELECT ON TABLES FROM openlup_runtime");

      // 5c. Unauthorized default privilege on tables to PUBLIC must refuse.
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO PUBLIC");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE SELECT ON TABLES FROM PUBLIC");

      // 5d. Unauthorized default privilege owned by openlup_install must refuse.
      await installPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE openlup_install GRANT SELECT ON TABLES TO render_bootstrap");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await installPool.query("ALTER DEFAULT PRIVILEGES FOR ROLE openlup_install REVOKE SELECT ON TABLES FROM render_bootstrap");

      // 5d-2. Default privileges with GRANT OPTION, non-public schema, or schema object class must refuse.
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO render_bootstrap WITH GRANT OPTION");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE GRANT OPTION FOR SELECT ON TABLES FROM render_bootstrap");

      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA auth GRANT SELECT ON TABLES TO render_bootstrap");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA auth REVOKE SELECT ON TABLES FROM render_bootstrap");

      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON SCHEMAS TO render_bootstrap");
      await expect(runner.status()).rejects.toThrow("canonical_default_privileges_required");
      await rootDefaultDb.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE ALL ON SCHEMAS FROM render_bootstrap");

      // 5e. Extra predefined role or ADMIN OPTION on pg_monitor granted to datadog must refuse.
      await rootCluster.query("GRANT pg_read_all_data TO datadog");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE pg_read_all_data FROM datadog");

      await rootCluster.query("GRANT pg_monitor TO datadog WITH ADMIN TRUE");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE ADMIN OPTION FOR pg_monitor FROM datadog");

      // 5f. pg_monitor granted to another stock Render role must refuse.
      await rootCluster.query("GRANT pg_monitor TO primaryuser");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE pg_monitor FROM primaryuser");

      // 5g. INHERIT TRUE or SET TRUE on bootstrap -> migrationLogin creator edge must refuse.
      await rootCluster.query("GRANT openlup_install TO render_bootstrap WITH INHERIT TRUE");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE INHERIT OPTION FOR openlup_install FROM render_bootstrap");

      await rootCluster.query("GRANT openlup_install TO render_bootstrap WITH SET TRUE");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE SET OPTION FOR openlup_install FROM render_bootstrap");

      // 5h. Admin-only creator edge on restoreLogin or an application group role must refuse.
      await rootCluster.query("GRANT openlup_restore TO render_bootstrap WITH ADMIN TRUE, INHERIT FALSE, SET FALSE");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE openlup_restore FROM render_bootstrap");

      await rootCluster.query("GRANT service_role TO render_bootstrap WITH ADMIN TRUE, INHERIT FALSE, SET FALSE");
      await expect(runner.status()).rejects.toThrow("protected_membership_graph_differs");
      await rootCluster.query("REVOKE service_role FROM render_bootstrap");

      // 5i. Tampering with a pg_trgm function ACL must refuse.
      await rootDefaultDb.query("GRANT EXECUTE ON FUNCTION public.similarity(text, text) TO openlup_runtime");
      await expect(runner.status()).rejects.toThrow("outside_principal_references_selected_catalog");
      await rootDefaultDb.query("REVOKE EXECUTE ON FUNCTION public.similarity(text, text) FROM openlup_runtime");

      // Verify cluster returns to clean passing state before testing missing control-plane role.
      expect((await runner.status()).pending).toEqual([]);

      // 5j. Missing declared Render control-plane role must refuse.
      await rootCluster.query("DROP ROLE render_conn");
      await expect(runner.status()).rejects.toThrow("control_plane_role_missing");
    } finally {
      await closePostgres(container, pools);
    }
  }, postgresSetupTimeoutMs);
});
