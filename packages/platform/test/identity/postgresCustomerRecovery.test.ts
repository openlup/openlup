import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { createCustomerVerifyOtpHandler } from "../../src/identity/customerVerifyOtpHandler.js";
import { createPostgresCustomerSessionBinding } from "../../src/identity/customerSessionBinding.js";
import { createPostgresCustomerOtpStore } from "../../src/identity/otpChallenges.js";
import { hashOtpCode } from "../../src/identity/otpHash.js";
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

describe("createPostgresCustomerOtpStore", () => {
  const OTP_SECRET = "unit-test-otp-hmac-secret-at-least-32-chars";
  const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
  const CHALLENGE_ID = "33333333-3333-4333-8333-333333333333";
  const OTP_SALT = "0123456789abcdef0123456789abcdef";
  const OTP_CODE = "482913";
  const OTP_HASH = hashOtpCode(OTP_SECRET, OTP_SALT, OTP_CODE);

  function createOtpMockPool(options: {
    clientPrincipalId?: string | null;
    erased?: boolean;
    onRedeem?: (params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  } = {}) {
    const statements: string[] = [];
    const insertedValues: unknown[][] = [];
    const redeemCalls: unknown[][] = [];
    const release = vi.fn();
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push(sql);
      if (sql.includes("FROM public.clients WHERE lower(btrim(email))")) {
        return {
          rows: [{ id: CLIENT_ID, email: "customer@example.test", principal_id: options.clientPrincipalId ?? null }],
        };
      }
      if (sql.includes("FROM public.identity_privacy_erasures")) {
        return { rows: options.erased ? [{ "?column?": 1 }] : [] };
      }
      if (sql.includes("SELECT clock_timestamp() AS at")) {
        return { rows: [{ at: NOW }] };
      }
      if (sql.includes("count(*) AS hour_count")) {
        return { rows: [{ hour_count: "0", minute_count: "0" }] };
      }
      if (sql.includes("INSERT INTO public.customer_identity_challenges")) {
        insertedValues.push(params);
        return { rows: [{ expires_at: "2030-08-14T08:10:00.000Z" }] };
      }
      if (sql.includes("FROM public.customer_identity_challenges c")) {
        return {
          rows: [{
            id: CHALLENGE_ID,
            client_id: CLIENT_ID,
            principal_id: PRINCIPAL_ID,
            token_hash: TOKEN_HASH,
            otp_salt: OTP_SALT,
            otp_code_hash: OTP_HASH,
            attempts: 0,
            max_attempts: 5,
          }],
        };
      }
      if (sql.includes("customer_identity_challenge_redeem")) {
        redeemCalls.push(params);
        if (options.onRedeem) return options.onRedeem(params);
        return { rows: [{ result: { principalId: PRINCIPAL_ID, email: "customer@example.test" } }] };
      }
      return { rows: [] };
    });
    const pool = {
      connect: vi.fn(async () => ({ query, release })),
      end: vi.fn(async () => {}),
    } as unknown as Pool;
    return { pool, query, release, statements, insertedValues, redeemCalls };
  }

  it("generates a fresh principal UUID on issueCode when clients.principal_id is NULL and reuses an existing principal", async () => {
    const first = createOtpMockPool({ clientPrincipalId: null });
    const storeFirst = createPostgresCustomerOtpStore({ connectionString: "" }, { pool: first.pool, otpSecret: OTP_SECRET });
    const issuedFirst = await storeFirst.issueCode("Customer@Example.Test");
    expect(issuedFirst.deliverable).toBe(true);
    const generatedPrincipal = first.insertedValues[0]?.[1];
    expect(generatedPrincipal).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
    expect(generatedPrincipal).not.toBe(CLIENT_ID);

    const second = createOtpMockPool({ clientPrincipalId: PRINCIPAL_ID });
    const storeSecond = createPostgresCustomerOtpStore({ connectionString: "" }, { pool: second.pool, otpSecret: OTP_SECRET });
    const issuedSecond = await storeSecond.issueCode("customer@example.test");
    expect(issuedSecond.deliverable).toBe(true);
    expect(second.insertedValues[0]?.[1]).toBe(PRINCIPAL_ID);
  });

  it("redeems a matching 6-digit OTP via customer_identity_challenge_redeem and commits", async () => {
    const { pool, statements, redeemCalls, release } = createOtpMockPool();
    const store = createPostgresCustomerOtpStore({ connectionString: "" }, { pool, otpSecret: OTP_SECRET });

    await expect(store.verifyCode({ email: "Customer@Example.Test", code: OTP_CODE })).resolves.toEqual({
      ok: true,
      principalId: PRINCIPAL_ID,
      email: "customer@example.test",
    });
    expect(redeemCalls).toEqual([[TOKEN_HASH]]);
    expect(statements).toContain("BEGIN");
    expect(statements).toContain("COMMIT");
    expect(statements).not.toContain("ROLLBACK");
    expect(release).toHaveBeenCalledWith(false);
  });

  it("rejects an already-issued 6-digit OTP when the customer has a privacy erasure receipt", async () => {
    const { pool, statements, redeemCalls, release } = createOtpMockPool({ erased: true });
    const store = createPostgresCustomerOtpStore({ connectionString: "" }, { pool, otpSecret: OTP_SECRET });

    await expect(store.verifyCode({ email: "customer@example.test", code: OTP_CODE })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired",
    });
    expect(redeemCalls).toEqual([]);
    expect(statements.some((sql) => sql.includes("SET attempts"))).toBe(false);
    expect(release).toHaveBeenCalledWith(false);
  });

  it("returns invalid_or_expired when customer_identity_challenge_redeem returns null", async () => {
    const { pool, statements, release } = createOtpMockPool({
      onRedeem: async () => ({ rows: [{ result: null }] }),
    });
    const store = createPostgresCustomerOtpStore({ connectionString: "" }, { pool, otpSecret: OTP_SECRET });

    await expect(store.verifyCode({ email: "customer@example.test", code: OTP_CODE })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired",
    });
    expect(statements).toContain("COMMIT");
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
  ])("maps PG 23505 customer_identity_principal_conflict (%s) to invalid_or_expired and rolls back", async (_label, pgError) => {
    const { pool, statements, release } = createOtpMockPool({
      onRedeem: async () => {
        throw pgError;
      },
    });
    const store = createPostgresCustomerOtpStore({ connectionString: "" }, { pool, otpSecret: OTP_SECRET });

    await expect(store.verifyCode({ email: "customer@example.test", code: OTP_CODE })).resolves.toEqual({
      ok: false,
      reason: "invalid_or_expired",
    });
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
  ])("propagates unrelated DB errors (%s) on OTP verifyCode", async (_label, dbError) => {
    const { pool, statements, release } = createOtpMockPool({
      onRedeem: async () => {
        throw dbError;
      },
    });
    const store = createPostgresCustomerOtpStore({ connectionString: "" }, { pool, otpSecret: OTP_SECRET });

    await expect(store.verifyCode({ email: "customer@example.test", code: OTP_CODE })).rejects.toBe(dbError);
    expect(statements).toContain("ROLLBACK");
    expect(release).toHaveBeenCalledWith(false);
  });
});
