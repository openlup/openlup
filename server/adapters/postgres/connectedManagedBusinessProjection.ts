import type { Pool } from "pg";
import type { ManagedIdentityMappingSource } from "./connectedManagedIdentity.js";
import {
  active,
  attemptLinks,
  checkedTerminalUnpaid,
  fail,
  history,
  priceListEligibility,
  quoted,
  stateClass,
  type ManagedRow,
  type ManagedSourceCapture,
} from "./connectedManagedProfile.js";
import type { ConnectedNativeStoreCapture } from "./connectedStoreCapture.js";
import { digest, rehashCapturePacket, replaceTargetRows } from "./connectedTransferPacket.js";

type ProjectedTables = Record<string, ManagedRow[]>;
type RowProjector = (table: string, row: ManagedRow, overrides?: ManagedRow) => ManagedRow;

const supportedHistory = new Set([
  "public.admin_audit_events",
  "public.payment_provider_settlement_batches",
  "public.payment_provider_settlement_items",
  "public.commerce_idempotency_keys",
  "public.communication_contacts",
  "public.communication_contact_links",
  "public.communication_email_deliveries",
  "public.payment_external_refs",
]);

function byId(rows: readonly ManagedRow[]): Map<unknown, ManagedRow> {
  return new Map(rows.map(row => [row.id, row]));
}

function createRowProjector(packet: ConnectedNativeStoreCapture): RowProjector {
  return (table, row, overrides = {}) => {
    const held = packet.compatible.tables.find(value => value.table === table)
      ?? packet.owned.find(value => value.table === table);
    if (!held) fail("schema_conflict", table);
    const result = Object.fromEntries(held.columns.map(column => [column.name,
      Object.hasOwn(overrides, column.name) ? overrides[column.name] : row[column.name]]));
    if (Object.values(result).some(value => value === undefined)) fail("schema_conflict", table);
    return result;
  };
}

export function assertManagedBusinessPreconditions(
  capture: ManagedSourceCapture,
  raw: Map<string, ManagedRow[]>,
): void {
  const sourcePayments = raw.get("public.commerce_payments") ?? [];
  const sourceAttempts = raw.get("public.commerce_payment_attempts") ?? [];
  const sourceTransitions = raw.get("public.commerce_payment_state_transitions") ?? [];
  for (const intent of raw.get("public.commerce_payment_intents") ?? []) {
    if (intent.status !== "failed" && intent.status !== "succeeded") continue;
    const payment = sourcePayments.find(row => row.id === intent.payment_id);
    const attempts = sourceAttempts.filter(row => row.payment_intent_id === intent.id);
    const transitions = sourceTransitions.filter(row => row.payment_intent_id === intent.id);
    if (payment && attempts.length === 1 && transitions.length === 1
      && !attemptLinks(intent, payment, attempts[0], transitions[0])) {
      fail("target_conflict", "public.commerce_payment_intents");
    }
  }
  for (const entry of capture.dispositions) {
    if (entry.rows && stateClass.has(entry.relation) && !active.has(entry.relation)
      && entry.disposition === "requires-active-mapping") {
      fail("unsupported_table", entry.relation);
    }
  }
}

function projectCatalogDomain(
  values: (relation: string) => ManagedRow[],
  project: RowProjector,
  projected: ProjectedTables,
): Map<unknown, ManagedRow> {
  const products = values("catalog_products");
  const skus = values("catalog_skus");
  const priceLists = values("price_lists");
  const priceEntries = values("price_entries");
  for (const row of products) {
    // The target catalogue has no allergen column, so carrying this product would serve an empty safety list.
    if (!Array.isArray(row.allergens) || row.allergens.length) fail("unsupported_table", "public.catalog_products");
    // The managed source may predate native type bindings; supplied values stay authoritative.
    projected.catalog_products!.push(project("catalog_products", {
      publication_facts: null, type_key: null, type_version: null, attribute_values: null, variant_axes: null, ...row,
    }));
  }
  // Older managed sources have no quantity groups; never replace supplied values.
  for (const row of skus) {
    projected.catalog_skus!.push(project("catalog_skus", {
      publication_facts: null, option_values: null, canonical_option_bytes: null, combination_digest: null,
      attribute_values: null, net_content_dimension: null, net_content_unscaled: null, net_content_scale: null, net_content_unit: null,
      gross_mass_dimension: null, gross_mass_unscaled: null, gross_mass_scale: null, gross_mass_unit: null, ...row,
    }));
  }
  for (const row of priceLists) projected.price_lists!.push(project("price_lists", { amount_basis: null, ...row }));
  for (const row of priceEntries) projected.price_entries!.push(project("price_entries", row));
  return byId(skus);
}

function projectSubscriptionDomain(
  raw: Map<string, ManagedRow[]>,
  values: (relation: string) => ManagedRow[],
  skuById: Map<unknown, ManagedRow>,
  project: RowProjector,
  projected: ProjectedTables,
): Map<unknown, ManagedRow> {
  const subscriptions = values("subscriptions");
  const subscriptionLines = values("subscription_lines");
  const agreements = values("subscription_price_agreements");
  const methods = values("commerce_payment_method_refs");
  const cycles = values("subscription_cycles");
  const subscriptionEvents = values("subscription_events");
  const subscriptionById = byId(subscriptions);

  for (const row of subscriptions) {
    // starter_pack is a later-delivery discount promise with no typed target yet.
    if (row.status !== "active" || row.pet_id !== null || row.starter_pack !== null || row.is_test_fixture !== false
      || row.shipping_address_id !== null || row.billing_address_id !== null || row.edit_window_hours === null
      || row.payment_method_kind !== null && row.payment_method_kind !== "card" && row.payment_method_kind !== "blik_payid") {
      fail("unsupported_table", "public.subscriptions");
    }
    const lists = (raw.get(priceListEligibility) ?? []).filter(value => value.subscription_id === row.id);
    if (lists.length !== 1) fail("target_conflict", "public.price_lists");
    projected.subscriptions!.push(project("subscriptions", row, {
      price_list_id: lists[0]!.price_list_id,
      currency_code: row.currency,
      composition_constraint: null,
      configured_offer_version: "classic",
      shipping_saved_address_id: null,
      billing_saved_address_id: null,
    }));
    const currentLines = subscriptionLines.filter(line => line.subscription_id === row.id);
    const activeMethods = methods.filter(method => method.subscription_id === row.id && method.status === "active" && method.active === true);
    if (!currentLines.length || activeMethods.length !== 1) fail("target_conflict", "public.subscriptions");
    const method = activeMethods[0]!, consent = method.consent_snapshot as ManagedRow;
    if (!consent || typeof consent !== "object" || Array.isArray(consent) || consent.recurringModel !== "O"
      // With no offset the instant depends on a session's zone; beyond microseconds the target would round it.
      || typeof consent.acceptedAt !== "string" || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)$/.test(consent.acceptedAt)
      || !Number.isFinite(Date.parse(consent.acceptedAt))
      || typeof method.provider_mandate_ref !== "string" || !method.provider_mandate_ref
      || typeof method.provider_kind !== "string" || method.provider_kind.length > 64
      || method.client_id !== row.client_id || method.provider_method_ref !== row.payment_method_ref
      || method.method_kind !== "card" && method.method_kind !== "blik_payid"
      || row.payment_method_kind !== null && row.payment_method_kind !== method.method_kind) {
      fail("target_conflict", "public.commerce_payment_method_refs");
    }
    const currentCycles = cycles.filter(cycle => cycle.subscription_id === row.id);
    if (currentCycles.some(cycle => typeof cycle.cycle_number !== "number" || cycle.cycle_number < 0)) {
      fail("invalid_input", "public.subscription_cycles");
    }
    const nextCycleNumber = Math.max(0, ...currentCycles.map(cycle => Number(cycle.cycle_number))) + 1;
    const stockSku = currentLines.length === 1 ? skuById.get(currentLines[0]!.variant_id)?.sku : null;
    if (typeof stockSku !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(stockSku)) {
      fail("unsupported_table", "public.subscription_lines");
    }
    projected.subscription_renewal_terms!.push({
      subscription_id: row.id, next_cycle_number: nextCycleNumber,
      currency_code: row.currency, stock_source_key: stockSku, settlement_channel_key: method.provider_kind,
      unattended_charge_authorized_at: consent.acceptedAt, authorization_ref: method.provider_mandate_ref,
      payer_account_ref: method.provider_customer_ref, delivery_admission: "blocked",
      delivery_block_reason: "managed-source-address-binding-required", catalog_acceptance: null, bundle_template: null,
      created_at: row.created_at, updated_at: row.updated_at,
    });
  }

  for (const row of subscriptionLines) {
    const subscription = subscriptionById.get(row.subscription_id), sku = skuById.get(row.variant_id);
    const current = agreements.filter(agreement => agreement.subscription_line_id === row.id && agreement.ended_at === null);
    if (!subscription || !sku || current.length !== 1 || row.template_version !== subscription.template_version
      || current[0]!.template_version !== row.template_version || current[0]!.currency !== subscription.currency
      || current[0]!.variant_id !== row.variant_id || current[0]!.subscription_id !== row.subscription_id
      || typeof current[0]!.unit_price_gross_minor !== "number" || current[0]!.unit_price_gross_minor < 0) {
      fail("target_conflict", "public.subscription_price_agreements");
    }
    const agreement = current[0]!;
    // The source renews from the frozen quote line; the target renews from this agreement.
    const quoteLine = ((row.line_metadata as ManagedRow | null)?.productSnapshot as ManagedRow | undefined)?.quoteLine as ManagedRow | undefined;
    const quotedUnit = (quoteLine?.unitPriceGross as ManagedRow | undefined)?.amountMinor ?? quoteLine?.unitGrossMinor;
    if (quotedUnit !== undefined && Number(quotedUnit) !== agreement.unit_price_gross_minor
      || quoteLine?.quantity !== undefined && quoteLine.quantity !== row.qty) {
      fail("target_conflict", "public.subscription_price_agreements");
    }
    projected.subscription_lines!.push(project("subscription_lines", row, {
      quantity: row.qty, unit_price_minor: agreement.unit_price_gross_minor,
      currency_code: agreement.currency, catalog_sku_revision_id: null,
    }));
    projected.subscription_renewal_term_lines!.push({
      subscription_id: row.subscription_id,
      line_ordinal: Number(row.sort_order) + 1, sku: sku.sku, quantity: row.qty,
      unit_amount_minor: agreement.unit_price_gross_minor, created_at: row.created_at, updated_at: row.updated_at,
    });
  }

  if (agreements.some(row => row.ended_at === null && !subscriptionLines.some(line => line.id === row.subscription_line_id))
    || methods.some(row => row.status === "active" && row.active === true && !subscriptionById.has(row.subscription_id))) {
    fail("unsupported_table", "public.subscription_price_agreements");
  }
  // A pending verification is live provider state with no typed target; other non-active statuses are ended history.
  if (methods.some(row => row.status === "pending_verification")) fail("unsupported_table", "public.commerce_payment_method_refs");

  for (const row of cycles) {
    if (!subscriptionById.has(row.subscription_id) || row.scheduled_at === null
      || !["planned", "payment_pending", "paid", "cancelled"].includes(String(row.status))
      || row.retry_attempt !== 0 || row.provider_attempt_sequence !== 0 || row.next_retry_at !== null
      || row.renewal_quarantined_until !== null || row.renewal_row_error_count !== 0) {
      fail("unsupported_table", "public.subscription_cycles");
    }
    projected.subscription_cycles!.push(project("subscription_cycles", row,
      { renewal_operation_id: null, renewal_operation_fingerprint: null }));
  }

  for (const row of subscriptionEvents) {
    if (!subscriptionById.has(row.subscription_id) || typeof row.idempotency_key !== "string" || !row.idempotency_key) {
      fail("target_conflict", "public.subscription_events");
    }
    projected.subscription_events!.push(project("subscription_events", row,
      { communication_subject_id: null, catalog_acceptance: null, catalog_basket: null }));
  }

  return subscriptionById;
}

function projectCommunicationDomain(
  values: (relation: string) => ManagedRow[],
  identitySource: ManagedIdentityMappingSource,
  projected: ProjectedTables,
): void {
  const contacts = values("communication_contacts");
  const contactLinks = values("communication_contact_links");
  const permissions = values("communication_permissions");
  const contactById = byId(contacts);
  const consentKeys = new Set<string>();
  for (const row of permissions) {
    const contact = contactById.get(row.contact_id);
    const links = contactLinks.filter(link => link.contact_id === row.contact_id);
    // The target's evaluator hashes the trimmed lowercase address, so any other form would never match this consent.
    if (!contact || typeof contact.normalized_email !== "string" || contact.normalized_email !== contact.normalized_email.trim().toLowerCase() || !links.length
      || links.some(link => link.source_table !== "clients" || !identitySource.clients.some(client => client.id === link.source_id))
      || !["granted", "denied", "suppressed"].includes(String(row.state)) || row.channel !== "email") {
      fail("unsupported_table", "public.communication_permissions");
    }
    const fingerprint = digest(contact.normalized_email), key = JSON.stringify([fingerprint, row.purpose]);
    if (consentKeys.has(key)) fail("target_conflict", "public.communication_permissions");
    consentKeys.add(key);
    projected.communication_recipient_consents!.push({
      recipient_fingerprint: fingerprint,
      purpose: row.purpose, state: row.state, captured_at: row.captured_at, updated_at: row.updated_at,
    });
  }
}

function projectCommerceOrdersDomain(
  orders: readonly ManagedRow[],
  items: readonly ManagedRow[],
  intents: readonly ManagedRow[],
  transitions: readonly ManagedRow[],
  orderById: Map<unknown, ManagedRow>,
  projected: ProjectedTables,
): void {
  for (const row of orders) {
    if (!["pending_payment", "paid"].includes(String(row.status)) || row.mode !== "one_time" || typeof row.client_id !== "string"
      || row.discount_cents !== 0 || row.shipping_cents !== 0 || row.shipping_discount_cents !== 0
      || row.source_kind !== "storefront" || row.source_channel_id !== null || row.source_order_ref !== null
      || row.subscription_id !== null || row.subscription_cycle_id !== null || row.recovery_root_order_id !== null
      || row.recreated_from_order_id !== null || row.shipping_address_id !== null || row.pet_id !== null
      || typeof row.total_cents !== "number" || !Number.isSafeInteger(row.total_cents)) {
      fail("unsupported_table", "public.commerce_orders");
    }
    const lines = items.filter(item => item.order_id === row.id);
    if (!lines.length || lines.some(item => item.discount_allocated_cents !== 0 || item.total_cents !== item.effective_total_cents
      || item.quantity !== 1 && item.total_cents !== Number(item.unit_price_cents) * Number(item.quantity))
      || lines.reduce((sum, item) => sum + Number(item.total_cents), 0) !== row.total_cents) {
      fail("target_conflict", "public.commerce_order_items");
    }
    const paidIntents = intents.filter(intent => intent.order_id === row.id && intent.status === "succeeded");
    if (row.status === "paid" ? paidIntents.length !== 1 : paidIntents.length !== 0) {
      fail("target_conflict", "public.commerce_payment_intents");
    }
    projected.commerce_orders!.push({
      id: row.id, subscription_cycle_id: null, status: row.status,
      created_at: row.created_at, updated_at: row.updated_at, client_id: row.client_id,
      // The transition holds the payment's own time; the intent's updated_at is when it was processed.
      paid_at: row.status === "paid" ? transitions.find(transition => transition.payment_intent_id === paidIntents[0]!.id)?.occurred_at : null,
      cancelled_at: null, refunded_at: null, metadata: row.metadata,
      currency_code: row.currency, total_amount_minor: row.total_cents, source_kind: row.source_kind,
      source_channel_id: null, source_order_ref: null, renewal_operation_id: null, renewal_operation_fingerprint: null,
      recovery_root_order_id: null, recreated_from_order_id: null, catalog_acceptance: null, catalog_receipt_key: null, catalog_basket: null,
      money_version: null, tax_minor: 0, tax_calculation_id: null,
    });
  }
  for (const row of items) {
    if (!orderById.has(row.order_id) || typeof row.allocation_ordinal !== "number" || row.sku_id === null
      || typeof row.total_cents !== "number" || row.total_cents !== Number(row.unit_price_cents) * Number(row.quantity)) {
      fail("target_conflict", "public.commerce_order_items");
    }
    projected.commerce_order_items!.push({
      id: row.id, order_id: row.order_id, sku_id: row.sku_id,
      line_ordinal: row.allocation_ordinal, quantity: row.quantity, unit_amount_minor: row.unit_price_cents,
      line_amount_minor: row.total_cents, created_at: row.created_at, source_line_ordinal: null,
      catalog_unit_amount_minor: null, catalog_line_amount_minor: null,
      promotion_discount_allocated_minor: null, promotion_allocation_fingerprint: null, line_key: null,
    });
  }
}

function projectCommerceSettlementDomain(input: {
  sourceId: string;
  raw: Map<string, ManagedRow[]>;
  payments: readonly ManagedRow[];
  intents: readonly ManagedRow[];
  attempts: readonly ManagedRow[];
  transitions: readonly ManagedRow[];
  orderById: Map<unknown, ManagedRow>;
  paymentById: Map<unknown, ManagedRow>;
  projected: ProjectedTables;
}): void {
  const { sourceId, raw, payments, intents, attempts, transitions, orderById, paymentById, projected } = input;
  const intentById = byId(intents);
  const targetTransitionKey = (rowId: unknown) =>
    `managed-transfer-transition:${digest(JSON.stringify([sourceId, rowId]))}`;
  for (const row of intents) {
    if (["cancelled", "expired"].includes(String(row.status)) && checkedTerminalUnpaid(row, raw)) continue;
    const order = orderById.get(row.order_id), payment = paymentById.get(row.payment_id);
    const ownAttempts = attempts.filter(attempt => attempt.payment_intent_id === row.id);
    const ownTransitions = transitions.filter(transition => transition.payment_intent_id === row.id);
    if (!order || !payment || payment.order_id !== row.order_id || row.target_kind !== "one_time_order"
      || row.subscription_id !== null || row.subscription_cycle_id !== null
      || !["created", "failed", "succeeded"].includes(String(row.status))
      || row.amount_cents !== order.total_cents || row.amount_cents !== payment.amount_cents
      || row.currency !== order.currency || row.currency !== payment.currency
      || typeof payment.provider !== "string" || !payment.provider || payment.provider.length > 64
      || (row.status === "created" && (payment.status !== "pending" || ownAttempts.length || ownTransitions.length
        || row.active_attempt_id !== null || payment.provider_payment_id !== null
          && row.provider_payment_id !== null && payment.provider_payment_id !== row.provider_payment_id))
      || (row.status === "failed" && (payment.status !== "failed" || ownAttempts.length !== 1
        || ownAttempts[0]?.status !== "failed" || ownTransitions.length !== 1 || ownTransitions[0]?.to_status !== "failed"
        || !attemptLinks(row, payment, ownAttempts[0], ownTransitions[0])))
      || (row.status === "succeeded" && (order.status !== "paid" || payment.status !== "succeeded"
        || ownAttempts.length !== 1 || ownAttempts[0]?.status !== "succeeded" || ownTransitions.length !== 1
        || ownTransitions[0]?.to_status !== "succeeded" || typeof row.provider_payment_id !== "string"
        || !row.provider_payment_id || !attemptLinks(row, payment, ownAttempts[0], ownTransitions[0])))) {
      fail("target_conflict", "public.commerce_payment_intents");
    }
    projected.commerce_settlement_intents!.push({
      id: row.id, order_id: row.order_id,
      channel_key: payment.provider, status: row.status === "succeeded" ? "settled" : row.status, amount_minor: row.amount_cents,
      currency_code: row.currency, external_ref: row.provider_payment_id,
      open_idempotency_key: `managed-transfer-open:${digest(JSON.stringify([sourceId, row.id]))}`,
      settled_at: row.status === "succeeded" ? ownTransitions[0]!.occurred_at : null,
      failure_reason: row.failure_reason, created_at: row.created_at, updated_at: row.updated_at,
      renewal_operation_id: null, renewal_operation_fingerprint: null,
    });
    if (row.status === "failed" || row.status === "succeeded") {
      const transition = ownTransitions[0]!;
      // Carried history is before the target's invoicing boundary: without this
      // row the settled transition would open a new document duty after restore.
      if (row.status === "succeeded") projected.invoicing_cutover!.push({ source_kind: "paid", source_id: transition.id });
      projected.commerce_settlement_transitions!.push({
        id: transition.id, intent_id: row.id,
        from_status: "created", to_status: row.status === "succeeded" ? "settled" : "failed",
        outcome: row.status === "succeeded" ? "succeeded" : "failed",
        idempotency_key: targetTransitionKey(transition.id),
        payload: { sourceId, sourceRowId: transition.id }, occurred_at: transition.occurred_at,
      });
    }
  }
  if (payments.some(row => !intents.some(intent => intent.payment_id === row.id))
    || attempts.some(row => !intentById.has(row.payment_intent_id)
      || !["failed", "succeeded"].includes(String(row.status))
        && !checkedTerminalUnpaid(intentById.get(row.payment_intent_id), raw))
    || transitions.some(row => !intentById.has(row.payment_intent_id))) {
    fail("unsupported_table", "public.commerce_payments");
  }
}

function projectOutboxAndDeliveryDomain(
  values: (relation: string) => ManagedRow[],
  orderById: Map<unknown, ManagedRow>,
  subscriptionById: Map<unknown, ManagedRow>,
  project: RowProjector,
  projected: ProjectedTables,
): void {
  const outbox = values("outbox_events");
  for (const row of outbox) {
    const order = orderById.get(row.aggregate_id), subscription = subscriptionById.get(row.aggregate_id);
    if (["processed", "discarded"].includes(String(row.status))) {
      // Discarded work the target would otherwise carry was never done, and the archive gives it no requeue path.
      if (row.status === "discarded" && (row.event_type === "commerce.order.paid" || row.event_type === "subscription.created")) {
        fail("unsupported_table", "public.outbox_events");
      }
      // The key alone stops the target's reminder scan sending a carried unpaid order a second reminder.
      if (row.event_type === "commerce.checkout_recovery" && row.aggregate_type === "commerce_order"
        && order?.status === "pending_payment" && row.idempotency_key === `checkout_recovery:1h:${row.aggregate_id}`) {
        projected.outbox_events!.push(project("outbox_events", row, { payload: {}, error: null, metadata: {} }));
      }
      continue;
    }
    const payload = row.payload as ManagedRow | null;
    const paidFulfillment = row.event_type === "commerce.order.paid" && row.aggregate_type === "commerce_order"
      && order?.status === "paid" && payload?.orderUuid === row.aggregate_id;
    const subscriptionWelcome = row.event_type === "subscription.created" && row.aggregate_type === "subscription"
      && subscription?.status === "active" && payload?.subscriptionId === row.aggregate_id
      && payload?.clientId === subscription.client_id;
    if (row.status !== "pending" || row.attempts !== 0 || !payload || typeof payload !== "object"
      || Array.isArray(payload) || !paidFulfillment && !subscriptionWelcome) {
      fail("unsupported_table", "public.outbox_events");
    }
    projected.outbox_events!.push(project("outbox_events", row));
  }
  for (const delivery of values("communication_email_deliveries")) {
    const work = outbox.find(row => row.id === delivery.outbox_event_id);
    if (!work || work.event_type !== delivery.trigger_event || work.aggregate_type !== delivery.aggregate_type
      || String(work.aggregate_id) !== delivery.aggregate_id
      || delivery.email_send_id !== null || delivery.provider_message_id !== null
      || delivery.attempt_count !== 0 || !(delivery.status === "planned" && work.status === "pending"
        || delivery.status === "failed" && work.status === "discarded")) {
      fail("unsupported_table", "public.communication_email_deliveries");
    }
  }
}

function validateManagedSettlementHistory(
  capture: ManagedSourceCapture,
  values: (relation: string) => ManagedRow[],
  intents: readonly ManagedRow[],
  paymentById: Map<unknown, ManagedRow>,
): void {
  for (const entry of capture.dispositions) {
    if (entry.rows && history.has(entry.relation) && !active.has(entry.relation) && !supportedHistory.has(entry.relation)) {
      fail("unsupported_table", entry.relation);
    }
  }
  const settlementBatches = values("payment_provider_settlement_batches");
  const settlementItems = values("payment_provider_settlement_items");
  for (const batch of settlementBatches) {
    const entries = settlementItems.filter(item => item.batch_id === batch.id);
    if (!entries.length || entries.some(item => item.provider_kind !== batch.provider_kind
      || item.currency !== batch.currency || typeof item.net_cents !== "number" || typeof item.fee_cents !== "number"
      || item.gross_cents !== item.net_cents + item.fee_cents
      || !intents.some(intent => intent.id === item.payment_intent_id && intent.status === "succeeded"
        && intent.payment_id === item.payment_id && intent.provider_payment_id === item.provider_payment_id
        && intent.amount_cents === item.gross_cents && intent.currency === item.currency
        && paymentById.get(intent.payment_id)?.provider === item.provider_kind))
      || entries.reduce((sum, item) => sum + Number(item.gross_cents), 0) !== batch.gross_cents
      || entries.reduce((sum, item) => sum + Number(item.fee_cents), 0) !== batch.fee_cents
      || entries.reduce((sum, item) => sum + Number(item.net_cents), 0) !== batch.net_cents) {
      fail("target_conflict", "public.payment_provider_settlement_batches");
    }
  }
  if (settlementItems.some(item => !settlementBatches.some(batch => batch.id === item.batch_id))) {
    fail("target_conflict", "public.payment_provider_settlement_items");
  }
}

export async function projectManagedBusinessIntoPacket(input: {
  capture: ManagedSourceCapture;
  raw: Map<string, ManagedRow[]>;
  identitySource: ManagedIdentityMappingSource;
  packet: ConnectedNativeStoreCapture;
  targetOwner: Pool;
}): Promise<void> {
  const { capture, raw, identitySource, packet, targetOwner } = input;
  const values = (relation: string): ManagedRow[] => raw.get(`public.${relation}`) ?? [];
  const project = createRowProjector(packet);
  const projected: ProjectedTables = {
    catalog_products: [], catalog_skus: [], price_lists: [], price_entries: [],
    subscriptions: [], subscription_lines: [], subscription_cycles: [], subscription_events: [],
    subscription_renewal_terms: [], subscription_renewal_term_lines: [],
    commerce_orders: [], commerce_order_items: [],
    commerce_settlement_intents: [], commerce_settlement_transitions: [],
    outbox_events: [], invoicing_cutover: [], communication_recipient_consents: [],
  };

  const orders = values("commerce_orders");
  const items = values("commerce_order_items");
  const payments = values("commerce_payments");
  const intents = values("commerce_payment_intents");
  const attempts = values("commerce_payment_attempts");
  const transitions = values("commerce_payment_state_transitions");
  const orderById = byId(orders);
  const paymentById = byId(payments);

  const skuById = projectCatalogDomain(values, project, projected);
  const subscriptionById = projectSubscriptionDomain(raw, values, skuById, project, projected);
  projectCommunicationDomain(values, identitySource, projected);
  projectCommerceOrdersDomain(orders, items, intents, transitions, orderById, projected);
  projectCommerceSettlementDomain({
    sourceId: capture.sourceId, raw, payments, intents, attempts, transitions, orderById, paymentById, projected,
  });
  projectOutboxAndDeliveryDomain(values, orderById, subscriptionById, project, projected);

  for (const [table, rows] of Object.entries(projected)) {
    await replaceTargetRows(packet, table, rows, targetOwner, {
      quoteIdentifier: quoted,
      columnMismatchCode: "schema_conflict",
      includeTableOnInputError: true,
    });
  }
  validateManagedSettlementHistory(capture, values, intents, paymentById);
  rehashCapturePacket(packet);
  if (values("communication_email_deliveries").some(row => row.status !== "failed")) {
    fail("unsupported_table", "public.communication_email_deliveries");
  }
}
