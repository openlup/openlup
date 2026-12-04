import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkAndRecordCustomerMagicLinkAttempt,
  createBoundedCustomerMagicLinkRateLimiter,
} from "./customerMagicLinkRateLimit.js";

describe("checkAndRecordCustomerMagicLinkAttempt", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns allowed=true when the RPC accepts the attempt", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { allowed: true, reason: null, attempts_by_ip: 1, attempts_by_email: 1 },
      error: null,
    });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result).toEqual({
      allowed: true,
      reason: undefined,
      attemptsByIp: 1,
      attemptsByEmail: 1,
    });
    expect(rpc).toHaveBeenCalledWith(
      "public_record_customer_magic_link_attempt",
      expect.objectContaining({
        p_window_minutes: 60,
        p_max_per_ip: 5,
        p_max_per_email: 3,
      }),
    );
  });

  it("denies when the fail-open global cap is exceeded after the existing limiter allows", async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        data: { allowed: true, reason: null, attempts_by_ip: 1, attempts_by_email: 1 },
        error: null,
      })
      .mockResolvedValueOnce({ data: 501, error: null });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
      maxGlobal: 500,
    });

    expect(result).toEqual({
      allowed: false,
      reason: "global_quota",
      attemptsByIp: 1,
      attemptsByEmail: 1,
      attemptsGlobal: 501,
    });
    expect(rpc).toHaveBeenLastCalledWith("public_count_customer_magic_link_attempts_global", {
      p_window_minutes: 60,
    });
  });

  it("fails open to the existing limiter when the global cap read is unavailable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        data: { allowed: true, reason: null, attempts_by_ip: 1, attempts_by_email: 1 },
        error: null,
      })
      .mockRejectedValueOnce(new Error("global read down"));

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
      maxGlobal: 500,
    });

    expect(result).toEqual({
      allowed: true,
      reason: undefined,
      attemptsByIp: 1,
      attemptsByEmail: 1,
    });
  });

  it("preserves the ip_quota reason on a genuine quota denial", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { allowed: false, reason: "ip_quota", attempts_by_ip: 5, attempts_by_email: 1 },
      error: null,
    });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result).toEqual({
      allowed: false,
      reason: "ip_quota",
      attemptsByIp: 5,
      attemptsByEmail: 1,
    });
  });

  it("preserves the email_quota reason on a genuine quota denial", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { allowed: false, reason: "email_quota", attempts_by_ip: 1, attempts_by_email: 3 },
      error: null,
    });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("email_quota");
  });

  it("maps an RPC throw to reason rpc_error (not a quota reason)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rpc = vi.fn().mockRejectedValue(new Error("network down"));

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result).toEqual({
      allowed: false,
      reason: "rpc_error",
      attemptsByIp: 0,
      attemptsByEmail: 0,
    });
  });

  it("maps a structured RPC error response to reason rpc_error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("rpc_error");
  });

  it("maps an empty RPC result set to reason rpc_error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("rpc_error");
  });

  it("accepts an RPC response shaped as a single-row array (Postgres SETOF)", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ allowed: true, reason: null, attempts_by_ip: 0, attempts_by_email: 0 }],
      error: null,
    });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.1.1.1",
      email: "x@y.com",
    });

    expect(result.allowed).toBe(true);
  });

  it("hashes IP and email before forwarding to the RPC (no plaintext leaves the helper)", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { allowed: true, reason: null, attempts_by_ip: 1, attempts_by_email: 1 },
      error: null,
    });

    await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "9.9.9.9",
      email: "JANE@example.com",
    });

    const args = rpc.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.p_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(args.p_email_hash).toMatch(/^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain("9.9.9.9");
    expect(serialized).not.toContain("JANE");
    expect(serialized).not.toContain("jane@example.com");
  });

  it("ignores unknown reason strings to keep the API surface tight", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { allowed: false, reason: "globally_blocked", attempts_by_ip: 99, attempts_by_email: 99 },
      error: null,
    });

    const result = await checkAndRecordCustomerMagicLinkAttempt({
      client: { rpc },
      ip: "1.2.3.4",
      email: "buyer@example.com",
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBeUndefined();
  });
});

describe("createBoundedCustomerMagicLinkRateLimiter", () => {
  it("enforces per-email, per-ip, and global quotas and resets on demand", async () => {
    let clock = 1_000_000;
    const limiter = createBoundedCustomerMagicLinkRateLimiter({
      windowMinutes: 60,
      maxPerIp: 4,
      maxPerEmail: 2,
      maxGlobal: 5,
      now: () => clock,
    });

    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "a@example.test" })).allowed).toBe(true);
    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "a@example.test" })).allowed).toBe(true);
    expect(await limiter.checkAndRecord({ ip: "192.0.2.1", email: "a@example.test" })).toEqual({
      allowed: false,
      reason: "email_quota",
      attemptsByIp: 2,
      attemptsByEmail: 2,
    });

    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "b@example.test" })).allowed).toBe(true);
    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "c@example.test" })).allowed).toBe(true);
    expect(await limiter.checkAndRecord({ ip: "192.0.2.1", email: "d@example.test" })).toEqual({
      allowed: false,
      reason: "ip_quota",
      attemptsByIp: 4,
      attemptsByEmail: 0,
    });

    // Different IP still hits global quota after 5 total accepted attempts.
    expect((await limiter.checkAndRecord({ ip: "192.0.2.2", email: "d@example.test" })).allowed).toBe(true);
    expect(await limiter.checkAndRecord({ ip: "192.0.2.3", email: "e@example.test" })).toEqual({
      allowed: false,
      reason: "global_quota",
      attemptsByIp: 0,
      attemptsByEmail: 0,
      attemptsGlobal: 5,
    });

    // Advancing past the window clears expired buckets.
    clock += 60 * 60_000 + 1;
    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "a@example.test" })).allowed).toBe(true);

    limiter.reset();
    expect((await limiter.checkAndRecord({ ip: "192.0.2.1", email: "a@example.test" })).attemptsByIp).toBe(1);
  });

  it("evicts oldest entries when maxEntries is reached", async () => {
    let clock = 1_000_000;
    const limiter = createBoundedCustomerMagicLinkRateLimiter({
      windowMinutes: 60,
      maxPerIp: 10,
      maxPerEmail: 2,
      maxGlobal: 100,
      maxEntries: 2,
      now: () => clock++,
    });

    expect((await limiter.checkAndRecord({ ip: "192.0.2.10", email: "one@example.test" })).allowed).toBe(true);
    expect((await limiter.checkAndRecord({ ip: "192.0.2.11", email: "two@example.test" })).allowed).toBe(true);
    // Inserting a third distinct IP/email evicts the oldest entry ("one@example.test").
    expect((await limiter.checkAndRecord({ ip: "192.0.2.12", email: "three@example.test" })).allowed).toBe(true);
    // Since "one@example.test" was evicted, its count starts fresh (2 more allowed instead of hitting quota at 2).
    expect((await limiter.checkAndRecord({ ip: "192.0.2.13", email: "one@example.test" })).attemptsByEmail).toBe(1);
  });
});
