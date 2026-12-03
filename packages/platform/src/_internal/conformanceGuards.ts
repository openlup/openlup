import { types } from "node:util";

/**
 * Reject a JavaScript Proxy passed as a conformance subject, adapter, harness, or result.
 */
export function rejectProxy(value: unknown, onReject: () => never): void {
  if (((typeof value === "object" && value !== null) || typeof value === "function") && types.isProxy(value)) {
    onReject();
  }
}

/**
 * Recursively reject any JavaScript Proxy reachable from `root`, with cycle protection.
 */
export function rejectDeepProxy(root: unknown, onReject: () => never): void {
  const seen = new WeakSet<object>();
  const walk = (value: unknown): void => {
    rejectProxy(value, onReject);
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    for (const key of Reflect.ownKeys(value)) {
      let prop: unknown;
      try {
        prop = Reflect.get(value, key);
      } catch {
        continue;
      }
      walk(prop);
    }
  };
  walk(root);
}

/**
 * Return true when `text` contains any sensitive canary value (raw or URL-encoded, case-insensitive).
 * Values shorter than 4 characters are ignored to avoid false positives on short tokens.
 */
export function containsSensitiveCanary(text: string, sensitiveValues: readonly string[]): boolean {
  const lower = text.toLowerCase();
  for (const secret of sensitiveValues) {
    if (secret.length < 4) continue;
    if (text.includes(secret)) return true;
    const encoded = encodeURIComponent(secret);
    if (text.includes(encoded) || lower.includes(encoded.toLowerCase())) return true;
  }
  return false;
}

/**
 * Recursively scan `payload` for any sensitive canary value across strings, arrays, plain objects,
 * `Error` (`name`, `message`, `stack`, `cause`, and own properties), `ArrayBuffer` /
 * `SharedArrayBuffer` / `ArrayBufferView` (decoded as UTF-8), `Headers`, `URL`, `Map`, and `Set`,
 * with cycle protection via `WeakSet`.
 */
export function assertNoCanaryLeak(
  payload: unknown,
  sensitiveValues: readonly string[] | undefined,
  onLeak: () => never,
): void {
  if (!sensitiveValues || sensitiveValues.length === 0) return;
  const seen = new WeakSet<object>();
  const decoder = new TextDecoder();

  const walk = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      if (containsSensitiveCanary(value, sensitiveValues)) onLeak();
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);

    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer)) {
      walk(decoder.decode(new Uint8Array(value)));
      return;
    }
    if (ArrayBuffer.isView(value)) {
      walk(decoder.decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value instanceof URL) {
      walk(value.href);
    }
    if (typeof Headers === "function" && value instanceof Headers) {
      value.forEach((headerValue, headerName) => {
        walk(headerName);
        walk(headerValue);
      });
    }
    if (value instanceof Map) {
      for (const [k, v] of value.entries()) {
        walk(k);
        walk(v);
      }
    }
    if (value instanceof Set) {
      for (const v of value.values()) {
        walk(v);
      }
    }
    if (value instanceof Error) {
      walk(value.name);
      walk(value.message);
      walk(value.stack);
      if ("cause" in value) walk((value as Error & { cause?: unknown }).cause);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "string") walk(key);
      let propValue: unknown;
      try {
        propValue = Reflect.get(value, key);
      } catch {
        continue;
      }
      walk(propValue);
    }
  };

  walk(payload);
}
