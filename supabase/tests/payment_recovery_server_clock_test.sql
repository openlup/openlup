-- pgTAP: payment recovery redemption enforces the PostgreSQL server clock (SUB-1).
--
-- Verifies that client-supplied `p_requested_at` cannot:
--   * bypass expired token checks on `resume_subscription` or `repair_payment`,
--   * bypass expired payment-method checks on `resume_subscription`,
--   * manipulate `subscriptions.next_cycle_at` on `resume_subscription`, or
--   * forge audit timestamps (`used_at`, `occurred_at`, `last_event_at`).
-- Also verifies that `p_requested_at` remains part of `v_request_fingerprint`
-- so idempotent HTTP retries with the identical body match while mutated
-- `p_requested_at` raises an idempotency conflict.

BEGIN;

CREATE FUNCTION pg_temp.fixture_failed_attempt(intent uuid, cycle uuid, rung integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE attempt uuid; matches integer;
BEGIN
  IF cycle IS NULL THEN RETURN NULL; END IF;
  SELECT min(payload->>'paymentAttemptId')::uuid, count(DISTINCT payload->>'paymentAttemptId')
    INTO attempt, matches FROM public.subscription_events
    WHERE cycle_id = cycle AND payload->>'paymentIntentId' = intent::text
      AND payload->>'retryAttempt' = rung::text AND payload->>'source' = 'payment.control.v0'
      AND event_type IN ('subscription.retry_scheduled', 'subscription.payment_failed');
  IF matches = 1 THEN RETURN attempt; END IF;
  IF matches > 1 THEN RAISE EXCEPTION 'conflicting fixture failure evidence'; END IF;
  INSERT INTO public.commerce_payment_attempts(payment_intent_id, payment_id, provider, idempotency_key, status, amount_cents, currency)
    SELECT id, payment_id, 'example', 'fixture-failure:' || cycle || ':' || rung, 'failed', amount_cents, currency
      FROM public.commerce_payment_intents WHERE id = intent RETURNING id INTO attempt;
  UPDATE public.commerce_payment_attempts SET failure_class='soft_retryable' WHERE id=attempt;
  UPDATE public.commerce_payment_intents SET active_attempt_id=attempt,status='failed' WHERE id=intent;
  INSERT INTO public.subscription_events(subscription_id, cycle_id, event_type, payload)
    SELECT subscription_id, id, CASE WHEN next_retry_at IS NULL THEN 'subscription.payment_failed' ELSE 'subscription.retry_scheduled' END,
      jsonb_build_object('paymentIntentId', intent, 'paymentAttemptId', attempt, 'retryAttempt', rung, 'source', 'payment.control.v0')
      FROM public.subscription_cycles WHERE id = cycle;
  RETURN attempt;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.fixture_failed_attempt(uuid, uuid, integer) TO service_role;

SELECT plan(19);

-- ---- ACLs preserved as service_role-only ----------------------------------
SELECT ok(
  has_function_privilege(
    'service_role',
    'public.subscription_record_payment_recovery_request(text,text,text,text,timestamp with time zone)',
    'EXECUTE')
  AND NOT has_function_privilege(
    'anon',
    'public.subscription_record_payment_recovery_request(text,text,text,text,timestamp with time zone)',
    'EXECUTE')
  AND NOT has_function_privilege(
    'authenticated',
    'public.subscription_record_payment_recovery_request(text,text,text,text,timestamp with time zone)',
    'EXECUTE'),
  'subscription_record_payment_recovery_request stays service-role only'
);

SELECT ok(
  has_function_privilege(
    'service_role',
    'public.subscription_record_payment_recovery_before_expired_resume(text,text,text,text,timestamp with time zone)',
    'EXECUTE')
  AND NOT has_function_privilege(
    'anon',
    'public.subscription_record_payment_recovery_before_expired_resume(text,text,text,text,timestamp with time zone)',
    'EXECUTE')
  AND NOT has_function_privilege(
    'authenticated',
    'public.subscription_record_payment_recovery_before_expired_resume(text,text,text,text,timestamp with time zone)',
    'EXECUTE'),
  'subscription_record_payment_recovery_before_expired_resume stays service-role only'
);

-- ---- Shared catalog & client fixture --------------------------------------
INSERT INTO public.clients (id, email)
VALUES ('f1000000-0000-4000-8000-000000000001', 'recovery-clock@example.invalid');

INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('f1400000-0000-4000-8000-000000000001', 'recovery-clock-product', 'Recovery Clock Product', 'active');
INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, status, net_weight_g, kcal_per_unit)
VALUES ('f1500000-0000-4000-8000-000000000001', 'f1400000-0000-4000-8000-000000000001',
        'RECOVERY-CLOCK-SKU', 'Recovery Clock SKU', 'dog', 'active', 400, 350);

-- ===========================================================================
-- 1. EXPIRED CASE (resume_subscription)
-- ===========================================================================
INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, started_at, next_cycle_at,
  payment_method_ref, payment_method_kind
) VALUES (
  'f1100000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
  30, 'XTS', 'active', now() - interval '60 days', now() - interval '30 days',
  'pm_clock_resume', 'card'
);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES ('f1100000-0000-4000-8000-000000000001', 'f1500000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, engine_idempotency_key, retry_attempt, failure_reason
) VALUES (
  'f1200000-0000-4000-8000-000000000001', 'f1100000-0000-4000-8000-000000000001',
  2, now() - interval '30 days', 'payment_failed', 'clock-resume-cycle', 4, 'payment_expired'
);
INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status,
  total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
) VALUES (
  'f1300000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
  'XTS', 'ZZ', '{"kind":"units","value":30}'::jsonb, 'pending_payment',
  4900, 4900, 'subscription_cycle',
  'f1100000-0000-4000-8000-000000000001', 'f1200000-0000-4000-8000-000000000001'
);

CREATE TEMP TABLE _resume_intent AS
SELECT (public.commerce_payment_control_create_intent(
  'clock-resume-intent', 'subscription_cycle', 'f1300000-0000-4000-8000-000000000001',
  'f1100000-0000-4000-8000-000000000001', 'f1200000-0000-4000-8000-000000000001',
  4900, 'XTS', '{}'::jsonb
) -> 'paymentIntent' ->> 'id')::uuid AS intent_id;

CREATE TEMP TABLE _resume_case AS
SELECT (public.subscription_handle_payment_failure_dunning(
  'clock-resume-dunning', 'f1200000-0000-4000-8000-000000000001',
  'f1100000-0000-4000-8000-000000000001', 'f1300000-0000-4000-8000-000000000001',
  (SELECT intent_id FROM _resume_intent),
  4, NULL, 'payment_expired', now() - interval '20 days',
  NULL, pg_temp.fixture_failed_attempt((SELECT intent_id FROM _resume_intent), 'f1200000-0000-4000-8000-000000000001', 4)
) -> 'subscriptionDunning' ->> 'caseId')::uuid AS case_id;

UPDATE public.subscription_dunning_cases
   SET status = 'expired', expired_at = now() - interval '20 days'
 WHERE id = (SELECT case_id FROM _resume_case);
UPDATE public.subscriptions
   SET status = 'paused'
 WHERE id = 'f1100000-0000-4000-8000-000000000001';

-- Payment method expired 1 minute ago (relative to now()).
INSERT INTO public.commerce_payment_method_refs (
  id, client_id, subscription_id, provider_kind, method_kind,
  provider_customer_ref, provider_method_ref, status, active, expires_at
) VALUES (
  'f1600000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
  'f1100000-0000-4000-8000-000000000001', 'card_rail', 'card',
  'cus_clock_resume', 'pm_clock_resume', 'active', true, now() - interval '1 minute'
);

-- Expired resume token (expired 1 minute ago).
INSERT INTO public.subscription_payment_recovery_tokens (
  case_id, subscription_id, client_id, token_hash, purpose, expires_at
) VALUES (
  (SELECT case_id FROM _resume_case),
  'f1100000-0000-4000-8000-000000000001',
  'f1000000-0000-4000-8000-000000000001',
  encode(sha256(convert_to('CLOCK-EXPIRED-RESUME-TOKEN-0001', 'UTF8')), 'hex'),
  'resume_subscription', now() - interval '1 minute'
);

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request(
       'clock-resume-expired-tok', 'CLOCK-EXPIRED-RESUME-TOKEN-0001',
       'pm_clock_resume', 'card', now() - interval '10 days') $$,
  '22023',
  'subscription_payment_recovery_token_invalid',
  'backdated p_requested_at cannot redeem an expired resume_subscription token'
);
RESET ROLE;

-- Unexpired resume token, but stored payment method is expired at now().
INSERT INTO public.subscription_payment_recovery_tokens (
  case_id, subscription_id, client_id, token_hash, purpose, expires_at
) VALUES (
  (SELECT case_id FROM _resume_case),
  'f1100000-0000-4000-8000-000000000001',
  'f1000000-0000-4000-8000-000000000001',
  encode(sha256(convert_to('CLOCK-VALID-RESUME-TOKEN-0002', 'UTF8')), 'hex'),
  'resume_subscription', now() + interval '14 days'
);

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request(
       'clock-resume-expired-pm', 'CLOCK-VALID-RESUME-TOKEN-0002',
       'pm_clock_resume', 'card', now() - interval '10 days') $$,
  '22023',
  'subscription_resume_after_expired_method_not_chargeable',
  'backdated p_requested_at cannot bypass expired payment-method check on resume_subscription'
);
RESET ROLE;

SELECT is(
  (SELECT status FROM public.subscriptions WHERE id = 'f1100000-0000-4000-8000-000000000001'),
  'paused',
  'refused resume leaves subscription paused'
);
SELECT is(
  (SELECT used_at FROM public.subscription_payment_recovery_tokens
    WHERE token_hash = encode(sha256(convert_to('CLOCK-VALID-RESUME-TOKEN-0002', 'UTF8')), 'hex')),
  NULL::timestamptz,
  'refused resume rolls back token consumption'
);

-- The existing token rail can resume even if manual pause history was imported
-- with a future effective date. Keep the fixture windows closed.
INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, resumed_at, idempotency_key)
VALUES
  ('f1100000-0000-4000-8000-000000000001', 'indefinite',
   now() + interval '1 day', now() + interval '1 day', 'recovery-clock-future-pause'),
  ('f1100000-0000-4000-8000-000000000001', 'indefinite',
   now() - interval '1 day', now() - interval '1 day', 'recovery-clock-historical-pause');

-- Make the payment method valid at now(), then attempt a forged far-future p_requested_at.
UPDATE public.commerce_payment_method_refs
   SET expires_at = now() + interval '30 days'
 WHERE id = 'f1600000-0000-4000-8000-000000000001';

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _resume_ok AS
SELECT public.subscription_record_payment_recovery_request(
  'clock-resume-forged-future', 'CLOCK-VALID-RESUME-TOKEN-0002',
  'pm_clock_resume', 'card', now() + interval '365 days'
) AS r;
RESET ROLE;

SELECT is(
  (SELECT r #>> '{subscriptionPaymentRecovery,nextAction}' FROM _resume_ok),
  'resume_subscription',
  'valid resume_subscription token succeeds with server clock despite future pause history'
);
SELECT is(
  (SELECT next_cycle_at FROM public.subscriptions WHERE id = 'f1100000-0000-4000-8000-000000000001'),
  now() + interval '2 days',
  'forged future p_requested_at cannot push next_cycle_at past now() + 2 days'
);
SELECT is(
  (SELECT used_at FROM public.subscription_payment_recovery_tokens
    WHERE token_hash = encode(sha256(convert_to('CLOCK-VALID-RESUME-TOKEN-0002', 'UTF8')), 'hex')),
  now(),
  'resume_subscription stamps token used_at from server now(), not p_requested_at'
);
SELECT is(
  (SELECT last_event_at FROM public.subscription_dunning_cases WHERE id = (SELECT case_id FROM _resume_case)),
  now(),
  'resume_subscription stamps dunning case last_event_at from server now()'
);
SELECT is(
  (SELECT occurred_at FROM public.subscription_events
    WHERE subscription_id = 'f1100000-0000-4000-8000-000000000001'
      AND event_type = 'subscription.customer_self_service.resume'),
  now(),
  'resume_subscription stamps subscription_events.occurred_at from server now()'
);

-- Exact HTTP retry with same idempotency key and same p_requested_at replays cleanly.
SET LOCAL ROLE service_role;
SELECT is(
  (public.subscription_record_payment_recovery_request(
     'clock-resume-forged-future', 'CLOCK-VALID-RESUME-TOKEN-0002',
     'pm_clock_resume', 'card', now() + interval '365 days')
   #>> '{subscriptionPaymentRecovery,replayed}')::boolean,
  true,
  'resume_subscription exact retry with identical p_requested_at replays'
);
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request(
       'clock-resume-forged-future', 'CLOCK-VALID-RESUME-TOKEN-0002',
       'pm_clock_resume', 'card', now()) $$,
  '23505',
  'subscription_payment_recovery_idempotency_conflict',
  'resume_subscription retry with mutated p_requested_at conflicts on fingerprint'
);
RESET ROLE;

-- ===========================================================================
-- 2. OPEN CASE (repair_payment)
-- ===========================================================================
INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, started_at, next_cycle_at
) VALUES (
  'f2100000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
  30, 'XTS', 'active', now() - interval '40 days', now() - interval '10 days'
);
INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, engine_idempotency_key, retry_attempt, next_retry_at
) VALUES (
  'f2200000-0000-4000-8000-000000000001', 'f2100000-0000-4000-8000-000000000001',
  2, now() - interval '10 days', 'retry_scheduled', 'clock-repair-cycle', 1, now() + interval '7 days'
);
INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status,
  total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
) VALUES (
  'f2300000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001',
  'XTS', 'ZZ', '{"kind":"units","value":30}'::jsonb, 'pending_payment',
  4900, 4900, 'subscription_cycle',
  'f2100000-0000-4000-8000-000000000001', 'f2200000-0000-4000-8000-000000000001'
);

CREATE TEMP TABLE _repair_intent AS
SELECT (public.commerce_payment_control_create_intent(
  'clock-repair-intent', 'subscription_cycle', 'f2300000-0000-4000-8000-000000000001',
  'f2100000-0000-4000-8000-000000000001', 'f2200000-0000-4000-8000-000000000001',
  4900, 'XTS', '{}'::jsonb
) -> 'paymentIntent' ->> 'id')::uuid AS intent_id;

CREATE TEMP TABLE _repair_case AS
SELECT (public.subscription_handle_payment_failure_dunning(
  'clock-repair-dunning', 'f2200000-0000-4000-8000-000000000001',
  'f2100000-0000-4000-8000-000000000001', 'f2300000-0000-4000-8000-000000000001',
  (SELECT intent_id FROM _repair_intent),
  1, now() + interval '7 days', 'card_declined', now() - interval '1 day',
  NULL, pg_temp.fixture_failed_attempt((SELECT intent_id FROM _repair_intent), 'f2200000-0000-4000-8000-000000000001', 1)
) -> 'subscriptionDunning' ->> 'caseId')::uuid AS case_id;

-- Expired repair token (expired 1 minute ago).
INSERT INTO public.subscription_payment_recovery_tokens (
  case_id, subscription_id, client_id, cycle_id, token_hash, purpose, expires_at
) VALUES (
  (SELECT case_id FROM _repair_case),
  'f2100000-0000-4000-8000-000000000001',
  'f1000000-0000-4000-8000-000000000001',
  'f2200000-0000-4000-8000-000000000001',
  encode(sha256(convert_to('CLOCK-EXPIRED-REPAIR-TOKEN-0001', 'UTF8')), 'hex'),
  'repair_payment', now() - interval '1 minute'
);

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request(
       'clock-repair-expired-tok', 'CLOCK-EXPIRED-REPAIR-TOKEN-0001',
       'pm_clock_repair', 'card', now() - interval '10 days') $$,
  '22023',
  'subscription_payment_recovery_token_invalid',
  'backdated p_requested_at cannot redeem an expired repair_payment token'
);
RESET ROLE;

-- Pre-bound durable payment method + unexpired repair token.
INSERT INTO public.commerce_payment_method_refs (
  client_id, subscription_id, provider_kind, method_kind,
  provider_customer_ref, provider_method_ref, status, active,
  consent_snapshot, updated_at
) VALUES (
  'f1000000-0000-4000-8000-000000000001',
  'f2100000-0000-4000-8000-000000000001',
  'card_rail', 'card', 'cus_clock_repair', 'pm_clock_repair', 'active', true,
  jsonb_build_object('recoveryCaseId', (SELECT case_id FROM _repair_case)),
  now()
);

INSERT INTO public.subscription_payment_recovery_tokens (
  case_id, subscription_id, client_id, cycle_id, order_id, token_hash, purpose, expires_at
) VALUES (
  (SELECT case_id FROM _repair_case),
  'f2100000-0000-4000-8000-000000000001',
  'f1000000-0000-4000-8000-000000000001',
  'f2200000-0000-4000-8000-000000000001',
  'f2300000-0000-4000-8000-000000000001',
  encode(sha256(convert_to('CLOCK-VALID-REPAIR-TOKEN-0002', 'UTF8')), 'hex'),
  'repair_payment', now() + interval '14 days'
);

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _repair_ok AS
SELECT public.subscription_record_payment_recovery_request(
  'clock-repair-forged-past', 'CLOCK-VALID-REPAIR-TOKEN-0002',
  'pm_clock_repair', 'card', now() - interval '30 days'
) AS r;
RESET ROLE;

SELECT is(
  (SELECT r #>> '{subscriptionPaymentRecovery,nextAction}' FROM _repair_ok),
  'retry_existing_cycle',
  'valid repair_payment token redeems normally'
);
SELECT is(
  (SELECT used_at FROM public.subscription_payment_recovery_tokens
    WHERE token_hash = encode(sha256(convert_to('CLOCK-VALID-REPAIR-TOKEN-0002', 'UTF8')), 'hex')),
  now(),
  'repair_payment stamps token used_at from server now(), not forged p_requested_at'
);
SELECT is(
  (SELECT occurred_at FROM public.subscription_events
    WHERE subscription_id = 'f2100000-0000-4000-8000-000000000001'
      AND event_type = 'subscription.retry_scheduled'
      AND idempotency_key = 'payment-recovery-retry:' || (SELECT case_id::text FROM _repair_case)),
  now(),
  'repair_payment stamps subscription.retry_scheduled occurred_at from server now()'
);

SET LOCAL ROLE service_role;
SELECT is(
  (public.subscription_record_payment_recovery_request(
     'clock-repair-forged-past', 'CLOCK-VALID-REPAIR-TOKEN-0002',
     'pm_clock_repair', 'card', now() - interval '30 days')
   #>> '{subscriptionPaymentRecovery,replayed}')::boolean,
  true,
  'repair_payment exact retry with identical p_requested_at replays'
);
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request(
       'clock-repair-forged-past', 'CLOCK-VALID-REPAIR-TOKEN-0002',
       'pm_clock_repair', 'card', now()) $$,
  '23505',
  'subscription_payment_recovery_idempotency_conflict',
  'repair_payment retry with mutated p_requested_at conflicts on fingerprint'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
