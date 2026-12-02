/** A browser correlation or idempotency key with independent entropy per context. */
export function tryCreateClientOpaqueId(): string | undefined {
  try {
    const crypto = globalThis.crypto;
    if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // Older or restricted contexts may still provide getRandomValues.
  }

  try {
    const crypto = globalThis.crypto;
    if (typeof crypto?.getRandomValues !== "function") return undefined;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return Array.from(bytes, (byte, index) =>
      byte.toString(16).padStart(2, "0") + ([3, 5, 7, 9].includes(index) ? "-" : ""),
    ).join("");
  } catch {
    return undefined;
  }
}

export function createClientOpaqueId(): string {
  const id = tryCreateClientOpaqueId();
  if (id === undefined) throw new Error("Secure browser identifier unavailable");
  return id;
}
