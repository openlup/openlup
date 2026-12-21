import { describe, expect, it } from "vitest";

import { createRequestCache, requestCacheKey } from "./commerceRequestCache";

describe("createRequestCache", () => {
  it("returns undefined on miss and the stored value on hit", () => {
    const cache = createRequestCache<number>();
    expect(cache.get("a")).toBeUndefined();
    cache.set("a", 1);
    expect(cache.get("a")).toBe(1);
  });

  it("evicts the least-recently-used entry past the cap", () => {
    const cache = createRequestCache<number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.get("a"); // touch a so b becomes least-recently-used
    cache.set("c", 3); // evicts b
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
    expect(cache.get("b")).toBeUndefined();
  });

  it("clears settled entries", () => {
    const cache = createRequestCache<number>();
    cache.set("a", 1);
    cache.clear();
    expect(cache.get("a")).toBeUndefined();
  });

  it("keys identical payloads to the same string", () => {
    expect(requestCacheKey({ mode: "subscription", cadenceDays: 21 })).toBe(
      requestCacheKey({ mode: "subscription", cadenceDays: 21 }),
    );
    expect(requestCacheKey({ cadenceDays: 21 })).not.toBe(requestCacheKey({ cadenceDays: 14 }));
  });

  const sharedCache = createRequestCache<string>();

  it("populates a module-scoped cache that setup clears before the next test (case A)", () => {
    expect(sharedCache.get("k")).toBeUndefined();
    sharedCache.set("k", "leaked-a");
    expect(sharedCache.get("k")).toBe("leaked-a");
  });

  it("clears module-scoped caches between cases via the lazy global hook (case B)", () => {
    expect(sharedCache.get("k")).toBeUndefined();
    sharedCache.set("k", "populated-b");
    const clearers = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openlup.clearAllRequestCaches")];
    expect(clearers).toBeInstanceOf(Set);
    for (const clear of clearers as Set<() => void>) clear();
    expect(sharedCache.get("k")).toBeUndefined();
  });
});
