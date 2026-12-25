import type { DeliveryAlignmentPort } from './contracts/index.js';
import type { PgExecutor } from './postgresDispatchStore.js';

/** Server-authorized projection; database browser roles have no direct access. */
export async function readDeliveryAlignment(db: PgExecutor, fulfillmentRef: string): ReturnType<DeliveryAlignmentPort['read']> {
  const result = await db.query(`SELECT alignment.state,
      alignment.state = 'aligned' AND NOT (alignment.metadata ? 'replacementConfirmation') AND EXISTS (
        SELECT 1 FROM public.fulfillment_shipments current_parcel
        WHERE current_parcel.order_id = shipment.order_id AND current_parcel.replaces_shipment_id IS NOT NULL
          AND current_parcel.delivered_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments successor
                          WHERE successor.replaces_shipment_id = current_parcel.id)
      ) AS exchange_pending,
      CASE WHEN min(alignment.subscription_id::text) OVER () = max(alignment.subscription_id::text) OVER ()
      THEN alignment.aligned_next_cycle_at END AS aligned_next_cycle_at
    FROM public.fulfillment_shipments shipment
    LEFT JOIN public.subscription_delivery_alignment_cases alignment ON alignment.predecessor_order_id=shipment.order_id
    WHERE shipment.id=$1::uuid
    ORDER BY CASE alignment.state WHEN 'manual_review' THEN 0 WHEN 'protected' THEN 1 WHEN 'aligned' THEN 3 ELSE 2 END,
      alignment.aligned_next_cycle_at DESC NULLS LAST, alignment.created_at ASC LIMIT 1`, [fulfillmentRef]);
  const row = result.rows[0];
  // The next admission may not have opened a case for the new parcel yet.
  if (row?.exchange_pending) return { disposition: 'outstanding', nextCycleAt: null };
  const date = row?.aligned_next_cycle_at;
  return { disposition: row?.state === 'aligned' ? 'aligned' : row?.state === 'protected' ? 'outstanding' : 'manual_review',
    nextCycleAt: date instanceof Date ? date.toISOString() : typeof date === 'string' ? date : null };
}
