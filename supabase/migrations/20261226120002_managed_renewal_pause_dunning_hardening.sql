-- Managed renewal, pause, and dunning hardening:
-- 1. subscription_dispatch_pause_reminders: prioritize un-reminded pause windows before LIMIT.
-- 2. subscription_auto_resume_due: prioritize ready windows before LIMIT, enforce usable
--    payment method refs when present, and emit structured blockReasons/skippedRows on skips.
-- 3. subscription_list_due_for_renewal: interleave retry and normal lanes fairly, include
--    retry_attempt, and admit operator-cleared prepared absences on retry rungs.
-- 4. commerce_payment_control_prepare_provider_attempt: enforce cycle-wide moved-money fence,
--    active payment-method checks on initial off-session renewals, rung/sequence payload binding,
--    and operator-cleared retry admission.
-- 5. commerce_payment_reconciliation_claim_prepared_attempts &
--    commerce_payment_control_reopen_prepared_attempt_after_absence: cover prepared no-ack
--    attempts created during retry_scheduled cycles even when prior failed attempts left
--    provider_payment_id or correlated failure webhooks on the intent.
-- 6. subscription_repair_orphaned_failed_cycles: idempotently open missing dunning cases for
--    active payment_failed cycles whose failure result landed without a dunning case.
-- 7. subscription_read_cycle_snapshots: expose persisted cycle + order snapshots to service_role
--    so renewal retries replay exact frozen snapshots under catalog/line drift.

CREATE OR REPLACE FUNCTION public.subscription_dispatch_pause_reminders(
  p_limit integer DEFAULT 100,
  p_now timestamp with time zone DEFAULT now(),
  p_reminder_window interval DEFAULT '3 days'::interval
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_scanned integer := 0;
  v_queued integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_row record;
  v_inserted integer;
  v_window_key text;
  v_next_delivery_at timestamptz;
BEGIN
  FOR v_row IN
    SELECT
      pw.id AS pause_window_id,
      pw.subscription_id,
      pw.pause_preset,
      pw.starts_at,
      pw.ends_at,
      s.client_id,
      s.next_cycle_at
    FROM public.subscription_pause_windows pw
    JOIN public.subscriptions s ON s.id = pw.subscription_id
    WHERE pw.resumed_at IS NULL
      AND private.customer_pause_duration(pw.pause_preset) IS NOT NULL
      AND pw.ends_at IS NOT NULL
      AND pw.ends_at > p_now
      AND pw.ends_at <= p_now + p_reminder_window
      AND s.status = 'paused'
      AND private.customer_pause_window_is_current(pw)
    ORDER BY
      EXISTS (
        SELECT 1
        FROM public.outbox_events AS prior
        WHERE prior.event_type = 'subscription.pause_reminder_due'
          AND prior.idempotency_key = (
            'subscription_pause_reminder:' || pw.id::text || ':' || extract(epoch FROM pw.ends_at)::text
          )
      ) ASC,
      pw.ends_at ASC,
      pw.id ASC
    LIMIT GREATEST(COALESCE(p_limit, 0), 0)
  LOOP
    v_scanned := v_scanned + 1;
    BEGIN
      v_next_delivery_at := greatest(v_row.next_cycle_at + (v_row.ends_at - v_row.starts_at), v_row.ends_at);
      v_window_key := 'subscription_pause_reminder:' || v_row.pause_window_id::text;

      INSERT INTO public.outbox_events (
        aggregate_type,
        aggregate_id,
        event_type,
        idempotency_key,
        payload,
        metadata
      )
      SELECT
        'subscription',
        v_row.subscription_id,
        'subscription.pause_reminder_due',
        v_window_key || ':' || extract(epoch FROM v_row.ends_at)::text,
        jsonb_build_object(
          'subscriptionId', v_row.subscription_id,
          'clientId', v_row.client_id,
          'pauseWindowId', v_row.pause_window_id,
          'pausePreset', v_row.pause_preset,
          'pauseEndsAt', v_row.ends_at,
          'nextDeliveryAt', v_next_delivery_at,
          'resumeAt', v_next_delivery_at,
          'occurredAt', p_now
        ),
        jsonb_build_object('source', 'subscription_dispatch_pause_reminders')
      WHERE NOT EXISTS (
        SELECT 1 FROM public.outbox_events AS prior
        WHERE prior.event_type = 'subscription.pause_reminder_due'
          AND prior.idempotency_key = v_window_key
          AND CASE
            WHEN prior.event_type = 'subscription.pause_reminder_due' AND prior.idempotency_key = v_window_key
              THEN (prior.payload->>'pauseEndsAt')::timestamptz = v_row.ends_at
            ELSE false
          END
      )
      ON CONFLICT (event_type, idempotency_key) DO NOTHING;

      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      IF v_inserted > 0 THEN
        v_queued := v_queued + 1;
      ELSE
        v_skipped := v_skipped + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failed = 0,
    'scanned', v_scanned,
    'queued', v_queued,
    'sent', 0,
    'skipped', v_skipped,
    'failed', v_failed
  );
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_dispatch_pause_reminders(integer, timestamp with time zone, interval) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.subscription_dispatch_pause_reminders(integer, timestamp with time zone, interval) TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_auto_resume_due(
  p_limit integer DEFAULT 100,
  p_now timestamp with time zone DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_scanned integer := 0;
  v_resumed integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_block_reasons jsonb := '{}'::jsonb;
  v_block_reason text;
  v_row record;
  v_subscription public.subscriptions%ROWTYPE;
  v_window public.subscription_pause_windows%ROWTYPE;
  v_next_cycle_at timestamptz;
  v_event_id uuid;
  v_idempotency_key text;
  v_has_method_refs boolean;
BEGIN
  -- Lock the subscription before the window, as customer resume and date edits do.
  -- Sort ready windows before permanently blocked windows so uncollectible rows cannot
  -- starve eligible resumes across batches.
  FOR v_row IN
    SELECT pw.id AS pause_window_id, pw.subscription_id
    FROM public.subscription_pause_windows pw
    JOIN public.subscriptions s ON s.id = pw.subscription_id
    WHERE pw.resumed_at IS NULL
      AND private.customer_pause_duration(pw.pause_preset) IS NOT NULL
      AND pw.ends_at IS NOT NULL
      AND pw.ends_at <= p_now
      AND s.status = 'paused'
      AND private.customer_pause_window_is_current(pw)
    ORDER BY
      (
        s.payment_method_kind IS NULL
        OR btrim(COALESCE(s.payment_method_kind, '')) = ''
        OR s.payment_method_ref IS NULL
        OR btrim(COALESCE(s.payment_method_ref, '')) = ''
        OR (
          (
            EXISTS (
              SELECT 1 FROM public.commerce_payment_method_refs pm
              WHERE pm.subscription_id = pw.subscription_id
            )
            OR EXISTS (
              SELECT 1 FROM public.commerce_payment_method_refs pm
              WHERE pm.provider_method_ref = s.payment_method_ref
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.commerce_payment_method_refs pm
            WHERE pm.subscription_id = pw.subscription_id
              AND pm.client_id = s.client_id
              AND pm.provider_method_ref = s.payment_method_ref
              AND pm.active = true
              AND pm.status = 'active'
              AND (pm.expires_at IS NULL OR pm.expires_at > p_now)
          )
        )
        OR s.next_cycle_at IS NULL
        OR COALESCE(s.cadence_days, 0) <= 0
        OR NOT EXISTS (
          SELECT 1
          FROM public.subscription_lines sl
          WHERE sl.subscription_id = pw.subscription_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_dunning_cases dc
          WHERE dc.subscription_id = pw.subscription_id
            AND dc.status = 'open'
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_cycles c
          WHERE c.subscription_id = pw.subscription_id
            AND (
              (c.scheduled_at = s.next_cycle_at AND c.status = 'paid')
              OR c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
            )
        )
        OR EXISTS (
          SELECT 1
          FROM public.commerce_orders o
          LEFT JOIN public.subscription_cycles c ON c.id = o.subscription_cycle_id
          WHERE o.subscription_id = pw.subscription_id
            AND o.status IN ('paid', 'fulfillment_pending', 'fulfilled')
            AND (
              (o.subscription_cycle_id IS NULL AND o.mode = 'subscription_cycle')
              OR c.scheduled_at = s.next_cycle_at
              OR c.status = 'payment_pending'
            )
        )
      ) ASC,
      pw.ends_at ASC,
      pw.id ASC
    FOR UPDATE OF s SKIP LOCKED
    LIMIT GREATEST(COALESCE(p_limit, 0), 0)
  LOOP
    v_scanned := v_scanned + 1;
    BEGIN
      SELECT *
      INTO v_subscription
      FROM public.subscriptions
      WHERE id = v_row.subscription_id
      FOR UPDATE;

      SELECT * INTO v_window
      FROM public.subscription_pause_windows
      WHERE id = v_row.pause_window_id
      FOR UPDATE;

      v_has_method_refs :=
        EXISTS (
          SELECT 1 FROM public.commerce_payment_method_refs pm
          WHERE pm.subscription_id = v_row.subscription_id
        )
        OR (
          v_subscription.payment_method_ref IS NOT NULL
          AND btrim(COALESCE(v_subscription.payment_method_ref, '')) <> ''
          AND EXISTS (
            SELECT 1 FROM public.commerce_payment_method_refs pm
            WHERE pm.provider_method_ref = v_subscription.payment_method_ref
          )
        );

      v_block_reason := NULL;
      IF NOT FOUND
        OR v_window.resumed_at IS NOT NULL
        OR NOT private.customer_pause_window_is_current(v_window)
        OR v_subscription.status <> 'paused'
      THEN
        v_block_reason := 'already_resumed';
      ELSIF private.customer_pause_duration(v_window.pause_preset) IS NULL
        OR v_window.ends_at IS NULL
        OR v_window.ends_at > p_now
      THEN
        v_block_reason := 'window_not_due';
      ELSIF v_subscription.payment_method_kind IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_kind, '')) = ''
        OR v_subscription.payment_method_ref IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_ref, '')) = ''
      THEN
        v_block_reason := 'payment_method_missing';
      ELSIF v_has_method_refs
        AND NOT EXISTS (
          SELECT 1 FROM public.commerce_payment_method_refs pm
          WHERE pm.subscription_id = v_row.subscription_id
            AND pm.client_id = v_subscription.client_id
            AND pm.provider_method_ref = v_subscription.payment_method_ref
            AND pm.active = true
            AND pm.status = 'active'
            AND (pm.expires_at IS NULL OR pm.expires_at > p_now)
        )
      THEN
        v_block_reason := 'payment_method_unusable';
      ELSIF v_subscription.next_cycle_at IS NULL
        OR COALESCE(v_subscription.cadence_days, 0) <= 0
      THEN
        v_block_reason := 'invalid_schedule';
      ELSIF NOT EXISTS (
        SELECT 1
        FROM public.subscription_lines sl
        WHERE sl.subscription_id = v_row.subscription_id
      ) THEN
        v_block_reason := 'missing_lines';
      ELSIF EXISTS (
        SELECT 1
        FROM public.subscription_dunning_cases dc
        WHERE dc.subscription_id = v_row.subscription_id
          AND dc.status = 'open'
      ) THEN
        v_block_reason := 'open_dunning';
      ELSIF EXISTS (
        SELECT 1
        FROM public.subscription_cycles c
        WHERE c.subscription_id = v_row.subscription_id
          AND (
            (c.scheduled_at = v_subscription.next_cycle_at AND c.status = 'paid')
            OR c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
          )
      ) OR EXISTS (
        SELECT 1
        FROM public.commerce_orders o
        LEFT JOIN public.subscription_cycles c ON c.id = o.subscription_cycle_id
        WHERE o.subscription_id = v_row.subscription_id
          AND o.status IN ('paid', 'fulfillment_pending', 'fulfilled')
          AND (
            (o.subscription_cycle_id IS NULL AND o.mode = 'subscription_cycle')
            OR c.scheduled_at = v_subscription.next_cycle_at
            OR c.status = 'payment_pending'
          )
      ) THEN
        v_block_reason := 'open_or_paid_cycle';
      END IF;

      IF v_block_reason IS NOT NULL THEN
        v_skipped := v_skipped + 1;
        v_block_reasons := jsonb_set(
          v_block_reasons,
          ARRAY[v_block_reason],
          to_jsonb(COALESCE((v_block_reasons ->> v_block_reason)::integer, 0) + 1),
          true
        );
        CONTINUE;
      END IF;

      v_next_cycle_at := greatest(
        v_subscription.next_cycle_at + (v_window.ends_at - v_window.starts_at), p_now
      );

      v_idempotency_key := 'subscription_auto_resume:' || v_row.pause_window_id::text;

      INSERT INTO public.subscription_events (
        subscription_id,
        event_type,
        idempotency_key,
        payload,
        occurred_at
      )
      VALUES (
        v_row.subscription_id,
        'subscription.system.auto_resume',
        v_idempotency_key,
        jsonb_build_object(
          'action', 'auto_resume',
          'pauseWindowId', v_row.pause_window_id,
          'pausePreset', v_window.pause_preset,
          'resumeAt', v_window.ends_at,
          'nextCycleAt', v_next_cycle_at,
          'policy', jsonb_build_object(
            'requiresPaymentMethod', true,
            'blocksOpenDunning', true,
            'blocksLockedUpcomingCycle', true
          )
        ),
        p_now
      )
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING id INTO v_event_id;

      IF v_event_id IS NULL THEN
        v_skipped := v_skipped + 1;
        v_block_reasons := jsonb_set(
          v_block_reasons,
          ARRAY['already_resumed'],
          to_jsonb(COALESCE((v_block_reasons ->> 'already_resumed')::integer, 0) + 1),
          true
        );
        CONTINUE;
      END IF;

      UPDATE public.subscriptions
      SET status = 'active',
          next_cycle_at = v_next_cycle_at,
          updated_at = p_now
      WHERE id = v_row.subscription_id;

      UPDATE public.subscription_pause_windows
      SET resumed_at = p_now,
          updated_at = p_now,
          event_id = COALESCE(v_event_id, event_id)
      WHERE id = v_row.pause_window_id
        AND resumed_at IS NULL;

      v_resumed := v_resumed + 1;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failed = 0,
    'scanned', v_scanned,
    'resumed', v_resumed,
    'skipped', v_skipped,
    'failed', v_failed
  ) || CASE
    WHEN v_skipped > 0 THEN jsonb_build_object(
      'skippedRows', v_skipped,
      'blockReasons', v_block_reasons
    )
    ELSE '{}'::jsonb
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_auto_resume_due(integer, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.subscription_auto_resume_due(integer, timestamp with time zone) TO service_role;

DROP FUNCTION public.subscription_list_due_for_renewal(integer, timestamp with time zone);

CREATE FUNCTION public.subscription_list_due_for_renewal(
  p_limit integer DEFAULT 50,
  p_as_of timestamp with time zone DEFAULT now()
) RETURNS TABLE(
  subscription_id uuid,
  client_id uuid,
  next_cycle_at timestamp with time zone,
  cadence_days integer,
  template_version integer,
  currency text,
  region_code text,
  provider_kind text,
  provider_customer_ref text,
  provider_method_ref text,
  method_kind text,
  status text,
  payer_email text,
  payer_name text,
  method_status text,
  method_active boolean,
  method_expires_at timestamp with time zone,
  method_client_id uuid,
  retry_attempt integer
)
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit <= 0 OR p_limit > 500 THEN
    RAISE EXCEPTION 'subscription_list_due_for_renewal: p_limit must be between 1 and 500'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    WITH retry_due AS (
      SELECT
        s.id          AS subscription_id,
        s.client_id   AS client_id,
        c.scheduled_at AS next_cycle_at,
        s.cadence_days,
        s.template_version,
        s.currency,
        s.region_code,
        m.provider_kind,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_customer_ref
          ELSE NULL
        END AS provider_customer_ref,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_method_ref
          ELSE NULL
        END AS provider_method_ref,
        COALESCE(m.method_kind, s.payment_method_kind, '') AS method_kind,
        m.status,
        cl.email AS payer_email,
        NULLIF(btrim(concat_ws(' ', cl.first_name, cl.last_name)), '') AS payer_name,
        m.status AS method_status,
        m.active AS method_active,
        m.expires_at AS method_expires_at,
        m.client_id AS method_client_id,
        c.retry_attempt::integer AS retry_attempt,
        c.next_retry_at AS lane_due_at
      FROM public.subscriptions s
      JOIN public.clients cl
        ON cl.id = s.client_id
      JOIN public.subscription_cycles c
        ON c.subscription_id = s.id
       AND c.status = 'retry_scheduled'
       AND c.next_retry_at IS NOT NULL
       AND c.next_retry_at <= p_as_of
       -- The invoker can read payment transitions, but not subscription_events.
       -- An operator-cleared absence has no charge and consumes no retry rung.
       AND (EXISTS (
         SELECT FROM public.commerce_payment_intents i
         JOIN public.commerce_payment_attempts a ON a.id=i.active_attempt_id AND a.payment_intent_id=i.id
         JOIN public.commerce_payment_state_transitions e ON e.payment_attempt_id=a.id AND e.payment_intent_id=i.id
         WHERE i.subscription_cycle_id=c.id AND i.subscription_id=s.id AND (
           (c.retry_attempt BETWEEN 1 AND 3 AND i.status='failed' AND a.status='failed'
             AND e.transition_kind='business_result' AND e.to_status='failed' AND e.reason='state_changed'
             AND e.payload->>'source'='payment.control.v0'
             AND a.failure_class IN ('soft_retryable','soft_retry_delayed')
             AND coalesce(a.failure_reason,'') NOT IN ('payment_method_revoked','payment_method_requires_action',
               'off_session_sca_required','payment_method_invalid','missing_provider_method_ref','provider_execution_indeterminate')
             AND c.next_retry_at>=e.occurred_at+(ARRAY[24,72,168])[c.retry_attempt]*interval '1 hour')
           OR (c.retry_attempt>=0 AND a.failure_reason='prepared_without_provider_ack_operator_cleared'
             AND a.status='cancelled' AND i.status NOT IN ('succeeded','refunded','partially_refunded','disputed')
             AND e.transition_kind='attempt' AND e.to_status='cancelled' AND e.reason=a.failure_reason
             AND e.payload->>'providerAttemptSequence'=a.metadata->>'providerAttemptSequence')))
         OR EXISTS (
         SELECT 1 FROM public.subscription_dunning_cases dc
         JOIN public.subscription_payment_recovery_tokens rt ON rt.id::text=dc.metadata->>'recoveryTokenId'
         WHERE dc.cycle_id=c.id AND dc.status='open'
           AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text
           AND rt.case_id=dc.id AND rt.subscription_id=s.id AND rt.cycle_id=c.id AND rt.client_id=s.client_id
           AND rt.purpose='repair_payment' AND NOT (rt.metadata ? 'dispatchKey')
           AND rt.metadata->>'authorizedRetryAttempt'=c.retry_attempt::text
           AND rt.used_at IS NOT NULL AND rt.revoked_at IS NULL AND rt.expires_at > p_as_of))
       -- Quarantine skip (retry lane). A bare timestamp comparison, never a
       -- status: an elapsed value re-admits the row on the very next pass with
       -- no unquarantine write required, so a lost clear cannot strand anyone.
       AND (c.renewal_quarantined_until IS NULL OR c.renewal_quarantined_until <= p_as_of)
      LEFT JOIN LATERAL (
        SELECT pm.id, pm.provider_kind, pm.provider_customer_ref, pm.provider_method_ref,
               pm.method_kind, pm.status, pm.active, pm.expires_at, pm.client_id,
               pm.updated_at, pm.created_at
          FROM public.commerce_payment_method_refs pm
         WHERE pm.subscription_id = s.id
           AND (NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases dc
                  WHERE dc.cycle_id=c.id AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text)
             OR EXISTS (SELECT 1 FROM public.subscription_dunning_cases dc
                JOIN public.subscription_payment_recovery_tokens rt ON rt.id::text=dc.metadata->>'recoveryTokenId'
               WHERE dc.cycle_id=c.id AND dc.status='open'
                 AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text
                 AND dc.metadata->>'recoveryMethodId'=pm.id::text
                 AND rt.revoked_at IS NULL AND rt.used_at IS NOT NULL AND rt.expires_at > p_as_of))
         ORDER BY
           (pm.active = true AND pm.status = 'active') DESC,
           pm.active DESC,
           pm.updated_at DESC,
           pm.created_at DESC
         LIMIT 1
      ) m ON true
      WHERE s.status = 'active'
        -- The immutable first refusal can be contradicted by a verified duplicate
        -- or a prior reader that treated an attempt code as terminal. Check all
        -- correlated attempts. Only a scoped replacement can leave an instrument
        -- stop behind. A possible collection follows the payment across methods.
        AND (c.retry_attempt=0 OR NOT EXISTS (
          SELECT FROM public.commerce_payment_intents i
          JOIN public.commerce_payment_attempts a ON a.payment_intent_id=i.id AND a.payment_id=i.payment_id
          CROSS JOIN LATERAL (SELECT a.provider='tpay' AS session_based) rail
          CROSS JOIN LATERAL (SELECT
            a.request_payload->>'paymentMethodRef' IS NULL OR a.request_payload->>'paymentMethodRef'=m.provider_method_ref
              OR NOT EXISTS (SELECT FROM public.subscription_dunning_cases dc
                  WHERE dc.cycle_id=c.id AND dc.status='open' AND dc.metadata->>'recoveryMethodId'=m.id::text
                    AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text) AS same_instrument,
            rail.session_based, CASE WHEN rail.session_based THEN a.provider_session_id ELSE a.provider_attempt_id END AS poll_ref
          ) binding
          CROSS JOIN LATERAL (SELECT greatest(
            (SELECT max(t.occurred_at) FROM public.commerce_payment_state_transitions t
              WHERE t.payment_intent_id=i.id AND t.payment_attempt_id=a.id AND t.transition_kind='business_result'
                AND t.to_status='failed' AND t.reason='state_changed'),
            (SELECT max(f.checked_at) FROM public.commerce_payment_reconciliation_runs f
              WHERE f.payment_intent_id=i.id AND f.payment_attempt_id=a.id AND f.provider=a.provider
                AND f.provider_payment_id=binding.poll_ref AND f.payload->>'normalizedStatus'='failed')
          ) AS confirmed_at) terminal
          WHERE i.subscription_cycle_id=c.id AND i.subscription_id=s.id AND (
            (binding.same_instrument AND a.failure_class IN ('hard_do_not_retry','mandate_dead'))
            -- The synchronous result can be the only retained refusal. Also
            -- inspect raw diagnostics hidden by an older webhook classifier.
            OR (a.response_payload->>'providerDeclined'='true'
              AND a.response_payload->>'providerStatus' NOT IN ('requires_payment_method','failed','canceled'))
            OR (binding.same_instrument AND EXISTS (
              SELECT FROM (
                SELECT a.response_payload AS payload, NULL::text AS projected_class
                UNION ALL SELECT w.payload,w.payload#>>'{openlupEvidence,refusal,code}' FROM public.inbound_provider_events w
                WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
                  AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
                  AND w.event_type='payment.failed'
              ) retained
              CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
                coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
              WHERE payload ? 'declineEvidence'
                OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus'='canceled')
                OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
                  OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
                  OR diagnostic->>'adviceOrigin'='inferred'))
                OR jsonb_typeof(errors)<>'array'
                OR EXISTS (
                  SELECT FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
                    || jsonb_build_array(nullif(diagnostic->>'code',projected_class),diagnostic->>'declineCode')) codes(value)
                  WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
                    'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                    AND NOT (coalesce(a.failure_class,'')='soft_retry_delayed'
                      AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
            ))
            OR EXISTS (
              SELECT FROM public.inbound_provider_events w
              CROSS JOIN LATERAL (SELECT w.payload#>'{openlupEvidence,refusal}' AS refusal) facts
              WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
                AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
                AND (w.event_type IN ('payment.succeeded','payment.refunded','payment.disputed')
                  OR (w.event_type='payment.requires_action' AND (w.received_at<terminal.confirmed_at) IS NOT TRUE)
                  OR (w.event_type='payment.failed' AND binding.same_instrument AND (
                    refusal->>'code' IN ('soft_retryable','soft_retry_delayed')
                    AND refusal->>'code'=a.failure_class
                    AND w.amount_cents=a.amount_cents AND w.currency=a.currency
                    AND coalesce(w.payload#>>'{openlupEvidence,outcome}','failed')='failed'
                    AND (NOT (w.payload ? 'failureEvidence') OR w.payload#>'{failureEvidence,refusalVerified}'='true'::jsonb)
                    AND coalesce(refusal->>'adviceCode','try_again_later')='try_again_later'
                    AND jsonb_typeof(refusal->'hints')='array' AND refusal->'hints' <@ '["transient","limitExceeded"]'::jsonb
                    AND (refusal->>'code'='soft_retry_delayed' OR NOT coalesce(refusal->'hints' ? 'limitExceeded',false))
                  ) IS NOT TRUE)))
            OR EXISTS (
              SELECT FROM public.commerce_payment_reconciliation_runs r
              CROSS JOIN LATERAL (SELECT r.payload->'providerPayload' AS raw) facts
              WHERE r.payment_intent_id=i.id AND r.payment_attempt_id=a.id AND r.provider=a.provider
                AND r.provider_payment_id=binding.poll_ref AND (r.provider_status<>'claiming' OR r.payload ? 'normalizedStatus')
                AND CASE WHEN r.payload->>'normalizedStatus'='failed' THEN (
                  lower(btrim(r.provider_status)) IN ('requires_payment_method','failed','failure','error','false','declined','rejected')
                  AND r.payload->>'providerStatus'=r.provider_status AND raw->>'status'=r.provider_status
                  AND NOT (raw ? 'reconciliationMismatch')
                  AND coalesce(r.payload->>'currency',a.currency)=a.currency
                  AND coalesce(raw->>'paymentIntentId',raw->>'transactionId',binding.poll_ref)=binding.poll_ref
                  AND coalesce(r.payload->>'resultStatus','failed')='failed'
                  AND (NOT (raw ? 'failureEvidence') OR raw#>'{failureEvidence,refusalVerified}'='true'::jsonb)
                  AND (NOT binding.same_instrument OR (
                    raw->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
                    AND raw->>'failureClass'=a.failure_class
                    AND coalesce(raw->>'lastPaymentErrorType','card_error')='card_error'
                    AND NOT EXISTS (
                      SELECT FROM unnest(ARRAY[raw->>'lastPaymentErrorCode',raw->>'declineCode',
                        raw#>>'{failureEvidence,code}',raw#>>'{failureEvidence,declineCode}']) AS codes(code)
                      WHERE code NOT IN ('card_declined','generic_decline','do_not_honor','approve_with_id',
                        'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                        AND NOT (a.failure_class='soft_retry_delayed'
                          AND code IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
                    AND coalesce(raw->>'adviceCode','try_again_later')='try_again_later'
                    AND coalesce(raw#>>'{failureEvidence,adviceCode}','try_again_later')='try_again_later'
                    AND jsonb_typeof(coalesce(raw->'neutralReasonHints','[]'))='array'
                    AND coalesce(raw->'neutralReasonHints','[]') <@ '["transient","limitExceeded"]'::jsonb
                    AND (raw->>'failureClass'='soft_retry_delayed' OR NOT coalesce(raw->'neutralReasonHints' ? 'limitExceeded',false))
                    AND (NOT binding.session_based OR raw->>'declineCode' IS NULL)))
                ) IS NOT TRUE
                ELSE r.payload->>'normalizedStatus' IS DISTINCT FROM 'pending'
                  OR lower(btrim(r.provider_status)) NOT IN ('pending','new','created','processing','in_progress','pending_confirmation')
                  OR coalesce(r.payload->>'providerStatus',r.provider_status)<>r.provider_status
                  OR coalesce(raw->>'status',r.provider_status)<>r.provider_status
                  OR (r.checked_at<terminal.confirmed_at) IS NOT TRUE
                END)
          )
        ))
      ORDER BY c.next_retry_at ASC, s.id ASC
      LIMIT p_limit
      FOR UPDATE OF s SKIP LOCKED
    ),
    normal_due AS (
      SELECT
        s.id          AS subscription_id,
        s.client_id   AS client_id,
        s.next_cycle_at,
        s.cadence_days,
        s.template_version,
        s.currency,
        s.region_code,
        m.provider_kind,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_customer_ref
          ELSE NULL
        END AS provider_customer_ref,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_method_ref
          ELSE NULL
        END AS provider_method_ref,
        COALESCE(m.method_kind, s.payment_method_kind, '') AS method_kind,
        m.status,
        cl.email AS payer_email,
        NULLIF(btrim(concat_ws(' ', cl.first_name, cl.last_name)), '') AS payer_name,
        m.status AS method_status,
        m.active AS method_active,
        m.expires_at AS method_expires_at,
        m.client_id AS method_client_id,
        0::integer AS retry_attempt,
        s.next_cycle_at AS lane_due_at
      FROM public.subscriptions s
      JOIN public.clients cl
        ON cl.id = s.client_id
      LEFT JOIN LATERAL (
        SELECT pm.provider_kind, pm.provider_customer_ref, pm.provider_method_ref,
               pm.method_kind, pm.status, pm.active, pm.expires_at, pm.client_id,
               pm.updated_at, pm.created_at
          FROM public.commerce_payment_method_refs pm
         WHERE pm.subscription_id = s.id
         ORDER BY
           (pm.active = true AND pm.status = 'active') DESC,
           pm.active DESC,
           pm.updated_at DESC,
           pm.created_at DESC
         LIMIT 1
      ) m ON true
      WHERE s.status = 'active'
        AND s.next_cycle_at IS NOT NULL
        AND s.next_cycle_at <= p_as_of
        -- Waiting obligations are reconsidered by the fair stock-wait reader.
        AND NOT EXISTS (
          SELECT 1 FROM public.subscription_stock_wait_cases wait_case
           WHERE wait_case.subscription_id=s.id AND wait_case.scheduled_at=s.next_cycle_at
             AND wait_case.state IN ('waiting','stock_secured')
        )
        AND NOT EXISTS (
          SELECT 1
            FROM public.subscription_cycles c
           WHERE c.subscription_id = s.id
             AND c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
        )
        -- Quarantine skip (normal lane). The open-cycle guard above already
        -- hides the common case, so this covers the row whose cycle left those
        -- statuses while still quarantined; without it the same failing row
        -- would come straight back through the other lane.
        AND NOT EXISTS (
          SELECT 1
            FROM public.subscription_cycles c
           WHERE c.subscription_id = s.id
             AND c.renewal_quarantined_until > p_as_of
        )
      ORDER BY s.next_cycle_at ASC, s.id ASC
      LIMIT p_limit
      FOR UPDATE OF s SKIP LOCKED
    ),
    retry_ranked AS (
      SELECT
        r.*,
        row_number() OVER (ORDER BY r.lane_due_at ASC, r.subscription_id ASC) AS lane_rank,
        0 AS lane_priority
      FROM retry_due r
    ),
    normal_ranked AS (
      SELECT
        n.*,
        row_number() OVER (ORDER BY n.lane_due_at ASC, n.subscription_id ASC) AS lane_rank,
        1 AS lane_priority
      FROM normal_due n
    )
    SELECT
      due.subscription_id,
      due.client_id,
      due.next_cycle_at,
      due.cadence_days,
      due.template_version,
      due.currency,
      due.region_code,
      due.provider_kind,
      due.provider_customer_ref,
      due.provider_method_ref,
      due.method_kind,
      due.status,
      due.payer_email,
      due.payer_name,
      due.method_status,
      due.method_active,
      due.method_expires_at,
      due.method_client_id,
      due.retry_attempt
    FROM (
      SELECT * FROM retry_ranked
      UNION ALL
      SELECT * FROM normal_ranked
    ) due
    ORDER BY due.lane_rank ASC, due.lane_priority ASC, due.next_cycle_at ASC, due.subscription_id ASC
    LIMIT p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_list_due_for_renewal(integer, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.subscription_list_due_for_renewal(integer, timestamp with time zone) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_payment_control_prepare_provider_attempt(
  p_idempotency_key text,
  p_payment_intent_id uuid,
  p_provider text,
  p_provider_idempotency_key text,
  p_provider_request_fingerprint text,
  p_provider_flow text,
  p_payment_method_ref text,
  p_request_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $_$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.prepare_provider';
  v_session_provider constant text := 'tpay';
  v_inline_bank_flow boolean := p_provider = 'tpay';
  v_intent_hint record;
  v_intent_hint_found boolean := false;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_active_attempt public.commerce_payment_attempts%ROWTYPE;
  v_observed_success_attempt public.commerce_payment_attempts%ROWTYPE;
  v_subscription_status text;
  v_recovery_case public.subscription_dunning_cases%ROWTYPE;
  v_recovery_cycle public.subscription_cycles%ROWTYPE;
  v_recovery_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_recovery_method public.commerce_payment_method_refs%ROWTYPE;
  v_inline_retry boolean := COALESCE(p_request_payload->>'source', '') =
    'commerce.checkout-inline-recovery.prepare.v1';
  v_expected_attempt_id uuid;
  v_inline_purchase_context text;
BEGIN
  IF v_inline_retry THEN
    IF COALESCE(p_request_payload->>'expectedPaymentAttemptId', '') !~
         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      OR COALESCE(p_request_payload->>'retryRequestId', '') !~
         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      OR COALESCE(p_request_payload->>'purchaseContext', '') NOT IN ('one_time', 'subscription_initial')
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_invalid_context'
        USING ERRCODE = '22023';
    END IF;
    v_expected_attempt_id := (p_request_payload->>'expectedPaymentAttemptId')::uuid;
    v_inline_purchase_context := p_request_payload->>'purchaseContext';
  END IF;

  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_intent_id IS NULL
    OR p_provider IS NULL OR btrim(p_provider) = ''
    OR p_provider_idempotency_key IS NULL OR btrim(p_provider_idempotency_key) = ''
    OR p_provider_request_fingerprint IS NULL OR btrim(p_provider_request_fingerprint) = ''
    OR p_provider_flow IS NULL OR btrim(p_provider_flow) = ''
    OR p_provider_flow NOT IN (
      'one_time_payment', 'setup_reusable_method', 'off_session_payment',
      'blik_one_time', 'blik_one_click', 'pbl_one_time',
      'blik_recurring_activation', 'recurring_charge'
    )
  THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- Resolve the aggregate without a row lock, then acquire the aggregate root
  -- before any payment row. The intent is re-read under lock below.
  SELECT payment_intent.target_kind, payment_intent.subscription_id,
         payment_intent.order_id
    INTO v_intent_hint
   FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id;
  v_intent_hint_found := FOUND;

  IF v_intent_hint_found AND v_intent_hint.subscription_id IS NOT NULL THEN
    SELECT subscription.status
      INTO v_subscription_status
      FROM public.subscriptions subscription
     WHERE subscription.id = v_intent_hint.subscription_id
     FOR UPDATE;
  END IF;

  IF v_intent_hint_found AND v_intent_hint.order_id IS NOT NULL THEN
    SELECT *
      INTO v_order
      FROM public.commerce_orders checkout_order
     WHERE checkout_order.id = v_intent_hint.order_id
     FOR UPDATE;
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  IF v_intent_hint.target_kind IS DISTINCT FROM v_intent.target_kind
    OR v_intent_hint.subscription_id IS DISTINCT FROM v_intent.subscription_id
    OR v_intent_hint.order_id IS DISTINCT FROM v_intent.order_id
  THEN
    RAISE EXCEPTION 'payment_control_intent_aggregate_changed'
      USING ERRCODE = '55000';
  END IF;

  IF v_inline_retry AND (
    v_order.id IS NULL
    OR v_order.status <> 'pending_payment'
    OR COALESCE(v_order.metadata->>'paymentStatus', '') = 'expired'
  ) THEN
    RAISE EXCEPTION 'payment_control_inline_retry_order_not_payable'
      USING ERRCODE = '55000';
  END IF;

  IF v_intent.status IN (
    'succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed'
  ) THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- Preserve exact replay/fingerprint behavior after the aggregate fence.
  IF EXISTS (
    SELECT 1
      FROM public.commerce_idempotency_keys
     WHERE scope = v_scope
       AND idempotency_key = p_idempotency_key
  ) THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- Cycle-wide moved-money fence across sibling intents on the same subscription cycle.
  -- Checked read-only on sibling rows so lock ordering stays strictly root -> order -> intent -> cycle.
  IF v_intent.target_kind = 'subscription_cycle'
    AND v_intent.subscription_cycle_id IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM public.commerce_payment_intents sibling_intent
       WHERE sibling_intent.subscription_cycle_id = v_intent.subscription_cycle_id
         AND sibling_intent.id <> v_intent.id
         AND (
           sibling_intent.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed')
           OR EXISTS (
             SELECT 1
               FROM public.commerce_payment_attempts sibling_attempt
              WHERE sibling_attempt.payment_intent_id = sibling_intent.id
                AND (
                  sibling_attempt.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed')
                  OR EXISTS (
                    SELECT 1
                      FROM public.inbound_provider_events provider_event
                     WHERE provider_event.payment_intent_id = sibling_attempt.payment_intent_id
                       AND provider_event.payment_attempt_id = sibling_attempt.id
                       AND provider_event.provider = sibling_attempt.provider
                       AND provider_event.provider_payment_id = sibling_attempt.provider_attempt_id
                       AND provider_event.signature_verified IS TRUE
                       AND provider_event.event_type IN ('payment.succeeded', 'payment.refunded', 'payment.disputed')
                  )
                  OR EXISTS (
                    SELECT 1
                      FROM public.commerce_payment_reconciliation_runs reconciliation
                     WHERE reconciliation.payment_intent_id = sibling_attempt.payment_intent_id
                       AND reconciliation.payment_attempt_id = sibling_attempt.id
                       AND reconciliation.provider = sibling_attempt.provider
                       AND reconciliation.provider_payment_id = CASE
                         WHEN sibling_attempt.provider = v_session_provider
                           THEN sibling_attempt.provider_session_id
                         ELSE sibling_attempt.provider_attempt_id
                       END
                       AND reconciliation.payload->>'normalizedStatus' = 'succeeded'
                  )
                )
           )
         )
    )
  THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE = '55000';
  END IF;

  -- A verified provider success can be durable before local result application
  -- converges the attempt and intent. Returning that exact attempt as a replay
  -- keeps every caller behind the existing provider_attempt_in_flight boundary
  -- and prevents not-chargeable cleanup from cancelling an already-paid order.
  SELECT payment_attempt.*
    INTO v_observed_success_attempt
    FROM public.commerce_payment_attempts payment_attempt
   WHERE payment_attempt.payment_intent_id = v_intent.id
     AND payment_attempt.payment_id = v_intent.payment_id
     AND (
       EXISTS (
         SELECT 1
           FROM public.inbound_provider_events provider_event
          WHERE provider_event.payment_intent_id = payment_attempt.payment_intent_id
            AND provider_event.payment_attempt_id = payment_attempt.id
            AND provider_event.provider = payment_attempt.provider
            AND provider_event.provider_payment_id = payment_attempt.provider_attempt_id
            AND provider_event.signature_verified IS TRUE
            AND provider_event.event_type IN ('payment.succeeded', 'payment.refunded', 'payment.disputed')
       )
       OR EXISTS (
         SELECT 1
           FROM public.commerce_payment_reconciliation_runs reconciliation
          WHERE reconciliation.payment_intent_id = payment_attempt.payment_intent_id
            AND reconciliation.payment_attempt_id = payment_attempt.id
            AND reconciliation.provider = payment_attempt.provider
            AND reconciliation.provider_payment_id = CASE
              WHEN payment_attempt.provider = v_session_provider
                THEN payment_attempt.provider_session_id
              ELSE payment_attempt.provider_attempt_id
            END
            AND reconciliation.payload->>'normalizedStatus' = 'succeeded'
       )
     )
   ORDER BY payment_attempt.created_at DESC, payment_attempt.id DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'paymentAttempt', jsonb_build_object(
        'id', v_observed_success_attempt.id,
        'paymentIntentId', v_observed_success_attempt.payment_intent_id,
        'status', v_observed_success_attempt.status,
        'provider', v_observed_success_attempt.provider,
        'providerAttemptId', v_observed_success_attempt.provider_attempt_id,
        'providerSessionId', v_observed_success_attempt.provider_session_id,
        'nextActionKind', v_observed_success_attempt.next_action_kind,
        'idempotencyKey', v_observed_success_attempt.idempotency_key,
        'replayed', true
      )
    );
  END IF;

  IF v_inline_retry THEN
    IF v_intent.status <> 'failed'
      OR v_intent.active_attempt_id IS DISTINCT FROM v_expected_attempt_id
      OR v_intent.order_id IS DISTINCT FROM v_intent_hint.order_id
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch'
        USING ERRCODE = '55000';
    END IF;

    SELECT *
      INTO v_active_attempt
      FROM public.commerce_payment_attempts payment_attempt
     WHERE payment_attempt.id = v_expected_attempt_id
       AND payment_attempt.payment_intent_id = v_intent.id
       AND payment_attempt.payment_id = v_intent.payment_id
     FOR UPDATE;

    IF NOT FOUND OR v_active_attempt.status <> 'failed' THEN
      RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch'
        USING ERRCODE = '55000';
    END IF;

    IF v_inline_purchase_context = 'subscription_initial' THEN
      IF v_intent.target_kind <> 'subscription_cycle'
        OR v_subscription_status IS DISTINCT FROM 'pending_activation'
        OR NOT (
          (p_provider = 'stripe' AND p_provider_flow = 'one_time_payment')
          OR (v_inline_bank_flow AND p_provider_flow = 'blik_recurring_activation')
        )
      THEN
        RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch'
          USING ERRCODE = '55000';
      END IF;
    ELSIF v_intent.target_kind <> 'one_time_order'
      OR NOT (
        (p_provider = 'stripe' AND p_provider_flow = 'one_time_payment')
        OR (v_inline_bank_flow AND p_provider_flow = 'blik_one_time')
      )
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF v_intent.target_kind = 'subscription_cycle'
    AND (v_subscription_status IS NULL OR v_subscription_status NOT IN ('pending_activation', 'active'))
  THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.commerce_payment_attempts payment_attempt
       WHERE payment_attempt.payment_intent_id = v_intent.id
         AND payment_attempt.status NOT IN (
           'blocked_preflight', 'failed', 'cancelled', 'expired'
         )
    ) THEN
      UPDATE public.commerce_payment_intents
         SET status = 'cancelled',
             failure_reason = 'subscription_not_chargeable',
             updated_at = now()
       WHERE id = v_intent.id
         AND status IN ('created', 'failed');

      UPDATE public.subscription_cycles
         SET status = 'cancelled',
             next_retry_at = NULL,
             failure_reason = 'subscription_not_chargeable',
             updated_at = now()
       WHERE id = v_intent.subscription_cycle_id
         AND subscription_id = v_intent.subscription_id
         AND status IN ('payment_pending', 'retry_scheduled');

      UPDATE public.commerce_orders
         SET status = 'cancelled',
             metadata = metadata || jsonb_build_object(
               'paymentStatus', 'cancelled',
               'cancelReason', 'subscription_not_chargeable',
               'source', 'payment.control.prepare'
             ),
             updated_at = now()
       WHERE id = v_intent.order_id
         AND status = 'pending_payment';
    END IF;

    RETURN jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'paymentAttemptAdmission', jsonb_build_object(
        'status', 'skipped_not_chargeable',
        'reason', 'payment_control_subscription_not_chargeable',
        'paymentIntentId', v_intent.id
      )
    );
  END IF;

  IF v_intent.active_attempt_id IS NOT NULL THEN
    SELECT *
      INTO v_active_attempt
      FROM public.commerce_payment_attempts payment_attempt
     WHERE payment_attempt.id = v_intent.active_attempt_id
     FOR UPDATE;

    IF FOUND AND v_active_attempt.status NOT IN (
      'blocked_preflight', 'failed', 'cancelled', 'expired'
    ) THEN
      RETURN jsonb_build_object(
        'contractVersion', 'commerce.v0',
        'paymentAttempt', jsonb_build_object(
          'id', v_active_attempt.id,
          'paymentIntentId', v_active_attempt.payment_intent_id,
          'status', v_active_attempt.status,
          'provider', v_active_attempt.provider,
          'providerAttemptId', v_active_attempt.provider_attempt_id,
          'providerSessionId', v_active_attempt.provider_session_id,
          'nextActionKind', v_active_attempt.next_action_kind,
          'idempotencyKey', v_active_attempt.idempotency_key,
          'replayed', true
        )
      );
    END IF;
  END IF;

  -- Exhausted repair is admitted only for the method authorized by the token.
  -- Root/order/intent locks above serialize this decision with cancellation.
  SELECT * INTO v_recovery_cycle FROM public.subscription_cycles WHERE id=v_intent.subscription_cycle_id FOR UPDATE;
  SELECT * INTO v_recovery_case FROM public.subscription_dunning_cases WHERE cycle_id=v_recovery_cycle.id;
  IF v_recovery_cycle.paid_at IS NOT NULL OR v_recovery_cycle.status IN ('paid','cancelled','skipped') THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;

  -- Bind supplied renewal rung and provider attempt sequence to durable cycle state.
  IF v_intent.target_kind = 'subscription_cycle'
    AND v_subscription_status = 'active'
    AND NOT v_inline_retry
  THEN
    IF p_request_payload IS NOT NULL
      AND (p_request_payload ? 'retryAttempt')
      AND jsonb_typeof(p_request_payload->'retryAttempt') = 'number'
      AND COALESCE(p_request_payload->>'retryAttempt', '') ~ '^-?[0-9]+$'
      AND (p_request_payload->>'retryAttempt')::integer IS DISTINCT FROM v_recovery_cycle.retry_attempt
    THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE = '55000';
    END IF;

    IF p_request_payload IS NOT NULL
      AND (p_request_payload ? 'providerAttemptSequence')
      AND jsonb_typeof(p_request_payload->'providerAttemptSequence') = 'number'
      AND COALESCE(p_request_payload->>'providerAttemptSequence', '') ~ '^-?[0-9]+$'
      AND (p_request_payload->>'providerAttemptSequence')::integer IS DISTINCT FROM v_recovery_cycle.provider_attempt_sequence
    THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE = '55000';
    END IF;
  END IF;

  -- Only the validated, customer-initiated activation retry above can
  -- proceed without a renewal schedule after an initial checkout decline.
  IF (v_inline_retry AND v_inline_purchase_context = 'subscription_initial'
      AND v_subscription_status = 'pending_activation') IS NOT TRUE
    AND v_recovery_cycle.retry_attempt>0 AND (v_recovery_cycle.status<>'retry_scheduled'
      OR v_recovery_cycle.next_retry_at IS NULL
      OR v_recovery_cycle.next_retry_at>now() OR v_recovery_cycle.renewal_quarantined_until>now()
      OR NOT (
        (v_intent.status = 'failed' AND EXISTS (
          SELECT FROM public.commerce_payment_attempts a JOIN public.subscription_events e
            ON e.cycle_id=v_recovery_cycle.id AND e.payload->>'paymentAttemptId'=a.id::text
          WHERE a.id=v_intent.active_attempt_id AND a.payment_intent_id=v_intent.id AND a.status='failed'
            AND e.payload->>'source'='payment.control.v0' AND e.payload->>'retryAttempt'=v_recovery_cycle.retry_attempt::text
            AND ((a.failure_class IN ('soft_retryable','soft_retry_delayed') AND v_recovery_cycle.retry_attempt BETWEEN 1 AND 3
              AND e.event_type='subscription.retry_scheduled' AND (e.payload->>'nextRetryAt')::timestamptz<=v_recovery_cycle.next_retry_at
              AND v_recovery_cycle.next_retry_at>=e.occurred_at+(ARRAY[24,72,168])[v_recovery_cycle.retry_attempt]*interval '1 hour')
             OR (v_recovery_case.status='open' AND v_recovery_case.failed_payment_attempt_id=a.id
              AND a.failure_class IN ('soft_retryable','soft_retry_delayed','indeterminate')
              AND v_recovery_case.metadata->>'recoveryRetryAttempt'=v_recovery_cycle.retry_attempt::text))))
        OR (v_intent.status IN ('requires_action', 'processing', 'failed') AND EXISTS (
          SELECT FROM public.commerce_payment_attempts a
          JOIN public.commerce_payment_state_transitions t
            ON t.payment_attempt_id = a.id AND t.payment_intent_id = v_intent.id
          WHERE a.id = v_intent.active_attempt_id
            AND a.payment_intent_id = v_intent.id
            AND a.status = 'cancelled'
            AND a.failure_reason = 'prepared_without_provider_ack_operator_cleared'
            AND t.transition_kind = 'attempt'
            AND t.to_status = 'cancelled'
            AND t.reason = a.failure_reason
            AND t.payload->>'providerAttemptSequence' = a.metadata->>'providerAttemptSequence')))) THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;
  IF v_recovery_case.status='open' AND (v_recovery_cycle.retry_attempt >= 4
      OR v_recovery_case.metadata->>'recoveryRetryAttempt'=v_recovery_cycle.retry_attempt::text) THEN
    SELECT * INTO v_recovery_token FROM public.subscription_payment_recovery_tokens
     WHERE id::text=v_recovery_case.metadata->>'recoveryTokenId' FOR UPDATE;
    IF v_recovery_cycle.status <> 'retry_scheduled' OR v_recovery_cycle.next_retry_at IS NULL
       OR v_recovery_token.purpose IS DISTINCT FROM 'repair_payment'
       OR v_recovery_token.metadata->>'authorizedMethodRef' IS DISTINCT FROM p_payment_method_ref
       OR v_recovery_token.id IS NULL OR v_recovery_token.revoked_at IS NOT NULL
       OR v_recovery_token.used_at IS NULL
       OR v_recovery_token.case_id IS DISTINCT FROM v_recovery_case.id
       OR v_recovery_token.subscription_id IS DISTINCT FROM v_intent.subscription_id
       OR v_recovery_token.cycle_id IS DISTINCT FROM v_recovery_cycle.id
       OR v_recovery_token.client_id IS DISTINCT FROM v_order.client_id
       OR v_recovery_token.order_id IS DISTINCT FROM v_order.id
       OR v_recovery_token.metadata->>'authorizedRetryAttempt' IS DISTINCT FROM v_recovery_cycle.retry_attempt::text
       OR (v_recovery_token.metadata ? 'dispatchKey' AND v_recovery_token.metadata->>'dispatchKey' <> p_idempotency_key) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
    END IF;
  END IF;

  -- Scheduled retries, scoped repairs, AND initial off-session renewals with method
  -- refs must still own the exact usable method under row lock.
  IF v_recovery_token.id IS NOT NULL
    OR (v_recovery_cycle.retry_attempt > 0 AND v_recovery_cycle.status = 'retry_scheduled' AND NOT v_inline_retry)
    OR (
      v_intent.target_kind = 'subscription_cycle'
      AND v_subscription_status = 'active'
      AND NOT v_inline_retry
      AND v_recovery_cycle.retry_attempt = 0
      AND p_provider_flow IN ('off_session_payment', 'recurring_charge')
      AND (
        EXISTS (SELECT 1 FROM public.commerce_payment_method_refs pm WHERE pm.subscription_id = v_intent.subscription_id)
        OR EXISTS (
          SELECT 1 FROM public.commerce_payment_method_refs pm
          WHERE pm.provider_kind = p_provider
            AND pm.provider_method_ref = p_payment_method_ref
        )
      )
    )
  THEN
    SELECT pm.* INTO v_recovery_method FROM public.commerce_payment_method_refs pm
     WHERE pm.provider_kind=p_provider AND pm.provider_method_ref=p_payment_method_ref FOR SHARE;
    IF v_recovery_method.id IS NULL
       OR (v_recovery_token.id IS NOT NULL AND (v_recovery_token.expires_at <= clock_timestamp()
           OR v_recovery_method.id::text IS DISTINCT FROM v_recovery_case.metadata->>'recoveryMethodId'))
       OR v_recovery_method.subscription_id IS DISTINCT FROM v_intent.subscription_id
       OR v_recovery_method.client_id IS DISTINCT FROM v_order.client_id
       OR v_recovery_method.active IS DISTINCT FROM true OR v_recovery_method.status IS DISTINCT FROM 'active'
       OR (v_recovery_method.expires_at IS NOT NULL AND v_recovery_method.expires_at<=clock_timestamp()) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
    END IF;
  END IF;
  -- Repeat the invoker's evidence veto under intent and attempt locks, before
  -- consuming recovery authority or reserving any new provider operation.
  IF v_recovery_cycle.retry_attempt>0 AND v_subscription_status='active' AND EXISTS (
    SELECT FROM public.commerce_payment_intents i
    JOIN public.commerce_payment_attempts a ON a.payment_intent_id=i.id AND a.payment_id=i.payment_id
    CROSS JOIN LATERAL (SELECT a.provider=v_session_provider AS session_based) rail
    CROSS JOIN LATERAL (SELECT
      a.request_payload->>'paymentMethodRef' IS NULL OR a.request_payload->>'paymentMethodRef'=p_payment_method_ref
        OR v_recovery_token.id IS NULL AS same_instrument,
      rail.session_based, CASE WHEN rail.session_based THEN a.provider_session_id ELSE a.provider_attempt_id END AS poll_ref
    ) binding
    CROSS JOIN LATERAL (SELECT greatest(
      (SELECT max(t.occurred_at) FROM public.commerce_payment_state_transitions t
        WHERE t.payment_intent_id=i.id AND t.payment_attempt_id=a.id AND t.transition_kind='business_result'
          AND t.to_status='failed' AND t.reason='state_changed'),
      (SELECT max(f.checked_at) FROM public.commerce_payment_reconciliation_runs f
        WHERE f.payment_intent_id=i.id AND f.payment_attempt_id=a.id AND f.provider=a.provider
          AND f.provider_payment_id=binding.poll_ref AND f.payload->>'normalizedStatus'='failed')
    ) AS confirmed_at) terminal
    WHERE i.id=v_intent.id AND (
      (binding.same_instrument AND a.failure_class IN ('hard_do_not_retry','mandate_dead'))
      OR (a.response_payload->>'providerDeclined'='true'
        AND a.response_payload->>'providerStatus' NOT IN ('requires_payment_method','failed','canceled'))
      OR (binding.same_instrument AND EXISTS (
        SELECT FROM (
          SELECT a.response_payload AS payload, NULL::text AS projected_class
          UNION ALL SELECT w.payload,w.payload#>>'{openlupEvidence,refusal,code}' FROM public.inbound_provider_events w
          WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
            AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
            AND w.event_type='payment.failed'
        ) retained
        CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
          coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
        WHERE payload ? 'declineEvidence'
          OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus'='canceled')
          OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
            OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
            OR diagnostic->>'adviceOrigin'='inferred'))
          OR jsonb_typeof(errors)<>'array'
          OR EXISTS (
            SELECT FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
              || jsonb_build_array(nullif(diagnostic->>'code',projected_class),diagnostic->>'declineCode')) codes(value)
            WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
              'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
              AND NOT (coalesce(a.failure_class,'')='soft_retry_delayed'
                AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
      ))
      OR EXISTS (
        SELECT FROM public.inbound_provider_events w
        CROSS JOIN LATERAL (SELECT w.payload#>'{openlupEvidence,refusal}' AS refusal) facts
        WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
          AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
          AND (w.event_type IN ('payment.succeeded','payment.refunded','payment.disputed')
            OR (w.event_type='payment.requires_action' AND (w.received_at<terminal.confirmed_at) IS NOT TRUE)
            OR (w.event_type='payment.failed' AND binding.same_instrument AND (
              refusal->>'code' IN ('soft_retryable','soft_retry_delayed')
              AND refusal->>'code'=a.failure_class
              AND w.amount_cents=a.amount_cents AND w.currency=a.currency
              AND coalesce(w.payload#>>'{openlupEvidence,outcome}','failed')='failed'
              AND (NOT (w.payload ? 'failureEvidence') OR w.payload#>'{failureEvidence,refusalVerified}'='true'::jsonb)
              AND coalesce(refusal->>'adviceCode','try_again_later')='try_again_later'
              AND jsonb_typeof(refusal->'hints')='array' AND refusal->'hints' <@ '["transient","limitExceeded"]'::jsonb
              AND (refusal->>'code'='soft_retry_delayed' OR NOT coalesce(refusal->'hints' ? 'limitExceeded',false))
            ) IS NOT TRUE)))
      OR EXISTS (
        SELECT FROM public.commerce_payment_reconciliation_runs r
        CROSS JOIN LATERAL (SELECT r.payload->'providerPayload' AS raw) facts
        WHERE r.payment_intent_id=i.id AND r.payment_attempt_id=a.id AND r.provider=a.provider
          AND r.provider_payment_id=binding.poll_ref AND (r.provider_status<>'claiming' OR r.payload ? 'normalizedStatus')
          AND CASE WHEN r.payload->>'normalizedStatus'='failed' THEN (
            lower(btrim(r.provider_status)) IN ('requires_payment_method','failed','failure','error','false','declined','rejected')
            AND r.payload->>'providerStatus'=r.provider_status AND raw->>'status'=r.provider_status
            AND NOT (raw ? 'reconciliationMismatch')
            AND coalesce(r.payload->>'currency',a.currency)=a.currency
            AND coalesce(raw->>'paymentIntentId',raw->>'transactionId',binding.poll_ref)=binding.poll_ref
            AND coalesce(r.payload->>'resultStatus','failed')='failed'
            AND (NOT (raw ? 'failureEvidence') OR raw#>'{failureEvidence,refusalVerified}'='true'::jsonb)
            AND (NOT binding.same_instrument OR (
              raw->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
              AND raw->>'failureClass'=a.failure_class
              AND coalesce(raw->>'lastPaymentErrorType','card_error')='card_error'
              AND NOT EXISTS (
                SELECT FROM unnest(ARRAY[raw->>'lastPaymentErrorCode',raw->>'declineCode',
                  raw#>>'{failureEvidence,code}',raw#>>'{failureEvidence,declineCode}']) AS codes(code)
                WHERE code NOT IN ('card_declined','generic_decline','do_not_honor','approve_with_id',
                  'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                  AND NOT (a.failure_class='soft_retry_delayed'
                    AND code IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
              AND coalesce(raw->>'adviceCode','try_again_later')='try_again_later'
              AND coalesce(raw#>>'{failureEvidence,adviceCode}','try_again_later')='try_again_later'
              AND jsonb_typeof(coalesce(raw->'neutralReasonHints','[]'))='array'
              AND coalesce(raw->'neutralReasonHints','[]') <@ '["transient","limitExceeded"]'::jsonb
              AND (raw->>'failureClass'='soft_retry_delayed' OR NOT coalesce(raw->'neutralReasonHints' ? 'limitExceeded',false))
              AND (NOT binding.session_based OR raw->>'declineCode' IS NULL)))
          ) IS NOT TRUE
          ELSE r.payload->>'normalizedStatus' IS DISTINCT FROM 'pending'
            OR lower(btrim(r.provider_status)) NOT IN ('pending','new','created','processing','in_progress','pending_confirmation')
            OR coalesce(r.payload->>'providerStatus',r.provider_status)<>r.provider_status
            OR coalesce(raw->>'status',r.provider_status)<>r.provider_status
            OR (r.checked_at<terminal.confirmed_at) IS NOT TRUE
          END)
    )
  ) THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;
  IF v_recovery_token.id IS NOT NULL THEN
    UPDATE public.subscription_payment_recovery_tokens SET metadata=metadata ||
      jsonb_build_object('dispatchKey',p_idempotency_key),updated_at=now() WHERE id=v_recovery_token.id;
  END IF;

  RETURN public.commerce_payment_control_prepare_attempt_unguarded(
    p_idempotency_key, p_payment_intent_id, p_provider,
    p_provider_idempotency_key, p_provider_request_fingerprint,
    p_provider_flow, p_payment_method_ref, p_request_payload
  );
END;
$_$;

REVOKE ALL ON FUNCTION public.commerce_payment_control_prepare_provider_attempt(text, uuid, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.commerce_payment_control_prepare_provider_attempt(text, uuid, text, text, text, text, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_payment_reconciliation_claim_prepared_attempts(
  p_now timestamp with time zone DEFAULT now(),
  p_stale_after_seconds integer DEFAULT 900,
  p_limit integer DEFAULT 50,
  p_claim_key text DEFAULT NULL::text
) RETURNS TABLE(
  payment_attempt_id uuid,
  payment_intent_id uuid,
  payment_id uuid,
  order_id uuid,
  subscription_id uuid,
  subscription_cycle_id uuid,
  provider text,
  provider_payment_id text,
  provider_attempt_id text,
  provider_session_id text,
  attempt_status text,
  intent_status text,
  amount_cents integer,
  currency text,
  order_mode text,
  cycle_retry_attempt integer,
  cycle_next_retry_at timestamp with time zone,
  local_updated_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_claim_key text;
  v_cutoff timestamptz;
BEGIN
  IF p_now IS NULL
    OR p_stale_after_seconds IS NULL
    OR p_stale_after_seconds < 60
    OR p_stale_after_seconds > 86400
    OR p_limit IS NULL
    OR p_limit < 1
    OR p_limit > 500
  THEN
    RAISE EXCEPTION 'payment_reconciliation_prepared_claim_invalid_input' USING ERRCODE = '22023';
  END IF;

  v_claim_key := COALESCE(
    NULLIF(btrim(p_claim_key), ''),
    'payment-provider-reconciliation:prepared:' || floor(extract(epoch FROM p_now) / 1800)::bigint::text
  );
  IF length(v_claim_key) < 8 THEN
    RAISE EXCEPTION 'payment_reconciliation_prepared_claim_invalid_key' USING ERRCODE = '22023';
  END IF;

  v_cutoff := p_now - make_interval(secs => p_stale_after_seconds);

  RETURN QUERY
    WITH candidates AS (
      SELECT
        a.id AS payment_attempt_id,
        i.id AS payment_intent_id,
        i.payment_id,
        i.order_id,
        i.subscription_id,
        i.subscription_cycle_id,
        a.provider,
        NULL::text AS provider_payment_id,
        a.provider_attempt_id,
        a.provider_session_id,
        a.status AS attempt_status,
        i.status AS intent_status,
        a.amount_cents,
        a.currency,
        o.mode AS order_mode,
        COALESCE(c.retry_attempt, 0) AS cycle_retry_attempt,
        c.next_retry_at AS cycle_next_retry_at,
        GREATEST(a.updated_at, i.updated_at) AS local_updated_at,
        a.request_payload
      FROM public.commerce_payment_attempts AS a
      JOIN public.commerce_payment_intents AS i
        ON i.id = a.payment_intent_id
       AND i.active_attempt_id = a.id
      JOIN public.commerce_orders AS o
        ON o.id = i.order_id
      LEFT JOIN public.subscription_cycles AS c
        ON c.id = i.subscription_cycle_id
       AND c.subscription_id = i.subscription_id
      LEFT JOIN LATERAL (
        SELECT max(r.checked_at) AS last_checked_at
          FROM public.commerce_payment_reconciliation_runs AS r
         WHERE r.payment_attempt_id = a.id
      ) AS latest_run ON true
      WHERE (
          (
            i.target_kind = 'subscription_cycle'
            AND o.mode = 'subscription_cycle'
            AND i.subscription_id IS NOT NULL
            AND i.subscription_cycle_id IS NOT NULL
            AND o.subscription_id = i.subscription_id
            AND o.subscription_cycle_id = i.subscription_cycle_id
            AND c.status IN ('payment_pending', 'retry_scheduled')
          )
          OR (
            i.target_kind = 'one_time_order'
            AND o.mode = 'one_time'
            AND i.subscription_id IS NULL
            AND i.subscription_cycle_id IS NULL
            AND o.subscription_id IS NULL
            AND o.subscription_cycle_id IS NULL
          )
        )
        AND i.status IN ('requires_action', 'processing')
        AND a.status = 'created'
        AND a.provider IN ('stripe', 'tpay')
        AND a.provider_attempt_id IS NULL
        AND a.provider_session_id IS NULL
        AND (
          i.provider_payment_id IS NULL
          OR (i.target_kind = 'subscription_cycle' AND COALESCE(c.retry_attempt, 0) > 0)
        )
        AND GREATEST(a.updated_at, i.updated_at) <= v_cutoff
        AND NOT EXISTS (
          SELECT 1
            FROM public.commerce_payment_reconciliation_runs AS r
           WHERE r.payment_attempt_id = a.id
             AND r.correction_status = 'corrected'
             AND r.provider_status IN ('succeeded', 'failed')
        )
      ORDER BY latest_run.last_checked_at ASC NULLS FIRST,
               GREATEST(a.updated_at, i.updated_at) ASC,
               a.id ASC
      LIMIT p_limit
      FOR UPDATE OF a SKIP LOCKED
    ),
    claimed AS (
      INSERT INTO public.commerce_payment_reconciliation_runs (
        provider,
        provider_payment_id,
        payment_intent_id,
        payment_attempt_id,
        local_status,
        provider_status,
        correction_status,
        idempotency_key,
        checked_at,
        payload
      )
      SELECT
        candidates.provider,
        NULL::text,
        candidates.payment_intent_id,
        candidates.payment_attempt_id,
        candidates.attempt_status,
        'prepared_attempt_claiming',
        'observed',
        v_claim_key || ':prepared:' || candidates.payment_attempt_id::text,
        p_now,
        jsonb_build_object(
          'source', 'payment-provider-reconciliation.prepared-claim.v0',
          'intentStatus', candidates.intent_status,
          'orderId', candidates.order_id,
          'subscriptionId', candidates.subscription_id,
          'subscriptionCycleId', candidates.subscription_cycle_id,
          'staleAfterSeconds', p_stale_after_seconds,
          'providerFlow', candidates.request_payload ->> 'providerFlow',
          'hasProviderIdempotencyKey', candidates.request_payload ? 'providerIdempotencyKey',
          'hasProviderRequestFingerprint', candidates.request_payload ? 'providerRequestFingerprint',
          'providerCallPlanned', true,
          'providerAcknowledged', false
        )
      FROM candidates
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING public.commerce_payment_reconciliation_runs.payment_attempt_id
    )
    SELECT
      candidates.payment_attempt_id,
      candidates.payment_intent_id,
      candidates.payment_id,
      candidates.order_id,
      candidates.subscription_id,
      candidates.subscription_cycle_id,
      candidates.provider,
      candidates.provider_payment_id,
      candidates.provider_attempt_id,
      candidates.provider_session_id,
      candidates.attempt_status,
      candidates.intent_status,
      candidates.amount_cents,
      candidates.currency,
      candidates.order_mode,
      candidates.cycle_retry_attempt,
      candidates.cycle_next_retry_at,
      candidates.local_updated_at
    FROM candidates
    JOIN claimed
      ON claimed.payment_attempt_id = candidates.payment_attempt_id
    ORDER BY candidates.local_updated_at ASC, candidates.payment_attempt_id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_payment_reconciliation_claim_prepared_attempts(timestamp with time zone, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.commerce_payment_reconciliation_claim_prepared_attempts(timestamp with time zone, integer, integer, text) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_payment_control_reopen_prepared_attempt_after_absence(
  p_idempotency_key text,
  p_payment_attempt_id uuid,
  p_expected_payment_intent_id uuid,
  p_expected_subscription_cycle_id uuid,
  p_operator_ref text,
  p_absence_checked_at timestamp with time zone,
  p_next_retry_at timestamp with time zone,
  p_absence_evidence jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.prepared_absence_reopen';
  v_min_stranded_age constant interval := interval '30 minutes';
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_attempt public.commerce_payment_attempts%ROWTYPE;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_latest_local_write timestamptz;
  v_from_attempt_status text;
  v_next_sequence integer;
  v_response jsonb;
  v_evidence jsonb;
BEGIN
  v_evidence := COALESCE(p_absence_evidence, '{}'::jsonb);

  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_attempt_id IS NULL
    OR p_expected_payment_intent_id IS NULL
    OR p_expected_subscription_cycle_id IS NULL
    OR p_operator_ref IS NULL OR btrim(p_operator_ref) = '' OR length(btrim(p_operator_ref)) > 160
    OR p_absence_checked_at IS NULL
    OR p_next_retry_at IS NULL
    OR jsonb_typeof(v_evidence) <> 'object'
  THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF p_absence_checked_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_absence_checked_at_in_future' USING ERRCODE = '22023';
  END IF;

  IF NOT (v_evidence @> '{"providerAbsenceConfirmed": true}'::jsonb) THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_requires_provider_absence_proof' USING ERRCODE = '22023';
  END IF;

  IF lower(v_evidence::text) ~ '(paymentmethodref|payment_method_ref|providermethodref|provider_method_ref|providercustomerref|provider_customer_ref|clientsecret|client_secret|recoverytoken|recovery_token|token_hash|blikcode|blik_code|payid|pay_id)' THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_sensitive_evidence' USING ERRCODE = '22023';
  END IF;

  v_request_fingerprint := md5(
    p_payment_attempt_id::text || '|' ||
    p_expected_payment_intent_id::text || '|' ||
    p_expected_subscription_cycle_id::text || '|' ||
    btrim(p_operator_ref) || '|' ||
    p_absence_checked_at::text || '|' ||
    p_next_retry_at::text || '|' ||
    v_evidence::text
  );

  SELECT *
    INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed'
      AND v_existing.request_fingerprint = v_request_fingerprint
      AND v_existing.response_payload IS NOT NULL
    THEN
      RETURN jsonb_set(v_existing.response_payload, '{preparedAttemptReopen,replayed}', 'true'::jsonb, false);
    END IF;

    RAISE EXCEPTION 'prepared_attempt_absence_reopen_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT *
    INTO v_attempt
    FROM public.commerce_payment_attempts
   WHERE id = p_payment_attempt_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_attempt_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_attempt.payment_intent_id IS DISTINCT FROM p_expected_payment_intent_id THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_intent_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_attempt.status <> 'created' THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_attempt_not_prepared' USING ERRCODE = '22023';
  END IF;
  IF v_attempt.provider NOT IN ('stripe', 'tpay') THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_provider_not_supported' USING ERRCODE = '22023';
  END IF;
  IF v_attempt.provider_attempt_id IS NOT NULL OR v_attempt.provider_session_id IS NOT NULL THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_provider_ref_exists' USING ERRCODE = '22023';
  END IF;
  IF v_attempt.response_payload @> '{"providerCall": true}'::jsonb THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_provider_call_recorded' USING ERRCODE = '22023';
  END IF;
  IF NOT (v_attempt.request_payload ? 'providerIdempotencyKey')
    OR NOT (v_attempt.request_payload ? 'providerRequestFingerprint')
    OR NOT (v_attempt.request_payload ? 'providerFlow')
  THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_missing_provider_identity' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents
   WHERE id = p_expected_payment_intent_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_intent_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_intent.active_attempt_id IS DISTINCT FROM v_attempt.id THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_active_attempt_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_intent.target_kind <> 'subscription_cycle'
    OR v_intent.subscription_cycle_id IS DISTINCT FROM p_expected_subscription_cycle_id
  THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_cycle_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_intent.status NOT IN ('requires_action', 'processing') THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_intent_not_active' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_cycle
    FROM public.subscription_cycles
   WHERE id = p_expected_subscription_cycle_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_cycle_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_cycle.status NOT IN ('payment_pending', 'retry_scheduled') THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_cycle_not_pending' USING ERRCODE = '22023';
  END IF;

  IF v_intent.provider_payment_id IS NOT NULL
    AND (
      v_cycle.retry_attempt = 0
      OR NOT EXISTS (
        SELECT 1
          FROM public.commerce_payment_attempts prior
         WHERE prior.payment_intent_id = v_intent.id
           AND prior.id <> v_attempt.id
           AND prior.status = 'failed'
           AND (
             prior.provider_attempt_id = v_intent.provider_payment_id
             OR prior.provider_session_id = v_intent.provider_payment_id
           )
      )
    )
  THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_intent_provider_ref_exists' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_order
    FROM public.commerce_orders
   WHERE id = v_intent.order_id
   FOR UPDATE;
  IF NOT FOUND
    OR v_order.mode <> 'subscription_cycle'
    OR v_order.subscription_cycle_id IS DISTINCT FROM v_cycle.id
    OR v_order.subscription_id IS DISTINCT FROM v_cycle.subscription_id
  THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_order_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_order.status <> 'pending_payment' THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_order_not_pending_payment' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.inbound_provider_events AS e
     WHERE e.payment_attempt_id = v_attempt.id
        OR (
          e.payment_intent_id = v_intent.id
          AND (
            e.payment_attempt_id IS NULL
            OR e.event_type IN ('payment.succeeded', 'payment.refunded', 'payment.disputed')
          )
        )
  ) THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_provider_event_exists' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.commerce_payment_reconciliation_runs AS r
     WHERE r.payment_attempt_id = v_attempt.id
       AND r.correction_status = 'corrected'
       AND r.provider_status IN ('succeeded', 'failed')
  ) THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_terminal_reconciliation_exists' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.commerce_payment_reconciliation_runs AS r
     WHERE r.payment_attempt_id = v_attempt.id
       AND r.provider_status IN ('prepared_attempt_claiming', 'prepared_without_provider_ack')
       AND r.correction_status IN ('observed', 'failed')
  ) THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_watchdog_evidence_missing' USING ERRCODE = '22023';
  END IF;

  v_latest_local_write := GREATEST(
    v_attempt.created_at,
    v_attempt.updated_at,
    v_intent.created_at,
    v_intent.updated_at
  );
  IF p_absence_checked_at < v_latest_local_write + v_min_stranded_age THEN
    RAISE EXCEPTION 'prepared_attempt_absence_reopen_too_fresh' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.commerce_idempotency_keys (
    scope,
    idempotency_key,
    request_fingerprint,
    status,
    metadata
  )
  VALUES (
    v_scope,
    p_idempotency_key,
    v_request_fingerprint,
    'in_progress',
    jsonb_build_object('boundary', 'commerce_payment_control_reopen_prepared_attempt_after_absence')
  );

  v_from_attempt_status := v_attempt.status;
  v_next_sequence := v_cycle.provider_attempt_sequence + 1;

  UPDATE public.commerce_payment_attempts
     SET status = 'cancelled',
         failure_reason = 'prepared_without_provider_ack_operator_cleared',
         response_payload = response_payload || jsonb_build_object(
           'providerCall', false,
           'providerAcknowledged', false,
           'operatorAbsenceClearedAt', p_absence_checked_at
         ),
         metadata = metadata || jsonb_build_object(
           'preparedAbsenceReopenedAt', p_absence_checked_at,
           'operatorRef', btrim(p_operator_ref),
           'providerAttemptSequence', v_next_sequence
         ),
         updated_at = now()
   WHERE id = v_attempt.id;

  UPDATE public.subscription_cycles
     SET status = 'retry_scheduled',
         next_retry_at = p_next_retry_at,
         provider_attempt_sequence = v_next_sequence,
         failure_reason = 'prepared_without_provider_ack_operator_cleared',
         updated_at = now()
   WHERE id = v_cycle.id
   RETURNING * INTO v_cycle;

  PERFORM public.commerce_payment_control_record_reconciliation(
    p_idempotency_key || ':provider_absence',
    v_attempt.provider,
    NULL,
    v_intent.id,
    v_attempt.id,
    v_from_attempt_status,
    'prepared_attempt_provider_absent',
    'corrected',
    p_absence_checked_at,
    jsonb_build_object(
      'source', 'payment-provider-reconciliation.prepared-absence-reopen.v0',
      'subscriptionId', v_cycle.subscription_id,
      'subscriptionCycleId', v_cycle.id,
      'orderId', v_order.id,
      'providerAbsenceConfirmed', true,
      'operatorRef', btrim(p_operator_ref),
      'nextRetryAt', p_next_retry_at,
      'retryAttemptPreserved', v_cycle.retry_attempt,
      'providerAttemptSequence', v_next_sequence,
      'evidence', v_evidence
    )
  );

  INSERT INTO public.commerce_payment_state_transitions (
    payment_intent_id,
    payment_attempt_id,
    transition_kind,
    from_status,
    to_status,
    reason,
    idempotency_key,
    occurred_at,
    payload
  )
  VALUES (
    v_intent.id,
    v_attempt.id,
    'attempt',
    v_from_attempt_status,
    'cancelled',
    'prepared_without_provider_ack_operator_cleared',
    p_idempotency_key || ':attempt_cancelled',
    p_absence_checked_at,
    jsonb_build_object(
      'source', 'payment-provider-reconciliation.prepared-absence-reopen.v0',
      'providerAttemptSequence', v_next_sequence,
      'retryAttemptPreserved', v_cycle.retry_attempt
    )
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  INSERT INTO public.subscription_events (
    subscription_id,
    cycle_id,
    event_type,
    idempotency_key,
    payload,
    occurred_at
  )
  VALUES (
    v_cycle.subscription_id,
    v_cycle.id,
    'subscription.retry_scheduled',
    p_idempotency_key || ':subscription_retry_scheduled',
    jsonb_build_object(
      'paymentIntentId', v_intent.id,
      'paymentAttemptId', v_attempt.id,
      'orderId', v_order.id,
      'reason', 'prepared_without_provider_ack_operator_cleared',
      'nextRetryAt', p_next_retry_at,
      'retryAttemptPreserved', v_cycle.retry_attempt,
      'providerAttemptSequence', v_next_sequence,
      'source', 'payment-provider-reconciliation.prepared-absence-reopen.v0'
    ),
    p_absence_checked_at
  )
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'preparedAttemptReopen', jsonb_build_object(
      'paymentAttemptId', v_attempt.id,
      'paymentIntentId', v_intent.id,
      'subscriptionCycleId', v_cycle.id,
      'subscriptionId', v_cycle.subscription_id,
      'orderId', v_order.id,
      'attemptStatus', 'cancelled',
      'cycleStatus', v_cycle.status,
      'retryAttempt', v_cycle.retry_attempt,
      'providerAttemptSequence', v_next_sequence,
      'nextRetryAt', p_next_retry_at,
      'idempotencyKey', p_idempotency_key,
      'replayed', false
    )
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object(
           'paymentIntentId', v_intent.id,
           'paymentAttemptId', v_attempt.id,
           'subscriptionCycleId', v_cycle.id,
           'providerAttemptSequence', v_next_sequence
         )
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_payment_control_reopen_prepared_attempt_after_absence(text, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone, jsonb) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.commerce_payment_control_reopen_prepared_attempt_after_absence(text, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_repair_orphaned_failed_cycles(
  p_limit integer DEFAULT 50,
  p_now timestamp with time zone DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scanned integer := 0;
  v_repaired integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_row record;
  v_result jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 OR p_now IS NULL THEN
    RAISE EXCEPTION 'subscription_repair_orphaned_failed_cycles_invalid_input'
      USING ERRCODE = '22023';
  END IF;

  FOR v_row IN
    SELECT
      c.id AS cycle_id,
      s.id AS subscription_id,
      o.id AS order_id,
      i.id AS payment_intent_id,
      a.id AS failed_payment_attempt_id,
      GREATEST(c.retry_attempt, 1)::integer AS retry_attempt,
      c.next_retry_at,
      COALESCE(NULLIF(btrim(c.failure_reason), ''), NULLIF(btrim(a.failure_reason), ''), 'payment_failed') AS failure_reason,
      COALESCE(c.updated_at, a.updated_at, p_now) AS occurred_at,
      a.failure_class
    FROM public.subscription_cycles c
    JOIN public.subscriptions s
      ON s.id = c.subscription_id
    JOIN public.commerce_orders o
      ON o.subscription_cycle_id = c.id
     AND o.subscription_id = s.id
    JOIN public.commerce_payment_intents i
      ON i.subscription_cycle_id = c.id
     AND i.order_id = o.id
    JOIN public.commerce_payment_attempts a
      ON a.id = i.active_attempt_id
     AND a.payment_intent_id = i.id
    WHERE c.status = 'payment_failed'
      AND s.status = 'active'
      AND i.status = 'failed'
      AND a.status = 'failed'
      AND NOT EXISTS (
        SELECT 1
          FROM public.subscription_dunning_cases dc
         WHERE dc.cycle_id = c.id
      )
    ORDER BY c.updated_at ASC, c.id ASC
    LIMIT p_limit
    FOR UPDATE OF s SKIP LOCKED
  LOOP
    v_scanned := v_scanned + 1;
    BEGIN
      v_result := public.subscription_handle_payment_failure_dunning(
        'subscription_orphan_dunning_repair:' || v_row.cycle_id::text || ':' || v_row.retry_attempt::text,
        v_row.cycle_id,
        v_row.subscription_id,
        v_row.order_id,
        v_row.payment_intent_id,
        v_row.retry_attempt,
        v_row.next_retry_at,
        v_row.failure_reason,
        v_row.occurred_at,
        v_row.failure_class,
        v_row.failed_payment_attempt_id
      );

      IF COALESCE((v_result #>> '{subscriptionDunning,replayed}')::boolean, false) THEN
        v_skipped := v_skipped + 1;
      ELSE
        v_repaired := v_repaired + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failed = 0,
    'scanned', v_scanned,
    'repaired', v_repaired,
    'skipped', v_skipped,
    'failed', v_failed
  );
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_repair_orphaned_failed_cycles(integer, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.subscription_repair_orphaned_failed_cycles(integer, timestamp with time zone) TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_read_cycle_snapshots(
  p_subscription_id uuid,
  p_scheduled_at timestamp with time zone
) RETURNS TABLE(
  cycle_id uuid,
  cycle_number integer,
  retry_attempt integer,
  provider_attempt_sequence integer,
  template_snapshot jsonb,
  pricing_snapshot jsonb,
  order_snapshot jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    c.id AS cycle_id,
    c.cycle_number,
    c.retry_attempt,
    c.provider_attempt_sequence,
    c.template_snapshot,
    c.pricing_snapshot,
    COALESCE(o.metadata -> 'orderSnapshot', '{}'::jsonb) AS order_snapshot
  FROM public.subscription_cycles c
  LEFT JOIN public.commerce_orders o
    ON o.id = c.order_id
    OR (
      c.order_id IS NULL
      AND o.subscription_cycle_id = c.id
      AND o.subscription_id = c.subscription_id
    )
  WHERE c.subscription_id = p_subscription_id
    AND c.scheduled_at = p_scheduled_at
  ORDER BY c.cycle_number DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.subscription_read_cycle_snapshots(uuid, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT ALL ON FUNCTION public.subscription_read_cycle_snapshots(uuid, timestamp with time zone) TO service_role;
