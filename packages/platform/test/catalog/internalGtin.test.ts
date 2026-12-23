import { expect, it } from "vitest";
import { catalogInternalGtin, isValidGtin } from "../../src/catalog/index.js";
import { isInternalGtin } from "../../src/catalog/internalGtin.js";

const withCheckDigit = (body: string) => {
  const sum = [...body].reverse().reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 3 : 1), 0);
  return body + String((10 - sum % 10) % 10);
};

it.each([
  ["020000000000", true], ["040000000000", true], ["200000000000", true], ["290000000000", true], ["951000000000", true], ["990000000000", true],
  ["190000000000", false], ["300000000000", false], ["400638133393", false], ["950000000000", false],
  ["2000000", true], ["9520000", true], ["9500000", false], ["9400638133393", true], ["1400638133393", false],
])("classifies the GTIN that starts with %s", (body, internal) => {
  const value = withCheckDigit(body);
  expect(isValidGtin(value)).toBe(true);
  expect(isInternalGtin("gs1:gtin", value)).toBe(internal);
});

it("treats another scheme and an invalid number as internal", () => {
  expect(isInternalGtin("example:code", "4006381333931")).toBe(true);
  expect(isInternalGtin("gs1:gtin", "4006381333932")).toBe(true);
});

it.each([0, 1, 9_999_999_999])("internal_gtin_is_valid (%i)", (sequence) => {
  const value = catalogInternalGtin(sequence);
  expect(value).toHaveLength(13);
  expect(value.slice(0, -1)).toBe(`04${String(sequence).padStart(10, "0")}`);
  expect(isValidGtin(value)).toBe(true);
});

it.each([-1, 10_000_000_000, 1.5])("sequence_out_of_range_refuses (%s)", (sequence) => {
  expect(() => catalogInternalGtin(sequence)).toThrow(expect.objectContaining({
    name: "RangeError",
    code: "catalog_internal_gtin_sequence_invalid",
    message: "The internal identifier sequence must be an integer from 0 to 9999999999.",
  }));
  expect(() => catalogInternalGtin(sequence)).toThrow(RangeError);
});
