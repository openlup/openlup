export type HardBounceTaskPriority = "high" | "normal";

export interface HardBounceContactTask {
  reason: "email_hard_bounce";
  priority: HardBounceTaskPriority;
  recipientHasActiveSubscription: boolean;
  emailSendId: string;
  resendEmailId: string;
  providerEventId: string | null;
  occurredAt: string;
  bounceType: string | null;
  bounceSubType: string | null;
}

const SOFT_BOUNCE_MARKERS = new Set(["soft", "transient", "temporary", "undetermined"]);

/**
 * Classify a webhook bounce event into an operator contact-repair task.
 * Soft/transient bounces and non-bounce events return `null`; permanent bounces
 * elevate to `high` priority when an active subscription depends on the address.
 */
export function evaluateHardBounceContactTask(input: {
  mappedEventType: string;
  emailSendId: string;
  resendEmailId: string;
  providerEventId: string | null;
  occurredAt: string;
  data: unknown;
  recipientHasActiveSubscription: boolean;
}): HardBounceContactTask | null {
  if (input.mappedEventType !== "bounce") return null;
  const { bounceType, bounceSubType } = readBounceClassification(input.data);
  if (bounceType && SOFT_BOUNCE_MARKERS.has(bounceType.toLowerCase())) return null;
  if (bounceSubType && SOFT_BOUNCE_MARKERS.has(bounceSubType.toLowerCase())) return null;

  return {
    reason: "email_hard_bounce",
    priority: input.recipientHasActiveSubscription ? "high" : "normal",
    recipientHasActiveSubscription: input.recipientHasActiveSubscription,
    emailSendId: input.emailSendId,
    resendEmailId: input.resendEmailId,
    providerEventId: input.providerEventId,
    occurredAt: input.occurredAt,
    bounceType,
    bounceSubType,
  };
}

function readBounceClassification(data: unknown): { bounceType: string | null; bounceSubType: string | null } {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { bounceType: null, bounceSubType: null };
  }
  const record = data as Record<string, unknown>;
  const nested = record.bounce && typeof record.bounce === "object" && !Array.isArray(record.bounce)
    ? (record.bounce as Record<string, unknown>)
    : null;
  const bounceType = readText(nested?.type ?? record.bounce_type);
  const bounceSubType = readText(nested?.subType ?? nested?.subtype ?? record.bounce_subtype);
  return { bounceType, bounceSubType };
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
