-- Service read after host authorization. Lists the orders whose refund balance
-- is in payment review without evaluating that balance for every order.
-- Candidates mirror the early NULL return of payment_order_refund_balance(uuid)
-- in 20261219231800_order_refund_balance.sql: purchase.status, held, and, for
-- a settled intent, settled, pending, uncertain, provider_status, unmatched and
-- observed. Each candidate test is equal to or broader than its trigger, so no
-- order with a non-NULL balance is skipped. Keep both lists in step.
CREATE FUNCTION public.payment_order_refund_review_orders()
RETURNS TABLE (order_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
WITH candidates AS MATERIALIZED (
  SELECT o.id FROM public.commerce_orders o
  WHERE o.status='refunded'
    OR EXISTS (SELECT FROM public.subscription_purchase_groups g
      WHERE g.order_id=o.id AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL)
    OR EXISTS (SELECT FROM public.commerce_settlement_intents i
      WHERE i.order_id=o.id AND i.status='settled' AND (
        EXISTS (SELECT FROM public.payment_order_refund_requests r
          WHERE r.intent_id=i.id AND r.status IN ('settled','pending','unknown'))
        OR EXISTS (SELECT FROM public.payment_provider_states s
          WHERE s.id=i.id AND s.status IN ('partially_refunded','refunded','disputed'))
        OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
          WHERE e.settlement_intent_id=i.id AND e.signature_verified
            AND e.event_type IN ('payment.disputed','payment.refunded'))
        OR EXISTS (SELECT FROM public.payment_refund_evidence r
          WHERE r.payment_intent_id=i.id AND r.status IN ('accepted','ignored'))))
)
SELECT c.id FROM candidates c
WHERE public.payment_order_refund_balance(c.id)->>'status'='payment_review';
$$;

REVOKE ALL ON FUNCTION public.payment_order_refund_review_orders() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_review_orders() FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_review_orders() FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_order_refund_review_orders() TO service_role';
END IF; END; $$;
