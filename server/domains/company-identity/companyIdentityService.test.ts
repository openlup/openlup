import { afterEach, describe, expect, it, vi } from "vitest";

import { createCompanyIdentityLookupPort, type CompanyIdentityProvider } from "./companyIdentityService.js";
import {
  createVendorCompanyIdentityProvider,
  type VendorCompanyIdentityConfig,
} from "./vendorCompanyIdentityProvider.js";

const request = {
  country: "PL",
  identifierKind: "pl_nip",
  identifierValue: "1234563218",
  purpose: "checkout_invoice" as const,
};

describe("company identity lookup service", () => {
  it("returns unsupported_country without a registered strategy", async () => {
    const port = createCompanyIdentityLookupPort({});

    await expect(port.lookupCompanyIdentity({
      country: "DE",
      identifierKind: "de_ust_id",
      identifierValue: "DE123",
      purpose: "checkout_invoice",
    })).resolves.toMatchObject({
      status: "unsupported_country",
      verificationLevel: "invalid",
    });
  });

  it("allows custom identifiers only as manual_unverified", async () => {
    const port = createCompanyIdentityLookupPort({});

    await expect(port.lookupCompanyIdentity({
      country: "US",
      identifierKind: "custom",
      identifierValue: "ACME-1",
      purpose: "customer_billing_profile",
      manualCompany: {
        legalName: "Acme Inc.",
        registeredAddress: null,
      },
    })).resolves.toMatchObject({
      status: "partial",
      verificationLevel: "manual_unverified",
      company: { legalName: "Acme Inc.", registryStatus: "manual" },
    });
  });

  it("rejects invalid PL NIP before provider calls", async () => {
    const provider = vi.fn();
    const port = createCompanyIdentityLookupPort({
      PL: [{ providerKind: "test", lookup: provider }],
    });

    await expect(port.lookupCompanyIdentity({
      ...request,
      identifierValue: "123",
    })).resolves.toMatchObject({ status: "invalid" });
    expect(provider).not.toHaveBeenCalled();
  });

  it("continues from MF not_found to GUS complete data", async () => {
    const mf = provider("mf_vat_whitelist", { status: "not_found" });
    const gus = provider("gus_ceidg", { status: "found" });
    const port = createCompanyIdentityLookupPort({
      PL: [mf, gus],
    });

    await expect(port.lookupCompanyIdentity(request)).resolves.toMatchObject({
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        legalName: "Example Company Sp. z o.o.",
        registeredAddress: { city: "ExampleCity" },
      },
      sources: [
        { providerKind: "mf_vat_whitelist", status: "not_found" },
        { providerKind: "gus_ceidg", status: "found" },
      ],
    });
  });

  it("continues past a complete MF personal-name JDG record and prefers a fuller CEIDG name", async () => {
    const mf = provider("mf_vat_whitelist", {
      status: "found",
      legalName: "JAN KOWALSKI",
      regon: "000000000",
      address: { line1: "Example Street 1", postalCode: "00-001", city: "ExampleCity", country: "PL" },
    });
    const ceidg = provider("gus_ceidg", {
      status: "found",
      legalName: "Example Studio Jan Kowalski",
      regon: "000000000",
      address: { line1: "Example Street 1", postalCode: "00-001", city: "ExampleCity", country: "PL" },
    });
    const port = createCompanyIdentityLookupPort({ PL: [mf, ceidg] });

    await expect(port.lookupCompanyIdentity({ ...request, identifierValue: "5260001246" })).resolves.toMatchObject({
      status: "found",
      verificationLevel: "registry_verified",
      company: { legalName: "Example Studio Jan Kowalski" },
      sources: [
        { providerKind: "mf_vat_whitelist", status: "found" },
        { providerKind: "gus_ceidg", status: "found" },
      ],
    });
  });

  it("does not call later providers when MF returns a complete company legal name", async () => {
    const mf = provider("mf_vat_whitelist", {
      status: "found",
      legalName: '"Example Company" SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ',
    });
    const ceidg = provider("gus_ceidg", {
      status: "found",
      legalName: "Ignored Enrichment Sp. z o.o.",
    });
    const port = createCompanyIdentityLookupPort({ PL: [mf, ceidg] });

    await expect(port.lookupCompanyIdentity(request)).resolves.toMatchObject({
      status: "found",
      company: { legalName: '"Example Company" SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ' },
      sources: [{ providerKind: "mf_vat_whitelist", status: "found" }],
    });
    expect(ceidg.lookup).not.toHaveBeenCalled();
  });
});

function provider(
  providerKind: string,
  {
    status,
    legalName = "Example Company Sp. z o.o.",
    regon = "123456789",
    address = { line1: "Example Street 11", postalCode: "32-091", city: "ExampleCity", country: "PL" as const },
  }: {
    status: "found" | "not_found";
    legalName?: string;
    regon?: string;
    address?: { line1: string; postalCode: string; city: string; country: "PL" };
  },
): CompanyIdentityProvider {
  return {
    providerKind,
    lookup: vi.fn(async (request) => ({
      status,
      company: status === "found"
        ? {
            country: request.country,
            identifierKind: request.identifierKind,
            identifierValue: request.identifierValue,
            legalName,
            registeredAddress: address,
            registryStatus: "found",
            regon,
            vatStatus: "active",
          }
        : null,
      source: {
        providerKind,
        status,
        evidenceHash: status === "found" ? "sha256:test" : null,
        observedAt: "2026-06-15T10:00:00+02:00",
      },
    })),
  };
}

const VENDOR_CONFIG: VendorCompanyIdentityConfig = {
  baseUrl: "https://vendor.example",
  path: "/company-identity/lookup",
  apiToken: "test-token",
  timeoutMs: 250,
  providerKind: "commercial_company_lookup",
};

const VENDOR_REQUEST = {
  country: "DE",
  identifierKind: "de_ust_id",
  identifierValue: "DE123456789",
  purpose: "checkout_invoice" as const,
};

describe("vendorCompanyIdentityProvider outbound fetch hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("performs a bounded lookup with redirect:manual and signal", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      company: {
        legalName: "Example Company GmbH",
        registeredAddress: {
          line1: "Example Street 1",
          postalCode: "00001",
          city: "ExampleCity",
          country: "DE",
        },
      },
    }), { status: 200 }));

    const provider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, fetchImpl);
    const result = await provider.lookup(VENDOR_REQUEST);

    expect(result).toMatchObject({
      status: "found",
      company: {
        legalName: "Example Company GmbH",
        registeredAddress: { city: "ExampleCity" },
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(calledUrl.href).toBe("https://vendor.example/company-identity/lookup");
    expect(calledInit).toMatchObject({
      method: "POST",
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
  });

  it("refuses config.path origin overrides via absolute or protocol-relative URLs without fetching", async () => {
    for (const badPath of ["https://evil.example/steal", "//evil.example/steal"]) {
      const fetchImpl = vi.fn();
      const provider = createVendorCompanyIdentityProvider(
        { ...VENDOR_CONFIG, path: badPath },
        fetchImpl as unknown as typeof fetch,
      );

      const result = await provider.lookup(VENDOR_REQUEST);
      expect(result).toMatchObject({
        status: "provider_unavailable",
        company: null,
        source: { status: "provider_unavailable", evidenceHash: null },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("refuses 302 redirects without following and cancels the response body", async () => {
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: "https://evil.example/redirected" }),
      body: { cancel },
    })) as unknown as typeof fetch;

    const provider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, fetchImpl);
    const result = await provider.lookup(VENDOR_REQUEST);

    expect(result).toMatchObject({ status: "provider_unavailable", company: null });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      redirect: "manual",
    });
  });

  it("cancels the response body on non-ok HTTP responses", async () => {
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: new Headers(),
      body: { cancel },
    })) as unknown as typeof fetch;

    const provider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, fetchImpl);
    const result = await provider.lookup(VENDOR_REQUEST);

    expect(result).toMatchObject({ status: "provider_unavailable", company: null });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized responses declared via Content-Length and cancels the body", async () => {
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(256 * 1024 + 1) }),
      body: { cancel },
    })) as unknown as typeof fetch;

    const provider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, fetchImpl);
    const result = await provider.lookup(VENDOR_REQUEST);

    expect(result).toMatchObject({ status: "provider_unavailable", company: null });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized chunked streams exceeding 256 KiB and cancels the reader", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(oversizedStream, { status: 200 }));

    const provider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, fetchImpl);
    const result = await provider.lookup(VENDOR_REQUEST);

    expect(result).toMatchObject({ status: "provider_unavailable", company: null });
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });

  it("times out post-header stalled streams, cancels the reader, and cleans up abort listener", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let addListenerCount = 0;
    let removeListenerCount = 0;

    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });

    const fetchImpl = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const capturedSignal = init?.signal ?? undefined;
      if (capturedSignal) {
        const origAdd = capturedSignal.addEventListener.bind(capturedSignal);
        const origRemove = capturedSignal.removeEventListener.bind(capturedSignal);
        vi.spyOn(capturedSignal, "addEventListener").mockImplementation((...args: Parameters<AbortSignal["addEventListener"]>) => {
          if (args[0] === "abort") addListenerCount += 1;
          return origAdd(...args);
        });
        vi.spyOn(capturedSignal, "removeEventListener").mockImplementation((...args: Parameters<AbortSignal["removeEventListener"]>) => {
          if (args[0] === "abort") removeListenerCount += 1;
          return origRemove(...args);
        });
      }
      return new Response(stalledStream, { status: 200 });
    }) as unknown as typeof fetch;

    const provider = createVendorCompanyIdentityProvider({ ...VENDOR_CONFIG, timeoutMs: 25 }, fetchImpl);
    const lookupPromise = provider.lookup(VENDOR_REQUEST);
    await vi.advanceTimersByTimeAsync(30);
    const result = await lookupPromise;

    expect(result).toMatchObject({ status: "provider_unavailable", company: null });
    expect(cancelled).toBe(true);
    expect(addListenerCount).toBe(1);
    expect(removeListenerCount).toBe(1);
  });

  it("supports stub responses with body: undefined and enforces 256 KiB byte cap on text()", async () => {
    const okStubFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: undefined,
      text: async () => JSON.stringify({
        company: {
          legalName: "Stub Company GmbH",
          registeredAddress: { line1: "Example Street 1", postalCode: "00001", city: "City", country: "DE" },
        },
      }),
    })) as unknown as typeof fetch;

    const okProvider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, okStubFetch);
    await expect(okProvider.lookup(VENDOR_REQUEST)).resolves.toMatchObject({
      status: "found",
      company: { legalName: "Stub Company GmbH" },
    });

    const oversizedStubFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: undefined,
      // 132_000 two-byte chars = 264_000 UTF-8 bytes (> 256 KiB), even though char length < 256 KiB.
      text: async () => JSON.stringify({ company: { legalName: "ą".repeat(132_000) } }),
    })) as unknown as typeof fetch;

    const oversizedProvider = createVendorCompanyIdentityProvider(VENDOR_CONFIG, oversizedStubFetch);
    await expect(oversizedProvider.lookup(VENDOR_REQUEST)).resolves.toMatchObject({
      status: "provider_unavailable",
      company: null,
    });
  });
});
