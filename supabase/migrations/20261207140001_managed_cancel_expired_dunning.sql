-- Close expired dunning cases on managed subscription cancel (and lingering pre-fix rows on reactivate) (SUB-2).
-- Preserves existing signature, SECURITY DEFINER posture and service-role ACLs, with trailing pg_temp search_path.

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_action_before_moq(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_client_id uuid;
  v_subscription_status text;
  v_closed_case_ids uuid[] := ARRAY[]::uuid[];
  v_result jsonb;
BEGIN
  IF p_action = 'reactivate' THEN
    v_result := public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
    IF v_result #>> '{subscriptionAction,status}' = 'applied' THEN
      WITH closed_cases AS (
        UPDATE public.subscription_dunning_cases dunning_case
           SET status = 'cancelled',
               next_retry_at = NULL,
               last_event_at = p_requested_at,
               updated_at = p_requested_at,
               metadata = dunning_case.metadata || jsonb_build_object(
                 'closedReason', 'subscription_cancelled',
                 'cancelRequestedAt', p_requested_at
               )
         WHERE dunning_case.subscription_id = p_subscription_id
           AND dunning_case.status = 'expired'
        RETURNING dunning_case.id
      )
      SELECT COALESCE(array_agg(closed_cases.id), ARRAY[]::uuid[])
        INTO v_closed_case_ids
        FROM closed_cases;

      UPDATE public.subscription_payment_recovery_tokens token
         SET revoked_at = COALESCE(token.revoked_at, p_requested_at),
             updated_at = p_requested_at
       WHERE token.case_id = ANY(v_closed_case_ids)
         AND token.used_at IS NULL
         AND token.revoked_at IS NULL;

      UPDATE public.subscription_dunning_notifications notification
         SET status = 'skipped',
             recovery_url_path = NULL,
             provider_error = 'subscription_cancelled',
             updated_at = p_requested_at
       WHERE notification.case_id = ANY(v_closed_case_ids)
         AND notification.status = 'queued';

      UPDATE public.subscription_cycles cycle
         SET status = 'cancelled',
             next_retry_at = NULL,
             renewal_quarantined_until = NULL,
             failure_reason = COALESCE(cycle.failure_reason, 'subscription_cancelled'),
             updated_at = p_requested_at
       WHERE cycle.subscription_id = p_subscription_id
         AND cycle.status = 'payment_failed';
    END IF;
    RETURN v_result;
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('pause', 'cancel') THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT client.id
    INTO v_client_id
    FROM public.clients client
   WHERE client.auth_user_id = p_auth_user_id;

  SELECT subscription.status
    INTO v_subscription_status
    FROM public.subscriptions subscription
   WHERE subscription.id = p_subscription_id
     AND subscription.client_id = v_client_id
   FOR UPDATE;

  IF NOT FOUND
    OR (p_action = 'pause' AND v_subscription_status <> 'active')
    OR (p_action = 'cancel' AND v_subscription_status NOT IN ('active', 'paused'))
    OR EXISTS (
      SELECT 1
        FROM public.subscription_events event
       WHERE event.subscription_id = p_subscription_id
         AND event.idempotency_key = p_idempotency_key
    )
  THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.commerce_payment_intents payment_intent
      JOIN public.commerce_payment_attempts payment_attempt
        ON payment_attempt.payment_intent_id = payment_intent.id
     WHERE payment_intent.subscription_id = p_subscription_id
       AND payment_intent.target_kind = 'subscription_cycle'
       AND payment_attempt.status IN (
         'created', 'sent_to_provider', 'requires_action', 'processing'
       )
  ) THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  -- A provider attempt is admitted in one transaction and executed immediately
  -- afterwards. If admission won the subscription lock, pause must not confirm
  -- in that narrow gap; the customer retries after the attempt is terminal.
  IF p_action = 'pause' THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  WITH closed_cases AS (
    UPDATE public.subscription_dunning_cases dunning_case
       SET status = 'cancelled',
           next_retry_at = NULL,
           last_event_at = p_requested_at,
           updated_at = p_requested_at,
           metadata = dunning_case.metadata || jsonb_build_object(
             'closedReason', 'subscription_cancelled',
             'cancelRequestedAt', p_requested_at
           )
     WHERE dunning_case.subscription_id = p_subscription_id
       AND dunning_case.status IN ('open', 'expired')
    RETURNING dunning_case.id
  )
  SELECT COALESCE(array_agg(closed_cases.id), ARRAY[]::uuid[])
    INTO v_closed_case_ids
    FROM closed_cases;

  UPDATE public.subscription_payment_recovery_tokens token
     SET revoked_at = COALESCE(token.revoked_at, p_requested_at),
         updated_at = p_requested_at
   WHERE token.case_id = ANY(v_closed_case_ids)
     AND token.used_at IS NULL
     AND token.revoked_at IS NULL;

  UPDATE public.subscription_dunning_notifications notification
     SET status = 'skipped',
         recovery_url_path = NULL,
         provider_error = 'subscription_cancelled',
         updated_at = p_requested_at
   WHERE notification.case_id = ANY(v_closed_case_ids)
     AND notification.status = 'queued';

  -- No provider call is in flight (guard above), so the unpaid renewal artifacts
  -- are terminalized in the same transaction as the customer's cancellation.
  UPDATE public.commerce_payment_intents payment_intent
     SET status = 'cancelled',
         failure_reason = 'subscription_cancelled',
         updated_at = p_requested_at
   WHERE payment_intent.subscription_id = p_subscription_id
     AND payment_intent.target_kind = 'subscription_cycle'
     AND payment_intent.status IN ('created', 'processing', 'failed')
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_attempts payment_attempt
        WHERE payment_attempt.payment_intent_id = payment_intent.id
          AND payment_attempt.status IN ('created', 'sent_to_provider', 'requires_action', 'processing')
     );

  UPDATE public.subscription_cycles cycle
     SET status = 'cancelled',
         next_retry_at = NULL,
         renewal_quarantined_until = NULL,
         failure_reason = COALESCE(cycle.failure_reason, 'subscription_cancelled'),
         updated_at = p_requested_at
   WHERE cycle.subscription_id = p_subscription_id
     AND cycle.status IN ('payment_pending', 'retry_scheduled', 'payment_failed');

  -- The cancellation trigger releases reservations for these pending orders.
  UPDATE public.commerce_orders order_row
     SET status = 'cancelled',
         metadata = order_row.metadata || jsonb_build_object(
           'paymentStatus', 'cancelled',
           'cancelReason', 'subscription_cancelled',
           'source', 'customer_self_service.cancel'
         ),
         updated_at = p_requested_at
   WHERE order_row.subscription_id = p_subscription_id
     AND order_row.mode = 'subscription_cycle'
     AND order_row.status = 'pending_payment'
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_intents payment_intent
         LEFT JOIN public.commerce_payment_attempts payment_attempt
           ON payment_attempt.payment_intent_id = payment_intent.id
        WHERE payment_intent.order_id = order_row.id
          AND (
            payment_intent.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed')
            OR payment_attempt.status = 'succeeded'
          )
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_intents payment_intent
         JOIN public.commerce_payment_attempts payment_attempt
           ON payment_attempt.payment_intent_id = payment_intent.id
        WHERE payment_intent.order_id = order_row.id
          AND payment_attempt.status IN ('created', 'sent_to_provider', 'requires_action', 'processing')
     );

  RETURN public.customer_self_service_apply_action_before_dunning_cancel(
    p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
  );
END;
$$;
