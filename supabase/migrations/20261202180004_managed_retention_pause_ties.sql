-- Keep a reopened pause current when its predecessor closed at the same instant.
-- Parse legacy reminder dates only for the window being dispatched.

CREATE OR REPLACE FUNCTION private.customer_pause_window_is_current(candidate public.subscription_pause_windows)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT candidate.resumed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_pause_windows newer
      WHERE newer.subscription_id = candidate.subscription_id
        AND newer.id <> candidate.id
        AND (
          (newer.starts_at, newer.created_at) > (candidate.starts_at, candidate.created_at)
          OR (
            (newer.starts_at, newer.created_at) = (candidate.starts_at, candidate.created_at)
            AND (newer.resumed_at IS NULL OR newer.resumed_at > candidate.starts_at)
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_events transition
      WHERE transition.subscription_id = candidate.subscription_id
        AND transition.id IS DISTINCT FROM candidate.event_id
        AND transition.event_type IN (
          'subscription.customer_self_service.pause',
          'subscription.customer_self_service.cancel',
          'subscription.customer_self_service.reactivate',
          'subscription.customer_self_service.resume',
          'subscription.system.auto_resume',
          'subscription.paused'
        )
        AND (
          (transition.occurred_at, transition.created_at) > (candidate.starts_at, candidate.created_at)
          OR (
            (transition.occurred_at, transition.created_at) = (candidate.starts_at, candidate.created_at)
            AND NOT EXISTS (
              SELECT 1 FROM public.subscription_pause_windows closed
              WHERE closed.subscription_id = candidate.subscription_id
                AND closed.resumed_at <= candidate.starts_at
                AND (
                  closed.event_id = transition.id
                  OR (
                    transition.event_type = 'subscription.customer_self_service.resume'
                    AND closed.resumed_at = transition.occurred_at
                    AND (closed.starts_at, closed.created_at) <= (candidate.starts_at, candidate.created_at)
                  )
                )
            )
          )
        )
    );
$$;

CREATE OR REPLACE FUNCTION public.subscription_dispatch_pause_reminders(p_limit integer DEFAULT 100, p_now timestamp with time zone DEFAULT now(), p_reminder_window interval DEFAULT '3 days'::interval) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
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
    ORDER BY pw.ends_at, pw.id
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
