import { describe, expect, it } from "vitest";

import { redactSensitiveText, safeMessage } from "./safeMessage.js";

describe("safeMessage", () => {
  it("redacts database URLs, bearer tokens, query secrets, provider keys, and emails", () => {
    const pgUrl = ["postgres://admin", "s3cr3t@db.example:5432/app?sslmode=require"].join(":");
    const pgAlt = ["postgresql://u", "p@host.example/db"].join(":");
    const bearer = ["Bearer", "super-secret-tok"].join(" ");
    const reKey = ["re", "12345_abc"].join("_");
    const skLive = ["sk", "live", "999_xyz"].join("_");
    const skTest = ["sk", "test", "888_abc"].join("_");
    const whsecSimple = ["whsec", "777_def"].join("_");
    const whsecB64 = ["whsec", "abc+def/ghi=="].join("_");
    const raw = [
      `connect failed ${pgUrl}`,
      `alt ${pgAlt}`,
      `auth ${bearer}`,
      "query api_token=xyz123&token=tok987&key=key654",
      `keys ${reKey} ${skLive} ${skTest} ${whsecSimple} ${whsecB64}`,
      "user alice.smith+tag@example.com",
    ].join(" | ");

    const out = redactSensitiveText(raw);

    expect(out).not.toContain("admin:s3cr3t");
    expect(out).not.toContain("u:p@host.example");
    expect(out).not.toContain("super-secret-tok");
    expect(out).not.toContain("xyz123");
    expect(out).not.toContain("tok987");
    expect(out).not.toContain("key654");
    expect(out).not.toContain(reKey);
    expect(out).not.toContain(skLive);
    expect(out).not.toContain(skTest);
    expect(out).not.toContain(whsecSimple);
    expect(out).not.toContain(whsecB64);
    expect(out).not.toContain("ghi==");
    expect(out).not.toContain("alice.smith+tag@example.com");
    expect(out).toContain("Bearer [redacted]");
    expect(out).toContain("api_token=[redacted]");
    expect(out).toContain("token=[redacted]");
    expect(out).toContain("key=[redacted]");
    expect(out).toContain("[redacted-email]");
  });

  it("handles Error instances and non-Error values", () => {
    expect(safeMessage(new Error("failed for bob@example.com with Bearer tok-1"))).toBe(
      "failed for [redacted-email] with Bearer [redacted]",
    );
    expect(safeMessage("plain api_token=abc")).toBe("plain api_token=[redacted]");
    expect(safeMessage(42)).toBe("42");
    expect(safeMessage(null)).toBe("null");
    expect(safeMessage(undefined)).toBe("undefined");
  });

  it("truncates to default 180 chars and respects custom maxLength", () => {
    const long = "x".repeat(300);
    expect(safeMessage(new Error(long))).toHaveLength(180);
    expect(safeMessage(new Error(long), { maxLength: 240 })).toHaveLength(240);
  });

  it("supports explicit connectionString redaction and includeHint fallback", () => {
    const conn = "custom-conn-secret";
    expect(
      safeMessage(
        { message: `failed on ${conn}`, hint: "check alice@example.com" },
        { connectionString: conn, includeHint: true, fallback: "job_failed" },
      ),
    ).toBe("failed on [redacted]\ncheck [redacted-email]");

    expect(
      safeMessage(null, { includeHint: true, fallback: "job_failed" }),
    ).toBe("job_failed");
  });

  it("never throws on null-prototype or throwing toString errors", () => {
    expect(safeMessage(Object.create(null))).toBe("unknown_error");
    expect(safeMessage(Object.create(null), { fallback: "custom_fallback" })).toBe("custom_fallback");
    const hostile = {
      toString() {
        throw new Error("boom");
      },
    };
    expect(safeMessage(hostile)).toBe("unknown_error");
  });

  it("bounds scan length for huge non-email inputs", () => {
    const huge = "a".repeat(100_000);
    expect(safeMessage(new Error(huge))).toHaveLength(180);
    expect(redactSensitiveText(huge)).toHaveLength(2048);
  });
});
