/** An opaque browser key for correlation and idempotency, never an authorization secret. */
let fallbackSequence = 0;

export function createClientOpaqueId(): string {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // Some restricted contexts expose Web Crypto but deny this call.
  }

  try {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) return formatUuid(globalThis.crypto.getRandomValues(bytes));
  } catch {
    // Keep an opaque key available in older or restricted browsers.
  }

  // These keys are scoped to a request or client. Preserve their UUID shape
  // with page timing and a sequence when a browser has no usable Web Crypto.
  const timing = globalThis.performance;
  const origin = Math.floor((timing?.timeOrigin ?? Date.now()) * 1_000);
  const elapsed = Math.floor((timing?.now?.() ?? 0) * 1_000);
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  const originPrefix = Math.floor(origin / 0x1000);
  // Leave the UUID version and variant bits free for formatUuid.
  view.setUint32(0, Math.floor(originPrefix / 0x10000));
  view.setUint16(4, originPrefix % 0x10000);
  view.setUint16(6, origin % 0x1000);
  view.setUint32(8, elapsed % 0x40000000);
  view.setUint32(12, ++fallbackSequence);
  return formatUuid(bytes);
}

function formatUuid(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((byte, index) => `${byte.toString(16).padStart(2, "0")}${[3, 5, 7, 9].includes(index) ? "-" : ""}`).join("");
}
