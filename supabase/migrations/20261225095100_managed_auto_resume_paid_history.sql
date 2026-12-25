CREATE OR REPLACE FUNCTION public.subscription_auto_resume_due(p_limit integer DEFAULT 100, p_now timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scanned integer := 0;
  v_resumed integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_row record;
  v_subscription public.subscriptions%ROWTYPE;
  v_window public.subscription_pause_windows%ROWTYPE;
  v_next_cycle_at timestamptz;
  v_event_id uuid;
  v_idempotency_key text;
BEGIN
  -- Lock the subscription before the window, as customer resume and date edits do.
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
    ORDER BY pw.ends_at, pw.id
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

      IF NOT FOUND
        OR private.customer_pause_duration(v_window.pause_preset) IS NULL
        OR v_window.ends_at IS NULL
        OR v_window.ends_at > p_now
        OR NOT private.customer_pause_window_is_current(v_window)
        OR v_subscription.status <> 'paused'
        OR v_subscription.payment_method_kind IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_kind, '')) = ''
        OR v_subscription.payment_method_ref IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_ref, '')) = ''
        OR v_subscription.next_cycle_at IS NULL
        OR COALESCE(v_subscription.cadence_days, 0) <= 0
        OR NOT EXISTS (
          SELECT 1
          FROM public.subscription_lines sl
          WHERE sl.subscription_id = v_row.subscription_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_dunning_cases dc
          WHERE dc.subscription_id = v_row.subscription_id
            AND dc.status = 'open'
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_cycles c
          WHERE c.subscription_id = v_row.subscription_id
            AND c.scheduled_at = v_subscription.next_cycle_at
            AND c.status = 'paid'
        )
        -- Any cycle in the statuses that hide the subscription from
        -- subscription_list_due_for_renewal, at any scheduled_at. Promoting
        -- past one of these produces an `active` row no renewal lane will ever
        -- list.
        OR EXISTS (
          SELECT 1
          FROM public.subscription_cycles c
          WHERE c.subscription_id = v_row.subscription_id
            AND c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
        )
        OR EXISTS (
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
        )
      THEN
        v_skipped := v_skipped + 1;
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
  );
END;
$$;
