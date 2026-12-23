import { types } from "node:util";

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
  "payment_control_result_attempt_mismatch", "payment_control_result_attempt_unresolved",
  "payment_control_result_active_attempt_not_found", "payment_control_result_amount_mismatch", "payment_control_result_currency_mismatch",
  "payment_control_result_event_mismatch", "payment_control_result_evidence_mismatch", "payment_control_result_idempotency_conflict",
  "payment_control_result_intent_not_found", "payment_control_result_invalid_input", "payment_control_result_order_not_found",
  "payment_control_result_refund_or_dispute_requires_success", "payment_control_result_refund_snapshot_unproven",
  "payment_control_result_success_evidence_required", "payment_control_result_terminal_intent", "payment_method_ref_idempotency_conflict",
  "payment_refund_capture_unproven", "payment_refund_evidence_conflict",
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
  "subscription_recovery_retry_invalid_input",
  // Stored method changes and the managed webhook adapters.
  "commerce_webhook_confirm_failed", "method_ref_deactivate_failed", "method_ref_lookup_failed", "method_ref_refresh_failed",
  "method_update_retry_lookup_failed", "paid_email_dispatch_scope_lookup_failed", "payment_method_delivery_consumer_unavailable",
  "payment_method_ref_deactivate_invalid_input", "payment_method_ref_link_failed", "payment_method_ref_not_found",
  "payment_provider_attempt_record_readback_invalid", "payment_provider_intent_readback_invalid",
  "payment_webhook_apply_result_unavailable", "payment_webhook_mark_setup_event_processed_unavailable",
  "payment_webhook_paid_activation_card_recovery_unavailable", "payment_webhook_subscription_confirmation_unavailable",
  "subscription_group_method_bound", "subscription_recovery_retry_failed", "subscription_webhook_dunning_attempt_ambiguous",
  "subscription_webhook_dunning_attempt_lookup_failed", "subscription_webhook_dunning_attempt_unattributed",
  "subscription_webhook_dunning_rpc_unavailable", "supabase_query_failed",
  "missing_client_id", "missing_id",
  "payment_method_ref_link_invalid_input", "payment_method_ref_link_not_active", "payment_method_ref_subscription_not_found",
  "subscription_confirm_invalid_status", "subscription_webhook_dunning_failed",
  "subscription_dunning_case_already_recovered", "subscription_dunning_client_not_found", "subscription_dunning_cycle_mismatch",
  "subscription_dunning_invalid_input", "subscription_dunning_order_mismatch", "subscription_dunning_payment_intent_mismatch",
  "subscription_dunning_retry_attempt_stale", "subscription_dunning_subscription_not_found",
  "subscription_webhook_dunning_cycle_mismatch", "subscription_webhook_dunning_order_mismatch",
  "subscription_webhook_dunning_subscription_mismatch", "subscription_webhook_dunning_subscription_not_found",
  // Refusals from the triggers and owners that a paid purchase, renewal or refund reaches.
  "accounting_document_position_sum_mismatch", "catalog_acceptance_immutable", "catalog_acceptance_invalid",
  "catalog_acceptance_line_mismatch", "catalog_acceptance_receipt_mismatch", "catalog_acceptance_snapshot_immutable",
  "catalog_acceptance_snapshot_mismatch", "catalog_accepted_reference_invalid", "catalog_accepted_reference_mismatch",
  "catalog_admission_line_ineligible", "catalog_admission_quote_authority_required", "catalog_lifecycle_raw_status_fenced",
  "catalog_publication_attributes_invalid", "catalog_publication_axes_invalid", "catalog_publication_candidate_invalid",
  "catalog_publication_content_invalid", "catalog_publication_document_invalid", "catalog_publication_facts_invalid",
  "catalog_publication_gtin_invalid", "catalog_publication_manifest_invalid", "catalog_publication_sku_revision_invalid",
  "catalog_publication_sku_title_invalid", "catalog_publication_wire_invalid", "catalog_retained_revision_unavailable",
  "channel_control_actor_required", "channel_control_human_required", "channel_ingest_channel_not_found",
  "channel_ingest_invalid_input", "channel_purchase_alias_conflict", "channel_purchase_alias_expansion_conflict",
  "channel_purchase_alias_normalized_conflict", "channel_purchase_authored_receipt", "channel_purchase_bytes_invalid",
  "channel_purchase_capture_conflict", "channel_purchase_capture_identity", "channel_purchase_capture_immutable",
  "channel_purchase_capture_retained", "channel_purchase_connection_retained", "channel_purchase_fake_adoption",
  "channel_purchase_header_money_invalid", "channel_purchase_job_not_live", "channel_purchase_line_identity",
  "channel_purchase_line_money_invalid", "channel_purchase_nested_shape", "channel_purchase_original_page_required",
  "channel_purchase_packet_invalid", "channel_purchase_packet_keys", "channel_purchase_partial_alias",
  "channel_purchase_product_quantity", "channel_purchase_progress_receipt_required", "channel_purchase_raw_capture_denied",
  "channel_purchase_raw_progress_denied", "channel_purchase_scope_conflict", "channel_purchase_source_identity",
  "channel_purchase_source_immutable", "channel_purchase_source_invalid", "channel_purchase_truncate_forbidden",
  "commerce_order_adjustments_append_only", "commerce_order_draft_expired", "commerce_order_draft_idempotency_conflict",
  "commerce_order_draft_invalid_idempotency_key", "commerce_order_draft_invalid_purchase_selection",
  "commerce_order_draft_invalid_renewal_groups", "commerce_order_draft_mixed_promotion_unsupported",
  "commerce_order_line_sum_mismatch", "commerce_order_money_v2_check_state_unavailable", "commerce_order_money_v2_mismatch",
  "commerce_promotion_claim_money_frozen", "commerce_renewal_active_reservation_required",
  "commerce_renewal_artifact_state_conflict", "commerce_renewal_attempt_ack_fingerprint_conflict",
  "commerce_renewal_attempt_ack_idempotency_conflict", "commerce_renewal_attempt_ack_invalid_input",
  "commerce_renewal_attempt_ack_not_prepared", "commerce_renewal_invalid_line", "commerce_renewal_invalid_snapshot",
  "commerce_renewal_operation_not_found", "commerce_renewal_reservation_required", "commerce_renewal_stale_claim",
  "commerce_settlement_open_amount_mismatch", "commerce_settlement_open_invalid_input",
  "commerce_settlement_open_order_already_has_intent", "commerce_settlement_open_order_not_found",
  "commerce_settlement_open_order_not_payable", "event_projection_immutable", "event_source_handoff_required",
  "event_source_immutable", "paid_source_fabrication_forbidden", "paid_source_order_invalid", "paid_source_trigger_required",
  "payment_control_attempt_idempotency_conflict", "payment_control_attempt_intent_not_found",
  "payment_control_attempt_intent_not_retryable", "payment_control_attempt_invalid_input",
  "payment_control_attempt_invalid_next_action", "payment_control_attempt_preflight_provider_call",
  "payment_control_attempt_preflight_provider_facts", "payment_control_intent_existing_payment_mismatch",
  "payment_control_intent_idempotency_conflict", "payment_control_intent_invalid_input",
  "payment_control_intent_invalid_one_time_target", "payment_control_intent_invalid_subscription_target",
  "payment_control_intent_order_already_has_intent", "payment_control_intent_order_amount_mismatch",
  "payment_control_intent_order_not_found", "payment_control_intent_order_not_payable",
  "payment_control_intent_subscription_order_mismatch", "payment_method_expiry_warning_days_policy_invalid",
  "payment_refund_amount_mismatch", "payment_refund_invalid_target", "payment_refund_quantity_exceeded",
  "payment_refund_unsupported_order", "refund_source_order_invalid", "refund_source_trigger_required",
  "subscription_command_ambiguous_idempotency_key", "subscription_command_forbidden", "subscription_command_idempotency_conflict",
  "subscription_command_invalid_input", "subscription_command_payment_blocked", "subscription_command_renewal_terms_missing",
  "subscription_command_reserved_idempotency_key", "subscription_command_unsupported_action",
  "subscription_configured_offer_immutable", "subscription_delivery_alignment_admission_required",
  "subscription_delivery_alignment_protected", "subscription_delivery_alignment_stale_schedule",
  "subscription_edit_below_minimum_order_units", "subscription_edit_catalog_unavailable", "subscription_edit_forbidden",
  "subscription_edit_idempotency_conflict", "subscription_edit_invalid_idempotency_key", "subscription_edit_invalid_lines",
  "subscription_edit_invalid_opt_in_binding", "subscription_edit_invalid_request", "subscription_edit_not_found",
  "subscription_edit_price_context_missing", "subscription_edit_quote_already_used", "subscription_edit_quote_drift",
  "subscription_edit_quote_expired", "subscription_edit_quote_not_accepted", "subscription_edit_quote_required",
  "subscription_edit_stale_template", "subscription_edit_window_closed", "subscription_lifecycle_forbidden",
  "subscription_lifecycle_payment_blocked", "subscription_offer_policy_immutable", "subscription_purchase_group_refund_not_allowed",
  "subscription_purchase_groups_not_ready", "subscription_renewal_purchase_conflict", "subscription_renewal_purchase_invalid",
  "subscription_renewal_purchase_selection_mismatch", "subscription_reprice_minimum_base_units_unavailable",
  "subscription_simulated_refund_not_allowed", "subscription_terms_acceptance_client_not_found",
  "subscription_terms_acceptance_conflict", "subscription_terms_acceptance_invalid_input",
  "subscription_terms_acceptance_order_not_found", "subscription_terms_acceptance_subscription_not_found",
  "tax_transaction_refund_out_of_order",
  // The same reach in the managed SQL tree.
  "commerce_oms_closed_order_release_idempotency_mismatch", "commerce_oms_closed_order_release_invalid_input",
  "commerce_oms_closed_order_release_scope_forbidden", "commerce_oms_release_hold_not_found", "commerce_order_item_money_frozen",
  "commerce_order_money_frozen", "communication_email_delivery_invalid_input", "communication_invalid_contact_link",
  "communication_invalid_email", "inventory_external_provider_insufficient_available_stock",
  "inventory_external_provider_location_missing", "inventory_external_provider_sku_not_found",
  "inventory_external_provider_stock_missing", "inventory_external_provider_stock_stale", "inventory_lot_not_consumable",
  "inventory_lot_not_found", "inventory_reservation_allocation_incomplete", "inventory_reservation_insufficient_available_stock",
  "inventory_reservation_invalid_quantity", "inventory_reservation_payment_status_not_reservable",
  "promotion_code_definition_changed", "promotion_code_product_floor_breached", "promotion_code_snapshot_invalid",
  "promotion_code_snapshot_money_mismatch", "promotion_code_snapshot_revision_mismatch", "subscription_active_requires_lines",
  "subscription_cycle_order_stale_template_snapshot", "subscription_invalid_status_transition",
  "subscription_offer_policy_pair_invalid", "subscription_starter_pack_immutable", "subscription_template_snapshot_no_lines",
  "subscription_template_snapshot_subscription_not_found",
  // The native rail, renewals and the starter's own steps after a payment.
  "payment_provider_attempt_readback_invalid", "payment_provider_mode_mismatch", "payment_reconciliation_evidence_readback_invalid",
  "provider_attempt_in_flight", "refund_reconciliation_required", "starter_acquisition_admission_binding_required",
  "starter_acquisition_eligibility_binding_required", "starter_quote_refresh_required", "starter_subscription_channel_required",
  "starter_subscription_settlement_mismatch", "subscription_disclosure_mismatch", "subscription_provider_channel_required",
  "subscription_renewal_external_attempt_ref_required", "subscription_renewal_prepare_response_invalid",
  "subscription_renewal_provider_intent_mismatch", "subscription_renewal_provider_request_mismatch",
  "subscription_renewal_success_external_ref_required", "subscription_renewal_transaction_required",
  // The modules that those steps share.
  "acquisition_terms_not_effective", "base_price_not_found", "native_instant_invalid",
  "payment_capture_review_attempt_readback_invalid", "payment_method_ref_cannot_become_active",
  "payment_method_ref_switch_invalid_input", "payment_reconciliation_apply_readback_invalid",
  "payment_reconciliation_claim_readback_invalid", "payment_reconciliation_failure_cannot_terminalize",
  "payment_reconciliation_input_invalid", "payment_reconciliation_interactive_reopen_readback_invalid",
  "payment_reconciliation_reopen_readback_invalid", "payment_source_fingerprint_input_invalid", "payment_truth_amount_invalid",
  "payment_truth_currency_invalid", "payment_truth_failure_only_for_refusal", "payment_truth_idempotency_key_invalid",
  "payment_truth_payload_fingerprint_invalid", "payment_truth_settlement_intent_required",
  "payment_truth_source_event_id_required", "payment_truth_source_evidence_invalid", "payment_truth_source_kind_invalid",
  "payment_truth_time_invalid", "purchase_mode_unavailable", "starter_exclusive_tax_config_required", "starter_input_invalid",
  "starter_quote_unavailable", "starter_subscription_offer_invalid", "subscription_activation_declaration_conflict",
  "subscription_activation_not_ready", "subscription_activation_owner_unknown", "subscription_disclosure_required",
  "subscription_disclosure_too_large", "subscription_purchase_groups_required", "subscription_renewal_attachment_not_active",
  "subscription_renewal_attachment_not_ready", "subscription_renewal_bundle_pricing_mismatch",
  "subscription_renewal_delivery_admission_invalid", "subscription_renewal_pending_response_invalid",
  "subscription_renewal_purchase_not_declared", "subscription_renewal_purchase_order_missing",
  "subscription_renewal_response_invalid", "subscription_renewal_snapshot_fingerprint_mismatch",
  "subscription_renewal_snapshot_not_found", "subscription_renewal_tax_required", "subscription_retry_candidates_invalid",
  "subscription_retry_initial_case_conflict", "subscription_retry_state_invalid", "subscription_sandbox_method_conflict",
  "subscription_sandbox_method_invalid", "subscription_sandbox_method_missing", "subscription_sandbox_method_stale",
  "subscription_shipping_currency_mismatch", "subscription_starter_graduation_invalid_lines",
  "subscription_starter_graduation_open_cycle", "subscription_starter_graduation_unknown_sku",
  "subscription_renewal_host_metadata_refused", "subscription_renewal_schedule_mismatch",
  "subscription_renewal_snapshot_inconsistent", "subscription_renewal_snapshot_integer_invalid",
  "subscription_renewal_snapshot_lines_invalid", "subscription_renewal_snapshot_value_invalid",
  "subscription_renewal_snapshot_wire_mismatch", "subscription_renewal_tax_requires_net_fixed",
  ...["operationId", "operationFingerprint", "cycleId", "orderId", "settlementIntentId", "snapshot_sku", "snapshot_subscription_id",
    "snapshot_client_id", "snapshot_currency_code", "snapshot_stock_source_key", "snapshot_settlement_channel_key",
    "snapshot_authorization_ref", "snapshot_templateId", "snapshot_scheduledAt", "snapshot_subscriptionId", "snapshot_clientId",
    "snapshot_frozenRevision", "snapshot_frozenFingerprint", "snapshot_stockSourceKey", "snapshot_settlementChannelKey",
    "snapshot_authorizationRef", "snapshot_unattendedChargeAuthorizedAt"].map(field => `subscription_renewal_${field}_invalid`),
  // Tax transaction recorded after a verified result.
  "tax_call_timed_out", "tax_posting_failed", "tax_posting_in_progress",
  "tax_transaction_capture_time_invalid", "tax_transaction_posting_not_due",
  "tax_transaction_accepted_quote_missing", "tax_transaction_calculation_not_found", "tax_transaction_committed_snapshot_missing",
  "tax_transaction_conflict", "tax_transaction_increment_unsupported", "tax_transaction_invalid_input", "tax_transaction_invalid_transition",
  "tax_transaction_not_found", "tax_transaction_order_not_found", "tax_transaction_position_mapping_incomplete",
  "tax_transaction_refund_unproven", "tax_transaction_reverse_unconfirmed", "tax_transaction_shipping_mapping_incomplete",
  ...TAX_CODES, ...TAX_CODES.flatMap(code => [`tax_transaction_commit_failed:${code}`, `tax_transaction_reverse_failed:${code}`]),
]);

/** Preparing and finalizing an attempt. Only a failed payment start names these; webhook reasons stay as they were. */
export const ATTEMPT_REASONS: ReadonlySet<string> = new Set([
  "payment_control_inline_retry_context_mismatch", "payment_control_inline_retry_invalid_context",
  "payment_control_inline_retry_order_not_payable", "payment_control_inline_retry_predecessor_mismatch",
  "payment_control_provider_attempt_finalize_active_attempt_mismatch", "payment_control_provider_attempt_finalize_attempt_not_found",
  "payment_control_provider_attempt_finalize_fingerprint_mismatch", "payment_control_provider_attempt_finalize_idempotency_conflict",
  "payment_control_provider_attempt_finalize_intent_mismatch", "payment_control_provider_attempt_finalize_intent_not_found",
  "payment_control_provider_attempt_finalize_intent_terminal", "payment_control_provider_attempt_finalize_invalid_input",
  "payment_control_provider_attempt_finalize_invalid_next_action", "payment_control_provider_attempt_finalize_not_prepared",
  "payment_control_provider_attempt_prepare_idempotency_conflict", "payment_control_provider_attempt_prepare_intent_not_found",
  "payment_control_provider_attempt_prepare_intent_not_retryable", "payment_control_provider_attempt_prepare_invalid_flow",
  "payment_control_provider_attempt_prepare_invalid_input", "payment_control_subscription_not_chargeable",
]);

/** Refusals that one provider's SQL or adapter raises behind its own name. The report replaces that name. */
const PROVIDER_REASONS = new Set(["alias_guard_invalid_method", "alias_guard_subscription_mismatch", "method_ref_upsert_failed",
  "webhook_lookup_failed", "webhook_lookup_invalid"]);

function listedReason(message: string, more?: ReadonlySet<string>): string | undefined {
  if (REASONS.has(message) || more?.has(message)) return message;
  // Only a plain name can stand before the code. Any other text is context that somebody added.
  const name = message.indexOf("_"), own = message.slice(name + 1);
  return /^[A-Za-z0-9]+$/u.test(message.slice(0, Math.max(name, 0))) && PROVIDER_REASONS.has(own) ? `provider_${own}` : undefined;
}

/** The PostgreSQL driver reports these connection failures without a code. */
const CONNECTION_MESSAGES = new Set(["Connection terminated", "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout", "timeout exceeded when trying to connect", "timeout expired",
  "Client has encountered a connection error and is not queryable", "Client was closed and is not queryable",
  "The server does not support SSL connections", "There was an error establishing an SSL connection",
  "Cannot use a pool after calling end on the pool",
  // The managed gateway client reports an unreachable gateway like this, with an empty code.
  "TypeError: fetch failed"]);
const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT"]);

function databaseReason(code: unknown): string {
  if (typeof code !== "string") return "unclassified";
  if (CONNECTION_CODES.has(code)) return "database_unavailable";
  // The database gateway of a managed installation: no connection, or a relation, function or column it does not know.
  if (/^PGRST00[0-3]$/u.test(code)) return "database_unavailable";
  if (/^PGRST20[0-5]$/u.test(code)) return "database_contract_mismatch";
  if (!/^[0-9A-Z]{5}$/u.test(code)) return "unclassified";
  if (/^(?:08|53|57P)/u.test(code)) return "database_unavailable";
  if (code === "40001" || code === "40P01" || code === "55P03") return "database_contention";
  if (code.startsWith("42")) return "database_contract_mismatch";
  return code.startsWith("23") ? "database_constraint_refused" : "unclassified";
}

/** Stands for a field that exists or can exist but was not run. It is not the same as an absent field. */
const SKIPPED = Symbol("skipped");

/** Reads a stored field of a value or its class. An accessor or a proxy belongs to the host: running it could start work. */
export function readStoredField(error: unknown, key: "message" | "code" | "cause" | "diagnostics" | "diagnosticCode" | "paymentEventId"): unknown {
  let holder = error;
  while (holder != null && !types.isProxy(holder)) {
    const field = Object.getOwnPropertyDescriptor(holder, key);
    if (field) return field.get || field.set ? SKIPPED : field.value;
    holder = Object.getPrototypeOf(holder);
  }
  return holder == null ? undefined : SKIPPED;
}

/** A raised `code: detail` without a known database cause is reported by its listed code alone. */
function ownReason(error: unknown, message: unknown, more?: ReadonlySet<string>): string {
  const listed = typeof message === "string" ? listedReason(message, more) : undefined;
  if (listed) return listed;
  const sqlState = readStoredField(error, "code");
  // A skipped code may name a database cause, so nothing weaker than a whole listed message may decide.
  if (sqlState === SKIPPED) return "unclassified";
  // A message names a connection failure only when the driver supplied no code.
  if ((sqlState == null || sqlState === "") && typeof message === "string" && CONNECTION_MESSAGES.has(message)) return "database_unavailable";
  const database = databaseReason(sqlState);
  const code = typeof message === "string" ? message.split(": ", 1)[0]! : "";
  return database === "unclassified" ? listedReason(code, more) ?? database : database;
}

/** Returns only fixed text. An adapter that wraps a database error attaches it as `cause`, which names the failure better.
 * `raised` holds the message that the caller already read from `error`, so that both decide on the same text.
 * `more` adds codes that only this caller may report. */
export function webhookFailureReason(error: unknown, raised?: { readonly message: unknown }, more?: ReadonlySet<string>): string {
  let reason = "unclassified";
  // Nothing that a host changes in its runtime may turn a diagnosis into another response.
  try {
    // The innermost named error wins. Each error is read once, so a chain that refers to itself ends there.
    const seen = new Set<unknown>();
    for (let current = error; current != null && current !== SKIPPED && seen.size < 8 && !seen.has(current); current = readStoredField(current, "cause")) {
      seen.add(current);
      const own = ownReason(current, current === error && raised ? raised.message : readStoredField(current, "message"), more);
      if (own !== "unclassified") reason = own;
    }
  } catch { return "unclassified"; }
  return reason;
}
