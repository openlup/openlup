import { collectPaidFulfillmentRecoveryCandidates as collectPlatformCandidates } from "@openlup/platform/fulfillment";

export type PaidFulfillmentRecoveryAction =
  | "wait_for_outbox" | "requeue_discarded_order_paid_outbox" | "inspect_processed_without_effect"
  | "inspect_missing_order_paid_outbox"
  | "monitor_dispatch" | "inspect_missing_dispatch_ref" | "inspect_stale_dispatch_submission"
  | "inspect_uncertain_dispatch" | "inspect_failed_dispatch"
  | "inspect_created_dispatch_without_provider_order_id" | "inspect_terminal_dispatch"
  | "inspect_unknown_dispatch_status";

export type PaidFulfillmentRecoveryReason =
  | "paid_order_without_fulfillment_order" | "order_paid_outbox_missing" | "order_paid_outbox_discarded"
  | "order_paid_outbox_processed_without_fulfillment" | "omnipack_dispatch_in_progress"
  | "omnipack_fulfillment_without_dispatch_ref" | "omnipack_dispatch_submission_stale"
  | "omnipack_dispatch_outcome_uncertain" | "omnipack_dispatch_failed"
  | "omnipack_dispatch_created_without_provider_order_id"
  | "omnipack_dispatch_terminal_without_progress" | "omnipack_dispatch_status_unknown";

export type PaidFulfillmentRecoveryPosture =
  | "automatic_local_requeue_safe" | "wait_for_existing_automation" | "operator_review_required";

export type PaidFulfillmentOrderRow = Record<string, unknown> & {
  id: string; status?: string | null; mode?: string | null;
  created_at?: string | null; updated_at?: string | null;
};

export type PaidFulfillmentOrderEvidenceRow = Record<string, unknown> & {
  id: string; order_id: string; provider_kind?: string | null; status?: string | null;
  created_at?: string | null; updated_at?: string | null;
};

export type PaidFulfillmentDispatchRefRow = Record<string, unknown> & {
  id?: string | null; fulfillment_order_id: string; provider_order_id?: string | null;
  status?: string | null; created_at?: string | null; updated_at?: string | null;
};

export type PaidFulfillmentOutboxEventRow = Record<string, unknown> & {
  id: string; event_type: string; status: string; aggregate_id?: string | null;
  created_at?: string | null; updated_at?: string | null; available_at?: string | null;
  attempts?: number | null;
};

export type PaidFulfillmentRecoveryCandidate = {
  orderId: string; orderStatus: string; orderMode: string | null;
  fulfillmentOrderId: string | null; providerKind: string | null;
  dispatchRefId: string | null; dispatchStatus: string | null;
  outboxEventId: string | null; outboxStatus: string | null; outboxAttempts: number | null;
  reason: PaidFulfillmentRecoveryReason;
  recommendedAction: PaidFulfillmentRecoveryAction;
  recoveryPosture: PaidFulfillmentRecoveryPosture;
  ageSeconds: number;
};

export type PaidFulfillmentRecoveryPlan = { checkedOrders: number; candidates: PaidFulfillmentRecoveryCandidate[] };

export type RequeueDiscardedOrderPaidOutboxResult = { requeuedCount: number; eventIds: string[] };

export function collectPaidFulfillmentRecoveryCandidates(input: {
  orders: PaidFulfillmentOrderRow[];
  fulfillmentOrders: PaidFulfillmentOrderEvidenceRow[];
  omnipackDispatchRefs?: PaidFulfillmentDispatchRefRow[];
  orderPaidOutboxEvents: PaidFulfillmentOutboxEventRow[];
  now: Date;
  minimumAgeSeconds?: number;
  dispatchSubmissionStaleSeconds?: number;
}): PaidFulfillmentRecoveryPlan {
  const plan = collectPlatformCandidates({
    providerRef: "omnipack",
    orders: input.orders,
    fulfillmentOrders: input.fulfillmentOrders,
    dispatchRefs: input.omnipackDispatchRefs,
    orderPaidOutboxEvents: input.orderPaidOutboxEvents,
    now: input.now,
    minimumAgeSeconds: input.minimumAgeSeconds,
    dispatchSubmissionStaleSeconds: input.dispatchSubmissionStaleSeconds,
  });
  return {
    checkedOrders: plan.checkedOrders,
    candidates: plan.candidates.map((candidate) => ({
      ...candidate,
      reason: candidate.reason.replace(/^provider_/, "omnipack_") as PaidFulfillmentRecoveryReason,
    })),
  };
}
