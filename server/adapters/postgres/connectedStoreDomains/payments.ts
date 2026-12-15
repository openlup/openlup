export const orderRefundRequests = {
  table: "payment_order_refund_requests",
  forward: /^db\/platform\/migrations\/[0-9]{14}_order_refunds\.sql$/u,
} as const;

export const paymentsDomain = {
  outsideProfile: {
    // Installation attestation carries no customer data. Export only the count.
    "public.payment_capture_time_test_qualification": { disposition: "target-payment-qualification", preserveTarget: false },
  },
  owned: {
    renewalAttemptsAndGrants: [
      "subscription_cycle_payment_attempts",
      "subscription_cycle_dispatch_grants",
    ],
    // Private companion rows of the compatible payment_truth_events above.
    all: [
      "payment_simulator_attempts",
      "payment_simulator_observations",
      "payment_provider_states",
      "payment_provider_attempts",
      "payment_provider_attempt_evidence",
      "payment_provider_receipts",
      "payment_provider_transitions",
      "payment_method_refs",
      "payment_method_ref_receipts",
      "payment_method_recovery_authorities",
      "payment_provider_reconciliation_runs",
      "payment_prepared_absence_reopens",
      "payment_dunning_case_attribution",
      "payment_refund_evidence",
      "payment_order_refund_requests",
    ],
  },
  restore: {
    methodRefs: [
      "payment_method_refs",
      "payment_method_ref_receipts",
    ],
    simulatorProviderAndTruth: [
      "payment_simulator_attempts",
      "payment_simulator_observations",
      "payment_provider_states",
      "payment_provider_attempts",
      "payment_provider_attempt_evidence",
      "payment_provider_receipts",
      "payment_provider_transitions",
      "payment_truth_events",
      "payment_truth_reconciliation_evidence",
    ],
    recoveryAuthorities: [
      "payment_method_recovery_authorities",
    ],
    reconciliationAndEvidence: [
      "payment_provider_reconciliation_runs",
      "payment_prepared_absence_reopens",
      "payment_dunning_case_attribution",
      "payment_refund_evidence",
      "payment_order_refund_requests",
    ],
  },
  allowedInsertTriggers: {},
} as const;
