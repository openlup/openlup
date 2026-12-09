/**
 * Thin parser for the atomic delivery-aware renewal admission RPC. The RPC is
 * the authority: TypeScript must stop before snapshots/order/payment work when
 * it returns `allowed=false`.
 */
export interface DeliveryAlignmentAdmission {
  allowed: boolean;
  state: string;
  reason: string;
}

export type AllowedDeliveryAlignmentAdmission = DeliveryAlignmentAdmission & { allowed: true };

export interface DeliveryAlignmentAdmissionClient {
  admitDeliveryAlignment(input: { subscriptionId: string; scheduledAt: string; asOf: string }): Promise<DeliveryAlignmentAdmission>;
}

export function parseDeliveryAlignmentAdmissionResponse(
  data: unknown,
  error: { code?: string; message?: string } | null,
): DeliveryAlignmentAdmission {
  if (error) {
    throw new Error(`subscription_delivery_alignment_admission_failed: ${error.message ?? error.code ?? "unknown"}`);
  }
  if (!isRecord(data)
    || typeof data.allowed !== "boolean"
    || typeof data.state !== "string"
    || typeof data.reason !== "string") {
    throw new Error("subscription_delivery_alignment_admission_invalid_response");
  }
  return { allowed: data.allowed, state: data.state, reason: data.reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
