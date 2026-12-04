import { timingSafeEqual } from "node:crypto";

/**
 * Constant-time UTF-8 string comparison using Node's `crypto.timingSafeEqual`.
 *
 * Returns `false` when byte lengths differ (avoiding the RangeError thrown by
 * `timingSafeEqual` on mismatched buffer lengths).
 */
export function timingSafeEqualString(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
