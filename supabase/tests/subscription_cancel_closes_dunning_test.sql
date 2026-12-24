-- pgTAP: customer cancellation atomically terminates an open dunning journey.

BEGIN;

-- This isolated fixture states its failed-attempt evidence explicitly. Real applied
-- events take precedence; ambiguous fixture evidence fails instead of guessing.
CREATE FUNCTION pg_temp.fixture_failed_attempt(intent uuid, cycle uuid, rung integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_catalog AS $$
DECLARE attempt uuid; matches integer;
BEGIN
  IF cycle IS NULL THEN RETURN NULL; END IF;
  SELECT min(payload->>'paymentAttemptId')::uuid, count(DISTINCT payload->>'paymentAttemptId')
    INTO attempt, matches FROM public.subscription_events
    WHERE cycle_id=cycle AND payload->>'paymentIntentId'=intent::text
      AND payload->>'retryAttempt'=rung::text AND payload->>'source'='payment.control.v0'
      AND event_type IN ('subscription.retry_scheduled','subscription.payment_failed');
  IF matches=1 THEN RETURN attempt; END IF;
  IF matches>1 THEN RAISE EXCEPTION 'conflicting fixture failure evidence'; END IF;
  INSERT INTO public.commerce_payment_attempts(payment_intent_id,payment_id,provider,idempotency_key,status,amount_cents,currency)
    SELECT id,payment_id,'example','fixture-failure:'||cycle||':'||rung,'failed',amount_cents,currency
      FROM public.commerce_payment_intents WHERE id=intent RETURNING id INTO attempt;
  UPDATE public.commerce_payment_attempts SET failure_class='soft_retryable' WHERE id=attempt;
  UPDATE public.commerce_payment_intents SET active_attempt_id=attempt,status='failed' WHERE id=intent;
  INSERT INTO public.subscription_events(subscription_id,cycle_id,event_type,occurred_at,payload)
    SELECT subscription_id,id,CASE WHEN next_retry_at IS NULL THEN 'subscription.payment_failed' ELSE 'subscription.retry_scheduled' END,coalesce(next_retry_at-interval '24 hours',now()),
      jsonb_build_object('nextRetryAt',next_retry_at,'paymentIntentId',intent,'paymentAttemptId',attempt,'retryAttempt',rung,'source','payment.control.v0')
      FROM public.subscription_cycles WHERE id=cycle;
  RETURN attempt;
END;
$$;
GRANT EXECUTE ON FUNCTION pg_temp.fixture_failed_attempt(uuid,uuid,integer) TO service_role;

SELECT plan(28);

INSERT INTO auth.users (id)
VALUES ('ca000000-0000-4000-8000-000000000001');

INSERT INTO public.clients (id, email, auth_user_id)
VALUES (
  'ca100000-0000-4000-8000-000000000001',
  'cancel-dunning@example.invalid',
  'ca000000-0000-4000-8000-000000000001'
);

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, started_at, next_cycle_at,
  payment_method_ref, payment_method_kind
)
VALUES (
  'ca200000-0000-4000-8000-000000000001',
  'ca100000-0000-4000-8000-000000000001',
  30, 'PLN', 'active',
  '2026-06-01T00:00:00Z', '2026-08-01T00:00:00Z',
  'pm_cancel_dunning', 'card'
);

-- This subscription is cancelled and then reactivated (cancelled -> active),
-- which trg_subscription_guard_active_requires_lines (20260801120100) rejects for
-- a line-less subscription. Cancellation never deletes subscription_lines in
-- production, so a real reactivation always has its template.
INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('ca400000-0000-4000-8000-000000000001', 'cancel-dunning-product', 'Cancel Dunning Product', 'active');
INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, status, net_weight_g, kcal_per_unit)
VALUES ('ca500000-0000-4000-8000-000000000001', 'ca400000-0000-4000-8000-000000000001', 'CANCEL-DUNNING-SKU', 'Cancel Dunning SKU', 'dog', 'active', 400, 350);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
VALUES ('ca200000-0000-4000-8000-000000000001', 'ca500000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.subscription_cycles (
  id, subscription_id, cycle_number, scheduled_at, status,
  engine_idempotency_key, retry_attempt, next_retry_at
)
VALUES (
  'ca300000-0000-4000-8000-000000000001',
  'ca200000-0000-4000-8000-000000000001',
  2, '2026-07-20T00:00:00Z', 'retry_scheduled',
  'cancel-dunning-cycle', 1, '2026-08-01T00:00:00Z'
);

INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status,
  total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
)
VALUES (
  'ca400000-0000-4000-8000-000000000001',
  'ca100000-0000-4000-8000-000000000001',
  'PLN', 'PL', '{"kind":"feeding_days","value":30}'::jsonb,
  'pending_payment', 12999, 12999, 'subscription_cycle',
  'ca200000-0000-4000-8000-000000000001',
  'ca300000-0000-4000-8000-000000000001'
);

CREATE TEMP TABLE _cancel_dunning_intent AS
SELECT (public.commerce_payment_control_create_intent(
  'cancel-dunning-intent',
  'subscription_cycle',
  'ca400000-0000-4000-8000-000000000001',
  'ca200000-0000-4000-8000-000000000001',
  'ca300000-0000-4000-8000-000000000001',
  12999,
  'PLN',
  '{}'::jsonb
) -> 'paymentIntent' ->> 'id')::uuid AS intent_id;

SELECT public.subscription_handle_payment_failure_dunning(
  'cancel-dunning-open',
  'ca300000-0000-4000-8000-000000000001',
  'ca200000-0000-4000-8000-000000000001',
  'ca400000-0000-4000-8000-000000000001',
  (SELECT intent_id FROM _cancel_dunning_intent),
  1,
  '2026-08-01T00:00:00Z'::timestamptz,
  'card_declined',
  '2026-07-20T12:00:00Z'::timestamptz
, NULL, pg_temp.fixture_failed_attempt((SELECT intent_id FROM _cancel_dunning_intent), 'ca300000-0000-4000-8000-000000000001', 1));

CREATE TEMP TABLE _cancel_dunning_case AS
SELECT id
  FROM public.subscription_dunning_cases
 WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001'
   AND status = 'open';

UPDATE public.subscription_payment_recovery_tokens
   SET token_hash = encode(sha256(convert_to('cancel-dunning-raw-token', 'UTF8')), 'hex')
 WHERE case_id = (SELECT id FROM _cancel_dunning_case)
   AND used_at IS NULL;

INSERT INTO public.commerce_payment_method_refs(id,client_id,subscription_id,provider_kind,method_kind,provider_customer_ref,provider_method_ref,status,active,consent_snapshot)
SELECT 'ca600000-0000-4000-8000-000000000001', client_id, id,
  'stripe',
  payment_method_kind, 'cus_cancel_dunning', payment_method_ref, 'active', true, '{}'
FROM public.subscriptions WHERE id='ca200000-0000-4000-8000-000000000001';

SELECT public.commerce_payment_control_prepare_provider_attempt(
  'cancel-dunning-active-attempt',
  (SELECT intent_id FROM _cancel_dunning_intent),
  (SELECT provider_kind FROM public.commerce_payment_method_refs WHERE id='ca600000-0000-4000-8000-000000000001'),
  'cancel-dunning-provider-key',
  'cancel-dunning-request-fingerprint',
  'off_session_payment',
  'pm_cancel_dunning',
  '{}'::jsonb
);

CREATE TEMP TABLE _cancel_dunning_attempt AS
SELECT active_attempt_id AS attempt_id
  FROM public.commerce_payment_intents
 WHERE id = (SELECT intent_id FROM _cancel_dunning_intent);

-- The aggregate fence must inspect every nonterminal attempt, not trust a
-- potentially stale denormalized active pointer.
UPDATE public.commerce_payment_intents
   SET active_attempt_id = NULL
 WHERE id = (SELECT intent_id FROM _cancel_dunning_intent);

SELECT throws_ok(
  $q$
    SELECT public.customer_self_service_apply_subscription_action(
      'ca000000-0000-4000-8000-000000000001',
      'cancel-dunning-blocked-action',
      'ca200000-0000-4000-8000-000000000001',
      'cancel',
      '{"reason":"customer_cancelled"}'::jsonb,
      '2026-07-21T08:59:00Z'::timestamptz
    )
  $q$,
  'customer_self_service_payment_blocked',
  'cancel is blocked while any renewal provider attempt is nonterminal'
);

SELECT is(
  (SELECT status FROM public.subscriptions WHERE id = 'ca200000-0000-4000-8000-000000000001'),
  'active',
  'blocked cancellation leaves the subscription active'
);

SELECT is(
  (SELECT status FROM public.subscription_dunning_cases WHERE id = (SELECT id FROM _cancel_dunning_case)),
  'open',
  'blocked cancellation does not partially close dunning'
);

UPDATE public.commerce_payment_intents
   SET active_attempt_id = (SELECT attempt_id FROM _cancel_dunning_attempt)
 WHERE id = (SELECT intent_id FROM _cancel_dunning_intent);

UPDATE public.commerce_payment_attempts payment_attempt
   SET status = 'failed',
       failure_reason = 'test_terminalized_before_cancel',
       updated_at = '2026-07-21T08:59:30Z'::timestamptz
  FROM public.commerce_payment_intents payment_intent
 WHERE payment_intent.id = (SELECT intent_id FROM _cancel_dunning_intent)
   AND payment_attempt.id = payment_intent.active_attempt_id;

INSERT INTO public.subscription_pause_windows (subscription_id,pause_preset,starts_at,resumed_at,idempotency_key)
VALUES ('ca200000-0000-4000-8000-000000000001','indefinite','2026-07-21T08:59:00Z','2026-07-21T08:59:00Z',
  'cancel-dunning-pause-history');

CREATE TEMP VIEW _cancel_dunning_rows AS
SELECT jsonb_build_object(
  'subscription', (SELECT to_jsonb(s) FROM public.subscriptions s WHERE s.id='ca200000-0000-4000-8000-000000000001'),
  'windows', (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM public.subscription_pause_windows w WHERE w.subscription_id='ca200000-0000-4000-8000-000000000001'),
  'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.subscription_events e WHERE e.subscription_id='ca200000-0000-4000-8000-000000000001'),
  'cycles', (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM public.subscription_cycles c WHERE c.subscription_id='ca200000-0000-4000-8000-000000000001'),
  'orders', (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.commerce_orders o WHERE o.subscription_id='ca200000-0000-4000-8000-000000000001'),
  'intents', (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.commerce_payment_intents i WHERE i.subscription_id='ca200000-0000-4000-8000-000000000001'),
  'reservations', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.inventory_reservations r WHERE r.subscription_cycle_id='ca300000-0000-4000-8000-000000000001'),
  'case', (SELECT to_jsonb(c) FROM public.subscription_dunning_cases c WHERE c.id=(SELECT id FROM _cancel_dunning_case)),
  'tokens', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.subscription_payment_recovery_tokens t WHERE t.case_id=(SELECT id FROM _cancel_dunning_case)),
  'notifications', (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM public.subscription_dunning_notifications n WHERE n.case_id=(SELECT id FROM _cancel_dunning_case))
) AS snapshot;
CREATE TEMP TABLE _cancel_dunning_before AS SELECT * FROM _cancel_dunning_rows;
SELECT throws_ok($test$
  DO $$ BEGIN
    PERFORM public.customer_self_service_apply_subscription_action(
      'ca000000-0000-4000-8000-000000000001', 'cancel-dunning-stale-cancel',
      'ca200000-0000-4000-8000-000000000001', 'cancel', '{}', '2026-07-21T08:58:00Z');
    RAISE EXCEPTION 'unexpected_cancel';
  END $$;
$test$, 'P0001', 'customer_self_service_invalid_pause_request_clock', 'stale cancel refuses before dunning cleanup');
SELECT is((SELECT snapshot FROM _cancel_dunning_rows), (SELECT snapshot FROM _cancel_dunning_before),
  'stale cancel preserves the subscription, payment, renewal and recovery rows');

SELECT lives_ok(
  $q$
    SELECT public.customer_self_service_apply_subscription_action(
      'ca000000-0000-4000-8000-000000000001',
      'cancel-dunning-customer-action',
      'ca200000-0000-4000-8000-000000000001',
      'cancel',
      '{"reason":"customer_cancelled"}'::jsonb,
      '2026-07-21T09:00:00Z'::timestamptz
    )
  $q$,
  'customer can cancel while dunning is open'
);

SELECT is(
  (SELECT status FROM public.subscriptions WHERE id = 'ca200000-0000-4000-8000-000000000001'),
  'cancelled',
  'canonical self-service mutation cancels the subscription'
);

SELECT is(
  (SELECT status FROM public.subscription_dunning_cases WHERE id = (SELECT id FROM _cancel_dunning_case)),
  'cancelled',
  'open dunning case is terminalized as cancelled, not falsely recovered'
);

SELECT throws_ok(
  $q$
    SELECT public.commerce_payment_control_prepare_provider_attempt(
      'cancel-dunning-attempt-after-cancel',
      (SELECT intent_id FROM _cancel_dunning_intent),
      'stripe',
      'cancel-dunning-provider-after-cancel',
      'cancel-dunning-fingerprint-after-cancel',
      'off_session_payment',
      'pm_after_cancel',
      '{}'::jsonb
    )
  $q$,
  'payment_control_provider_attempt_prepare_intent_not_retryable',
  'a confirmed cancellation leaves no retryable payment intent'
);

SELECT is(
  (SELECT status FROM public.subscription_cycles WHERE id = 'ca300000-0000-4000-8000-000000000001'),
  'cancelled',
  'the failed renewal cycle is terminalized with the subscription'
);

SELECT is(
  (SELECT next_retry_at FROM public.subscription_cycles WHERE id = 'ca300000-0000-4000-8000-000000000001'),
  NULL,
  'the cancelled cycle cannot become due after reactivation'
);

SELECT is(
  (SELECT status FROM public.commerce_orders WHERE id = 'ca400000-0000-4000-8000-000000000001'),
  'cancelled',
  'the unpaid renewal order is terminalized'
);

SELECT is(
  (SELECT status FROM public.commerce_payment_intents WHERE id = (SELECT intent_id FROM _cancel_dunning_intent)),
  'cancelled',
  'the unpaid renewal intent is terminalized'
);

SELECT ok(
  (SELECT revoked_at IS NOT NULL
     FROM public.subscription_payment_recovery_tokens
    WHERE case_id = (SELECT id FROM _cancel_dunning_case)
      AND token_hash = encode(sha256(convert_to('cancel-dunning-raw-token', 'UTF8')), 'hex')),
  'unused recovery token is revoked'
);

SELECT is(
  (SELECT status
     FROM public.subscription_dunning_notifications
    WHERE case_id = (SELECT id FROM _cancel_dunning_case)
      AND recipient_kind = 'customer'
    ORDER BY created_at
    LIMIT 1),
  'skipped',
  'queued customer dunning notification is suppressed'
);

SELECT is(
  (SELECT count(*)::integer FROM public.subscription_dunning_claim_batch(25, 300, 6)),
  0,
  'cancelled dunning notifications cannot be claimed'
);

SELECT throws_ok(
  $q$
    SELECT public.subscription_record_payment_recovery_request(
      'cancel-dunning-redeem',
      'cancel-dunning-raw-token',
      'pm_after_cancel',
      'stripe_payment_method',
      '2026-07-21T09:01:00Z'::timestamptz
    )
  $q$,
  'subscription_payment_recovery_token_invalid',
  'cancelled dunning recovery token cannot be redeemed'
);

CREATE TEMP TABLE _cancel_dunning_counts AS
SELECT
  (SELECT count(*) FROM public.subscription_payment_recovery_tokens
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001') AS token_count,
  (SELECT count(*) FROM public.subscription_dunning_notifications
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001') AS notification_count;

SELECT throws_ok(
  $q$
    SELECT public.subscription_handle_payment_failure_dunning(
      'cancel-dunning-late-decline',
      'ca300000-0000-4000-8000-000000000001',
      'ca200000-0000-4000-8000-000000000001',
      'ca400000-0000-4000-8000-000000000001',
      (SELECT intent_id FROM _cancel_dunning_intent),
      2,
      '2026-08-04T00:00:00Z'::timestamptz,
      'late_provider_decline',
      '2026-07-21T09:02:00Z'::timestamptz
    , NULL, pg_temp.fixture_failed_attempt((SELECT intent_id FROM _cancel_dunning_intent), 'ca300000-0000-4000-8000-000000000001', 2))
  $q$,
  'subscription_dunning_subscription_cancelled',
  'late decline cannot reopen dunning after cancellation wins the lock'
);

SELECT is(
  (SELECT count(*)::integer
     FROM public.subscription_dunning_cases
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001'
      AND status = 'open'),
  0,
  'late decline leaves no open dunning case'
);

SELECT is(
  (SELECT count(*) FROM public.subscription_payment_recovery_tokens
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001'),
  (SELECT token_count FROM _cancel_dunning_counts),
  'late decline creates no new recovery token'
);

SELECT is(
  (SELECT count(*) FROM public.subscription_dunning_notifications
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001'),
  (SELECT notification_count FROM _cancel_dunning_counts),
  'late decline creates no new dunning notification'
);

SELECT is(
  (SELECT count(*)::integer
     FROM public.subscription_events
    WHERE subscription_id = 'ca200000-0000-4000-8000-000000000001'
      AND event_type = 'subscription.customer_self_service.cancel'
      AND idempotency_key = 'cancel-dunning-customer-action'),
  1,
  'canonical cancellation event remains the source of truth'
);

SELECT ok(
  NOT has_function_privilege(
    'service_role',
    'public.subscription_handle_payment_failure_dunning_before_cancel_fence(text,uuid,uuid,uuid,uuid,integer,timestamptz,text,timestamptz)',
    'EXECUTE'
  ),
  'service role cannot bypass the cancelled-subscription dunning fence'
);

SELECT ok(
  NOT has_function_privilege(
    'service_role',
    'public.customer_self_service_apply_action_before_dunning_cancel(uuid,text,uuid,text,jsonb,timestamptz)',
    'EXECUTE'
  ),
  'service role cannot bypass cancel/dunning atomicity'
);

SELECT lives_ok(
  $q$
    SELECT public.customer_self_service_apply_subscription_action(
      'ca000000-0000-4000-8000-000000000001',
      'cancel-dunning-reactivate',
      'ca200000-0000-4000-8000-000000000001',
      'reactivate',
      '{"confirmedChargeTiming":true}'::jsonb,
      '2026-07-22T09:00:00Z'::timestamptz
    )
  $q$,
  'customer can reactivate without resurrecting the cancelled retry cycle'
);

SELECT is(
  (SELECT status FROM public.subscription_cycles WHERE id = 'ca300000-0000-4000-8000-000000000001'),
  'cancelled',
  'reactivation keeps the old failed cycle terminal'
);

-- Exercise the historical expired-case cleanup with a cancelled subscription.
UPDATE public.subscriptions SET status='cancelled' WHERE id='ca200000-0000-4000-8000-000000000001';
UPDATE public.subscription_cycles SET status='payment_failed' WHERE id='ca300000-0000-4000-8000-000000000001';
UPDATE public.subscription_dunning_cases SET status='expired',expired_at='2026-07-21T08:59:00Z',next_retry_at=NULL
WHERE id=(SELECT id FROM _cancel_dunning_case);
UPDATE public.subscription_payment_recovery_tokens SET revoked_at=NULL
WHERE case_id=(SELECT id FROM _cancel_dunning_case) AND used_at IS NULL;
UPDATE public.subscription_dunning_notifications n
SET status=before_cancel.status,recovery_url_path=before_cancel.recovery_url_path,provider_error=before_cancel.provider_error
FROM _cancel_dunning_before saved,
  jsonb_to_recordset(saved.snapshot->'notifications') AS before_cancel(id uuid,status text,recovery_url_path text,provider_error text)
WHERE n.id=before_cancel.id;
UPDATE _cancel_dunning_before SET snapshot=(SELECT snapshot FROM _cancel_dunning_rows);
SELECT throws_ok($test$
  DO $$ BEGIN
    PERFORM public.customer_self_service_apply_subscription_action(
      'ca000000-0000-4000-8000-000000000001', 'cancel-dunning-stale-reactivate',
      'ca200000-0000-4000-8000-000000000001', 'reactivate', '{"confirmedChargeTiming":true}', '2026-07-21T08:58:00Z');
    RAISE EXCEPTION 'unexpected_reactivation';
  END $$;
$test$, 'P0001', 'customer_self_service_invalid_pause_request_clock', 'stale reactivation refuses before expired dunning cleanup');
SELECT is((SELECT snapshot FROM _cancel_dunning_rows), (SELECT snapshot FROM _cancel_dunning_before),
  'stale reactivation preserves the subscription, payment, renewal and recovery rows');
SELECT * FROM finish();
ROLLBACK;
