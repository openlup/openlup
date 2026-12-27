import { describe, expect, it, vi } from "vitest";
import type { HttpRequest } from "../../src/http/types.js";
import type { ScheduledJobDeclaration } from "../../src/scheduler/jobRegistry.js";
import { createDeclarativeHttpScheduler } from "../../src/scheduler/declarativeHttpScheduler.js";
import { createVercelScheduler } from "../../src/scheduler/vercelScheduler.js";

function req(authorization?: string): HttpRequest {
  return { headers: { authorization } } as unknown as HttpRequest;
}

const JOBS: ScheduledJobDeclaration[] = [
  { jobId: "cleanup", schedule: "0 3 * * *", path: "/api/cron/cleanup" },
];

describe("createDeclarativeHttpScheduler", () => {
  it("validates declared jobs with a neutral default error prefix and delegates bearer verification", () => {
    const scheduler = createDeclarativeHttpScheduler({ env: { CRON_SECRET: "secret-1" }, jobs: JOBS });
    expect(scheduler.jobs).toEqual(JOBS);
    expect(() => scheduler.register({ jobId: "cleanup", schedule: "0 3 * * *", handler: vi.fn() })).not.toThrow();
    expect(() => scheduler.register({ jobId: "ghost", schedule: "* * * * *", handler: vi.fn() }))
      .toThrow('http-scheduler: job "ghost" is not declared in config/platform-runtime.json crons');
    expect(scheduler.verifyInvocation(req("Bearer secret-1"))).toBe(true);
    expect(scheduler.verifyInvocation(req("Bearer wrong"))).toBe(false);
    expect(scheduler.verifyInvocation(req())).toBe(false);

    const rotating = createDeclarativeHttpScheduler({
      env: { CRON_SECRET: "secret-2", CRON_SECRET_PREVIOUS: "secret-1" },
      jobs: JOBS,
    });
    expect(rotating.verifyInvocation(req("Bearer secret-2"))).toBe(true);
    expect(rotating.verifyInvocation(req("Bearer secret-1"))).toBe(true);
    expect(rotating.verifyInvocation(req("Bearer wrong"))).toBe(false);
  });

  it("keeps createVercelScheduler error message parity", () => {
    const vercel = createVercelScheduler({ env: {}, jobs: JOBS });
    expect(() => vercel.register({ jobId: "ghost", schedule: "* * * * *", handler: vi.fn() }))
      .toThrow('vercel-scheduler: job "ghost" is not declared in config/platform-runtime.json crons');
  });
});
