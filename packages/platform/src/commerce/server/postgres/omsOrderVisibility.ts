// Hide cancelled checkout markers only without native evidence that money was
// or may have been taken. Renewal-linked orders remain visible without facts.
// Indeterminate truth deliberately keeps a row visible, in any event state.
// Test the marker as TRUE so absent metadata keys do not hide unmarked orders.
// List and count share this scope; detail remains an unscoped read by id.
export const NOT_WITHDRAWN = `NOT (
              (orders.status = 'cancelled'
              AND (
                orders.metadata ? 'supersededByStableJourneyKey'
                OR orders.metadata ->> 'checkoutAbandoned' = 'checkout_journey_consumed'
              )) IS TRUE
              AND orders.renewal_operation_id IS NULL
              AND NOT EXISTS (
                SELECT 1
                  FROM public.commerce_settlement_intents intent
                 WHERE intent.order_id = orders.id
                   AND intent.status = 'settled'
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM public.payment_truth_events event
                  JOIN public.commerce_settlement_intents intent
                    ON intent.id = event.settlement_intent_id
                 WHERE intent.order_id = orders.id
                   AND event.outcome IN ('captured', 'indeterminate')
              )
            )`;
