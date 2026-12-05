-- Apply host-owned winback reason exclusions during planning and send-time checks.

CREATE OR REPLACE FUNCTION public.subscriber_retention_plan_due(
  p_kind text,
  p_limit integer DEFAULT 100,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_winback_policy jsonb;
  v_excluded_cancel_reason_codes jsonb;
  v_winback_min_age integer;
  v_winback_max_age integer;
  v_row record;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_scanned integer := 0;
  v_planned integer := 0;
  v_refused integer := 0;
  v_replayed integer := 0;
  v_subject_reference text;
  v_locale text;
  v_profile_fingerprint text;
  v_profile_revision integer;
  v_capability text;
  v_display_name text;
  v_recipient_fingerprint text;
  v_template_reference text;
  v_intent_fingerprint text;
  v_result jsonb;
BEGIN
  IF p_kind = 'winback' THEN
    SELECT value_text::jsonb INTO v_winback_policy FROM public.commerce_settings WHERE key = 'subscriber_winback_policy';
    v_winback_policy := coalesce(v_winback_policy, '{}'::jsonb);
    IF jsonb_typeof(v_winback_policy) <> 'object'
      OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_winback_policy) k WHERE k NOT IN ('requireRetentionConsent','minCancellationAgeDays','maxCancellationAgeDays','excludedCancelReasonCodes'))
      OR (v_winback_policy ? 'requireRetentionConsent' AND jsonb_typeof(v_winback_policy->'requireRetentionConsent') <> 'boolean')
      OR (v_winback_policy ? 'minCancellationAgeDays' AND jsonb_typeof(v_winback_policy->'minCancellationAgeDays') <> 'number')
      OR (v_winback_policy ? 'maxCancellationAgeDays' AND jsonb_typeof(v_winback_policy->'maxCancellationAgeDays') <> 'number') THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    v_excluded_cancel_reason_codes := coalesce(v_winback_policy->'excludedCancelReasonCodes', '[]'::jsonb);
    IF jsonb_typeof(v_excluded_cancel_reason_codes) <> 'array' THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_excluded_cancel_reason_codes) AS codes(code)
      GROUP BY code
      HAVING jsonb_typeof(code) <> 'string' OR code = '""'::jsonb OR count(*) > 1
    ) THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    v_winback_min_age := coalesce((v_winback_policy->>'minCancellationAgeDays')::integer, 14);
    v_winback_max_age := coalesce((v_winback_policy->>'maxCancellationAgeDays')::integer, 120);
    IF v_winback_min_age < 0 OR v_winback_max_age <= v_winback_min_age THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_kind IS NULL
     OR p_kind NOT IN ('paid_cycle_recap', 'reorder_reminder', 'review_request', 'review_effects', 'winback') THEN
    RAISE EXCEPTION 'subscriber_retention_plan_kind_invalid' USING ERRCODE = '22023';
  END IF;

  FOR v_row IN
    SELECT candidate.*
    FROM (
      SELECT orders.id AS source_id, subscription.id AS subscription_id,
             subscription.client_id, orders.paid_at AS due_at,
             'retention.paid_cycle_recap.' || orders.id::text AS idempotency_key
      FROM public.commerce_orders AS orders
      JOIN public.subscription_cycles AS cycle ON cycle.id = orders.subscription_cycle_id
      JOIN public.subscriptions AS subscription ON subscription.id = cycle.subscription_id
      WHERE p_kind = 'paid_cycle_recap'
        AND subscription.status = 'active'
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND orders.paid_at IS NOT NULL
        AND orders.paid_at >= (
          SELECT activated_at FROM public.subscriber_retention_activation_watermarks
          WHERE kind = 'paid_cycle_recap'
        )

      UNION ALL

      SELECT orders.id, NULL::uuid, orders.client_id, shipment.delivered_at,
             'retention.reorder_reminder.' || orders.id::text
      FROM public.commerce_orders AS orders
      JOIN public.fulfillment_shipments AS shipment ON shipment.order_id = orders.id
      WHERE p_kind = 'reorder_reminder'
        AND orders.client_id IS NOT NULL
        AND orders.subscription_cycle_id IS NULL
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND shipment.status = 'delivered'
        AND EXISTS (
          SELECT 1 FROM public.fulfillment_shipment_operations AS evidence
          WHERE evidence.shipment_id = shipment.id
            AND evidence.operation_type = 'evidence_recorded'
            AND evidence.payload->>'refRole' = 'tracking'
        )
        AND shipment.delivered_at < p_now - interval '30 days'
        AND shipment.delivered_at >= p_now - interval '60 days'
        AND NOT EXISTS (
          SELECT 1 FROM public.commerce_orders AS later_order
          WHERE later_order.client_id = orders.client_id
            AND later_order.id <> orders.id
            AND later_order.status IN ('paid', 'fulfillment_pending', 'fulfilled')
            AND later_order.created_at > orders.created_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.subscriptions AS live_subscription
          WHERE live_subscription.client_id = orders.client_id
            AND live_subscription.status IN ('active', 'paused')
        )

      UNION ALL

      SELECT orders.id, subscription.id, orders.client_id, shipment.delivered_at,
             'retention.review_request.' || orders.id::text
      FROM public.commerce_orders AS orders
      JOIN public.fulfillment_shipments AS shipment ON shipment.order_id = orders.id
      LEFT JOIN public.subscription_cycles AS cycle ON cycle.id = orders.subscription_cycle_id
      LEFT JOIN public.subscriptions AS subscription ON subscription.id = cycle.subscription_id
      WHERE p_kind = 'review_request'
        AND orders.client_id IS NOT NULL
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND shipment.status = 'delivered'
        AND EXISTS (
          SELECT 1 FROM public.fulfillment_shipment_operations AS evidence
          WHERE evidence.shipment_id = shipment.id
            AND evidence.operation_type = 'evidence_recorded'
            AND evidence.payload->>'refRole' = 'tracking'
        )
        AND shipment.delivered_at <= p_now - interval '3 days'
        AND shipment.delivered_at >= p_now - interval '30 days'

      UNION ALL

      SELECT orders.id, subscription.id, orders.client_id, shipment.delivered_at,
             'retention.review_effects.' || orders.id::text
      FROM public.commerce_orders AS orders
      JOIN public.fulfillment_shipments AS shipment ON shipment.order_id = orders.id
      LEFT JOIN public.subscription_cycles AS cycle ON cycle.id = orders.subscription_cycle_id
      LEFT JOIN public.subscriptions AS subscription ON subscription.id = cycle.subscription_id
      WHERE p_kind = 'review_effects'
        AND orders.client_id IS NOT NULL
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND shipment.status = 'delivered'
        AND EXISTS (
          SELECT 1 FROM public.fulfillment_shipment_operations AS evidence
          WHERE evidence.shipment_id = shipment.id
            AND evidence.operation_type = 'evidence_recorded'
            AND evidence.payload->>'refRole' = 'tracking'
        )
        AND shipment.delivered_at <= p_now - interval '14 days'
        AND shipment.delivered_at >= p_now - interval '60 days'
        AND EXISTS (
          SELECT 1 FROM public.subscriber_retention_intents AS first_touch
          WHERE first_touch.source_reference = 'order:' || orders.id::text
            AND first_touch.kind = 'review_request' AND first_touch.status = 'accepted'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.commerce_return_requests AS return_request
          WHERE return_request.order_id = orders.id
            AND return_request.status <> 'rejected'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.commerce_order_holds AS hold
          WHERE hold.order_id = orders.id AND hold.status = 'active'
            AND hold.reason IN ('manual_support', 'fulfillment_exception')
        )

      UNION ALL

      SELECT subscription.id, subscription.id, subscription.client_id,
             subscription.ended_at,
             'retention.winback.' || subscription.id::text || '.'
               || extract(epoch FROM subscription.ended_at)::bigint::text
      FROM public.subscriptions AS subscription
      WHERE p_kind = 'winback'
        AND subscription.status = 'cancelled'
        AND subscription.ended_at IS NOT NULL
        AND subscription.ended_at > p_now - make_interval(days => v_winback_max_age)
        AND subscription.ended_at <= p_now - make_interval(days => v_winback_min_age)
        AND NOT (v_excluded_cancel_reason_codes ? coalesce(subscription.cancellation_reason, ''))
        AND EXISTS (
          SELECT 1 FROM public.subscription_events AS event
          WHERE event.subscription_id = subscription.id
            AND event.event_type = 'subscription.customer_self_service.cancel'
            AND event.occurred_at >= subscription.ended_at
        )
        AND NOT EXISTS (SELECT 1 FROM public.subscription_events sent
          WHERE sent.subscription_id = subscription.id AND sent.event_type = 'subscription.winback.email_sent'
            AND sent.occurred_at >= subscription.ended_at)
        AND NOT EXISTS (SELECT 1 FROM public.subscriber_retention_intents sent
          WHERE sent.subscription_id = subscription.id AND sent.kind = 'winback' AND sent.status = 'accepted')
        AND NOT EXISTS (SELECT 1 FROM public.transactional_delivery_receipts sent
          WHERE sent.idempotency_key = 'winback:' || subscription.id::text AND sent.state <> 'failed')
    ) AS candidate
    WHERE NOT EXISTS (
      SELECT 1 FROM public.subscriber_retention_intents AS prior
      WHERE prior.idempotency_key = candidate.idempotency_key
    )
    ORDER BY candidate.due_at, candidate.source_id
    LIMIT v_limit
  LOOP
    v_scanned := v_scanned + 1;
    -- Candidate discovery may materialize a missing neutral profile, but it
    -- does not own personalization revision. In particular, planning another
    -- message kind must not invalidate an already planned or failed intent.
    v_capability := 'retention-intent';
    SELECT
      'client:' || client.id::text,
      client.first_name,
      CASE WHEN client.metadata->>'locale' ~ '^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$'
        THEN client.metadata->>'locale' ELSE NULL END,
      encode(sha256(convert_to(lower(btrim(client.email)), 'UTF8')), 'hex')
    INTO v_subject_reference, v_display_name, v_locale, v_recipient_fingerprint
    FROM public.clients AS client WHERE client.id = v_row.client_id;
    v_profile_fingerprint := encode(sha256(convert_to(jsonb_build_object(
      'subjectReference', v_subject_reference,
      'displayName', v_display_name,
      'locale', v_locale,
      'revision', 1,
      'displayFacts', '{}'::jsonb,
      'capabilities', to_jsonb(ARRAY[v_capability])
    )::text, 'UTF8')), 'hex');

    INSERT INTO public.subscriber_profiles(
      subject_reference, display_name, locale, revision,
      display_facts, capabilities, fingerprint
    )
    SELECT v_subject_reference, v_display_name, v_locale, 1,
           '{}'::jsonb, ARRAY[v_capability],
           v_profile_fingerprint
    ON CONFLICT (subject_reference) DO NOTHING;
    SELECT revision INTO v_profile_revision
    FROM public.subscriber_profiles WHERE subject_reference = v_subject_reference;

    v_template_reference := CASE p_kind
      WHEN 'paid_cycle_recap' THEN 'subscriber-paid-cycle-recap-v1'
      WHEN 'reorder_reminder' THEN 'subscriber-reorder-reminder-v1'
      WHEN 'review_request' THEN 'subscriber-review-request-v1'
      WHEN 'review_effects' THEN 'subscriber-review-effects-v1'
      ELSE 'subscriber-winback-v1'
    END;

    v_intent_fingerprint := encode(sha256(convert_to(concat_ws('|', v_row.idempotency_key,
      v_subject_reference, COALESCE(v_row.subscription_id::text, ''), p_kind,
      v_template_reference, v_profile_revision::text, v_recipient_fingerprint), 'UTF8')), 'hex');

    v_result := public.subscriber_retention_create_intent(
      v_row.idempotency_key,
      v_subject_reference,
      v_row.subscription_id,
      CASE WHEN p_kind = 'winback'
        THEN 'subscription:' || v_row.source_id::text
        ELSE 'order:' || v_row.source_id::text END,
      p_kind,
      v_template_reference,
      v_intent_fingerprint,
      v_profile_revision,
      v_recipient_fingerprint,
      'subscriber-retention',
      CASE WHEN p_kind = 'paid_cycle_recap' THEN NULL ELSE 'retention_marketing' END
    );
    IF (v_result->>'replayed')::boolean THEN
      v_replayed := v_replayed + 1;
    ELSIF v_result->>'status' = 'planned' THEN
      v_planned := v_planned + 1;
    ELSE
      v_refused := v_refused + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'scanned', v_scanned,
    'planned', v_planned,
    'refused', v_refused,
    'replayed', v_replayed
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscriber_retention_eligibility_refusal(
  p_kind text,
  p_source_reference text,
  p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_winback_policy jsonb;
  v_excluded_cancel_reason_codes jsonb;
  v_winback_min_age integer;
  v_winback_max_age integer;
  v_source_id uuid := split_part(p_source_reference, ':', 2)::uuid;
  v_eligible boolean := false;
BEGIN
  IF p_kind = 'winback' THEN
    SELECT value_text::jsonb INTO v_winback_policy FROM public.commerce_settings WHERE key = 'subscriber_winback_policy';
    v_winback_policy := coalesce(v_winback_policy, '{}'::jsonb);
    IF jsonb_typeof(v_winback_policy) <> 'object'
      OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_winback_policy) k WHERE k NOT IN ('requireRetentionConsent','minCancellationAgeDays','maxCancellationAgeDays','excludedCancelReasonCodes'))
      OR (v_winback_policy ? 'requireRetentionConsent' AND jsonb_typeof(v_winback_policy->'requireRetentionConsent') <> 'boolean')
      OR (v_winback_policy ? 'minCancellationAgeDays' AND jsonb_typeof(v_winback_policy->'minCancellationAgeDays') <> 'number')
      OR (v_winback_policy ? 'maxCancellationAgeDays' AND jsonb_typeof(v_winback_policy->'maxCancellationAgeDays') <> 'number') THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    v_excluded_cancel_reason_codes := coalesce(v_winback_policy->'excludedCancelReasonCodes', '[]'::jsonb);
    IF jsonb_typeof(v_excluded_cancel_reason_codes) <> 'array' THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_excluded_cancel_reason_codes) AS codes(code)
      GROUP BY code
      HAVING jsonb_typeof(code) <> 'string' OR code = '""'::jsonb OR count(*) > 1
    ) THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    v_winback_min_age := coalesce((v_winback_policy->>'minCancellationAgeDays')::integer, 14);
    v_winback_max_age := coalesce((v_winback_policy->>'maxCancellationAgeDays')::integer, 120);
    IF v_winback_min_age < 0 OR v_winback_max_age <= v_winback_min_age THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_kind = 'paid_cycle_recap' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.commerce_orders AS orders
      JOIN public.subscription_cycles AS cycle ON cycle.id = orders.subscription_cycle_id
      JOIN public.subscriptions AS subscription ON subscription.id = cycle.subscription_id
      WHERE orders.id = v_source_id AND subscription.status = 'active'
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND orders.paid_at IS NOT NULL AND orders.paid_at >= (
          SELECT activated_at FROM public.subscriber_retention_activation_watermarks
          WHERE kind = 'paid_cycle_recap'
        )
    ) INTO v_eligible;
  ELSIF p_kind = 'reorder_reminder' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.commerce_orders AS orders
      JOIN public.fulfillment_shipments AS shipment ON shipment.order_id = orders.id
      WHERE orders.id = v_source_id AND orders.subscription_cycle_id IS NULL
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND shipment.status = 'delivered'
        AND shipment.delivered_at < p_now - interval '30 days'
        AND shipment.delivered_at >= p_now - interval '60 days'
        AND EXISTS (SELECT 1 FROM public.fulfillment_shipment_operations AS evidence
          WHERE evidence.shipment_id = shipment.id AND evidence.operation_type = 'evidence_recorded'
            AND evidence.payload->>'refRole' = 'tracking')
        AND NOT EXISTS (SELECT 1 FROM public.commerce_orders AS later_order
          WHERE later_order.client_id = orders.client_id AND later_order.id <> orders.id
            AND later_order.status IN ('paid', 'fulfillment_pending', 'fulfilled')
            AND later_order.created_at > orders.created_at)
        AND NOT EXISTS (SELECT 1 FROM public.subscriptions AS live_subscription
          WHERE live_subscription.client_id = orders.client_id
            AND live_subscription.status IN ('active', 'paused'))
    ) INTO v_eligible;
  ELSIF p_kind IN ('review_request', 'review_effects') THEN
    SELECT EXISTS (
      SELECT 1 FROM public.commerce_orders AS orders
      JOIN public.fulfillment_shipments AS shipment ON shipment.order_id = orders.id
      WHERE orders.id = v_source_id
        AND orders.status IN ('paid', 'fulfillment_pending', 'fulfilled')
        AND shipment.status = 'delivered'
        AND EXISTS (SELECT 1 FROM public.fulfillment_shipment_operations AS evidence
          WHERE evidence.shipment_id = shipment.id AND evidence.operation_type = 'evidence_recorded'
            AND evidence.payload->>'refRole' = 'tracking')
        AND shipment.delivered_at <= p_now - CASE p_kind
          WHEN 'review_request' THEN interval '3 days' ELSE interval '14 days' END
        AND shipment.delivered_at >= p_now - CASE p_kind
          WHEN 'review_request' THEN interval '30 days' ELSE interval '60 days' END
        AND (p_kind <> 'review_effects' OR (
          NOT EXISTS (SELECT 1 FROM public.commerce_return_requests AS return_request
            WHERE return_request.order_id = orders.id AND return_request.status <> 'rejected')
          AND NOT EXISTS (SELECT 1 FROM public.commerce_order_holds AS hold
            WHERE hold.order_id = orders.id AND hold.status = 'active'
              AND hold.reason IN ('manual_support', 'fulfillment_exception'))
        ))
    ) INTO v_eligible;
  ELSIF p_kind = 'winback' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.subscriptions AS subscription
      WHERE subscription.id = v_source_id AND subscription.status = 'cancelled'
        AND subscription.ended_at IS NOT NULL
        AND subscription.ended_at > p_now - make_interval(days => v_winback_max_age)
        AND subscription.ended_at <= p_now - make_interval(days => v_winback_min_age)
        AND NOT (v_excluded_cancel_reason_codes ? coalesce(subscription.cancellation_reason, ''))
        AND EXISTS (SELECT 1 FROM public.subscription_events AS event
          WHERE event.subscription_id = subscription.id
            AND event.event_type = 'subscription.customer_self_service.cancel'
            AND event.occurred_at >= subscription.ended_at)
        AND NOT EXISTS (SELECT 1 FROM public.subscription_events sent
          WHERE sent.subscription_id = subscription.id AND sent.event_type = 'subscription.winback.email_sent'
            AND sent.occurred_at >= subscription.ended_at)
    ) INTO v_eligible;
  END IF;
  IF NOT v_eligible THEN RETURN 'source_ineligible'; END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscriber_retention_source_refusal(
  p_kind text,
  p_source_reference text,
  p_subject_reference text,
  p_recipient_fingerprint text,
  p_subscription_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_client_id uuid;
  v_recipient_fingerprint text;
  v_source_subscription_id uuid;
  v_excluded_cancel_reason_codes jsonb;
BEGIN
  -- Create and claim both check source identity before contract and eligibility.
  -- Validate exclusions here before either can write an earlier refusal. Leave
  -- all other policy errors at the existing eligibility check.
  IF p_kind = 'winback' THEN
    SELECT CASE WHEN pg_input_is_valid(value_text, 'pg_catalog.jsonb')
      THEN value_text::jsonb->'excludedCancelReasonCodes' END
    INTO v_excluded_cancel_reason_codes
    FROM public.commerce_settings WHERE key = 'subscriber_winback_policy';
    IF jsonb_typeof(v_excluded_cancel_reason_codes) <> 'array' THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_excluded_cancel_reason_codes) AS codes(code)
      GROUP BY code
      HAVING jsonb_typeof(code) <> 'string' OR code = '""'::jsonb OR count(*) > 1
    ) THEN
      RAISE EXCEPTION 'subscriber_winback_policy_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF (p_kind = 'winback' AND p_source_reference !~ '^subscription:[a-f0-9-]{36}$')
     OR (p_kind <> 'winback' AND p_source_reference !~ '^order:[a-f0-9-]{36}$') THEN
    RETURN 'source_kind_ineligible';
  END IF;

  IF p_kind = 'winback' THEN
    SELECT subscription.client_id, subscription.id,
           encode(sha256(convert_to(lower(btrim(client.email)), 'UTF8')), 'hex')
    INTO v_client_id, v_source_subscription_id, v_recipient_fingerprint
    FROM public.subscriptions AS subscription
    JOIN public.clients AS client ON client.id = subscription.client_id
    WHERE subscription.id = split_part(p_source_reference, ':', 2)::uuid;
  ELSE
    SELECT orders.client_id, cycle.subscription_id,
           encode(sha256(convert_to(lower(btrim(client.email)), 'UTF8')), 'hex')
    INTO v_client_id, v_source_subscription_id, v_recipient_fingerprint
    FROM public.commerce_orders AS orders
    JOIN public.clients AS client ON client.id = orders.client_id
    LEFT JOIN public.subscription_cycles AS cycle ON cycle.id = orders.subscription_cycle_id
    WHERE orders.id = split_part(p_source_reference, ':', 2)::uuid;
  END IF;

  IF v_client_id IS NULL THEN RETURN 'source_not_found'; END IF;
  IF p_subject_reference <> 'client:' || v_client_id::text
     OR p_recipient_fingerprint <> v_recipient_fingerprint THEN
    RETURN 'source_subject_mismatch';
  END IF;
  IF p_subscription_id IS DISTINCT FROM v_source_subscription_id THEN
    RETURN 'source_subscription_mismatch';
  END IF;
  RETURN NULL;
END;
$$;
