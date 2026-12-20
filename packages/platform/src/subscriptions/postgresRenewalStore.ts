import type { RenewalDue, RenewalDynamicTaxQuote, RenewalFrozenSnapshot, RenewalReadback, RenewalSchedule, RenewalStorePort } from "./contracts/renewal.js";
import { graduateNativeRenewal, nativeRetainedTerms } from "./nativeRenewalTerms.js";
import { NativeRenewalCadenceError } from "./nativeRenewalCadence.js";
import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";

/** Transaction-bound executors may be supplied; no driver, environment or account is selected here. */
export interface SubscriptionQueryExecutor {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
/** Custom dialects remain injectable; createNativeRenewalCodec supplies the purchase lineage dialect. */
export interface NativeRenewalCodec {
  due(row: Record<string, unknown>): RenewalDue;
  freeze(row: Record<string, unknown>, schedule: RenewalSchedule): RenewalFrozenSnapshot;
  encode(snapshot: RenewalFrozenSnapshot): Record<string, unknown>;
  decode(snapshot: Record<string, unknown>): RenewalFrozenSnapshot;
  readback(row: Record<string, unknown>): RenewalReadback;
  identity(snapshot: RenewalFrozenSnapshot): string;
  fingerprint(snapshot: RenewalFrozenSnapshot): string;
  /** Native destination authority binds the final frozen document under the claim lock. */
  withDestination?(snapshot: RenewalFrozenSnapshot, destinationId: string): RenewalFrozenSnapshot;
  /** Native dynamic tax authority binds tax amounts onto a net_fixed cycle snapshot before claim. */
  withTax?(snapshot: RenewalFrozenSnapshot, tax: RenewalDynamicTaxQuote): RenewalFrozenSnapshot;
}
export const subscriptionCorrelationSql = `ac.id AS activation_cycle_id,
 ac.status='paid' AS activation_cycle_paid,
 (SELECT count(*)::integer FROM public.subscription_cycles pc
  WHERE pc.subscription_id=s.id AND pc.status='paid' AND pc.scheduled_at<s.next_cycle_at) AS paid_cycle_count`;
// The same terms reader exists before grouped purchases. Only grouped contracts supply their own first cycle.
export const subscriptionCorrelationJoin = `LEFT JOIN public.subscription_renewal_purchase_terms(s.id) purchase(facts) ON true
 LEFT JOIN public.subscription_activations a ON a.subscription_id=s.id
 LEFT JOIN public.commerce_orders o ON o.id=coalesce((purchase.facts#>>'{purchaseGroup,orderId}')::uuid,a.order_id)
 LEFT JOIN public.subscription_cycles ac ON ac.id=coalesce((purchase.facts#>>'{purchaseGroup,cycleId}')::uuid,o.subscription_cycle_id)`;
export const SNAPSHOT_SQL = `SELECT s.id AS subscription_id,s.client_id,s.cadence_days,s.template_version,o.id AS activation_order_id,to_char(s.next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scheduled_at,t.*,
 to_char(t.unattended_charge_authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS unattended_charge_authorized_at,
 ${subscriptionCorrelationSql},CASE WHEN public.subscription_method_has_recorded_ref(s.id)
  THEN public.subscription_method_health_read(s.id)->>'health_state' ELSE m.health_state END AS health_state,
 CASE WHEN public.subscription_method_has_recorded_ref(s.id) THEN public.subscription_method_chargeable_unattended(s.id,now())
  ELSE m.health_state IS NULL OR m.health_state='healthy' END AS method_authorized,purchase.facts AS purchase_facts,
 (SELECT e.payload->'linePricing' FROM public.subscription_events e WHERE e.subscription_id=s.id
  AND e.event_type IN ('subscription.starter_graduated','subscription.customer_self_service.update_package_template',
   'subscription.customer_self_service.swap_base_line','subscription.customer_self_service.add_addon',
   'subscription.customer_self_service.remove_addon','subscription.customer_self_service.update_addon_quantity',
   'subscription.customer_self_service.update_plan_length','subscription.customer_self_service.update_base_mix',
   'subscription.customer_self_service.resize_bundle','subscription.customer_self_service.update_bundle',
   'subscription.customer_self_service.update_portion')
  AND jsonb_typeof(e.payload->'linePricing')='array'
  ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) AS graduation_pricing,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('lineOrdinal',l.line_ordinal,'sku',l.sku,'quantity',l.quantity,
 'unitAmountMinor',l.unit_amount_minor) ORDER BY l.line_ordinal) FROM public.subscription_renewal_term_lines l
 WHERE l.subscription_id=s.id),'[]'::jsonb) AS lines
 FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
 LEFT JOIN public.subscription_method_states m ON m.subscription_id=s.id
 ${subscriptionCorrelationJoin}
 WHERE s.id=$1::uuid AND s.next_cycle_at=$2::timestamptz`;
const MANDATE_EVIDENCE_SQL = `SELECT t.authorization_ref,
 to_char(t.unattended_charge_authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS unattended_charge_authorized_at,
 CASE WHEN public.subscription_method_has_recorded_ref(s.id) THEN public.subscription_method_chargeable_unattended(s.id,now())
  ELSE m.health_state IS NULL OR m.health_state='healthy' END AS method_authorized
 FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
 LEFT JOIN public.subscription_method_states m ON m.subscription_id=s.id
 WHERE s.id=$1::uuid AND s.next_cycle_at=$2::timestamptz`;
const DELIVERY_ADMISSION_SQL = `SELECT t.delivery_admission,t.delivery_block_reason
 FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
 WHERE s.id=$1::uuid AND s.next_cycle_at=$2::timestamptz`;
export function subscriptionRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("subscription_renewal_response_invalid");
  return value as Record<string, unknown>;
}
/** @experimental */
export function readPostgresRenewal(codec: NativeRenewalCodec, value: unknown): RenewalReadback {
  const row = subscriptionRecord(value);
  const result = codec.readback(row);
  // The PostgreSQL owner emits this alongside the immutable, validated wire.
  const catalogAcceptance = row.catalogAcceptance as RenewalReadback["catalogAcceptance"] | null;
  return catalogAcceptance == null ? result : { ...result, catalogAcceptance };
}
/** Native claim/prepare remain their original SQL transaction units. G23 is composed by the host. */
export function createPostgresRenewalStore(executor: SubscriptionQueryExecutor, codec: NativeRenewalCodec,
  withTransaction?: <T>(work: (db: SubscriptionQueryExecutor) => Promise<T>) => Promise<T>): RenewalStorePort {
  async function header(input: RenewalSchedule, db = executor) {
    const result = await db.query(SNAPSHOT_SQL, [input.subscriptionId, input.scheduledAt]);
    if (!result.rows[0]) throw new Error("subscription_renewal_snapshot_not_found");
    return result.rows[0];
  }
  async function response(sql: string, values: unknown[]) {
    return readPostgresRenewal(codec, (await executor.query(sql, values)).rows[0]?.response);
  }
  async function readRenewal(identityKey: string) {
    const value = (await executor.query("SELECT public.subscription_read_renewal($1::text) AS response", [identityKey])).rows[0]?.response;
    return value == null ? null : readPostgresRenewal(codec, value);
  }
  const store: RenewalStorePort = {
    transactions: { graph: "native", prepare: "cycle_order_items_settlement_reservation_attempt",
      outcome: "settlement_outcome_schedule_counter_reservation", recovery: "settlement_cycle_receipt_case_counter" },
    async listDue(limit, asOf) {
      const result = await executor.query(`SELECT due.*,to_char(due.scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scheduled_at,
        to_char(due.unattended_charge_authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS unattended_charge_authorized_at,${subscriptionCorrelationSql}
        FROM public.subscription_list_due_renewals($1::timestamptz,$2::integer) due
        JOIN public.subscriptions s ON s.id=due.subscription_id ${subscriptionCorrelationJoin}`, [asOf, limit]);
      return result.rows.map(row => codec.due(row));
    },
    async buildCycleSnapshots(input) {
      const stored = await executor.query(`SELECT cycle_snapshot FROM public.subscription_renewal_operations
        WHERE subscription_id=$1::uuid AND scheduled_at=$2::timestamptz`, [input.subscriptionId, input.scheduledAt]);
      if (stored.rows[0]) return codec.decode(subscriptionRecord(stored.rows[0].cycle_snapshot));
      if (!withTransaction) {
        const row = await header(input);
        // Imported terms may use an injected dialect without a purchase attachment.
        // The native purchase codec still validates its own required facts.
        if (row.purchase_facts == null || !nativeRetainedTerms(row)) return codec.freeze(row, input);
        throw new Error("subscription_renewal_transaction_required");
      }
      return withTransaction(async db => {
        await db.query("SELECT id FROM public.subscriptions WHERE id=$1::uuid FOR UPDATE", [input.subscriptionId]);
        const frozen = await db.query(`SELECT cycle_snapshot FROM public.subscription_renewal_operations
          WHERE subscription_id=$1::uuid AND scheduled_at=$2::timestamptz`, [input.subscriptionId, input.scheduledAt]);
        if (frozen.rows[0]) return codec.decode(subscriptionRecord(frozen.rows[0].cycle_snapshot));
        let current = await header(input, db);
        if (current.purchase_facts != null && nativeRetainedTerms(current) && await graduateNativeRenewal(db, current)) {
          current = await header(input, db);
        }
        return codec.freeze(current, input);
      });
    },
    async readMandateEvidence(input) {
      const result = await executor.query(MANDATE_EVIDENCE_SQL, [input.subscriptionId, input.scheduledAt]);
      const row = result.rows[0];
      if (!row) throw new Error("subscription_renewal_snapshot_not_found");
      return { authorized: row.method_authorized === true, authorizationRef: String(row.authorization_ref),
        authorizedAt: String(row.unattended_charge_authorized_at) };
    },
    async admitDeliveryAlignment(input) {
      const result = await executor.query(DELIVERY_ADMISSION_SQL, [input.subscriptionId, input.scheduledAt]);
      const row = result.rows[0];
      if (!row) throw new Error("subscription_renewal_snapshot_not_found");
      if (row.delivery_admission !== "allowed" && row.delivery_admission !== "blocked") throw new Error("subscription_renewal_delivery_admission_invalid");
      return row.delivery_admission === "allowed"
        ? { allowed: true, state: "static", reason: "allowed" }
        : { allowed: false, state: "static", reason: String(row.delivery_block_reason ?? "delivery_alignment_blocked"), deferred: false };
    },
    async claimDue(input) {
      if (input.snapshot.pricingSnapshot.pricingMode === "net_fixed"
        && input.snapshot.pricingSnapshot.taxAmountMinor === undefined) {
        throw new Error("subscription_renewal_tax_required");
      }
      if (withTransaction && codec.withDestination) return withTransaction(async db => {
        await db.query("SELECT id FROM public.subscriptions WHERE id=$1::uuid FOR UPDATE", [input.snapshot.subscriptionId]);
        const store = createPostgresRenewalStore(db, codec);
        const prior = await store.readRenewal(codec.identity(input.snapshot));
        if (prior) {
          const ref = prior.cycleSnapshot.orderSnapshot.shippingAddressRef;
          if (prior.cycleSnapshot.pricingSnapshot.pricingMode === "net_fixed"
            && prior.state !== "succeeded" && prior.state !== "refused"
            && input.snapshot.orderSnapshot.shippingAddressRef == null
            && codec.withTax) {
            const priorPricing = prior.cycleSnapshot.pricingSnapshot;
            let candidate = input.snapshot;
            if (priorPricing.taxAmountMinor !== undefined && priorPricing.taxCalculationRef
              && priorPricing.taxCalculationExpiresAt && priorPricing.taxEvidenceDigest) {
              candidate = codec.withTax(candidate, {
                taxAmountMinor: priorPricing.taxAmountMinor,
                ...(priorPricing.taxCalculationId !== undefined ? { taxCalculationId: priorPricing.taxCalculationId } : {}),
                taxCalculationRef: priorPricing.taxCalculationRef,
                taxCalculationExpiresAt: priorPricing.taxCalculationExpiresAt,
                taxEvidenceDigest: priorPricing.taxEvidenceDigest,
                ...(priorPricing.taxPostingSnapshot !== undefined ? { taxPostingSnapshot: priorPricing.taxPostingSnapshot } : {}),
              });
            }
            if (ref) candidate = codec.withDestination!(candidate, ref);
            if (codec.fingerprint(candidate) === prior.operationFingerprint) {
              return store.claimDue({ ...input, snapshot: prior.cycleSnapshot });
            }
            // Conflicting non-tax or non-destination fields must reach SQL so 23505 fires.
            return store.claimDue({ ...input, snapshot: candidate });
          }
          const snapshot = input.snapshot.orderSnapshot.shippingAddressRef == null && ref
            ? codec.withDestination!(input.snapshot, ref) : input.snapshot;
          return store.claimDue({ ...input, snapshot });
        }
        const current = input.snapshot.frozenRevision === "native.purchase-renewal.v2" ? await header(input.snapshot, db) : null;
        const document = subscriptionRecord((await db.query("SELECT public.commerce_read_destination('subscription',$1::uuid) AS destination", [input.snapshot.subscriptionId])).rows[0]?.destination);
        const snapshot = codec.withDestination!(input.snapshot, String(document.destinationId));
        const claim = await store.claimDue({ ...input, snapshot });
        if (current) {
          let fresh = codec.freeze(current, input.snapshot);
          const pricing = input.snapshot.pricingSnapshot;
          if (pricing.pricingMode === "net_fixed" && pricing.taxAmountMinor !== undefined && codec.withTax) {
            fresh = codec.withTax(fresh, {
              taxAmountMinor: pricing.taxAmountMinor,
              ...(pricing.taxCalculationId !== undefined ? { taxCalculationId: pricing.taxCalculationId } : {}),
              taxCalculationRef: pricing.taxCalculationRef!,
              taxCalculationExpiresAt: pricing.taxCalculationExpiresAt!,
              taxEvidenceDigest: pricing.taxEvidenceDigest!,
              ...(pricing.taxPostingSnapshot !== undefined ? { taxPostingSnapshot: pricing.taxPostingSnapshot } : {}),
            });
          }
          const destination = input.snapshot.orderSnapshot.shippingAddressRef;
          if (destination) fresh = codec.withDestination!(fresh, destination);
          if (codec.fingerprint(fresh) !== codec.fingerprint(input.snapshot)) {
            throw Object.assign(new Error("subscription_renewal_snapshot_fingerprint_mismatch"), {
              code: "22023",
              detail: "/cycleSnapshot",
              hint: "Re-read the due subscription and rebuild its cycle snapshot before claiming again.",
            });
          }
        }
        return claim;
      });
      const cadenceDays = input.snapshot.templateSnapshot.cadenceDays;
      if (cadenceDays > MAX_CADENCE_DAYS) {
        // Readability of an old frozen wire does not admit a new operation.
        // SQL still owns fingerprint validation when an operation already exists.
        const prior = await readRenewal(codec.identity(input.snapshot));
        if (!prior) throw new NativeRenewalCadenceError(cadenceDays);
      }
      return response(`SELECT public.subscription_claim_due_renewal($1::text,$2::text,$3::jsonb,$4::text,$5::integer,$6::timestamptz) AS response`,
        [codec.identity(input.snapshot), codec.fingerprint(input.snapshot), JSON.stringify(codec.encode(input.snapshot)), input.workerId, input.leaseSeconds ?? 300, input.now]);
    },
    readRenewal,
    async refuseBeforePayment(input) {
      return response("SELECT public.subscription_refuse_renewal_preflight($1::uuid,$2::uuid,$3::text,$4::timestamptz) AS response",
        [input.operationId, input.claimToken, input.reason, input.occurredAt]);
    },
  };
  return store;
}
