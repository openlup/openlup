import { describe, expect, it, vi } from "vitest";
import { billingProfileRow, upsertBillingProfile } from "./customerBillingProfileModels.js";

describe("customer billing profile models", () => {
  it("persists company identity verification metadata from NIP lookup", () => {
    expect(
      billingProfileRow("client-1", {
        idempotencyKey: "billing-profile-1",
        fullName: "Ada Buyer",
        email: "buyer@example.com",
        phone: null,
        companyName: "Example Company Sp. z o.o.",
        taxId: "1234563218",
        companyVerificationLevel: "registry_verified",
        companyIdentitySource: "gus_ceidg",
        companyIdentityEvidenceHash: "sha256:test",
        isDefault: true,
      }),
    ).toMatchObject({
      client_id: "client-1",
      company_name: "Example Company Sp. z o.o.",
      tax_id: "1234563218",
      company_verification_level: "registry_verified",
      company_identity_source: "gus_ceidg",
      company_identity_evidence_hash: "sha256:test",
      is_default: true,
    });
  });

  it("treats 23505 unique violations from recordEvent as idempotent retries", async () => {
    const customerClient = {
      from: () => ({
        insert: () => ({
          select: () => ({
            single: async () => ({ data: { id: "prof-1" }, error: null }),
          }),
        }),
      }),
    } as never;
    const store = {
      recordEvent: vi.fn(async () => {
        throw { code: "23505", message: "duplicate key" };
      }),
      readOrdererProfiles: vi.fn(async () => []),
      readAddresses: vi.fn(async () => []),
    } as never;

    await expect(
      upsertBillingProfile(customerClient, store, "client-1", {
        idempotencyKey: "billing-dup-1",
        fullName: "Ada Buyer",
        email: "buyer@example.com",
        taxId: null,
      }),
    ).resolves.toMatchObject({ ordererProfiles: [] });
  });
});
