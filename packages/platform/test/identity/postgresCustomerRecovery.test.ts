import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createCustomerVerifyOtpHandler } from "../../src/identity/customerVerifyOtpHandler.js";
import { createPostgresCustomerSessionBinding } from "../../src/identity/customerSessionBinding.js";
import { createPostgresCustomerChallengeStore } from "../../src/identity/postgresCustomerRecovery.js";
import type { HttpRequest, HttpResponse } from "../../src/http/index.js";

const TOKEN_HASH = "a".repeat(64);
const NOW = "2030-08-14T08:00:00.000Z";
const PRINCIPAL_ID = "11111111-1111-4111-8111-111111111111";

function createMockPool(onRedeem: () => Promise<{ rows: Record<string, unknown>[] }>) {
  const statements: string[] = [];
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    statements.push(sql);
    if (sql.includes("customer_identity_challenge_redeem")) return onRedeem();
    return { rows: [] };
  });
  const pool = {
    connect: vi.fn(async () => ({ query, release })),
    end: vi.fn(async () => {}),
  } as unknown as Pool;
  return { pool, query, release, statements };
}

describe("postgresCustomerRecovery redeem", () => {
  it("returns principalId and email for a valid redeemed challenge", async () => {
    const { pool, statements, release } = createMockPool(async () => ({
      rows: [{ result: { principalId: PRINCIPAL_ID, email: "customer@example.test" } }],
    }));
    const store = createPostgresCustomerChallengeStore({ connectionString: "" }, { pool });

    await expect(store.redeem({ tokenHash: TOKEN_HASH, now: NOW })).resolves.toEqual({
      principalId: PRINCIPAL_ID,
      email: "customer@example.test",
    });
    expect(statements).toContain("BEGIN");
    expect(statements).toContain("COMMIT");
    expect(statements).not.toContain("ROLLBACK");
    expect(release).toHaveBeenCalledWith(false);
  });

  it.each([
    [
      "exact SQL RAISE EXCEPTION message",
      Object.assign(new Error("customer_identity_principal_conflict"), { code: "23505" }),
    ],
    [
      "prefixed PostgreSQL message",
      Object.assign(new Error("ERROR: customer_identity_principal_conflict"), { code: "23505" }),
    ],
    [
      "constraint match",
      Object.assign(new Error("unique violation"), { code: "23505", constraint: "customer_identity_principal_conflict" }),
    ],
  ])("maps PG 23505 customer_identity_principal_conflict (%s) to null and rolls back", async (_label, pgError) => {
    const { pool, statements, release } = createMockPool(async () => {
      throw pgError;
    });
    const store = createPostgresCustomerChallengeStore({ connectionString: "" }, { pool });

    await expect(store.redeem({ tokenHash: TOKEN_HASH, now: NOW })).resolves.toBeNull();
    expect(statements).toContain("BEGIN");
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(release).toHaveBeenCalledWith(false);
  });

  it.each([
    [
      "unrelated 23505 constraint",
      Object.assign(new Error('duplicate key value violates unique constraint "clients_email_key"'), {
        code: "23505",
        constraint: "clients_email_key",
      }),
    ],
    [
      "non-23505 SQLSTATE with conflict text",
      Object.assign(new Error("customer_identity_principal_conflict"), { code: "40001" }),
    ],
    [
      "generic database error",
      new Error("connection terminated unexpectedly"),
    ],
  ])("propagates unrelated DB errors (%s)", async (_label, dbError) => {
    const { pool, statements, release } = createMockPool(async () => {
      throw dbError;
    });
    const store = createPostgresCustomerChallengeStore({ connectionString: "" }, { pool });

    await expect(store.redeem({ tokenHash: TOKEN_HASH, now: NOW })).rejects.toBe(dbError);
    expect(statements).toContain("ROLLBACK");
    expect(release).toHaveBeenCalledWith(false);
  });

  it("causes customerVerifyOtpHandler to respond 401 UNAUTHORIZED when a second challenge hits principal conflict", async () => {
    const conflict = Object.assign(new Error("customer_identity_principal_conflict"), { code: "23505" });
    const { pool } = createMockPool(async () => {
      throw conflict;
    });
    const issuer = { issue: vi.fn() };
    const binding = createPostgresCustomerSessionBinding({
      pool,
      issuer,
      now: () => new Date(NOW),
    });
    const handler = createCustomerVerifyOtpHandler({
      enabled: () => true,
      env: { PLATFORM_BUNDLE: "node-postgres" },
      resolveSession: () => ({ binding }),
    });
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const req = {
      method: "POST",
      headers: {},
      body: { email: "customer@example.test", token: "a".repeat(32) },
    } as unknown as HttpRequest;

    await handler(req, res as unknown as HttpResponse);

    expect(issuer.issue).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledExactlyOnceWith(401);
    expect(res.json).toHaveBeenCalledExactlyOnceWith({
      ok: false,
      error: {
        code: "UNAUTHORIZED",
        message: "One-time code is invalid or expired",
      },
    });
  });
});
