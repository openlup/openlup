import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listControlsMock = vi.fn();
const setControlMock = vi.fn();

vi.mock("../../../_lib/observability/route.js", () => ({
  withObservedRoute: (_options: unknown, routeHandler: unknown) => routeHandler,
}));

vi.mock("../../../_lib/admin-domain/auth.js", () => ({
  readSupabaseAdminAuthEnv: () => ({ url: "https://db.test", anonKey: "anon" }),
  readBearerToken: () => "admin-jwt",
  createAdminAuthClient: () => ({}),
  authorizeAdminBooleanWithUser: async () => true,
}));

vi.mock("../../../adapters/supabase/communicationsGateway.js", () => ({
  createSupabaseCommunicationsActorGateway: () => ({
    notificationControlsPort: () => ({
      listControls: listControlsMock,
      setControl: setControlMock,
    }),
  }),
}));

import handler, { STATIC_NOTIFICATION_CONTROL_SLUGS } from "./notification-controls.js";

function createResponse() {
  const res = {
    statusCode: 200,
    headers: new Map<string, unknown>(),
    setHeader(key: string, value: unknown) {
      this.headers.set(key, value);
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json: vi.fn(),
  };
  return res;
}

describe("admin communications notification-controls BFF", () => {
  beforeEach(() => {
    listControlsMock.mockReset();
    setControlMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not leak internal error details on GET failure", async () => {
    listControlsMock.mockRejectedValue(
      new Error(`relation comms_notification_controls failed: ${["postgres://user", "secret@db.example/app"].join(":")}`),
    );
    const res = createResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer admin-jwt" }, query: {} } as never, res as never);
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: "INTERNAL",
          message: "Failed to read notification controls",
        }),
      }),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("secret");
  });

  it("does not leak internal error details on POST failure", async () => {
    const validSlug = [...STATIC_NOTIFICATION_CONTROL_SLUGS][0]!;
    setControlMock.mockRejectedValue(
      new Error(`duplicate key violation for ${["Bearer", "internal-token"].join(" ")}`),
    );
    const res = createResponse();
    await handler(
      {
        method: "POST",
        headers: { authorization: "Bearer admin-jwt" },
        query: {},
        body: { slug: validSlug, enabled: false },
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: "INTERNAL",
          message: "Failed to update notification control",
        }),
      }),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("internal-token");
  });
});
