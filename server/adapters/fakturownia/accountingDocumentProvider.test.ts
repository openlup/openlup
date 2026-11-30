import { describe, expect, it, vi } from "vitest";
import { createFakturowniaAccountingDocumentProvider } from "./accountingDocumentProvider.js";
import { createFakturowniaClient as createAccountingHttpClient } from "../../infra/fakturownia/client.js";

describe("accounting document provider adapter", () => {
  it("recovers an accepted invoice before retrying the provider create", async () => {
    const accepted = {
      providerInvoiceId: "invoice-1",
      providerInvoiceNumber: "FV/1/2026",
      raw: { id: 1 },
    };
    const client = clientStub({
      createInvoice: vi.fn(async () => accepted),
      findInvoiceByOid: vi.fn(async () => accepted),
    });
    const provider = createFakturowniaAccountingDocumentProvider(client);
    expect(provider).not.toHaveProperty("sendInvoiceEmail");

    await expect(provider.createInvoice(invoiceSnapshot(), {
      recoveryLookupRequired: false,
    })).resolves.toEqual(accepted);
    await expect(provider.createInvoice(invoiceSnapshot(), {
      recoveryLookupRequired: true,
    })).resolves.toEqual(accepted);

    expect(client.createInvoice).toHaveBeenCalledTimes(1);
    expect(client.findInvoiceByOid).toHaveBeenCalledOnce();
    expect(client.findInvoiceByOid).toHaveBeenCalledWith("ORDER-1");
  });

  it("creates once after a recovery lookup proves the OID is absent", async () => {
    const client = clientStub({ findInvoiceByOid: vi.fn(async () => null) });
    const provider = createFakturowniaAccountingDocumentProvider(client);

    await provider.createInvoice(invoiceSnapshot(), {
      recoveryLookupRequired: true,
    });

    expect(client.findInvoiceByOid).toHaveBeenCalledOnce();
    expect(client.createInvoice).toHaveBeenCalledOnce();
    expect(client.createInvoice).toHaveBeenCalledWith(expect.objectContaining({
      invoice: expect.objectContaining({ oid: "ORDER-1", oid_unique: "yes" }),
    }));
  });

  it("does not POST when a recovery lookup is unavailable", async () => {
    const client = clientStub({
      findInvoiceByOid: vi.fn(async () => {
        throw new Error("fakturownia_request_failed:503");
      }),
    });
    const provider = createFakturowniaAccountingDocumentProvider(client);

    await expect(provider.createInvoice(invoiceSnapshot(), {
      recoveryLookupRequired: true,
    })).rejects.toThrow("fakturownia_request_failed:503");
    expect(client.createInvoice).not.toHaveBeenCalled();
  });

  it("builds correction-to-zero requests through the correction API", async () => {
    const client = {
      createInvoice: vi.fn(),
      findInvoiceByOid: vi.fn(),
      createCorrection: vi.fn(async (payload: unknown) => ({
        providerInvoiceId: "correction-1",
        providerInvoiceNumber: "KOR/1/2026",
        raw: { payload },
      })),
      sendInvoiceEmail: vi.fn(),
      downloadInvoicePdf: vi.fn(),
      downloadKsefAttachment: vi.fn(),
      getInvoiceKsefStatus: vi.fn(),
    };
    const provider = createFakturowniaAccountingDocumentProvider(client);

    await expect(provider.createFullCorrection({
      orderRef: "ORDER-1",
      issueDate: "2026-06-26",
      currency: "PLN",
      buyer: {
        name: "Buyer",
        email: "buyer@example.test",
        taxId: null,
        address: { line1: "ul. Prosta 1", postalCode: "00-001", city: "Warszawa", country: "PL" },
      },
      documentKind: "b2c_named",
      governmentClearanceRequired: false,
      // Line totals mirror the corrected document; the reconciled
      // totalGrossMinor wins over any unit-derived value.
      lines: [{
        name: "Food",
        quantity: 2,
        unitNetMinor: 500,
        unitGrossMinor: 540,
        totalNetMinor: 1000,
        totalGrossMinor: 1080,
        vatRate: "8",
      }],
    }, {
      correctionReason: "order_refunded",
      correctedProviderInvoiceId: "fv-1",
    })).resolves.toMatchObject({
      providerInvoiceId: "correction-1",
      providerInvoiceNumber: "KOR/1/2026",
    });

    expect(client.createCorrection).toHaveBeenCalledWith({
      invoice: expect.objectContaining({
        from_invoice_id: "fv-1",
        invoice_id: "fv-1",
        correction_reason: "order_refunded",
        buyer_name: "Buyer",
        buyer_email: "buyer@example.test",
        buyer_street: "ul. Prosta 1",
        buyer_post_code: "00-001",
        buyer_city: "Warszawa",
        buyer_country: "PL",
        positions: [expect.objectContaining({
          quantity: -2,
          total_price_gross: -10.8,
          correction_before_attributes: expect.objectContaining({ quantity: 2, total_price_gross: 10.8 }),
          correction_after_attributes: expect.objectContaining({ quantity: 0, total_price_gross: 0 }),
        })],
      }),
    });
    expect(client.createInvoice).not.toHaveBeenCalled();
  });

  it("derives correction-before totals from unit price times quantity for legacy lines", async () => {
    const client = {
      createInvoice: vi.fn(),
      findInvoiceByOid: vi.fn(),
      createCorrection: vi.fn(async () => ({
        providerInvoiceId: "correction-2",
        providerInvoiceNumber: "KOR/2/2026",
        raw: {},
      })),
      sendInvoiceEmail: vi.fn(),
      downloadInvoicePdf: vi.fn(),
      downloadKsefAttachment: vi.fn(),
      getInvoiceKsefStatus: vi.fn(),
    };
    const provider = createFakturowniaAccountingDocumentProvider(client);

    await provider.createFullCorrection({
      orderRef: "ORDER-2",
      issueDate: "2026-07-13",
      currency: "PLN",
      buyer: { name: "Buyer", email: "buyer@example.test", taxId: null },
      documentKind: "b2c_named",
      governmentClearanceRequired: false,
      lines: [{ name: "Food", quantity: 3, unitNetMinor: 1241, unitGrossMinor: 1340, vatRate: "8" }],
    }, {
      correctionReason: "order_refunded",
      correctedProviderInvoiceId: "fv-2",
    });

    expect(client.createCorrection).toHaveBeenCalledWith(expect.objectContaining({
      invoice: expect.objectContaining({
        positions: [expect.objectContaining({
          quantity: -3,
          total_price_gross: -40.2,
          correction_before_attributes: expect.objectContaining({ quantity: 3, total_price_gross: 40.2 }),
        })],
      }),
    }));
  });
});

describe("accounting HTTP client transport hardening", () => {
  const config = {
    baseUrl: "https://accounting.example.test",
    apiToken: "secret-accounting-token-999",
    timeoutMs: 25,
  };

  it("keeps timeout active through a stalled JSON response body read", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

    const client = createAccountingHttpClient(config, fetchImpl);
    await expect(client.findInvoiceByOid("ORDER-1")).rejects.toThrow("accounting_request_timeout");
    expect(cancelled).toBe(true);
  });

  it("sets redirect: manual and rejects HTTP 302 without following on JSON and binary calls", async () => {
    let jsonCancelled = false;
    let pdfCancelled = false;
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: "https://evil.example.test/steal" }),
        body: { cancel: vi.fn(async () => { jsonCancelled = true; }) },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: "https://evil.example.test/steal.pdf" }),
        body: { cancel: vi.fn(async () => { pdfCancelled = true; }) },
      }) as unknown as typeof fetch;

    const client = createAccountingHttpClient(config, fetchImpl);
    await expect(client.findInvoiceByOid("ORDER-1")).rejects.toThrow("accounting_redirect_refused:302");
    await expect(client.downloadInvoicePdf("123")).rejects.toThrow("accounting_binary_redirect_refused:302");
    expect(jsonCancelled).toBe(true);
    expect(pdfCancelled).toBe(true);
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("rejects oversized streaming JSON and binary bodies before buffering the entire stream", async () => {
    let jsonChunksPulled = 0;
    let jsonCancelled = false;
    const jsonStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        jsonChunksPulled += 1;
        controller.enqueue(new Uint8Array(256 * 1024));
      },
      cancel() {
        jsonCancelled = true;
      },
    });
    let pdfChunksPulled = 0;
    let pdfCancelled = false;
    const pdfStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pdfChunksPulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        pdfCancelled = true;
      },
    });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(jsonStream, { status: 200 }))
      .mockResolvedValueOnce(new Response(pdfStream, { status: 200 })) as unknown as typeof fetch;

    const client = createAccountingHttpClient({ ...config, timeoutMs: 2_000 }, fetchImpl);
    await expect(client.findInvoiceByOid("ORDER-1")).rejects.toThrow("accounting_response_too_large");
    expect(jsonCancelled).toBe(true);
    expect(jsonChunksPulled).toBeLessThanOrEqual(6);

    await expect(client.downloadInvoicePdf("123")).rejects.toThrow("accounting_binary_response_too_large");
    expect(pdfCancelled).toBe(true);
    expect(pdfChunksPulled).toBeLessThanOrEqual(7);
  });

  it("redacts api_token from HTTP error bodies and thrown transport errors", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(
        `failed for https://accounting.example.test/invoices.json?api_token=${config.apiToken} raw=${config.apiToken}`,
        { status: 500 },
      ))
      .mockRejectedValueOnce(new Error(
        `connect ECONNREFUSED https://accounting.example.test/invoices/123.pdf?api_token=${config.apiToken}`,
      )) as unknown as typeof fetch;

    const client = createAccountingHttpClient({ ...config, timeoutMs: 2_000 }, fetchImpl);
    const jsonError = await client.findInvoiceByOid("ORDER-1").catch((err: unknown) => err);
    expect(jsonError).toBeInstanceOf(Error);
    expect((jsonError as Error).message).not.toContain(config.apiToken);
    expect((jsonError as Error).message).toContain("[redacted]");

    const binaryError = await client.downloadInvoicePdf("123").catch((err: unknown) => err);
    expect(binaryError).toBeInstanceOf(Error);
    expect((binaryError as Error).message).not.toContain(config.apiToken);
    expect((binaryError as Error).message).toContain("[redacted]");
  });
});

function invoiceSnapshot() {
  return {
    orderRef: "ORDER-1",
    issueDate: "2026-07-16",
    currency: "PLN",
    buyer: { name: "Buyer", email: "buyer@example.test", taxId: null },
    lines: [{ name: "Food", quantity: 1, unitNetMinor: 1000, unitGrossMinor: 1080, vatRate: "8" }],
  };
}

function clientStub(overrides: Record<string, unknown> = {}) {
  return {
    createInvoice: vi.fn(async () => ({
      providerInvoiceId: "invoice-created",
      providerInvoiceNumber: "FV/CREATED/2026",
      raw: {},
    })),
    findInvoiceByOid: vi.fn(async () => null),
    createCorrection: vi.fn(),
    sendInvoiceEmail: vi.fn(),
    downloadInvoicePdf: vi.fn(),
    downloadKsefAttachment: vi.fn(),
    getInvoiceKsefStatus: vi.fn(),
    ...overrides,
  };
}
