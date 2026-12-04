// SemVer 2.0.0 parsing and comparison for upgrade-impact analysis.
// Kernel exports never import this file.
import { asciiCompare } from "./types.js";

export const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SEMVER_NUMERIC_IDENTIFIER = /^(?:0|[1-9]\d*)$/u;

export function compareSemver(left: string, right: string): number {
  const a = SEMVER_PATTERN.exec(left);
  const b = SEMVER_PATTERN.exec(right);
  if (!a) throw new Error(`Invalid SemVer version: ${left}`);
  if (!b) throw new Error(`Invalid SemVer version: ${right}`);
  for (const index of [1, 2, 3]) {
    const av = BigInt(a[index]!);
    const bv = BigInt(b[index]!);
    if (av !== bv) return av < bv ? -1 : 1;
  }
  const ap = a[4];
  const bp = b[4];
  if (ap === undefined && bp === undefined) return 0;
  if (ap === undefined) return 1;
  if (bp === undefined) return -1;
  // SemVer 2.0.0 §11.4: dot-separated prerelease identifier precedence.
  const aParts = ap.split(".");
  const bParts = bp.split(".");
  const sharedLength = Math.min(aParts.length, bParts.length);
  for (let idx = 0; idx < sharedLength; idx++) {
    const ai = aParts[idx]!;
    const bi = bParts[idx]!;
    if (ai === bi) continue;
    const aNumeric = SEMVER_NUMERIC_IDENTIFIER.test(ai);
    const bNumeric = SEMVER_NUMERIC_IDENTIFIER.test(bi);
    if (aNumeric && bNumeric) {
      const av = BigInt(ai);
      const bv = BigInt(bi);
      return av < bv ? -1 : 1;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return asciiCompare(ai, bi);
  }
  return aParts.length < bParts.length ? -1 : aParts.length > bParts.length ? 1 : 0;
}
