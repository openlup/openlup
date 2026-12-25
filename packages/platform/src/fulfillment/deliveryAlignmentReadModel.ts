import type { DeliveryAlignmentPort } from './contracts/index.js';
import type { PgExecutor } from './postgresDispatchStore.js';

/** Server-authorized projection; database browser roles have no direct access. */
export async function readDeliveryAlignment(db: PgExecutor, fulfillmentRef: string): ReturnType<DeliveryAlignmentPort['read']> {
  // Resolve each agreement before combining a shared order. A historical
  // release for a missing parcel cannot hide a later actual delivery.
  const result = await db.query(`WITH evidence AS (
      -- Consuming admission releases the case, not its delivery evidence.
      -- A missing-parcel release has no alignment and must remain distinct.
      SELECT a.*,
        CASE WHEN a.state = 'released' AND a.aligned_next_cycle_at IS NOT NULL AND a.aligned_at IS NOT NULL
             THEN 'aligned' ELSE a.state END AS delivery_state
      FROM public.fulfillment_shipments shipment
      JOIN public.subscription_delivery_alignment_cases a ON a.predecessor_order_id = shipment.order_id
      WHERE shipment.id = $1::uuid
    ), decisions AS (
      SELECT DISTINCT ON (a.subscription_id) a.subscription_id, a.predecessor_order_id, a.delivery_state AS state, a.aligned_next_cycle_at
      FROM evidence a
      ORDER BY a.subscription_id,
        CASE a.delivery_state WHEN 'manual_review' THEN 0 WHEN 'protected' THEN 1 WHEN 'aligned' THEN 2 ELSE 3 END,
        -- Transaction start can tie or invert. Within this predecessor the delivery promise only moves later.
        CASE WHEN a.delivery_state = 'aligned' THEN a.aligned_next_cycle_at END DESC NULLS LAST,
        a.aligned_at DESC NULLS LAST, a.created_at, a.id
    ), current_decisions AS (
      SELECT d.*, d.state = 'aligned' AND EXISTS (
        SELECT 1 FROM public.fulfillment_shipments parcel
        WHERE parcel.order_id = d.predecessor_order_id AND parcel.replaces_shipment_id IS NOT NULL
          AND parcel.delivered_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments successor
                          WHERE successor.replaces_shipment_id = parcel.id)
          AND NOT EXISTS (
            SELECT 1 FROM evidence confirmed
            WHERE confirmed.predecessor_order_id = d.predecessor_order_id
              AND confirmed.subscription_id = d.subscription_id AND confirmed.delivery_state = 'aligned'
              AND confirmed.metadata ? 'replacementConfirmation'
              AND COALESCE((confirmed.metadata #> '{replacementConfirmation,parcelIds}') ? parcel.id::text,
                           confirmed.shipment_id = parcel.id)
          )
      ) AS exchange_pending
      FROM decisions d
    )
    SELECT state, exchange_pending,
      CASE WHEN count(*) OVER () = 1 THEN aligned_next_cycle_at END AS aligned_next_cycle_at
    FROM current_decisions
    ORDER BY CASE WHEN state = 'manual_review' THEN 0 WHEN state = 'protected' OR exchange_pending THEN 1
                  WHEN state = 'aligned' THEN 3 ELSE 2 END LIMIT 1`, [fulfillmentRef]);
  const row = result.rows[0];
  // The next admission may not have opened a case for the new parcel yet.
  if (row?.exchange_pending) return { disposition: 'outstanding', nextCycleAt: null };
  const date = row?.aligned_next_cycle_at;
  return { disposition: row?.state === 'aligned' ? 'aligned' : row?.state === 'protected' ? 'outstanding' : 'manual_review',
    nextCycleAt: date instanceof Date ? date.toISOString() : typeof date === 'string' ? date : null };
}
