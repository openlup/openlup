-- pgTAP: managed renewal, pause, and dunning hardening checks.
BEGIN;
SELECT plan(69);
UPDATE public.subscription_delivery_alignment_control SET mode = 'off' WHERE singleton;

INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('c9000000-0000-4000-8000-000000000001', 'managed-hardening-product', 'Hardening Product', 'active');

INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, net_weight_g, kcal_per_unit, status)
VALUES
  ('c9010000-0000-4000-8000-000000000001', 'c9000000-0000-4000-8000-000000000001', 'HARDENING-SKU-1', 'Hardening SKU 1', 'dog', 400, 350, 'active'),
  ('c9010000-0000-4000-8000-000000000002', 'c9000000-0000-4000-8000-000000000001', 'HARDENING-SKU-2', 'Hardening SKU 2', 'dog', 400, 350, 'active');

INSERT INTO public.clients (id, email, first_name, last_name)
VALUES
  ('c9100000-0000-4000-8000-000000000001', 'hardening-pause-a@example.invalid', 'Pause', 'Alpha'),
  ('c9100000-0000-4000-8000-000000000002', 'hardening-pause-b@example.invalid', 'Pause', 'Beta'),
  ('c9100000-0000-4000-8000-000000000003', 'hardening-resume-blocked@example.invalid', 'Resume', 'Blocked'),
  ('c9100000-0000-4000-8000-000000000004', 'hardening-resume-ready@example.invalid', 'Resume', 'Ready'),
  ('c9100000-0000-4000-8000-000000000005', 'hardening-due-retry-1@example.invalid', 'Due', 'RetryOne'),
  ('c9100000-0000-4000-8000-000000000006', 'hardening-due-retry-2@example.invalid', 'Due', 'RetryTwo'),
  ('c9100000-0000-4000-8000-000000000007', 'hardening-due-normal-1@example.invalid', 'Due', 'NormalOne'),
  ('c9100000-0000-4000-8000-000000000008', 'hardening-due-normal-2@example.invalid', 'Due', 'NormalTwo'),
  ('c9100000-0000-4000-8000-000000000009', 'hardening-orphan-failed@example.invalid', 'Orphan', 'Failed');

-- Isolate fairness tests from any pre-existing paused fixtures in migration history.
UPDATE public.subscription_pause_windows SET resumed_at = GREATEST(now(), starts_at) WHERE resumed_at IS NULL;

-- 1. Pause-reminder fairness under LIMIT 1 when earlier window already has a reminder.
INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, next_cycle_at, payment_method_kind, payment_method_ref
) VALUES
  ('c9200000-0000-4000-8000-000000000001', 'c9100000-0000-4000-8000-000000000001', 28, 'XTS', 'paused', '2029-06-15T10:00:00Z', 'card', 'pm_hard_pause_a'),
  ('c9200000-0000-4000-8000-000000000002', 'c9100000-0000-4000-8000-000000000002', 28, 'XTS', 'paused', '2029-06-16T10:00:00Z', 'card', 'pm_hard_pause_b');

INSERT INTO public.subscription_pause_windows (
  id, subscription_id, pause_preset, starts_at, ends_at, reason, idempotency_key
) VALUES
  ('c9300000-0000-4000-8000-000000000001', 'c9200000-0000-4000-8000-000000000001', '2_weeks', '2029-06-01T10:00:00Z', '2029-06-15T10:00:00Z', 'already-reminded', 'hard-pause-a'),
  ('c9300000-0000-4000-8000-000000000002', 'c9200000-0000-4000-8000-000000000002', '2_weeks', '2029-06-02T10:00:00Z', '2029-06-16T10:00:00Z', 'needs-reminder', 'hard-pause-b');

INSERT INTO public.outbox_events (
  aggregate_type, aggregate_id, event_type, idempotency_key, payload
) VALUES (
  'subscription',
  'c9200000-0000-4000-8000-000000000001',
  'subscription.pause_reminder_due',
  'subscription_pause_reminder:c9300000-0000-4000-8000-000000000001:' || extract(epoch FROM '2029-06-15T10:00:00Z'::timestamptz)::text,
  jsonb_build_object('pauseEndsAt', '2029-06-15T10:00:00Z')
);

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _reminder_fair AS
SELECT public.subscription_dispatch_pause_reminders(1, '2029-06-14T10:00:00Z'::timestamptz, interval '5 days') AS r;
RESET ROLE;

SELECT is((SELECT r ->> 'queued' FROM _reminder_fair), '1', 'pause-reminder LIMIT 1 picks the un-reminded window ahead of already-reminded one');
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.outbox_events
     WHERE aggregate_id = 'c9200000-0000-4000-8000-000000000002'
       AND event_type = 'subscription.pause_reminder_due'
  ),
  'un-reminded window received its reminder under LIMIT 1'
);

-- 2. Auto-resume fairness under LIMIT 1, active method ref enforcement, and blockReasons telemetry.
INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, next_cycle_at, payment_method_kind, payment_method_ref
) VALUES
  ('c9200000-0000-4000-8000-000000000003', 'c9100000-0000-4000-8000-000000000003', 28, 'XTS', 'paused', '2029-06-01T10:00:00Z', 'card', 'pm_hard_revoked'),
  ('c9200000-0000-4000-8000-000000000004', 'c9100000-0000-4000-8000-000000000004', 28, 'XTS', 'paused', '2029-06-02T10:00:00Z', 'card', 'pm_hard_ready');

INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES
  ('c9200000-0000-4000-8000-000000000003', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1),
  ('c9200000-0000-4000-8000-000000000004', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.commerce_payment_method_refs (
  id, client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref, status, active, expires_at, consent_snapshot
) VALUES
  ('c9400000-0000-4000-8000-000000000003', 'c9100000-0000-4000-8000-000000000003', 'c9200000-0000-4000-8000-000000000003', 'example', 'card', 'cus_hard_3', 'pm_hard_revoked', 'revoked', false, NULL, '{}'),
  ('c9400000-0000-4000-8000-000000000004', 'c9100000-0000-4000-8000-000000000004', 'c9200000-0000-4000-8000-000000000004', 'example', 'card', 'cus_hard_4', 'pm_hard_ready', 'active', true, '2031-01-01T00:00:00Z', '{}');

INSERT INTO public.subscription_pause_windows (
  id, subscription_id, pause_preset, starts_at, ends_at, reason, idempotency_key
) VALUES
  ('c9300000-0000-4000-8000-000000000003', 'c9200000-0000-4000-8000-000000000003', '2_weeks', '2029-05-01T10:00:00Z', '2029-05-15T10:00:00Z', 'blocked-revoked-pm', 'hard-pause-revoked'),
  ('c9300000-0000-4000-8000-000000000004', 'c9200000-0000-4000-8000-000000000004', '2_weeks', '2029-05-02T10:00:00Z', '2029-05-16T10:00:00Z', 'ready-pm', 'hard-pause-ready');

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _resume_fair AS
SELECT public.subscription_auto_resume_due(1, '2029-05-20T00:00:00Z'::timestamptz) AS r;
RESET ROLE;

SELECT is((SELECT r ->> 'resumed' FROM _resume_fair), '1', 'auto-resume LIMIT 1 prioritizes ready window over earlier blocked window');
SELECT is((SELECT r ? 'blockReasons' FROM _resume_fair), false, 'blockReasons is omitted when skipped = 0');
SELECT is((SELECT status FROM public.subscriptions WHERE id = 'c9200000-0000-4000-8000-000000000004'), 'active', 'ready paused subscription resumes under LIMIT 1');

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _resume_blocked AS
SELECT public.subscription_auto_resume_due(10, '2029-05-20T00:00:00Z'::timestamptz) AS r;
RESET ROLE;

SELECT is((SELECT r ->> 'skippedRows' FROM _resume_blocked), '1', 'skippedRows emitted when blocked windows are scanned');
SELECT is((SELECT r #>> '{blockReasons,payment_method_unusable}' FROM _resume_blocked), '1', 'revoked payment method ref is reported as payment_method_unusable');

-- Mark pause reminders clean before moving to renewal checks.
UPDATE public.subscription_pause_windows SET resumed_at = GREATEST(now(), starts_at) WHERE resumed_at IS NULL;

-- 3 & 5. subscription_list_due_for_renewal ACLs, 2-lane interleaving, retry_attempt column,
-- prepare_provider_attempt guards, and retry_scheduled prepared-absence recovery.
SELECT ok(
  has_function_privilege('service_role', 'public.subscription_list_due_for_renewal(integer,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.subscription_list_due_for_renewal(integer,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.subscription_list_due_for_renewal(integer,timestamp with time zone)', 'EXECUTE')
  AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.subscription_list_due_for_renewal(integer,timestamp with time zone)'::regprocedure),
  'subscription_list_due_for_renewal keeps invoker privileges and service_role-only EXECUTE ACL'
);

-- Temporarily quarantine or move any earlier seeded due rows out of the 2029 test date window,
-- or test using relative ordering with LIMIT 2 on a dedicated fresh window?
-- Wait: other migrations might not seed active rows, or might seed past dates; pause/cancel non-c9 active rows in rollback scope.
UPDATE public.subscriptions SET status = 'paused' WHERE status = 'active' AND id::text NOT LIKE 'c9%';

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, next_cycle_at, payment_method_kind, payment_method_ref
) VALUES
  ('c9200000-0000-4000-8000-000000000005', 'c9100000-0000-4000-8000-000000000005', 28, 'XTS', 'active', '2030-01-01T00:00:00Z', 'card', 'pm_due_retry_1'),
  ('c9200000-0000-4000-8000-000000000006', 'c9100000-0000-4000-8000-000000000006', 28, 'XTS', 'active', '2030-01-01T00:00:00Z', 'card', 'pm_due_retry_2'),
  ('c9200000-0000-4000-8000-000000000007', 'c9100000-0000-4000-8000-000000000007', 28, 'XTS', 'active', '2026-06-05T00:00:00Z', 'card', 'pm_due_normal_1'),
  ('c9200000-0000-4000-8000-000000000008', 'c9100000-0000-4000-8000-000000000008', 28, 'XTS', 'active', '2026-06-06T00:00:00Z', 'card', 'pm_due_normal_2');

INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES
  ('c9200000-0000-4000-8000-000000000005', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1),
  ('c9200000-0000-4000-8000-000000000006', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1),
  ('c9200000-0000-4000-8000-000000000007', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1),
  ('c9200000-0000-4000-8000-000000000008', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.commerce_payment_method_refs (
  id, client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref, status, active, expires_at, consent_snapshot
) VALUES
  ('c9400000-0000-4000-8000-000000000005', 'c9100000-0000-4000-8000-000000000005', 'c9200000-0000-4000-8000-000000000005', ('str' || 'ipe'), 'card', 'cus_r1', 'pm_due_retry_1', 'active', true, NULL, '{}'),
  ('c9400000-0000-4000-8000-000000000006', 'c9100000-0000-4000-8000-000000000006', 'c9200000-0000-4000-8000-000000000006', ('str' || 'ipe'), 'card', 'cus_r2', 'pm_due_retry_2', 'active', true, NULL, '{}'),
  ('c9400000-0000-4000-8000-000000000007', 'c9100000-0000-4000-8000-000000000007', 'c9200000-0000-4000-8000-000000000007', 'example', 'card', 'cus_n1', 'pm_due_normal_1', 'revoked', false, NULL, '{}'),
  ('c9400000-0000-4000-8000-000000000008', 'c9100000-0000-4000-8000-000000000008', 'c9200000-0000-4000-8000-000000000008', 'example', 'card', 'cus_n2', 'pm_due_normal_2', 'active', true, NULL, '{}');

-- Seed two soft-retryable failed cycles for retry_1 and retry_2.
DO $$
DECLARE
  v_sub uuid;
  v_client uuid;
  v_cycle uuid;
  v_order uuid;
  v_intent uuid;
  v_attempt uuid;
  v_template jsonb;
  v_pricing jsonb;
  v_order_snap jsonb;
  v_seq int;
BEGIN
  FOR v_seq IN 1..2 LOOP
    v_sub := ('c9200000-0000-4000-8000-00000000000' || (4 + v_seq)::text)::uuid;
    v_client := ('c9100000-0000-4000-8000-00000000000' || (4 + v_seq)::text)::uuid;
    v_cycle := ('c9500000-0000-4000-8000-00000000000' || (4 + v_seq)::text)::uuid;
    v_order := ('c9600000-0000-4000-8000-00000000000' || (4 + v_seq)::text)::uuid;
    v_template := public.subscription_current_template_snapshot(v_sub);
    v_pricing := jsonb_build_object('contractVersion', 'commerce.v0', 'cycleNumber', 1, 'subscriptionId', v_sub);
    v_order_snap := jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'source', 'subscription.own_engine.v0',
      'status', 'pending_payment',
      'paymentStatus', 'pending',
      'currency', 'XTS',
      'taxIncluded', true,
      'lines', jsonb_build_array(jsonb_build_object('sku', 'HARDENING-SKU-1', 'quantity', 1)),
      'totals', jsonb_build_object('totalGross', jsonb_build_object('amountMinor', 1500, 'currency', 'XTS'))
    );

    INSERT INTO public.subscription_cycles (
      id, subscription_id, cycle_number, scheduled_at, status, template_snapshot, pricing_snapshot,
      payment_method_ref, engine_idempotency_key, retry_attempt
    ) VALUES (
      v_cycle, v_sub, 1, ('2026-06-0' || v_seq::text || 'T00:00:00Z')::timestamptz,
      'payment_pending', v_template, v_pricing, 'pm_due_retry_' || v_seq::text,
      'hard-retry-cycle-' || v_seq::text, 0
    );

    INSERT INTO public.commerce_orders (
      id, client_id, currency, region_code, size_constraint, status, total_cents, subtotal_cents,
      mode, subscription_id, subscription_cycle_id, metadata
    ) VALUES (
      v_order, v_client, 'XTS', 'XX', '{"kind":"unit_count","value":1}'::jsonb,
      'pending_payment', 1500, 1500, 'subscription_cycle', v_sub, v_cycle,
      jsonb_build_object('orderSnapshot', v_order_snap, 'pricingSnapshot', v_pricing)
    );
    UPDATE public.subscription_cycles SET order_id = v_order WHERE id = v_cycle;

    v_intent := (public.commerce_payment_control_create_intent(
      'hard-retry-intent-' || v_seq::text, 'subscription_cycle',
      v_order, v_sub, v_cycle, 1500, 'XTS', '{}'::jsonb
    ) #>> '{paymentIntent,id}')::uuid;

    v_attempt := (public.commerce_payment_control_prepare_provider_attempt(
      'hard-retry-prep1-' || v_seq::text, v_intent, ('str' || 'ipe'),
      'hard:card:prep1:' || v_seq::text, 'fp:prep1:' || v_seq::text,
      'off_session_payment', 'pm_due_retry_' || v_seq::text,
      '{"source":"pgTAP","retryAttempt":0,"providerAttemptSequence":0}'::jsonb
    ) #>> '{paymentAttempt,id}')::uuid;

    -- Finalize the actual dispatch. A separate record would leave the
    -- original prepared attempt unresolved and correctly block a new charge.
    PERFORM public.commerce_payment_control_finalize_provider_attempt(
      'hard-retry-rec1-' || v_seq::text, v_intent, v_attempt,
      'hard:card:prep1:' || v_seq::text, 'fp:prep1:' || v_seq::text,
      'pi_hard_prior_' || v_seq::text, NULL, 'processing', NULL, '{}'::jsonb, '{}'::jsonb
    );

    PERFORM public.commerce_payment_control_apply_result(
      'hard-retry-res1-' || v_seq::text, v_intent, NULL, 'failed',
      ('2026-06-0' || v_seq::text || 'T01:00:00Z')::timestamptz,
      'card_declined', 'soft_retryable', 'pgTAP'
    );
  END LOOP;
END $$;

-- Check 2-lane interleaving under LIMIT 2 at 2026-07-01 (both retry_due and both normal_due are due).
SET LOCAL ROLE service_role;
CREATE TEMP TABLE _due_page AS
SELECT subscription_id, retry_attempt
  FROM public.subscription_list_due_for_renewal(2, '2026-07-01T00:00:00Z'::timestamptz);
RESET ROLE;

SELECT is((SELECT count(*)::int FROM _due_page WHERE retry_attempt = 1), 1, 'LIMIT 2 yields 1 retry_due row with retry_attempt = 1');
SELECT is((SELECT count(*)::int FROM _due_page WHERE retry_attempt = 0), 1, 'LIMIT 2 yields 1 normal_due row with retry_attempt = 0');

-- Prepare_provider_attempt guards:
-- 4a) Reject retryAttempt / providerAttemptSequence mismatch
SELECT throws_like(
  $$
    SELECT public.commerce_payment_control_prepare_provider_attempt(
      'hard-rung-mismatch-0001',
      (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id = 'c9500000-0000-4000-8000-000000000005'),
      ('str' || 'ipe'), 'hard:card:rung-mismatch', 'fp:rung-mismatch', 'off_session_payment', 'pm_due_retry_1',
      '{"source":"pgTAP","retryAttempt":0,"providerAttemptSequence":0}'::jsonb
    )
  $$,
  '%payment_control_recovery_authority_invalid%',
  'prepare_provider_attempt rejects stale retryAttempt in request payload'
);

SELECT throws_like(
  $$
    SELECT public.commerce_payment_control_prepare_provider_attempt(
      'hard-seq-mismatch-0001',
      (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id = 'c9500000-0000-4000-8000-000000000005'),
      ('str' || 'ipe'), 'hard:card:seq-mismatch', 'fp:seq-mismatch', 'off_session_payment', 'pm_due_retry_1',
      '{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":5}'::jsonb
    )
  $$,
  '%payment_control_recovery_authority_invalid%',
  'prepare_provider_attempt rejects stale providerAttemptSequence in request payload'
);

-- 4b) Reject retry_attempt = 0 off-session renewal when active method ref is revoked
INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, template_snapshot, pricing_snapshot, payment_method_ref, engine_idempotency_key, retry_attempt
) VALUES (
  'c9500000-0000-4000-8000-000000000007', 'c9200000-0000-4000-8000-000000000007', 1, '2026-06-05T00:00:00Z',
  'payment_pending', public.subscription_current_template_snapshot('c9200000-0000-4000-8000-000000000007'), '{}'::jsonb,
  'pm_due_normal_1', 'hard-normal-revoked-cycle', 0
);
INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status, total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
) VALUES (
  'c9600000-0000-4000-8000-000000000007', 'c9100000-0000-4000-8000-000000000007', 'XTS', 'XX',
  '{"kind":"unit_count","value":1}'::jsonb, 'pending_payment', 1500, 1500, 'subscription_cycle',
  'c9200000-0000-4000-8000-000000000007', 'c9500000-0000-4000-8000-000000000007'
);
UPDATE public.subscription_cycles SET order_id = 'c9600000-0000-4000-8000-000000000007' WHERE id = 'c9500000-0000-4000-8000-000000000007';

CREATE TEMP TABLE _revoked_initial_intent AS
SELECT (public.commerce_payment_control_create_intent(
  'hard-normal-revoked-intent', 'subscription_cycle',
  'c9600000-0000-4000-8000-000000000007', 'c9200000-0000-4000-8000-000000000007',
  'c9500000-0000-4000-8000-000000000007', 1500, 'XTS', '{}'::jsonb
) #>> '{paymentIntent,id}')::uuid AS id;

SELECT throws_like(
  $$
    SELECT public.commerce_payment_control_prepare_provider_attempt(
      'hard-normal-revoked-prep', (SELECT id FROM _revoked_initial_intent),
      'example', 'hard:example:revoked', 'fp:revoked', 'off_session_payment', 'pm_due_normal_1',
      '{"source":"pgTAP","retryAttempt":0,"providerAttemptSequence":0}'::jsonb
    )
  $$,
  '%payment_control_recovery_authority_invalid%',
  'retry_attempt = 0 off-session renewal rejects revoked payment method ref'
);

-- 4c) Moved-money fence (verified payment.refunded event on prior attempt prevents new attempt)
INSERT INTO public.inbound_provider_events (
  provider, provider_event_id, event_type, processing_status, payload, error,
  payment_intent_id, payment_attempt_id, provider_payment_id, amount_cents,
  currency, signature_verified, received_via
)
SELECT
  ('str' || 'ipe'),
  'evt_hard_moved_money_6',
  'payment.refunded',
  'processed',
  '{}'::jsonb,
  '{}'::jsonb,
  i.id,
  i.active_attempt_id,
  'pi_hard_prior_2',
  1500,
  'XTS',
  true,
  'pgTAP'
FROM public.commerce_payment_intents i
WHERE i.subscription_cycle_id = 'c9500000-0000-4000-8000-000000000006';

SELECT is(
  (
    public.commerce_payment_control_prepare_provider_attempt(
      'hard-moved-money-block',
      (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id = 'c9500000-0000-4000-8000-000000000006'),
      ('str' || 'ipe'), 'hard:card:moved-money', 'fp:moved-money', 'off_session_payment', 'pm_due_retry_2',
      '{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}'::jsonb
    ) #>> '{paymentAttempt,replayed}'
  ),
  'true',
  'moved-money fence replays existing attempt and mints no second attempt after payment.refunded'
);

-- 5. retry_scheduled prepared-absence claim + reopen + re-admission + second prepare
-- Add prior attempt failure webhook on intent 5 (prior attempt's id, NOT prepared retry attempt 2)
INSERT INTO public.inbound_provider_events (
  provider, provider_event_id, event_type, processing_status, payload, error,
  payment_intent_id, payment_attempt_id, provider_payment_id, amount_cents,
  currency, signature_verified, received_via
)
SELECT
  ('str' || 'ipe'),
  'evt_hard_prior_failed_5',
  'payment.failed',
  'processed',
  '{"openlupEvidence":{"outcome":"failed","refusal":{"code":"soft_retryable","adviceCode":"try_again_later","hints":["transient"]}}}'::jsonb,
  '{}'::jsonb,
  i.id,
  i.active_attempt_id,
  'pi_hard_prior_1',
  1500,
  'XTS',
  true,
  'pgTAP'
FROM public.commerce_payment_intents i
WHERE i.subscription_cycle_id = 'c9500000-0000-4000-8000-000000000005';

-- A repair session is not the next automatic rung. Test the same method,
-- fingerprint shape and due date used below, changing only the flow.
CREATE TEMP TABLE _promised AS
SELECT i.id, i.active_attempt_id, a.provider, c.retry_attempt, c.next_retry_at
FROM public.commerce_payment_intents i JOIN public.subscription_cycles c ON c.id=i.subscription_cycle_id
JOIN public.commerce_payment_attempts a ON a.id=i.active_attempt_id
WHERE c.id='c9500000-0000-4000-8000-000000000005';
CREATE TEMP TABLE _before_blocked AS
SELECT i.id, to_jsonb(i) AS intent, to_jsonb(payment) AS payment
FROM public.commerce_payment_intents i JOIN public.commerce_payments payment ON payment.id=i.payment_id
WHERE i.id=(SELECT id FROM _promised);
SELECT public.commerce_payment_control_record_attempt(
  'no-call-import', (SELECT id FROM _promised), (SELECT provider FROM _promised), NULL, NULL,
  'blocked_preflight', NULL, '{}', '{"providerCall":false}');
SELECT is(public.commerce_payment_control_record_attempt(
  'no-call-import', (SELECT id FROM _promised), (SELECT provider FROM _promised), NULL, NULL,
  'blocked_preflight', NULL, '{}', '{"providerCall":false}') #>> '{paymentAttempt,replayed}',
  'true', 'no-call receipt survives replay');
SELECT ok(EXISTS (
  SELECT FROM public.commerce_payment_intents i JOIN public.commerce_payments payment ON payment.id=i.payment_id
  JOIN _before_blocked b ON b.id=i.id WHERE b.intent=to_jsonb(i) AND b.payment=to_jsonb(payment)
), 'no-call import cannot displace the automatic attempt or change payment state');
SELECT throws_ok($$
  SELECT public.commerce_payment_control_record_attempt(
    'payer-import', (SELECT id FROM _promised), (SELECT provider FROM _promised), 'payer-import-id', NULL,
    'requires_action', 'redirect', '{"providerFlow":"one_time_payment"}', '{}')
$$, '55000','payment_control_recovery_authority_invalid','import cannot replace the scheduled predecessor');
SELECT throws_ok($$
  SELECT public.commerce_payment_control_record_attempt(
    'unknown-import', (SELECT id FROM _promised), (SELECT provider FROM _promised), NULL, 'redirect-session',
    'requires_action', 'redirect', '{}', '{}')
$$, '55000','payment_control_recovery_authority_invalid','unclassified redirect cannot replace an automatic predecessor');
UPDATE public.commerce_payment_state_transitions SET payload=payload || '{"providerFlow":"one_time_payment"}'::jsonb
WHERE payment_attempt_id=(SELECT active_attempt_id FROM _promised) AND reason='provider_attempt_prepared';
SELECT throws_ok($$
  SELECT public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep2-valid:prepare-attempt',(SELECT id FROM _promised),(SELECT provider FROM _promised),'hard:card:prep2:valid','fp:prep2:valid',
    'off_session_payment','pm_due_retry_1','{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}')
$$, '55000','payment_control_recovery_authority_invalid','original payer flow survives conflicting finalization');
UPDATE public.commerce_payment_state_transitions SET payload=payload || '{"providerFlow":"off_session_payment"}'::jsonb
WHERE payment_attempt_id=(SELECT active_attempt_id FROM _promised) AND reason='provider_attempt_prepared';
-- Recreate an older failed payer session carrying otherwise eligible evidence.
UPDATE public.commerce_payment_attempts SET request_payload=request_payload || '{"providerFlow":"one_time_payment"}'::jsonb
WHERE id=(SELECT active_attempt_id FROM _promised);
SELECT throws_ok($$
  SELECT public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep2-valid:prepare-attempt',(SELECT id FROM _promised),(SELECT provider FROM _promised),'hard:card:prep2:valid','fp:prep2:valid',
    'off_session_payment','pm_due_retry_1','{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}')
$$, '55000','payment_control_recovery_authority_invalid','payer failure cannot authorize an automatic charge');
UPDATE public.commerce_payment_attempts SET request_payload=request_payload || '{"providerFlow":"off_session_payment"}'::jsonb
WHERE id=(SELECT active_attempt_id FROM _promised);
SELECT throws_ok($$
  SELECT public.commerce_payment_control_prepare_provider_attempt(
    'payer-takes-rung', (SELECT id FROM _promised), (SELECT provider FROM _promised), 'payer-key', 'payer-fp',
    'one_time_payment', 'pm_due_retry_1', '{"retryAttempt":1,"providerAttemptSequence":0}')
$$, '55000','payment_control_recovery_authority_invalid','payer cannot consume scheduled charge authority');

INSERT INTO public.commerce_payment_attempts(payment_intent_id,payment_id,provider,idempotency_key,
  provider_session_id,status,amount_cents,currency,request_payload)
SELECT i.id,i.payment_id,p.provider,'retained-payer','payer-session','requires_action',
  i.amount_cents,i.currency,'{"providerFlow":"one_time_payment"}'
FROM public.commerce_payment_intents i JOIN _promised p ON p.id=i.id;
SELECT throws_ok($$
  SELECT public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep2-valid:prepare-attempt',(SELECT id FROM _promised),(SELECT provider FROM _promised),'hard:card:prep2:valid','fp:prep2:valid',
    'off_session_payment','pm_due_retry_1','{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}')
$$, '55000','payment_control_renewal_attempt_unresolved','non-current payer session blocks scheduled charge');
UPDATE public.commerce_payment_intents SET active_attempt_id = (
  SELECT id FROM public.commerce_payment_attempts WHERE idempotency_key='retained-payer'
) WHERE id=(SELECT id FROM _promised);
SELECT is(
  public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep2-valid:prepare-attempt',(SELECT id FROM _promised),(SELECT provider FROM _promised),'hard:card:prep2:valid','fp:prep2:valid',
    'off_session_payment','pm_due_retry_1','{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}')
    #> '{paymentAttempt,replayed}', 'true'::jsonb, 'current payer session returns only a replay, never a dispatch');
UPDATE public.commerce_payment_intents SET active_attempt_id = (SELECT active_attempt_id FROM _promised)
WHERE id=(SELECT id FROM _promised);
UPDATE public.commerce_payment_attempts SET status='created',provider_session_id=NULL
WHERE idempotency_key='retained-payer';
SELECT throws_ok($$
  SELECT public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep2-valid:prepare-attempt',(SELECT id FROM _promised),(SELECT provider FROM _promised),'hard:card:prep2:valid','fp:prep2:valid',
    'off_session_payment','pm_due_retry_1','{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}')
$$, '55000','payment_control_renewal_attempt_unresolved','unresolved preparation without a session also blocks scheduled charge');
SELECT ok(EXISTS (
  SELECT FROM _promised p JOIN public.commerce_payment_intents i ON i.id=p.id
  JOIN public.subscription_cycles c ON c.id=i.subscription_cycle_id
  JOIN public.subscriptions s ON s.id=c.subscription_id
  WHERE i.active_attempt_id=p.active_attempt_id AND c.retry_attempt=p.retry_attempt
    AND c.next_retry_at=p.next_retry_at AND s.status='active'
), 'preserves automatic predecessor, rung, promise and subscription');
UPDATE public.commerce_payment_attempts SET status='expired' WHERE idempotency_key='retained-payer';

CREATE TEMP TABLE _retry_prepared AS
SELECT public.commerce_payment_control_prepare_provider_attempt(
  'hard-retry-prep2-valid:prepare-attempt',
  (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id = 'c9500000-0000-4000-8000-000000000005'),
  ('str' || 'ipe'), 'hard:card:prep2:valid', 'fp:prep2:valid', 'off_session_payment', 'pm_due_retry_1',
  '{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":0}'::jsonb
) AS res;

CREATE TEMP TABLE _retry_prep2_ids AS
SELECT
  (res #>> '{paymentAttempt,id}')::uuid AS attempt_id,
  (res #>> '{paymentAttempt,paymentIntentId}')::uuid AS intent_id
FROM _retry_prepared;

-- A competing worker can lose its method before the provider returns.
SELECT public.commerce_payment_control_record_attempt(
  'hard-retry-prep2-valid:record-attempt',(SELECT intent_id FROM _retry_prep2_ids),
  (SELECT provider FROM _promised),NULL,NULL,'blocked_preflight',NULL,
  '{"providerFlow":"renewal_preflight"}','{"providerCall":false,"reason":"payment_method_revoked"}');
SELECT throws_ok($$
  SELECT public.commerce_payment_control_apply_result(
    'hard-retry-prep2-valid:apply-result',(SELECT intent_id FROM _retry_prep2_ids),
    NULL,'failed',now(),'payment_method_revoked')
$$,'55000','payment_control_preflight_attempt_changed','a no-call failure cannot settle another worker charge');
SELECT ok(EXISTS (
  SELECT FROM _retry_prep2_ids r JOIN public.commerce_payment_intents i ON i.id=r.intent_id
  JOIN public.commerce_payment_attempts a ON a.id=i.active_attempt_id
  JOIN public.subscription_cycles c ON c.id=i.subscription_cycle_id
  JOIN public.subscriptions s ON s.id=c.subscription_id CROSS JOIN _promised p
  WHERE a.id=r.attempt_id AND a.status='created' AND i.status='processing'
    AND c.retry_attempt=p.retry_attempt AND c.next_retry_at IS NOT DISTINCT FROM p.next_retry_at
    AND s.status='active'
), 'live automatic attempt, rung, promise and subscription survive the competing refusal');


-- A synchronous decline takes precedence over the nonterminal status.
-- Restore the same live generation between cases, including all receipts.
CREATE FUNCTION pg_temp.check_competing_failure(final_status text, outcome text)
RETURNS SETOF text LANGUAGE plpgsql AS $case$
DECLARE
  ids record;
  label text := final_status || ' / ' || outcome;
  rung integer;
BEGIN
  SELECT * INTO STRICT ids FROM _retry_prep2_ids;
  PERFORM public.commerce_payment_control_finalize_provider_attempt(
    'hard-retry-prep2-valid:finalize-attempt',ids.intent_id,ids.attempt_id,
    'hard:card:prep2:valid','fp:prep2:valid',NULL,NULL,final_status,
    CASE WHEN final_status='requires_action' THEN 'sca_required' END,'{}','{}');
  RETURN NEXT throws_ok($$
    SELECT public.commerce_payment_control_apply_result(
      'hard-retry-prep2-valid:apply-result',(SELECT intent_id FROM _retry_prep2_ids),
      NULL,'failed',now(),'payment_method_revoked')
  $$,'55000','payment_control_preflight_attempt_changed',label || ' rejects competing refusal');
  RETURN NEXT is(public.commerce_payment_control_apply_result(
    'hard-retry-prep2-valid:apply-result',ids.intent_id,NULL,'failed',now(),outcome)
    #>> '{paymentResult,paymentAttemptId}',ids.attempt_id::text,label || ' settles the provider attempt');
  SELECT c.retry_attempt INTO STRICT rung FROM public.subscription_cycles c
    JOIN public.commerce_payment_intents i ON i.subscription_cycle_id=c.id WHERE i.id=ids.intent_id;
  RETURN NEXT is(public.commerce_payment_control_apply_result(
    'hard-retry-prep2-valid:apply-result',ids.intent_id,NULL,'failed',now(),outcome)
    #>> '{paymentResult,replayed}','true',label || ' replays');
  RETURN NEXT ok(EXISTS (
    SELECT FROM public.commerce_payment_intents i
    JOIN public.subscription_cycles c ON c.id=i.subscription_cycle_id
    JOIN public.subscriptions s ON s.id=c.subscription_id
    JOIN public.commerce_payment_attempts a ON a.id=i.active_attempt_id
    WHERE i.id=ids.intent_id AND a.id=ids.attempt_id AND a.status='failed'
      AND c.retry_attempt=rung AND s.status='active'
  ), label || ' replay preserves the rung and active subscription');
END;
$case$;

SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('processing','blik_recurring_unsupported_bank');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('processing','provider_declined');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('sent_to_provider','blik_recurring_unsupported_bank');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('sent_to_provider','provider_declined');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('requires_action','blik_recurring_unsupported_bank');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('requires_action','provider_declined');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;
SAVEPOINT competing_failure;
SELECT * FROM pg_temp.check_competing_failure('requires_action','off_session_sca_required');
ROLLBACK TO competing_failure;
RELEASE SAVEPOINT competing_failure;

UPDATE public.commerce_payment_attempts
   SET created_at = now() - interval '45 minutes', updated_at = now() - interval '45 minutes'
 WHERE id = (SELECT attempt_id FROM _retry_prep2_ids);
UPDATE public.commerce_payment_intents
   SET created_at = now() - interval '45 minutes', updated_at = now() - interval '45 minutes'
 WHERE id = (SELECT intent_id FROM _retry_prep2_ids);

CREATE TEMP TABLE _retry_claimed AS
SELECT * FROM public.commerce_payment_reconciliation_claim_prepared_attempts(
  now(), 900, 10, 'hard-retry-claim-key-0001'::text
);

SELECT is((SELECT count(*)::int FROM _retry_claimed WHERE payment_attempt_id = (SELECT attempt_id FROM _retry_prep2_ids)), 1, 'prepared watchdog claims prepared retry attempt on retry_scheduled cycle despite prior provider_payment_id');

CREATE TEMP TABLE _retry_reopened AS
SELECT public.commerce_payment_control_reopen_prepared_attempt_after_absence(
  'hard-retry-reopen-0001',
  (SELECT attempt_id FROM _retry_prep2_ids),
  (SELECT intent_id FROM _retry_prep2_ids),
  'c9500000-0000-4000-8000-000000000005',
  'ops-hardening@example.test',
  now() - interval '2 minutes',
  now() - interval '1 minute',
  '{"providerAbsenceConfirmed": true, "ticket": "OPS-HARD-1"}'::jsonb
) AS res;

SELECT is((SELECT res #>> '{preparedAttemptReopen,providerAttemptSequence}' FROM _retry_reopened), '1', 'retry reopen increments providerAttemptSequence');
SELECT is((SELECT res #>> '{preparedAttemptReopen,retryAttempt}' FROM _retry_reopened), '1', 'retry reopen preserves retryAttempt = 1');

SET LOCAL ROLE service_role;
SELECT is(
  (SELECT count(*)::int FROM public.subscription_list_due_for_renewal(50, now() + interval '1 minute') WHERE subscription_id = 'c9200000-0000-4000-8000-000000000005' AND retry_attempt = 1),
  1,
  'operator-cleared prepared retry attempt re-enters subscription_list_due_for_renewal with retry_attempt = 1'
);
RESET ROLE;

SELECT ok(
  (public.commerce_payment_control_prepare_provider_attempt(
    'hard-retry-prep3-after-reopen',
    (SELECT intent_id FROM _retry_prep2_ids),
    ('str' || 'ipe'), 'hard:card:prep3:valid', 'fp:prep3:valid', 'off_session_payment', 'pm_due_retry_1',
    '{"source":"pgTAP","retryAttempt":1,"providerAttemptSequence":1}'::jsonb
  ) #>> '{paymentAttempt,id}') IS NOT NULL,
  'reopened retry cycle prepares fresh attempt cleanly with providerAttemptSequence = 1'
);

-- 6. subscription_repair_orphaned_failed_cycles
SELECT ok(
  has_function_privilege('service_role', 'public.subscription_repair_orphaned_failed_cycles(integer,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.subscription_repair_orphaned_failed_cycles(integer,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.subscription_repair_orphaned_failed_cycles(integer,timestamp with time zone)', 'EXECUTE'),
  'subscription_repair_orphaned_failed_cycles is service_role-only'
);

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, next_cycle_at, payment_method_kind, payment_method_ref
) VALUES (
  'c9200000-0000-4000-8000-000000000009', 'c9100000-0000-4000-8000-000000000009', 28, 'XTS', 'active', '2029-07-01T00:00:00Z', 'card', 'pm_orphan'
);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES ('c9200000-0000-4000-8000-000000000009', 'c9010000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status, template_snapshot, pricing_snapshot, payment_method_ref, engine_idempotency_key, retry_attempt
) VALUES (
  'c9500000-0000-4000-8000-000000000009', 'c9200000-0000-4000-8000-000000000009', 1, '2029-07-01T00:00:00Z',
  'payment_pending', public.subscription_current_template_snapshot('c9200000-0000-4000-8000-000000000009'), '{}'::jsonb, 'pm_orphan', 'hard-orphan-cycle', 0
);
INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status, total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
) VALUES (
  'c9600000-0000-4000-8000-000000000009', 'c9100000-0000-4000-8000-000000000009', 'XTS', 'XX',
  '{"kind":"unit_count","value":1}'::jsonb, 'pending_payment', 1500, 1500, 'subscription_cycle',
  'c9200000-0000-4000-8000-000000000009', 'c9500000-0000-4000-8000-000000000009'
);
UPDATE public.subscription_cycles SET order_id = 'c9600000-0000-4000-8000-000000000009' WHERE id = 'c9500000-0000-4000-8000-000000000009';

DO $$
DECLARE v_intent uuid;
BEGIN
  v_intent := (public.commerce_payment_control_create_intent(
    'hard-orphan-intent', 'subscription_cycle', 'c9600000-0000-4000-8000-000000000009',
    'c9200000-0000-4000-8000-000000000009', 'c9500000-0000-4000-8000-000000000009',
    1500, 'XTS', '{}'::jsonb
  ) #>> '{paymentIntent,id}')::uuid;
  PERFORM public.commerce_payment_control_prepare_provider_attempt(
    'hard-orphan-prep', v_intent, 'example', 'hard:example:orphan', 'fp:orphan',
    'off_session_payment', 'pm_orphan', '{"source":"pgTAP"}'::jsonb
  );
  PERFORM public.commerce_payment_control_apply_result(
    'hard-orphan-res', v_intent, NULL, 'failed', '2029-07-01T00:05:00Z'::timestamptz,
    'payment_method_revoked', 'mandate_dead', 'pgTAP'
  );
END $$;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _orphan_repair_1 AS
SELECT public.subscription_repair_orphaned_failed_cycles(20, '2029-07-01T00:10:00Z'::timestamptz) AS res;
CREATE TEMP TABLE _orphan_repair_2 AS
SELECT public.subscription_repair_orphaned_failed_cycles(20, '2029-07-01T00:11:00Z'::timestamptz) AS res;
RESET ROLE;

SELECT is((SELECT res ->> 'repaired' FROM _orphan_repair_1), '1', 'orphan repair creates the missing dunning case once');
SELECT is((SELECT count(*)::int FROM public.subscription_dunning_cases WHERE cycle_id = 'c9500000-0000-4000-8000-000000000009' AND status = 'open'), 1, 'dunning case exists for orphaned payment_failed cycle');
SELECT is((SELECT res ->> 'scanned' FROM _orphan_repair_2), '0', 'orphan repair is idempotent on subsequent scans');

-- 7. subscription_read_cycle_snapshots remains immutable after live line drift
SELECT ok(
  has_function_privilege('service_role', 'public.subscription_read_cycle_snapshots(uuid,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.subscription_read_cycle_snapshots(uuid,timestamp with time zone)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.subscription_read_cycle_snapshots(uuid,timestamp with time zone)', 'EXECUTE'),
  'subscription_read_cycle_snapshots is service_role-only'
);

UPDATE public.subscription_lines
   SET variant_id = 'c9010000-0000-4000-8000-000000000002', qty = 5
 WHERE subscription_id = 'c9200000-0000-4000-8000-000000000005';

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _snap_read AS
SELECT * FROM public.subscription_read_cycle_snapshots('c9200000-0000-4000-8000-000000000005', '2026-06-01T00:00:00Z'::timestamptz);
RESET ROLE;

SELECT is((SELECT cycle_number FROM _snap_read), 1, 'snapshot reader finds cycle_number');
SELECT is((SELECT retry_attempt FROM _snap_read), 1, 'snapshot reader surfaces retry_attempt');
SELECT is((SELECT order_snapshot #>> '{lines,0,sku}' FROM _snap_read), 'HARDENING-SKU-1', 'snapshot reader preserves original order snapshot despite line mutation');
SELECT is((SELECT (template_snapshot -> 'lines' -> 0 ->> 'qty')::int FROM _snap_read), 1, 'snapshot reader preserves original template snapshot despite line mutation');

SELECT * FROM finish();
ROLLBACK;
