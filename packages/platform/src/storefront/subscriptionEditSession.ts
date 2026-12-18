const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** @experimental */
export interface SubscriptionEditLine {
  readonly lineId?: string;
  readonly sku: string;
  readonly title?: string | null;
  readonly quantity: number;
  readonly isAddon?: boolean;
  readonly unitPriceMinor?: number | null;
}

/** @experimental */
export interface SubscriptionEditBaseline {
  readonly subscriptionId: string;
  readonly cadenceDays: number;
  readonly nextCycleAt: string | null;
  readonly lines: readonly SubscriptionEditLine[];
}

/** @experimental */
export interface SubscriptionEditDiff {
  readonly cadenceChanged: boolean;
  readonly nextCycleChanged: boolean;
  readonly linesChanged: boolean;
  readonly estimatedSubtotalMinor: number | null;
}

/** @experimental */
export interface SubscriptionEditSession {
  readonly subscriptionId: string;
  snapshot(): SubscriptionEditBaseline;
  baseline(): SubscriptionEditBaseline;
  isDirty(): boolean;
  diff(): SubscriptionEditDiff;
  setCadenceDays(cadenceDays: number): SubscriptionEditBaseline;
  setNextCycleAt(nextCycleAt: string | null): SubscriptionEditBaseline;
  setLineQuantity(sku: string, quantity: number): SubscriptionEditBaseline;
  discard(): SubscriptionEditBaseline;
  markCommitted(nextBaseline?: SubscriptionEditBaseline): SubscriptionEditBaseline;
  subscribe(listener: () => void): () => void;
}

function cloneBaseline(source: SubscriptionEditBaseline): SubscriptionEditBaseline {
  return {
    subscriptionId: source.subscriptionId,
    cadenceDays: source.cadenceDays,
    nextCycleAt: source.nextCycleAt,
    lines: source.lines.map(line => ({ ...line })),
  };
}

function sameLines(left: readonly SubscriptionEditLine[], right: readonly SubscriptionEditLine[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index]!;
    return item.sku === other.sku && item.quantity === other.quantity;
  });
}

/**
 * Dirty-state tracker and optimistic diff calculator for customer subscription edits.
 *
 * @experimental
 */
export function createSubscriptionEditSession(initial: SubscriptionEditBaseline): SubscriptionEditSession {
  let base = cloneBaseline(initial);
  let draft = cloneBaseline(initial);
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of listeners) fn(); };

  return {
    subscriptionId: initial.subscriptionId,
    snapshot: () => cloneBaseline(draft),
    baseline: () => cloneBaseline(base),
    isDirty: () => (
      draft.cadenceDays !== base.cadenceDays
      || draft.nextCycleAt !== base.nextCycleAt
      || !sameLines(draft.lines, base.lines)
    ),
    diff(): SubscriptionEditDiff {
      const hasMissingPrice = draft.lines.some(line => line.quantity > 0 && typeof line.unitPriceMinor !== "number");
      const estimatedSubtotalMinor = hasMissingPrice
        ? null
        : draft.lines.reduce((sum, line) => sum + (line.unitPriceMinor ?? 0) * line.quantity, 0);
      return {
        cadenceChanged: draft.cadenceDays !== base.cadenceDays,
        nextCycleChanged: draft.nextCycleAt !== base.nextCycleAt,
        linesChanged: !sameLines(draft.lines, base.lines),
        estimatedSubtotalMinor,
      };
    },
    setCadenceDays(cadenceDays) {
      if (!Number.isInteger(cadenceDays) || cadenceDays < 1 || cadenceDays > 3650) {
        throw new RangeError("subscription_edit_cadence_invalid");
      }
      draft = { ...draft, cadenceDays };
      notify();
      return cloneBaseline(draft);
    },
    setNextCycleAt(nextCycleAt) {
      if (nextCycleAt !== null && !ISO_DATETIME_RE.test(nextCycleAt)) {
        throw new RangeError("subscription_edit_next_cycle_invalid");
      }
      draft = { ...draft, nextCycleAt };
      notify();
      return cloneBaseline(draft);
    },
    setLineQuantity(sku, quantity) {
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99) {
        throw new RangeError("subscription_edit_quantity_invalid");
      }
      const nextLines = draft.lines.map(line => line.sku === sku ? { ...line, quantity } : line);
      draft = { ...draft, lines: nextLines };
      notify();
      return cloneBaseline(draft);
    },
    discard() {
      draft = cloneBaseline(base);
      notify();
      return cloneBaseline(draft);
    },
    markCommitted(nextBaseline) {
      base = cloneBaseline(nextBaseline ?? draft);
      draft = cloneBaseline(base);
      notify();
      return cloneBaseline(draft);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
