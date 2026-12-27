import { describe, expect, it, vi } from "vitest";

import type { HttpRequest } from "../../src/http/types.js";
import type { ScheduledJobDeclaration } from "../../src/scheduler/jobRegistry.js";
import { bearerToken, createVercelScheduler, verifyCronAuth } from "../../src/scheduler/vercelScheduler.js";

function req(authorization?: string): HttpRequest {
  return { headers: { authorization } } as unknown as HttpRequest;
}

const JOBS: ScheduledJobDeclaration[] = [
  { jobId: "cleanup", schedule: "0 3 * * *", path: "/api/cron/cleanup" },
];

describe("bearerToken", () => {
  it("extracts a Bearer token case-insensitively", () => {
    expect(bearerToken(req("Bearer abc123"))).toBe("abc123");
    expect(bearerToken(req("bearer  spaced "))).toBe("spaced");
  });
  it("returns null when no/!bearer header", () => {
    expect(bearerToken(req(undefined))).toBeNull();
    expect(bearerToken(req("Basic xyz"))).toBeNull();
  });
});

describe("verifyCronAuth (fail-closed)", () => {
  it("returns false when CRON_SECRET is unset (fail-closed)", () => {
    expect(verifyCronAuth(req("Bearer anything"), {})).toBe(false);
  });
  it("returns false when the token does not match", () => {
    expect(verifyCronAuth(req("Bearer wrong"), { CRON_SECRET: "right" })).toBe(false);
  });
  it("returns true only on an exact match", () => {
    expect(verifyCronAuth(req("Bearer right"), { CRON_SECRET: "right" })).toBe(true);
  });
  it("accepts CRON_SECRET_PREVIOUS during rotation and fails closed when CRON_SECRET is unset or blank", () => {
    expect(verifyCronAuth(req("Bearer old"), { CRON_SECRET: "new", CRON_SECRET_PREVIOUS: "old" })).toBe(true);
    expect(verifyCronAuth(req("Bearer new"), { CRON_SECRET: "new", CRON_SECRET_PREVIOUS: "old" })).toBe(true);
    expect(verifyCronAuth(req("Bearer nope"), { CRON_SECRET: "new", CRON_SECRET_PREVIOUS: "old" })).toBe(false);
    expect(verifyCronAuth(req("Bearer old"), { CRON_SECRET: "   ", CRON_SECRET_PREVIOUS: "old" })).toBe(false);
    expect(verifyCronAuth(req("Bearer old"), { CRON_SECRET_PREVIOUS: "old" })).toBe(false);
  });
});

describe("createVercelScheduler", () => {
  it("verifyInvocation delegates to verifyCronAuth with the bound env", () => {
    const scheduler = createVercelScheduler({ env: { CRON_SECRET: "s" }, jobs: JOBS });
    expect(scheduler.verifyInvocation(req("Bearer s"))).toBe(true);
    expect(scheduler.verifyInvocation(req("Bearer no"))).toBe(false);
  });

  it("register is a no-op for a declared job (Vercel owns the timer)", () => {
    const scheduler = createVercelScheduler({ env: {}, jobs: JOBS });
    expect(() =>
      scheduler.register({ jobId: "cleanup", schedule: "0 3 * * *", handler: vi.fn() }),
    ).not.toThrow();
  });

  it("register throws for an undeclared job (drift guard)", () => {
    const scheduler = createVercelScheduler({ env: {}, jobs: JOBS });
    expect(() =>
      scheduler.register({ jobId: "ghost", schedule: "* * * * *", handler: vi.fn() }),
    ).toThrow(/not declared/);
  });

  it("exposes exactly the jobs it was given", () => {
    expect(createVercelScheduler({ env: {}, jobs: JOBS }).jobs).toEqual(JOBS);
    expect(createVercelScheduler({ env: {}, jobs: [] }).jobs).toEqual([]);
  });
});
