import { describe, expect, it, vi } from "vitest";

import {
  createCeidgInvoiceDataLookupPort,
  mapCeidgLookupResponse,
  readCeidgLookupConfig,
} from "./companyLookupClient.js";

const request = { taxId: "5260001246", country: "PL" as const, providerKind: "ceidg_v3" };

// Trimmed shape mirroring the real CEIDG v3 /firmy?nip= payload.
const CEIDG_FIRMA = {
  firmy: [
    {
      id: "00000000-0000-0000-0000-000000000000",
      nazwa: "Example Studio Jan Kowalski",
      status: "AKTYWNY",
      wlasciciel: { imie: "Jan", nazwisko: "Kowalski", nip: "5260001246", regon: "000000000" },
      adresDzialalnosci: {
        ulica: "Example Street",
        budynek: "1",
        kod: "00-001",
        miasto: "ExampleCity",
        kraj: "Polska",
      },
    },
  ],
};

describe("CEIDG company lookup adapter", () => {
  it("maps firma.nazwa to the full sole-proprietor legal name", () => {
    const result = mapCeidgLookupResponse(CEIDG_FIRMA, request);
    expect(result).toMatchObject({
      status: "found",
      legalName: "Example Studio Jan Kowalski",
      regon: "000000000",
      address: { line1: "Example Street 1", postalCode: "00-001", city: "ExampleCity", country: "PL" },
    });
  });

  it("prefers the active entry when CEIDG returns historical duplicates", () => {
    const withWithdrawn = {
      firmy: [
        { nazwa: "Old Name Jan Kowalski", status: "WYKRESLONY", adresDzialalnosci: CEIDG_FIRMA.firmy[0].adresDzialalnosci, wlasciciel: { regon: "000000000" } },
        CEIDG_FIRMA.firmy[0],
      ],
    };
    expect(mapCeidgLookupResponse(withWithdrawn, request).legalName).toBe("Example Studio Jan Kowalski");
  });

  it("returns not_found for an empty result set", () => {
    expect(mapCeidgLookupResponse({ firmy: [] }, request).status).toBe("not_found");
    expect(mapCeidgLookupResponse(null, request).status).toBe("not_found");
  });

  it("only configures with a token", () => {
    expect(readCeidgLookupConfig({})).toBeNull();
    const config = readCeidgLookupConfig({ CEIDG_API_TOKEN: "jwt-token" });
    expect(config).toMatchObject({ apiToken: "jwt-token", providerKind: "ceidg_v3" });
    expect(config?.baseUrl).toContain("dane.biznes.gov.pl");
  });

  it("sends the NIP query with a Bearer token and parses the response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(CEIDG_FIRMA), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const port = createCeidgInvoiceDataLookupPort(
      { baseUrl: "https://dane.biznes.gov.pl/api/ceidg/v3", apiToken: "jwt-token", timeoutMs: 5_000, providerKind: "ceidg_v3" },
      fetchImpl as unknown as typeof fetch,
    );
    const result = await port.lookupInvoiceData(request);
    expect(result.legalName).toBe("Example Studio Jan Kowalski");
    const [calledUrl, calledInit] = fetchImpl.mock.calls[0] as unknown as [URL | string, RequestInit];
    expect(String(calledUrl)).toContain("/firmy?nip=5260001246");
    expect(calledInit.redirect).toBe("manual");
    expect(calledInit.headers).toMatchObject({ Authorization: "Bearer jwt-token" });
  });

  it("refuses 302 redirects without following and cancels the response body", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: "https://redirect.example.test/firmy" }),
      body: { cancel },
    } as unknown as Response));
    const port = createCeidgInvoiceDataLookupPort(
      { baseUrl: "https://dane.biznes.gov.pl/api/ceidg/v3", apiToken: "jwt-token", timeoutMs: 5_000, providerKind: "ceidg_v3" },
      fetchImpl as unknown as typeof fetch,
    );
    await expect(port.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "CeidgLookupError",
      code: "http_302",
      status: 302,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    const [, calledInit] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(calledInit.redirect).toBe("manual");
  });

  it("rejects oversized responses early via Content-Length and streaming cap", async () => {
    const cancelHeader = vi.fn().mockResolvedValue(undefined);
    const portHeader = createCeidgInvoiceDataLookupPort(
      { baseUrl: "https://dane.biznes.gov.pl/api/ceidg/v3", apiToken: "jwt-token", timeoutMs: 5_000, providerKind: "ceidg_v3" },
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": String(512 * 1024 + 1) }),
        body: { cancel: cancelHeader },
      } as unknown as Response)) as unknown as typeof fetch,
    );
    await expect(portHeader.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "CeidgLookupError",
      code: "response_too_large",
    });
    expect(cancelHeader).toHaveBeenCalledTimes(1);

    const cancelStream = vi.fn().mockResolvedValue(undefined);
    let reads = 0;
    const portStream = createCeidgInvoiceDataLookupPort(
      { baseUrl: "https://dane.biznes.gov.pl/api/ceidg/v3", apiToken: "jwt-token", timeoutMs: 5_000, providerKind: "ceidg_v3" },
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              return { done: false, value: new Uint8Array(256 * 1024 + 1) };
            },
            cancel: cancelStream,
          }),
        },
      } as unknown as Response)) as unknown as typeof fetch,
    );
    await expect(portStream.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "CeidgLookupError",
      code: "response_too_large",
    });
    expect(reads).toBe(2);
    expect(cancelStream).toHaveBeenCalledTimes(1);
  });

  it("times out when the response body stalls mid-stream and cancels the reader", async () => {
    const cancelStream = vi.fn().mockResolvedValue(undefined);
    const port = createCeidgInvoiceDataLookupPort(
      { baseUrl: "https://dane.biznes.gov.pl/api/ceidg/v3", apiToken: "jwt-token", timeoutMs: 30, providerKind: "ceidg_v3" },
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
            cancel: cancelStream,
          }),
        },
      } as unknown as Response)) as unknown as typeof fetch,
    );
    await expect(port.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "CeidgLookupError",
      code: "network_or_timeout",
    });
    expect(cancelStream).toHaveBeenCalledTimes(1);
  });
});
