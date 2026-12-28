-- pgTAP: Managed SQL Wave 2A
--   1. Renewal cycle-order invoiceBuyerSnapshot freezing against later profile/address mutations.
--   2. Return-request duplicate line rejection, cumulative non-rejected cap, and FOR UPDATE locks.
--   3. customer_orderer_profiles verification coercion for anon/authenticated writes.
--   4. outbox_events active/terminal retention indexes and job_lease_lost evidence preservation.

BEGIN;

INSERT INTO public.commerce_settings (key, value_text, value_minor) VALUES
  ('settlement_currency', 'XTS', NULL),
  ('settlement_region', 'ZZ', NULL),
  ('min_product_payable_minor', NULL, 1)
ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text, value_minor = EXCLUDED.value_minor;

UPDATE public.subscription_delivery_alignment_control SET mode = 'off' WHERE singleton;

INSERT INTO public.variant_formats (code, display_name) VALUES ('can', 'Synthetic can') ON CONFLICT (code) DO NOTHING;
INSERT INTO public.variant_unit_forms (code, display_name) VALUES ('can', 'Synthetic can') ON CONFLICT (code) DO NOTHING;
WITH fixture_provider AS (
  INSERT INTO public.providers (kind, capability, display_name, status, enabled_for_region)
  VALUES ('omni' || 'pack', 'fulfillment', 'Synthetic fulfillment', 'active', ARRAY['ZZ'])
  ON CONFLICT (kind) DO UPDATE SET enabled_for_region = EXCLUDED.enabled_for_region
  RETURNING kind
)
INSERT INTO public.inventory_locations (code, display_name, kind, status, region, fulfillable, provider_kind)
SELECT 'omni' || 'pack-stock-master', 'Synthetic provider stock', 'third_party_logistics', 'active', 'ZZ', true, kind
  FROM fixture_provider
ON CONFLICT (code) DO NOTHING;

SELECT no_plan();

-- ===========================================================================
-- 1. Renewal cycle-order invoiceBuyerSnapshot freezing
-- ===========================================================================
INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('f2a00000-0000-4000-8000-000000000001', 'wave2a-cycle-product', 'Wave 2A Cycle Product', 'active');

INSERT INTO public.catalog_skus (
  id, product_id, sku, title, pet_type, status, net_weight_g, format_code,
  unit_form_code, kcal_per_unit, feeding_grams_per_unit, sellable_standalone,
  sellable_in_subscription, min_order_qty
) VALUES (
  'f2a00000-0000-4000-8000-000000000002', 'f2a00000-0000-4000-8000-000000000001',
  'WAVE2A-CYCLE-SKU', 'Wave 2A Cycle SKU', 'other', 'active', 400, 'can',
  'can', 400, 400, true, true, 1
);

SELECT public.fulfillment_provider_upsert_stock_current(
  'wave2a-cycle-stock-1',
  (SELECT kind FROM public.providers WHERE capability = 'fulfillment' AND display_name = 'Synthetic fulfillment'),
  'WAVE2A-CYCLE-SKU',
  20, 20, 0,
  now(),
  now() + interval '6 hours',
  'wave2a-cycle-stock-run',
  '{"source":"managed_billing_returns_outbox_hardening_test"}'::jsonb
);

-- Client A: has explicit orderer profile + billing address + shipping address.
INSERT INTO public.clients (id, email, first_name, last_name)
VALUES ('f2a10000-0000-4000-8000-000000000001', 'wave2a-b2b@example.invalid', 'Ada', 'Buyer');

INSERT INTO public.addresses (
  id, client_id, kind, label, recipient_name, company_name, tax_id,
  line1, city, postal_code, country, is_default, source
) VALUES
  (
    'f2a11000-0000-4000-8000-000000000001', 'f2a10000-0000-4000-8000-000000000001',
    'shipping', 'Shipping', 'Shipping Person', NULL, NULL,
    'Example Street 2', 'Example City', '12345', 'ZZ', true, 'checkout'
  ),
  (
    'f2a11000-0000-4000-8000-000000000002', 'f2a10000-0000-4000-8000-000000000001',
    'billing', 'Billing', 'Billing Contact', 'Original Billing Co', '1234563218',
    'Example Street 1', 'Example City', '12345', 'ZZ', true, 'customer_account'
  );

INSERT INTO public.customer_orderer_profiles (
  id, client_id, label, full_name, email, company_name, tax_id, is_default, source
) VALUES (
  'f2a12000-0000-4000-8000-000000000001', 'f2a10000-0000-4000-8000-000000000001',
  'Primary Billing', 'Original Orderer', 'original-orderer@example.invalid',
  'Original Orderer Corp', '1234563218', true, 'customer_account'
);

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, region_code, status, next_cycle_at,
  template_version, payment_method_kind, payment_method_ref, shipping_address_id, billing_address_id
) VALUES (
  'f2a20000-0000-4000-8000-000000000001', 'f2a10000-0000-4000-8000-000000000001',
  28, 'XTS', 'ZZ', 'active', '2029-06-01T10:00:00Z',
  1, 'card', 'pm_wave2a_1', 'f2a11000-0000-4000-8000-000000000001', 'f2a11000-0000-4000-8000-000000000001'
);

INSERT INTO public.subscription_lines (id, subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES ('f2a21000-0000-4000-8000-000000000001', 'f2a20000-0000-4000-8000-000000000001', 'f2a00000-0000-4000-8000-000000000002', 1, 0, false, 1);

-- Client B: shipping-only fallback at cycle order creation time.
INSERT INTO public.clients (id, email, first_name, last_name)
VALUES ('f2a10000-0000-4000-8000-000000000002', 'wave2a-fallback@example.invalid', 'Sam', 'Fallback');

INSERT INTO public.addresses (
  id, client_id, kind, label, recipient_name,
  line1, city, postal_code, country, is_default, source
) VALUES (
  'f2a11000-0000-4000-8000-000000000003', 'f2a10000-0000-4000-8000-000000000002',
  'shipping', 'Shipping Only', 'Original Shipping Recipient',
  'Example Street 3', 'Example City', '12345', 'ZZ', true, 'checkout'
);

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, region_code, status, next_cycle_at,
  template_version, payment_method_kind, payment_method_ref, shipping_address_id
) VALUES (
  'f2a20000-0000-4000-8000-000000000002', 'f2a10000-0000-4000-8000-000000000002',
  28, 'XTS', 'ZZ', 'active', '2029-06-01T10:00:00Z',
  1, 'card', 'pm_wave2a_2', 'f2a11000-0000-4000-8000-000000000003'
);

INSERT INTO public.subscription_lines (id, subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES ('f2a21000-0000-4000-8000-000000000002', 'f2a20000-0000-4000-8000-000000000002', 'f2a00000-0000-4000-8000-000000000002', 1, 0, false, 1);

CREATE TEMP TABLE _w2a_order_snap AS
SELECT '{
  "contractVersion":"commerce.v0",
  "source":"subscription.own_engine.v0",
  "status":"pending_payment",
  "paymentStatus":"pending",
  "currency":"XTS",
  "taxIncluded":true,
  "lines":[{
    "sku":"WAVE2A-CYCLE-SKU",
    "productSlug":"wave2a-cycle-product",
    "quantity":1,
    "unitPriceGross":{"amountMinor":1080,"currency":"XTS"},
    "lineSubtotalGross":{"amountMinor":1080,"currency":"XTS"},
    "tax":{
      "vatRateBps":800,
      "netAmount":{"amountMinor":1000,"currency":"XTS"},
      "vatAmount":{"amountMinor":80,"currency":"XTS"},
      "grossAmount":{"amountMinor":1080,"currency":"XTS"}
    }
  }],
  "totals":{
    "subtotalGross":{"amountMinor":1080,"currency":"XTS"},
    "discountTotalGross":{"amountMinor":0,"currency":"XTS"},
    "netTotal":{"amountMinor":1000,"currency":"XTS"},
    "taxTotal":{"amountMinor":80,"currency":"XTS"},
    "totalGross":{"amountMinor":1080,"currency":"XTS"}
  }
}'::jsonb AS snap;
GRANT SELECT ON TABLE _w2a_order_snap TO service_role;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _w2a_cycle_a AS
SELECT public.subscription_create_cycle_order_with_outbox(
  'wave2a-cycle-order-a-1',
  'f2a20000-0000-4000-8000-000000000001',
  1,
  '2029-06-01T10:00:00Z'::timestamptz,
  public.subscription_current_template_snapshot('f2a20000-0000-4000-8000-000000000001'),
  '{"source":"wave2a_test"}'::jsonb,
  (SELECT snap FROM _w2a_order_snap)
) AS r;

CREATE TEMP TABLE _w2a_cycle_b AS
SELECT public.subscription_create_cycle_order_with_outbox(
  'wave2a-cycle-order-b-1',
  'f2a20000-0000-4000-8000-000000000002',
  1,
  '2029-06-01T10:00:00Z'::timestamptz,
  public.subscription_current_template_snapshot('f2a20000-0000-4000-8000-000000000002'),
  '{"source":"wave2a_test"}'::jsonb,
  (SELECT snap FROM _w2a_order_snap)
) AS r;
RESET ROLE;

-- Verify frozen invoiceBuyerSnapshot on Cycle A and Cycle B orders.
SELECT is(
  (SELECT metadata #>> '{invoiceBuyerSnapshot,companyName}'
     FROM public.commerce_orders
    WHERE id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a)),
  'Original Orderer Corp',
  'cycle order freezes orderer profile companyName in invoiceBuyerSnapshot'
);
SELECT is(
  (SELECT metadata #>> '{invoiceBuyerSnapshot,address,line1}'
     FROM public.commerce_orders
    WHERE id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a)),
  'Example Street 1',
  'cycle order freezes billing address line1 in invoiceBuyerSnapshot'
);
SELECT is(
  (SELECT metadata #>> '{invoiceBuyerSnapshot,source}'
     FROM public.commerce_orders
    WHERE id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)),
  'legacy_shipping_address_fallback',
  'cycle order without orderer/billing falls back to shipping address snapshot'
);
SELECT is(
  (SELECT metadata #>> '{invoiceBuyerSnapshot,address,line1}'
     FROM public.commerce_orders
    WHERE id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)),
  'Example Street 3',
  'cycle order fallback freezes shipping address line1'
);

-- Mutate orderer profile & addresses AFTER cycle order creation, and add B2B profile to Client B.
UPDATE public.customer_orderer_profiles
   SET full_name = 'Mutated Orderer',
       email = 'mutated-orderer@example.invalid',
       company_name = 'Mutated Corp',
       tax_id = '9876543210',
       updated_at = now()
 WHERE id = 'f2a12000-0000-4000-8000-000000000001';

UPDATE public.addresses
   SET line1 = 'Mutated Billing Street 99',
       company_name = 'Mutated Billing Co',
       tax_id = '9876543210'
 WHERE id = 'f2a11000-0000-4000-8000-000000000002';

UPDATE public.addresses
   SET line1 = 'Mutated Shipping Street 99',
       recipient_name = 'Mutated Recipient'
 WHERE id = 'f2a11000-0000-4000-8000-000000000003';

INSERT INTO public.customer_orderer_profiles (
  id, client_id, label, full_name, email, company_name, tax_id, is_default, source
) VALUES (
  'f2a12000-0000-4000-8000-000000000002', 'f2a10000-0000-4000-8000-000000000002',
  'Later B2B Profile', 'Later Buyer', 'later-b2b@example.invalid',
  'Later Added Corp', '1234563218', true, 'customer_account'
);

-- Idempotent replay still succeeds after mutations without rewriting invoiceBuyerSnapshot.
SET LOCAL ROLE service_role;
SELECT is(
  public.subscription_create_cycle_order_with_outbox(
    'wave2a-cycle-order-a-1',
    'f2a20000-0000-4000-8000-000000000001',
    1,
    '2029-06-01T10:00:00Z'::timestamptz,
    public.subscription_current_template_snapshot('f2a20000-0000-4000-8000-000000000001'),
    '{"source":"wave2a_test"}'::jsonb,
    (SELECT snap FROM _w2a_order_snap)
  ) #>> '{subscriptionCycleOrder,replayed}',
  'true',
  'cycle order replays cleanly after profile/address mutation'
);
RESET ROLE;

-- Issue invoices via handoff (Order A) and paid_order (Order B) to verify frozen facts win.
UPDATE public.commerce_orders
   SET status = 'paid'
 WHERE id IN (
   (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a),
   (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)
 );

INSERT INTO public.commerce_payment_intents (
  id, target_kind, order_id, subscription_id, subscription_cycle_id,
  payment_id, status, amount_cents, currency, provider_payment_id, updated_at
)
SELECT
  gen_random_uuid(),
  'subscription_cycle',
  o.id,
  o.subscription_id,
  o.subscription_cycle_id,
  p.id,
  'succeeded',
  o.total_cents,
  o.currency,
  'pi_wave2a_' || o.id::text,
  now()
FROM public.commerce_orders o
JOIN public.commerce_payments p ON p.order_id = o.id
WHERE o.id IN (
  (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a),
  (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)
);

INSERT INTO public.commerce_fulfillment_orders (
  id, order_id, client_id, shipping_address_id, create_idempotency_key,
  status, shipping_address_snapshot, handed_over_at
) VALUES (
  'f2a30000-0000-4000-8000-000000000001',
  (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a),
  'f2a10000-0000-4000-8000-000000000001',
  'f2a11000-0000-4000-8000-000000000001',
  'wave2a-fo-a',
  'handed_over',
  '{"line1":"Example Street 2"}'::jsonb,
  now()
);

SET LOCAL ROLE service_role;
SELECT public.accounting_invoice_issue_request_from_handoff(
  'wave2a-inv-handoff-a',
  'f2a30000-0000-4000-8000-000000000001',
  'billing_test'
);
SELECT public.accounting_invoice_issue_request_from_paid_order(
  'wave2a-inv-paid-b',
  (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b),
  'billing_test'
);
RESET ROLE;

SELECT is(
  (SELECT buyer_snapshot->>'companyName'
     FROM public.accounting_invoices
    WHERE order_id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a)),
  'Original Orderer Corp',
  'handoff invoice uses frozen companyName instead of later mutated profile'
);
SELECT is(
  (SELECT buyer_snapshot->>'taxId'
     FROM public.accounting_invoices
    WHERE order_id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a)),
  '1234563218',
  'handoff invoice uses frozen taxId instead of later mutated profile'
);
SELECT is(
  (SELECT buyer_snapshot #>> '{address,line1}'
     FROM public.accounting_invoices
    WHERE order_id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_a)),
  'Example Street 1',
  'handoff invoice uses frozen billing address instead of later mutated address'
);
SELECT is(
  (SELECT document_kind
     FROM public.accounting_invoices
    WHERE order_id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)),
  'b2c_named',
  'paid-order invoice preserves B2C fallback and ignores later added B2B profile'
);
SELECT is(
  (SELECT buyer_snapshot #>> '{address,line1}'
     FROM public.accounting_invoices
    WHERE order_id = (SELECT replace(r #>> '{subscriptionCycleOrder,orderId}', 'order_', '')::uuid FROM _w2a_cycle_b)),
  'Example Street 3',
  'paid-order invoice uses frozen shipping fallback instead of mutated address'
);

SELECT ok(
  has_function_privilege('service_role', 'public.subscription_create_cycle_order_with_outbox(text,uuid,integer,timestamptz,jsonb,jsonb,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.subscription_create_cycle_order_with_outbox(text,uuid,integer,timestamptz,jsonb,jsonb,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.subscription_create_cycle_order_with_outbox(text,uuid,integer,timestamptz,jsonb,jsonb,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.subscription_create_cycle_order_with_outbox(text,uuid,integer,timestamptz,jsonb,jsonb,jsonb)', 'EXECUTE'),
  'subscription_create_cycle_order_with_outbox remains service_role-only'
);

-- ===========================================================================
-- 2. Return-request duplicate line rejection, cumulative cap, FOR UPDATE
-- ===========================================================================
INSERT INTO auth.users (id, email)
VALUES ('f2b00000-0000-4000-8000-000000000001', 'wave2a-return@example.invalid');

INSERT INTO public.clients (id, email, auth_user_id)
VALUES ('f2b10000-0000-4000-8000-000000000001', 'wave2a-return@example.invalid', 'f2b00000-0000-4000-8000-000000000001');

INSERT INTO public.commerce_orders (id, client_id, status, currency, subtotal_cents, total_cents, metadata)
VALUES ('f2b20000-0000-4000-8000-000000000001', 'f2b10000-0000-4000-8000-000000000001', 'paid', 'XTS', 3240, 3240, '{}'::jsonb);

INSERT INTO public.commerce_order_items (
  id, order_id, quantity, unit_price_cents, total_cents,
  discount_allocated_cents, effective_total_cents, effective_net_cents,
  product_snapshot, variant_snapshot
) VALUES (
  'f2b30000-0000-4000-8000-000000000001', 'f2b20000-0000-4000-8000-000000000001',
  3, 1080, 3240, 0, 3240, 3000, '{"sku":"WAVE2A-RET-1"}'::jsonb, '{}'::jsonb
);

SET LOCAL ROLE service_role;

-- Duplicate orderItemId (case-insensitive UUID match) is rejected before insert.
SELECT throws_ok(
  $$SELECT public.commerce_return_request_create(
    'w2a-ret-dup-1',
    'f2b20000-0000-4000-8000-000000000001',
    '[
      {"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":1},
      {"orderItemId":"F2B30000-0000-4000-8000-000000000001","quantity":1}
    ]'::jsonb,
    'damaged', NULL, 'f2b00000-0000-4000-8000-000000000001'
  )$$,
  '22023',
  'commerce_return_request_duplicate_line',
  'duplicate orderItemId entries in p_lines are rejected'
);

-- First return request for qty 2 succeeds.
CREATE TEMP TABLE _w2a_ret_1 AS
SELECT public.commerce_return_request_create(
  'w2a-ret-1',
  'f2b20000-0000-4000-8000-000000000001',
  '[{"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":2}]'::jsonb,
  'damaged', NULL, 'f2b00000-0000-4000-8000-000000000001'
) AS r;
SELECT is((SELECT r->>'status' FROM _w2a_ret_1), 'requested', 'first partial return request succeeds');

-- Second request for qty 2 (cumulative 2 + 2 = 4 > 3) is rejected.
SELECT throws_ok(
  $$SELECT public.commerce_return_request_create(
    'w2a-ret-over-cap',
    'f2b20000-0000-4000-8000-000000000001',
    '[{"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":2}]'::jsonb,
    'damaged', NULL, 'f2b00000-0000-4000-8000-000000000001'
  )$$,
  '22023',
  'commerce_return_request_quantity_exceeds_ordered',
  'cumulative quantity across non-rejected requests cannot exceed ordered quantity'
);

-- Second request for remaining qty 1 (2 + 1 = 3 <= 3) succeeds and replays cleanly.
CREATE TEMP TABLE _w2a_ret_2 AS
SELECT public.commerce_return_request_create(
  'w2a-ret-2',
  'f2b20000-0000-4000-8000-000000000001',
  '[{"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":1}]'::jsonb,
  'changed_mind', NULL, 'f2b00000-0000-4000-8000-000000000001'
) AS r;
SELECT is((SELECT r->>'status' FROM _w2a_ret_2), 'requested', 'second return within remaining cap succeeds');
SELECT is(
  public.commerce_return_request_create(
    'w2a-ret-2',
    'f2b20000-0000-4000-8000-000000000001',
    '[{"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":1}]'::jsonb,
    'changed_mind', NULL, 'f2b00000-0000-4000-8000-000000000001'
  ) ->> 'replayed',
  'true',
  'replay at full cumulative cap still replays idempotently'
);

-- Rejecting second request frees up 1 unit for a subsequent request.
SELECT is(
  public.commerce_return_reject(
    'w2a-rej-2',
    (SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_2),
    'f2b90000-0000-4000-8000-000000000001',
    'rejected for cap test'
  ) ->> 'status',
  'rejected',
  'rejecting second request transitions to rejected'
);

CREATE TEMP TABLE _w2a_ret_3 AS
SELECT public.commerce_return_request_create(
  'w2a-ret-3',
  'f2b20000-0000-4000-8000-000000000001',
  '[{"orderItemId":"f2b30000-0000-4000-8000-000000000001","quantity":1}]'::jsonb,
  'other', NULL, 'f2b00000-0000-4000-8000-000000000001'
) AS r;
SELECT is((SELECT r->>'status' FROM _w2a_ret_3), 'requested', 'rejected request quantity is excluded from cumulative cap');
SAVEPOINT uneven;
RESET ROLE;
CREATE FUNCTION pg_temp.seed_odd_return(discount integer, shipping integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  target uuid := gen_random_uuid();
  item uuid := gen_random_uuid();
  actor uuid := 'f2b90000-0000-4000-8000-000000000001';
  first_id uuid := gen_random_uuid();
  second_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.commerce_orders(id,client_id,status,currency,subtotal_cents,discount_cents,shipping_cents,total_cents)
    VALUES(target,'f2b10000-0000-4000-8000-000000000001','paid','XTS',202,discount,shipping,202-discount+shipping);
  INSERT INTO public.commerce_order_items(id,order_id,quantity,unit_price_cents,total_cents,discount_allocated_cents,
    effective_total_cents,effective_net_cents,product_snapshot,variant_snapshot)
    VALUES(item,target,2,101,202,1,201,186,'{"sku":"ODD"}','{}');
  INSERT INTO public.commerce_return_requests(id,order_id,status,reason_code,requested_by,idempotency_key)
    SELECT id,target,'requested','damaged','f2b00000-0000-4000-8000-000000000001',id::text FROM unnest(ARRAY[first_id,second_id]) id;
  INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,sku,quantity,restock_disposition)
    SELECT id,item,'ODD',1,'restock' FROM unnest(ARRAY[first_id,second_id]) id;
  PERFORM set_config('test.first_return',first_id::text,true);
  PERFORM set_config('test.second_return',second_id::text,true);
  PERFORM set_config('test.odd_item',item::text,true);
END;
$$;
-- A legacy order may have less money available than its item totals.
-- The two units carry 100 and 101 respectively after rounding.
SAVEPOINT approval_budget;
SELECT pg_temp.seed_odd_return(2,0);
SAVEPOINT first_mode;
UPDATE public.commerce_return_requests SET refund_amount_cents=17 WHERE id=current_setting('test.first_return')::uuid;
SELECT public.commerce_return_approve('full-first',current_setting('test.first_return')::uuid,NULL,'full',NULL,NULL);
SELECT is((SELECT ARRAY[refund_amount_cents::bigint,approved_share_cents] FROM public.commerce_return_requests
  WHERE id=current_setting('test.first_return')::uuid),ARRAY[17,100]::bigint[],'full reserves its share without replacing a historical amount');
SELECT is(public.commerce_return_approve('full-first',current_setting('test.first_return')::uuid,NULL,'full',NULL,NULL)->>'replayed',
  'true','full replays without reserving twice');
SELECT throws_ok($$SELECT public.commerce_return_approve('full-second',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  '22023','commerce_return_amount_exceeded','two full decisions cannot exceed order total by one cent');
SELECT throws_ok($$SELECT public.commerce_return_approve('part-second',current_setting('test.second_return')::uuid,NULL,'partial',101,NULL)$$,
  '22023','commerce_return_amount_exceeded','partial after full must respect the same cap');
SELECT is((SELECT count(*) FROM public.commerce_return_operations WHERE return_request_id=current_setting('test.second_return')::uuid),
  0::bigint,'refused decisions record no operation');
SELECT lives_ok($$SELECT public.commerce_return_approve('part-second',current_setting('test.second_return')::uuid,NULL,'partial',100,NULL)$$,
  'partial can use exactly the residual');
ROLLBACK TO SAVEPOINT first_mode;
SELECT public.commerce_return_approve('part-first',current_setting('test.first_return')::uuid,NULL,'partial',100,NULL);
SELECT throws_ok($$SELECT public.commerce_return_approve('full-second',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  '22023','commerce_return_amount_exceeded','full after partial cannot be clipped to the remaining balance');
ROLLBACK TO SAVEPOINT approval_budget;
SELECT pg_temp.seed_odd_return(1,10);
SAVEPOINT full_exact;
SELECT public.commerce_return_approve('full-first',current_setting('test.first_return')::uuid,NULL,'full',NULL,NULL);
SELECT public.commerce_return_approve('full-second',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL);
SELECT is((SELECT approved_item_shares->>current_setting('test.odd_item') FROM public.commerce_return_requests
  WHERE id=current_setting('test.second_return')::uuid),'101','last full approval receives the rounding cent once');
ROLLBACK TO SAVEPOINT full_exact;
SAVEPOINT consumed_units;
UPDATE public.commerce_return_lines SET quantity=2 WHERE return_request_id=current_setting('test.first_return')::uuid;
UPDATE public.commerce_return_requests SET status='received',refund_mode='none' WHERE id=current_setting('test.first_return')::uuid;
SELECT throws_ok($$SELECT public.commerce_return_approve('none-received',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  '22023','commerce_return_amount_exceeded','received non-refunded units cannot be returned again');
UPDATE public.commerce_return_requests SET status='cancelled' WHERE id=current_setting('test.first_return')::uuid;
SELECT lives_ok($$SELECT public.commerce_return_approve('none-cancelled',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  'cancelled sibling does not consume units');
ROLLBACK TO SAVEPOINT consumed_units;
SAVEPOINT historical_amount;
-- Model a pre-migration approval without an assigned share in this disposable fixture.
ALTER TABLE public.commerce_return_requests DISABLE TRIGGER commerce_check_return_amount;
SELECT public.commerce_return_approve('legacy-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001','partial',102,NULL);
ALTER TABLE public.commerce_return_requests ENABLE TRIGGER commerce_check_return_amount;
SELECT throws_ok($$SELECT public.commerce_return_approve('legacy-full',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  '22023','commerce_return_amount_exceeded','a full decision cannot consume shipping or clip a historically over-allocated item');
SELECT throws_ok($$SELECT public.commerce_return_approve('legacy-other',current_setting('test.second_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001','partial',100,NULL)$$,
  '22023','commerce_return_amount_exceeded','shipping cannot cover historical over-allocation');
SAVEPOINT repair_full;
SELECT public.commerce_return_correct_amount('repair-full',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',102,0,100,'Repair');
SELECT lives_ok($$SELECT public.commerce_return_approve('legacy-full',current_setting('test.second_return')::uuid,NULL,'full',NULL,NULL)$$,
  'full approval is possible once the historic decision is corrected');
ROLLBACK TO SAVEPOINT repair_full;
SELECT lives_ok($$SELECT public.commerce_return_approve('legacy-other',current_setting('test.second_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001','partial',99,NULL)$$,'approve the residual');
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('legacy-rise',current_setting('test.second_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',99,0,100,'Increase')$$,
  '22023','commerce_return_amount_exceeded','correction cannot consume the historical excess');
SELECT is((SELECT count(*) FROM public.commerce_return_amount_corrections
  WHERE return_id=current_setting('test.second_return')::uuid),0::bigint,'no rejected correction row');
SELECT lives_ok($$SELECT public.commerce_return_correct_amount('legacy-decrease',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',102,0,100,'Repair')$$,'correct the old amount');
SELECT lives_ok($$SELECT public.commerce_return_correct_amount('legacy-rise',current_setting('test.second_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',99,0,101,'Increase')$$,'restore original entitlement after repair');
ROLLBACK TO SAVEPOINT historical_amount;
SAVEPOINT duplicate_line;
INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,sku,quantity,restock_disposition)
  VALUES(current_setting('test.first_return')::uuid,current_setting('test.odd_item')::uuid,'ODD',2,'restock');
SELECT throws_ok($$SELECT public.commerce_return_approve('legacy-duplicate',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001','partial',201,NULL)$$,
  '22023','commerce_return_amount_exceeded','legacy duplicate lines cannot spend more units than purchased');
ROLLBACK TO SAVEPOINT duplicate_line;
DO $$
DECLARE
  target uuid := (SELECT order_id FROM public.commerce_order_items WHERE id=current_setting('test.odd_item')::uuid);
  first_id uuid := current_setting('test.first_return')::uuid;
  second_id uuid := current_setting('test.second_return')::uuid;
  actor uuid := 'f2b90000-0000-4000-8000-000000000001';
  payment uuid := gen_random_uuid();
  intent uuid := gen_random_uuid();
  attempt uuid := gen_random_uuid();
BEGIN
  PERFORM public.commerce_return_approve('first-odd',first_id,actor,'partial',100,NULL);
  PERFORM public.commerce_return_approve('second-odd',second_id,actor,'partial',101,NULL);
  PERFORM set_config('test.first_return',first_id::text,true);
  INSERT INTO public.commerce_payments(id,order_id,provider,status,amount_cents,currency)
    VALUES(payment,target,'example-a','succeeded',211,'XTS');
  INSERT INTO public.commerce_payment_intents(id,target_kind,order_id,payment_id,status,amount_cents,currency)
    VALUES(intent,'one_time_order',target,payment,'succeeded',211,'XTS');
  INSERT INTO public.commerce_payment_attempts(id,payment_intent_id,payment_id,provider,idempotency_key,status,amount_cents,currency)
    VALUES(attempt,intent,payment,'example-a',attempt::text,'succeeded',211,'XTS');
  PERFORM set_config('test.intent',intent::text,true);
  PERFORM set_config('test.attempt',attempt::text,true);
END;
$$;
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,101,'Do not consume shipping')$$,
  '22023','commerce_return_amount_exceeded','the extra cent stays with the second returned unit');
SAVEPOINT late_link;
INSERT INTO public.inbound_provider_events(provider,provider_event_id,event_type,provider_payment_id,signature_verified)
  VALUES('example-a','early-refund','payment.refunded','pi_late',true);
UPDATE public.commerce_payment_attempts SET provider_attempt_id='pi_late' WHERE id=current_setting('test.attempt')::uuid;
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,99,'Payment under review')$$,
  '22023','commerce_return_payment_review','verified refund resolves after external reference arrives');
ROLLBACK TO SAVEPOINT late_link;
SAVEPOINT observed;
SELECT public.commerce_payment_control_record_reconciliation('observed-dispute','example-a','pi_1',
  current_setting('test.intent')::uuid,current_setting('test.attempt')::uuid,'succeeded','disputed','observed',now(),'{}');
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,99,'Payment under review')$$,
  '22023','commerce_return_payment_review','a dispute observation alone blocks correction');
ROLLBACK TO SAVEPOINT observed;
SAVEPOINT external_session;
UPDATE public.commerce_payment_attempts SET provider='example-b',provider_session_id='shared-ref'
 WHERE id=current_setting('test.attempt')::uuid;
INSERT INTO public.commerce_payment_reconciliation_runs(provider,provider_payment_id,local_status,provider_status,idempotency_key)
  VALUES('example-a','shared-ref','succeeded','disputed','unrelated-observation');
SELECT lives_ok($$SELECT public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,99,'Adjust')$$,'external references are provider scoped');
INSERT INTO public.commerce_payment_reconciliation_runs(provider,provider_payment_id,local_status,provider_status,idempotency_key)
  VALUES('example-b','shared-ref','succeeded','chargeback','session-observation');
SELECT is(public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,99,'Adjust')->>'replayed','true','replay survives a subsequent chargeback');
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('fresh-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',99,1,100,'Adjust')$$,
  '22023','commerce_return_payment_review','chargeback linked by session blocks a fresh change');
ROLLBACK TO SAVEPOINT external_session;
INSERT INTO public.inbound_provider_events(provider,provider_event_id,event_type,payment_attempt_id,signature_verified)
  VALUES('example-a','odd-dispute','payment.disputed',current_setting('test.attempt')::uuid,true);
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-odd',current_setting('test.first_return')::uuid,
  'f2b90000-0000-4000-8000-000000000001',100,0,99,'Payment under review')$$,
  '22023','commerce_return_payment_review','a verified event linked only by attempt blocks correction');
ROLLBACK TO SAVEPOINT uneven;

SAVEPOINT partial_approval;
SELECT throws_ok($$SELECT public.commerce_return_approve('partial-last',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001','partial',1081,NULL)$$,
  '22023','commerce_return_amount_exceeded','reject one extra cent before the sibling approval');
SELECT public.commerce_return_approve('partial-first',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_1),
  'f2b90000-0000-4000-8000-000000000001','partial',2160,NULL);
SELECT throws_ok($$SELECT public.commerce_return_approve('partial-last',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001','partial',1081,NULL)$$,
  '22023','commerce_return_amount_exceeded','reject one extra cent after the sibling approval');
SELECT public.commerce_return_approve('partial-last',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001','partial',1080,NULL);
RESET ROLE;
SELECT is((SELECT sum(refund_amount_cents) FROM public.commerce_return_requests
  WHERE order_id='f2b20000-0000-4000-8000-000000000001' AND status='approved'),3240::bigint,'exact budget remains available');
SET LOCAL ROLE service_role;
SELECT is((public.commerce_return_correct_amount('correct-amount-1',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001',1080,0,1079,'Adjusted approval')->>'replayed')::boolean,false,'correct once');
SELECT is((public.commerce_return_correct_amount('correct-amount-1',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001',1080,0,1079,'Adjusted approval')->>'replayed')::boolean,true,'replay once');
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-amount-2',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001',1080,0,1078,'Old decision')$$,
  '22023','commerce_return_correction_stale','stale correction refused');
SELECT throws_ok($$SELECT public.commerce_return_correct_amount('correct-amount-2',(SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3),
  'f2b90000-0000-4000-8000-000000000001',1079,1,1081,'Excess')$$,
  '22023','commerce_return_amount_exceeded','cannot correct beyond the paid share');
SELECT is(public.commerce_return_amount_state((SELECT (r->>'returnRequestId')::uuid FROM _w2a_ret_3)),
  '{"revision":1,"amountMinor":1079}'::jsonb,'amount and revision reflect only successful corrections');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.commerce_return_amount_corrections WHERE command_key='correct-amount-1'),1::bigint,'one audit row');
SELECT ok(NOT has_function_privilege('authenticated','public.commerce_return_correct_amount(text,uuid,uuid,bigint,integer,bigint,text)','EXECUTE')
  AND NOT has_function_privilege('anon','public.commerce_return_amount_state(uuid)','EXECUTE'),'no browser correction authority');
ROLLBACK TO SAVEPOINT partial_approval;

RESET ROLE;

-- Concurrent FOR UPDATE locking test via dblink for commerce_return_approve / commerce_return_reject.
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SELECT extensions.dblink_connect(
  'ret_lock_one',
  'host=' || host(inet_server_addr()) || ' port=' || inet_server_port()
    || ' dbname=' || current_database() || ' user=postgres password=postgres'
);
SELECT extensions.dblink_exec(
  'ret_lock_one',
  $setup$
    INSERT INTO auth.users (id, email)
    VALUES ('f2b00000-0000-4000-8000-000000000099', 'wave2a-ret-lock@example.invalid');
    INSERT INTO public.clients (id, email, auth_user_id)
    VALUES ('f2b10000-0000-4000-8000-000000000099', 'wave2a-ret-lock@example.invalid', 'f2b00000-0000-4000-8000-000000000099');
    INSERT INTO public.commerce_orders (id, client_id, status, currency, subtotal_cents, total_cents, metadata)
    VALUES ('f2b50000-0000-4000-8000-000000000099', 'f2b10000-0000-4000-8000-000000000099', 'paid', 'XTS', 1080, 1080, '{}'::jsonb);
    INSERT INTO public.commerce_order_items (
      id, order_id, quantity, unit_price_cents, total_cents,
      discount_allocated_cents, effective_total_cents, effective_net_cents,
      product_snapshot, variant_snapshot
    ) VALUES (
      'f2b30000-0000-4000-8000-000000000099', 'f2b50000-0000-4000-8000-000000000099',
      2, 1080, 2160, 0, 2160, 2000, '{"sku":"WAVE2A-RET-LOCK"}'::jsonb, '{}'::jsonb
    );
    INSERT INTO public.commerce_return_requests (
      id, order_id, status, reason_code, requested_by, idempotency_key
    ) VALUES (
      'f2b40000-0000-4000-8000-000000000099',
      'f2b50000-0000-4000-8000-000000000099',
      'requested', 'damaged', 'f2b00000-0000-4000-8000-000000000099', 'w2a-ret-lock-req'
    );
    INSERT INTO public.commerce_return_requests(id,order_id,status,reason_code,requested_by,idempotency_key)
    VALUES ('f2b40000-0000-4000-8000-000000000098','f2b50000-0000-4000-8000-000000000099',
      'requested','damaged','f2b00000-0000-4000-8000-000000000099','w2a-ret-lock-sibling');
    INSERT INTO public.commerce_return_lines(return_request_id,order_item_id,sku,quantity)
    SELECT id,'f2b30000-0000-4000-8000-000000000099','WAVE2A-RET-LOCK',1
      FROM public.commerce_return_requests WHERE order_id='f2b50000-0000-4000-8000-000000000099';
  $setup$
);

SELECT extensions.dblink_exec('ret_lock_one','BEGIN');
SAVEPOINT ret_lock_sp;
SELECT id
  FROM public.commerce_return_requests
 WHERE id = 'f2b40000-0000-4000-8000-000000000099'
 FOR UPDATE;

SELECT extensions.dblink_send_query(
  'ret_lock_one',
  $$SELECT public.commerce_return_approve(
    'w2a-ret-lock-appr-1',
    'f2b40000-0000-4000-8000-000000000099',
    'f2b90000-0000-4000-8000-000000000001',
    'full', NULL, NULL
  )$$
);
SELECT pg_sleep(0.05);
SELECT is(
  extensions.dblink_is_busy('ret_lock_one'),
  1,
  'commerce_return_approve acquires FOR UPDATE on commerce_return_requests'
);
ROLLBACK TO SAVEPOINT ret_lock_sp;

CREATE TEMP TABLE _ret_lock_res AS
SELECT result.result
  FROM extensions.dblink_get_result('ret_lock_one') AS result(result jsonb);
SELECT * FROM extensions.dblink_get_result('ret_lock_one') AS drained(result jsonb);
SELECT is((SELECT result->>'status' FROM _ret_lock_res), 'approved', 'waiting approve succeeds once lock releases');

-- The remote approval has completed its statement but still owns the
-- order lock. A different request cannot spend its uncommitted reservation.
SET LOCAL lock_timeout='250ms';
SELECT throws_ok($$SELECT public.commerce_return_approve('race-full','f2b40000-0000-4000-8000-000000000098',NULL,'full',NULL,NULL)$$,
  '55P03',NULL,'sibling full approval waits for the order lock');
RESET lock_timeout;
SELECT extensions.dblink_exec('ret_lock_one','COMMIT');
SELECT throws_ok($$SELECT public.commerce_return_approve('race-full','f2b40000-0000-4000-8000-000000000098',NULL,'full',NULL,NULL)$$,
  '22023','commerce_return_amount_exceeded','after commit the sibling sees the first full approval');
SELECT is((SELECT status FROM public.commerce_return_requests WHERE id='f2b40000-0000-4000-8000-000000000098'),
  'requested','losing approval does not change request state');

-- Now test commerce_return_reject waiting on FOR UPDATE as well.
SAVEPOINT ret_reject_lock_sp;
SELECT id
  FROM public.commerce_return_requests
 WHERE id = 'f2b40000-0000-4000-8000-000000000099'
 FOR UPDATE;

SELECT extensions.dblink_send_query(
  'ret_lock_one',
  $$SELECT public.commerce_return_reject(
    'w2a-ret-lock-rej-1',
    'f2b40000-0000-4000-8000-000000000099',
    'f2b90000-0000-4000-8000-000000000001',
    NULL
  )$$
);
SELECT pg_sleep(0.05);
SELECT is(
  extensions.dblink_is_busy('ret_lock_one'),
  1,
  'commerce_return_reject acquires FOR UPDATE on commerce_return_requests'
);
ROLLBACK TO SAVEPOINT ret_reject_lock_sp;

SELECT throws_ok(
  $$SELECT result.result FROM extensions.dblink_get_result('ret_lock_one') AS result(result jsonb)$$,
  '22023',
  'commerce_return_reject_invalid_state',
  'waiting reject fails with invalid_state after concurrent approve committed'
);
SELECT * FROM extensions.dblink_get_result('ret_lock_one') AS drained(result jsonb);

SELECT extensions.dblink_exec(
  'ret_lock_one',
  $cleanup$
    DELETE FROM public.outbox_events WHERE aggregate_id = 'f2b40000-0000-4000-8000-000000000099';
    DELETE FROM public.commerce_return_operations WHERE return_request_id = 'f2b40000-0000-4000-8000-000000000099';
    DELETE FROM public.commerce_return_lines WHERE order_item_id='f2b30000-0000-4000-8000-000000000099';
    DELETE FROM public.commerce_return_requests WHERE id='f2b40000-0000-4000-8000-000000000098';
    DELETE FROM public.commerce_return_requests WHERE id = 'f2b40000-0000-4000-8000-000000000099';
    DELETE FROM public.commerce_order_items WHERE id = 'f2b30000-0000-4000-8000-000000000099';
    DELETE FROM public.commerce_orders WHERE id = 'f2b50000-0000-4000-8000-000000000099';
    DELETE FROM public.clients WHERE id = 'f2b10000-0000-4000-8000-000000000099';
    DELETE FROM auth.users WHERE id = 'f2b00000-0000-4000-8000-000000000099';
  $cleanup$
);
SELECT extensions.dblink_disconnect('ret_lock_one');

SELECT ok(
  has_function_privilege('service_role', 'public.commerce_return_request_create(text,uuid,jsonb,text,text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.commerce_return_approve(text,uuid,uuid,text,integer,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.commerce_return_reject(text,uuid,uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.commerce_return_request_create(text,uuid,jsonb,text,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.commerce_return_approve(text,uuid,uuid,text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.commerce_return_reject(text,uuid,uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.commerce_return_approve(text,uuid,uuid,text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.commerce_return_approve(text,uuid,uuid,text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.commerce_return_reject(text,uuid,uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.commerce_return_reject(text,uuid,uuid,text)', 'EXECUTE'),
  'return lifecycle RPCs remain service_role-only'
);

-- ===========================================================================
-- 3. customer_orderer_profiles verification coercion for browser/SSR writes
-- ===========================================================================
INSERT INTO auth.users (id, email)
VALUES ('f2c00000-0000-4000-8000-000000000001', 'wave2a-profile@example.invalid');

INSERT INTO public.clients (id, email, auth_user_id)
VALUES ('f2c10000-0000-4000-8000-000000000001', 'wave2a-profile@example.invalid', 'f2c00000-0000-4000-8000-000000000001');

-- Trusted backend/postgres write preserves registry_verified and identity evidence.
INSERT INTO public.customer_orderer_profiles (
  id, client_id, full_name, email, company_name, tax_id,
  company_verification_level, company_identity_source, company_identity_evidence_hash,
  is_default, source
) VALUES (
  'f2c20000-0000-4000-8000-000000000001', 'f2c10000-0000-4000-8000-000000000001',
  'Trusted Buyer', 'wave2a-profile@example.invalid', 'Trusted Co', '1234563218',
  'registry_verified', 'registry_api', 'sha256:trusted',
  true, 'admin'
);

SELECT is(
  (SELECT company_verification_level || ':' || company_identity_source || ':' || company_identity_evidence_hash
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000001'),
  'registry_verified:registry_api:sha256:trusted',
  'trusted backend write preserves registry_verified and identity evidence'
);

SET LOCAL row_security = on;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '{"sub":"f2c00000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Pure default-toggle UPDATE preserves server-verified fields.
UPDATE public.customer_orderer_profiles
   SET is_default = false,
       updated_at = now()
 WHERE id = 'f2c20000-0000-4000-8000-000000000001';

-- Authenticated INSERT claiming registry_verified is coerced to manual_unverified + NULL identity fields.
INSERT INTO public.customer_orderer_profiles (
  id, client_id, full_name, email, company_name, tax_id,
  company_verification_level, company_identity_source, company_identity_evidence_hash,
  is_default, source
) VALUES (
  'f2c20000-0000-4000-8000-000000000002', 'f2c10000-0000-4000-8000-000000000001',
  'Client Spoof', 'wave2a-profile@example.invalid', 'Spoof Co', '1234563218',
  'registry_verified', 'spoof_source', 'sha256:spoof',
  false, 'customer_account'
);

-- Authenticated INSERT claiming provider_verified is coerced to manual_unverified + NULL identity fields.
INSERT INTO public.customer_orderer_profiles (
  id, client_id, full_name, email, company_name, tax_id,
  company_verification_level, company_identity_source, company_identity_evidence_hash,
  is_default, source
) VALUES (
  'f2c20000-0000-4000-8000-000000000003', 'f2c10000-0000-4000-8000-000000000001',
  'Client Spoof 2', 'wave2a-profile@example.invalid', 'Spoof Co 2', '1234563218',
  'provider_verified', 'spoof_provider', 'sha256:spoof2',
  false, 'customer_account'
);

-- Authenticated INSERT with NULL verification level clears spoofed identity fields while keeping NULL.
INSERT INTO public.customer_orderer_profiles (
  id, client_id, full_name, email,
  company_verification_level, company_identity_source, company_identity_evidence_hash,
  is_default, source
) VALUES (
  'f2c20000-0000-4000-8000-000000000004', 'f2c10000-0000-4000-8000-000000000001',
  'Plain Buyer', 'wave2a-profile@example.invalid',
  NULL, 'spoof_source', 'sha256:spoof3',
  false, 'customer_account'
);
RESET ROLE;

SELECT is(
  (SELECT company_verification_level || ':' || company_identity_source || ':' || company_identity_evidence_hash
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000001'),
  'registry_verified:registry_api:sha256:trusted',
  'pure is_default toggle by authenticated preserves existing server-verified state'
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"f2c00000-0000-4000-8000-000000000001","role":"authenticated"}', true);
-- Authenticated UPDATE mutating company_name on a verified row must downgrade verification.
UPDATE public.customer_orderer_profiles
   SET company_name = 'Tampered Co'
 WHERE id = 'f2c20000-0000-4000-8000-000000000001';
RESET ROLE;

SELECT is(
  (SELECT company_verification_level
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000001'),
  'manual_unverified',
  'authenticated UPDATE of company_name downgrades registry_verified to manual_unverified'
);
SELECT ok(
  (SELECT company_identity_source IS NULL AND company_identity_evidence_hash IS NULL
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000001'),
  'authenticated UPDATE clears company_identity_source and company_identity_evidence_hash'
);
SELECT is(
  (SELECT company_verification_level
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000002'),
  'manual_unverified',
  'authenticated INSERT with registry_verified coerces to manual_unverified'
);
SELECT is(
  (SELECT company_verification_level
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000003'),
  'manual_unverified',
  'authenticated INSERT with provider_verified coerces to manual_unverified'
);
SELECT ok(
  (SELECT company_verification_level IS NULL
      AND company_identity_source IS NULL
      AND company_identity_evidence_hash IS NULL
     FROM public.customer_orderer_profiles
    WHERE id = 'f2c20000-0000-4000-8000-000000000004'),
  'authenticated INSERT with NULL verification preserves NULL and clears identity fields'
);

-- ===========================================================================
-- 4. outbox_events indexes & job_lease_lost failure-evidence preservation
-- ===========================================================================
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = 'outbox_events'
       AND indexname = 'idx_outbox_events_active_claim'
  )
  AND EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = 'outbox_events'
       AND indexname = 'idx_outbox_events_active_aggregate_order'
  )
  AND EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = 'outbox_events'
       AND indexname = 'idx_outbox_events_active_event_type'
  )
  AND EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = 'outbox_events'
       AND indexname = 'outbox_events_terminal_retention_scan'
  ),
  'all four outbox_events active and terminal retention indexes exist'
);

UPDATE public.platform_job_controls
   SET enabled = true,
       lease_owner = 'newer-worker',
       lease_token = 'f2d00000-0000-4000-8000-000000000099'::uuid,
       lease_until = now() + interval '5 minutes',
       lease_expires_at = now() + interval '5 minutes'
 WHERE job_name = 'accounting-invoice-issue';

INSERT INTO public.platform_job_runs (
  id, job_name, status, trigger_source, trigger_kind, invocation_source,
  lease_owner, started_at, error, support_code, metadata
) VALUES
  (
    'f2d00000-0000-4000-8000-000000000001'::uuid,
    'accounting-invoice-issue', 'running', 'node_worker', 'worker', 'node_worker',
    'stale-v1', now() - interval '10 minutes', NULL, NULL, '{"startedBy":"v1"}'::jsonb
  ),
  (
    'f2d00000-0000-4000-8000-000000000002'::uuid,
    'accounting-invoice-issue', 'running', 'node_worker', 'worker', 'node_worker',
    'stale-v2', now() - interval '10 minutes', NULL, NULL, '{"startedBy":"v2"}'::jsonb
  ),
  (
    'f2d00000-0000-4000-8000-000000000003'::uuid,
    'accounting-invoice-issue', 'running', 'node_worker', 'worker', 'node_worker',
    'stale-v3', now() - interval '10 minutes', NULL, NULL, '{"startedBy":"v3"}'::jsonb
  ),
  (
    'f2d00000-0000-4000-8000-000000000004'::uuid,
    'accounting-invoice-issue', 'running', 'node_worker', 'worker', 'node_worker',
    'stale-v3-default', now() - interval '10 minutes', NULL, NULL, '{"startedBy":"v3-default"}'::jsonb
  );

SET LOCAL ROLE service_role;
SELECT ok(
  NOT public.platform_finish_job_run(
    'accounting-invoice-issue',
    'f2d00000-0000-4000-8000-000000000001'::uuid,
    'failed', 5, 2, 'v1_timeout_error', '{"detail":"v1_evidence"}'::jsonb
  ),
  'v1 finish returns false on lease loss'
);
SELECT ok(
  NOT public.platform_finish_job_run_v2(
    'accounting-invoice-issue',
    'f2d00000-0000-4000-8000-000000000002'::uuid,
    'failed', 6, 3, 'v2_timeout_error', 'ERR_V2_TIMEOUT', '{"detail":"v2_evidence"}'::jsonb
  ),
  'v2 finish returns false on lease loss'
);
SELECT ok(
  NOT public.platform_finish_job_run_v3(
    'accounting-invoice-issue',
    'f2d00000-0000-4000-8000-000000000003'::uuid,
    'failed', 7, 4, 'v3_timeout_error', 'ERR_V3_TIMEOUT', '{"detail":"v3_evidence"}'::jsonb
  ),
  'v3 finish returns false on lease loss'
);
SELECT ok(
  NOT public.platform_finish_job_run_v3(
    'accounting-invoice-issue',
    'f2d00000-0000-4000-8000-000000000004'::uuid,
    'success', 1, 0, NULL, NULL, '{}'::jsonb
  ),
  'v3 finish with null error returns false on lease loss'
);
RESET ROLE;

SELECT is(
  (SELECT status || ':' || error || ':' || (metadata->>'startedBy') || ':' || (metadata->>'detail') || ':' || (metadata->>'leaseLost')
     FROM public.platform_job_runs
    WHERE id = 'f2d00000-0000-4000-8000-000000000001'::uuid),
  'skipped:v1_timeout_error:v1:v1_evidence:true',
  'v1 lease loss marks skipped while preserving error and metadata with leaseLost=true'
);
SELECT is(
  (SELECT status || ':' || error || ':' || support_code || ':' || (metadata->>'startedBy') || ':' || (metadata->>'detail') || ':' || (metadata->>'leaseLost')
     FROM public.platform_job_runs
    WHERE id = 'f2d00000-0000-4000-8000-000000000002'::uuid),
  'skipped:v2_timeout_error:ERR_V2_TIMEOUT:v2:v2_evidence:true',
  'v2 lease loss marks skipped while preserving error, support_code, and metadata'
);
SELECT is(
  (SELECT status || ':' || error || ':' || support_code || ':' || (metadata->>'startedBy') || ':' || (metadata->>'detail') || ':' || (metadata->>'leaseLost')
     FROM public.platform_job_runs
    WHERE id = 'f2d00000-0000-4000-8000-000000000003'::uuid),
  'skipped:v3_timeout_error:ERR_V3_TIMEOUT:v3:v3_evidence:true',
  'v3 lease loss marks skipped while preserving error, support_code, and metadata'
);
SELECT is(
  (SELECT status || ':' || error || ':' || (metadata->>'startedBy') || ':' || (metadata->>'leaseLost')
     FROM public.platform_job_runs
    WHERE id = 'f2d00000-0000-4000-8000-000000000004'::uuid),
  'skipped:job_lease_lost:v3-default:true',
  'v3 lease loss defaults error to job_lease_lost when caller supplies none'
);

SELECT ok(
  has_function_privilege('service_role', 'public.platform_finish_job_run(text,uuid,text,integer,integer,text,jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.platform_finish_job_run_v2(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.platform_finish_job_run(text,uuid,text,integer,integer,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_finish_job_run(text,uuid,text,integer,integer,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.platform_finish_job_run(text,uuid,text,integer,integer,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.platform_finish_job_run_v2(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_finish_job_run_v2(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.platform_finish_job_run_v2(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE'),
  'platform_finish_job_run v1/v2/v3 remain service_role-only'
);

SELECT * FROM finish();
ROLLBACK;
