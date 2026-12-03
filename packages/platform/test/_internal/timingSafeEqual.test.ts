import { describe, expect, it } from "vitest";
import { timingSafeEqualString } from "../../src/_internal/timingSafeEqual.js";

describe("timingSafeEqualString", () => {
  it("returns true for identical ASCII, empty, and multi-byte UTF-8 strings", () => {
    expect(timingSafeEqualString("", "")).toBe(true);
    expect(timingSafeEqualString("abc123", "abc123")).toBe(true);
    expect(timingSafeEqualString("zażółć gęślą jaźń 🔑", "zażółć gęślą jaźń 🔑")).toBe(true);
  });

  it("returns false for different strings of same or different byte lengths without throwing", () => {
    expect(timingSafeEqualString("abc123", "abc124")).toBe(false);
    expect(timingSafeEqualString("short", "longer-string")).toBe(false);
    expect(timingSafeEqualString("", "non-empty")).toBe(false);
    expect(timingSafeEqualString("non-empty", "")).toBe(false);
    // Same UTF-16 code-unit length (1) but different UTF-8 byte lengths (1 vs 2)
    expect(timingSafeEqualString("a", "ą")).toBe(false);
    expect(timingSafeEqualString("ą", "ć")).toBe(false);
  });
});
