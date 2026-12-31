/** Thank-you URL carrying the ids the recap endpoint needs (cross-device). */
export function thankYouUrlFor(
  thankYouPath: string,
  ctx: { orderRef: string; orderId?: string; clientId?: string },
): string {
  const params = new URLSearchParams({ order: ctx.orderRef });
  if (ctx.orderId) params.set("orderId", ctx.orderId);
  if (ctx.clientId) params.set("clientId", ctx.clientId);
  return `${thankYouPath}?${params.toString()}`;
}

/** Failure URL carrying the order ref + id so the failure page can offer recovery. */
export function paymentFailedUrlFor(
  paymentFailedPath: string,
  ctx: {
    orderRef?: string;
    orderId?: string;
    paymentIntentId?: string;
    clientId?: string;
    journeyId?: string;
    reason?: "card_declined" | "expired" | "cancelled" | "technical";
  },
): string {
  const params = new URLSearchParams();
  if (ctx.orderRef) params.set("order", ctx.orderRef);
  if (ctx.orderId) params.set("orderId", ctx.orderId);
  if (ctx.paymentIntentId) params.set("paymentIntentId", ctx.paymentIntentId);
  if (ctx.clientId) params.set("clientId", ctx.clientId);
  if (ctx.journeyId) params.set("journeyId", ctx.journeyId);
  if (ctx.reason) params.set("reason", ctx.reason);
  const qs = params.toString();
  return qs ? `${paymentFailedPath}?${qs}` : paymentFailedPath;
}

export function paymentStatusUrlFor(
  paymentPath: string,
  result: {
    orderRef?: string;
    orderId?: string;
    paymentIntentId?: string;
    clientId?: string;
    providerPaymentId?: string | null;
    reason?: "technical";
  },
): string {
  const params = new URLSearchParams({ order: result.orderRef ?? "" });
  if (result.orderId && result.paymentIntentId && result.clientId) {
    params.set("orderId", result.orderId);
    params.set("paymentIntentId", result.paymentIntentId);
    params.set("clientId", result.clientId);
  }
  if (result.providerPaymentId) params.set("providerPaymentId", result.providerPaymentId);
  if (result.reason) params.set("reason", result.reason);
  return `${paymentPath}?${params.toString()}`;
}

export function accountOrderRetryUrlFor(dashboardPath: string, petId?: string | null): string {
  const params = new URLSearchParams({ zamowienie: "configurator" });
  if (petId) params.set("pet", petId);
  return `${dashboardPath}?${params.toString()}`;
}
