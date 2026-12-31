import type { OmsControlPlaneOrder } from "../contracts/omsTypes.js";
export * from "./omsControlPlaneSchemas.js";

export function omsControlPlaneActions(status: OmsControlPlaneOrder["status"], activeHoldCount: number): OmsControlPlaneOrder["actions"] {
  const terminal = status === "cancelled" || status === "refunded";
  return {
    createHold: { allowed: !terminal, reason: terminal ? "order_terminal" : null },
    releaseHold: { allowed: activeHoldCount > 0, reason: activeHoldCount > 0 ? null : "no_active_hold" },
    cancelOrder: { allowed: status === "pending_payment", reason: status === "pending_payment" ? null : "payment_state_ineligible" },
    markRefunded: { allowed: status === "paid", reason: status === "paid" ? null : "payment_state_ineligible" },
  };
}
