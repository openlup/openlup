import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { dockerAvailable } from "../helpers/postgresContainer.js";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
import { leaseFromEndpoint, startPgTemplateBroker } from "../helpers/pgTemplateBroker.js";

const describeIfDocker = (await dockerAvailable()) ? describe : describe.skip;

it.each(["legacy", "qualified-admin", "qualified-v2", "qualified-v2-separate", "managed-compat"] as const)("uses one control POST per socket for %s", async profile => {
  const requests: { path: string | undefined; socket: number }[] = [];
  let socketId = 0;
  let responseMode: "ok" | "refuse" | "reset" = "ok";
  const sockets = new WeakMap<object, number>();
  const server = createServer((request, response) => {
    const socket = sockets.get(request.socket)!;
    const reused = requests.some(previous => previous.socket === socket);
    requests.push({ path: request.url, socket });
    if (request.url === "/unauthorized") {
      request.resume();
      response.writeHead(401).end("Unauthorized");
      return;
    }
    if (reused || responseMode === "reset") {
      request.socket.resetAndDestroy();
      return;
    }
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.statusCode = responseMode === "refuse" ? 409 : 200;
    response.end(JSON.stringify(responseMode === "refuse" ? { error: "fixture_refused" } : { id: "lease" }));
  });
  server.on("connection", socket => sockets.set(socket, ++socketId));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing broker listener address");
    const endpoint = { url: `http://127.0.0.1:${address.port}`, token: "fixture" };
    async function leaveIdleSocket() {
      const unauthorized = await fetch(`${endpoint.url}/unauthorized`, { method: "POST" });
      expect(unauthorized.status).toBe(401);
      await unauthorized.text();
      await setImmediate();
    }
    await leaveIdleSocket();
    const lease = await leaseFromEndpoint(endpoint, profile);
    expect(lease.id).toBe("lease");
    await leaveIdleSocket();
    await expect(lease.release()).resolves.toBeUndefined();
    responseMode = "refuse";
    await expect(leaseFromEndpoint(endpoint, profile)).rejects.toThrow("pg_template_broker_clone_failed (409): fixture_refused");
    responseMode = "ok";
    const refusedRelease = await leaseFromEndpoint(endpoint, profile);
    responseMode = "refuse";
    await expect(refusedRelease.release()).rejects.toThrow("pg_template_broker_release_failed (409): fixture_refused");
    responseMode = "ok";
    const resetRelease = await leaseFromEndpoint(endpoint, profile);
    responseMode = "reset";
    await expect(resetRelease.release()).rejects.toMatchObject({ code: "ECONNRESET" });
    const idleSockets = new Set(requests.filter(request => request.path === "/unauthorized").map(request => request.socket));
    const control = requests.filter(request => request.path !== "/unauthorized");
    expect(control.map(request => request.path)).toEqual(["/clone", "/release", "/clone", "/clone", "/release", "/clone", "/release"]);
    expect(control.every(request => !idleSockets.has(request.socket))).toBe(true);
    expect(new Set(control.map(request => request.socket)).size).toBe(control.length);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

describe("PostgreSQL template broker (lazy boot & auth boundary)", () => {
  it("starts zero containers on boot and refuses unauthenticated requests with 401", async () => {
    const broker = await startPgTemplateBroker();
    try {
      expect(broker.activeClusterCount()).toBe(0);

      const noAuth = await fetch(`${broker.url}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: "legacy" }),
      });
      expect(noAuth.status).toBe(401);

      const wrongAuth = await fetch(`${broker.url}/clone`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ profile: "legacy" }),
      });
      expect(wrongAuth.status).toBe(401);
      expect(broker.activeClusterCount()).toBe(0);
    } finally {
      await broker.close();
    }
  });
});

describeIfDocker("PostgreSQL template broker (cloning, isolation, ownership & drift guard)", () => {
  it(
    "clones isolated databases with rotated installation_key, preserves qualified-admin ownership, drops on release, and rejects cluster-role mutations",
    async () => {
      const broker = await startPgTemplateBroker({ managedCompatStarter: runManagedCompatPostgres });
      try {
        expect(broker.activeClusterCount()).toBe(0);

        // 1. Legacy profile: two concurrent clones share one cluster, get distinct DBs & installation keys.
        const [legacyA, legacyB] = await Promise.all([
          leaseFromEndpoint(broker, "legacy", "cloneA"),
          leaseFromEndpoint(broker, "legacy", "cloneB"),
        ]);
        expect(broker.activeClusterCount()).toBe(1);
        expect(legacyA.dbName).not.toBe(legacyB.dbName);

        const poolA = new Pool({ connectionString: legacyA.ownerUrl });
        const poolB = new Pool({ connectionString: legacyB.ownerUrl });
        try {
          const [keyA, keyB] = await Promise.all([
            poolA.query<{ key_hex: string }>("SELECT encode(key_bytes, 'hex') AS key_hex FROM acquisition_private.installation_key WHERE singleton"),
            poolB.query<{ key_hex: string }>("SELECT encode(key_bytes, 'hex') AS key_hex FROM acquisition_private.installation_key WHERE singleton"),
          ]);
          expect(keyA.rows[0]?.key_hex).toHaveLength(64);
          expect(keyB.rows[0]?.key_hex).toHaveLength(64);
          expect(keyA.rows[0]?.key_hex).not.toBe(keyB.rows[0]?.key_hex);
        } finally {
          await Promise.all([poolA.end(), poolB.end()]);
        }

        await legacyA.release();

        // Confirm dropped DB no longer exists in pg_database (observed from legacyB).
        const verifyDrop = new Pool({ connectionString: legacyB.ownerUrl });
        try {
          const remaining = await verifyDrop.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM pg_database WHERE datname = $1",
            [legacyA.dbName],
          );
          expect(remaining.rows[0]?.count).toBe("0");

          // Mutate a cluster-global role on legacyB to verify the fail-loud drift guard.
          await verifyDrop.query("CREATE ROLE broker_drift_witness NOLOGIN");
        } finally {
          await verifyDrop.end();
        }
        await expect(legacyB.release()).rejects.toThrow(/cluster_role_mutation_detected/);

        // 2. Qualified-admin profile: clone DB is owned by lifecycle_m and rotates installation_key cleanly.
        const adminLease = await leaseFromEndpoint(broker, "qualified-admin", "adminClone");
        expect(broker.activeClusterCount()).toBe(2);
        const adminPool = new Pool({ connectionString: adminLease.migrationUrl });
        try {
          const ownerRow = await adminPool.query<{ owner: string }>(
            "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()",
          );
          expect(ownerRow.rows[0]?.owner).toBe("lifecycle_m");
        } finally {
          await adminPool.end();
        }
        await adminLease.release();

        // 3. Releasing immediately after Pool.end() (with zero extra sleep) drains backends cleanly without 57P01.
        const drainLease = await leaseFromEndpoint(broker, "qualified-admin", "drainCheck");
        const drainPool = new Pool({ connectionString: drainLease.runtimeUrl });
        const poolErrors: unknown[] = [];
        drainPool.on("error", (err) => { poolErrors.push(err); });
        await drainPool.query("SELECT 1");
        await drainPool.end();
        await drainLease.release();
        expect(poolErrors).toEqual([]);

        // 4. Qualified-v2-separate profile: transfer_owner owns the DB, exposes restoreUrl + inventory,
        // and rotates installation_key independently outside the DDL chain across concurrent clones.
        const [sepA, sepB] = await Promise.all([
          leaseFromEndpoint(broker, "qualified-v2-separate", "journeyA"),
          leaseFromEndpoint(broker, "qualified-v2-separate", "journeyB"),
        ]);
        expect(broker.activeClusterCount()).toBe(3);
        expect(sepA.migrationLogin).toBe("transfer_owner");
        expect(sepA.runtimeLogin).toBe("transfer_runtime");
        expect(sepA.restoreLogin).toBe("transfer_restore");
        expect(sepA.restoreUrl).toContain("transfer_restore");
        expect(sepA.inventory).toMatch(/^[a-f0-9]{64}$/u);
        const sepOwnerA = new Pool({ connectionString: sepA.ownerUrl });
        const sepPoolA = new Pool({ connectionString: sepA.migrationUrl });
        const sepPoolB = new Pool({ connectionString: sepB.migrationUrl });
        const sepRuntimeA = new Pool({ connectionString: sepA.runtimeUrl });
        const sepRestoreA = new Pool({ connectionString: sepA.restoreUrl });
        try {
          const [bootstrapRow, migrationUserRow, ownerRow, runtimeRow, restoreRow, keySepA, keySepB] = await Promise.all([
            sepOwnerA.query<{ current_user: string }>("SELECT current_user"),
            sepPoolA.query<{ current_user: string }>("SELECT current_user"),
            sepPoolA.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()"),
            sepRuntimeA.query<{ current_user: string; rolsuper: boolean }>("SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user"),
            sepRestoreA.query<{ current_user: string; rolsuper: boolean }>("SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user"),
            sepPoolA.query<{ key_hex: string }>("SELECT encode(key_bytes, 'hex') AS key_hex FROM acquisition_private.installation_key WHERE singleton"),
            sepPoolB.query<{ key_hex: string }>("SELECT encode(key_bytes, 'hex') AS key_hex FROM acquisition_private.installation_key WHERE singleton"),
          ]);
          expect(bootstrapRow.rows[0]?.current_user).toBe("postgres");
          expect(migrationUserRow.rows[0]?.current_user).toBe("transfer_owner");
          expect(ownerRow.rows[0]?.owner).toBe("transfer_owner");
          expect(runtimeRow.rows[0]).toEqual({ current_user: "transfer_runtime", rolsuper: false });
          expect(restoreRow.rows[0]).toEqual({ current_user: "transfer_restore", rolsuper: false });
          expect(keySepA.rows[0]?.key_hex).toHaveLength(64);
          expect(keySepB.rows[0]?.key_hex).toHaveLength(64);
          expect(keySepA.rows[0]?.key_hex).not.toBe(keySepB.rows[0]?.key_hex);
        } finally {
          await Promise.all([sepOwnerA.end(), sepPoolA.end(), sepPoolB.end(), sepRuntimeA.end(), sepRestoreA.end()]);
        }
        await Promise.all([sepA.release(), sepB.release()]);

        // 5. Managed-compat profile: clones isolated databases with supabase.sql schemas,
        // postgres + supabase_admin logins, pre-created NOLOGIN roles, and fails closed on password mutation.
        const [mcA, mcB] = await Promise.all([
          leaseFromEndpoint(broker, "managed-compat", "mcA"),
          leaseFromEndpoint(broker, "managed-compat", "mcB"),
        ]);
        expect(broker.activeClusterCount()).toBe(4);
        expect(mcA.dbName).not.toBe(mcB.dbName);
        const mcPostgres = new Pool({ connectionString: mcA.ownerUrl });
        const mcAdmin = new Pool({ connectionString: mcA.migrationUrl });
        try {
          const [pgUser, adminUser, ownerRow, schemas, preRoles, writerAdmin] = await Promise.all([
            mcPostgres.query<{ current_user: string; rolsuper: boolean }>("SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user"),
            mcAdmin.query<{ current_user: string; rolsuper: boolean }>("SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user"),
            mcAdmin.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()"),
            mcAdmin.query<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname IN ('auth', 'extensions', 'storage', 'cron') ORDER BY nspname"),
            mcAdmin.query<{ rolname: string; rolcanlogin: boolean; rolsuper: boolean }>(
              "SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname IN ('openlup_mcp_reader', 'openlup_channel_purchase_writer') ORDER BY rolname",
            ),
            mcAdmin.query<{ member: string; admin_option: boolean }>(
              `SELECT u.rolname AS member, a.admin_option
               FROM pg_auth_members a
               JOIN pg_roles r ON r.oid = a.roleid
               JOIN pg_roles u ON u.oid = a.member
               WHERE r.rolname = 'openlup_channel_purchase_writer' AND u.rolname = 'postgres'`,
            ),
          ]);
          expect(pgUser.rows[0]).toEqual({ current_user: "postgres", rolsuper: false });
          expect(adminUser.rows[0]).toEqual({ current_user: "supabase_admin", rolsuper: true });
          expect(ownerRow.rows[0]?.owner).toBe("postgres");
          expect(schemas.rows.map(r => r.nspname)).toEqual(["auth", "cron", "extensions", "storage"]);
          expect(preRoles.rows).toEqual([
            { rolname: "openlup_channel_purchase_writer", rolcanlogin: false, rolsuper: false },
            { rolname: "openlup_mcp_reader", rolcanlogin: false, rolsuper: false },
          ]);
          expect(writerAdmin.rows).toEqual([{ member: "postgres", admin_option: true }]);
        } finally {
          await Promise.all([mcPostgres.end(), mcAdmin.end()]);
        }
        await mcA.release();
        const mcMutate = new Pool({ connectionString: mcB.migrationUrl });
        try {
          await mcMutate.query("ALTER ROLE postgres PASSWORD 'mutated-witness-password'");
        } finally {
          await mcMutate.end();
        }
        await expect(mcB.release()).rejects.toThrow(/cluster_role_mutation_detected/);
      } finally {
        await broker.close();
      }
      expect(broker.activeClusterCount()).toBe(0);
    },
    180_000,
  );
});
