export type WebhookStage = "historical_replay" | "evidence" | "method_owner" | "composition" | "event_ingest" | "result_apply"
  | "unmatched_payment_report" | "method_reference" | "after_processed" | "setup_close"
  | "acknowledge";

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
  // Other refusals the result SQL can raise from the owners it calls.
  "accounting_document_positions_required", "accounting_document_request_invalid_input",
  "accounting_document_request_order_not_found", "accounting_document_request_order_not_paid",
  "commerce_checkout_compensation_invalid_input", "commerce_checkout_compensation_key_conflict",
  "commerce_destination_frozen_ref_invalid", "commerce_destination_invalid_scope", "commerce_destination_origin_ambiguous",
  "commerce_destination_owner_mismatch", "commerce_destination_parent_missing", "commerce_destination_unavailable",
  "commerce_renewal_outcome_already_terminal", "commerce_renewal_outcome_attempt_not_prepared",
  "commerce_renewal_outcome_external_ack_mismatch", "commerce_renewal_outcome_intent_not_found",
  "commerce_renewal_outcome_invalid_input", "commerce_renewal_outcome_operation_not_found",
  "commerce_settlement_record_cycle_not_found", "commerce_settlement_record_cycle_not_payable",
  "commerce_settlement_record_external_reference_immutable", "commerce_settlement_record_intent_already_settled",
  "commerce_settlement_record_intent_not_found", "commerce_settlement_record_invalid_input",
  "commerce_settlement_record_order_not_payable", "customer_billing_shipment_mismatch",
  "fulfillment_purchase_release_invalid_input", "fulfillment_purchase_reservation_idempotency_conflict",
  "inventory_admission_busy", "inventory_admission_isolation_unsupported", "inventory_reservation_not_found",
  "invoicing_capture_busy", "invoicing_capture_invalid", "invoicing_source_or_key_conflict",
  "payment_decline_notice_timing_policy_invalid", "payment_method_recovery_authority_context_mismatch",
  "payment_simulator_event_identity_mismatch", "payment_simulator_evidence_mismatch",
  "subscription_dunning_replay_unavailable", "subscription_retry_attempt_conflict",
  "subscription_retry_definite_decline_required", "subscription_retry_failure_required", "subscription_retry_invalid_input",
  "subscription_retry_not_prepared", "subscription_retry_not_unpaid", "subscription_retry_positive_evidence_required",
  "subscription_retry_replay_conflict", "subscription_retry_schedule_policy_invalid",
  "subscription_webhook_dunning_intent_not_found", "subscription_webhook_dunning_invalid_input", "wrong_attempt",
  // Refusals only the managed SQL tree can raise.
  "commerce_webhook_confirm_intent_not_found", "commerce_webhook_confirm_invalid_input",
  "paid_activation_card_recovery_invalid_input", "paid_activation_card_recovery_subscription_not_found",
  "paid_activation_card_recovery_verified_card_missing", "payment_control_result_aggregate_changed",
  "payment_control_result_cycle_not_found", "payment_control_result_subscription_not_found",
  "subscription_confirm_invalid_input", "subscription_confirm_order_not_found", "subscription_confirm_order_not_paid",
  "subscription_confirm_order_not_subscription_cycle", "subscription_confirm_payment_intent_not_found",
  "subscription_confirm_payment_not_succeeded", "subscription_confirm_subscription_not_found",
  "subscription_recovery_retry_invalid_input", "tpay_alias_guard_invalid_method", "tpay_alias_guard_subscription_mismatch",
  // Stored method changes and the managed webhook adapters.
  "commerce_webhook_confirm_failed", "method_ref_deactivate_failed", "method_ref_lookup_failed", "method_ref_refresh_failed",
  "method_update_retry_lookup_failed", "paid_email_dispatch_scope_lookup_failed", "payment_method_delivery_consumer_unavailable",
  "payment_method_ref_deactivate_invalid_input", "payment_method_ref_link_failed", "payment_method_ref_not_found",
  "payment_provider_attempt_record_readback_invalid", "payment_provider_intent_readback_invalid",
  "payment_webhook_apply_result_unavailable", "payment_webhook_mark_setup_event_processed_unavailable",
  "payment_webhook_paid_activation_card_recovery_unavailable", "payment_webhook_subscription_confirmation_unavailable",
  "subscription_group_method_bound", "subscription_recovery_retry_failed", "subscription_webhook_dunning_attempt_ambiguous",
  "subscription_webhook_dunning_attempt_lookup_failed", "subscription_webhook_dunning_attempt_unattributed",
  "subscription_webhook_dunning_rpc_unavailable", "supabase_query_failed", "tpay_method_ref_upsert_failed", "tpay_webhook_lookup_failed",
  "tpay_webhook_lookup_invalid",
  "payment_method_ref_link_invalid_input", "payment_method_ref_link_not_active", "payment_method_ref_subscription_not_found",
  "subscription_confirm_invalid_status", "subscription_webhook_dunning_failed",
  "subscription_dunning_case_already_recovered", "subscription_dunning_client_not_found", "subscription_dunning_cycle_mismatch",
  "subscription_dunning_invalid_input", "subscription_dunning_order_mismatch", "subscription_dunning_payment_intent_mismatch",
  "subscription_dunning_retry_attempt_stale", "subscription_dunning_subscription_not_found",
  "subscription_webhook_dunning_cycle_mismatch", "subscription_webhook_dunning_order_mismatch",
  "subscription_webhook_dunning_subscription_mismatch", "subscription_webhook_dunning_subscription_not_found",
  // Tax transaction recorded after a verified result.
  "tax_transaction_accepted_quote_missing", "tax_transaction_calculation_not_found", "tax_transaction_committed_snapshot_missing",
  "tax_transaction_conflict", "tax_transaction_increment_unsupported", "tax_transaction_invalid_input", "tax_transaction_invalid_transition",
  "tax_transaction_not_found", "tax_transaction_order_not_found", "tax_transaction_position_mapping_incomplete",
  "tax_transaction_refund_unproven", "tax_transaction_reverse_unconfirmed", "tax_transaction_shipping_mapping_incomplete",
  ...TAX_CODES.flatMap(code => [`tax_transaction_commit_failed:${code}`, `tax_transaction_reverse_failed:${code}`]),
]);

/** The PostgreSQL driver reports these connection failures without a code. */
const CONNECTION_MESSAGES = new Set(["Connection terminated", "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout", "timeout exceeded when trying to connect", "timeout expired", "Query read timeout",
  "Client has encountered a connection error and is not queryable", "Client was closed and is not queryable",
  "The server does not support SSL connections", "There was an error establishing an SSL connection",
  "Cannot use a pool after calling end on the pool"]);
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

/** One guarded read, so that an unusual thrown value cannot disturb the response. */
function read(error: unknown, key: "message" | "code" | "cause"): unknown {
  try { return typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : undefined; }
  catch { return undefined; }
}

/** A raised `code: detail` without a known database cause is reported by its listed code alone. */
function ownReason(error: unknown): string {
  const message = read(error, "message");
  if (typeof message === "string") {
    if (REASONS.has(message)) return message;
    if (CONNECTION_MESSAGES.has(message)) return "database_unavailable";
  }
  const database = databaseReason(read(error, "code"));
  const code = typeof message === "string" ? message.split(": ", 1)[0]! : "";
  return database === "unclassified" && REASONS.has(code) ? code : database;
}

/** Returns only fixed text. An adapter that wraps a database error attaches it as `cause`, which names the failure better. */
export function webhookFailureReason(error: unknown): string {
  const cause = ownReason(read(error, "cause"));
  return cause === "unclassified" ? ownReason(error) : cause;
}
