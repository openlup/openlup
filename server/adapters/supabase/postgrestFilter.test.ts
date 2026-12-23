import { describe, expect, it } from "vitest";
import { containsPattern } from "./postgrestFilter.js";

describe("containsPattern", () => {
  it.each([
    ["acme", '"%acme%"'],
    ["Smith, J. (B2B)", '"%Smith, J. (B2B)%"'],
    ['a"b', '"%a\\"b%"'],
    ["a\\b", '"%a\\\\b%"'],
    ["50%_off", '"%50%_off%"'],
  ])("keeps %s inside one quoted value", (text, expected) => {
    expect(containsPattern(text)).toBe(expected);
  });
});
