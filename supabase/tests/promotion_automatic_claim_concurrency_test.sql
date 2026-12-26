-- pgTAP: automatic promotion pre-payment capacity reservation, canonical email
-- caps, family sharing, lifecycle transitions, sweep safety, and RLS/ACL bounds.
BEGIN;
SELECT no_plan();
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SELECT extensions.dblink_connect(
  'auto_promo_a',
  'host=' || host(inet_server_addr()) || ' port=' || inet_server_port()
    || ' dbname=' || current_database() || ' user=postgres password=postgres'
);
SELECT extensions.dblink_connect(
  'auto_promo_b',
  'host=' || host(inet_server_addr()) || ' port=' || inet_server_port()
    || ' dbname=' || current_database() || ' user=postgres password=postgres'
);

SELECT extensions.dblink_exec('auto_promo_a', $setup$
  CREATE TEMP TABLE pgtap_auto_settlement_before AS
  SELECT * FROM public.commerce_settings
   WHERE key IN ('settlement_currency', 'settlement_region', 'min_product_payable_minor');

  INSERT INTO public.commerce_settings (key, value_text, value_minor) VALUES
    ('settlement_currency', 'XTS', NULL),
    ('settlement_region', 'ZZ', NULL),
    ('min_product_payable_minor', NULL, 1)
  ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = EXCLUDED.value_minor;

  INSERT INTO public.clients (id, email) VALUES
    ('c1410000-0000-4000-8000-000000000001', 'alice@' || 'gmail.com'),
    ('c1410000-0000-4000-8000-000000000002', 'bob@example.invalid'),
    ('c1410000-0000-4000-8000-000000000003', 'a.l.i.c.e+vip@' || 'googlemail.com'),
    ('c1410000-0000-4000-8000-000000000004', '+malformed-a@example.invalid'),
    ('c1410000-0000-4000-8000-000000000005', '+malformed-b@example.invalid');

  INSERT INTO public.promotions (
    id, code, name, trigger_type, discount_type, discount_value,
    applies_to_kind, stacking_rule, status, promotion_engine_version,
    benefit_lane, benefit_kind, benefit_value_bps,
    redemption_limit_global, redemption_limit_per_customer
  ) VALUES
    ('c1420000-0000-4000-8000-000000000001', NULL, 'Auto Global 1 A->B',
     'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
     'promotion-engine.v2', 'product', 'target_percentage', 2000, 1, NULL),
    ('c1420000-0000-4000-8000-000000000002', NULL, 'Auto Global 1 B->A',
     'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
     'promotion-engine.v2', 'product', 'target_percentage', 2000, 1, NULL),
    ('c1420000-0000-4000-8000-000000000003', NULL, 'Auto Per Customer 1',
     'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
     'promotion-engine.v2', 'product', 'target_percentage', 2000, NULL, 1),
    ('c1420000-0000-4000-8000-000000000004', NULL, 'Auto Root 1',
     'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
     'promotion-engine.v2', 'product', 'target_percentage', 2000, 1, 1);

  INSERT INTO public.promotions (
    id, code, name, trigger_type, discount_type, discount_value,
    applies_to_kind, stacking_rule, status, promotion_engine_version,
    benefit_lane, benefit_kind, benefit_value_bps,
    redemption_limit_global, redemption_limit_per_customer, v2_mirror_of
  ) VALUES (
    'c1420000-0000-4000-8000-000000000005', NULL, 'Auto Mirror 1',
    'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
    'promotion-engine.v2', 'product', 'target_percentage', 2000, 1, 1,
    'c1420000-0000-4000-8000-000000000004'
  );

  INSERT INTO public.promotions (
    id, code, name, trigger_type, discount_type, discount_value,
    applies_to_kind, stacking_rule, status, promotion_engine_version,
    benefit_lane, benefit_kind, benefit_value_bps, redemption_limit_global
  ) VALUES
    ('c1420000-0000-4000-8000-000000000006', 'V2:C142:CTRL', 'Code Control 20',
     'coupon_code', 'percentage', 20, 'order_total', 'exclusive', 'draft',
     'promotion-engine.v2', 'product', 'target_percentage', 2000, NULL),
    ('c1420000-0000-4000-8000-000000000007', NULL, 'Auto Stack 10',
     'automatic', 'percentage', 10, 'order_total', 'stackable_with_any', 'active',
     'promotion-engine.v2', 'product', 'target_percentage', 1000, 5),
    ('c1420000-0000-4000-8000-000000000008', 'V2:C142:STACK', 'Code Stack 10',
     'coupon_code', 'percentage', 10, 'order_total', 'stackable_with_any', 'draft',
     'promotion-engine.v2', 'product', 'target_percentage', 1000, NULL);
  INSERT INTO public.promotion_codes (
    id, code, name, scopes, valid_from, valid_to, status, revision, redemption_limit_global
  ) VALUES
    ('c1430000-0000-4000-8000-000000000001', 'CTRL20', 'Control 20',
     ARRAY['one_time'], now() - interval '1 hour', now() + interval '1 day', 'active', 1, 1),
    ('c1430000-0000-4000-8000-000000000002', 'STACK20', 'Stack 20',
     ARRAY['one_time'], now() - interval '1 hour', now() + interval '1 day', 'active', 1, 5);
  INSERT INTO public.promotion_code_bindings (promotion_code_id, promotion_id, lane) VALUES
    ('c1430000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000006', 'product'),
    ('c1430000-0000-4000-8000-000000000002', 'c1420000-0000-4000-8000-000000000008', 'product');

  CREATE OR REPLACE FUNCTION public.pgtap_try_auto_promo_order(
    p_idempotency_key text,
    p_client_id uuid,
    p_promotion_id uuid,
    p_delay numeric,
    p_force_rollback boolean DEFAULT false
  ) RETURNS text
  LANGUAGE plpgsql
  AS $function$
  DECLARE
    v_quote jsonb;
    v_draft jsonb;
    v_result jsonb;
  BEGIN
    v_quote := jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'quote', jsonb_build_object(
        'context', jsonb_build_object('mode', 'one_time'),
        'discounts', jsonb_build_array(jsonb_build_object(
          'promotionId', p_promotion_id::text,
          'code', 'AUTO-PROMO',
          'label', 'Automatic Promo',
          'appliesTo', 'order_total',
          'amountOffMinor', 2000,
          'reasonCode', 'auto:promo',
          'promotionEngineVersion', 'promotion-engine.v2',
          'floorApplied', false
        ))
      )
    );
    v_draft := jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'source', 'commerce.order_draft.bff.v0',
      'status', 'draft',
      'paymentStatus', 'not_started',
      'currency', 'XTS',
      'taxIncluded', true,
      'lines', jsonb_build_array(jsonb_build_object(
        'sku', p_idempotency_key,
        'productSlug', 'auto-promo-race',
        'quantity', 1,
        'unitPriceGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'lineSubtotalGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'tax', jsonb_build_object(
          'vatRateBps', 800,
          'netAmount', jsonb_build_object('amountMinor', 9259, 'currency', 'XTS'),
          'vatAmount', jsonb_build_object('amountMinor', 741, 'currency', 'XTS'),
          'grossAmount', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS')
        )
      )),
      'totals', jsonb_build_object(
        'subtotalGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'discountTotalGross', jsonb_build_object('amountMinor', 2000, 'currency', 'XTS'),
        'netTotal', jsonb_build_object('amountMinor', 7407, 'currency', 'XTS'),
        'taxTotal', jsonb_build_object('amountMinor', 593, 'currency', 'XTS'),
        'totalGross', jsonb_build_object('amountMinor', 8000, 'currency', 'XTS')
      )
    );
    v_result := public.commerce_create_order_draft_with_outbox(
      p_idempotency_key, v_quote, v_draft, p_client_id
    );
    IF p_delay > 0 THEN
      PERFORM pg_sleep(p_delay);
    END IF;
    IF p_force_rollback THEN
      RAISE EXCEPTION 'forced_test_rollback';
    END IF;
    RETURN 'ok:' || COALESCE(v_result#>>'{orderDraft,replayed}', 'false');
  EXCEPTION WHEN OTHERS THEN
    RETURN SQLERRM;
  END
  $function$;
  CREATE OR REPLACE FUNCTION public.pgtap_try_stacked_promo_order(
    p_idempotency_key text,
    p_client_id uuid,
    p_auto_promo_id uuid,
    p_code text,
    p_code_promo_id uuid,
    p_code_id uuid
  ) RETURNS text
  LANGUAGE plpgsql
  AS $function$
  DECLARE
    v_quote jsonb;
    v_draft jsonb;
    v_result jsonb;
  BEGIN
    v_quote := jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'quote', jsonb_build_object(
        'context', jsonb_build_object('mode', 'one_time'),
        'discounts', jsonb_build_array(
          jsonb_build_object(
            'promotionId', p_auto_promo_id::text,
            'code', 'AUTO-STACK',
            'label', 'Auto Stack 10',
            'appliesTo', 'order_total',
            'amountOffMinor', 1000,
            'reasonCode', 'auto:promo',
            'promotionEngineVersion', 'promotion-engine.v2',
            'floorApplied', false
          ),
          jsonb_build_object(
            'promotionId', p_code_promo_id::text,
            'code', p_code,
            'label', 'Code Stack 10',
            'appliesTo', 'order_total',
            'amountOffMinor', 1000,
            'reasonCode', 'promotion_code_v2',
            'promotionEngineVersion', 'promotion-engine.v2',
            'promotionCodeRevision', 1,
            'promotionDefinitionFingerprint', private.commerce_promotion_definition_fingerprint(p_code_id, p_code_promo_id),
            'floorApplied', false
          )
        )
      )
    );
    v_draft := jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'source', 'commerce.order_draft.bff.v0',
      'status', 'draft',
      'paymentStatus', 'not_started',
      'currency', 'XTS',
      'taxIncluded', true,
      'lines', jsonb_build_array(jsonb_build_object(
        'sku', p_idempotency_key,
        'productSlug', 'auto-promo-race',
        'quantity', 1,
        'unitPriceGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'lineSubtotalGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'tax', jsonb_build_object(
          'vatRateBps', 800,
          'netAmount', jsonb_build_object('amountMinor', 9259, 'currency', 'XTS'),
          'vatAmount', jsonb_build_object('amountMinor', 741, 'currency', 'XTS'),
          'grossAmount', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS')
        )
      )),
      'totals', jsonb_build_object(
        'subtotalGross', jsonb_build_object('amountMinor', 10000, 'currency', 'XTS'),
        'discountTotalGross', jsonb_build_object('amountMinor', 2000, 'currency', 'XTS'),
        'netTotal', jsonb_build_object('amountMinor', 7407, 'currency', 'XTS'),
        'taxTotal', jsonb_build_object('amountMinor', 593, 'currency', 'XTS'),
        'totalGross', jsonb_build_object('amountMinor', 8000, 'currency', 'XTS')
      )
    );
    v_result := public.commerce_create_order_draft_with_outbox(
      p_idempotency_key, v_quote, v_draft, p_client_id
    );
    RETURN 'ok:' || COALESCE(v_result#>>'{orderDraft,replayed}', 'false');
  EXCEPTION WHEN OTHERS THEN
    RETURN SQLSTATE || ':' || SQLERRM;
  END
  $function$;

  CREATE OR REPLACE FUNCTION public.pgtap_mark_stacked_order_paid(p_sku text)
  RETURNS text
  LANGUAGE plpgsql
  AS $function$
  BEGIN
    UPDATE public.commerce_orders
       SET status = 'paid'
     WHERE id IN (
       SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = p_sku
     );
    RETURN 'ok';
  EXCEPTION WHEN OTHERS THEN
    RETURN SQLSTATE || ':' || SQLERRM;
  END
  $function$;
$setup$);

-- 1. Concurrent race A -> B (global_limit = 1) with lock contention observation
SELECT extensions.dblink_send_query(
  'auto_promo_a',
  $q$SELECT public.pgtap_try_auto_promo_order(
    'auto-race-ab-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000001', 0.35
  )$q$
);
SELECT pg_sleep(0.05);
SELECT extensions.dblink_send_query(
  'auto_promo_b',
  $q$SELECT public.pgtap_try_auto_promo_order(
    'auto-race-ab-2', 'c1410000-0000-4000-8000-000000000002', 'c1420000-0000-4000-8000-000000000001', 0
  )$q$
);
SELECT pg_sleep(0.05);

SELECT is(
  extensions.dblink_is_busy('auto_promo_b'),
  1,
  'A->B race: second automatic promotion order waits on the family capacity lock'
);
SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_catalog.pg_stat_activity
     WHERE query LIKE '%auto-race-ab-2%'
       AND query NOT LIKE '%pg_stat_activity%'
       AND cardinality(pg_catalog.pg_blocking_pids(pid)) > 0
  ),
  'A->B race: pg_blocking_pids observes direct lock contention on waiter'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink_get_result('auto_promo_a') AS r(outcome text)),
  'ok:false',
  'A->B race: first concurrent order reserves automatic promotion'
);
SELECT count(*) FROM extensions.dblink_get_result('auto_promo_a') AS drained(outcome text);
SELECT is(
  (SELECT outcome FROM extensions.dblink_get_result('auto_promo_b') AS r(outcome text)),
  'commerce_promotion_global_limit_reached',
  'A->B race: second concurrent order loses cleanly with commerce_promotion_global_limit_reached'
);
SELECT count(*) FROM extensions.dblink_get_result('auto_promo_b') AS drained(outcome text);
SELECT is(
  (SELECT count(*)::integer FROM public.commerce_promotion_claims
    WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000001'
      AND status = 'reserved'),
  1,
  'A->B race: limit=1 produces exactly one reserved automatic claim'
);
SELECT is(
  (SELECT jsonb_build_object(
     'orders', count(DISTINCT o.id),
     'items', count(DISTINCT i.id),
     'outbox', count(DISTINCT e.id),
     'idempotency', count(DISTINCT k.id)
   )
    FROM public.commerce_orders o
    JOIN public.commerce_order_items i ON i.order_id = o.id
    LEFT JOIN public.outbox_events e
      ON e.aggregate_id = o.id AND e.event_type = 'commerce.order_draft.created'
    LEFT JOIN public.commerce_idempotency_keys k
      ON k.scope = 'commerce.order_draft.create'
     AND k.idempotency_key IN ('auto-race-ab-1', 'auto-race-ab-2')
   WHERE i.product_snapshot->>'sku' IN ('auto-race-ab-1', 'auto-race-ab-2')),
  '{"orders":1,"items":1,"outbox":1,"idempotency":1}'::jsonb,
  'A->B race: losing transaction leaves zero partial order graph rows'
);

-- 2. Preview visibility + idempotent replay before and after paid capture
SELECT is(
  (SELECT global_count::integer
     FROM public.commerce_promotion_redemption_counts('c1410000-0000-4000-8000-000000000002')
    WHERE promotion_id = 'c1420000-0000-4000-8000-000000000001'),
  1,
  'reserved claim is immediately visible in commerce_promotion_redemption_counts before paid capture'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-race-ab-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000001', 0
    )$q$
  ) AS r(outcome text)),
  'ok:true',
  'winner idempotency replay before paid capture succeeds'
);
SELECT extensions.dblink_exec('auto_promo_a', $paid$
  UPDATE public.commerce_orders
     SET status = 'paid'
   WHERE id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-race-ab-1'
   );
$paid$);
SELECT is(
  (SELECT status FROM public.commerce_promotion_claims
    WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000001'),
  'redeemed',
  'paid capture transitions reserved automatic claim to redeemed'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-race-ab-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000001', 0
    )$q$
  ) AS r(outcome text)),
  'ok:true',
  'winner idempotency replay after paid capture remains idempotent'
);
SELECT is(
  (SELECT (SELECT count(*)::integer FROM public.commerce_promotion_claims
            WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000001')
       || '/'
       || (SELECT count(*)::integer FROM public.promotion_redemptions
            WHERE promotion_id = 'c1420000-0000-4000-8000-000000000001')
       || '/'
       || (SELECT global_count::integer
             FROM public.commerce_promotion_redemption_counts('c1410000-0000-4000-8000-000000000001')
            WHERE promotion_id = 'c1420000-0000-4000-8000-000000000001')),
  '1/1/1',
  'claim + promotion_redemptions deduplicate to global_count=1 after paid capture'
);

-- 3. Reverse actor ordering B -> A (global_limit = 1)
SELECT extensions.dblink_send_query(
  'auto_promo_b',
  $q$SELECT public.pgtap_try_auto_promo_order(
    'auto-race-ba-1', 'c1410000-0000-4000-8000-000000000002', 'c1420000-0000-4000-8000-000000000002', 0.35
  )$q$
);
SELECT pg_sleep(0.05);
SELECT extensions.dblink_send_query(
  'auto_promo_a',
  $q$SELECT public.pgtap_try_auto_promo_order(
    'auto-race-ba-2', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000002', 0
  )$q$
);
SELECT pg_sleep(0.05);
SELECT is(extensions.dblink_is_busy('auto_promo_a'), 1, 'B->A race: second order waits on family capacity lock');
SELECT is(
  (SELECT outcome FROM extensions.dblink_get_result('auto_promo_b') AS r(outcome text)),
  'ok:false',
  'B->A race: actor B wins when arriving first'
);
SELECT count(*) FROM extensions.dblink_get_result('auto_promo_b') AS drained(outcome text);
SELECT is(
  (SELECT outcome FROM extensions.dblink_get_result('auto_promo_a') AS r(outcome text)),
  'commerce_promotion_global_limit_reached',
  'B->A race: actor A loses with commerce_promotion_global_limit_reached'
);
SELECT count(*) FROM extensions.dblink_get_result('auto_promo_a') AS drained(outcome text);

-- 4. Rollback frees slot; elapsed expires_at retains capacity & permits late paid;
--    cancelled/expired/failed releases capacity; late paid reclaims released->redeemed;
--    refunded preserves redeemed.
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-rb-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000004', 0, true
    )$q$
  ) AS r(outcome text)),
  'forced_test_rollback',
  'rolled back draft transaction exits with forced error'
);
SELECT is(
  (SELECT COALESCE(
    (SELECT global_count::integer
       FROM public.commerce_promotion_redemption_counts(NULL)
      WHERE promotion_id = 'c1420000-0000-4000-8000-000000000004'),
    0
  )),
  0,
  'rolled back draft transaction does not consume family capacity'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-life-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000005', 0
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'mirror promotion claim succeeds after earlier transaction rolled back'
);
SELECT is(
  (SELECT (family_promotion_id = 'c1420000-0000-4000-8000-000000000004')::text || ':' || status
     FROM public.commerce_promotion_claims
    WHERE promotion_id = 'c1420000-0000-4000-8000-000000000005'),
  'true:reserved',
  'mirror claim records root family_promotion_id and reserved status'
);
SELECT is(
  (SELECT count(*)::integer
     FROM public.commerce_promotion_redemption_counts(NULL)
    WHERE promotion_id = 'c1420000-0000-4000-8000-000000000005'),
  0,
  'commerce_promotion_redemption_counts never exposes mirror promotion key'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_b',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-life-root-block', 'c1410000-0000-4000-8000-000000000002', 'c1420000-0000-4000-8000-000000000004', 0
    )$q$
  ) AS r(outcome text)),
  'commerce_promotion_global_limit_reached',
  'active mirror claim blocks competing order on root promotion'
);

-- Elapsed expires_at without order cancel still holds capacity until swept/cancelled
SELECT extensions.dblink_exec('auto_promo_a', $expire_hold$
  UPDATE public.commerce_promotion_claims
     SET expires_at = now() - interval '10 minutes',
         reserved_at = now() - interval '30 minutes'
   WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000004';
$expire_hold$);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_b',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-life-root-still-held', 'c1410000-0000-4000-8000-000000000002', 'c1420000-0000-4000-8000-000000000004', 0
    )$q$
  ) AS r(outcome text)),
  'commerce_promotion_global_limit_reached',
  'elapsed expires_at retains hold while order remains uncancelled'
);
SELECT extensions.dblink_exec('auto_promo_a', $cancel_and_late_paid$
  UPDATE public.commerce_orders
     SET status = 'cancelled'
   WHERE id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-life-1'
   );
$cancel_and_late_paid$);
SELECT is(
  (SELECT status || ':' || release_reason
     FROM public.commerce_promotion_claims
    WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000004'),
  'released:order_cancelled',
  'cancelling order transitions claim to released:order_cancelled and frees slot'
);
SELECT extensions.dblink_exec('auto_promo_a', $late_paid$
  UPDATE public.commerce_orders
     SET status = 'paid'
   WHERE id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-life-1'
   );
  UPDATE public.commerce_orders
     SET status = 'refunded'
   WHERE id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-life-1'
   );
$late_paid$);
SELECT is(
  (SELECT status || ':' || (released_at IS NULL)::text
     FROM public.commerce_promotion_claims
    WHERE family_promotion_id = 'c1420000-0000-4000-8000-000000000004'),
  'redeemed:true',
  'late paid transition reclaims released->redeemed and subsequent refund preserves redeemed'
);

-- 5. Per-customer canonical email aliasing + malformed email non-collision
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-cust-alice-1', 'c1410000-0000-4000-8000-000000000001', 'c1420000-0000-4000-8000-000000000003', 0
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'customer mailbox claims per_customer_limit=1 automatic promotion'
);
SELECT is(
  (SELECT per_customer_count::integer
     FROM public.commerce_promotion_redemption_counts('c1410000-0000-4000-8000-000000000003')
    WHERE promotion_id = 'c1420000-0000-4000-8000-000000000003'),
  1,
  'canonical email alias sees per_customer_count=1'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_b',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-cust-alice-alias', 'c1410000-0000-4000-8000-000000000003', 'c1420000-0000-4000-8000-000000000003', 0
    )$q$
  ) AS r(outcome text)),
  'commerce_promotion_customer_limit_reached',
  'canonical email alias is blocked at order draft creation with commerce_promotion_customer_limit_reached'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-malformed-1', 'c1410000-0000-4000-8000-000000000004', 'c1420000-0000-4000-8000-000000000003', 0
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'malformed +malformed-a email can still claim per-customer=1 promo'
);
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_b',
    $q$SELECT public.pgtap_try_auto_promo_order(
      'auto-malformed-2', 'c1410000-0000-4000-8000-000000000005', 'c1420000-0000-4000-8000-000000000003', 0
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'distinct malformed +malformed-b email does not collide into empty-local-part canonical family'
);

-- 6. Sweep stale unstarted automatic claim vs payment-intent fence + code-promo control
SELECT extensions.dblink_exec('auto_promo_a', $sweep_setup$
  UPDATE public.commerce_promotion_claims
     SET expires_at = now() - interval '15 minutes',
         reserved_at = now() - interval '45 minutes'
   WHERE order_id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-malformed-1'
   );
  INSERT INTO public.commerce_payments (
    id, order_id, provider, status, amount_cents, currency
  )
  SELECT 'c1470000-0000-4000-8000-000000000001', o.id, 'synthetic_runtime', 'pending', o.total_cents, o.currency
    FROM public.commerce_orders o
    JOIN public.commerce_order_items i ON i.order_id = o.id
   WHERE i.product_snapshot->>'sku' = 'auto-malformed-2';
  INSERT INTO public.commerce_payment_intents (
    id, target_kind, order_id, payment_id, status, amount_cents, currency
  )
  SELECT 'c1480000-0000-4000-8000-000000000001', 'one_time_order', o.id,
         'c1470000-0000-4000-8000-000000000001', 'requires_action', o.total_cents, o.currency
    FROM public.commerce_orders o
    JOIN public.commerce_order_items i ON i.order_id = o.id
   WHERE i.product_snapshot->>'sku' = 'auto-malformed-2';
  UPDATE public.commerce_promotion_claims
     SET expires_at = now() - interval '15 minutes',
         reserved_at = now() - interval '45 minutes'
   WHERE order_id IN (
     SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-malformed-2'
   );
$sweep_setup$);
SELECT is(
  (SELECT res FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.commerce_sweep_stale_promotion_claims(now(), 50, 15, 5)$q$
  ) AS r(res jsonb)),
  '{"checked":2,"cancelled":1,"skipped":1}'::jsonb,
  'stale promotion claim sweep cancels unstarted expired auto claim and skips active payment-intent order'
);

-- 6b. Stacked auto + code claim transition respects promotions -> promotion_codes lock order (no AB-BA 40P01 deadlock)
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_stacked_promo_order(
      'auto-stack-1', 'c1410000-0000-4000-8000-000000000001',
      'c1420000-0000-4000-8000-000000000007', 'STACK20',
      'c1420000-0000-4000-8000-000000000008', 'c1430000-0000-4000-8000-000000000002'
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'stacked draft order O1 reserves both automatic promotion and v2 code claims'
);
SELECT set_config(
  'openlup_test.auto_promo_b_pid',
  (SELECT pid::text FROM extensions.dblink('auto_promo_b', 'SELECT pg_backend_pid()') AS r(pid integer)),
  true
);
SELECT extensions.dblink_exec('auto_promo_a', $lock_a$
  BEGIN;
  DO $do$ BEGIN
    PERFORM 1 FROM public.promotions WHERE id = 'c1420000-0000-4000-8000-000000000007' FOR UPDATE;
  END $do$;
$lock_a$);
SELECT extensions.dblink_send_query(
  'auto_promo_b',
  $q$SELECT public.pgtap_mark_stacked_order_paid('auto-stack-1')$q$
);
DO $wait$
DECLARE
  worker integer := current_setting('openlup_test.auto_promo_b_pid')::integer;
  deadline timestamptz := clock_timestamp() + interval '3 seconds';
BEGIN
  WHILE cardinality(pg_catalog.pg_blocking_pids(worker)) = 0 AND clock_timestamp() < deadline LOOP
    PERFORM pg_sleep(0.01);
  END LOOP;
END $wait$;
SELECT is(
  extensions.dblink_is_busy('auto_promo_b'),
  1,
  'stacked transition waits on promotions lock before acquiring promotion_codes'
);
SELECT ok(
  cardinality(pg_catalog.pg_blocking_pids(current_setting('openlup_test.auto_promo_b_pid')::integer)) > 0,
  'pg_blocking_pids observes stacked paid transition blocked behind promotions lock'
);
SAVEPOINT stacked_nowait_code;
SELECT lives_ok(
  $$SELECT 1 FROM public.promotion_codes WHERE id = 'c1430000-0000-4000-8000-000000000002' FOR UPDATE NOWAIT$$,
  'waiting stacked paid transition holds no promotion_codes lock while blocked on promotions'
);
ROLLBACK TO SAVEPOINT stacked_nowait_code;
SELECT is(
  (SELECT outcome FROM extensions.dblink(
    'auto_promo_a',
    $q$SELECT public.pgtap_try_stacked_promo_order(
      'auto-stack-2', 'c1410000-0000-4000-8000-000000000002',
      'c1420000-0000-4000-8000-000000000007', 'STACK20',
      'c1420000-0000-4000-8000-000000000008', 'c1430000-0000-4000-8000-000000000002'
    )$q$
  ) AS r(outcome text)),
  'ok:false',
  'concurrent stacked insert holding promotions acquires promotion_codes cleanly without AB-BA deadlock'
);
SELECT extensions.dblink_exec('auto_promo_a', 'COMMIT;');
SELECT is(
  (SELECT outcome FROM extensions.dblink_get_result('auto_promo_b') AS r(outcome text)),
  'ok',
  'stacked paid transition resumes and commits without deadlock error'
);
SELECT count(*) FROM extensions.dblink_get_result('auto_promo_b') AS drained(outcome text);
SELECT is(
  (SELECT (SELECT status FROM public.commerce_promotion_claims
            WHERE order_id = (SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-stack-1'))
       || ':'
       || (SELECT status FROM public.promotion_code_claims
            WHERE order_id = (SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-stack-1'))
       || '/'
       || (SELECT status FROM public.commerce_promotion_claims
            WHERE order_id = (SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-stack-2'))
       || ':'
       || (SELECT status FROM public.promotion_code_claims
            WHERE order_id = (SELECT order_id FROM public.commerce_order_items WHERE product_snapshot->>'sku' = 'auto-stack-2'))),
  'redeemed:redeemed/reserved:reserved',
  'stacked paid order transitions both claims to redeemed while concurrent order holds both reserved'
);

-- Cleanup committed dblink fixtures BEFORE any outer-transaction DML/DDL
SELECT extensions.dblink_exec('auto_promo_a', $cleanup$
  DELETE FROM public.commerce_settings
   WHERE key IN ('settlement_currency', 'settlement_region', 'min_product_payable_minor');
  INSERT INTO public.commerce_settings SELECT * FROM pgtap_auto_settlement_before;
  DROP TABLE pgtap_auto_settlement_before;
  DROP FUNCTION public.pgtap_try_auto_promo_order(text, uuid, uuid, numeric, boolean);
  DROP FUNCTION public.pgtap_try_stacked_promo_order(text, uuid, uuid, text, uuid, uuid);
  DROP FUNCTION public.pgtap_mark_stacked_order_paid(text);

  DELETE FROM public.promotion_redemptions
   WHERE promotion_id IN (
     'c1420000-0000-4000-8000-000000000001',
     'c1420000-0000-4000-8000-000000000002',
     'c1420000-0000-4000-8000-000000000003',
     'c1420000-0000-4000-8000-000000000004',
     'c1420000-0000-4000-8000-000000000005',
     'c1420000-0000-4000-8000-000000000007',
     'c1420000-0000-4000-8000-000000000008'
   );
  DELETE FROM public.commerce_promotion_claims
   WHERE family_promotion_id IN (
     'c1420000-0000-4000-8000-000000000001',
     'c1420000-0000-4000-8000-000000000002',
     'c1420000-0000-4000-8000-000000000003',
     'c1420000-0000-4000-8000-000000000004',
     'c1420000-0000-4000-8000-000000000007'
   );
  DELETE FROM public.promotion_code_claims
   WHERE promotion_code_id IN (
     'c1430000-0000-4000-8000-000000000001',
     'c1430000-0000-4000-8000-000000000002'
   );
  DELETE FROM public.commerce_payment_intents
   WHERE id = 'c1480000-0000-4000-8000-000000000001';
  DELETE FROM public.commerce_payments
   WHERE id = 'c1470000-0000-4000-8000-000000000001';
  DELETE FROM public.outbox_events
   WHERE aggregate_id IN (
     SELECT o.id FROM public.commerce_orders o
     JOIN public.commerce_order_items i ON i.order_id = o.id
     WHERE i.product_snapshot->>'productSlug' = 'auto-promo-race'
   );
  DELETE FROM public.commerce_order_items
   WHERE product_snapshot->>'productSlug' = 'auto-promo-race';
  DELETE FROM public.commerce_idempotency_keys
   WHERE scope IN ('commerce.order_draft.create', 'commerce.checkout.abandon_cancel')
     AND (
       idempotency_key LIKE 'auto-%'
       OR idempotency_key LIKE 'promotion-unstarted:auto-%'
     );
  DELETE FROM public.commerce_orders o
   WHERE NOT EXISTS (SELECT 1 FROM public.commerce_order_items i WHERE i.order_id = o.id)
     AND o.client_id IN (
       'c1410000-0000-4000-8000-000000000001',
       'c1410000-0000-4000-8000-000000000002',
       'c1410000-0000-4000-8000-000000000003',
       'c1410000-0000-4000-8000-000000000004',
       'c1410000-0000-4000-8000-000000000005'
     );
  DELETE FROM public.promotion_code_bindings
   WHERE promotion_code_id IN (
     'c1430000-0000-4000-8000-000000000001',
     'c1430000-0000-4000-8000-000000000002'
   );
  DELETE FROM public.promotion_codes
   WHERE id IN (
     'c1430000-0000-4000-8000-000000000001',
     'c1430000-0000-4000-8000-000000000002'
   );
  DELETE FROM public.promotions
   WHERE id IN (
     'c1420000-0000-4000-8000-000000000005',
     'c1420000-0000-4000-8000-000000000001',
     'c1420000-0000-4000-8000-000000000002',
     'c1420000-0000-4000-8000-000000000003',
     'c1420000-0000-4000-8000-000000000004',
     'c1420000-0000-4000-8000-000000000006',
     'c1420000-0000-4000-8000-000000000007',
     'c1420000-0000-4000-8000-000000000008'
   );
  DELETE FROM public.clients
   WHERE id IN (
     'c1410000-0000-4000-8000-000000000001',
     'c1410000-0000-4000-8000-000000000002',
     'c1410000-0000-4000-8000-000000000003',
     'c1410000-0000-4000-8000-000000000004',
     'c1410000-0000-4000-8000-000000000005'
   );
$cleanup$);
SELECT extensions.dblink_disconnect('auto_promo_a');
SELECT extensions.dblink_disconnect('auto_promo_b');

-- 7. Code-based promo control remains separate on promotion_code_claims (outer rolled-back tx)
INSERT INTO public.clients (id, email)
VALUES ('c1410000-0000-4000-8000-000000000010', 'control-outer@example.invalid');
INSERT INTO public.promotions (
  id, code, name, trigger_type, discount_type, discount_value,
  applies_to_kind, stacking_rule, status, promotion_engine_version,
  benefit_lane, benefit_kind, benefit_value_bps
) VALUES
  ('c1420000-0000-4000-8000-000000000010', 'V2:C142:CTRL-OUTER', 'Code Control Outer',
   'coupon_code', 'percentage', 20, 'order_total', 'exclusive', 'draft',
   'promotion-engine.v2', 'product', 'target_percentage', 2000),
  ('c1420000-0000-4000-8000-000000000011', NULL, 'Auto RLS Outer',
   'automatic', 'percentage', 20, 'order_total', 'exclusive', 'active',
   'promotion-engine.v2', 'product', 'target_percentage', 2000);
INSERT INTO public.promotion_codes (
  id, code, name, scopes, valid_from, valid_to, status, revision, redemption_limit_global
) VALUES (
  'c1430000-0000-4000-8000-000000000010', 'CTRLOUTER', 'Control Outer',
  ARRAY['one_time'], now() - interval '1 hour', now() + interval '1 day', 'active', 1, 1
);
INSERT INTO public.promotion_code_bindings (promotion_code_id, promotion_id, lane)
VALUES ('c1430000-0000-4000-8000-000000000010', 'c1420000-0000-4000-8000-000000000010', 'product');
INSERT INTO public.commerce_orders (
  id, client_id, order_number, status, currency, subtotal_cents, discount_cents,
  shipping_cents, shipping_discount_cents, tax_cents, total_cents, metadata
) VALUES
  ('c1450000-0000-4000-8000-000000000001',
   'c1410000-0000-4000-8000-000000000010',
   'AUTO-CTRL-CODE-1', 'draft', 'XTS', 10000, 2000, 0, 0, 593, 8000,
   jsonb_build_object(
     'quoteSnapshot', jsonb_build_object(
       'quote', jsonb_build_object(
         'discounts', jsonb_build_array(jsonb_build_object(
           'promotionId', 'c1420000-0000-4000-8000-000000000010',
           'code', 'CTRLOUTER',
           'label', 'Control Outer',
           'appliesTo', 'order_total',
           'amountOffMinor', 2000,
           'reasonCode', 'promotion_code_v2',
           'promotionEngineVersion', 'promotion-engine.v2',
           'promotionCodeRevision', 1,
           'promotionDefinitionFingerprint', private.commerce_promotion_definition_fingerprint(
             'c1430000-0000-4000-8000-000000000010', 'c1420000-0000-4000-8000-000000000010'
           )
         ))
       )
     )
   )),
  ('c1450000-0000-4000-8000-000000000002',
   'c1410000-0000-4000-8000-000000000010',
   'AUTO-RLS-ROW-1', 'draft', 'XTS', 10000, 2000, 0, 0, 593, 8000,
   jsonb_build_object(
     'quoteSnapshot', jsonb_build_object(
       'quote', jsonb_build_object(
         'discounts', jsonb_build_array(jsonb_build_object(
           'promotionId', 'c1420000-0000-4000-8000-000000000011',
           'label', 'Auto RLS Outer',
           'appliesTo', 'order_total',
           'amountOffMinor', 2000,
           'reasonCode', 'auto:promo'
         ))
       )
     )
   ));
SELECT is(
  (SELECT (SELECT count(*)::integer FROM public.promotion_code_claims
            WHERE order_id = 'c1450000-0000-4000-8000-000000000001')
       || ':'
       || (SELECT count(*)::integer FROM public.commerce_promotion_claims
            WHERE order_id = 'c1450000-0000-4000-8000-000000000001')),
  '1:0',
  'promotion_code_v2 control writes promotion_code_claims only and zero commerce_promotion_claims'
);

-- 8. Security, ACLs, client_absorption_policy, and human-admin RLS checks
SELECT is(
  (SELECT disposition FROM public.client_absorption_policy WHERE table_name = 'commerce_promotion_claims'),
  'block',
  'commerce_promotion_claims is explicitly blocked in client_absorption_policy'
);
SELECT ok(
  NOT has_table_privilege('anon', 'public.commerce_promotion_claims', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.commerce_promotion_claims', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.commerce_promotion_claims', 'INSERT')
  AND has_table_privilege('service_role', 'public.commerce_promotion_claims', 'SELECT')
  AND NOT has_table_privilege('service_role', 'public.commerce_promotion_claims', 'INSERT'),
  'commerce_promotion_claims grants SELECT only to service_role and nothing to anon/authenticated'
);
SELECT ok(
  has_function_privilege('service_role', 'public.commerce_promotion_redemption_counts(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.commerce_promotion_redemption_counts(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.commerce_promotion_redemption_counts(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.commerce_sweep_stale_promotion_claims(timestamptz,integer,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'private.commerce_automatic_promotion_claim_checked(uuid,uuid,integer,timestamptz)', 'EXECUTE'),
  'automatic claim functions restrict EXECUTE to service_role'
);

INSERT INTO auth.users (id, email) VALUES
  ('c1460000-0000-4000-8000-000000000001', 'auto-human-admin@example.invalid'),
  ('c1460000-0000-4000-8000-000000000002', 'auto-machine-admin@example.invalid');
INSERT INTO public.admin_users (id, email, role, is_machine_actor, membership_state) VALUES
  ('c1460000-0000-4000-8000-000000000001', 'auto-human-admin@example.invalid', 'admin', false, 'active'),
  ('c1460000-0000-4000-8000-000000000002', 'auto-machine-admin@example.invalid', 'admin', true, 'active');
GRANT SELECT ON TABLE public.commerce_promotion_claims TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1460000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT ok(
  (SELECT count(*)::integer FROM public.commerce_promotion_claims
    WHERE order_id = 'c1450000-0000-4000-8000-000000000002') = 1,
  'human admin RLS passes admin_all_commerce_promotion_claims'
);
SELECT set_config('request.jwt.claims', '{"sub":"c1460000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT is(
  (SELECT count(*)::integer FROM public.commerce_promotion_claims),
  0,
  'machine actor sees zero commerce_promotion_claims rows under admin_all_commerce_promotion_claims'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
