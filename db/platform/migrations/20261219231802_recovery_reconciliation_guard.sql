-- A replacement method cannot resolve contradictory evidence about an earlier attempt.
CREATE OR REPLACE FUNCTION public.subscription_try_schedule_recovery_retry(p_case_id uuid,p_payment_method_ref text,p_requested_at timestamptz DEFAULT now(),p_entry text DEFAULT 'recovery_redeem')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE case_row public.subscription_dunning_cases; subscription public.subscriptions; cycle public.subscription_cycles;
 obligation public.subscription_retry_obligations; method public.payment_method_refs; authority public.payment_method_recovery_authorities;
 admission text; bound public.payment_method_recovery_authorities; hint uuid; event_key text; inserted boolean;
BEGIN
 IF p_case_id IS NULL OR nullif(btrim(p_payment_method_ref),'') IS NULL OR p_requested_at IS NULL OR p_entry IS NULL OR p_entry NOT IN ('recovery_redeem','method_ref_webhook') THEN
  RAISE EXCEPTION 'subscription_recovery_retry_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT subscription_id INTO hint FROM public.subscription_dunning_cases WHERE id=p_case_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('scheduled',false,'reason','case_not_found'); END IF;
 SELECT * INTO subscription FROM public.subscriptions WHERE id=hint FOR UPDATE;
 SELECT * INTO case_row FROM public.subscription_dunning_cases WHERE id=p_case_id FOR UPDATE;
 IF case_row.status<>'open' OR subscription.status<>'active' THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 SELECT * INTO cycle FROM public.subscription_cycles WHERE id=case_row.cycle_id AND subscription_id=subscription.id FOR UPDATE;
 SELECT * INTO obligation FROM public.subscription_retry_obligations WHERE cycle_id=cycle.id AND case_id=case_row.id FOR UPDATE;
 IF cycle.id IS NULL OR cycle.status<>'payment_pending' THEN RETURN jsonb_build_object('scheduled',false,'reason','cycle_not_retryable'); END IF;
 IF obligation.id IS NULL THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 -- Native unpaid retries retain payment_pending; the waiting obligation owns the ladder.
 IF obligation.state<>'waiting' THEN
  RETURN jsonb_build_object('scheduled',false,'reason','cycle_not_retryable'); END IF;
 SELECT * INTO method FROM public.payment_method_refs WHERE id=public.subscription_active_method_id(subscription.id) AND client_id=subscription.client_id
  AND provider_method_ref=btrim(p_payment_method_ref) AND active AND status='active' AND (expires_at IS NULL OR expires_at>now()) ORDER BY updated_at DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 SELECT a.* INTO authority FROM public.payment_method_recovery_authorities a JOIN public.commerce_checkout_recovery_tokens t ON t.id=a.token_id
  WHERE a.case_id=case_row.id AND a.subscription_id=subscription.id AND a.client_id=subscription.client_id AND a.cycle_id=cycle.id
   AND a.purpose='repair_payment' AND a.used_at IS NOT NULL AND a.revoked_at IS NULL AND t.revoked_at IS NULL AND t.expires_at>p_requested_at
   AND a.retry_attempt=obligation.retry_attempt AND a.method_ref=method.provider_method_ref AND a.method_id=method.id ORDER BY a.used_at DESC,a.id DESC LIMIT 1 FOR UPDATE OF a,t;
 admission:=public.subscription_retry_decision(obligation.id,p_requested_at)->>'route';
 IF admission='reconcile' THEN
  RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 IF authority.id IS NULL THEN
  IF p_entry<>'method_ref_webhook' OR obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 OR admission IS DISTINCT FROM 'retry' OR method.updated_at<case_row.opened_at THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 ELSE
  IF method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM case_row.id::text OR authority.scheduled_at IS NOT NULL THEN
   RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready'); END IF;
 END IF;
 event_key:='payment-recovery-retry:'||case_row.id::text;
 -- A predecessor may already have used the case key for a bare method webhook.
 IF obligation.next_retry_at IS NULL OR obligation.retry_attempt>=4 OR admission='customer' THEN event_key:=event_key||':token:'||authority.token_id::text;
 ELSIF authority.id IS NOT NULL AND obligation.method_recovery_authority_id IS NOT NULL AND obligation.method_recovery_authority_id<>authority.id THEN
  SELECT * INTO bound FROM public.payment_method_recovery_authorities WHERE id=obligation.method_recovery_authority_id AND case_id=case_row.id FOR UPDATE;
  IF bound.retry_attempt IS DISTINCT FROM obligation.retry_attempt OR bound.id IS NULL OR bound.dispatch_key IS NULL THEN
   event_key:=event_key||':token:'||authority.token_id::text;
  END IF;
 END IF;
 INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
 VALUES(subscription.id,'subscription.retry_scheduled',event_key,jsonb_build_object('caseId',case_row.id,'source','subscription.payment_recovery',
  'reason','payment_method_recovered','entry',p_entry,'recoveryTokenId',authority.token_id),p_requested_at)
 ON CONFLICT ON CONSTRAINT subscription_events_subscription_id_idempotency_key_key DO NOTHING;
 inserted:=FOUND;
 IF NOT inserted THEN RETURN jsonb_build_object('scheduled',false,'reason','already_scheduled'); END IF;
 IF authority.id IS NOT NULL THEN
  UPDATE public.payment_method_recovery_authorities SET scheduled_at=now(),method_id=method.id WHERE id=authority.id;
  UPDATE public.subscription_retry_obligations SET method_recovery_authority_id=authority.id WHERE id=obligation.id;
 END IF;
 INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref,method_kind,provider_kind)
 VALUES(subscription.id,'healthy',CASE WHEN method.subscription_id IS NOT NULL THEN method.provider_method_ref END,method.id::text,method.method_kind,method.provider_kind)
 ON CONFLICT(subscription_id) DO UPDATE SET method_ref=excluded.method_ref,evidence_ref=excluded.evidence_ref,method_kind=excluded.method_kind,provider_kind=excluded.provider_kind,updated_at=now();
 UPDATE public.subscription_retry_obligations SET next_retry_at=now(),renewal_quarantined_until=NULL,renewal_row_error_key=NULL,renewal_row_error_count=0,updated_at=now() WHERE id=obligation.id;
 UPDATE public.subscription_dunning_cases SET next_retry_at=now(),updated_at=now() WHERE id=case_row.id;
 RETURN jsonb_build_object('scheduled',true,'entry',p_entry,'reason','ready');
END; $$;
