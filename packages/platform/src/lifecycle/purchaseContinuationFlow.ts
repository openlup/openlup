import type { StorefrontFlowDescriptor } from "./storefrontFlowReadiness.js";

const recovery = Object.freeze([
  Object.freeze({ id: "lost_response_reload", result: "passed" }),
  Object.freeze({ id: "duplicate_submit", result: "safety_only" }),
  Object.freeze({ id: "lost_response_edited_payload", result: "passed" }),
] as const);

/** The installed purchase continuation operations and proof obligations. @experimental */
export const purchaseContinuationFlow: StorefrontFlowDescriptor = Object.freeze({
  id: "purchase_continuation",
  supported: true,
  operations: Object.freeze(["checkout.create", "checkout.read", "checkout.continuation", "checkout.payment", "checkout.recovery"]),
  channels: Object.freeze([Object.freeze({ id: "browser_ui", widths: Object.freeze([320, 1280]) })]),
  tiers: Object.freeze([
    Object.freeze({ id: "fixture_preview", scenarios: recovery }),
    Object.freeze({ id: "postgres_sandbox", scenarios: Object.freeze([
      ...recovery,
      Object.freeze({ id: "reload_pending_attempt", result: "passed" }),
      Object.freeze({ id: "decline_retry", result: "passed" }),
      Object.freeze({ id: "paid_pending_activation", result: "passed" }),
    ] as const) }),
  ]),
});
