import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  resolveCancelOffers,
  slideTarget,
  type CancelOfferContext,
  type CancelOfferPolicy,
  type CancelOfferSlideWindow,
} from "@openlup/platform/subscriptions";

type Reason = "" | "first" | "second" | "third" | "fourth" | "fifth";
type Category = "adjustment" | "assistance" | "empty" | "suppressed";
const policy: CancelOfferPolicy<Reason, Category, { duration: number }, { units: number }> = {
  reasons: ["second", "first", "third", "fourth"],
  categoryByReason: {
    "": "assistance",
    first: "adjustment", second: "assistance", third: "suppressed", fourth: "empty", fifth: "assistance",
  },
  unansweredCategory: "adjustment",
  suppressedCategories: ["suppressed"],
  offersByCategory: {
    adjustment: [
      { id: "move-2", kind: "slide", weeks: 2 },
      { id: "pause-a", kind: "pause", preset: { duration: 10 } },
      { id: "move-3", kind: "slide", weeks: 3 },
      { id: "edit-a", kind: "package", preset: { units: 3 } },
      { id: "address-a", kind: "address" },
    ],
    assistance: [{ id: "support-a", kind: "support" }, { id: "move-2", kind: "slide", weeks: 2 }],
    empty: [],
    suppressed: [{ id: "support-hidden", kind: "support" }],
  },
};

const available = { disabledKey: null, disabledReasonKey: null };
const inactive = { disabledKey: "offers.disabled.notActive", disabledReasonKey: null };
const locked = { disabledKey: "offers.disabled.locked", disabledReasonKey: "window-closed" };
const date = (day: number, hour = 12) => new Date(2026, 11, day, hour);

function windowFor(nextCycleAt: string | null = date(14, 9).toISOString()): CancelOfferSlideWindow {
  return { nextCycleAt, lower: date(5, 9), upper: date(61, 9) };
}

function context(overrides: Partial<CancelOfferContext<{ units: number }>> = {}): CancelOfferContext<{ units: number }> {
  return {
    active: true,
    scheduled: true,
    reschedule: { enabled: true, reasonKey: null },
    slideWindow: windowFor(),
    packageAvailability: () => available,
    ...overrides,
  };
}

const resolve = (reason: Reason | null, facts = context()) => resolveCancelOffers(policy, reason, facts);
const ids = (offers: ReturnType<typeof resolve>) => offers.map(({ id }) => id);

describe("cancellation offer policy", () => {
  it("uses the supplied reason subset, category mapping and unanswered category", () => {
    expect(policy.reasons.map((reason) => ids(resolve(reason)))).toEqual([
      ["support-a", "move-2"], ["move-2", "pause-a", "move-3", "edit-a", "address-a"], [], [],
    ]);
    expect(resolve(null)).toEqual(resolve("first"));
    expect(resolve("")).toEqual(resolve(null));
    expect(resolve("fifth")).toEqual([]);
  });

  it.each([
    { category: "assistance", expected: ["support-a", "move-2"] },
    { category: "suppressed", expected: [] },
  ] as const)("uses the displayed empty reason's $category category", ({ category, expected }) => {
    const displayed: typeof policy = {
      ...policy, reasons: [""], categoryByReason: { ...policy.categoryByReason, "": category },
    };
    expect(ids(resolveCancelOffers(displayed, "", context()))).toEqual(expected);
    expect(resolveCancelOffers(displayed, null, context())).toEqual(resolve("first"));
  });

  it("suppresses a category even when it has offers and leaves an empty ladder empty", () => {
    expect(resolve("third")).toEqual([]);
    expect(resolve("fourth")).toEqual([]);
    expect(ids(resolveCancelOffers({ ...policy, suppressedCategories: [] }, "third", context())))
      .toEqual(["support-hidden"]);
  });

  it("keeps the host's ordered offers and opaque presets", () => {
    expect(resolve("first")).toEqual([
      { id: "move-2", kind: "slide", weeks: 2, targetIso: date(28).toISOString(), clamped: false, ...available },
      { id: "pause-a", kind: "pause", preset: { duration: 10 }, targetIso: null, ...available },
      { id: "move-3", kind: "slide", weeks: 3, targetIso: date(35).toISOString(), clamped: false, ...available },
      { id: "edit-a", kind: "package", preset: { units: 3 }, targetIso: null, ...available },
      { id: "address-a", kind: "address", targetIso: null, ...available },
    ]);
    expect(resolve("second")[0]).toEqual({ id: "support-a", kind: "support", targetIso: null, ...available });
  });

  it.each([
    { disabledKey: "fixed", disabledReasonKey: null },
    { disabledKey: "unsupported", disabledReasonKey: null },
    { disabledKey: "locked", disabledReasonKey: "window-closed" },
    { disabledKey: "locked", disabledReasonKey: "cycle-locked" },
    { disabledKey: "max-interval", disabledReasonKey: null },
    { disabledKey: "min-units", disabledReasonKey: null },
  ])("passes through the host's preset availability %j", (availability) => {
    const packageAvailability = vi.fn(() => availability);
    const offers = resolve("first", context({ packageAvailability }));
    expect(packageAvailability).toHaveBeenCalledExactlyOnceWith({ units: 3 });
    expect(offers.find(({ id }) => id === "edit-a")).toMatchObject(availability);
  });

  it("reads package availability from class getters", () => {
    class Availability {
      get disabledKey() { return "locked"; }
      get disabledReasonKey() { return "cycle-locked"; }
    }
    const offers = resolve("first", context({ packageAvailability: () => new Availability() }));
    expect(offers.find(({ id }) => id === "edit-a")).toMatchObject({
      disabledKey: "locked", disabledReasonKey: "cycle-locked",
    });
  });

  it("keeps the host's package fields when availability supplies extra fields", () => {
    const packageAvailability = () => ({ ...available, id: "foreign", preset: { units: 99 }, targetIso: "foreign" });
    const offers = resolve("first", context({ packageAvailability }));
    expect(offers.find(({ kind }) => kind === "package")).toEqual({
      id: "edit-a", kind: "package", preset: { units: 3 }, targetIso: null, ...available,
    });
  });

  it("keeps dated slides and pauses disabled on inactive subscriptions", () => {
    const reschedule = { enabled: false, reasonKey: "window-closed" };
    const offers = resolve("first", context({ active: false, reschedule }));
    expect(offers.find(({ id }) => id === "move-2")).toMatchObject(inactive);
    expect(offers.find(({ id }) => id === "pause-a")).toMatchObject(inactive);
    expect(offers.find(({ id }) => id === "address-a")).toMatchObject(available);
  });

  it("drops slides when there is no scheduled cycle", () => {
    const offers = resolve("first", context({ active: false, scheduled: false }));
    expect(ids(offers)).toEqual(["pause-a", "edit-a", "address-a"]);
    expect(offers[0]).toMatchObject(inactive);
  });

  it("retains a dated slide and gives the host reason when rescheduling is locked", () => {
    const reschedule = { enabled: false, reasonKey: "window-closed" };
    const offers = resolve("first", context({ reschedule }));
    expect(offers[0]).toMatchObject({ targetIso: date(28).toISOString(), ...locked });
  });

  it("drops slides past the window and keeps the remaining order", () => {
    const offers = resolve("first", context({ slideWindow: windowFor(date(52).toISOString()) }));
    expect(ids(offers)).toEqual(["pause-a", "edit-a", "address-a"]);
  });

  it("omits an unrepresentable slide target and keeps the following offer", () => {
    const slideWindow = { nextCycleAt: null, lower: new Date(0), upper: new Date(86_400_000) };
    const weeks = 1_000_000_000;
    expect(slideTarget(slideWindow, weeks)).toBeNull();
    const offers = resolveCancelOffers({
      ...policy,
      offersByCategory: {
        ...policy.offersByCategory,
        assistance: [{ id: "move-overflow", kind: "slide", weeks }, { id: "support-a", kind: "support" }],
      },
    }, "second", context({ slideWindow }));
    expect(ids(offers)).toEqual(["support-a"]);
  });

  it("keeps the first ID when two shifts clamp to the same noon", () => {
    const slideWindow = windowFor(date(-20).toISOString());
    const target = { iso: date(5).toISOString(), clamped: true };
    expect(slideTarget(slideWindow, 2)).toEqual(target);
    expect(slideTarget(slideWindow, 3)).toEqual(target);

    const reschedule = { enabled: false, reasonKey: "window-closed" };
    const offers = resolve("first", context({ slideWindow, reschedule }));
    expect(ids(offers)).toEqual(["move-2", "pause-a", "edit-a", "address-a"]);
    expect(offers[0]).toMatchObject({ id: "move-2", targetIso: target.iso, clamped: true, ...locked });
  });
});

describe("slide targets", () => {
  it("starts from the current renewal and submits local noon", () => {
    const slideWindow = windowFor(date(28, 9).toISOString());
    expect(slideTarget(slideWindow, 2)).toEqual({ iso: date(42).toISOString(), clamped: false });
  });

  it.each([
    {
      nextCycleAt: "2026-03-21T22:30:00.000Z",
      lower: "2026-03-01T09:00:00+01:00",
      upper: "2026-04-10T09:00:00+02:00",
      iso: "2026-04-05T10:00:00.000Z",
    },
    {
      nextCycleAt: "2026-03-15T23:30:00+01:00",
      lower: "2026-03-14T09:00:00+01:00",
      upper: "2026-04-30T09:00:00+02:00",
      iso: "2026-03-30T10:00:00.000Z",
    },
  ])("adds elapsed weeks across Warsaw's spring clock change from $nextCycleAt", ({ nextCycleAt, lower, upper, iso }) => {
    // The hosted runner uses UTC. Pin the timezone before Node starts.
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import { slideTarget } from "@openlup/platform/subscriptions";
      const [nextCycleAt, lower, upper] = process.argv.slice(1);
      const target = slideTarget({ nextCycleAt, lower: new Date(lower), upper: new Date(upper) }, 2);
      process.stdout.write(JSON.stringify(target));
    `, nextCycleAt, lower, upper], {
      env: { ...process.env, TZ: "Europe/Warsaw" }, encoding: "utf8", timeout: 10_000,
    });
    expect(JSON.parse(output)).toEqual({ iso, clamped: false });
  });

  it.each([null, "invalid"])("starts at the lower bound for a missing or invalid cycle (%s)", (current) => {
    expect(slideTarget(windowFor(current), 2)).toEqual({ iso: date(19).toISOString(), clamped: false });
  });

  it("clamps to the first allowable noon without changing the bounds", () => {
    const lower = date(5, 18);
    const slideWindow = { ...windowFor(date(-20).toISOString()), lower };
    expect(slideTarget(slideWindow, 2)).toEqual({ iso: date(6).toISOString(), clamped: true });
    expect(lower.getHours()).toBe(18);
  });

  it("accepts a target exactly at the upper bound and drops noon past it", () => {
    const slideWindow = { ...windowFor(date(47, 9).toISOString()), upper: date(61) };
    expect(slideTarget(slideWindow, 2)).toEqual({ iso: date(61).toISOString(), clamped: false });
    expect(slideTarget({ ...slideWindow, upper: date(61, 9) }, 2)).toBeNull();
  });

  it("drops same-day and earlier targets even inside the window", () => {
    const slideWindow = windowFor(date(20, 9).toISOString());
    expect(slideTarget(slideWindow, 0)).toBeNull();
    expect(slideTarget(slideWindow, -1)).toBeNull();
  });
});
