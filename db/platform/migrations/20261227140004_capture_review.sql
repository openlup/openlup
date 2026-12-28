-- A decision only acknowledges external evidence. Never clear the capture guard.
CREATE TABLE public.payment_capture_proposals (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES public.payment_truth_events(id),
  previous_id uuid REFERENCES public.payment_capture_proposals(id),
  proposer uuid NOT NULL,
  capture jsonb NOT NULL,
  provider text NOT NULL,
  account_ref text NOT NULL,
  refund_ref text NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  superseded_at timestamptz,
  confirmed_by uuid,
  confirmed_at timestamptz,
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (confirmed_by IS NULL OR (superseded_at IS NULL AND confirmed_by IS DISTINCT FROM proposer))
);
CREATE UNIQUE INDEX payment_capture_current ON public.payment_capture_proposals(event_id)
  WHERE superseded_at IS NULL;
CREATE UNIQUE INDEX payment_capture_refund ON public.payment_capture_proposals
  (provider,account_ref,refund_ref) WHERE confirmed_at IS NOT NULL;
ALTER TABLE public.payment_capture_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_capture_proposals FROM PUBLIC;

-- The trusted service authenticates p_actor and attests a full refund in the
-- correct provider account. The principal and the evidence are not model input.
CREATE FUNCTION public.payment_capture_review(p_event uuid,p_actor uuid,p_action text,
  p_id uuid,p_previous uuid,p_capture jsonb,p_account text,p_refund text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
  current_proposal public.payment_capture_proposals;
  t public.payment_truth_events;
  snapshot jsonb;
  machine boolean;
  replay boolean := false;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' OR p_actor IS NULL OR p_event IS NULL
    OR p_action IS NULL OR p_action NOT IN ('read','propose','confirm') THEN
    RAISE EXCEPTION 'capture_review_invalid' USING ERRCODE='22023';
  END IF;
  -- Serialize the absence of a control identity too. No provider I/O in this transaction.
  LOCK TABLE public.platform_control_operators IN SHARE MODE;
  PERFORM 1 FROM public.commerce_operators WHERE id=p_actor FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'capture_review_forbidden' USING ERRCODE='42501'; END IF;
  SELECT active INTO machine FROM public.platform_control_operators WHERE principal_id=p_actor;
  IF FOUND THEN
    IF NOT machine OR p_action='confirm' THEN
      RAISE EXCEPTION 'capture_review_forbidden' USING ERRCODE='42501';
    END IF;
  ELSE
    PERFORM 1 FROM public.platform_human_memberships WHERE principal_id=p_actor
      AND membership_state='active' AND role='admin' FOR SHARE;
    IF NOT FOUND OR p_action='propose' THEN
      RAISE EXCEPTION 'capture_review_forbidden' USING ERRCODE='42501';
    END IF;
  END IF;

  SELECT settlement_intent_id INTO target FROM public.payment_truth_events WHERE id=p_event;
  IF target IS NULL THEN RAISE EXCEPTION 'capture_review_unavailable' USING ERRCODE='22023'; END IF;
  PERFORM public.payment_provider_lock_aggregate(target);
  SELECT * INTO t FROM public.payment_truth_events WHERE id=p_event AND settlement_intent_id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'capture_review_unavailable' USING ERRCODE='22023'; END IF;
  SELECT * INTO current_proposal FROM public.payment_capture_proposals
    WHERE event_id=p_event AND superseded_at IS NULL FOR UPDATE;
  IF current_proposal.confirmed_at IS NOT NULL THEN
    -- Replaying the same decision needs no new external observation.
    IF p_action <> 'read' AND (p_id IS DISTINCT FROM current_proposal.id
      OR p_action <> 'confirm' OR p_actor <> current_proposal.confirmed_by) THEN
      RAISE EXCEPTION 'capture_review_closed' USING ERRCODE='23505';
    END IF;
    -- A lookup started before closure still has to agree with the receipt.
    IF (p_capture IS NOT NULL OR p_account IS NOT NULL OR p_refund IS NOT NULL)
      AND (p_capture,p_account,p_refund) IS DISTINCT FROM
        (current_proposal.capture,current_proposal.account_ref,current_proposal.refund_ref) THEN
      RAISE EXCEPTION 'capture_review_stale' USING ERRCODE='23505';
    END IF;
    snapshot := current_proposal.capture;
    replay := p_action='confirm';
  ELSE
    SELECT jsonb_build_object('eventId',t.id,'orderId',o.id,'orderStatus',o.status,
      'intentId',i.id,'attemptId',a.id,'provider',a.provider,'providerPaymentId',e.provider_payment_id,
      'amountMinor',t.amount_minor::text,'currency',t.currency_code,'fingerprint',t.source_evidence->>'payloadFingerprint')
    INTO snapshot FROM public.commerce_settlement_intents i
    JOIN public.commerce_orders o ON o.id=i.order_id
    JOIN public.payment_provider_states s ON s.id=i.id
    JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id AND a.settlement_intent_id=i.id AND a.payment_id=s.payment_id
    JOIN public.payment_provider_attempt_evidence e ON e.id::text=t.source_evidence->>'sourceReference'
      AND e.payment_attempt_id=a.id AND e.settlement_intent_id=i.id
    WHERE i.id=target AND t.outcome='captured' AND t.state='open' AND t.review_required_at IS NOT NULL
      AND t.settlement_transition_id IS NULL AND t.source_evidence->>'sourceKind' IN ('accepted_event','reconciliation_read')
      AND o.status IN ('cancelled','expired') AND i.status IN ('cancelled','failed')
      AND s.target_kind='one_time_order' AND s.status IN ('cancelled','failed','expired')
      AND s.payment_status IN ('cancelled','failed','expired') AND a.status IN ('failed','expired','cancelled')
      AND e.event_type='payment.succeeded' AND e.processing_status='ignored'
      AND s.provider=a.provider AND e.provider=a.provider AND e.provider_payment_id=s.provider_payment_id
      AND btrim(e.provider_payment_id)<>'' AND a.amount_minor=t.amount_minor AND a.currency=t.currency_code
      AND o.total_amount_minor=t.amount_minor AND o.currency_code=t.currency_code
      AND NOT EXISTS (SELECT FROM public.commerce_settlement_transitions x
        JOIN public.commerce_settlement_intents other ON other.id=x.intent_id
        WHERE other.order_id=o.id AND x.outcome='succeeded')
      AND NOT EXISTS (SELECT FROM public.payment_truth_events other WHERE other.settlement_intent_id=i.id
        AND other.outcome='captured' AND other.id<>t.id)
    FOR SHARE OF s,a,e;
    IF snapshot IS NULL THEN RAISE EXCEPTION 'capture_review_unavailable' USING ERRCODE='22023'; END IF;
    PERFORM public.payment_provider_assert_truth(target,t.outcome,t.amount_minor,t.currency_code,t.occurred_at,t.source_evidence);

    IF p_action <> 'read' THEN
      IF p_id IS NULL OR p_capture IS DISTINCT FROM snapshot OR p_account IS NULL OR p_refund IS NULL
        OR p_account !~ '^[A-Za-z0-9._:-]{1,160}$' OR p_refund !~ '^[A-Za-z0-9._:-]{1,160}$' THEN
        RAISE EXCEPTION 'capture_review_evidence_mismatch' USING ERRCODE='22023';
      END IF;
      IF p_action='propose' AND p_id IS DISTINCT FROM current_proposal.id THEN
        IF p_previous IS DISTINCT FROM current_proposal.id THEN
          RAISE EXCEPTION 'capture_review_stale' USING ERRCODE='23505';
        END IF;
        UPDATE public.payment_capture_proposals SET superseded_at=clock_timestamp() WHERE id=current_proposal.id;
        INSERT INTO public.payment_capture_proposals(id,event_id,previous_id,proposer,capture,provider,account_ref,refund_ref)
          VALUES(p_id,p_event,p_previous,p_actor,snapshot,snapshot->>'provider',p_account,p_refund) RETURNING * INTO current_proposal;
      ELSE
        IF p_id IS DISTINCT FROM current_proposal.id OR current_proposal.capture IS DISTINCT FROM snapshot
          OR current_proposal.account_ref <> p_account OR current_proposal.refund_ref <> p_refund THEN
          RAISE EXCEPTION 'capture_review_stale' USING ERRCODE='23505';
        END IF;
        IF p_action='propose' THEN
          IF current_proposal.proposer<>p_actor OR current_proposal.previous_id IS DISTINCT FROM p_previous THEN
            RAISE EXCEPTION 'capture_review_conflict' USING ERRCODE='23505';
          END IF;
          replay := true;
        ELSE
          PERFORM 1 FROM public.platform_control_operators c JOIN public.commerce_operators o ON o.id=c.principal_id
            WHERE c.principal_id=current_proposal.proposer AND c.active AND c.principal_id<>p_actor FOR SHARE OF o;
          IF NOT FOUND THEN RAISE EXCEPTION 'capture_review_forbidden' USING ERRCODE='42501'; END IF;
          UPDATE public.payment_capture_proposals SET confirmed_by=p_actor,confirmed_at=clock_timestamp()
            WHERE id=p_id RETURNING * INTO current_proposal;
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('capture',snapshot,'replayed',replay,
    'status',CASE WHEN current_proposal.confirmed_at IS NOT NULL THEN 'resolved'
      WHEN current_proposal.id IS NOT NULL THEN 'proposed' ELSE 'open' END,
    'proposal',CASE WHEN current_proposal.id IS NOT NULL THEN jsonb_build_object(
      'id',current_proposal.id,'capture',current_proposal.capture,'proposer',current_proposal.proposer,'proposedAt',current_proposal.proposed_at,
      'accountRef',current_proposal.account_ref,'refundRef',current_proposal.refund_ref,
      'confirmedBy',current_proposal.confirmed_by,'confirmedAt',current_proposal.confirmed_at) END);
END;
$$;
REVOKE ALL ON FUNCTION public.payment_capture_review(uuid,uuid,text,uuid,uuid,jsonb,text,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_capture_review(uuid,uuid,text,uuid,uuid,jsonb,text,text) TO service_role';
END IF; END; $$;
