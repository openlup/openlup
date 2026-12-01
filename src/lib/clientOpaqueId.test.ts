import { afterEach, describe, expect, it, vi } from "vitest";
import { createClientOpaqueId } from "./clientOpaqueId";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("client opaque ID", () => {
  it("uses randomUUID when available", () => {
    const randomUUID = vi.fn(() => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    vi.stubGlobal("crypto", { randomUUID });
    expect(createClientOpaqueId()).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(randomUUID).toHaveBeenCalledOnce();
  });

  it("uses Web Crypto bytes when randomUUID is unavailable", () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0x12);
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    expect(createClientOpaqueId()).toBe("12121212-1212-4212-9212-121212121212");
    expect(getRandomValues).toHaveBeenCalledOnce();
  });

  it("keeps an opaque key available when Web Crypto is absent or throws", () => {
    vi.stubGlobal("crypto", { randomUUID: () => { throw new Error("denied"); }, getRandomValues: () => { throw new Error("denied"); } });
    expect(createClientOpaqueId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    vi.stubGlobal("crypto", undefined);
    expect(createClientOpaqueId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it("keeps command keys distinct when Web Crypto is unavailable and the clock does not advance", () => {
    vi.stubGlobal("crypto", undefined);
    vi.stubGlobal("performance", { timeOrigin: 1_700_000_000_000, now: () => 1 });
    expect(createClientOpaqueId()).not.toBe(createClientOpaqueId());
  });
});
