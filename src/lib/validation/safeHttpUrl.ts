import { z } from "./zod.js";

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes an external HTTP(S) URL for safe use in `<a href>`.
 * Rejects `javascript:`, `data:`, `vbscript:`, relative/protocol-relative paths,
 * control characters, and malformed URLs.
 */
export function toSafeHttpUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || hasAsciiControlChar(trimmed)) return null;
  if (/^https?:\/\/\//iu.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Zod schema validating an external HTTP(S) URL (rejects `javascript:`, `data:`, etc.). */
export const safeHttpUrlSchema = z
  .string()
  .refine((value) => toSafeHttpUrl(value) !== null, {
    message: "URL must use http: or https:",
  });
