import { displayAmountSchema, type DisplayAmount } from "./displayAmount.js";
import { parseIsoInstantMs } from "./quoteView.js";

/**
 * Open lifecycle status union accepted by subscription action availability evaluation.
 *
 * @experimental
 */
export type SubscriptionLifecycleStatus = "active" | "paused" | "cancelled" | (string & {});

/**
 * Open self-service action union accepted by subscription action availability evaluation.
 *
 * @experimental
 */
export type SubscriptionActionName =
  | "pause" | "resume" | "skip" | "slide" | "reschedule" | "order_now"
  | "cancel" | "reactivate" | "edit" | "manage_addons" | (string & {});

/**
 * Subscription facts projected on the host/server before evaluating UI action availability.
 *
 * @experimental
 */
export interface SubscriptionFacts {
  readonly status: SubscriptionLifecycleStatus;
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

const failField = (field: string): never => {
  throw new TypeError(`Invalid SubscriptionFacts.${field}.`);
};

const parseIsoNullable = (value: unknown, field: string): string | null =>
  value === null || value === undefined
    ? null
    : typeof value === "string" && parseIsoInstantMs(value) !== null
      ? value
      : failField(field);

const parseOptionalAmount = (value: unknown, field: string): DisplayAmount | null | undefined => {
  if (value === undefined || value === null) return value;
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
    if (typeof input.status !== "string" || input.status.trim().length === 0) failField("status");
    if (typeof input.cadenceDays !== "number" || !Number.isSafeInteger(input.cadenceDays) || input.cadenceDays <= 0) {
      failField("cadenceDays");
    }
    if (typeof input.canEditUpcomingCycle !== "boolean") failField("canEditUpcomingCycle");
    if (typeof input.paymentMethodChargeable !== "boolean") failField("paymentMethodChargeable");
    if (input.paymentState !== "ok" && input.paymentState !== "payment_blocked" && input.paymentState !== "payment_expired") {
      failField("paymentState");
    }
    const editBlockedReason = input.editBlockedReason === null || input.editBlockedReason === undefined
      ? null
      : typeof input.editBlockedReason === "string" && input.editBlockedReason.trim().length > 0
        ? input.editBlockedReason
        : failField("editBlockedReason");
    if (input.deliveryAlignment !== undefined && input.deliveryAlignment !== "aligned" && input.deliveryAlignment !== "protected") {
      failField("deliveryAlignment");
    }
    const recurringTotal = parseOptionalAmount(input.recurringTotal, "recurringTotal");
    const nextChargeTotal = parseOptionalAmount(input.nextChargeTotal, "nextChargeTotal");
    return Object.freeze({
      status: input.status as string,
      cadenceDays: input.cadenceDays as number,
      nextCycleAt: parseIsoNullable(input.nextCycleAt, "nextCycleAt"),
      editCutoffAt: parseIsoNullable(input.editCutoffAt, "editCutoffAt"),
      canEditUpcomingCycle: input.canEditUpcomingCycle as boolean,
      editBlockedReason,
      paymentMethodChargeable: input.paymentMethodChargeable as boolean,
      paymentState: input.paymentState as SubscriptionFacts["paymentState"],
      ...(input.deliveryAlignment !== undefined ? { deliveryAlignment: input.deliveryAlignment as "aligned" | "protected" } : {}),
      ...(recurringTotal !== undefined ? { recurringTotal } : {}),
      ...(nextChargeTotal !== undefined ? { nextChargeTotal } : {}),
    });
  },
  safeParse(input: unknown): { readonly success: true; readonly data: SubscriptionFacts } | { readonly success: false; readonly error: TypeError } {
    try {
      return { success: true, data: this.parse(input) };
    } catch (error) {
      return { success: false, error: error instanceof TypeError ? error : new TypeError(String(error)) };
    }
  },
});

const DEFAULT_EDIT_WINDOW_ACTIONS: readonly string[] = [
  "edit", "manage_addons", "reschedule", "slide", "skip", "order_now",
];

const refuseAction = (reason: string, repairRouteApplies = false, visible = true): SubscriptionActionAvailability => ({
  visible, enabled: false, reason, repairRouteApplies,
});

function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Evaluate visibility, enabled state, open refusal reason, and repair-route applicability
 * for a single self-service subscription action against host policy and optional actor authority.
 *
 * @experimental
 */
export function evaluateSubscriptionActionAvailability(
  facts: SubscriptionFacts,
  action: SubscriptionActionName,
  options: {
    readonly policy: SubscriptionActionPolicy;
    readonly actorAuthority?: readonly string[];
    readonly now?: string;
  },
): SubscriptionActionAvailability {
  const { policy } = options;
  let nowMs: number | null = null;
  if (options.now !== undefined) {
    nowMs = parseIsoInstantMs(options.now);
    if (nowMs === null) {
      throw new TypeError(`storefront_subscription_availability_invalid: invalid ISO instant for options.now (${options.now}).`);
    }
  }

  const visible = action === "order_now"
    ? facts.status === "active"
    : policy.visibleWhenInactive === undefined || facts.status === "active" || policy.visibleWhenInactive.includes(action);

  const required = ownEntry(policy.requiredAuthority, action);
  if (required?.length) {
    const held = new Set(options.actorAuthority ?? []);
    if (!required.some((role) => held.has(role))) return refuseAction("authority_insufficient", false, visible);
  }
  if (!visible) return refuseAction("not_active", false, false);

  if (!(ownEntry(policy.actionsByStatus, facts.status) ?? []).includes(action)) {
    return refuseAction(facts.status === "active" ? "action_disabled" : "not_active");
  }
  if (facts.paymentState === "payment_blocked" && !policy.whilePaymentBlocked.includes(action)) {
    return refuseAction("payment_blocked", true);
  }
  if (facts.paymentState === "payment_expired") {
    if (action === "resume" && policy.whilePaymentExpired.includes("resume") && !facts.paymentMethodChargeable) {
      return refuseAction("missing_payment_method", true);
    }
    if (!policy.whilePaymentExpired.includes(action)) return refuseAction("payment_expired", true);
  }

  if ((policy.editWindowActions ?? DEFAULT_EDIT_WINDOW_ACTIONS).includes(action)) {
    if (!facts.paymentMethodChargeable) {
      return refuseAction("missing_payment_method", true);
    }
    if (!facts.canEditUpcomingCycle || facts.editBlockedReason !== null || facts.nextCycleAt === null) {
      const reason = facts.editBlockedReason ?? "edit_window_closed";
      return refuseAction(reason, reason === "payment_blocked" || reason === "missing_payment_method");
    }
    if (facts.editCutoffAt !== null && nowMs !== null) {
      const cutoffMs = parseIsoInstantMs(facts.editCutoffAt);
      if (cutoffMs === null || nowMs >= cutoffMs) return refuseAction("edit_window_closed");
    }
  }
  return { visible: true, enabled: true, reason: null, repairRouteApplies: false };
}
