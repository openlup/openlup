import { describe, expect, it, vi } from "vitest";

import {
  createMfVatInvoiceDataLookupPort,
  mapMfVatLookupResponse,
  readMfVatLookupConfig,
} from "./invoiceDataLookupClient.js";

const request = { taxId: "1234563218", country: "PL" as const, providerKind: "mf_vat" };

describe("MF VAT invoice data lookup client", () => {
  it("uses the public MF VAT API defaults without secrets", () => {
    expect(readMfVatLookupConfig({})).toMatchObject({
      baseUrl: "https://wl-api.mf.gov.pl",
      timeoutMs: 5000,
      providerKind: "mf_vat_whitelist",
    });
  });

  it("maps a complete MF whitelist response to the provider-neutral contract", () => {
    const mapped = mapMfVatLookupResponse({
      result: {
        subject: {
          name: '"Example Company" SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ',
          nip: "1234563218",
          statusVat: "Czynny",
          regon: "123456789",
          workingAddress: "Example Street 11, 32-091 Example City",
        },
      },
    }, request);

    expect(mapped).toMatchObject({
      status: "found",
      providerKind: "mf_vat_whitelist",
      taxId: "1234563218",
      legalName: '"Example Company" SPÓŁKA Z OGRANICZONĄ ODPOWIEDZIALNOŚCIĄ',
      regon: "123456789",
      vatStatus: "active",
      address: {
        line1: "Example Street 11",
        postalCode: "32-091",
        city: "Example City",
        country: "PL",
      },
    });
    expect(mapped.evidenceHash).toMatch(/^sha256:/);
  });

  it("fails closed when MF response has no complete company address", () => {
    expect(mapMfVatLookupResponse({
      result: {
        subject: {
          name: "Missing Address Sp. z o.o.",
          statusVat: "Czynny",
        },
      },
    }, request)).toMatchObject({
      status: "not_found",
      legalName: null,
      address: null,
    });
  });

  it("calls the MF endpoint with canonical NIP and current date", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        result: {
          subject: {
            name: "Example Company Sp. z o.o.",
            statusVat: "Czynny",
            workingAddress: "Example Street 11, 32-091 Example City",
          },
        },
      }),
    } as Response));
    const port = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 1000,
      providerKind: "mf_vat_whitelist",
    }, fetchImpl as unknown as typeof fetch);

    await expect(port.lookupInvoiceData(request)).resolves.toMatchObject({ status: "found" });
    const calledUrl = fetchImpl.mock.calls[0]?.[0];
    expect(String(calledUrl)).toMatch(/^https:\/\/wl-api\.example\.test\/api\/search\/nip\/1234563218\?date=\d{4}-\d{2}-\d{2}$/);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
        headers: { Accept: "application/json" },
      }),
    );
  });

  it("percent-encodes taxId in the MF request path", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request) => new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const port = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 1000,
      providerKind: "mf_vat_whitelist",
    }, fetchImpl as unknown as typeof fetch);

    await port.lookupInvoiceData({ ...request, taxId: "1234563218/../other?x=1" });
    const calledUrl = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(calledUrl.pathname).toBe("/api/search/nip/1234563218%2F..%2Fother%3Fx%3D1");
    expect(calledUrl.searchParams.has("x")).toBe(false);
  });

  it("refuses 302 redirects without following and cancels the response body", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: "https://redirect.example.test/nip" }),
      body: { cancel },
    } as unknown as Response));
    const port = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 1000,
      providerKind: "mf_vat_whitelist",
    }, fetchImpl as unknown as typeof fetch);

    await expect(port.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "MfVatLookupError",
      code: "http_302",
      status: 302,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: "manual" }));
  });

  it("rejects oversized responses early via Content-Length and streaming cap", async () => {
    const cancelHeader = vi.fn().mockResolvedValue(undefined);
    const portHeader = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 1000,
      providerKind: "mf_vat_whitelist",
    }, vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(512 * 1024 + 1) }),
      body: { cancel: cancelHeader },
    } as unknown as Response)) as unknown as typeof fetch);
    await expect(portHeader.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "MfVatLookupError",
      code: "response_too_large",
    });
    expect(cancelHeader).toHaveBeenCalledTimes(1);

    const cancelStream = vi.fn().mockResolvedValue(undefined);
    let reads = 0;
    const portStream = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 1000,
      providerKind: "mf_vat_whitelist",
    }, vi.fn(async () => ({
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
    } as unknown as Response)) as unknown as typeof fetch);
    await expect(portStream.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "MfVatLookupError",
      code: "response_too_large",
    });
    expect(reads).toBe(2);
    expect(cancelStream).toHaveBeenCalledTimes(1);
  });

  it("times out when the response body stalls mid-stream and cancels the reader", async () => {
    const cancelStream = vi.fn().mockResolvedValue(undefined);
    const port = createMfVatInvoiceDataLookupPort({
      baseUrl: "https://wl-api.example.test",
      timeoutMs: 30,
      providerKind: "mf_vat_whitelist",
    }, vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
          cancel: cancelStream,
        }),
      },
    } as unknown as Response)) as unknown as typeof fetch);

    await expect(port.lookupInvoiceData(request)).rejects.toMatchObject({
      name: "MfVatLookupError",
      code: "network_or_timeout",
    });
    expect(cancelStream).toHaveBeenCalledTimes(1);
  });
});
