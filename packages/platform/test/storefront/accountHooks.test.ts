import { describe, expect, it, vi } from "vitest";
import { createCareWriteTracker, createSubscriptionEditSession } from "../../src/storefront/index.js";

describe("createSubscriptionEditSession", () => {
  it("tracks dirty cadence, nextCycleAt and line quantity edits with discard and commit", () => {
    const listener = vi.fn();
    const session = createSubscriptionEditSession({
      subscriptionId: "sub-1",
      cadenceDays: 30,
      nextCycleAt: "2026-12-25T10:00:00.000Z",
      lines: [
        { sku: "item-a", quantity: 2, unitPriceMinor: 1500 },
        { sku: "item-b", quantity: 1, unitPriceMinor: 500 },
      ],
    });
    const unsubscribe = session.subscribe(listener);

    expect(session.isDirty()).toBe(false);
    expect(session.diff().estimatedSubtotalMinor).toBe(3500);

    session.setCadenceDays(45);
    session.setLineQuantity("item-b", 3);
    expect(session.isDirty()).toBe(true);
    expect(session.diff()).toEqual({
      cadenceChanged: true,
      nextCycleChanged: false,
      linesChanged: true,
      estimatedSubtotalMinor: 4500,
    });
    expect(listener).toHaveBeenCalledTimes(2);

    session.discard();
    expect(session.isDirty()).toBe(false);
    expect(session.diff().estimatedSubtotalMinor).toBe(3500);

    session.setNextCycleAt("2027-01-05T10:00:00.000Z");
    session.markCommitted();
    expect(session.isDirty()).toBe(false);
    expect(session.baseline().nextCycleAt).toBe("2027-01-05T10:00:00.000Z");

    expect(() => session.setCadenceDays(0)).toThrow("subscription_edit_cadence_invalid");
    expect(() => session.setLineQuantity("item-a", -1)).toThrow("subscription_edit_quantity_invalid");
    unsubscribe();
  });
});

describe("createCareWriteTracker", () => {
  it("deduplicates concurrent submits per subject key and supports uncertain retries", async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    const tracker = createCareWriteTracker({
      makeKey: () => `key-${++calls}`,
      isUncertain: (res: { status: string }) => res.status === "uncertain",
      unavailableResult: () => ({ status: "unavailable" }),
      send: async (_op, _input, key) => {
        if (key === "key-1") {
          await new Promise<void>(resolve => { releaseFirst = resolve; });
          return { status: "uncertain" };
        }
        return { status: "ok" };
      },
    });

    const firstPromise = tracker.submit("subscription.pause", { subscriptionRef: "sub-1" });
    expect(tracker.has("subscription.pause", "sub-1")).toBe(true);
    expect(await tracker.submit("subscription.pause", { subscriptionRef: "sub-1" })).toEqual({ ok: false, busy: true });

    releaseFirst();
    const first = await firstPromise;
    expect(first).toEqual({ ok: true, uncertain: true, key: "key-1", result: { status: "uncertain" } });
    // Still pending after uncertain result so caller can safely retry with the same idempotency key.
    expect(tracker.has("subscription.pause", "sub-1")).toBe(true);
    const secondPromise = tracker.submit("subscription.pause", { subscriptionRef: "sub-1" });
    expect(await secondPromise).toEqual({ ok: false, busy: true });
  });
});
