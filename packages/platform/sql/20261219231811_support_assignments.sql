-- The database owner selects native support for this store. A missing row
-- leaves the existing external queue authoritative. Re-enrolment starts fresh.
CREATE TABLE public.support_assignment_roster (
  store_id text PRIMARY KEY CHECK (btrim(store_id)<>''),
  lead_id uuid NOT NULL,
  supervisor_id uuid NOT NULL,
  enrollment uuid NOT NULL DEFAULT gen_random_uuid(),
  CHECK (lead_id<>supervisor_id)
);

CREATE TABLE public.support_assignment_revisions (
  store_id text NOT NULL,
  enrollment uuid NOT NULL,
  reference text NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  occurrence_id uuid NOT NULL,
  witness text NOT NULL,
  action text NOT NULL CHECK (action IN ('open','claim','transfer','accept','extend','escalate','close')),
  actor_id uuid,
  owner_id uuid NOT NULL,
  proposed_id uuid,
  claimed boolean NOT NULL,
  age_unknown boolean NOT NULL,
  original_due_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  occurred_at timestamptz NOT NULL,
  reason text,
  command_digest bytea,
  input_digest bytea,
  PRIMARY KEY (store_id,enrollment,reference,revision),
  UNIQUE (store_id,command_digest)
);
CREATE UNIQUE INDEX support_assignment_escalations ON public.support_assignment_revisions(occurrence_id,reason)
  WHERE action='escalate';

ALTER TABLE public.support_assignment_roster ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_assignment_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.support_assignment_roster FROM PUBLIC;
REVOKE ALL ON TABLE public.support_assignment_revisions FROM PUBLIC;

CREATE FUNCTION public.support_assignment_staff(p_store text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('leadId',r.lead_id,'supervisorId',r.supervisor_id,'members',(
    SELECT jsonb_agg(jsonb_build_object('principalId',m.principal_id,'email',m.email) ORDER BY m.email)
    FROM (SELECT p.principal_id,p.email FROM public.platform_human_memberships h
      JOIN public.platform_human_principals p ON p.principal_id=h.principal_id
      WHERE h.role='admin' AND h.membership_state='active' AND NOT EXISTS (SELECT FROM public.platform_control_operators c
        WHERE c.principal_id=h.principal_id) LIMIT 201) m
  )) FROM public.support_assignment_roster r WHERE r.store_id=p_store
$$;

CREATE FUNCTION public.support_assignment_head(p_store text,p_ref text,p_witness text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH latest AS (
    SELECT a.* FROM public.support_assignment_revisions a
    JOIN public.support_assignment_roster r USING (store_id,enrollment)
    WHERE a.store_id=p_store AND a.reference=p_ref ORDER BY revision DESC LIMIT 1
  )
  SELECT CASE WHEN a.action='close' THEN NULL
    WHEN a.witness<>p_witness THEN jsonb_build_object('status','unknown','reason','continuity')
    ELSE jsonb_build_object('status','assigned','occurrenceId',a.occurrence_id,'revision',a.revision,
      'ownerId',a.owner_id,'proposedId',a.proposed_id,'claimed',a.claimed,
      'originalDueAt',a.original_due_at,'dueAt',a.due_at,'ageUnknown',a.age_unknown,
      'escalated',EXISTS (SELECT FROM public.support_assignment_revisions e
        WHERE e.occurrence_id=a.occurrence_id AND e.action='escalate'),
      'history',(SELECT jsonb_agg(jsonb_build_object('revision',h.revision,'actorId',h.actor_id,
        'ownerId',h.owner_id,'proposedId',h.proposed_id,'action',h.action,'at',h.occurred_at,'reason',h.reason)
        ORDER BY h.revision DESC)
        FROM (SELECT * FROM public.support_assignment_revisions
          WHERE store_id=p_store AND enrollment=a.enrollment AND reference=p_ref AND occurrence_id=a.occurrence_id
          ORDER BY revision DESC LIMIT 10) h)) END
  FROM latest a
$$;

-- The host authorizes the actor and rereads the live source under the same
-- transaction lock. Only the scheduled path supplies a null actor and input.
CREATE FUNCTION public.support_assignment_change(p_store text,p_ref text,p_witness text,p_due timestamptz,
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
      IF why IS NULL OR EXISTS (SELECT FROM public.support_assignment_revisions e
        WHERE e.occurrence_id=entry.occurrence_id AND e.action='escalate'
          AND (e.reason=why OR (why='overdue' AND e.reason='unattended'))) THEN RETURN NULL; END IF;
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

CREATE FUNCTION public.support_assignment_open(p_store text)
RETURNS TABLE(reference text,witness text,due_at timestamptz,owner_id uuid,escalated boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.reference,a.witness,a.due_at,a.owner_id,EXISTS (
    SELECT FROM public.support_assignment_revisions e WHERE e.occurrence_id=a.occurrence_id
      AND e.action='escalate' AND e.reason IN ('unattended','overdue'))
  FROM (SELECT DISTINCT ON (v.reference) v.* FROM public.support_assignment_revisions v
    JOIN public.support_assignment_roster r USING (store_id,enrollment)
    WHERE v.store_id=p_store ORDER BY v.reference,v.revision DESC) a WHERE a.action<>'close'
$$;

-- These sources can clear and re-enter a failure on the same row
-- between scheduled reads. Retire only an existing assignment on the last
-- failure clearing. Never open, claim or resolve a case in a source transaction.
CREATE FUNCTION public.support_assignment_cleared(p_kind text,p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  store text;
  ref text:=p_kind||':'||p_id;
BEGIN
  IF pg_trigger_depth()=0 OR p_kind NOT IN ('document','delivery','payment') THEN RETURN; END IF;
  FOR store IN SELECT store_id FROM public.support_assignment_roster ORDER BY store_id LOOP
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

CREATE FUNCTION public.support_assignment_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'payment_truth_events' THEN
      IF OLD.state='open' AND OLD.outcome='indeterminate' AND (NEW.state<>'open' OR NEW.outcome<>'indeterminate')
        THEN PERFORM public.support_assignment_cleared('payment',OLD.settlement_intent_id); END IF;
    WHEN 'fulfillment_shipments' THEN
      IF (OLD.status IN ('exception','cancelled') OR (OLD.replaces_shipment_id IS NOT NULL
            AND (OLD.status<>'delivered' OR OLD.delivered_at IS NULL)))
        AND NEW.status NOT IN ('exception','cancelled')
        AND (NEW.replaces_shipment_id IS NULL OR (NEW.status='delivered' AND NEW.delivered_at IS NOT NULL))
        THEN PERFORM public.support_assignment_cleared('delivery',OLD.id); END IF;
    WHEN 'accounting_documents' THEN
      IF OLD.submission_state='rejected' AND NEW.submission_state IS DISTINCT FROM 'rejected'
        THEN PERFORM public.support_assignment_cleared('document',OLD.id); END IF;
    WHEN 'accounting_document_requests' THEN
      IF OLD.status='failed' AND NEW.status<>'failed'
        THEN PERFORM public.support_assignment_cleared('document',OLD.document_id); END IF;
    WHEN 'accounting_document_deliveries' THEN
      IF OLD.status IN ('failed','abandoned') AND NEW.status NOT IN ('failed','abandoned')
        THEN PERFORM public.support_assignment_cleared('document',OLD.document_id); END IF;
  END CASE;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION public.support_assignment_staff(text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_staff(text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_staff(text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_assignment_staff(text) TO service_role';
END IF; END; $$;

REVOKE ALL ON FUNCTION public.support_assignment_head(text,text,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_head(text,text,text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_head(text,text,text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_assignment_head(text,text,text) TO service_role';
END IF; END; $$;

REVOKE ALL ON FUNCTION public.support_assignment_change(text,text,text,timestamptz,uuid,text,jsonb,timestamptz) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_change(text,text,text,timestamptz,uuid,text,jsonb,timestamptz) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_change(text,text,text,timestamptz,uuid,text,jsonb,timestamptz) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_assignment_change(text,text,text,timestamptz,uuid,text,jsonb,timestamptz) TO service_role';
END IF; END; $$;

REVOKE ALL ON FUNCTION public.support_assignment_open(text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_open(text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_open(text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_assignment_open(text) TO service_role';
END IF; END; $$;

REVOKE ALL ON FUNCTION public.support_assignment_cleared(text,uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_cleared(text,uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.support_assignment_cleared(text,uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.support_assignment_cleared(text,uuid) TO service_role';
END IF; END; $$;

REVOKE ALL ON FUNCTION public.support_assignment_transition() FROM PUBLIC;

CREATE TRIGGER support_close_payment_truth_events AFTER UPDATE OF state, outcome ON public.payment_truth_events FOR EACH ROW EXECUTE FUNCTION public.support_assignment_transition();

CREATE TRIGGER support_close_fulfillment_shipments AFTER UPDATE OF status, delivered_at ON public.fulfillment_shipments FOR EACH ROW EXECUTE FUNCTION public.support_assignment_transition();

CREATE TRIGGER support_close_accounting_documents AFTER UPDATE OF submission_state ON public.accounting_documents FOR EACH ROW EXECUTE FUNCTION public.support_assignment_transition();

CREATE TRIGGER support_close_accounting_document_requests AFTER UPDATE OF status ON public.accounting_document_requests FOR EACH ROW EXECUTE FUNCTION public.support_assignment_transition();

CREATE TRIGGER support_close_accounting_document_deliveries AFTER UPDATE OF status ON public.accounting_document_deliveries FOR EACH ROW EXECUTE FUNCTION public.support_assignment_transition();
