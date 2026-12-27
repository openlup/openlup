-- pgTAP: Managed Wave 1 payment method lifecycle ordering, tombstones/CAS, recovery
-- retry :token:<id> rebinding, delivery alignment guards, self-service order_now
-- refusal, and parcel-bound tracking reference validation.

BEGIN;
SELECT no_plan();

-- ---------------------------------------------------------------------------
-- 1. Privilege and RLS boundary on new tombstone table and RPC
-- ---------------------------------------------------------------------------
SELECT has_table(
  'public', 'commerce_payment_method_ref_tombstones',
  'commerce_payment_method_ref_tombstones table exists'
);
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.commerce_payment_method_ref_tombstones'::regclass),
  'commerce_payment_method_ref_tombstones has RLS enabled'
);
SELECT ok(
  NOT has_table_privilege('anon', 'public.commerce_payment_method_ref_tombstones', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.commerce_payment_method_ref_tombstones', 'SELECT')
  AND NOT has_table_privilege('service_role', 'public.commerce_payment_method_ref_tombstones', 'INSERT'),
  'tombstones table denies direct browser and service_role DML'
);
SELECT ok(
  has_function_privilege('service_role', 'public.commerce_payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.commerce_payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.commerce_payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb)', 'EXECUTE'),
  'tombstone RPC is service_role-only'
);

-- ---------------------------------------------------------------------------
-- Fixture setup
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('e9000000-0000-4000-8000-000000000001', 'wave1-pm@example.invalid');

INSERT INTO public.clients (id, email, auth_user_id, first_name, last_name) VALUES
  ('e9100000-0000-4000-8000-000000000001', 'wave1-pm@example.invalid', 'e9000000-0000-4000-8000-000000000001', 'Alex', 'Tester');

INSERT INTO public.addresses (id, client_id, kind, line1, city, postal_code, country) VALUES
  ('e9110000-0000-4000-8000-000000000001', 'e9100000-0000-4000-8000-000000000001', 'shipping', 'Example Street 1', 'Example City', '12345', 'ZZ');

INSERT INTO public.subscriptions (id, client_id, shipping_address_id, cadence_days, currency, status, started_at, next_cycle_at, payment_method_kind, payment_method_ref) VALUES
  ('e9200000-0000-4000-8000-000000000001', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 28, 'XTS', 'active', now() - interval '30 days', now() + interval '10 days', 'card', 'pm_init'),
  ('e9200000-0000-4000-8000-000000000002', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 28, 'XTS', 'active', now() - interval '30 days', now() + interval '10 days', 'card', 'pm_align_1'),
  ('e9200000-0000-4000-8000-000000000003', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 28, 'XTS', 'paused', now() - interval '30 days', now() + interval '10 days', 'card', 'pm_align_2'),
  ('e9200000-0000-4000-8000-000000000004', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 28, 'XTS', 'active', now() - interval '30 days', now() + interval '10 days', 'card', 'pm_align_3');

-- ---------------------------------------------------------------------------
-- 2. Payment method lifecycle ordering, scope isolation, CAS, tombstones, stale short-circuit
-- ---------------------------------------------------------------------------
SET LOCAL ROLE service_role;

-- Account-default method (subscription_id IS NULL) and subscription-bound method must not cross-deactivate.
SELECT public.commerce_payment_method_ref_upsert(
  'acct-default-1', 'e9100000-0000-4000-8000-000000000001', NULL,
  'card_rail', 'card', 'cus_1', 'pm_acct_default', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-01T12:00:00Z"}'::jsonb
);
SELECT public.commerce_payment_method_ref_upsert(
  'sub-newer-1', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_newer', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-02T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_acct_default'),
  true,
  'subscription-scoped upsert does not deactivate account-default method'
);

-- Out-of-order older sibling stays inactive.
SELECT public.commerce_payment_method_ref_upsert(
  'sub-older-1', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_older', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-01T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_older'),
  'false:inactive',
  'older out-of-order sibling stays inactive'
);
SELECT is(
  (SELECT active::text || ':' || status FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_newer'),
  'true:active',
  'newer sibling stays active across older registration'
);

-- Activating another account-default method rotates only account-default, not subscription-scoped.
SELECT public.commerce_payment_method_ref_upsert(
  'acct-default-2', 'e9100000-0000-4000-8000-000000000001', NULL,
  'card_rail', 'card', 'cus_1', 'pm_acct_default_2', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-03T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_acct_default'),
  false,
  'newer account-default method rotates older account-default method'
);
SELECT is(
  (SELECT active FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_newer'),
  true,
  'account-default upsert does not deactivate subscription-scoped method'
);

-- CAS anti-revival: inactive row cannot be revived.
SELECT public.commerce_payment_method_ref_upsert(
  'cas-revive-older', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_older', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-04T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_older'),
  'false:inactive',
  'CAS anti-revival keeps deactivated row inactive'
);

-- Tombstone blocks late older setup, and NULL occurred_at fingerprint replays deterministically.
SELECT is(
  public.commerce_payment_method_ref_record_tombstone(
    'tombstone-null-ts', 'card_rail', 'pm_tomb_null', NULL, 'method_revoked', '{}'::jsonb
  )#>>'{tombstone,replayed}',
  'false',
  'first null-timestamp tombstone records cleanly'
);
SELECT is(
  public.commerce_payment_method_ref_record_tombstone(
    'tombstone-null-ts', 'card_rail', 'pm_tomb_null', NULL, 'method_revoked', '{}'::jsonb
  )#>>'{tombstone,replayed}',
  'true',
  'null-timestamp tombstone replays cleanly with identical fingerprint'
);
SELECT throws_ok(
  $$SELECT public.commerce_payment_method_ref_record_tombstone(
    'tombstone-null-ts', 'card_rail', 'pm_tomb_null', NULL, 'payment_method_detached', '{}'::jsonb
  )$$,
  '23505',
  'payment_method_ref_idempotency_conflict',
  'tombstone key mismatch raises idempotency conflict'
);

SELECT public.commerce_payment_method_ref_record_tombstone(
  'tombstone-pre-revoke', 'card_rail', 'pm_pre_revoked', '2029-05-05T12:00:00Z', 'method_revoked', '{}'::jsonb
);
SELECT public.commerce_payment_method_ref_upsert(
  'late-after-tombstone', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_pre_revoked', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-04T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_pre_revoked'),
  'false:revoked',
  'tombstone blocks late older setup as revoked'
);

-- Detach of superseded sibling at T4 > T2 must not affect non-stale T3 refresh or stale T0 refresh on active replacement.
SELECT public.commerce_payment_method_ref_upsert(
  'sub-replacement-t3-plus', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_repl', NULL, 'active', true, NULL,
  '{"recurringModel":"O"}'::jsonb, '{"_eventOccurredAt":"2029-05-06T12:00:00Z"}'::jsonb
);
SELECT public.commerce_payment_method_ref_deactivate(
  'detach-superseded-newer',
  (SELECT id FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_newer'),
  'method_revoked',
  '{"lifecycleKind":"method_revoked","providerEventId":"evt_detach_old","occurredAt":"2029-05-08T12:00:00Z"}'::jsonb
);
SELECT public.commerce_payment_method_ref_upsert(
  'refresh-repl-t7', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_repl', NULL, 'active', true, NULL,
  '{"recurringModel":"O","refreshed":true}'::jsonb, '{"_eventOccurredAt":"2029-05-07T12:00:00Z"}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status || ':' || coalesce(consent_snapshot->>'refreshed', 'false')
     FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_repl'),
  'true:active:true',
  'non-stale refresh keeps active replacement active despite later detach of superseded sibling'
);
SELECT public.commerce_payment_method_ref_upsert(
  'stale-repl-t0', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_repl', NULL, 'inactive', false, NULL,
  '{"recurringModel":"C","staleOverwrite":true}'::jsonb, '{"_eventOccurredAt":"2029-05-01T12:00:00Z","stalePayload":true}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status || ':' || coalesce(consent_snapshot->>'staleOverwrite', 'none') || ':' || coalesce(raw_provider_payload->>'stalePayload', 'none')
     FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_repl'),
  'true:active:none:none',
  'stale upsert short-circuits and preserves active status and newer metadata'
);

-- Stale upsert against a revoked row preserves revoked status and metadata.
SELECT public.commerce_payment_method_ref_upsert(
  'stale-on-revoked', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_sub_newer', NULL, 'active', true, NULL,
  '{"recurringModel":"C","staleRevoked":true}'::jsonb, '{"_eventOccurredAt":"2029-05-01T12:00:00Z","staleRevoked":true}'::jsonb
);
SELECT is(
  (SELECT active::text || ':' || status || ':' || coalesce(consent_snapshot->>'staleRevoked', 'none')
     FROM public.commerce_payment_method_refs WHERE provider_method_ref = 'pm_sub_newer'),
  'false:revoked:none',
  'stale upsert against revoked row preserves revoked status and metadata'
);
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 3. subscription_try_schedule_recovery_retry :token:<id> rebinding on retry_scheduled (< 4)
-- ---------------------------------------------------------------------------
INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, engine_idempotency_key, retry_attempt, next_retry_at
) VALUES (
  'e9300000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  2, now() - interval '2 days', 'retry_scheduled', 'wave1-retry-cycle', 2, now() + interval '2 days'
);
INSERT INTO public.commerce_orders (
  id, client_id, shipping_address_id, status, subtotal_cents, total_cents, currency, region_code, mode, subscription_id, subscription_cycle_id
) VALUES (
  'e9400000-0000-4000-8000-000000000001', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001',
  'pending_payment', 1000, 1000, 'XTS', 'ZZ', 'subscription_cycle', 'e9200000-0000-4000-8000-000000000001', 'e9300000-0000-4000-8000-000000000001'
);
INSERT INTO public.commerce_payments (id, order_id, provider, status, amount_cents, currency) VALUES
  ('e9500000-0000-4000-8000-000000000001', 'e9400000-0000-4000-8000-000000000001', 'card_rail', 'failed', 1000, 'XTS');
INSERT INTO public.commerce_payment_intents (id, target_kind, order_id, subscription_id, subscription_cycle_id, payment_id, amount_cents, currency, status) VALUES
  ('e9510000-0000-4000-8000-000000000001', 'subscription_cycle', 'e9400000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001', 'e9300000-0000-4000-8000-000000000001', 'e9500000-0000-4000-8000-000000000001', 1000, 'XTS', 'failed');
INSERT INTO public.commerce_payment_attempts (id, payment_intent_id, payment_id, provider, idempotency_key, status, amount_cents, currency, failure_class, updated_at) VALUES
  ('e9520000-0000-4000-8000-000000000001', 'e9510000-0000-4000-8000-000000000001', 'e9500000-0000-4000-8000-000000000001', 'card_rail', 'wave1-failed-attempt', 'failed', 1000, 'XTS', 'soft_retryable', now() - interval '1 hour');
UPDATE public.commerce_payment_intents SET active_attempt_id = 'e9520000-0000-4000-8000-000000000001' WHERE id = 'e9510000-0000-4000-8000-000000000001';
INSERT INTO public.subscription_dunning_cases (
  id, subscription_id, cycle_id, order_id, payment_intent_id, client_id, status, retry_attempt, failed_payment_attempt_id, metadata
) VALUES (
  'e9600000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001', 'e9300000-0000-4000-8000-000000000001',
  'e9400000-0000-4000-8000-000000000001', 'e9510000-0000-4000-8000-000000000001', 'e9100000-0000-4000-8000-000000000001',
  'open', 2, 'e9520000-0000-4000-8000-000000000001',
  '{"recoveryTokenId":"e9700000-0000-4000-8000-000000000001","recoveryRetryAttempt":1}'::jsonb
);
-- Simulate an earlier retry_scheduled event that already claimed the bare case key.
INSERT INTO public.subscription_events (subscription_id, cycle_id, event_type, idempotency_key, payload, occurred_at) VALUES (
  'e9200000-0000-4000-8000-000000000001', 'e9300000-0000-4000-8000-000000000001',
  'subscription.retry_scheduled', 'payment-recovery-retry:e9600000-0000-4000-8000-000000000001',
  '{"recoveryTokenId":"e9700000-0000-4000-8000-000000000001"}'::jsonb, now() - interval '2 days'
);
INSERT INTO public.subscription_payment_recovery_tokens (
  id, case_id, subscription_id, client_id, cycle_id, order_id, token_hash, purpose, used_at, expires_at, metadata
) VALUES (
  'e9700000-0000-4000-8000-000000000002', 'e9600000-0000-4000-8000-000000000001',
  'e9200000-0000-4000-8000-000000000001', 'e9100000-0000-4000-8000-000000000001',
  'e9300000-0000-4000-8000-000000000001', 'e9400000-0000-4000-8000-000000000001',
  encode(sha256(convert_to('WAVE1-REBIND-TOKEN-2', 'UTF8')), 'hex'),
  'repair_payment', now(), now() + interval '14 days',
  '{"authorizedRetryAttempt":2,"authorizedMethodRef":"pm_rebind_2"}'::jsonb
);
SET LOCAL ROLE service_role;
SELECT public.commerce_payment_method_ref_upsert(
  'rebind-method-2', 'e9100000-0000-4000-8000-000000000001', 'e9200000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_1', 'pm_rebind_2', NULL, 'active', true, NULL,
  jsonb_build_object('recurringModel', 'O', 'recoveryCaseId', 'e9600000-0000-4000-8000-000000000001'),
  '{"_eventOccurredAt":"2029-05-09T12:00:00Z"}'::jsonb
);
SET LOCAL ROLE service_role;
SELECT is(
  public.subscription_try_schedule_recovery_retry(
    'e9600000-0000-4000-8000-000000000001', 'pm_rebind_2', now(), 'recovery_redeem'
  )->>'scheduled',
  'true',
  'replacement payment method rebinds cleanly on retry_scheduled (< 4) via :token:<id>'
);
RESET ROLE;
SELECT is(
  (SELECT metadata->>'recoveryTokenId' FROM public.subscription_dunning_cases WHERE id = 'e9600000-0000-4000-8000-000000000001'),
  'e9700000-0000-4000-8000-000000000002',
  'dunning case rebinds recoveryTokenId to replacement token'
);
SELECT is(
  (SELECT payment_method_ref FROM public.subscriptions WHERE id = 'e9200000-0000-4000-8000-000000000001'),
  'pm_rebind_2',
  'subscription mirror converges onto replacement payment method'
);

-- ---------------------------------------------------------------------------
-- 4. Delivery alignment guards & self-service order_now refusal
-- ---------------------------------------------------------------------------
UPDATE public.subscription_delivery_alignment_control SET mode = 'auto_align' WHERE singleton;

INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, paid_at, engine_idempotency_key
) VALUES
  ('e9300000-0000-4000-8000-000000000002', 'e9200000-0000-4000-8000-000000000002', 1, now() - interval '10 days', 'paid', now() - interval '10 days', 'wave1-align-1'),
  ('e9300000-0000-4000-8000-000000000003', 'e9200000-0000-4000-8000-000000000003', 1, now() - interval '10 days', 'paid', now() - interval '10 days', 'wave1-align-2'),
  ('e9300000-0000-4000-8000-000000000004', 'e9200000-0000-4000-8000-000000000004', 1, now() - interval '10 days', 'paid', now() - interval '10 days', 'wave1-align-3');

INSERT INTO public.commerce_orders (
  id, client_id, shipping_address_id, status, subtotal_cents, total_cents, currency, region_code, mode, subscription_id, subscription_cycle_id
) VALUES
  ('e9400000-0000-4000-8000-000000000002', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'fulfilled', 1000, 1000, 'XTS', 'ZZ', 'subscription_cycle', 'e9200000-0000-4000-8000-000000000002', 'e9300000-0000-4000-8000-000000000002'),
  ('e9400000-0000-4000-8000-000000000003', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'fulfillment_pending', 1000, 1000, 'XTS', 'ZZ', 'subscription_cycle', 'e9200000-0000-4000-8000-000000000003', 'e9300000-0000-4000-8000-000000000003'),
  ('e9400000-0000-4000-8000-000000000004', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'fulfillment_pending', 1000, 1000, 'XTS', 'ZZ', 'subscription_cycle', 'e9200000-0000-4000-8000-000000000004', 'e9300000-0000-4000-8000-000000000004');

-- Order 2 has all fulfillment rows already delivered; order 3 has an undelivered fulfillment row; order 4 has zero fulfillment rows.
INSERT INTO public.commerce_fulfillment_orders (
  id, order_id, client_id, shipping_address_id, create_idempotency_key, status, shipping_address_snapshot, delivered_at
) VALUES
  ('e9800000-0000-4000-8000-000000000002', 'e9400000-0000-4000-8000-000000000002', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'wave1-fo-2', 'delivered', '{}'::jsonb, now() - interval '2 days'),
  ('e9800000-0000-4000-8000-000000000003', 'e9400000-0000-4000-8000-000000000003', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'wave1-fo-3', 'in_transit', '{}'::jsonb, NULL);

-- Exception hold on already-delivered order 2 must NOT open a case or missing_fulfillment.
INSERT INTO public.commerce_order_holds (order_id, reason, status, idempotency_key, metadata) VALUES
  ('e9400000-0000-4000-8000-000000000002', 'fulfillment_exception', 'active', 'wave1-hold-delivered', '{}'::jsonb),
  ('e9400000-0000-4000-8000-000000000004', 'fulfillment_exception', 'active', 'wave1-hold-missing-fo', '{}'::jsonb);

SELECT is(
  (SELECT count(*)::int FROM public.subscription_delivery_alignment_cases WHERE subscription_id = 'e9200000-0000-4000-8000-000000000002'),
  0,
  'exception hold on order whose parcels all have delivered_at IS NOT NULL opens no case'
);
SELECT is(
  (SELECT state || ':' || evidence_kind FROM public.subscription_delivery_alignment_cases WHERE subscription_id = 'e9200000-0000-4000-8000-000000000004'),
  'manual_review:missing_fulfillment',
  'exception hold on order with zero fulfillment rows opens missing_fulfillment manual_review case'
);

-- resolve_case must refuse on paused subscription with undelivered fulfillment row.
INSERT INTO public.subscription_delivery_alignment_cases (
  id, subscription_id, predecessor_order_id, predecessor_cycle_id, predecessor_cycle_number,
  fulfillment_order_id, captured_mode, state, evidence_kind, observed_next_cycle_at
) VALUES (
  'e9900000-0000-4000-8000-000000000003', 'e9200000-0000-4000-8000-000000000003',
  'e9400000-0000-4000-8000-000000000003', 'e9300000-0000-4000-8000-000000000003', 1,
  'e9800000-0000-4000-8000-000000000003', 'auto_align', 'protected', 'fulfillment_exception', now() + interval '10 days'
);
SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.subscription_delivery_alignment_resolve_case(
    'e9900000-0000-4000-8000-000000000003', 'operator_confirmed', 'Attempt on paused subscription.'
  )$$,
  '22023',
  'subscription_delivery_alignment_release_would_strand',
  'resolve_case refuses to release undelivered predecessor on paused subscription'
);

-- order_now refused when open alignment case (protected or manual_review) exists.
SELECT throws_ok(
  $$SELECT public.customer_self_service_apply_subscription_action(
    'e9000000-0000-4000-8000-000000000001', 'wave1-order-now-manual-review',
    'e9200000-0000-4000-8000-000000000004', 'order_now',
    '{"confirmedChargeTiming":true}'::jsonb, now()
  )$$,
  'customer_self_service_delivery_alignment_blocked',
  'order_now refused while open manual_review delivery alignment case exists'
);
RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM public.subscription_events WHERE idempotency_key = 'wave1-order-now-manual-review'),
  0,
  'refused order_now rolls back without writing subscription_events'
);

-- Protected case also refuses order_now.
INSERT INTO public.subscription_delivery_alignment_cases (
  id, subscription_id, predecessor_order_id, predecessor_cycle_id, predecessor_cycle_number,
  fulfillment_order_id, captured_mode, state, evidence_kind, observed_next_cycle_at
) VALUES (
  'e9900000-0000-4000-8000-000000000002', 'e9200000-0000-4000-8000-000000000002',
  'e9400000-0000-4000-8000-000000000002', 'e9300000-0000-4000-8000-000000000002', 1,
  'e9800000-0000-4000-8000-000000000002', 'auto_align', 'protected', 'fulfillment_exception', now() + interval '10 days'
);
SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.customer_self_service_apply_subscription_action(
    'e9000000-0000-4000-8000-000000000001', 'wave1-order-now-protected',
    'e9200000-0000-4000-8000-000000000002', 'order_now',
    '{"confirmedChargeTiming":true}'::jsonb, now()
  )$$,
  'customer_self_service_delivery_alignment_blocked',
  'order_now refused while protected delivery alignment case exists'
);
RESET ROLE;
UPDATE public.subscription_delivery_alignment_cases SET state = 'released' WHERE id = 'e9900000-0000-4000-8000-000000000002';
SET LOCAL ROLE service_role;
SELECT is(
  public.customer_self_service_apply_subscription_action(
    'e9000000-0000-4000-8000-000000000001', 'wave1-order-now-after-release',
    'e9200000-0000-4000-8000-000000000002', 'order_now',
    '{"confirmedChargeTiming":true}'::jsonb, now()
  )#>>'{subscriptionAction,status}',
  'applied',
  'order_now succeeds once delivery alignment case is released'
);
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 5. commerce_fulfillment_record_tracking_event parcel ownership validation
-- ---------------------------------------------------------------------------
INSERT INTO public.providers (kind, capability, display_name, status, enabled_for_region)
VALUES ('synthetic_fulfillment', 'fulfillment', 'Synthetic Fulfillment', 'active', ARRAY['ZZ'])
ON CONFLICT (kind) DO NOTHING;

INSERT INTO public.commerce_fulfillment_orders (
  id, order_id, client_id, shipping_address_id, create_idempotency_key, status, provider_kind, shipping_address_snapshot, handed_over_at,
  sequence_no, replaces_fulfillment_order_id, replacement_reason
) VALUES
  ('e9800000-0000-4000-8000-0000000000a1', 'e9400000-0000-4000-8000-000000000004', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'wave1-parcel-a', 'handed_over', 'synthetic_fulfillment', '{}'::jsonb, now(), 0, NULL, NULL),
  ('e9800000-0000-4000-8000-0000000000a2', 'e9400000-0000-4000-8000-000000000004', 'e9100000-0000-4000-8000-000000000001', 'e9110000-0000-4000-8000-000000000001', 'wave1-parcel-b', 'handed_over', 'synthetic_fulfillment', '{}'::jsonb, now(), 1, 'e9800000-0000-4000-8000-0000000000a1', 'lost');

INSERT INTO public.shipment_external_refs (order_id, fulfillment_order_id, provider_kind, provider_tracking_id, active) VALUES
  ('e9400000-0000-4000-8000-000000000004', 'e9800000-0000-4000-8000-0000000000a1', 'synthetic_fulfillment', 'WAVE1-BOUND-TRACK-A', true),
  ('e9400000-0000-4000-8000-000000000004', NULL, 'synthetic_fulfillment', 'WAVE1-NULL-TRACK', true);

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.commerce_fulfillment_record_tracking_event(
    'wave1-cross-parcel-ref', 'e9800000-0000-4000-8000-0000000000a2',
    'delivered', 'WAVE1-BOUND-TRACK-A', '{"occurredAt":"2029-05-09T10:00:00Z"}'::jsonb
  )$$,
  '22023',
  'commerce_fulfillment_tracking_ref_not_active',
  'tracking event refuses a tracking ref bound to a different parcel on the same order'
);
SELECT is(
  public.commerce_fulfillment_record_tracking_event(
    'wave1-own-parcel-ref', 'e9800000-0000-4000-8000-0000000000a1',
    'delivered', 'WAVE1-BOUND-TRACK-A', '{"occurredAt":"2029-05-09T10:00:00Z"}'::jsonb
  )->>'status',
  'delivered',
  'tracking event succeeds for the parcel owning the bound tracking ref'
);
SELECT is(
  public.commerce_fulfillment_record_tracking_event(
    'wave1-null-parcel-ref', 'e9800000-0000-4000-8000-0000000000a2',
    'in_transit', 'WAVE1-NULL-TRACK', '{}'::jsonb
  )->>'status',
  'in_transit',
  'tracking event preserves backward compatibility when shipment_external_refs.fulfillment_order_id is NULL'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
