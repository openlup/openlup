import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readByEmailMock = vi.fn();
const writePermissionMock = vi.fn();

vi.mock("../../../_lib/observability/route.js", () => ({
  withObservedRoute: (_options: unknown, routeHandler: unknown) => routeHandler,
}));

vi.mock("../../../_lib/admin-domain/auth.js", () => ({
  readBearerToken: () => "admin-jwt",
  createAdminAuthClient: () => ({}),
  authorizeAdminBooleanWithUser: async () => true,
}));

vi.mock("../../../adapters/supabase/communicationsGateway.js", () => ({
  createSupabaseAdminCommunicationsGateway: () => ({
    permissionsPort: () => ({
      readByEmail: readByEmailMock,
      writePermission: writePermissionMock,
    }),
  }),
}));

import {
  COMMUNICATION_PERMISSION_STATES,
  COMMUNICATION_PURPOSES,
} from "../../../../src/domains/communications/types.js";
import handler from "./permissions.js";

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

describe("admin communications permissions BFF", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://db.test");
    vi.stubEnv("SUPABASE_ANON_KEY", "anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
    readByEmailMock.mockReset();
    writePermissionMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("does not leak internal error details on GET failure", async () => {
    readByEmailMock.mockRejectedValue(
      new Error(`upstream timeout ${["postgres://admin", "topsecret@db.example/app"].join(":")}`),
    );
    const res = createResponse();
    await handler(
      {
        method: "GET",
        headers: { authorization: "Bearer admin-jwt" },
        query: { email: "customer@example.com" },
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: "UPSTREAM_UNAVAILABLE",
          message: "Communication contact read failed",
        }),
      }),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("topsecret");
  });

  it("does not leak internal error details on PATCH failure", async () => {
    writePermissionMock.mockRejectedValue(
      new Error(`upstream failed with ${["Bearer", "secret-provider-key"].join(" ")}`),
    );
    const res = createResponse();
    await handler(
      {
        method: "PATCH",
        headers: { authorization: "Bearer admin-jwt" },
        query: {},
        body: {
          email: "customer@example.com",
          purpose: COMMUNICATION_PURPOSES[0],
          state: COMMUNICATION_PERMISSION_STATES[0],
          reason: "customer requested removal",
        },
      } as never,
      res as never,
    );
    expect(res.statusCode).toBe(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: "UPSTREAM_UNAVAILABLE",
          message: "Communication contact write failed",
        }),
      }),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain("secret-provider-key");
  });
});
