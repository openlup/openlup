-- Service read after host authorization. Never expose payment or reporting references.
CREATE FUNCTION public.payment_order_refund_balance(p_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  intent public.commerce_settlement_intents;
  provider_status text;
  settled bigint;
  tax_correction bigint;
  pending boolean;
  uncertain boolean;
  held boolean;
  observed jsonb;
  unmatched boolean;
  progress text;
  remaining bigint;
  positions jsonb;
  balances jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM public.commerce_settlement_intents i
    WHERE i.status='settled' AND i.order_id=p_order;
  SELECT s.status INTO provider_status FROM public.payment_provider_states s WHERE s.id=intent.id;
  SELECT coalesce(sum(r.amount_minor) FILTER (WHERE r.status='settled'),0),
    bool_or(r.status='pending'),bool_or(r.status='unknown')
    INTO settled,pending,uncertain FROM public.payment_order_refund_requests r WHERE r.intent_id=intent.id;
  SELECT EXISTS (SELECT FROM public.subscription_purchase_groups g
    WHERE g.order_id=p_order AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL) INTO held;
  observed:=public.payment_refund_readback(intent.id);
  -- Signed ingress may have committed even if application was refused.
  SELECT EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
    WHERE e.settlement_intent_id=intent.id AND e.signature_verified AND (e.event_type='payment.disputed'
      OR (e.event_type='payment.refunded' AND (observed->'providerEventIds' ? e.provider_event_id) IS NOT TRUE)))
    INTO unmatched;
  IF NOT (held OR settled>0 OR coalesce(pending,false) OR coalesce(uncertain,false) OR unmatched
    OR observed IS NOT NULL OR purchase.status='refunded'
    OR coalesce(provider_status IN ('partially_refunded','refunded','disputed'),false)) THEN RETURN NULL; END IF;

  IF purchase.renewal_operation_id IS NOT NULL OR unmatched OR uncertain OR intent.id IS NULL
    OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
    OR settled>intent.amount_minor OR settled<>coalesce((observed->>'refundCents')::bigint,0)
    OR (purchase.status='refunded' AND settled<>intent.amount_minor)
    OR (intent.channel_key<>'sandbox' AND provider_status IS DISTINCT FROM
      CASE WHEN settled=intent.amount_minor THEN 'refunded' WHEN settled>0 THEN 'partially_refunded' ELSE 'succeeded' END)
  THEN progress:='payment_review';
  ELSIF pending THEN progress:='payment_pending';
  ELSE
    progress:='confirmed';
    remaining:=intent.amount_minor-settled;
    IF held AND remaining>0 THEN
      positions:=public.payment_order_refund_positions(p_order,'{"kind":"remaining"}');
      IF remaining IS DISTINCT FROM (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(positions) p) THEN
        progress:='payment_review';
        remaining:=NULL;
      END IF;
    END IF;
  END IF;

  -- reversedMinor tracks gross money. Count only the tax deltas of
  -- settled positions acknowledged by this sale's reversal receipts.
  IF progress='confirmed' AND settled>0
    AND purchase.metadata#>'{quoteSnapshot,quote,context,taxPostingSnapshot}' IS NOT NULL THEN
    SELECT -sum((p->>'taxDeltaMinor')::bigint) INTO tax_correction
    FROM public.tax_transactions t
    JOIN public.payment_order_refund_requests r ON r.intent_id=intent.id AND r.status='settled'
      AND t.refund_posting->'reversals' ? r.id::text
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE t.order_id=p_order AND t.tax_calculation_id=purchase.tax_calculation_id
      AND (t.refund_posting->>'reversedMinor')::bigint=settled
      AND t.status=CASE WHEN settled=intent.amount_minor THEN 'reversed' ELSE 'committed' END
    HAVING sum((p->>'amountMinor')::bigint)=settled;
    IF tax_correction IS NULL THEN
      progress:='tax_review';
      remaining:=NULL;
    END IF;
  END IF;

  IF held THEN
    SELECT jsonb_agg(jsonb_build_object('cadenceDays',g.cadence_days,'remainingMinor',
      CASE WHEN remaining IS NOT NULL THEN (SELECT coalesce(sum((p->>'amountMinor')::bigint),0)
        FROM jsonb_array_elements(positions) p WHERE (p->>'sourceOrdinal')::int=ANY(g.source_ordinals)) END)
      ORDER BY g.cadence_days) INTO balances
    FROM public.subscription_purchase_groups g WHERE g.order_id=p_order
      AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL;
  END IF;
  RETURN jsonb_build_object('status',progress,'remainingMinor',remaining,'currency',purchase.currency_code,
    'groups',coalesce(balances,'[]'::jsonb))
    || CASE WHEN tax_correction IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('taxCorrectionMinor',tax_correction) END;
END;
$$;

REVOKE ALL ON FUNCTION public.payment_order_refund_balance(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_balance(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_balance(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_order_refund_balance(uuid) TO service_role';
END IF; END; $$;
