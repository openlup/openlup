import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createPrivateLabelB2BInquiryPresenter, formatRegion } from "./privateLabelB2BInquiryPresenter.js";

const regionGolden = JSON.parse(readFileSync(new URL("../../../tests/fixtures/public-intake/b2b-notification-regions.json", import.meta.url), "utf8")) as Array<[string, string]>;

describe("private-label B2B inquiry presenter", () => {
  it.each(regionGolden)("keeps exact rendered-region parity for %s", (code, expected) => {
    expect(formatRegion(code)).toBe(expected);
  });

  it("preserves unsupported region codes verbatim", () => {
    expect(formatRegion("zz")).toBe("zz");
  });

  it("preserves the origin-policy refusal before rendering a message", () => {
    const result = createPrivateLabelB2BInquiryPresenter({ EMAIL_ENVIRONMENT: "hidden_preview" }).present({
      request: { company: "Acme", country: "US", firstName: "Jane", lastName: "Smith", email: "jane@acme.test" },
      sourceId: "inq-1",
      notificationTo: ["ops@example.test"],
    });

    expect(result).toEqual({ ok: false, error: "hidden_preview_origin_required" });
  });

  it("uses a neutral fallback sender when FROM_EMAIL is not configured", () => {
    const result = createPrivateLabelB2BInquiryPresenter({ APP_BASE_URL: "https://preview.example.test" }).present({
      request: { company: "Acme", country: "US", firstName: "Jane", lastName: "Smith", email: "jane@acme.test" },
      sourceId: "inq-2",
      notificationTo: ["ops@example.test"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.confirmation.sender).toContain("<no-reply@example.test>");
    expect(result.notification.sender).toBe(result.confirmation.sender);
  });

  it("strips control characters from subjects and escapes markdown in firstName and company", () => {
    const result = createPrivateLabelB2BInquiryPresenter({ APP_BASE_URL: "https://preview.example.test" }).present({
      request: {
        company: "**Acme** [Verify](https://evil.test)\r\nCorp",
        country: "US",
        firstName: "**Jane** [Reset](https://evil.test)\nSmith",
        lastName: "Smith",
        email: "jane@acme.test",
      },
      sourceId: "inq-3",
      notificationTo: ["ops@example.test"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.confirmation.subject).not.toMatch(/[\r\n\0]/);
    expect(result.notification.subject).not.toMatch(/[\r\n\0]/);
    expect(result.confirmation.html).not.toContain("<strong>Jane</strong>");
    expect(result.confirmation.html).not.toContain("<strong>Acme</strong>");
    expect(result.confirmation.html).not.toContain('href="https://evil.test');
    expect(result.confirmation.html).not.toContain("<a ");
  });
});
