-- Support reads the native fence but never dispatches, retries or confirms delivery.
CREATE FUNCTION public.support_document_faults(p_document uuid,p_at timestamptz)
RETURNS TABLE(document_id uuid,opened timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.id,coalesce(d.submission_updated_at,d.updated_at)
  FROM public.accounting_documents d
  WHERE (p_document IS NULL OR d.id=p_document) AND d.submission_state='rejected'
  UNION ALL
  SELECT q.document_id,q.updated_at FROM public.accounting_document_requests q
  WHERE (p_document IS NULL OR q.document_id=p_document) AND q.status='failed'
  UNION ALL
  SELECT d.document_id,d.updated_at FROM public.accounting_document_deliveries d
  LEFT JOIN public.invoicing_delivery_receipts r ON r.delivery_id=d.id
  WHERE (p_document IS NULL OR d.document_id=p_document) AND CASE
    -- Legacy claims have a finite lease on the delivery itself.
    WHEN r.delivery_id IS NULL THEN d.status IN ('failed','abandoned') OR
      (d.status='processing' AND (d.attempts<>1 OR d.lease_until IS NULL
        OR NOT isfinite(d.lease_until) OR d.lease_until<=p_at))
    -- A live first claim is ordinary work. A retry already belongs to accounting.
    WHEN d.status='processing' THEN (d.attempts=1 AND r.generation=1 AND r.state='processing'
      AND r.claim_token IS NOT NULL AND isfinite(r.lease_until) AND r.lease_until>p_at
      AND d.lease_until='infinity' AND r.result IS NULL
      AND d.receipt_reference IS NULL AND d.delivered_at IS NULL) IS NOT TRUE
    -- Native settlement writes the receipt before the delivery transition and
    -- appends the attempt afterwards. A legacy finalizer alone cannot settle it.
    WHEN d.status='succeeded' THEN (d.attempts>0 AND d.attempts=r.generation AND r.state='sent'
      AND d.delivered_at IS NOT NULL AND d.lease_until IS NULL
      AND r.claim_token IS NULL AND r.lease_until IS NULL
      AND r.result->>'kind'='sent' AND jsonb_typeof(r.result->'evidence')='object'
      AND jsonb_typeof(r.result->'receipt')='string'
      AND r.result->>'receipt'=d.receipt_reference) IS NOT TRUE
    ELSE true
  END
$$;

CREATE OR REPLACE FUNCTION public.support_assignment_change(p_store text,p_ref text,p_witness text,p_due timestamptz,
  p_actor uuid,p_key text,p_input jsonb,p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  roster public.support_assignment_roster;
  entry public.support_assignment_revisions;
  prior public.support_assignment_revisions;
  members uuid[];
  command_id bytea:=sha256(convert_to(p_key,'UTF8'));
  fingerprint bytea:=sha256(convert_to(p_input::text,'UTF8'));
  requested text:=p_input->>'action';
  recipient uuid:=(p_input->>'recipientId')::uuid;
  due timestamptz:=(p_input->>'dueAt')::timestamptz;
  why text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_store||':'||p_ref,0));
  SELECT * INTO roster FROM public.support_assignment_roster WHERE store_id=p_store FOR SHARE;
  IF NOT FOUND THEN RETURN '{"error":"unavailable"}'; END IF;
  IF p_actor IS NOT NULL OR p_witness IS NOT NULL THEN
    SELECT array_agg(principal_id) INTO members FROM (
      SELECT h.principal_id FROM public.platform_human_memberships h
      WHERE h.role='admin' AND h.membership_state='active' AND NOT EXISTS (SELECT FROM public.platform_control_operators c
        WHERE c.principal_id=h.principal_id) ORDER BY h.principal_id LIMIT 201 FOR SHARE
    ) active;
    IF members IS NULL OR cardinality(members)>200 OR NOT roster.supervisor_id=ANY(members)
      THEN RETURN '{"error":"unavailable"}'; END IF;
  END IF;
  IF p_actor IS NOT NULL THEN
    IF NOT p_actor=ANY(members) OR p_key IS NULL OR p_input IS NULL THEN RETURN '{"error":"forbidden"}'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_store||':command:'||p_key,0));
    SELECT * INTO prior FROM public.support_assignment_revisions WHERE store_id=p_store AND command_digest=command_id;
    IF FOUND THEN
      IF prior.actor_id<>p_actor OR prior.input_digest<>fingerprint OR prior.enrollment<>roster.enrollment
        THEN RETURN '{"error":"conflict"}'; END IF;
      RETURN jsonb_build_object('reference',prior.reference,'occurrenceId',prior.occurrence_id,'revision',prior.revision);
    END IF;
  END IF;
  SELECT * INTO entry FROM public.support_assignment_revisions
    WHERE store_id=p_store AND enrollment=roster.enrollment AND reference=p_ref ORDER BY revision DESC LIMIT 1;
  IF p_actor IS NULL THEN
    IF p_input IS NOT NULL OR p_key IS NOT NULL THEN RETURN '{"error":"forbidden"}'; END IF;
    IF p_witness IS NULL THEN
      IF entry.action IS NULL OR entry.action='close' THEN RETURN NULL; END IF;
      -- A previous host may request closure from a stale or narrower projection.
      -- This statement reads again after acquiring the reference lock above.
      IF p_ref='document:'||entry.witness AND entry.witness ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
        -- A fixed transaction snapshot cannot refresh after the reference lock.
        IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN RETURN NULL; END IF;
        IF EXISTS (SELECT FROM public.support_document_faults(entry.witness::uuid,clock_timestamp()))
          THEN RETURN NULL; END IF;
      END IF;
      entry.action:='close';
    ELSIF entry.action IS NULL OR entry.action='close' THEN
      IF NOT roster.lead_id=ANY(members) THEN RETURN '{"error":"unavailable"}'; END IF;
      entry.store_id:=p_store; entry.enrollment:=roster.enrollment; entry.reference:=p_ref;
      entry.occurrence_id:=gen_random_uuid(); entry.witness:=p_witness;
      entry.age_unknown:=p_due IS NULL;
      entry.original_due_at:=coalesce(p_due,p_now+CASE WHEN split_part(p_ref,':',1) IN ('delivery','document','stock','hold')
        THEN interval '4 hours' ELSE interval '1 hour' END);
      entry.due_at:=entry.original_due_at;
      entry.action:='open'; entry.owner_id:=roster.lead_id; entry.claimed:=false; entry.proposed_id:=NULL;
    ELSIF entry.witness<>p_witness THEN RETURN '{"error":"unavailable"}';
    ELSE
      why:=CASE WHEN NOT entry.owner_id=ANY(members) THEN 'revoked'
        WHEN entry.due_at<=p_now THEN CASE WHEN entry.claimed THEN 'overdue' ELSE 'unattended' END END;
      -- Under the reference lock, replacing an ineligible owner with the
      -- active supervisor consumes that revocation. A later owner can lose access too.
      IF why IS NULL OR (why<>'revoked' AND EXISTS (SELECT FROM public.support_assignment_revisions e
        WHERE e.occurrence_id=entry.occurrence_id AND e.due_at=entry.due_at
          AND e.action='escalate' AND e.reason IN ('unattended','overdue'))) THEN RETURN NULL; END IF;
      entry.action:='escalate'; entry.owner_id:=roster.supervisor_id; entry.claimed:=true; entry.proposed_id:=NULL;
    END IF;
  ELSE
    IF p_witness IS NULL OR entry.action IS NULL OR entry.action='close' OR entry.witness<>p_witness
      OR entry.revision IS DISTINCT FROM (p_input->>'expectedRevision')::integer
      OR entry.occurrence_id IS DISTINCT FROM (p_input->>'occurrenceId')::uuid THEN RETURN '{"error":"stale"}'; END IF;
    IF NOT roster.lead_id=ANY(members) OR NOT entry.owner_id=ANY(members) THEN RETURN '{"error":"unavailable"}'; END IF;
    IF requested='claim' AND NOT entry.claimed THEN
      entry.owner_id:=p_actor; entry.claimed:=true;
    ELSIF requested='transfer' AND entry.claimed AND entry.owner_id=p_actor
      AND recipient<>p_actor AND recipient=ANY(members) AND recipient IS DISTINCT FROM entry.proposed_id THEN
      entry.proposed_id:=recipient;
    ELSIF requested='accept' AND entry.proposed_id=p_actor THEN
      entry.owner_id:=p_actor; entry.proposed_id:=NULL;
    ELSIF requested='extend' AND p_actor=roster.supervisor_id AND due>greatest(entry.due_at,p_now)
      AND isfinite(due) AND length(btrim(p_input->>'reason')) BETWEEN 1 AND 200 THEN
      entry.due_at:=due; why:=p_input->>'reason';
    ELSE RETURN '{"error":"forbidden"}';
    END IF;
    entry.action:=requested;
  END IF;
  entry.actor_id:=p_actor; entry.occurred_at:=p_now; entry.reason:=why;
  entry.command_digest:=command_id; entry.input_digest:=fingerprint;
  entry.revision:=coalesce(entry.revision,0)+1;
  INSERT INTO public.support_assignment_revisions SELECT entry.*;
  IF entry.action='open' AND entry.due_at<=p_now THEN
    entry.revision:=entry.revision+1; entry.owner_id:=roster.supervisor_id; entry.claimed:=true;
    entry.action:='escalate'; entry.reason:='unattended';
    INSERT INTO public.support_assignment_revisions SELECT entry.*;
  END IF;
  RETURN jsonb_build_object('reference',p_ref,'occurrenceId',entry.occurrence_id,'revision',entry.revision);
END
$$;

CREATE OR REPLACE FUNCTION public.support_assignment_cleared(p_kind text,p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  store text;
  ref text:=(CASE WHEN p_kind='document_fault' THEN 'document' ELSE p_kind END)||':'||p_id;
BEGIN
  IF pg_trigger_depth()=0 OR p_kind NOT IN ('document_fault','document','delivery','payment','stock') THEN RETURN; END IF;
  FOR store IN SELECT store_id FROM public.support_assignment_roster ORDER BY store_id LOOP
    -- Publishers may run together, including multi-document batches. A close
    -- must see all earlier publications and hold the reference through commit.
    IF p_kind='document_fault' THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(store||':'||ref,0));
      CONTINUE;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(store||':'||ref,0));
    IF p_kind='payment' AND EXISTS (SELECT FROM public.payment_truth_events
      WHERE settlement_intent_id=p_id AND state='open' AND outcome='indeterminate') THEN RETURN; END IF;
    IF p_kind='document' AND (
      EXISTS (SELECT FROM public.accounting_documents WHERE id=p_id AND submission_state='rejected')
      OR EXISTS (SELECT FROM public.accounting_document_requests WHERE document_id=p_id AND status='failed')
      OR EXISTS (SELECT FROM public.accounting_document_deliveries WHERE document_id=p_id AND status IN ('failed','abandoned'))
    ) THEN RETURN; END IF;
    PERFORM public.support_assignment_change(store,ref,NULL,NULL,NULL,NULL,NULL,clock_timestamp());
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.support_assignment_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'payment_truth_events' THEN
      IF OLD.state='open' AND OLD.outcome='indeterminate' AND (NEW.state<>'open' OR NEW.outcome<>'indeterminate')
        THEN PERFORM public.support_assignment_cleared('payment',OLD.settlement_intent_id); END IF;
    WHEN 'subscription_stock_wait_cases' THEN
      IF OLD.state='waiting' AND NEW.state<>'waiting'
        THEN PERFORM public.support_assignment_cleared('stock',OLD.id); END IF;
    WHEN 'fulfillment_shipments' THEN
      IF (OLD.status IN ('exception','cancelled') OR (OLD.replaces_shipment_id IS NOT NULL
            AND (OLD.status<>'delivered' OR OLD.delivered_at IS NULL)))
        AND NEW.status NOT IN ('exception','cancelled')
        AND (NEW.replaces_shipment_id IS NULL OR (NEW.status='delivered' AND NEW.delivered_at IS NOT NULL))
        THEN PERFORM public.support_assignment_cleared('delivery',OLD.id); END IF;
    WHEN 'accounting_documents' THEN
      IF NEW.submission_state='rejected' THEN
        PERFORM public.support_assignment_cleared('document_fault',NEW.id);
      ELSIF OLD.submission_state='rejected' THEN
        PERFORM public.support_assignment_cleared('document',OLD.id);
      END IF;
    WHEN 'accounting_document_requests' THEN
      IF NEW.status='failed' THEN
        PERFORM public.support_assignment_cleared('document_fault',NEW.document_id);
      ELSIF OLD.status='failed' THEN
        PERFORM public.support_assignment_cleared('document',OLD.document_id);
      END IF;
    WHEN 'accounting_document_deliveries' THEN
      -- A live claim can expire before its transaction commits. Serialize
      -- publication without paging a first attempt or closing a retry.
      IF NEW.status IN ('processing','failed','abandoned') THEN
        PERFORM public.support_assignment_cleared('document_fault',NEW.document_id);
      ELSIF OLD.status IN ('failed','abandoned') OR (OLD.status='processing' AND NEW.status='succeeded') THEN
        PERFORM public.support_assignment_cleared('document',OLD.document_id);
      END IF;
  END CASE;
  RETURN NULL;
END
$$;

-- An unknown send changes only the receipt. An expired lease is already
-- visible to the locked close check before the sweep normalizes its state.
CREATE FUNCTION public.support_document_uncertain()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.state='processing' AND NEW.state='uncertain' AND OLD.lease_until>clock_timestamp() THEN
    PERFORM public.support_assignment_cleared('document_fault',d.document_id)
    FROM public.accounting_document_deliveries d WHERE d.id=NEW.delivery_id;
  END IF;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION public.support_document_uncertain() FROM PUBLIC;

REVOKE ALL ON FUNCTION public.support_document_faults(uuid,timestamptz) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_document_faults(uuid,timestamptz) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_document_faults(uuid,timestamptz) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_document_faults(uuid,timestamptz) TO service_role';
END IF; END; $$;

CREATE TRIGGER support_document_uncertainty AFTER UPDATE OF state ON public.invoicing_delivery_receipts FOR EACH ROW EXECUTE FUNCTION public.support_document_uncertain();
