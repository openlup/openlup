import { TypeOverrides } from "pg";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asPostgresSqlExecutor,
  createPostgresDataGateway,
  createPostgresGatewayTypeOverrides,
  createPostgresRoleFreeTransactionLane,
  createPostgresTransactionRunner,
  postgresTimestampTzToRfc3339,
  resolvePostgresDataGatewayEnv,
  type PgQueryExecutor,
  type PostgresRoleFreeTransactionLane,
  type SqlExecutor,
} from "../../src/data/index.js";

interface RecordedClient {
  queries: Array<{ text: string; values?: unknown[] }>;
  released: boolean;
}

/** Stub pool that records every query on its single client and whether it was released. */
function stubPool(opts: { failOn?: string } = {}) {
  const client: RecordedClient = { queries: [], released: false };
  const pool = {
    async connect() {
      return {
        async query(text: string, values?: unknown[]) {
          client.queries.push({ text, values });
          if (opts.failOn && text.includes(opts.failOn)) {
            throw new Error(`boom on ${opts.failOn}`);
          }
          return { rows: [] };
        },
        release() {
          client.released = true;
        },
      };
    },
  };
  return { pool: pool as never, client };
}

describe("createPostgresDataGateway", () => {
  it("preserves timestamptz microseconds for exact schedule round-trips", () => {
    const types = createPostgresGatewayTypeOverrides(TypeOverrides);
    const timestamp = "2030-01-10 00:00:00.123456+00";
    // @types/pg models the returned parser's input as the OID even though the
    // runtime parser receives the field text; narrow that known typing defect.
    const parser = types.getTypeParser(1184) as unknown as (value: string) => unknown;
    const parsed = parser(timestamp);
    expect(parsed).toBe("2030-01-10T00:00:00.123456+00:00");
    expect(z.string().datetime({ offset: true }).safeParse(parsed).success).toBe(true);
  });

  it("does not rewrite special or already-canonical timestamptz values", () => {
    expect(postgresTimestampTzToRfc3339("infinity")).toBe("infinity");
    expect(postgresTimestampTzToRfc3339("2030-01-10T00:00:00Z")).toBe("2030-01-10T00:00:00Z");
  });

  it("exposes asActor + asService", () => {
    const gw = createPostgresDataGateway({ connectionString: "" });
    expect(typeof gw.asActor).toBe("function");
    expect(typeof gw.asService).toBe("function");
  });

  it("asService runs work in a tx as service_role and commits", async () => {
    const { pool, client } = stubPool();
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    const result = await gw.asService(async (gateway) => {
      await (gateway as { query(text: string): Promise<unknown> }).query("SELECT service_work");
      return "done";
    });
    expect(result).toBe("done");
    const texts = client.queries.map((q) => q.text);
    expect(texts).toEqual(["BEGIN", "SET LOCAL ROLE service_role", "SELECT service_work", "COMMIT"]);
    expect(texts[0]).toBe("BEGIN");
    expect(texts).toContain("SET LOCAL ROLE service_role");
    expect(texts).toContain("COMMIT");
    expect(client.released).toBe(true);
  });

  it("asActor sets request.jwt.claims (parameterized) + authenticated role for a real principal", async () => {
    const { pool, client } = stubPool();
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    await gw.asActor({ sub: "user-1", role: "authenticated" }, async (gateway) => {
      await (gateway as { query(text: string): Promise<unknown> }).query("SELECT actor_work");
      return null;
    });
    // Claims and role are set inside the transaction before any actor work runs.
    expect(client.queries.map((q) => q.text)).toEqual([
      "BEGIN",
      "SELECT set_config('request.jwt.claims', $1, true)",
      "SET LOCAL ROLE authenticated",
      "SELECT actor_work",
      "COMMIT",
    ]);
    const setConfig = client.queries.find((q) => q.text.includes("set_config"));
    expect(setConfig).toBeDefined();
    // Claims are bound as a param ($1), never interpolated.
    expect(setConfig?.text).toContain("$1");
    expect(setConfig?.values?.[0]).toBe('{"sub":"user-1","role":"authenticated"}');
    expect(client.queries.map((q) => q.text)).toContain("SET LOCAL ROLE authenticated");
  });

  it("asActor with null/empty claims drops to anon (RLS-bound, NOT the login superuser)", async () => {
    const { pool, client } = stubPool();
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    await gw.asActor(null, async () => null);
    // No claims set...
    expect(client.queries.find((q) => q.text.includes("set_config"))).toBeUndefined();
    expect(client.queries.map((q) => q.text)).not.toContain("SET LOCAL ROLE authenticated");
    // ...but it MUST switch to anon so a superuser login role can't bypass RLS for an anon actor.
    expect(client.queries.map((q) => q.text)).toContain("SET LOCAL ROLE anon");
    expect(client.queries[0].text).toBe("BEGIN");
    expect(client.queries.map((q) => q.text)).toContain("COMMIT");
  });

  it("asActor with empty-sub claims also drops to anon", async () => {
    const { pool, client } = stubPool();
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    await gw.asActor({ sub: "" }, async () => null);
    expect(client.queries.map((q) => q.text)).toContain("SET LOCAL ROLE anon");
    expect(client.queries.find((q) => q.text.includes("set_config"))).toBeUndefined();
  });

  it("rolls back and releases the client when work throws", async () => {
    const { pool, client } = stubPool();
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    await expect(
      gw.asService(async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(client.queries.map((q) => q.text)).toContain("ROLLBACK");
    expect(client.queries.map((q) => q.text)).not.toContain("COMMIT");
    expect(client.released).toBe(true);
  });

  it("does not run service work when mandatory role setup fails", async () => {
    const { pool, client } = stubPool({ failOn: "SET LOCAL ROLE service_role" });
    const gw = createPostgresDataGateway({ connectionString: "x" }, { poolFactory: () => pool });
    const work = vi.fn(async () => null);

    await expect(gw.asService(work)).rejects.toThrow("boom on SET LOCAL ROLE service_role");
    expect(work).not.toHaveBeenCalled();
    expect(client.queries.map((query) => query.text)).toContain("ROLLBACK");
    expect(client.queries.map((query) => query.text)).not.toContain("COMMIT");
    expect(client.released).toBe(true);
  });

  it("runs a role-free lane without a role change and releases its client", async () => {
    const { pool, client } = stubPool();
    const lane = createPostgresRoleFreeTransactionLane(
      { connectionString: "x" },
      { poolFactory: () => pool },
    );

    await expect(lane.run(async () => "receipt")).resolves.toBe("receipt");
    expect(client.queries.map((query) => query.text)).toEqual(["BEGIN", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("reuses a single pool across calls (factory invoked once)", async () => {
    let built = 0;
    const { pool } = stubPool();
    const gw = createPostgresDataGateway(
      { connectionString: "x" },
      {
        poolFactory: () => {
          built += 1;
          return pool;
        },
      },
    );
    await gw.asService(async () => null);
    await gw.asService(async () => null);
    expect(built).toBe(1);
  });

  it("resolvePostgresDataGatewayEnv reads DATABASE_URL", () => {
    expect(resolvePostgresDataGatewayEnv({ DATABASE_URL: "postgres://x" }).connectionString).toBe(
      "postgres://x",
    );
    expect(resolvePostgresDataGatewayEnv({}).connectionString).toBe("");
  });

  it("attaches a single non-throwing idle error listener on EventEmitter pools for both gateway and role-free lane", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { pool } = stubPool();
      const emitterPool = Object.assign(new EventEmitter(), pool);
      const gw = createPostgresDataGateway(
        { connectionString: "postgres://secret-user:secret-pass@host/db" },
        { poolFactory: () => emitterPool as unknown as typeof pool },
      );
      await gw.asService(async () => null);
      await gw.asService(async () => null);
      expect(emitterPool.listenerCount("error")).toBe(1);

      const idleError = Object.assign(new Error("connection terminated unexpectedly"), { code: "57P01" });
      expect(() => emitterPool.emit("error", idleError)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("57P01");
      expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain("secret-pass");

      const seen: Error[] = [];
      const { pool: lanePool } = stubPool();
      const laneEmitter = Object.assign(new EventEmitter(), lanePool);
      const lane = createPostgresRoleFreeTransactionLane(
        { connectionString: "postgres://host/db" },
        {
          poolFactory: () => laneEmitter as unknown as typeof lanePool,
          onPoolError: (error) => {
            seen.push(error);
            throw new Error("callback boom");
          },
        },
      );
      await lane.run(async () => null);
      expect(laneEmitter.listenerCount("error")).toBe(1);
      expect(() => laneEmitter.emit("error", idleError)).not.toThrow();
      expect(seen).toEqual([idleError]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("supports non-owning borrowed pool on role-free lane and gateway without calling pool.end()", async () => {
    const end = vi.fn(async () => {});
    const { pool, client } = stubPool();
    const borrowed = Object.assign(pool, { end });

    const lane = createPostgresRoleFreeTransactionLane<import("../../src/data/index.js").PgGatewayClient>(
      { connectionString: "" },
      { pool: borrowed },
    );
    const untypedLane: PostgresRoleFreeTransactionLane = createPostgresRoleFreeTransactionLane(
      { connectionString: "" },
      { pool: borrowed },
    );
    expect(typeof untypedLane.run).toBe("function");

    await lane.run(async (db) => {
      const asSql: SqlExecutor = asPostgresSqlExecutor(db);
      const asPg: PgQueryExecutor = db;
      const values = ["a"] as const;
      await asSql.query<{ value: string }>("SELECT 1", values);
      await asPg.query("SELECT 2", ["b"]);
    });
    await lane.close();
    expect(end).not.toHaveBeenCalled();
    expect(client.queries.map((q) => q.text)).toEqual(["BEGIN", "SELECT 1", "SELECT 2", "COMMIT"]);
    expect(client.queries[1]?.values).toEqual(["a"]);
    expect(client.released).toBe(true);

    expect(() => createPostgresRoleFreeTransactionLane(
      { connectionString: "postgres://x" },
      { pool: borrowed, poolFactory: () => borrowed },
    )).toThrow("postgres_pool_and_factory_mutually_exclusive");
  });

  it("wraps a borrowed pool in createPostgresTransactionRunner with commit, rollback and non-owning semantics", async () => {
    const end = vi.fn(async () => {});
    const { pool, client } = stubPool();
    const borrowed = Object.assign(pool, { end });
    const runner = createPostgresTransactionRunner(borrowed);

    await expect(runner.withTransaction(async (db) => {
      await db.query("SELECT 42", [1]);
      return "ok";
    })).resolves.toBe("ok");
    expect(client.queries.map((q) => q.text)).toEqual(["BEGIN", "SELECT 42", "COMMIT"]);
    expect(client.released).toBe(true);

    client.queries.length = 0;
    client.released = false;
    await expect(runner.withTransaction(async () => {
      throw new Error("tx boom");
    })).rejects.toThrow("tx boom");
    expect(client.queries.map((q) => q.text)).toEqual(["BEGIN", "ROLLBACK"]);
    expect(client.released).toBe(true);
    expect(end).not.toHaveBeenCalled();
  });

  it("leaves ownedPoolPromise unset on synchronous poolFactory throws while preserving 1.x async rejection on close()", async () => {
    const { pool } = stubPool();
    let syncAttempts = 0;
    const syncLane = createPostgresRoleFreeTransactionLane(
      { connectionString: "postgres://x" },
      {
        poolFactory: () => {
          syncAttempts += 1;
          if (syncAttempts === 1) throw new Error("transient sync init failure");
          return pool;
        },
      },
    );
    await expect(syncLane.run(async () => "nope")).rejects.toThrow("transient sync init failure");
    await expect(syncLane.close()).resolves.toBeUndefined();
    await expect(syncLane.run(async () => "recovered")).resolves.toBe("recovered");
    expect(syncAttempts).toBe(2);

    const asyncLane = createPostgresRoleFreeTransactionLane(
      { connectionString: "postgres://x" },
      {
        poolFactory: async () => {
          throw new Error("synthetic async unavailable");
        },
      },
    );
    await expect(asyncLane.run(async () => "nope")).rejects.toThrow("synthetic async unavailable");
    await expect(asyncLane.close()).rejects.toThrow("synthetic async unavailable");
  });

  it("discards the pooled client when ROLLBACK rejects and keeps it when ROLLBACK succeeds", async () => {
    const makePool = (failRollback: boolean) => {
      const release = vi.fn();
      const queries: string[] = [];
      const pool = {
        async connect() {
          return {
            async query(text: string) {
              queries.push(text);
              if (failRollback && text === "ROLLBACK") throw new Error("rollback failed");
              return { rows: [] };
            },
            release,
          };
        },
      };
      return { pool: pool as never, release, queries };
    };

    // 1. createPostgresTransactionRunner: ROLLBACK succeeds -> release(false)
    const runnerOk = makePool(false);
    await expect(
      createPostgresTransactionRunner(runnerOk.pool).withTransaction(async () => {
        throw new Error("runner work failed");
      }),
    ).rejects.toThrow("runner work failed");
    expect(runnerOk.queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(runnerOk.release).toHaveBeenCalledOnce();
    expect(runnerOk.release).toHaveBeenCalledWith(false);

    // 2. createPostgresTransactionRunner: ROLLBACK rejects -> release(true)
    const runnerFail = makePool(true);
    await expect(
      createPostgresTransactionRunner(runnerFail.pool).withTransaction(async () => {
        throw new Error("runner work failed");
      }),
    ).rejects.toThrow("runner work failed");
    expect(runnerFail.queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(runnerFail.release).toHaveBeenCalledOnce();
    expect(runnerFail.release).toHaveBeenCalledWith(true);

    // 3. createPostgresDataGateway (withClient): ROLLBACK succeeds -> release(false)
    const gwOk = makePool(false);
    await expect(
      createPostgresDataGateway({ connectionString: "postgres://local" }, { pool: gwOk.pool }).asService(async () => {
        throw new Error("gateway work failed");
      }),
    ).rejects.toThrow("gateway work failed");
    expect(gwOk.queries).toEqual(["BEGIN", "SET LOCAL ROLE service_role", "ROLLBACK"]);
    expect(gwOk.release).toHaveBeenCalledOnce();
    expect(gwOk.release).toHaveBeenCalledWith(false);

    // 4. createPostgresDataGateway (withClient): ROLLBACK rejects -> release(true)
    const gwFail = makePool(true);
    await expect(
      createPostgresDataGateway({ connectionString: "postgres://local" }, { pool: gwFail.pool }).asService(async () => {
        throw new Error("gateway work failed");
      }),
    ).rejects.toThrow("gateway work failed");
    expect(gwFail.queries).toEqual(["BEGIN", "SET LOCAL ROLE service_role", "ROLLBACK"]);
    expect(gwFail.release).toHaveBeenCalledOnce();
    expect(gwFail.release).toHaveBeenCalledWith(true);
  });
});
