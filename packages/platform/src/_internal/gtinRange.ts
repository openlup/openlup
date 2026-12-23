/**
 * Tells whether a valid GTIN, padded to fourteen digits, lies in a range that
 * GS1 reserves for use inside one company, for coupons or for demonstrations.
 */
export function isInternalGtinRange(normalized: string): boolean {
  if (normalized.startsWith("000000")) return /^(?:[02]|952|97[7-9]|9[89])/u.test(normalized.slice(6));
  const body = normalized.slice(1);
  return normalized.startsWith("9")
    || /^(?:0[245]|2[0-9]|951|952|9[89]|00000[0-9]{2}|000[1-7][0-9]{3})/u.test(body);
}
