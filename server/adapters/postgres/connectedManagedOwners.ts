import { fail, type ManagedRow } from "./connectedManagedProfile.js";

type OwnerResolver = (row: ManagedRow) => string[] | null;

// Preserve the source graph's populated-link and cross-owner conflict checks.
// Resolved owners are validation facts only; no subject tags are serialized.
export function subjectOwners(all: Map<string, ManagedRow[]>): (relation: string, row: ManagedRow) => string[] | null {
  const clients = new Map(all.get("public.clients")?.map(row => [row.id, row]) ?? []);
  const authUsers = new Map(all.get("auth.users")?.map(row => [row.id, row]) ?? []);
  const adminUsers = new Map(all.get("public.admin_users")?.map(row => [row.id, row]) ?? []);
  const subscriptions = new Map(all.get("public.subscriptions")?.map(row => [row.id, row]) ?? []);
  const cycles = new Map(all.get("public.subscription_cycles")?.map(row => [row.id, row]) ?? []);
  const lines = new Map(all.get("public.subscription_lines")?.map(row => [row.id, row]) ?? []);
  const subscriptionEvents = new Map(all.get("public.subscription_events")?.map(row => [row.id, row]) ?? []);
  const orders = new Map(all.get("public.commerce_orders")?.map(row => [row.id, row]) ?? []);
  const intents = new Map(all.get("public.commerce_payment_intents")?.map(row => [row.id, row]) ?? []);
  const payments = new Map(all.get("public.commerce_payments")?.map(row => [row.id, row]) ?? []);
  const attempts = new Map(all.get("public.commerce_payment_attempts")?.map(row => [row.id, row]) ?? []);
  const invoices = new Map(all.get("public.accounting_invoices")?.map(row => [row.id, row]) ?? []);
  const outbox = new Map(all.get("public.outbox_events")?.map(row => [row.id, row]) ?? []);
  const contacts = new Map(all.get("public.communication_contacts")?.map(row => [row.id, row]) ?? []);

  const erasedPrincipals = new Set<string>();
  const erasedPrincipalByClient = new Map<string, string>();
  for (const row of all.get("public.identity_privacy_erasures") ?? []) {
    if (typeof row.principal_id !== "string" || typeof row.completed_at !== "string") continue;
    erasedPrincipals.add(row.principal_id);
    if (typeof row.client_id !== "string") continue;
    const prior = erasedPrincipalByClient.get(row.client_id);
    if (prior && prior !== row.principal_id) fail("target_conflict", "public.identity_privacy_erasures");
    erasedPrincipalByClient.set(row.client_id, row.principal_id);
  }

  const contactOwners = new Map<unknown, string[]>();
  for (const row of clients.values()) {
    if (typeof row.marketing_contact_id === "string" && typeof row.id === "string") {
      contactOwners.set(row.marketing_contact_id, [...new Set([...(contactOwners.get(row.marketing_contact_id) ?? []), row.id])]);
    }
  }
  for (const row of all.get("public.communication_contact_links") ?? []) {
    if (row.source_table !== "clients" || typeof row.source_id !== "string") continue;
    contactOwners.set(row.contact_id, [...new Set([...(contactOwners.get(row.contact_id) ?? []), row.source_id])]);
  }

  const byClient = (id: unknown): string[] | null => {
    if (typeof id !== "string") return null;
    const client = clients.get(id);
    if (!client) return null;
    const erased = erasedPrincipalByClient.get(id);
    if (client.auth_user_id === null) return erased ? [id, erased] : [id];
    if (typeof client.auth_user_id !== "string"
      || !authUsers.has(client.auth_user_id) && !erasedPrincipals.has(client.auth_user_id)
      || erased && erased !== client.auth_user_id) return null;
    return [id, client.auth_user_id];
  };
  const byAuth = (id: unknown): string[] | null => typeof id === "string"
    && (authUsers.has(id) || erasedPrincipals.has(id)) ? [id] : null;
  const byAdmin = (id: unknown): string[] | null => typeof id === "string" && adminUsers.has(id) ? [id] : null;
  const bySubscription = (id: unknown): string[] | null => byClient(subscriptions.get(id)?.client_id);
  const byCycle = (id: unknown): string[] | null => bySubscription(cycles.get(id)?.subscription_id);
  const byLine = (id: unknown): string[] | null => bySubscription(lines.get(id)?.subscription_id);
  const bySubscriptionEvent = (id: unknown): string[] | null => bySubscription(subscriptionEvents.get(id)?.subscription_id);
  const byOrder = (id: unknown): string[] | null => byClient(orders.get(id)?.client_id);
  const byIntent = (id: unknown): string[] | null => byOrder(intents.get(id)?.order_id);
  const byPayment = (id: unknown): string[] | null => byOrder(payments.get(id)?.order_id);
  const byAttempt = (id: unknown): string[] | null => byIntent(attempts.get(id)?.payment_intent_id);
  const byInvoice = (id: unknown): string[] | null => byOrder(invoices.get(id)?.order_id);
  const byContact = (id: unknown): string[] | null => {
    if (!contacts.has(id)) return null;
    const linked = contactOwners.get(id);
    if (!linked) return null;
    const owners = linked.map(byClient);
    return owners.some(owner => owner === null) ? null : [...new Set(owners.flatMap(owner => owner!))];
  };
  const byAggregate = (kind: unknown, id: unknown): string[] | null => kind === "subscription" ? bySubscription(id)
    : kind === "commerce_order" ? byOrder(id) : null;
  const byOutbox = (id: unknown): string[] | null => {
    const row = outbox.get(id);
    return row ? byAggregate(row.aggregate_type, row.aggregate_id) : null;
  };
  const unionLinks = (relation: string, links: [unknown, (id: unknown) => string[] | null][]): string[] | null => {
    const owners: string[] = [];
    for (const [id, resolve] of links) {
      if (id === null) continue;
      const found = resolve(id);
      if (!found?.length) fail("target_conflict", relation);
      owners.push(...found);
    }
    return owners.length ? [...new Set(owners)] : null;
  };

  const settlementItems = all.get("public.payment_provider_settlement_items") ?? [];
  const bySettlementItem = (row: ManagedRow): string[] | null => {
    const links = [[row.payment_intent_id, intents], [row.payment_id, payments], [row.invoice_id, invoices]] as const;
    const ordersList: string[] = [];
    for (const [id, rows] of links) {
      if (id === null) continue;
      const orderId = rows.get(id)?.order_id;
      if (typeof orderId !== "string") fail("target_conflict", "public.payment_provider_settlement_items");
      ordersList.push(orderId);
    }
    if (new Set(ordersList).size > 1) fail("target_conflict", "public.payment_provider_settlement_items");
    if (!ordersList.length) return null;
    return byOrder(ordersList[0]) ?? fail("target_conflict", "public.payment_provider_settlement_items");
  };

  const noOwner: OwnerResolver = () => [];
  const exactResolvers: Readonly<Record<string, OwnerResolver>> = {
    "public.clients": row => unionLinks("public.clients",
      [[row.id, byClient], [row.marketing_contact_id, byContact]]),
    "auth.users": row => typeof row.id === "string" ? [row.id] : null,
    "public.admin_users": row => unionLinks("public.admin_users",
      [[row.id, byAdmin], [row.membership_revoked_by, byAdmin]]),
    "public.admin_audit_events": row => unionLinks("public.admin_audit_events",
      [[row.actor_admin_id, byAdmin], [row.target_admin_id, byAdmin],
        [row.action === "customer_read" ? row.entity_id : null, byClient]]),
    "public.identity_privacy_erasures": row => {
      if (typeof row.actor_principal_id !== "string") return null;
      const owners = [row.actor_principal_id];
      if (typeof row.principal_id === "string") owners.push(row.principal_id);
      if (typeof row.client_id === "string") owners.push(row.client_id);
      return [...new Set(owners)];
    },
    "public.customer_subject_lifecycle_events": row => byClient(row.client_id),
    "public.subscriptions": row => bySubscription(row.id),
    "public.subscription_cycles": row => unionLinks("public.subscription_cycles",
      [[row.subscription_id, bySubscription], [row.order_id, byOrder], [row.payment_id, byPayment]]),
    "public.subscription_events": row => unionLinks("public.subscription_events",
      [[row.subscription_id, bySubscription], [row.cycle_id, byCycle]]),
    "public.subscription_price_agreements": row => unionLinks("public.subscription_price_agreements",
      [[row.subscription_id, bySubscription], [row.subscription_line_id, byLine], [row.event_id, bySubscriptionEvent]]),
    "public.commerce_orders": row => byOrder(row.id),
    "public.commerce_order_items": row => byOrder(row.order_id),
    "public.commerce_payments": row => byOrder(row.order_id),
    "public.commerce_payment_intents": row => unionLinks("public.commerce_payment_intents",
      [[row.order_id, byOrder], [row.subscription_id, bySubscription], [row.subscription_cycle_id, byCycle],
        [row.payment_id, byPayment], [row.active_attempt_id, byAttempt]]),
    "public.commerce_payment_attempts": row => unionLinks("public.commerce_payment_attempts",
      [[row.payment_intent_id, byIntent], [row.payment_id, byPayment]]),
    "public.commerce_payment_state_transitions": row => unionLinks("public.commerce_payment_state_transitions",
      [[row.payment_intent_id, byIntent], [row.payment_attempt_id, byAttempt]]),
    "public.payment_external_refs": row => byPayment(row.payment_id),
    "public.commerce_payment_method_refs": row => unionLinks("public.commerce_payment_method_refs",
      [[row.client_id, byClient], [row.subscription_id, bySubscription]]),
    "public.commerce_payment_reconciliation_runs": row => byIntent(row.payment_intent_id),
    "public.payment_provider_settlement_items": row => bySettlementItem(row),
    "public.payment_provider_settlement_batches": row => {
      const items = settlementItems.filter(item => item.batch_id === row.id);
      if (!items.length) return null;
      const owners = items.map(bySettlementItem);
      return owners.some(owner => owner === null) ? null : [...new Set(owners.flatMap(owner => owner!))];
    },
    "public.commerce_idempotency_keys": noOwner,
    "public.accounting_invoices": row => byInvoice(row.id),
    "public.communication_contacts": row => byContact(row.id),
    "public.communication_permissions": row => byContact(row.contact_id),
    "public.communication_permission_events": row => byContact(row.contact_id),
    "public.communication_contact_links": row => {
      if (row.source_table !== "clients" || typeof row.source_id !== "string") {
        fail("target_conflict", "public.communication_contact_links");
      }
      return unionLinks("public.communication_contact_links", [[row.contact_id, byContact], [row.source_id, byClient]]);
    },
    "public.communication_provider_events": row => row.contact_id !== null ? byContact(row.contact_id) : [],
    "public.communication_email_deliveries": row => unionLinks("public.communication_email_deliveries",
      [[row.client_id, byClient], [row.contact_id, byContact], [row.auth_user_id, byAuth],
        [row.outbox_event_id, byOutbox], [row.aggregate_id, id => byAggregate(row.aggregate_type, id)]]),
    "public.catalog_products": noOwner,
    "public.catalog_skus": noOwner,
    "public.price_lists": noOwner,
    "public.price_entries": noOwner,
    "public.outbox_events": row => unionLinks("public.outbox_events",
      [[row.aggregate_id, id => byAggregate(row.aggregate_type, id)]]),
    "storage.buckets": noOwner,
    "storage.objects": row => row.owner_id === null || row.owner_id === undefined ? []
      : typeof row.owner_id === "string" && row.owner_id ? [row.owner_id] : null,
  };

  return (relation, row) => {
    if (Object.hasOwn(exactResolvers, relation)) return exactResolvers[relation]!(row);
    if (relation.startsWith("public.subscription_")) return bySubscription(row.subscription_id);
    if (relation.startsWith("public.accounting_invoice_")) return byInvoice(row.invoice_id);
    return null;
  };
}
