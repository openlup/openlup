import { displayAmountSchema, type DisplayAmount } from "./displayAmount.js";
import { parseIsoInstantMs } from "./quoteView.js";

/**
 * Subscription facts projected on the host/server before evaluating UI action availability.
 *
 * @experimental
 */
export interface SubscriptionFacts {
  readonly status: string;
  readonly cadenceDays: number;
  readonly nextCycleAt: string | null;
  readonly editCutoffAt: string | null;
  readonly canEditUpcomingCycle: boolean;
  readonly editBlockedReason: string | null;
  readonly paymentMethodChargeable: boolean;
  readonly paymentState: "ok" | "payment_blocked" | "payment_expired";
  readonly deliveryAlignment?: "aligned" | "protected";
  readonly recurringTotal?: DisplayAmount | null;
  readonly nextChargeTotal?: DisplayAmount | null;
}

/**
 * Host-declared subscription action policy defining permitted actions per lifecycle status,
 * blocked/expired payment exceptions, edit-window actions, and optional actor authorities.
 *
 * @experimental
 */
export interface SubscriptionActionPolicy {
  readonly actionsByStatus: Readonly<Record<string, readonly string[]>>;
  readonly whilePaymentBlocked: readonly string[];
  readonly whilePaymentExpired: readonly string[];
  readonly editWindowActions?: readonly string[];
  readonly visibleWhenInactive?: readonly string[];
  readonly requiredAuthority?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Evaluated availability for one subscription UI action.
 *
 * @experimental
 */
export interface SubscriptionActionAvailability {
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly repairRouteApplies: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseIsoNullable = (value: unknown, field: string): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || parseIsoInstantMs(value) === null) {
    throw new TypeError(`SubscriptionFacts.${field} must be a valid ISO timestamp or null.`);
  }
  return value;
};

const parseOptionalAmount = (value: unknown, field: string): DisplayAmount | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  try {
    return displayAmountSchema.parse(value);
  } catch (error) {
    throw new TypeError(`SubscriptionFacts.${field}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/**
 * Schema validating host-projected subscription facts into a frozen `SubscriptionFacts` record.
 *
 * @experimental
 */
export const subscriptionFactsSchema = Object.freeze({
  parse(input: unknown): SubscriptionFacts {
    if (!isRecord(input)) throw new TypeError("SubscriptionFacts must be an object.");
    if (typeof input.status !== "string" || input.status.trim().length === 0) {
      throw new TypeError("SubscriptionFacts.status must be a non-empty string.");
    }
    if (typeof input.cadenceDays !== "number" || !Number.isSafeInteger(input.cadenceDays) || input.cadenceDays <= 0) {
      throw new TypeError("SubscriptionFacts.cadenceDays must be a positive integer.");
    }
    if (typeof input.canEditUpcomingCycle !== "boolean") {
      throw new TypeError("SubscriptionFacts.canEditUpcomingCycle must be a boolean.");
    }
    if (typeof input.paymentMethodChargeable !== "boolean") {
      throw new TypeError("SubscriptionFacts.paymentMethodChargeable must be a boolean.");
    }
    if (input.paymentState !== "ok" && input.paymentState !== "payment_blocked" && input.paymentState !== "payment_expired") {
      throw new TypeError("SubscriptionFacts.paymentState must be 'ok', 'payment_blocked', or 'payment_expired'.");
    }
    const editBlockedReason = input.editBlockedReason === null || input.editBlockedReason === undefined
      ? null
      : typeof input.editBlockedReason === "string" && input.editBlockedReason.trim().length > 0
        ? input.editBlockedReason
        : (() => { throw new TypeError("Invalid SubscriptionFacts.editBlockedReason."); })();
    if (input.deliveryAlignment !== undefined && input.deliveryAlignment !== "aligned" && input.deliveryAlignment !== "protected") {
      throw new TypeError("Invalid SubscriptionFacts.deliveryAlignment.");
    }
    const recurringTotal = parseOptionalAmount(input.recurringTotal, "recurringTotal");
    const nextChargeTotal = parseOptionalAmount(input.nextChargeTotal, "nextChargeTotal");
    return Object.freeze({
      status: input.status,
      cadenceDays: input.cadenceDays,
      nextCycleAt: parseIsoNullable(input.nextCycleAt, "nextCycleAt"),
      editCutoffAt: parseIsoNullable(input.editCutoffAt, "editCutoffAt"),
      canEditUpcomingCycle: input.canEditUpcomingCycle,
      editBlockedReason,
      paymentMethodChargeable: input.paymentMethodChargeable,
      paymentState: input.paymentState,
      ...(input.deliveryAlignment !== undefined ? { deliveryAlignment: input.deliveryAlignment } : {}),
      ...(recurringTotal !== undefined ? { recurringTotal } : {}),
      ...(nextChargeTotal !== undefined ? { nextChargeTotal } : {}),
    });
  },
});

const DEFAULT_EDIT_WINDOW_ACTIONS: readonly string[] = [
  "edit", "manage_addons", "reschedule", "slide", "skip", "order_now",
];

/**
 * Evaluate visibility, enabled state, open refusal reason, and repair-route applicability
 * for a single self-service subscription action against host policy and optional actor authority.
 *
 * @experimental
 */
export function evaluateSubscriptionActionAvailability(
  facts: SubscriptionFacts,
  action: string,
  options: {
    readonly policy: SubscriptionActionPolicy;
    readonly actorAuthority?: readonly string[];
    readonly now?: string;
  },
): SubscriptionActionAvailability {
  const { policy } = options;
  const visible = action === "order_now"
    ? facts.status === "active"
    : policy.visibleWhenInactive === undefined || facts.status === "active" || policy.visibleWhenInactive.includes(action);

  const required = policy.requiredAuthority?.[action];
  if (required && required.length > 0) {
    const held = new Set(options.actorAuthority ?? []);
    if (!required.some((role) => held.has(role))) {
      return { visible, enabled: false, reason: "authority_insufficient", repairRouteApplies: false };
    }
  }

  if (!visible) {
    return { visible: false, enabled: false, reason: "not_active", repairRouteApplies: false };
  }

  const allowedForStatus = policy.actionsByStatus[facts.status] ?? [];
  if (!allowedForStatus.includes(action)) {
    return {
      visible: true,
      enabled: false,
      reason: facts.status === "active" ? "action_disabled" : "not_active",
      repairRouteApplies: false,
    };
  }

  if (facts.paymentState === "payment_blocked" && !policy.whilePaymentBlocked.includes(action)) {
    return { visible: true, enabled: false, reason: "payment_blocked", repairRouteApplies: true };
  }

  if (facts.paymentState === "payment_expired") {
    if (action === "resume" && policy.whilePaymentExpired.includes("resume") && !facts.paymentMethodChargeable) {
      return { visible: true, enabled: false, reason: "missing_payment_method", repairRouteApplies: true };
    }
    if (!policy.whilePaymentExpired.includes(action)) {
      return { visible: true, enabled: false, reason: "payment_expired", repairRouteApplies: true };
    }
  }

  const editWindowActions = policy.editWindowActions ?? DEFAULT_EDIT_WINDOW_ACTIONS;
  if (editWindowActions.includes(action)) {
    if (!facts.canEditUpcomingCycle || facts.editBlockedReason !== null) {
      const reason = facts.editBlockedReason ?? "edit_window_closed";
      return {
        visible: true,
        enabled: false,
        reason,
        repairRouteApplies: reason === "payment_blocked" || reason === "missing_payment_method",
      };
    }
    if (facts.editCutoffAt !== null && options.now !== undefined) {
      const nowMs = parseIsoInstantMs(options.now);
      const cutoffMs = parseIsoInstantMs(facts.editCutoffAt);
      if (nowMs !== null && cutoffMs !== null && nowMs >= cutoffMs) {
        return { visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false };
      }
    }
  }

  return { visible: true, enabled: true, reason: null, repairRouteApplies: false };
}
