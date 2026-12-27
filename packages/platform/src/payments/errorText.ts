import { types } from "node:util";

const POSTGREST_ERROR_KEYS = ["code", "message", "details", "hint"] as const;
const STRUCTURED_EXTRA_KEYS = ["code", "details", "hint"] as const;

/**
 * Extracts readable diagnostic text from `Error` instances, plain PostgREST
 * error objects (`code`, `message`, `details`, `hint`), or primitive throws
 * without stringifying plain objects to `"[object Object]"`.
 *
 * Reads own/inherited data descriptors without invoking accessors or Proxy traps.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const parts = [String(error.message)];
    appendSafeFields(error, parts, STRUCTURED_EXTRA_KEYS);
    return parts.join(" ");
  }
  if (typeof error === "object" && error !== null) {
    const parts: string[] = [];
    appendSafeFields(error, parts, POSTGREST_ERROR_KEYS);
    if (parts.length > 0) return parts.join(" ");
  }
  return String(error);
}

function readSafeDataField(error: unknown, key: string): string | null {
  let holder: unknown = error;
  while (holder != null && !types.isProxy(holder)) {
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc) {
      if (desc.get || desc.set) return null;
      const value = desc.value;
      if (typeof value === "string" && value.length > 0) return value;
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
      return null;
    }
    holder = Object.getPrototypeOf(holder);
  }
  return null;
}

function appendSafeFields(error: unknown, target: string[], keys: readonly string[]): void {
  if (types.isProxy(error)) return;
  for (const key of keys) {
    const value = readSafeDataField(error, key);
    if (value !== null) target.push(value);
  }
}
