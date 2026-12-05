/** A host-defined cancellation offer, with an opaque preset for pause and package offers.
 * @experimental
 */
export type CancelOffer<PausePreset = unknown, PackagePreset = unknown> =
  | { id: string; kind: "slide"; weeks: number }
  | { id: string; kind: "pause"; preset: PausePreset }
  | { id: string; kind: "package"; preset: PackagePreset }
  | { id: string; kind: "address" | "support" };

/** Host-supplied reason taxonomy and offer order.
 * @experimental
 */
export interface CancelOfferPolicy<Reason extends string, Category extends string, PausePreset = unknown, PackagePreset = unknown> {
  /** The reasons the host displays, in display order. */
  readonly reasons: readonly Reason[];
  readonly categoryByReason: Readonly<Record<Reason, Category>>;
  readonly unansweredCategory: Category;
  readonly suppressedCategories: readonly Category[];
  readonly offersByCategory: Readonly<Record<Category, readonly CancelOffer<PausePreset, PackagePreset>[]>>;
}

/** The current cycle and the host's inclusive bounds for submitted instants.
 * @experimental
 */
export interface CancelOfferSlideWindow {
  readonly nextCycleAt: string | null;
  readonly lower: Date;
  readonly upper: Date;
}

/** Display keys for an unavailable offer, or null keys for an available one.
 * @experimental
 */
export interface CancelOfferAvailability {
  readonly disabledKey: string | null;
  readonly disabledReasonKey: string | null;
}

/** Facts and preset eligibility supplied by the host for one resolution.
 * @experimental
 */
export interface CancelOfferContext<PackagePreset = unknown> {
  readonly active: boolean;
  readonly scheduled: boolean;
  readonly reschedule: { readonly enabled: boolean; readonly reasonKey: string | null };
  readonly slideWindow: CancelOfferSlideWindow;
  /** A pure lookup of display availability for a package preset. */
  readonly packageAvailability: (preset: PackagePreset) => CancelOfferAvailability;
}

/** An offer annotated for display, with a target and clamp flag for slides.
 * @experimental
 */
export type ResolvedCancelOffer<PausePreset = unknown, PackagePreset = unknown> =
  CancelOffer<PausePreset, PackagePreset> & CancelOfferAvailability & {
    targetIso: string | null;
    clamped?: boolean;
  };

const DAY_MS = 24 * 60 * 60 * 1000;

function noon(instant: number): Date {
  const day = new Date(instant);
  day.setHours(12, 0, 0, 0);
  return day;
}

function calendarDay(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** Shift from the current cycle in elapsed weeks and submit at local noon.
 * @experimental
 */
export function slideTarget(window: CancelOfferSlideWindow, weeks: number): { iso: string; clamped: boolean } | null {
  const { lower, upper, nextCycleAt } = window;
  const current = nextCycleAt ? new Date(nextCycleAt) : null;
  const validCurrent = current && !Number.isNaN(current.getTime()) ? current : null;
  const base = validCurrent ?? lower;
  let target = noon(base.getTime() + weeks * 7 * DAY_MS);
  let clamped = false;
  if (target.getTime() < lower.getTime()) {
    target = noon(lower.getTime());
    if (target.getTime() < lower.getTime()) target = noon(lower.getTime() + DAY_MS);
    clamped = true;
  }
  const targetMs = target.getTime();
  if (Number.isNaN(targetMs) || targetMs > upper.getTime()) return null;
  if (validCurrent &&
      (calendarDay(target) === calendarDay(validCurrent) || targetMs < validCurrent.getTime())) return null;
  return { iso: target.toISOString(), clamped };
}

/** Resolve the host's ordered offers and keep the first slide for each target.
 * @experimental
 */
export function resolveCancelOffers<Reason extends string, Category extends string, PausePreset, PackagePreset>(
  policy: CancelOfferPolicy<Reason, Category, PausePreset, PackagePreset>,
  reason: Reason | null,
  context: CancelOfferContext<PackagePreset>,
): ResolvedCancelOffer<PausePreset, PackagePreset>[] {
  const displayed = reason !== null && policy.reasons.includes(reason);
  if (!displayed && reason) return [];
  const category = displayed ? policy.categoryByReason[reason] : policy.unansweredCategory;
  if (policy.suppressedCategories.includes(category)) return [];

  const { active, scheduled, reschedule, slideWindow, packageAvailability } = context;
  const seenSlides = new Set<string>();
  const resolved: ResolvedCancelOffer<PausePreset, PackagePreset>[] = [];
  for (const offer of policy.offersByCategory[category]) {
    if (offer.kind === "slide") {
      if (!scheduled) continue;
      const target = slideTarget(slideWindow, offer.weeks);
      if (!target || seenSlides.has(target.iso)) continue;
      seenSlides.add(target.iso);
      const disabledKey = !active ? "offers.disabled.notActive" : !reschedule.enabled ? "offers.disabled.locked" : null;
      resolved.push({
        ...offer, targetIso: target.iso, clamped: target.clamped, disabledKey,
        disabledReasonKey: active && !reschedule.enabled ? reschedule.reasonKey : null,
      });
    } else if (offer.kind === "pause") {
      resolved.push({
        ...offer, targetIso: null, disabledKey: active ? null : "offers.disabled.notActive", disabledReasonKey: null,
      });
    } else if (offer.kind === "package") {
      const { disabledKey, disabledReasonKey } = packageAvailability(offer.preset);
      resolved.push({ ...offer, targetIso: null, disabledKey, disabledReasonKey });
    } else {
      resolved.push({ ...offer, targetIso: null, disabledKey: null, disabledReasonKey: null });
    }
  }
  return resolved;
}
