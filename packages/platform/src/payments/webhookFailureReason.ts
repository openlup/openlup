export type WebhookStage = "historical_replay" | "evidence" | "method_owner" | "composition" | "event_ingest" | "result_apply"
  | "unmatched_payment_report" | "method_reference" | "after_processed" | "setup_close";

/** The tax contract's refusal and unavailable codes; the owning test checks this list against that contract. */
const TAX_CODES = [
  "tax_invalid_input", "tax_scope_mismatch", "tax_class_missing", "tax_rule_missing", "tax_coverage_undeclared",
  "tax_coverage_inconsistent", "tax_breakdown_incomplete", "tax_amount_out_of_range", "tax_reference_conflict",
  "tax_calculation_unusable", "tax_calculation_expired", "tax_calculation_closed", "tax_close_not_eligible",
  "tax_operation_unsupported", "tax_reversal_unsubstantiated", "tax_coverage_evidence_unavailable",
  "tax_fiscal_validity_unavailable", "tax_adapter_unavailable",
];

/** Complete messages that name a cause. A message is only compared with this list, never copied from the error. */
const REASONS = new Set([
  // Event receipt and result application.
  "payment_event_receipt_unavailable", "payment_event_fingerprint_invalid", "commerce_payment_event_idempotency_conflict",
  "payment_control_event_invalid_or_unverified", "payment_control_mark_setup_event_invalid_input", "payment_provider_scope_mismatch",
  "payment_provider_result_readback_invalid", "payment_control_intent_aggregate_changed",
  "payment_control_result_active_attempt_not_found", "payment_control_result_amount_mismatch", "payment_control_result_currency_mismatch",
  "payment_control_result_event_mismatch", "payment_control_result_evidence_mismatch", "payment_control_result_idempotency_conflict",
  "payment_control_result_intent_not_found", "payment_control_result_invalid_input", "payment_control_result_order_not_found",
  "payment_control_result_refund_or_dispute_requires_success", "payment_control_result_refund_snapshot_unproven",
  "payment_control_result_success_evidence_required", "payment_refund_capture_unproven", "payment_refund_evidence_conflict",
  "payment_refund_evidence_required", "payment_renewal_refund_positions_required", "native_cumulative_refund_unsupported",
  // Payment truth.
  "payment_truth_event_fingerprint_conflict", "payment_truth_event_invalid", "payment_truth_event_not_found",
  "payment_truth_failure_class_invalid", "payment_truth_readback_invalid", "payment_truth_reconciliation_fingerprint_conflict",
  "payment_truth_reconciliation_invalid", "payment_truth_refusal_classification_required", "payment_truth_settlement_money_mismatch",
  "payment_truth_terminal_outcome_invalid",
  // Stored methods.
  "payment_method_ref_active_requires_active_status", "payment_method_ref_expired_cannot_be_active", "payment_method_ref_invalid_input",
  "missing_provider_method_ref", "payment_method_cross_client", "payment_method_invalid", "payment_method_revoked",
  "payment_method_requires_action",
  // Subscription activation, renewal and dunning.
  "subscription_activation_edit_window_invalid", "subscription_activation_invalid_input", "subscription_activation_key_conflict",
  "subscription_activation_not_declared", "subscription_activation_order_compensated", "subscription_activation_order_not_found",
  "subscription_activation_order_not_paid", "subscription_activation_payment_fingerprint_conflict",
  "subscription_activation_payment_not_captured", "starter_renewal_attachment_pending",
  "commerce_renewal_outcome_fingerprint_conflict", "commerce_renewal_outcome_idempotency_conflict", "settlement_channel_not_configured",
  "subscription_renewal_cycle_correlation_required", "subscription_renewal_prepared_artifacts_missing",
  "subscription_renewal_provider_attempt_conflict", "subscription_renewal_provider_money_mismatch",
  "subscription_renewal_provider_readback_mismatch", "subscription_renewal_provider_result_required",
  "subscription_dunning_case_not_found", "subscription_dunning_case_unattributed", "subscription_dunning_failed_attempt_ambiguous",
  "subscription_dunning_failed_attempt_rung_mismatch", "subscription_dunning_failed_attempt_unattributed",
  "subscription_dunning_idempotency_conflict", "subscription_dunning_subscription_cancelled", "subscription_retry_cadence_invalid",
  // Tax transaction recorded after a verified result.
  "tax_transaction_accepted_quote_missing", "tax_transaction_calculation_not_found", "tax_transaction_committed_snapshot_missing",
  "tax_transaction_conflict", "tax_transaction_increment_unsupported", "tax_transaction_invalid_input", "tax_transaction_invalid_transition",
  "tax_transaction_not_found", "tax_transaction_order_not_found", "tax_transaction_position_mapping_incomplete",
  "tax_transaction_refund_unproven", "tax_transaction_reverse_unconfirmed", "tax_transaction_shipping_mapping_incomplete",
  ...TAX_CODES.flatMap(code => [`tax_transaction_commit_failed:${code}`, `tax_transaction_reverse_failed:${code}`]),
]);

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT"]);

function databaseReason(code: unknown): string {
  if (typeof code !== "string") return "unclassified";
  if (CONNECTION_CODES.has(code)) return "database_unavailable";
  if (!/^[0-9A-Z]{5}$/u.test(code)) return "unclassified";
  if (/^(?:08|53|57P)/u.test(code)) return "database_unavailable";
  if (code === "40001" || code === "40P01" || code === "55P03") return "database_contention";
  if (code.startsWith("42")) return "database_contract_mismatch";
  return code.startsWith("23") ? "database_constraint_refused" : "unclassified";
}

/** Text used only to route the response. An unreadable thrown value routes to the generic failure. */
export function readFailureMessage(error: unknown): string {
  try { return error instanceof Error ? String(error.message) : String(error); }
  catch { return ""; }
}

export function webhookFailureReason(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "unclassified";
    const message = error.message;
    return REASONS.has(message) ? message : databaseReason("code" in error ? error.code : undefined);
  } catch { return "unclassified"; }
}
