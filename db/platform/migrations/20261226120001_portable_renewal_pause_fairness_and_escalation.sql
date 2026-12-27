-- Prevent head-of-line budget starvation in pause reminder dispatch and auto-resume jobs,
-- add two-lane interleaved fairness to due renewal selection, and expose timed-out prepared
-- retry escalations in read-path retry decisions.

CREATE OR REPLACE FUNCTION public.dunning_lifecycle_pause_reminder_dispatch(p_limit integer,p_pause_window_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  due record;
  window_key text;
  date_edited boolean;
  covered boolean;
  inserted integer;
  v_limit integer := greatest(coalesce(p_limit,0),0);
  scanned integer := 0;
  queued integer := 0;
  skipped integer := 0;
  failed integer := 0;
BEGIN
  IF p_pause_window_seconds IS NULL OR p_pause_window_seconds<=0 THEN RAISE EXCEPTION 'subscription_notice_options_invalid'; END IF;
  IF v_limit=0 THEN
    RETURN jsonb_build_object('ok',true,'scanned',0,'queued',0,'sent',0,'skipped',0,'failed',0);
  END IF;
  FOR due IN
    SELECT w.id,w.subscription_id,w.ends_at,public.subscription_pause_reminder_facts(w.id) AS facts
    FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id=w.subscription_id
    WHERE s.status='paused' AND w.ends_at>now() AND w.ends_at<=now()+make_interval(secs=>p_pause_window_seconds)
      AND public.subscription_pause_window_is_current(w)
    ORDER BY w.ends_at,w.id
  LOOP
    scanned := scanned + 1;
    window_key := 'subscription_pause_reminder:'||due.id::text;
    date_edited := EXISTS (
      SELECT 1 FROM public.subscription_events edit WHERE edit.subscription_id=due.subscription_id
        AND edit.event_type='subscription.customer_self_service.set_pause_resume_date'
        AND edit.payload->>'pauseWindowId'=due.id::text
    );
    BEGIN
      covered := EXISTS (
        SELECT 1 FROM public.outbox_events legacy
        WHERE legacy.event_type='subscription.pause_reminder_due' AND legacy.idempotency_key=window_key
          AND CASE WHEN legacy.event_type='subscription.pause_reminder_due' AND legacy.idempotency_key=window_key THEN
            CASE WHEN legacy.payload->>'pauseEndsAt' IS NULL THEN NOT date_edited
              ELSE (legacy.payload->>'pauseEndsAt')::timestamptz=due.ends_at END
            ELSE false END
      ) OR EXISTS (
        SELECT 1 FROM public.subscription_events legacy
        WHERE legacy.subscription_id=due.subscription_id AND legacy.event_type='subscription.pause_reminder_due'
          AND legacy.idempotency_key='pause-reminder:'||due.id::text
          AND CASE WHEN legacy.subscription_id=due.subscription_id AND legacy.event_type='subscription.pause_reminder_due'
            AND legacy.idempotency_key='pause-reminder:'||due.id::text THEN
            CASE WHEN legacy.payload->>'pauseEndsAt' IS NULL THEN NOT date_edited
              ELSE (legacy.payload->>'pauseEndsAt')::timestamptz=due.ends_at END
            ELSE false END
      );
    EXCEPTION WHEN data_exception THEN
      -- A bad legacy timestamp belongs to this window, including bad zone offsets.
      failed := failed + 1;
      CONTINUE;
    END;
    IF covered OR (NOT date_edited AND EXISTS (
      SELECT 1 FROM public.subscription_reminder_ledger legacy
      WHERE legacy.subscription_id=due.subscription_id AND legacy.reminder_kind='pause_ending'
        AND legacy.reminder_day=(due.ends_at AT TIME ZONE 'UTC')::date
    )) THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload)
    VALUES ('subscription_notice',due.subscription_id,'subscription.pause_reminder_due',
      window_key||':'||extract(epoch FROM due.ends_at)::text,due.facts)
    ON CONFLICT(event_type,idempotency_key) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    queued := queued + inserted;
    skipped := skipped + 1 - inserted;
    EXIT WHEN queued >= v_limit;
  END LOOP;
  RETURN jsonb_build_object('ok',failed=0,'scanned',scanned,'queued',queued,'sent',0,'skipped',skipped,'failed',failed);
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_auto_resume_due(
  p_limit integer,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
 v_row record; v_window public.subscription_pause_windows;
 v_subscription public.subscriptions; v_next_cycle_at timestamptz;
 v_event_id uuid; v_scanned integer:=0; v_resumed integer:=0;
 v_skipped integer:=0; v_failed integer:=0;
 v_limit integer:=LEAST(GREATEST(COALESCE(p_limit,100),1),500);
 v_now timestamptz:=COALESCE(p_now,now());
 v_block_reason text;
 v_block_reasons jsonb:='{}'::jsonb;
BEGIN
 FOR v_row IN
  SELECT w.id AS pause_window_id,w.subscription_id
  FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id=w.subscription_id
  WHERE s.status='paused' AND w.resumed_at IS NULL AND w.ends_at IS NOT NULL AND w.ends_at<=v_now
   AND public.subscription_pause_window_is_current(w)
  ORDER BY w.ends_at,w.id
  FOR UPDATE OF s SKIP LOCKED
 LOOP
  BEGIN
   SELECT * INTO v_window FROM public.subscription_pause_windows w WHERE w.id=v_row.pause_window_id
    FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN CONTINUE; END IF;
   v_scanned:=v_scanned+1;
   v_block_reason:=NULL;
   IF v_window.ends_at IS NULL OR v_window.ends_at>v_now
    OR NOT public.subscription_pause_window_is_current(v_window) THEN
    v_block_reason:='window_not_due';
   ELSE
    SELECT * INTO v_subscription FROM public.subscriptions WHERE id=v_row.subscription_id FOR UPDATE;
    v_block_reason:=CASE
     WHEN NOT FOUND OR v_subscription.status<>'paused' THEN 'not_paused'
     WHEN NOT (CASE WHEN public.subscription_method_uses_recorded_refs(v_row.subscription_id)
       THEN public.subscription_method_chargeable_unattended(v_row.subscription_id,v_now)
       ELSE EXISTS(SELECT 1 FROM public.subscription_method_states ms WHERE ms.subscription_id=v_row.subscription_id AND ms.health_state='healthy') END)
       THEN 'payment_method_not_chargeable'
     WHEN v_subscription.next_cycle_at IS NULL OR coalesce(v_subscription.cadence_days,0)<=0 THEN 'invalid_schedule'
     WHEN NOT EXISTS(SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id=v_row.subscription_id) THEN 'no_lines'
     WHEN EXISTS(SELECT 1 FROM public.subscription_dunning_cases c WHERE c.subscription_id=v_row.subscription_id AND c.status='open') THEN 'open_dunning'
     WHEN EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.subscription_id=v_row.subscription_id
       AND c.status='paid' AND c.scheduled_at=v_subscription.next_cycle_at) THEN 'paid_cycle'
     -- The native obligation keeps retry/failed state on a payment_pending cycle.
     WHEN EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.subscription_id=v_row.subscription_id AND c.status='payment_pending') THEN 'pending_cycle'
     WHEN EXISTS(SELECT 1 FROM public.commerce_orders o LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
       WHERE (c.subscription_id=v_row.subscription_id
        OR EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=o.renewal_operation_id AND op.subscription_id=v_row.subscription_id)
        OR EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id AND a.subscription_id=v_row.subscription_id))
        AND o.status IN ('paid','fulfillment_pending','fulfilled')
        AND ((c.subscription_id=v_row.subscription_id AND c.scheduled_at=v_subscription.next_cycle_at)
         OR (o.subscription_cycle_id IS NULL AND (
          EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=o.renewal_operation_id
           AND op.state NOT IN ('succeeded','refused'))
          OR EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id
           AND a.state NOT IN ('active','compensated')))))) THEN 'paid_order_or_inflight'
     ELSE NULL
    END;
   END IF;
   IF v_block_reason IS NOT NULL THEN
    v_skipped:=v_skipped+1;
    v_block_reasons:=jsonb_set(v_block_reasons,ARRAY[v_block_reason],
     to_jsonb(coalesce((v_block_reasons->>v_block_reason)::integer,0)+1),true);
    CONTINUE;
   END IF;
   v_next_cycle_at:=GREATEST(v_subscription.next_cycle_at+(v_window.ends_at-v_window.starts_at),v_now);
   INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
   VALUES(v_row.subscription_id,'subscription.system.auto_resume','subscription_auto_resume:'||v_row.pause_window_id::text,
    jsonb_build_object('action','auto_resume','pauseWindowId',v_row.pause_window_id,'pausePreset',v_window.pause_preset,
     'resumeAt',v_window.ends_at,'nextCycleAt',v_next_cycle_at,'policy',jsonb_build_object(
      'requiresPaymentMethod',true,'blocksOpenDunning',true,'blocksLockedUpcomingCycle',true)),v_now)
   ON CONFLICT(subscription_id,idempotency_key) DO NOTHING RETURNING id INTO v_event_id;
   IF NOT FOUND THEN
    v_skipped:=v_skipped+1;
    v_block_reasons:=jsonb_set(v_block_reasons,ARRAY['already_resumed'],
     to_jsonb(coalesce((v_block_reasons->>'already_resumed')::integer,0)+1),true);
    CONTINUE;
   END IF;
   UPDATE public.subscriptions SET status='active',next_cycle_at=v_next_cycle_at,updated_at=v_now WHERE id=v_row.subscription_id;
   UPDATE public.subscription_pause_windows SET resumed_at=v_now,updated_at=v_now,event_id=coalesce(v_event_id,event_id)
    WHERE id=v_row.pause_window_id AND resumed_at IS NULL;
   v_resumed:=v_resumed+1;
   EXIT WHEN v_resumed>=v_limit;
  EXCEPTION WHEN OTHERS THEN
   v_failed:=v_failed+1;
  END;
 END LOOP;
 RETURN jsonb_build_object('ok',v_failed=0,'scanned',v_scanned,'resumed',v_resumed,'skippedRows',v_skipped,'failed',v_failed,'blockReasons',v_block_reasons);
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_list_due_renewals(
  p_as_of timestamptz DEFAULT now(),
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  subscription_id uuid,
  client_id uuid,
  scheduled_at timestamptz,
  cadence_days integer,
  cycle_number integer,
  currency_code text,
  stock_source_key text,
  settlement_channel_key text,
  authorization_ref text,
  payer_account_ref text,
  unattended_charge_authorized_at timestamptz,
  delivery_admission text,
  delivery_block_reason text
)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  WITH settings AS (
    SELECT LEAST(GREATEST(COALESCE(p_limit,50),1),500) AS page_size,
           COALESCE(p_as_of,now()) AS as_of
  ), due AS NOT MATERIALIZED (
    SELECT subscription.id AS subscription_id, subscription.next_cycle_at AS scheduled_at
      FROM public.subscriptions subscription
      JOIN public.subscription_renewal_terms terms ON terms.subscription_id = subscription.id
     WHERE subscription.status = 'active'
       AND subscription.next_cycle_at IS NOT NULL
       AND subscription.next_cycle_at <= (SELECT as_of FROM settings)
  ), fresh AS (
    SELECT due.*, due.scheduled_at AS ready_at, true AS is_fresh
      FROM due
     WHERE NOT EXISTS (
       SELECT 1 FROM public.subscription_renewal_operations operation
        WHERE operation.subscription_id = due.subscription_id
          AND operation.scheduled_at = due.scheduled_at
     )
     ORDER BY scheduled_at, subscription_id
     LIMIT (SELECT page_size FROM settings)
  ), expired AS (
    SELECT due.*, operation.lease_expires_at AS ready_at, false AS is_fresh
      FROM due
      JOIN public.subscription_renewal_operations operation
        ON operation.subscription_id = due.subscription_id
       AND operation.scheduled_at = due.scheduled_at
     WHERE operation.state NOT IN ('succeeded','refused')
       AND operation.lease_expires_at <= (SELECT as_of FROM settings)
     ORDER BY ready_at, scheduled_at, subscription_id
     LIMIT (SELECT page_size FROM settings)
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY is_fresh ORDER BY ready_at, scheduled_at, subscription_id) AS lane_position
      FROM (SELECT * FROM fresh UNION ALL SELECT * FROM expired) candidates
  ), selected AS (
    SELECT subscription_id, scheduled_at
      FROM ranked
     ORDER BY lane_position, ready_at, scheduled_at, subscription_id
     LIMIT (SELECT page_size FROM settings)
  )
  SELECT subscription.id, subscription.client_id, selected.scheduled_at,
         subscription.cadence_days, terms.next_cycle_number, terms.currency_code,
         terms.stock_source_key, terms.settlement_channel_key, terms.authorization_ref,
         terms.payer_account_ref,
         terms.unattended_charge_authorized_at, terms.delivery_admission,
         terms.delivery_block_reason
    FROM selected
    JOIN public.subscriptions subscription ON subscription.id = selected.subscription_id
    JOIN public.subscription_renewal_terms terms ON terms.subscription_id = selected.subscription_id
   ORDER BY selected.scheduled_at, subscription.id;
$$;

CREATE OR REPLACE FUNCTION public.subscription_retry_decision(p_obligation uuid,p_now timestamptz,p_method text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o public.subscription_retry_obligations;
  failure jsonb;
  code text;
  evidence_code text;
  route text;
  rung record;
  sequence_no integer:=0;
  last_failure integer;
  refused text[]:='{}';
  candidate text;
  dispatch_at timestamptz;
  needs_grant boolean;
  prepared public.subscription_retry_receipts;
  promised_at timestamptz;
  due_at timestamptz;
  floor_at timestamptz;
  bound boolean;
  valid boolean;
  recorded public.payment_method_refs;
  sandbox public.subscription_method_states;
  attempt public.payment_provider_attempts;
  success_seen boolean;
  escalated record;
BEGIN
  SELECT * INTO o FROM public.subscription_retry_obligations WHERE id=p_obligation;
  IF NOT FOUND OR o.state='recovered' THEN RETURN NULL; END IF;
  -- Verified success or capture review for any attempt on this intent means
  -- the outcome is unconfirmed, whatever history or carrier gap also exists.
  success_seen:=EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=o.settlement_intent_id
      AND e.signature_verified AND e.event_type='payment.succeeded')
    OR EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=o.settlement_intent_id
      AND public.payment_provider_capture_review_required(o.settlement_intent_id,a.id));
  IF success_seen OR o.failure_reason='provider_execution_indeterminate' THEN
    RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
  END IF;
  -- A prepared attempt owns a new sequence but has no outcome yet. Reads
  -- reconcile it, exposing an escalated timeout explicitly while keeping
  -- dispatch validation strict.
  IF o.state='prepared' AND p_method IS NULL THEN
    SELECT e.escalated_at, e.escalation_reason, COALESCE(p.created_at, o.updated_at) AS prepared_at
      INTO escalated
      FROM public.subscription_retry_prepared_escalations e
      LEFT JOIN public.subscription_retry_receipts p
        ON p.obligation_id=o.id AND p.kind='prepare' AND p.attempt_sequence=o.attempt_sequence
     WHERE e.obligation_id=o.id AND e.attempt_sequence=o.attempt_sequence;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'route','reconcile',
        'reconcileReason','prepared_timeout_escalated',
        'escalatedAt',escalated.escalated_at,
        'escalationReason',escalated.escalation_reason,
        'preparedAt',escalated.prepared_at
      );
    END IF;
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  END IF;
  last_failure:=o.attempt_sequence-CASE WHEN o.state='prepared' THEN 1 ELSE 0 END;
  -- Replay immutable failures in sequence, including the original. Only the
  -- last attempt must still be active. A later soft failure cannot erase a stop.
  FOR rung IN SELECT r.attempt_sequence,r.input,r.result,p.input AS preparation
    FROM public.subscription_retry_receipts r LEFT JOIN public.subscription_retry_receipts p
      ON p.obligation_id=r.obligation_id AND p.kind='prepare' AND p.attempt_sequence=r.attempt_sequence
    WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence LOOP
    failure:=rung.input;
    code:=failure->>'failureClass';
    IF rung.attempt_sequence<>sequence_no OR (sequence_no>0 AND rung.preparation IS NULL)
      OR (sequence_no=last_failure AND code IS DISTINCT FROM o.failure_class) THEN
      RETURN jsonb_build_object('route','reconcile','reconcileReason',
        CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'attempt_history_gap' END);
    END IF;
    IF sequence_no=last_failure THEN
      promised_at:=(rung.result->>'next_retry_at')::timestamptz;
    END IF;
    sequence_no:=sequence_no+1;
    IF NOT (failure ? 'paymentAttemptId') THEN
      IF failure->>'reason'='provider_webhook_failed' OR EXISTS (
        SELECT FROM public.payment_provider_states WHERE id=o.settlement_intent_id) THEN
        RETURN jsonb_build_object('route','reconcile','reconcileReason',
          CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'legacy_carrier' END);
      END IF;
      IF code IN ('hard_do_not_retry','mandate_dead') AND rung.attempt_sequence>0 THEN
        refused:=array_append(refused,rung.preparation->>'paymentMethodRef');
      END IF;
      CONTINUE;
    END IF;
    SELECT a.* INTO attempt FROM public.payment_provider_states s
      JOIN public.payment_provider_attempts a ON a.settlement_intent_id=s.id AND a.payment_id=s.payment_id
      WHERE s.id=o.settlement_intent_id AND a.id::text=failure->>'paymentAttemptId'
        AND s.id::text=failure->>'paymentIntentId' AND a.provider=failure->>'provider'
        AND a.status='failed' AND s.status='failed'
        AND (rung.attempt_sequence<>last_failure OR a.id=s.active_attempt_id)
        AND (rung.attempt_sequence=0 OR (a.idempotency_key=rung.preparation->>'idempotencyKey'
          AND a.request_payload->>'paymentMethodRef'=rung.preparation->>'paymentMethodRef'));
    IF NOT FOUND OR public.payment_provider_capture_review_required(o.settlement_intent_id,attempt.id)
      OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=o.settlement_intent_id
        AND e.signature_verified AND e.event_type='payment.succeeded') THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    -- The verified webhook carrier historically omitted the class on apply.
    -- Only its exact accepted event can supply the missing neutral verdict.
    IF failure->>'reason'='provider_webhook_failed' THEN
      SELECT e.payload#>>'{openlupEvidence,refusal,code}' INTO evidence_code
      FROM public.payment_provider_attempt_evidence e
      WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
        AND e.provider=attempt.provider AND e.provider_payment_id=attempt.provider_attempt_id
        AND e.id::text=failure->>'evidenceKey' AND e.signature_verified AND e.processing_status='processed'
        AND e.event_type='payment.failed' AND e.payload#>>'{openlupEvidence,kind}'='money'
        AND e.payload#>>'{openlupEvidence,outcome}'='failed'
        AND e.payload#>>'{openlupEvidence,fingerprint}'=e.event_fingerprint;
      IF NOT FOUND OR (evidence_code IS NOT NULL AND (evidence_code NOT IN
        ('hard_do_not_retry','mandate_dead','fix_and_retry_customer_action','sca_required','soft_retryable','soft_retry_delayed','indeterminate')
        OR (code IS NOT NULL AND code<>evidence_code))) THEN
        RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
      END IF;
      code:=coalesce(code,evidence_code);
    END IF;
    -- The original classifier could grant a soft label from generic advice
    -- or an attempt number. Recheck retained execution and observation facts
    -- before selection and again when a prepared attempt is about to dispatch.
    IF code IN ('soft_retryable','soft_retry_delayed') AND EXISTS (
      SELECT FROM (
        SELECT attempt.response_payload AS payload,NULL::jsonb AS refusal,false AS collected
        UNION ALL SELECT e.payload,e.payload#>'{openlupEvidence,refusal}',false
          FROM public.payment_provider_attempt_evidence e
          WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
            AND e.provider=attempt.provider AND e.signature_verified AND e.event_type='payment.failed'
        UNION ALL SELECT coalesce(r.payload->'providerPayload',r.payload),r.payload->'refusal',
            r.provider_status='succeeded' OR r.payload->>'normalizedStatus'='succeeded'
          FROM public.payment_provider_reconciliation_runs r
          WHERE r.payment_intent_id=o.settlement_intent_id AND r.payment_attempt_id=attempt.id
            AND r.provider=attempt.provider AND (r.provider_status IN ('failed','succeeded')
              OR r.payload->>'normalizedStatus' IN ('failed','succeeded'))
      ) retained
      CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
        coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
      WHERE collected OR payload ? 'declineEvidence'
        OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus' NOT IN ('requires_payment_method','failed'))
        OR payload->>'status' IN ('pending','processing','succeeded')
        OR payload->>'failureClass'<>code OR payload->>'adviceCode'<>'try_again_later'
        OR refusal->>'code'<>code OR refusal->>'adviceCode'<>'try_again_later'
        OR NOT coalesce(refusal->'hints','[]') <@ CASE WHEN code='soft_retry_delayed'
          THEN '["transient","limitExceeded"]'::jsonb ELSE '["transient"]'::jsonb END
        OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
          OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
          OR diagnostic->>'adviceOrigin'='inferred'))
        OR jsonb_typeof(errors)<>'array'
        OR EXISTS (
          SELECT FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
            || jsonb_build_array(nullif(diagnostic->>'code',refusal->>'code'),diagnostic->>'declineCode',
              payload->>'lastPaymentErrorCode',payload->>'declineCode')) codes(value)
          WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
            'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
            AND NOT (code='soft_retry_delayed' AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
    ) THEN
      RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
    END IF;
    -- A later signal cannot replace the receipt or authorize a fresh charge.
    IF (attempt.failure_class IS NOT NULL AND attempt.failure_class IS DISTINCT FROM code)
      OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
        WHERE e.settlement_intent_id=o.settlement_intent_id AND e.payment_attempt_id=attempt.id
          AND e.signature_verified AND e.event_type='payment.failed'
          AND e.payload#>>'{openlupEvidence,refusal,code}' IS NOT NULL
          AND e.payload#>>'{openlupEvidence,refusal,code}' IS DISTINCT FROM code) THEN
      RETURN '{"route":"reconcile","reconcileReason":"failure_evidence_inconsistent"}'::jsonb;
    END IF;
    IF code IN ('hard_do_not_retry','mandate_dead') THEN
      IF nullif(btrim(attempt.request_payload->>'paymentMethodRef'),'') IS NULL THEN
        RETURN '{"route":"reconcile","reconcileReason":"refused_method_unknown"}'::jsonb;
      END IF;
      refused:=array_append(refused,attempt.request_payload->>'paymentMethodRef');
    END IF;
  END LOOP;
  IF sequence_no<>last_failure+1 THEN RETURN jsonb_build_object('route','reconcile','reconcileReason',
    CASE WHEN success_seen THEN 'payment_outcome_unconfirmed' ELSE 'attempt_history_gap' END); END IF;
  -- Prepare clears the live timer. Its as-of time must have satisfied the
  -- original promise, even if an older method observation moved the timer.
  -- Reuse the waiting checks below, with the frozen grant on this sequence.
  floor_at:=greatest(promised_at,
    CASE WHEN code='soft_retry_delayed' AND o.retry_attempt BETWEEN 1 AND 3
      THEN o.failed_at+(ARRAY[24,72,168])[o.retry_attempt]*interval '1 hour' END);
  due_at:=o.next_retry_at;
  IF o.state='prepared' THEN
    SELECT * INTO prepared FROM public.subscription_retry_receipts
      WHERE obligation_id=o.id AND kind='prepare' AND attempt_sequence=o.attempt_sequence;
    IF NOT FOUND OR prepared.input->>'paymentMethodRef' IS DISTINCT FROM p_method
      OR p_now IS NULL OR o.renewal_quarantined_until>p_now
      OR o.updated_at<floor_at OR o.retry_attempt<>sequence_no
      OR o.failure_reason IS DISTINCT FROM failure->>'reason'
      OR EXISTS (SELECT FROM public.subscription_retry_prepared_escalations
        WHERE obligation_id=o.id AND attempt_sequence=o.attempt_sequence) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    -- Hold the authorization and token through the provider attempt write.
    -- Refuse contention rather than waiting behind a concurrent revocation.
    PERFORM 1 FROM public.payment_method_recovery_authorities a
      JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
      WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt
      FOR SHARE OF a,t NOWAIT;
    IF FOUND AND NOT public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    PERFORM 1 FROM public.subscription_retry_recovery_authorizations a
      JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
      WHERE a.obligation_id=o.id AND a.retry_attempt=o.retry_attempt
      FOR SHARE OF a,t NOWAIT;
    IF FOUND AND public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    due_at:=promised_at;
  END IF;
  IF o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  dispatch_at:=greatest(p_now,due_at,o.renewal_quarantined_until,
    CASE WHEN prepared.id IS NOT NULL THEN o.updated_at END);
  IF code IN ('sca_required','fix_and_retry_customer_action') OR o.failure_reason IN
    ('payment_method_revoked','payment_method_requires_action','off_session_sca_required','payment_method_invalid','missing_provider_method_ref') THEN
    RETURN jsonb_build_object('route','customer','failureClass',code);
  END IF;
  -- A shortened timer cannot admit selection or locked preparation before
  -- the receipt and delayed floor. Preserve ordinary future classifications.
  IF o.state='waiting' AND ((p_method IS NOT NULL AND p_now IS NULL)
    OR (coalesce(due_at,dispatch_at)<floor_at AND (p_now IS NULL OR p_now<floor_at))) THEN
    RETURN jsonb_build_object('route','manual','failureClass',code);
  END IF;
  -- Only the customer allows the next charge after a payment that nobody could find, and after a restored store learned a
  -- refusal that its backup did not have.
  needs_grant:=o.retry_attempt NOT BETWEEN 1 AND 3 OR due_at IS NULL OR promised_at IS NULL
    OR (code IN ('soft_retryable','soft_retry_delayed')) IS NOT TRUE
    OR coalesce(failure->>'reason'='provider_payment_unconfirmed',false) OR EXISTS (SELECT FROM public.subscription_events held
      WHERE held.subscription_id=o.subscription_id AND held.idempotency_key='renewal-payment-held:'||o.renewal_operation_id||':'||last_failure);
  -- An earlier rung's pointer is inert. Any grant on this rung must survive
  -- the same checks as freeze, even when the last failure was temporary.
  IF public.subscription_method_uses_recorded_refs(o.subscription_id) THEN
    SELECT * INTO recorded FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(o.subscription_id);
    candidate:=recorded.provider_method_ref;
    SELECT a.case_id=o.case_id AND a.subscription_id=o.subscription_id AND a.cycle_id=o.cycle_id
      AND a.order_id=o.order_id AND a.used_at>=o.failed_at AND a.scheduled_at IS NOT NULL
      AND a.dispatch_key IS NOT DISTINCT FROM prepared.receipt_key
      AND a.revoked_at IS NULL AND a.method_id=recorded.id AND a.method_ref=candidate
      AND t.order_id=o.order_id AND t.revoked_at IS NULL AND t.expires_at>dispatch_at INTO valid
    FROM public.payment_method_recovery_authorities a LEFT JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
    WHERE a.id=o.method_recovery_authority_id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF NOT public.subscription_method_chargeable_unattended(o.subscription_id,dispatch_at) THEN candidate:=NULL; END IF;
  ELSE
    -- Only preparation and dispatch supply a method. Never wait behind a transition
    -- holding the mirror while its event needs the subscription lock.
    IF p_method IS NOT NULL THEN
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id FOR SHARE NOWAIT;
    ELSE
      SELECT * INTO sandbox FROM public.subscription_method_states WHERE subscription_id=o.subscription_id;
    END IF;
    -- The fallback redeems its token at authorization, then consumes the
    -- authorization at prepare. The schedule belongs to the preceding failure.
    SELECT a.method_ref,(a.consumed_at IS NULL)=(prepared.id IS NULL) AND a.authorized_at>=o.failed_at
      AND (prepared.id IS NULL OR a.consumed_at BETWEEN a.authorized_at AND o.updated_at)
      AND EXISTS(SELECT FROM public.commerce_checkout_recovery_tokens t WHERE t.id=a.token_id
        AND t.order_id=o.order_id AND t.revoked_at=a.authorized_at AND t.expires_at>dispatch_at)
      AND r.id IS NOT NULL AND sandbox.health_state='healthy'
      AND (sandbox.method_ref IS NULL OR sandbox.method_ref=a.method_ref)
      AND (sandbox.evidence_ref IS NULL OR sandbox.evidence_ref=a.method_evidence_ref) INTO candidate,valid
    FROM public.subscription_retry_recovery_authorizations a
    LEFT JOIN public.subscription_retry_receipts r ON r.obligation_id=a.obligation_id AND r.kind='schedule'
      AND r.input->>'authorizationId'=a.id::text AND r.attempt_sequence=last_failure
    WHERE a.obligation_id=o.id AND a.retry_attempt=o.retry_attempt;
    bound:=FOUND;
    IF prepared.id IS NOT NULL AND prepared.input ? 'methodEvidenceRef'
      AND sandbox.evidence_ref IS DISTINCT FROM prepared.input->>'methodEvidenceRef' THEN
      RETURN '{"route":"reconcile","reconcileReason":"payment_outcome_unconfirmed"}'::jsonb;
    END IF;
    IF NOT bound THEN
      -- A legacy subscription may have no mirror. Explicitly unhealthy methods cannot dispatch.
      IF sandbox.subscription_id IS NOT NULL AND sandbox.health_state IS DISTINCT FROM 'healthy' THEN
        candidate:=NULL;
      ELSIF prepared.id IS NULL AND sandbox.method_ref IS NULL AND cardinality(refused)=0 THEN
        RETURN jsonb_build_object('route',CASE WHEN needs_grant THEN 'customer' ELSE 'retry' END,'failureClass',code);
      ELSE
        candidate:=coalesce(sandbox.method_ref,p_method);
      END IF;
    END IF;
  END IF;
  IF candidate IS NULL OR (candidate<>ALL(refused)) IS NOT TRUE OR (p_method IS NOT NULL AND candidate<>p_method)
    OR ((needs_grant OR bound) AND valid IS NOT TRUE) THEN
    IF NOT needs_grant THEN RETURN jsonb_build_object('route','customer','failureClass',code,'methodUnavailable',true); END IF;
    route:='customer';
  ELSIF prepared.id IS NOT NULL THEN
    RETURN '{"route":"reconcile","reconcileReason":"prepared"}'::jsonb;
  ELSE
    route:=CASE WHEN needs_grant THEN 'authorized' ELSE 'retry' END;
  END IF;
  RETURN jsonb_build_object('route',route,'failureClass',code);
END;
$$;
