import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  createPostgresCustomerSessionBinding,
  resolveCustomerSessionBinding,
} from "../../src/identity/customerSessionBinding.js";

describe("customer session binding", () => {
  // Released ordering at c6419ad88:packages/platform/src/identity/customerSessionBinding.ts:73-98.
  it("creates and closes one factory store per request and verification", async () => {
    const close = vi.fn(async () => {});
    const issue = vi.fn(async () => ({ deliverable: true }));
    const redeem = vi.fn(async () => ({
      principalId: "11111111-1111-4111-8111-111111111111",
      email: "customer@example.invalid",
    }));
    const deliver = vi.fn(async () => {});
    const sign = vi.fn(async () => ({
      accessToken: "signed",
      expiresAt: "2030-08-14T09:00:00.000Z",
    }));
    const createStore = vi.fn(() => ({ issue, redeem, close }));
    const VALID_TOKEN = "a".repeat(43);
    const resolved = resolveCustomerSessionBinding(env(), {
      issuer: { issue: sign },
      generateToken: () => VALID_TOKEN,
      now: () => new Date("2030-08-14T08:00:00.000Z"),
      delivery: { deliver },
      createStore,
    });
    if (!resolved.binding) throw new Error(resolved.error);

    await resolved.binding.close?.();
    expect(createStore).not.toHaveBeenCalled();
    await resolved.binding.requestChallenge(" Customer@Example.invalid ");
    expect(createStore).toHaveBeenCalledExactlyOnceWith("postgres://db");
    expect(close).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledBefore(deliver);
    expect(deliver).toHaveBeenCalledBefore(close);

    close.mockClear();
    createStore.mockClear();
    await expect(resolved.binding.verifyChallenge(VALID_TOKEN)).resolves.toEqual({
      accessToken: "signed",
      expiresAt: "2030-08-14T09:00:00.000Z",
      user: {
        id: "11111111-1111-4111-8111-111111111111",
        email: "customer@example.invalid",
      },
    });

    expect(issue).toHaveBeenCalledWith({
      email: "customer@example.invalid",
      tokenHash: createHash("sha256").update(VALID_TOKEN).digest("hex"),
      expiresAt: "2030-08-14T08:10:00.000Z",
    });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ token: VALID_TOKEN }));
    expect(sign).toHaveBeenCalledWith({
      principalId: "11111111-1111-4111-8111-111111111111",
      email: "customer@example.invalid",
    });
    expect(createStore).toHaveBeenCalledExactlyOnceWith("postgres://db");
    expect(close).toHaveBeenCalledTimes(1);
    expect(redeem).toHaveBeenCalledBefore(sign);
    expect(sign).toHaveBeenCalledBefore(close);

    await Promise.all([resolved.binding.close?.(), resolved.binding.close?.()]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["requestChallenge", "issue", ["create", "issue", "close"]],
    ["requestChallenge", "deliver", ["create", "issue", "deliver", "close"]],
    ["verifyChallenge", "redeem", ["create", "redeem", "close"]],
    ["verifyChallenge", "sign", ["create", "redeem", "sign", "close"]],
  ] as const)("closes the factory store when %s fails at %s", async (operation, failure, expected) => {
    const calls: string[] = [];
    const error = new Error("fixture failure");
    async function step<T>(name: string, result: T): Promise<T> {
      calls.push(name);
      if (name === failure) throw error;
      return result;
    }
    const resolved = resolveCustomerSessionBinding(env(), {
      issuer: { issue: () => step("sign", { accessToken: "signed", expiresAt: "2030-08-14T09:00:00.000Z" }) },
      delivery: { deliver: () => step("deliver", undefined) },
      createStore: () => {
        calls.push("create");
        return {
          issue: () => step("issue", { deliverable: true }),
          redeem: () => step("redeem", { principalId: "principal", email: "customer@example.invalid" }),
          close: () => step("close", undefined),
        };
      },
    });
    if (!resolved.binding) throw new Error(resolved.error);

    await expect(resolved.binding[operation]("customer@example.invalid")).rejects.toBe(error);
    expect(calls).toEqual(expected);
  });

  it("supports env-free createPostgresCustomerSessionBinding with borrowed store, borrowed pool and owned pool", async () => {
    const borrowedStore = {
      issue: vi.fn(async () => ({ deliverable: true })),
      redeem: vi.fn(async () => null),
    };
    const deliver = vi.fn(async () => {});
    const TOK_SHORT_FIXED = "b".repeat(43);
    const withStore = createPostgresCustomerSessionBinding({
      store: borrowedStore,
      issuer: { issue: vi.fn() },
      delivery: { deliver },
      generateToken: () => TOK_SHORT_FIXED,
      now: () => new Date("2030-08-14T08:00:00.000Z"),
    });
    await withStore.requestChallenge("a@example.invalid");
    await withStore.verifyChallenge(TOK_SHORT_FIXED);

    const lowEntropy = createPostgresCustomerSessionBinding({
      store: borrowedStore,
      issuer: { issue: vi.fn() },
      delivery: { deliver },
      generateToken: () => "too-short",
    });
    await expect(lowEntropy.requestChallenge("a@example.invalid")).rejects.toThrow("customer_challenge_token_entropy_insufficient");
    await withStore.close();
    expect(borrowedStore.issue).toHaveBeenCalledTimes(1);
    expect(borrowedStore.redeem).toHaveBeenCalledTimes(1);

    const end = vi.fn(async () => {});
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("customer_identity_challenge_issue")) return { rows: [{ result: { deliverable: true } }] };
      return { rows: [] };
    });
    const borrowedPool = {
      connect: vi.fn(async () => ({ query, release: vi.fn() })),
      end,
    } as unknown as Pool;
    const withPool = createPostgresCustomerSessionBinding({
      pool: borrowedPool,
      issuer: { issue: vi.fn() },
      delivery: { deliver: vi.fn(async () => {}) },
    });
    await withPool.requestChallenge("b@example.invalid");
    await withPool.requestChallenge("c@example.invalid");
    await withPool.close();
    expect(end).not.toHaveBeenCalled();

    const ownedEnd = vi.fn(async () => {});
    const poolFactory = vi.fn(() => ({
      connect: vi.fn(async () => ({ query, release: vi.fn() })),
      end: ownedEnd,
    }) as unknown as Pool);
    const withUrl = createPostgresCustomerSessionBinding({
      connectionString: "postgres://db",
      poolFactory,
      issuer: { issue: vi.fn() },
      delivery: { deliver: vi.fn(async () => {}) },
    });
    await withUrl.requestChallenge("d@example.invalid");
    await withUrl.requestChallenge("e@example.invalid");
    expect(poolFactory).toHaveBeenCalledTimes(1);
    await Promise.all([withUrl.close(), withUrl.close()]);
    expect(ownedEnd).toHaveBeenCalledTimes(1);

    const belowMinTtl = 300 - 1;
    expect(() => createPostgresCustomerSessionBinding({
      store: borrowedStore,
      issuer: { issue: vi.fn() },
      challengeTtlSeconds: belowMinTtl,
    })).toThrow("customer identity ttl invalid");
    expect(() => createPostgresCustomerSessionBinding({
      connectionString: "  ",
      issuer: { issue: vi.fn() },
    })).toThrow("database_url_required");
  });

  it("fails closed when direct issuer configuration is absent", () => {
    expect(resolveCustomerSessionBinding({ PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "postgres://db" }))
      .toEqual({ error: "customer_session_issuer_invalid" });
  });
});

function env() {
  return { PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "postgres://db" };
}
