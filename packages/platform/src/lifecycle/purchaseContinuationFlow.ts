import type { StorefrontFlowDescriptor } from "./storefrontFlowReadiness.js";

type ScenarioControl = { readonly kind: string; readonly action?: string; readonly negates: string | null };

/**
 * Control identities projected from the storefront scenario catalogue. App verification uses this inert data without
 * loading the proof runner. The lifecycle tests compare every entry with the runner's effective controls.
 * @internal
 */
export const storefrontScenarioControls: Readonly<Record<string, {
  readonly expected: readonly ScenarioControl[];
  readonly autoProgress?: { readonly action: string; readonly expected: ScenarioControl };
}>> = {
  lost_response_reload: { expected: [{ kind: "block_read", negates: "awaiting_payment" }] },
  duplicate_submit: { expected: [{ kind: "none", negates: null }] },
  lost_response_edited_payload: { expected: [
    { kind: "other_policy", negates: "awaiting_payment" },
    { kind: "other_policy", negates: "details_changed" },
  ] },
  reload_pending_attempt: { expected: [{ kind: "block_read", negates: "paid" }] },
  decline_retry: {
    expected: [{ kind: "omit_action", action: "retry_payment", negates: "paid" }],
    autoProgress: { action: "retry_payment", expected: { kind: "block_read", negates: "paid" } },
  },
  paid_pending_activation: { expected: [{ kind: "block_read", negates: "paid_pending_activation" }] },
  client_action_pending_reload_return: { expected: [{ kind: "block_read", negates: "paid" }] },
};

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
    Object.freeze({ id: "fixture_preview", scenarios: Object.freeze([
      ...recovery,
      Object.freeze({ id: "paid_pending_activation", result: "passed" }),
    ] as const) }),
    Object.freeze({ id: "postgres_sandbox", scenarios: Object.freeze([
      ...recovery,
      Object.freeze({ id: "reload_pending_attempt", result: "passed" }),
      Object.freeze({ id: "decline_retry", result: "passed" }),
    ] as const) }),
  ]),
  gaps: Object.freeze([Object.freeze({
    observed: "paid_pending_activation is outside the required postgres_sandbox coverage.",
    cause: "The starter PostgreSQL driver does not produce activation_pending.",
    fix: "Use the fixture proof for UI evidence. PostgreSQL coverage for this scenario requires a driver that can produce activation_pending.",
    recheck: "Run npm run proof:fixture -- --scenario paid_pending_activation, then run ./lifecycle verify.",
  })]),
});
