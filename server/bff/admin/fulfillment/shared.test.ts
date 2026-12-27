import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import * as adminAuth from "../../../_lib/admin-domain/auth.js";
import {
  authorizeFulfillmentAdmin,
  createAuthorizedFulfillmentServiceContext,
  createFulfillmentAdminAuthContext,
  createRetiredDhlRoute,
  refuseRetiredDirectDhlAction,
} from "./shared.js";

describe("fulfillment admin BFF shared auth helpers", () => {
  const previousEnv = { ...process.env };

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...previousEnv };
    vi.restoreAllMocks();
  });

  it("fails closed when Supabase auth env is absent", () => {
    delete process.env.SUPABASE_URL;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;

    expect(createFulfillmentAdminAuthContext({ headers: {} } as never)).toBeNull();
  });

  it("exposes the authorization helper", () => {
    expect(authorizeFulfillmentAdmin).toBeTypeOf("function");
  });

  it("rejects methods and missing auth configuration before retirement disclosure", async () => {
    const methodResponse = response();
    await refuseRetiredDirectDhlAction(
      { method: "GET", headers: {} } as never,
      methodResponse as never,
      { allowedRoles: ["admin"], reason: "retired", message: "Retired" },
    );
    expect(methodResponse.status).toHaveBeenCalledWith(405);

    delete process.env.SUPABASE_URL;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    const missingEnvResponse = response();
    await refuseRetiredDirectDhlAction(
      { method: "POST", headers: {} } as never,
      missingEnvResponse as never,
      { allowedRoles: ["admin"], reason: "retired", message: "Retired" },
    );
    expect(missingEnvResponse.status).toHaveBeenCalledWith(500);
  });

  it("returns terminal 404 after a successful admin authorization", async () => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_ANON_KEY = "test-anon-key";
    vi.spyOn(adminAuth, "authorizeAdminBooleanWithUser").mockResolvedValue(true);
    const authorizedResponse = response();

    await refuseRetiredDirectDhlAction(
      { method: "POST", headers: { authorization: "Bearer test-token" } } as never,
      authorizedResponse as never,
      { allowedRoles: ["admin", "distributor"], reason: "direct_dhl_new_intake_retired", message: "Retired" },
    );

    expect(adminAuth.authorizeAdminBooleanWithUser).toHaveBeenCalledWith(
      expect.anything(),
      "test-token",
      { allowedRoles: ["admin", "distributor"] },
    );
    expect(authorizedResponse.status).toHaveBeenCalledWith(404);
    expect(authorizedResponse.json).toHaveBeenCalledWith({
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: "Retired",
        details: { reason: "direct_dhl_new_intake_retired" },
      },
    });
  });

  it("wraps retired routes with observed deployment policy enforcement", async () => {
    const route = createRetiredDhlRoute({
      route: "/api/bff/admin/fulfillment/retired-action",
      reason: "direct_dhl_new_intake_retired",
      message: "Retired",
    });
    const res = response();

    await route({ method: "POST", headers: {} } as never, res as never);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      ok: false,
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "Deployment policy blocked this route",
        details: {
          reason: "adopter_policy_required",
          route: "/api/bff/admin/fulfillment/retired-action",
        },
      },
    });
  });

  it("constructs the service client only after verifying allowed distributor/admin role", async () => {
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    const serviceSpy = vi.spyOn(adminAuth, "createServiceRoleClient");
    const authSpy = vi.spyOn(adminAuth, "authorizeAdminBooleanWithUser");

    authSpy.mockResolvedValueOnce(false);
    const denied = createAuthorizedFulfillmentServiceContext(
      { headers: { authorization: "Bearer distributor-token" } } as never,
      ["admin", "distributor"],
    )!;
    expect(serviceSpy).not.toHaveBeenCalled();
    await expect(denied.authorizeAdmin()).resolves.toBe(false);
    expect(serviceSpy).not.toHaveBeenCalled();
    expect(() => denied.serviceClient.from("testers")).toThrow("before authorization");

    authSpy.mockResolvedValueOnce(true);
    const allowed = createAuthorizedFulfillmentServiceContext(
      { headers: { authorization: "Bearer distributor-token" } } as never,
      ["admin", "distributor"],
    )!;
    await expect(allowed.authorizeAdmin()).resolves.toBe(true);
    expect(authSpy).toHaveBeenLastCalledWith(expect.anything(), "distributor-token", {
      allowedRoles: ["admin", "distributor"],
    });
    expect(serviceSpy).toHaveBeenCalledTimes(1);
    expect(allowed.serviceClient.from).toBeTypeOf("function");
  });
});

function response() {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}
