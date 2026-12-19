import { describe, expect, it } from "vitest";
import { safeHttpUrlSchema, toSafeHttpUrl } from "./safeHttpUrl.js";

describe("toSafeHttpUrl & safeHttpUrlSchema", () => {
  it("accepts valid http and https URLs", () => {
    expect(toSafeHttpUrl("https://track.example/TRK-1")).toBe("https://track.example/TRK-1");
    expect(toSafeHttpUrl("http://localhost:4319/callback")).toBe("http://localhost:4319/callback");
    expect(toSafeHttpUrl("  https://example.test/path?a=1#frag  ")).toBe(
      "https://example.test/path?a=1#frag",
    );
    expect(safeHttpUrlSchema.safeParse("https://example.test/path").success).toBe(true);
  });

  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "  javascript:alert(1)  ",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "blob:https://example.test/uuid",
    "//evil.example/phish",
    "/relative/path",
    "https:///no-host",
    "https://example.test/\x00evil",
    "",
    "   ",
  ])("rejects unsafe or non-http(s) URL: %j", (candidate) => {
    expect(toSafeHttpUrl(candidate)).toBeNull();
    expect(safeHttpUrlSchema.safeParse(candidate).success).toBe(false);
  });

  it("handles null and undefined safely", () => {
    expect(toSafeHttpUrl(null)).toBeNull();
    expect(toSafeHttpUrl(undefined)).toBeNull();
  });
});
