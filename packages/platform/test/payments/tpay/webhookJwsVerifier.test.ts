import { beforeAll, describe, expect, it, vi } from "vitest";

import { parseX509Certificate, verifyTpayJwsSignature } from "../../../src/payments/tpay/webhookJwsVerifier.js";
import { createTpayJwsFixture } from "./webhookJws.testFixtures.js";

describe("Tpay JWS default crypto", () => {
  let fixture: ReturnType<typeof createTpayJwsFixture>;
  const rawBody = "tr_id=TR-real&tr_status=TRUE&tr_amount=25.99&tr_paid=25.99";
  beforeAll(() => { fixture = createTpayJwsFixture(); });

  it("verifies an actual root-signed leaf and detached RSA signature", async () => {
    const resolveCertificate = vi.fn(async () => fixture.signingCertificatePem);
    await expect(verifyTpayJwsSignature({ rawBody, signatureHeader: fixture.signature(rawBody),
      rootCertificatePem: fixture.rootCertificatePem, resolveCertificate })).resolves.toBe(true);
    expect(resolveCertificate).toHaveBeenCalledExactlyOnceWith("https://secure.sandbox.tpay.com/x509/test-signing.pem");
  });

  it.each(["root", "body", "signature", "header"] as const)("rejects changed %s with real crypto", async (changed) => {
    const signatureHeader = fixture.signature(rawBody);
    const parts = signatureHeader.split(".");
    if (changed === "signature") parts[2] = Buffer.alloc(256, 1).toString("base64url");
    if (changed === "header") parts[0] = Buffer.from(JSON.stringify({
      alg: "RS256", x5u: "https://secure.sandbox.tpay.com/x509/changed.pem",
    })).toString("base64url");
    const resolveCertificate = vi.fn(async () => fixture.signingCertificatePem);
    await expect(verifyTpayJwsSignature({
      rawBody: changed === "body" ? rawBody.replace("25.99", "26.00") : rawBody,
      signatureHeader: parts.join("."), resolveCertificate,
      rootCertificatePem: changed === "root" ? fixture.signingCertificatePem : fixture.rootCertificatePem,
    })).resolves.toBe(false);
    expect(resolveCertificate).toHaveBeenCalledTimes(1);
  });

  it("refuses a genuinely signed forbidden x5u before certificate resolution", async () => {
    const resolveCertificate = vi.fn(async () => fixture.signingCertificatePem);
    await expect(verifyTpayJwsSignature({ rawBody,
      signatureHeader: fixture.signature(rawBody, "https://forbidden.example.test/signer.pem"),
      rootCertificatePem: fixture.rootCertificatePem, resolveCertificate })).resolves.toBe(false);
    expect(resolveCertificate).not.toHaveBeenCalled();
  });

  it("rejects expired or not-yet-valid signing and root certificates", async () => {
    const expiredSigningFixture = createTpayJwsFixture(10, 1);
    const expiredRootFixture = createTpayJwsFixture(1, 10);
    const shortLeaf = parseX509Certificate(expiredSigningFixture.signingCertificatePem);
    const shortRoot = parseX509Certificate(expiredRootFixture.rootCertificatePem);

    const nowSpy = vi.spyOn(Date, "now");
    try {
      // Signing certificate expired while root certificate is still valid
      nowSpy.mockReturnValue(shortLeaf.validToDate.getTime() + 1_000);
      await expect(verifyTpayJwsSignature({
        rawBody,
        signatureHeader: expiredSigningFixture.signature(rawBody),
        rootCertificatePem: expiredSigningFixture.rootCertificatePem,
        resolveCertificate: async () => expiredSigningFixture.signingCertificatePem,
      })).resolves.toBe(false);

      // Root certificate expired while signing certificate is still valid
      nowSpy.mockReturnValue(shortRoot.validToDate.getTime() + 1_000);
      await expect(verifyTpayJwsSignature({
        rawBody,
        signatureHeader: expiredRootFixture.signature(rawBody),
        rootCertificatePem: expiredRootFixture.rootCertificatePem,
        resolveCertificate: async () => expiredRootFixture.signingCertificatePem,
      })).resolves.toBe(false);

      // Not-yet-valid certificates (clock before validFromDate)
      nowSpy.mockReturnValue(Math.min(shortLeaf.validFromDate.getTime(), shortRoot.validFromDate.getTime()) - 1_000);
      await expect(verifyTpayJwsSignature({
        rawBody,
        signatureHeader: expiredSigningFixture.signature(rawBody),
        rootCertificatePem: expiredSigningFixture.rootCertificatePem,
        resolveCertificate: async () => expiredSigningFixture.signingCertificatePem,
      })).resolves.toBe(false);
      await expect(verifyTpayJwsSignature({
        rawBody,
        signatureHeader: expiredRootFixture.signature(rawBody),
        rootCertificatePem: expiredRootFixture.rootCertificatePem,
        resolveCertificate: async () => expiredRootFixture.signingCertificatePem,
      })).resolves.toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("Tpay JWS verifier", () => {
  it("verifies detached payload signatures with allowed x5u", async () => {
    const header = base64Url(JSON.stringify({ x5u: "https://secure.sandbox.tpay.com/x509/notifications-jws.pem" }));
    const signature = base64Url("signature");
    const verifyDetachedSignature = vi.fn(() => true);

    await expect(verifyTpayJwsSignature({
      rawBody: "tr_id=TR-123&tr_status=true",
      signatureHeader: `${header}..${signature}`,
      resolveCertificate: async () => "SIGNING CERT",
      rootCertificatePem: "ROOT CERT",
      verifyCertificateChain: () => true,
      verifyDetachedSignature,
    })).resolves.toBe(true);

    expect(verifyDetachedSignature).toHaveBeenCalledWith({
      signingInput: `${header}.${base64Url("tr_id=TR-123&tr_status=true")}`,
      signature: Buffer.from("signature"),
      signingCertificatePem: "SIGNING CERT",
    });
  });

  it("rejects missing headers and non-Tpay certificate URLs before fetching certificates", async () => {
    const resolveCertificate = vi.fn(async () => "SIGNING CERT");
    const badHeader = base64Url(JSON.stringify({ x5u: "https://evil.example/cert.pem" }));

    await expect(verifyTpayJwsSignature({
      rawBody: "tr_id=TR-123",
      signatureHeader: undefined,
      resolveCertificate,
      rootCertificatePem: "ROOT CERT",
    })).resolves.toBe(false);

    await expect(verifyTpayJwsSignature({
      rawBody: "tr_id=TR-123",
      signatureHeader: `${badHeader}..${base64Url("signature")}`,
      resolveCertificate,
      rootCertificatePem: "ROOT CERT",
    })).resolves.toBe(false);

    expect(resolveCertificate).not.toHaveBeenCalled();
  });

  it("rejects malformed detached JWS structure and non-canonical x5u URLs before fetching certificates", async () => {
    const validHeader = base64Url(JSON.stringify({ x5u: "https://secure.sandbox.tpay.com/x509/notifications-jws.pem" }));
    const sig = base64Url("signature");
    const resolveCertificate = vi.fn(async () => "SIGNING CERT");

    for (const malformedHeader of [
      `${validHeader}.unexpected-payload.${sig}`,
      `${validHeader}..${sig}.extra`,
      `${validHeader}.${sig}`,
    ]) {
      await expect(verifyTpayJwsSignature({
        rawBody: "tr_id=TR-123",
        signatureHeader: malformedHeader,
        resolveCertificate,
        rootCertificatePem: "ROOT CERT",
        verifyCertificateChain: () => true,
        verifyDetachedSignature: () => true,
      })).resolves.toBe(false);
    }

    for (const trickyUrl of [
      "https://secure.sandbox.tpay.com/x509/../other/cert.pem",
      "https://secure.sandbox.tpay.com/x509evil/cert.pem",
      "https://secure.sandbox.tpay.com/x509/",
      "https://secure.sandbox.tpay.com@evil.example/x509/cert.pem",
      "https://secure.sandbox.tpay.com/x509/cert.pem?redirect=https://evil.example",
      "https://secure.sandbox.tpay.com/x509/cert.pem?",
      "https://secure.sandbox.tpay.com/x509/cert.pem#frag",
      "https://secure.sandbox.tpay.com/x509/cert.pem#",
      "https://secure.sandbox.tpay.com/x509/..%2fother/cert.pem",
      "https://secure.sandbox.tpay.com/x509/..%2\tfother/cert.pem",
      "https://secure.sandbox.tpay.com/x509/..%5cother/cert.pem",
      "https://secure.sandbox.tpay.com/x509/..%5\rcother/cert.pem",
      "https://secure.sandbox.tpay.com/x509/cert.pem\n",
      "http://secure.sandbox.tpay.com/x509/cert.pem",
    ]) {
      const header = base64Url(JSON.stringify({ x5u: trickyUrl }));
      await expect(verifyTpayJwsSignature({
        rawBody: "tr_id=TR-123",
        signatureHeader: `${header}..${sig}`,
        allowedX5uPrefix: "https://secure.sandbox.tpay.com/x509",
        resolveCertificate,
        rootCertificatePem: "ROOT CERT",
        verifyCertificateChain: () => true,
        verifyDetachedSignature: () => true,
      })).resolves.toBe(false);
    }

    expect(resolveCertificate).not.toHaveBeenCalled();

    const canonicalizeHeader = base64Url(JSON.stringify({ x5u: "https://secure.sandbox.tpay.com/x509/sub/../cert.pem" }));
    await expect(verifyTpayJwsSignature({
      rawBody: "tr_id=TR-123",
      signatureHeader: `${canonicalizeHeader}..${sig}`,
      allowedX5uPrefix: "https://secure.sandbox.tpay.com/x509",
      resolveCertificate,
      rootCertificatePem: "ROOT CERT",
      verifyCertificateChain: () => true,
      verifyDetachedSignature: () => true,
    })).resolves.toBe(true);
    expect(resolveCertificate).toHaveBeenCalledExactlyOnceWith("https://secure.sandbox.tpay.com/x509/cert.pem");
  });

  it("returns false instead of throwing when default detached verification receives a malformed PEM", async () => {
    const validHeader = base64Url(JSON.stringify({ x5u: "https://secure.sandbox.tpay.com/x509/notifications-jws.pem" }));
    await expect(verifyTpayJwsSignature({
      rawBody: "tr_id=TR-123",
      signatureHeader: `${validHeader}..${base64Url("signature")}`,
      resolveCertificate: async () => "NOT A VALID PEM",
      rootCertificatePem: "ROOT CERT",
      verifyCertificateChain: () => true,
    })).resolves.toBe(false);
  });

  it("caches parsed X509Certificate instances by PEM", () => {
    const fixture = createTpayJwsFixture();
    const first = parseX509Certificate(fixture.signingCertificatePem);
    const second = parseX509Certificate(fixture.signingCertificatePem);
    expect(second).toBe(first);
  });
});

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
