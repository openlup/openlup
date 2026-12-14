import { describe, expect, it, vi } from "vitest";
import {
  checkManagedRuntimeIdentity,
  checkPostgresRuntimeIdentity,
  type PlatformJobSupabaseClient,
} from "../../src/job-ledger/index.js";

function managedFixture() {
  const rpc = vi.fn();
  const client = {
    rpc,
    from: vi.fn(),
  } as unknown as PlatformJobSupabaseClient;
  return { client, rpc };
}

describe("job-ledger runtime identity verification", () => {
  it("maps matched, mismatch, unseeded, and ambiguous statuses for Postgres and Managed clients", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ matched: true, status: "matched", active_count: 1, recorded_environment_class: "production", recorded_host: "shop.example.com" }],
      })
      .mockResolvedValueOnce({
        rows: [{ matched: false, status: "unseeded", active_count: 0, recorded_environment_class: null, recorded_host: null }],
      });

    await expect(checkPostgresRuntimeIdentity({ query }, {
      expectedIdentityKey: " prod-main ",
      expectedEnvironmentClass: "production",
      expectedHost: " shop.example.com ",
    })).resolves.toEqual({
      matched: true,
      status: "matched",
      activeCount: 1,
      recordedEnvironmentClass: "production",
      recordedHost: "shop.example.com",
    });
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("public.platform_runtime_identity_matches($1, $2, $3)"), [
      "prod-main",
      "production",
      "shop.example.com",
    ]);

    await expect(checkPostgresRuntimeIdentity({ query }, { expectedIdentityKey: "prod-main" })).resolves.toEqual({
      matched: false,
      status: "unseeded",
      activeCount: 0,
      recordedEnvironmentClass: null,
      recordedHost: null,
    });

    const { client, rpc } = managedFixture();
    rpc
      .mockResolvedValueOnce({
        data: [{ matched: false, status: "mismatch", active_count: 1, recorded_environment_class: "production", recorded_host: "shop.example.com" }],
        error: null,
      })
      .mockResolvedValueOnce({
        data: { matched: false, status: "ambiguous", active_count: 2, recorded_environment_class: null, recorded_host: null },
        error: null,
      });

    await expect(checkManagedRuntimeIdentity(client, { expectedIdentityKey: "staging-clone" })).resolves.toEqual({
      matched: false,
      status: "mismatch",
      activeCount: 1,
      recordedEnvironmentClass: "production",
      recordedHost: "shop.example.com",
    });
    expect(rpc).toHaveBeenNthCalledWith(1, "platform_runtime_identity_matches", {
      p_expected_identity_key: "staging-clone",
      p_expected_environment_class: null,
      p_expected_host: null,
    });

    await expect(checkManagedRuntimeIdentity(client, { expectedIdentityKey: "prod-main" })).resolves.toEqual({
      matched: false,
      status: "ambiguous",
      activeCount: 2,
      recordedEnvironmentClass: null,
      recordedHost: null,
    });
  });

  it("refuses invalid expectations, RPC failures, and malformed responses", async () => {
    const query = vi.fn();
    const { client, rpc } = managedFixture();

    await expect(checkPostgresRuntimeIdentity({ query }, { expectedIdentityKey: "   " })).rejects.toThrow("platform_runtime_identity_expected_key_required");
    await expect(checkPostgresRuntimeIdentity({ query }, { expectedIdentityKey: "a".repeat(129) })).rejects.toThrow("platform_runtime_identity_expected_key_required");
    await expect(checkPostgresRuntimeIdentity({ query }, {
      expectedIdentityKey: "prod-main",
      expectedEnvironmentClass: "invalid" as "production",
    })).rejects.toThrow("platform_runtime_identity_invalid_environment_class");
    await expect(checkPostgresRuntimeIdentity({ query }, {
      expectedIdentityKey: "prod-main",
      expectedHost: "   ",
    })).rejects.toThrow("platform_runtime_identity_invalid_expected_host");
    expect(query).not.toHaveBeenCalled();

    rpc.mockResolvedValueOnce({ data: null, error: { message: "identity_rpc_error" } });
    await expect(checkManagedRuntimeIdentity(client, { expectedIdentityKey: "prod-main" })).rejects.toThrow("identity_rpc_error");

    rpc.mockResolvedValueOnce({
      data: [{ matched: true, status: "unknown_status", active_count: 1, recorded_environment_class: "production", recorded_host: "shop.example.com" }],
      error: null,
    });
    await expect(checkManagedRuntimeIdentity(client, { expectedIdentityKey: "prod-main" })).rejects.toThrow("platform_runtime_identity_invalid_response");
  });
});
