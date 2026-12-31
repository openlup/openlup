export const CATALOG_DRAFT_MAX_PAGE = 100;

/** Accepts only GS1 GTIN-8/12/13/14 values with a valid modulo-10 check digit. */
export function isValidGtin(value: string): boolean {
  if (!/^\d{8}$|^\d{12}$|^\d{13}$|^\d{14}$/u.test(value)) return false;
  const digits = [...value].map(Number);
  const checkDigit = digits.pop();
  if (checkDigit === undefined) return false;
  const weighted = digits.reverse().reduce(
    (sum, digit, index) => sum + digit * (index % 2 === 0 ? 3 : 1),
    0,
  );
  return (weighted + checkDigit) % 10 === 0;
}
