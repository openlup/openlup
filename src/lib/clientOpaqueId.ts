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

  try {
    const bytes = new Uint8Array(16);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    let timestamp = Date.now();
    for (let index = 5; index >= 0; index -= 1) {
      bytes[index] = timestamp % 256;
      timestamp = Math.floor(timestamp / 256);
    }
    fallbackSequence = (fallbackSequence + 1) % 0x1_0000_0000;
    for (let index = 15; index >= 12; index -= 1) bytes[index] = (fallbackSequence >>> ((15 - index) * 8)) & 0xff;
    return formatUuid(bytes);
  } catch {
    fallbackSequence = (fallbackSequence + 1) % 0x1_0000_0000;
    return `00000000-0000-4000-8000-${fallbackSequence.toString(16).padStart(12, "0")}`;
  }
}

function formatUuid(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((byte, index) => `${byte.toString(16).padStart(2, "0")}${[3, 5, 7, 9].includes(index) ? "-" : ""}`).join("");
}
