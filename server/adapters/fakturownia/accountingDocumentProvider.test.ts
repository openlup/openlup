import { describe, expect, it, vi } from "vitest";
import { createFakturowniaAccountingDocumentProvider } from "./accountingDocumentProvider.js";
import {
  createFakturowniaClient as createAccountingHttpClient,
  type FakturowniaClient,
} from "../../infra/fakturownia/client.js";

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

  it("recovers corrections by short correctionOid or full correctionRef and enforces oid_unique on create", async () => {
    const findInvoiceByOid = vi.fn<FakturowniaClient["findInvoiceByOid"]>(async () => null);
    const createCorrection = vi.fn<FakturowniaClient["createCorrection"]>(async () => ({
      providerInvoiceId: "corr-new",
      providerInvoiceNumber: "KOR/NEW/2024",
      raw: { id: "corr-new", kind: "correction", from_invoice_id: "fv-1" },
    }));
    const client = clientStub({ findInvoiceByOid, createCorrection });
    const provider = createFakturowniaAccountingDocumentProvider(client);
    const correctionRef = "accounting-correction:00000000-0000-4000-8000-000000000001";
    const correctionOid = "cor-1234567890abcdef1234567890abcdef1234";

    await provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "order_refunded",
      correctedProviderInvoiceId: "fv-1",
      correctionRef,
      correctionOid,
      recoveryLookupRequired: false,
    });
    expect(findInvoiceByOid).not.toHaveBeenCalled();
    expect(createCorrection).toHaveBeenCalledWith({
      invoice: expect.objectContaining({
        kind: "correction",
        from_invoice_id: "fv-1",
        oid: correctionOid,
        oid_unique: "yes",
      }),
    });

    const recoveredFullRef = {
      providerInvoiceId: "corr-legacy",
      providerInvoiceNumber: "KOR/LEGACY/2024",
      raw: { id: "corr-legacy", oid: correctionRef, kind: "correction", from_invoice_id: "fv-1" },
    };
    createCorrection.mockClear();
    findInvoiceByOid.mockResolvedValueOnce(null).mockResolvedValueOnce(recoveredFullRef);
    await expect(provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "order_refunded",
      correctedProviderInvoiceId: "fv-1",
      correctionRef,
      correctionOid,
      recoveryLookupRequired: true,
    })).resolves.toEqual(recoveredFullRef);
    expect(findInvoiceByOid).toHaveBeenNthCalledWith(1, correctionOid, "correction");
    expect(findInvoiceByOid).toHaveBeenNthCalledWith(2, correctionRef, "correction");
    expect(createCorrection).not.toHaveBeenCalled();

    const recover = () => provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "order_refunded", correctedProviderInvoiceId: "fv-1", correctionRef, correctionOid, recoveryLookupRequired: true,
    });
    await expect(recover()).rejects.toThrow("accounting_correction_recovery_unknown");
    findInvoiceByOid.mockResolvedValueOnce({ ...recoveredFullRef, raw: { kind: "correction" } });
    await expect(recover()).rejects.toThrow("accounting_correction_parent_mismatch");
    findInvoiceByOid.mockResolvedValueOnce({ ...recoveredFullRef, raw: { ...recoveredFullRef.raw, oid: correctionOid } })
      .mockResolvedValueOnce({ ...recoveredFullRef, providerInvoiceId: "conflicting", raw: { ...recoveredFullRef.raw, id: "conflicting" } });
    await expect(recover()).rejects.toThrow("accounting_correction_recovery_unknown");
    findInvoiceByOid.mockResolvedValueOnce({ ...recoveredFullRef, raw: { ...recoveredFullRef.raw, oid: correctionOid } })
      .mockResolvedValueOnce({ ...recoveredFullRef, providerInvoiceNumber: "different" });
    await expect(recover()).rejects.toThrow("accounting_correction_recovery_unknown");
    expect(createCorrection).not.toHaveBeenCalled();

    findInvoiceByOid.mockResolvedValueOnce({
      providerInvoiceId: "corr-wrong-parent",
      providerInvoiceNumber: "KOR/WRONG/2024",
      raw: { id: 12, kind: "correction", from_invoice_id: "fv-other" },
    });
    await expect(provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "order_refunded",
      correctedProviderInvoiceId: "fv-1",
      correctionRef,
      correctionOid,
      recoveryLookupRequired: true,
    })).rejects.toThrow("accounting_correction_parent_mismatch");
    expect(createCorrection).not.toHaveBeenCalled();
  });
});

describe("accounting HTTP client transport hardening", () => {
  const config = {
    baseUrl: "https://accounting.example.test",
    apiToken: "secret-accounting-token-999",
    timeoutMs: 25,
  };

  it.each([false, true])("checks each correction receipt against its own request (recovery %s)", async recoveryLookupRequired => {
    const options = { correctionReason: "full", correctedProviderInvoiceId: "fv-1", correctionRef: "original", correctionOid: "short", recoveryLookupRequired };
    const snapshot = invoiceSnapshot();
    const receipt = { id: 42, oid: "short", kind: "correction", currency: snapshot.currency, invoice_id: "fv-1", from_invoice_id: "fv-1", price_gross: "-10.80" };
    const send = async (extra: Record<string, unknown>) => {
      const row = { ...receipt, ...extra };
      const fetchImpl = vi.fn(async () => Response.json([]))
        .mockResolvedValueOnce(Response.json(recoveryLookupRequired ? [row] : row));
      const provider = createFakturowniaAccountingDocumentProvider(createAccountingHttpClient(config, fetchImpl));
      try {
        return await provider.correctionRecovery!.createFullCorrection(snapshot, options);
      } finally {
        if (!recoveryLookupRequired) expect(fetchImpl).toHaveBeenCalledOnce();
      }
    };
    for (const extra of [
      { from_invoice_id: "other" }, { invoice_id: "other" }, { kind: "vat" }, { currency: "USD" },
      { id: "fv-1" }, { price_gross: "-5.00" }, { price_gross: 10.8 }, { price_gross: "-10.801" },
      { price_gross: null }, { oid: "different" },
    ]) {
      await expect(send(extra)).rejects.toMatchObject({ kind: "blocked" });
    }
    await expect(send({})).resolves.toMatchObject({ providerInvoiceId: "42" });
    await expect(send({ price_gross: -10.8 })).resolves.toMatchObject({ providerInvoiceId: "42" });
  });

  it.each([false, true])("retains a partial credit without an ID before sparse recovery (lookup %s)", async recoveryLookupRequired => {
    const row = { oid: "short", kind: "correction", from_invoice_id: "fv-1" };
    const partial = { ...row, price_gross: "-5.00" };
    const fetchImpl = vi.fn(async () => Response.json([]))
      .mockResolvedValueOnce(Response.json(recoveryLookupRequired ? [partial] : partial))
      .mockResolvedValueOnce(Response.json([{ ...row, id: 42 }]));
    const provider = createFakturowniaAccountingDocumentProvider(createAccountingHttpClient(config, fetchImpl));
    const send = (lookup: boolean) => provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "full", correctedProviderInvoiceId: "fv-1", correctionRef: "original",
      correctionOid: "short", recoveryLookupRequired: lookup,
    });
    await expect(send(recoveryLookupRequired)).rejects.toMatchObject({ kind: "blocked", message: "accounting_correction_amount_mismatch" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("checks the selected credit against the original JSON number before rounding", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createAccountingHttpClient(config, fetchImpl);
    const provider = createFakturowniaAccountingDocumentProvider(client);
    const mismatch = { kind: "blocked", message: "accounting_correction_amount_mismatch" };
    // Response.json would round these literals before the HTTP client could see them.
    const row = (gross: string, id = true) =>
      `{"oid":"original","kind":"correction","invoice_id":"fv-1",${id ? '"id":42,' : ''}"price_gross":${gross}}`;
    const send = (body: string, lookup: boolean) => {
      fetchImpl.mockReset();
      if (lookup) fetchImpl.mockResolvedValueOnce(Response.json([]));
      fetchImpl.mockResolvedValueOnce(new Response(lookup ? `[${body},{"oid":"other","price_gross":-10.80}]` : body));
      return provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
        correctionReason: "full", correctedProviderInvoiceId: "fv-1", correctionRef: "original",
        correctionOid: lookup ? "short" : "original", recoveryLookupRequired: lookup,
      }).finally(() => {
        expect(fetchImpl.mock.calls.map(([, request]) => request?.method)).toEqual(lookup ? ["GET", "GET"] : ["POST"]);
      });
    };
    for (const lookup of [false, true]) {
      await expect(send(row("-10.7999999999999999"), lookup)).rejects.toMatchObject(mismatch);
      await expect(send(row("-10.8000000000000001", false), lookup)).rejects.toMatchObject(mismatch);
      const invalidId = row("-10.7999999999999999").replace('"id":42', '"id":{"toString":1}');
      await expect(send(invalidId, lookup)).rejects.toMatchObject({ kind: "blocked", message: "accounting_correction_recovery_unknown" });
      await expect(send(row("-10800e-3"), lookup)).resolves.toMatchObject({ raw: { price_gross: -10.8 } });
    }
    fetchImpl.mockResolvedValueOnce(new Response(`[${row("-10.7999999999999999")}]`));
    await expect(client.findInvoiceByOid("original")).resolves.toMatchObject({ raw: { price_gross: -10.8 } });
  });

  it("distinguishes a missing ID alone from conflicting facts without leaking the receipt", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ price_gross: "-10.800" }))
      .mockResolvedValueOnce(Response.json({ from_invoice_id: "other" }))
      .mockResolvedValueOnce(Response.json({ price_gross: "-5.00" }));
    const provider = createFakturowniaAccountingDocumentProvider(createAccountingHttpClient(config, fetchImpl));
    const create = () => provider.createFullCorrection!(invoiceSnapshot(), { correctionReason: "full", correctedProviderInvoiceId: "fv-1" });
    await expect(create()).rejects.toThrow("invoice_response_invalid");
    await expect(create()).rejects.toMatchObject({ kind: "blocked", message: "accounting_correction_parent_mismatch" });
    const error = await provider.createInvoice(invoiceSnapshot(), { recoveryLookupRequired: false }).catch(value => value);
    expect(error.message).toContain("invoice_response_invalid");
    expect(error.kind).toBeUndefined();
    expect(JSON.stringify(error)).toBe("{}");
  });

  it("blocks an incomplete legacy lookup only after finding a credit", async () => {
    const row = { id: 1, oid: "short", kind: "correction", invoice_id: "parent" };
    const legacy = { ...row, oid: "original" };
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createFakturowniaAccountingDocumentProvider(createAccountingHttpClient(config, fetchImpl));
    const recover = (first: unknown[], second: Response) => {
      fetchImpl.mockClear().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(second);
      return provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
        correctionReason: "full", correctedProviderInvoiceId: "parent", correctionRef: "original",
        correctionOid: "short", recoveryLookupRequired: true,
      }).finally(() => {
        expect(fetchImpl.mock.calls.map(([, request]) => request?.method)).toEqual(["GET", "GET"]);
      });
    };
    const lost = await recover([], new Response(null, { status: 503 })).catch(error => error);
    expect(lost.message).toContain("503");
    expect(lost.kind).toBeUndefined();
    await expect(recover([row], Response.json([legacy]))).resolves.toMatchObject({ providerInvoiceId: "1" });
    await expect(recover([row], Response.json([{ ...legacy, invoice_id: "other" }]))).rejects
      .toMatchObject({ kind: "blocked", message: "accounting_correction_parent_mismatch" });
    for (const response of [new Response(null, { status: 503 }), new Response("{"), Response.json([{ ...legacy, id: null }])]) {
      await expect(recover([row], response)).rejects.toMatchObject({ kind: "blocked", message: "accounting_correction_recovery_incomplete" });
    }
  });

  it("holds multiple exact matches without a second lookup or create", async () => {
    const row = { id: 1, oid: "short", kind: "correction", invoice_id: "parent" };
    const fetchImpl = vi.fn(async () => Response.json([row, { ...row, id: 2 }]));
    const provider = createFakturowniaAccountingDocumentProvider(createAccountingHttpClient(config, fetchImpl));
    await expect(provider.correctionRecovery!.createFullCorrection(invoiceSnapshot(), {
      correctionReason: "full", correctedProviderInvoiceId: "parent", correctionRef: "original",
      correctionOid: "short", recoveryLookupRequired: true,
    })).rejects.toMatchObject({ kind: "blocked" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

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

  it("scrubs provider responses using a strict non-PII technical allowlist", async () => {
    const providerPayload = {
      id: 42,
      number: "FV/42/2024",
      kind: "vat",
      status: "issued",
      issue_date: "2024-07-16",
      sell_date: "2024-07-16",
      payment_to: "2024-07-30",
      currency: "XTS",
      oid: "ORDER-42",
      from_invoice_id: null,
      correction_reason: null,
      created_at: "2024-07-16T10:00:00Z",
      updated_at: "2024-07-16T10:01:00Z",
      price_net: "100.00",
      price_gross: "108.00",
      price_tax: "8.00",
      gov_status: "accepted",
      gov_id: "KSEF-42",
      api_token: "secret-token",
      token: "public-invoice-token",
      buyer_email: "buyer@example.test",
      buyer_name: "Private Buyer",
      buyer_phone: "+48123456789",
      buyer_mobile_phone: "+48987654321",
      buyer_bank_account: "PL61109010140000071219812874",
      seller_bank_account: "PL00000000000000000000000000",
      buyer_note: "Leave parcel with neighbor",
      internal_note: "payment id: pi_secret",
      description: "Private order note",
      view_url: "https://accounting.example.test/invoice/secret-link",
      payment_url: "https://accounting.example.test/pay/secret-link",
    };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(providerPayload), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(providerPayload), { status: 200 })) as unknown as typeof fetch;

    const client = createAccountingHttpClient({ ...config, timeoutMs: 2_000 }, fetchImpl);
    const created = await client.createInvoice({ invoice: {} });
    expect(created.raw).toEqual({
      id: 42,
      number: "FV/42/2024",
      kind: "vat",
      status: "issued",
      issue_date: "2024-07-16",
      sell_date: "2024-07-16",
      payment_to: "2024-07-30",
      currency: "XTS",
      oid: "ORDER-42",
      from_invoice_id: null,
      correction_reason: null,
      created_at: "2024-07-16T10:00:00Z",
      updated_at: "2024-07-16T10:01:00Z",
      price_net: "100.00",
      price_gross: "108.00",
      price_tax: "8.00",
      gov_status: "accepted",
      gov_id: "KSEF-42",
    });
    for (const forbidden of [
      "api_token",
      "token",
      "buyer_email",
      "buyer_name",
      "buyer_phone",
      "buyer_mobile_phone",
      "buyer_bank_account",
      "seller_bank_account",
      "buyer_note",
      "internal_note",
      "description",
      "view_url",
      "payment_url",
    ]) {
      expect(created.raw).not.toHaveProperty(forbidden);
    }

    const ksefStatus = await client.getInvoiceKsefStatus("42");
    expect(ksefStatus.raw).not.toHaveProperty("buyer_phone");
    expect(ksefStatus.raw).not.toHaveProperty("view_url");
    expect(ksefStatus.raw).toMatchObject({ gov_status: "accepted", gov_id: "KSEF-42" });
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

function clientStub(overrides: Partial<FakturowniaClient> = {}): FakturowniaClient {
  return {
    createInvoice: vi.fn<FakturowniaClient["createInvoice"]>(async () => ({
      providerInvoiceId: "invoice-created",
      providerInvoiceNumber: "FV/CREATED/2026",
      raw: {},
    })),
    findInvoiceByOid: vi.fn<FakturowniaClient["findInvoiceByOid"]>(async () => null),
    createCorrection: vi.fn<FakturowniaClient["createCorrection"]>(),
    sendInvoiceEmail: vi.fn<FakturowniaClient["sendInvoiceEmail"]>(),
    downloadInvoicePdf: vi.fn<FakturowniaClient["downloadInvoicePdf"]>(),
    downloadKsefAttachment: vi.fn<FakturowniaClient["downloadKsefAttachment"]>(),
    getInvoiceKsefStatus: vi.fn<FakturowniaClient["getInvoiceKsefStatus"]>(),
    ...overrides,
  };
}
