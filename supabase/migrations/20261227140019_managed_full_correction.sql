-- A correction here reverses the full original invoice. Reasons are evidence,
-- never separate authority to issue another fiscal document.
-- Old commands did not have unique receipts. Index their surviving hints
-- only for conflict detection. Never require old keys to be unique or short.
CREATE INDEX accounting_legacy_reversal_key ON public.accounting_invoices
  USING hash ((metadata->>'reversalIdempotencyKey')) WHERE metadata ? 'reversalIdempotencyKey';
CREATE INDEX accounting_legacy_scaffold_key ON public.accounting_invoice_correction_outbox
  USING hash ((payload->>'sellerRequestKey')) WHERE payload ? 'sellerRequestKey';
CREATE INDEX invoicing_managed_correction_seller_invoice ON public.invoicing_managed_seller_revisions (invoice_id)
WHERE obligation_kind='correction';
ALTER TABLE public.accounting_invoice_operations
  ADD COLUMN full_correction_key text,
  ADD COLUMN correction_duty_id uuid,
  ADD COLUMN correction_attempt integer,
  ADD CONSTRAINT accounting_correction_failure_identity CHECK (
    (correction_duty_id IS NULL AND correction_attempt IS NULL)
    OR (operation='correction_failed' AND correction_duty_id IS NOT NULL AND correction_attempt IS NOT NULL AND correction_attempt>0));
CREATE UNIQUE INDEX accounting_correction_failed_attempt ON public.accounting_invoice_operations(correction_duty_id,correction_attempt)
WHERE correction_duty_id IS NOT NULL;
CREATE UNIQUE INDEX accounting_full_correction_command ON public.accounting_invoice_operations (full_correction_key)
WHERE full_correction_key IS NOT NULL;

-- A cancelled job and its late provider receipt establish the transition.
-- Legacy retries could overwrite the visible source on the correction duty.
CREATE FUNCTION public.invoicing_managed_late_issue(parent public.accounting_invoices)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.accounting_invoice_issue_outbox j
    JOIN public.accounting_invoice_operations op ON op.invoice_id=j.invoice_id
    WHERE j.invoice_id=parent.id AND j.status='cancelled' AND j.provider_kind=parent.provider_kind
      AND j.last_error->>'providerInvoiceId'=parent.provider_invoice_id
      AND parent.metadata @> '{"lateProviderIssueAfterReversal":true}'
      AND op.operation='provider_invoice_created_after_reversal' AND op.provider_kind=parent.provider_kind
      AND op.provider_ref=parent.provider_invoice_id AND op.payload->>'reversalReason'=parent.metadata->>'reversalReason')
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_late_issue(public.accounting_invoices) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.invoicing_managed_full_evidence(
  parent public.accounting_invoices, reason text, body jsonb, at_void boolean DEFAULT false
) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE evidence jsonb;
BEGIN
  IF jsonb_typeof(body) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  -- Keep the raw command for equality. Only a proven void predates the ID.
  IF at_void IS TRUE AND parent.provider_invoice_id IS NOT NULL THEN
    IF NOT public.invoicing_managed_late_issue(parent)
      OR (body ? 'providerInvoiceId' AND body->'providerInvoiceId' IS DISTINCT FROM 'null'::jsonb)
    THEN RETURN false; END IF;
    body := body-'providerInvoiceId';
  END IF;
  -- A provider receipt names the new credit. Request identities name the parent.
  IF (reason IS NOT NULL AND body ? 'providerInvoiceId' AND body->>'providerInvoiceId' IS DISTINCT FROM parent.provider_invoice_id)
    OR (reason IS NOT NULL AND body ? 'invoiceId' AND body->>'invoiceId' IS DISTINCT FROM parent.id::text)
    OR (body ? 'currency' AND body->>'currency' IS DISTINCT FROM parent.currency)
    OR (body ? 'partial' AND body->'partial' IS DISTINCT FROM 'false'::jsonb)
    OR EXISTS (SELECT 1 FROM jsonb_each(body) p WHERE
        (p.key IN ('correctionScope','refundMode','scope') AND p.value IS DISTINCT FROM '"full"'::jsonb)
        OR (p.key IN ('refundCents','amountCents','amountMinor','refundAmountCents') AND p.value IS DISTINCT FROM to_jsonb(parent.total_gross_cents)))
  THEN RETURN false; END IF;
  IF reason='order_refunded' AND (
      body ?| ARRAY['outboxEventId','eventType','sourceEvent']
      OR EXISTS (SELECT 1 FROM public.commerce_payment_intents pi WHERE pi.order_id=parent.order_id
        AND (pi.status IN ('refunded','partially_refunded') OR EXISTS (
          SELECT 1 FROM public.inbound_provider_events e WHERE e.payment_intent_id=pi.id AND e.event_type='payment.refunded'))))
  THEN
    -- The additive reader also sees ingested events before payment control
    -- has validated their attempt. Read both checks on the same snapshot.
    IF EXISTS (SELECT 1 FROM public.commerce_payment_intents pi
      JOIN public.inbound_provider_events e ON e.payment_intent_id=pi.id
      WHERE pi.order_id=parent.order_id AND e.event_type='payment.refunded'
        AND e.provider<>'stripe' AND e.amount_cents IS NOT NULL
        AND (e.processing_status IS DISTINCT FROM 'processed' OR e.signature_verified IS NOT TRUE))
    THEN RETURN false; END IF;
    evidence := public.commerce_order_provider_refund_evidence(parent.order_id);
    RETURN evidence->'refundCents' IS NOT DISTINCT FROM to_jsonb(parent.total_gross_cents)
       AND evidence->>'currency' IS NOT DISTINCT FROM parent.currency;
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_full_evidence(public.accounting_invoices,text,jsonb,boolean) FROM PUBLIC, anon, authenticated;

-- Only credit receipts carry a negative gross. Neither a caller-selected
-- reason nor a positive original issue receipt selects this check.
CREATE FUNCTION public.invoicing_managed_receipt_clear(parent public.accounting_invoices, body jsonb, credit text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE gross text := body->>'price_gross';
BEGIN
  IF jsonb_typeof(body) IS DISTINCT FROM 'object'
    OR (body ? 'kind' AND body->>'kind' IS DISTINCT FROM 'correction')
    OR EXISTS (SELECT 1 FROM jsonb_each(body) p WHERE p.key IN ('from_invoice_id','invoice_id')
      AND (jsonb_typeof(p.value) NOT IN ('string','number') OR body->>p.key IS DISTINCT FROM parent.provider_invoice_id))
    OR (body ? 'id' AND (jsonb_typeof(body->'id') NOT IN ('string','number')
      OR nullif(btrim(body->>'id'),'') IS NULL OR body->>'id'=parent.provider_invoice_id
      OR (credit IS NOT NULL AND body->>'id' IS DISTINCT FROM credit)))
  THEN RETURN false; END IF;
  IF NOT body ? 'price_gross' THEN RETURN true; END IF;
  -- Compare minor units as digits. Never round or cast untrusted text.
  RETURN jsonb_typeof(body->'price_gross') IN ('string','number')
    AND gross ~ '^-[0-9]+([.][0-9]{1,2}0*)?$'
    AND ltrim(substr(split_part(gross,'.',1),2)||rpad(split_part(gross,'.',2),2,'0'),'0')
      IS NOT DISTINCT FROM ltrim(parent.total_gross_cents::text,'0');
END;
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_receipt_clear(public.accounting_invoices,jsonb,text) FROM PUBLIC, anon, authenticated;

-- Both synchronization writers record the event and its operation together.
-- A surviving receipt without its exact source is not proof of absence.
CREATE FUNCTION public.invoicing_managed_sync_clear(parent public.accounting_invoices, fresh boolean, credit text DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=parent.id
      AND op.operation='provider_sync_event_recorded'
      AND op.payload->>'eventType' IN ('correction.requested','correction.issued','correction.accepted')
      AND NOT EXISTS (SELECT 1 FROM public.accounting_provider_sync_events e
        WHERE e.provider_kind=op.provider_kind AND e.provider_event_id=op.payload->>'providerEventId'
          AND e.invoice_id=parent.id AND e.event_type=op.payload->>'eventType' AND e.processing_status='processed'
          AND e.status_source=op.payload->>'statusSource' AND e.provider_invoice_id IS NOT DISTINCT FROM op.provider_ref
          AND e.ksef_status IS NOT DISTINCT FROM op.ksef_status
          AND (NOT op.payload ? 'providerUpoRefPresent'
            OR op.payload->'providerUpoRefPresent'=to_jsonb(e.provider_upo_ref IS NOT NULL))))
    AND NOT EXISTS (SELECT 1 FROM public.accounting_provider_sync_events e WHERE e.invoice_id=parent.id
      AND e.event_type IN ('correction.requested','correction.issued','correction.accepted')
      AND ((fresh AND e.event_type IN ('correction.issued','correction.accepted'))
        OR e.provider_kind IS DISTINCT FROM parent.provider_kind
        OR NOT public.invoicing_managed_full_evidence(parent,'sync',e.payload)
        OR NOT public.invoicing_managed_receipt_clear(parent,e.payload,coalesce(credit,parent.metadata->>'correctionProviderInvoiceId'))))
    AND (SELECT count(DISTINCT e.payload->>'id')<=1 FROM public.accounting_provider_sync_events e
      WHERE e.invoice_id=parent.id AND e.event_type IN ('correction.requested','correction.issued','correction.accepted'))
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_sync_clear(public.accounting_invoices,boolean,text) FROM PUBLIC, anon, authenticated;

-- Prior commands could overwrite the visible amount on the first duty.
-- Always inspect retained authorizations, even for a completed correction.
-- Historical operations are flat. Only new receipts own a command field.
CREATE FUNCTION public.invoicing_managed_full_history(parent public.accounting_invoices, duty jsonb, unsettled boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (NOT duty ? 'sellerRequestEvidence'
      OR public.invoicing_managed_full_evidence(parent,'history',duty->'sellerRequestEvidence'))
    -- A late duty contains the provider receipt, not the void authorization.
    AND (NOT (parent.metadata @> '{"lateProviderIssueAfterReversal":true}'
         OR EXISTS (SELECT 1 FROM public.accounting_invoice_issue_outbox j WHERE j.invoice_id=parent.id
           AND j.status='cancelled' AND j.last_error->>'code'='accounting_invoice_provider_created_after_reversal')
         OR duty->>'source' IS NOT DISTINCT FROM 'provider_issue_after_order_status_reversal'
         OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE invoice_id=parent.id
           AND operation='provider_invoice_created_after_reversal'))
      OR (public.invoicing_managed_late_issue(parent) AND EXISTS (
        SELECT 1 FROM public.accounting_invoice_operations WHERE invoice_id=parent.id AND operation='reversal_requested'
          -- The old writer returned on an already voided parent without logging
          -- aliases. A new keyed alias cannot replace the original command.
          AND provider_kind=parent.provider_kind AND (full_correction_key IS NULL
            OR full_correction_key=parent.metadata->>'reversalIdempotencyKey')
          AND payload->>'action'='voided' AND payload->>'reason'=parent.metadata->>'reversalReason')))
    AND NOT EXISTS (
      SELECT 1 FROM public.accounting_invoice_operations op
      WHERE op.invoice_id=parent.id
        AND op.operation IN ('reversal_requested','correction_requested_scaffold','correction_issued')
        AND (op.provider_kind IS DISTINCT FROM parent.provider_kind
          OR (op.operation='correction_issued' AND (
            nullif(btrim(op.provider_ref),'') IS NULL OR op.provider_ref=parent.provider_invoice_id
            OR op.provider_ref IS DISTINCT FROM parent.metadata->>'correctionProviderInvoiceId'
            OR NOT public.invoicing_managed_receipt_clear(parent,op.payload,op.provider_ref)))
          OR NOT public.invoicing_managed_full_evidence(parent,
            CASE WHEN op.operation='correction_issued' THEN NULL
              WHEN unsettled AND op.payload->>'reason'='order_refunded'
                AND (CASE WHEN op.full_correction_key IS NULL THEN op.payload ELSE op.payload->'command' END)
                  ?| ARRAY['outboxEventId','eventType','sourceEvent'] THEN 'order_refunded'
              ELSE 'history' END,
            CASE WHEN op.full_correction_key IS NULL THEN op.payload ELSE op.payload->'command' END,
            op.operation='reversal_requested' AND op.payload->>'action'='voided')
          OR (op.operation='reversal_requested' AND op.full_correction_key IS NULL AND (
            op.payload ?| ARRAY['sellerRequestEvidence','sellerRequestKey']
            OR (NOT duty ? 'sellerRequestEvidence' AND EXISTS (
              -- A direct scaffold kept only the reason. A same-reason merge
              -- may have erased its entire original scope.
              SELECT 1 FROM public.accounting_invoice_operations first_request
              WHERE first_request.invoice_id=parent.id AND first_request.full_correction_key IS NULL
                AND first_request.operation='correction_requested_scaffold'
                AND first_request.payload->>'reason'=op.payload->>'reason'))))))
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_full_history(public.accounting_invoices,jsonb,boolean) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.invoicing_managed_correction_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent public.accounting_invoices%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'accounting_invoice_issue_outbox' THEN
    -- A cancelled job can retain a real late receipt even if the invoice
    -- was restored to its earlier void state.
    IF EXISTS (SELECT 1 FROM public.accounting_invoices WHERE id=OLD.invoice_id AND status='voided') THEN
      RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='23505';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'accounting_invoice_operations' THEN
    IF OLD.full_correction_key IS NOT NULL OR OLD.correction_duty_id IS NOT NULL
       OR (TG_OP='UPDATE' AND (NEW.full_correction_key IS NOT NULL OR NEW.correction_duty_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'accounting_correction_evidence_immutable' USING ERRCODE='55000';
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'accounting_invoices' AND TG_OP='UPDATE' THEN
    IF OLD.status='voided' AND (NEW.status<>'voided' OR NEW.provider_invoice_id IS DISTINCT FROM OLD.provider_invoice_id)
       AND EXISTS (SELECT 1 FROM public.accounting_invoice_issue_outbox j WHERE j.invoice_id=OLD.id AND j.status='cancelled')
       AND NOT (NEW.status='correction_requested' AND NEW.provider_invoice_id IS NOT NULL
         AND NEW.metadata @> '{"lateProviderIssueAfterReversal":true}'
         AND EXISTS (SELECT 1 FROM public.accounting_invoice_issue_outbox j WHERE j.invoice_id=OLD.id AND j.status='cancelled'
           AND j.last_error->>'providerInvoiceId'=NEW.provider_invoice_id))
    THEN RAISE EXCEPTION 'accounting_retry_after_late_issue_receipt' USING ERRCODE='40001'; END IF;
    -- The existing late writer inserts the duty in this same transaction.
    IF OLD.status='voided' AND NEW.status='correction_requested'
       AND NEW.metadata @> '{"lateProviderIssueAfterReversal":true}' THEN
      IF EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE invoice_id=NEW.id
        AND operation='provider_invoice_created_after_reversal') THEN
        RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='23505';
      END IF;
      NEW.metadata := NEW.metadata || '{"managedDutyPending":true}'::jsonb;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'accounting_invoices' THEN
    IF NEW.correction_of_invoice_id IS NULL THEN RETURN NEW; END IF;
    SELECT * INTO parent FROM public.accounting_invoices WHERE id=NEW.correction_of_invoice_id FOR UPDATE;
    IF parent.status='voided' OR current_setting('transaction_isolation') IN ('repeatable read','serializable') OR EXISTS (
      SELECT 1 FROM public.accounting_invoice_correction_outbox WHERE invoice_id=NEW.correction_of_invoice_id
    ) THEN RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='23505'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (NEW.id,NEW.invoice_id,NEW.provider_kind,NEW.correction_reason) IS DISTINCT FROM
       (OLD.id,OLD.invoice_id,OLD.provider_kind,OLD.correction_reason)
       OR (NEW.payload IS DISTINCT FROM OLD.payload AND NOT (
         OLD.attempt_count=0 AND NEW.attempt_count=1 AND NEW.status='processing'
         AND NOT OLD.payload ? 'providerCreateIdentity'
         AND NEW.payload = OLD.payload || jsonb_build_object('providerCreateIdentity','accounting-correction:'||OLD.id::text)))
       OR NEW.attempt_count < OLD.attempt_count
       OR (OLD.status IN ('cancelled','succeeded') AND NEW IS DISTINCT FROM OLD) THEN
      RAISE EXCEPTION 'accounting_correction_identity_immutable' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO parent FROM public.accounting_invoices WHERE id=NEW.invoice_id FOR UPDATE;
  IF NOT FOUND OR current_setting('transaction_isolation') IN ('repeatable read','serializable')
    OR parent.correction_of_invoice_id IS NOT NULL OR parent.provider_kind IS DISTINCT FROM NEW.provider_kind
    OR parent.status <> 'correction_requested' OR nullif(btrim(parent.provider_invoice_id),'') IS NULL
    OR NOT public.invoicing_managed_sync_clear(parent,true)
    -- Never reconstruct missing work, even under the same UUID with a reset lease.
    OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE correction_duty_id=NEW.id)
    OR EXISTS (SELECT 1 FROM public.invoicing_managed_seller_revisions s WHERE s.obligation_kind='correction'
      AND (s.invoice_id=NEW.invoice_id OR s.obligation_id=NEW.id))
    OR EXISTS (SELECT 1 FROM public.accounting_invoice_delivery_outbox d WHERE d.invoice_id=NEW.invoice_id
      AND d.metadata->>'source'='correction_issued')
    OR (NOT parent.metadata @> '{"managedDutyPending":true}' AND parent.metadata ?| ARRAY['correctionReason','reversalIdempotencyKey'])
    OR parent.metadata ?| ARRAY['managedCorrectionClaimId','correctionOutboxId','correctionProviderInvoiceId']
    OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=NEW.invoice_id AND (
      (op.full_correction_key IS NOT NULL AND op.payload->>'outboxId' IS NOT NULL)
      OR op.operation IN ('correction_requested_scaffold','correction_failed','correction_issued')
      OR (op.operation='reversal_requested' AND op.payload->>'action'='correction_requested')
      OR (op.operation='provider_invoice_created_after_reversal' AND NOT parent.metadata @> '{"managedDutyPending":true}')))
    -- A late provider write is a fact even if payment evidence changed
    -- after void. Persist the duty now, check eligibility again at claim.
    OR NOT public.invoicing_managed_full_evidence(parent,'history',NEW.payload)
    OR ((NOT public.invoicing_managed_full_history(parent,NEW.payload,true)
         OR NOT public.invoicing_managed_full_evidence(parent,NEW.correction_reason,NEW.payload))
      AND NOT (public.invoicing_managed_late_issue(parent)
        AND NEW.correction_reason IS NOT DISTINCT FROM parent.metadata->>'reversalReason'
        AND NEW.payload->>'source' IS NOT DISTINCT FROM 'provider_issue_after_order_status_reversal'
        AND NEW.payload->>'providerInvoiceId' IS NOT DISTINCT FROM parent.provider_invoice_id))
    OR EXISTS (SELECT 1 FROM public.accounting_invoice_correction_outbox WHERE invoice_id=NEW.invoice_id)
    OR EXISTS (SELECT 1 FROM public.accounting_invoices WHERE correction_of_invoice_id=NEW.invoice_id)
  THEN RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='23505'; END IF;
  IF parent.metadata @> '{"managedDutyPending":true}' THEN
    UPDATE public.accounting_invoices SET metadata=metadata-'managedDutyPending' WHERE id=NEW.invoice_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_correction_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER accounting_correction_identity BEFORE INSERT OR UPDATE ON public.accounting_invoice_correction_outbox
FOR EACH ROW EXECUTE FUNCTION public.invoicing_managed_correction_guard();
CREATE TRIGGER accounting_late_receipt BEFORE UPDATE OF last_error ON public.accounting_invoice_issue_outbox
FOR EACH ROW WHEN (OLD.status='cancelled' AND OLD.last_error->>'code'='accounting_invoice_provider_created_after_reversal'
  AND NEW.last_error->>'code'='accounting_invoice_provider_created_after_reversal')
EXECUTE FUNCTION public.invoicing_managed_correction_guard();
CREATE TRIGGER accounting_correction_sync BEFORE UPDATE OF status, provider_invoice_id ON public.accounting_invoices
FOR EACH ROW WHEN (OLD.correction_of_invoice_id IS NULL AND OLD.status='voided')
EXECUTE FUNCTION public.invoicing_managed_correction_guard();
CREATE TRIGGER accounting_correction_child BEFORE INSERT ON public.accounting_invoices
FOR EACH ROW EXECUTE FUNCTION public.invoicing_managed_correction_guard();
CREATE TRIGGER accounting_correction_command BEFORE UPDATE OR DELETE ON public.accounting_invoice_operations
FOR EACH ROW EXECUTE FUNCTION public.invoicing_managed_correction_guard();

-- A recorded failure consumes its lease. Legacy receipts have no generation,
-- so count only physically possible failures before the first tagged one.
-- The caller's raw error is evidence, never authority over a generation.
CREATE FUNCTION public.invoicing_managed_failures_clear(duty public.accounting_invoice_correction_outbox)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH failures AS (
    SELECT op.*, (op.payload->>'kind' IN ('blocked','unsupported') OR op.payload->>'retryable'='false') IS TRUE parked
    FROM public.accounting_invoice_operations op WHERE op.operation='correction_failed'
      AND (op.invoice_id=duty.invoice_id OR op.correction_duty_id=duty.id)
  )
  SELECT count(*) <= CASE duty.status WHEN 'pending' THEN 0 WHEN 'failed' THEN duty.attempt_count
            ELSE greatest(0,duty.attempt_count-1) END
    AND count(*) FILTER (WHERE correction_attempt IS NULL) < coalesce(min(correction_attempt)::bigint, duty.attempt_count::bigint+1)
    AND count(*) FILTER (WHERE parked) <= 1
    AND NOT EXISTS (SELECT 1 FROM failures f WHERE f.invoice_id<>duty.invoice_id OR f.provider_kind IS DISTINCT FROM duty.provider_kind
      OR (f.correction_duty_id IS NOT NULL AND (f.correction_duty_id<>duty.id OR f.correction_attempt>duty.attempt_count
        OR (f.correction_attempt=duty.attempt_count AND duty.status<>'failed')))
      OR (f.parked AND (duty.status<>'failed' OR duty.next_attempt_at IS DISTINCT FROM 'infinity'::timestamptz
        OR f.payload IS DISTINCT FROM duty.last_error OR (f.correction_attempt IS NULL AND EXISTS (
          SELECT 1 FROM failures WHERE correction_attempt IS NOT NULL)))))
    AND (duty.status<>'failed' OR (duty.next_attempt_at IS NOT NULL AND
      bool_or(payload=duty.last_error AND parked=(duty.next_attempt_at='infinity'::timestamptz)
        AND correction_attempt=duty.attempt_count) IS TRUE
      OR (count(correction_attempt)=0 AND bool_or(payload=duty.last_error
        AND parked=(duty.next_attempt_at='infinity'::timestamptz)) IS TRUE)))
  FROM failures
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_failures_clear(public.accounting_invoice_correction_outbox) FROM PUBLIC, anon, authenticated;

-- Call under the base invoice lock. A new snapshot is necessary even when
-- candidate selection saw only one obligation. Never choose a historical winner.
CREATE FUNCTION public.invoicing_managed_correction_clear(p_invoice uuid,p_id uuid,p_provider text,p_claim boolean DEFAULT false,credit text DEFAULT NULL)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT current_setting('transaction_isolation') NOT IN ('repeatable read','serializable')
    AND EXISTS (SELECT 1 FROM public.accounting_invoices i WHERE i.id=p_invoice AND i.correction_of_invoice_id IS NULL
      AND i.provider_kind=p_provider AND nullif(btrim(i.provider_invoice_id),'') IS NOT NULL
      AND (NOT p_claim OR (i.status='correction_requested' AND NOT i.metadata ? 'correctionProviderInvoiceId'
        AND NOT EXISTS (SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=i.id AND op.operation='correction_issued')))
      AND public.invoicing_managed_sync_clear(i,p_claim OR p_id IS NULL,credit)
      -- Manual review can precede a first authorization. It creates no job.
      AND (p_id IS NOT NULL OR (NOT i.metadata ? 'reversalIdempotencyKey' AND (
        NOT i.metadata ? 'correctionReason' OR EXISTS (
          SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=i.id
            AND op.operation='correction_requested' AND op.payload->>'reason'=i.metadata->>'correctionReason'))))
      AND NOT EXISTS (SELECT 1 FROM public.invoicing_managed_seller_revisions s
        WHERE s.obligation_kind='correction' AND (s.invoice_id=i.id OR s.obligation_id=p_id)
          AND (s.invoice_id<>i.id OR s.obligation_id IS DISTINCT FROM p_id
            OR (s.capture_generation IS NOT NULL AND (
              s.capture_generation<>1 OR jsonb_typeof(s.seller_facts) IS DISTINCT FROM 'object'
              OR nullif(btrim(s.revision_ref),'') IS NULL OR NOT EXISTS (
                SELECT 1 FROM public.accounting_invoice_correction_outbox c WHERE c.id=p_id
                  AND c.attempt_count>=s.capture_generation AND c.payload->>'providerCreateIdentity'='accounting-correction:'||c.id::text)))))
      AND (i.metadata->>'correctionOutboxId' IS NULL OR i.metadata->>'correctionOutboxId'=p_id::text)
      AND (NOT i.metadata ? 'managedCorrectionClaimId' OR i.metadata->>'managedCorrectionClaimId'=p_id::text)
      AND NOT EXISTS (SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=i.id
        AND op.full_correction_key IS NOT NULL AND (
          (op.payload->>'outboxId' IS NOT NULL AND op.payload->>'outboxId' IS DISTINCT FROM p_id::text)
          OR (op.payload->>'sellerObligationId' IS NOT NULL AND op.payload->>'sellerObligationId' IS DISTINCT FROM p_id::text)))
      AND NOT EXISTS (SELECT 1 FROM public.accounting_invoices WHERE correction_of_invoice_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM public.accounting_invoice_correction_outbox o WHERE o.invoice_id=i.id
        AND (o.id IS DISTINCT FROM p_id OR o.provider_kind IS DISTINCT FROM p_provider
          OR (o.attempt_count=0 AND (i.metadata ? 'managedCorrectionClaimId' OR o.payload ? 'providerCreateIdentity'))
          OR NOT public.invoicing_managed_failures_clear(o)
          OR ((o.payload ?| ARRAY['sellerRequestKey','sellerRequestEvidence'] OR EXISTS (
              SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=i.id AND op.full_correction_key IS NOT NULL
                AND op.payload->>'sellerObligationId' IS NOT NULL))
            AND NOT EXISTS (SELECT 1 FROM public.invoicing_managed_seller_revisions s
              WHERE s.obligation_kind='correction' AND s.invoice_id=i.id AND s.obligation_id=o.id))
          OR (i.metadata ? 'correctionReason' AND i.metadata->>'correctionReason' IS DISTINCT FROM o.correction_reason)
          OR (i.metadata @> '{"lateProviderIssueAfterReversal":true}' AND i.metadata->>'reversalReason' IS DISTINCT FROM o.correction_reason)
          -- Before this forward a different physical reason meant a different UUID.
          OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations op WHERE op.invoice_id=i.id AND op.full_correction_key IS NULL
            AND (op.operation='correction_requested_scaffold'
              OR (op.operation='reversal_requested' AND op.payload->>'action'='correction_requested'))
            AND op.payload->>'reason' IS DISTINCT FROM o.correction_reason)
          OR (o.payload ? 'providerCreateIdentity' AND o.payload->>'providerCreateIdentity' IS DISTINCT FROM 'accounting-correction:'||o.id::text)
          OR NOT public.invoicing_managed_full_history(i,o.payload,o.status<>'succeeded')
          OR NOT public.invoicing_managed_full_evidence(i,
            CASE WHEN o.status='succeeded' THEN 'history' ELSE o.correction_reason END,o.payload)))
      AND NOT EXISTS (SELECT 1 FROM public.accounting_invoice_delivery_outbox d WHERE d.invoice_id=i.id
        AND d.delivery_kind='provider_email' AND CASE WHEN d.metadata->>'source'='correction_issued' THEN
          d.provider_kind IS DISTINCT FROM i.provider_kind
          OR d.metadata->>'providerInvoiceId' IS DISTINCT FROM i.metadata->>'correctionProviderInvoiceId'
          OR NOT EXISTS (SELECT 1 FROM public.accounting_invoice_correction_outbox c WHERE c.id=p_id AND c.status='succeeded')
        ELSE d.status IN ('processing','uncertain') END))
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_correction_clear(uuid,uuid,text,boolean,text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.invoicing_managed_full_correction(
  p_key text, p_order uuid, p_invoice uuid, p_provider text, p_reason text, p_body jsonb, p_seller boolean
) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent public.accounting_invoices%ROWTYPE;
  duty public.accounting_invoice_correction_outbox%ROWTYPE;
  receipt public.accounting_invoice_operations%ROWTYPE;
  reversal boolean := p_order IS NOT NULL;
  replay boolean;
  known_command boolean := false;
  at_void boolean := false;
  action text;
  body jsonb := coalesce(p_body,'{}'::jsonb);
  with_identity boolean := body ? 'providerCreateIdentity';
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION 'accounting_correction_requires_read_committed' USING ERRCODE='25000';
  END IF;
  IF nullif(btrim(p_provider),'') IS NULL OR nullif(btrim(p_key),'') IS NULL
     OR p_reason IS NULL OR length(btrim(p_reason))<3 OR jsonb_typeof(body)<>'object'
     OR (reversal AND (length(btrim(p_key))<8 OR p_reason NOT IN ('order_refunded','order_canceled')))
     OR (with_identity AND (NOT p_seller OR reversal))
     OR body ?| ARRAY['sellerRequestKey','sellerRequestEvidence']
  THEN RAISE EXCEPTION 'accounting_reversal_invalid_input' USING ERRCODE='22023'; END IF;
  SELECT * INTO parent FROM public.accounting_invoices
    WHERE correction_of_invoice_id IS NULL AND (CASE WHEN reversal THEN order_id=p_order ELSE id=p_invoice END)
    FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.accounting_invoice_operations
        WHERE full_correction_key=p_key AND invoice_id IS DISTINCT FROM parent.id)
    OR EXISTS (SELECT 1 FROM public.accounting_invoices
        WHERE metadata ? 'reversalIdempotencyKey' AND metadata->>'reversalIdempotencyKey'=p_key AND id IS DISTINCT FROM parent.id)
    OR EXISTS (SELECT 1 FROM public.accounting_invoice_correction_outbox
        WHERE payload ? 'sellerRequestKey' AND payload->>'sellerRequestKey'=p_key
          AND (invoice_id IS DISTINCT FROM parent.id OR reversal OR correction_reason IS DISTINCT FROM p_reason))
  THEN RAISE EXCEPTION 'invoicing_managed_replay_conflict' USING ERRCODE='23505'; END IF;
  IF parent.id IS NULL THEN
    IF reversal THEN RETURN jsonb_build_object('invoice',NULL,'action','no_invoice','replayed',true); END IF;
    RAISE EXCEPTION 'accounting_invoice_not_found' USING ERRCODE='22023';
  END IF;
  IF parent.provider_kind IS DISTINCT FROM p_provider
    OR (body ? 'invoiceId' AND body->>'invoiceId' IS DISTINCT FROM parent.id::text)
  THEN RAISE EXCEPTION 'invoicing_managed_parent_conflict' USING ERRCODE='23505'; END IF;
  SELECT * INTO duty FROM public.accounting_invoice_correction_outbox WHERE invoice_id=parent.id FOR UPDATE;
  replay := FOUND;
  -- Duty reuse alone does not establish command identity. Match predecessor
  -- evidence before deciding whether a settled retry needs live payment facts.
  IF with_identity THEN
    IF NOT replay OR duty.attempt_count<1
      OR body->>'providerCreateIdentity' IS DISTINCT FROM 'accounting-correction:'||duty.id::text
      OR body->'providerCreateIdentity' IS DISTINCT FROM duty.payload->'providerCreateIdentity'
    THEN RAISE EXCEPTION 'accounting_reversal_invalid_input' USING ERRCODE='22023'; END IF;
    body := body-'providerCreateIdentity';
  END IF;
  SELECT * INTO receipt FROM public.accounting_invoice_operations WHERE full_correction_key=p_key;
  IF FOUND THEN
    IF receipt.invoice_id IS DISTINCT FROM parent.id OR receipt.provider_kind IS DISTINCT FROM p_provider
      OR receipt.payload->>'reason' IS DISTINCT FROM p_reason OR receipt.payload->'command' IS DISTINCT FROM body
      OR receipt.operation <> (CASE WHEN reversal THEN 'reversal_requested' ELSE 'correction_requested_scaffold' END)
    THEN RAISE EXCEPTION 'invoicing_managed_replay_conflict' USING ERRCODE='23505'; END IF;
    known_command := true;
    at_void := reversal AND receipt.payload->>'action'='voided';
  ELSIF parent.metadata->>'reversalIdempotencyKey'=p_key THEN
    -- A predecessor retry could span a void and a late issue. Compare
    -- command bytes per operation, including any supplied reserved fields.
    SELECT count(*)>0 AND bool_and((
          provider_kind=p_provider
          AND payload=body||jsonb_build_object('reason',p_reason,'action',payload->>'action')
          AND (NOT body ? 'reason' OR body->'reason'=to_jsonb(p_reason))
          AND (NOT body ? 'action' OR body->'action'=payload->'action')
          AND CASE payload->>'action'
            WHEN 'voided' THEN parent.metadata->>'reversalReason'=p_reason
            WHEN 'correction_requested' THEN parent.metadata->>'correctionReason'=p_reason
              AND (NOT parent.metadata ? 'reversalReason' OR public.invoicing_managed_late_issue(parent))
            ELSE false END) IS TRUE),
        bool_and(payload->>'action'='voided')
      INTO known_command,at_void FROM public.accounting_invoice_operations
      WHERE invoice_id=parent.id AND operation='reversal_requested' AND full_correction_key IS NULL;
    IF NOT reversal OR NOT known_command
    THEN RAISE EXCEPTION 'invoicing_managed_replay_conflict' USING ERRCODE='23505'; END IF;
  ELSIF NOT reversal AND duty.correction_reason=p_reason THEN
    -- A legacy scaffold operation retained only the reason. Match the
    -- seller snapshot, or the intact direct payload where no key existed.
    SELECT EXISTS (SELECT 1 FROM public.accounting_invoice_operations
      WHERE invoice_id=parent.id AND operation='correction_requested_scaffold' AND full_correction_key IS NULL
        AND provider_kind=p_provider AND payload=jsonb_build_object('reason',p_reason)) INTO known_command;
    IF duty.payload ? 'sellerRequestKey' THEN
      IF NOT p_seller OR NOT known_command OR duty.payload->>'sellerRequestKey' IS DISTINCT FROM p_key
        OR duty.payload->'sellerRequestEvidence' IS DISTINCT FROM body
      THEN RAISE EXCEPTION 'invoicing_managed_replay_conflict' USING ERRCODE='23505'; END IF;
    ELSIF known_command OR (NOT p_seller AND duty.payload->>'source' IS DISTINCT FROM 'order_status_reversal') THEN
      IF (duty.payload-'providerCreateIdentity') IS DISTINCT FROM body
        AND NOT (p_seller AND (duty.payload-'providerCreateIdentity') IS NOT DISTINCT FROM body-'reason')
      THEN RAISE EXCEPTION 'invoicing_managed_replay_conflict' USING ERRCODE='23505'; END IF;
    END IF;
  END IF;
  IF with_identity AND NOT known_command THEN
    RAISE EXCEPTION 'accounting_reversal_invalid_input' USING ERRCODE='22023'; END IF;
  -- After late issue the old writer could merge a null parent ID into
  -- the duty and replace the original key. Equal bodies cannot prove replay.
  IF body ? 'providerInvoiceId' AND body->>'providerInvoiceId' IS DISTINCT FROM parent.provider_invoice_id
    AND NOT (at_void IS TRUE AND body->'providerInvoiceId'='null'::jsonb AND public.invoicing_managed_late_issue(parent))
  THEN RAISE EXCEPTION 'invoicing_managed_parent_conflict' USING ERRCODE='23505',
    HINT='Stop automatic retries. Ask finance to reconcile the original invoice, command history and provider receipts.'; END IF;
  IF EXISTS (SELECT 1 FROM public.accounting_invoices WHERE correction_of_invoice_id=parent.id)
    OR NOT public.invoicing_managed_full_evidence(parent,
        CASE WHEN known_command AND duty.status='succeeded' THEN 'history' ELSE p_reason END,body,at_void)
  THEN RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='22023'; END IF;
  IF parent.provider_invoice_id IS NULL THEN
    IF NOT reversal OR replay OR parent.status='corrected' THEN
      RAISE EXCEPTION 'accounting_correction_requires_issued_invoice' USING ERRCODE='22023';
    END IF;
    action := 'voided';
    replay := parent.status='voided';
    IF NOT replay THEN
      UPDATE public.accounting_invoice_issue_outbox SET status='cancelled',processed_at=now(),next_attempt_at=NULL
        WHERE invoice_id=parent.id AND status IN ('pending','failed','processing');
      UPDATE public.accounting_invoice_delivery_outbox SET status='cancelled',processed_at=now(),next_attempt_at=NULL
        WHERE invoice_id=parent.id AND status IN ('pending','failed','processing');
      UPDATE public.accounting_invoices SET status='voided',email_status='not_required',
        metadata=metadata||jsonb_build_object('reversalReason',p_reason,'reversalIdempotencyKey',p_key),updated_at=now()
        WHERE id=parent.id RETURNING * INTO parent;
    END IF;
  ELSE
    IF NOT public.invoicing_managed_correction_clear(parent.id,duty.id,p_provider)
       OR parent.status='rejected'
       OR (NOT replay AND parent.status NOT IN ('issued','accepted','correction_requested'))
       OR (NOT replay AND (parent.metadata ? 'correctionProviderInvoiceId'
         OR parent.metadata @> '{"lateProviderIssueAfterReversal":true}'
         OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE invoice_id=parent.id AND operation='correction_issued')))
    THEN RAISE EXCEPTION 'accounting_correction_requires_finance_review' USING ERRCODE='23505'; END IF;
    IF NOT replay THEN
      UPDATE public.accounting_invoices SET status='correction_requested',correction_status='requested',
        metadata=metadata||jsonb_build_object('correctionReason',p_reason,'managedDutyPending',true)
          || CASE WHEN reversal THEN jsonb_build_object('reversalIdempotencyKey',p_key) ELSE '{}'::jsonb END,updated_at=now()
        WHERE id=parent.id RETURNING * INTO parent;
      INSERT INTO public.accounting_invoice_correction_outbox(invoice_id,provider_kind,correction_reason,payload)
        VALUES(parent.id,p_provider,p_reason,body || CASE WHEN reversal THEN jsonb_build_object('source','order_status_reversal')
          WHEN p_seller THEN jsonb_build_object('sellerRequestKey',p_key,'sellerRequestEvidence',body) ELSE '{}'::jsonb END)
        RETURNING * INTO duty;
      IF p_seller THEN
        INSERT INTO public.invoicing_managed_seller_revisions(obligation_kind,obligation_id,invoice_id,eligibility_version)
        VALUES('correction',duty.id,parent.id,'invoicing.seller.v1');
      END IF;
    END IF;
    action := CASE WHEN parent.status='corrected' THEN 'corrected' ELSE 'correction_requested' END;
  END IF;
  IF NOT known_command THEN
    INSERT INTO public.accounting_invoice_operations(full_correction_key,invoice_id,operation,provider_kind,payload)
    VALUES(p_key,parent.id,CASE WHEN reversal THEN 'reversal_requested' ELSE 'correction_requested_scaffold' END,p_provider,
      body||jsonb_build_object('reason',p_reason,'action',action,'command',body,'outboxId',duty.id,
        'sellerObligationId',CASE WHEN p_seller AND NOT replay THEN duty.id END));
  END IF;
  IF reversal THEN
    RETURN jsonb_build_object('invoice',jsonb_build_object('id',parent.id,'status',parent.status,
      'providerInvoiceId',parent.provider_invoice_id),'action',action,'replayed',replay);
  END IF;
  RETURN jsonb_build_object('correctionOutbox',jsonb_build_object('id',duty.id,'invoiceId',parent.id,'status',duty.status))
    || CASE WHEN replay THEN jsonb_build_object('replayed',true) ELSE '{}'::jsonb END;
END;
$$;
REVOKE ALL ON FUNCTION public.invoicing_managed_full_correction(text,uuid,uuid,text,text,jsonb,boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.accounting_invoice_request_reversal_from_order_status(
  p_idempotency_key text,p_order_id uuid,p_reason text,p_payload jsonb DEFAULT '{}'::jsonb,p_provider_kind text DEFAULT 'fakturownia'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_order_id IS NULL THEN RAISE EXCEPTION 'accounting_reversal_invalid_input' USING ERRCODE='22023'; END IF;
  RETURN public.invoicing_managed_full_correction(p_idempotency_key,p_order_id,NULL,p_provider_kind,p_reason,p_payload,false);
END;
$$;

CREATE OR REPLACE FUNCTION public.accounting_invoice_request_correction_scaffold(
  p_invoice_id uuid,p_reason text,p_payload jsonb DEFAULT '{}'::jsonb,p_provider_kind text DEFAULT 'fakturownia'
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT public.invoicing_managed_full_correction('scaffold:'||p_invoice_id::text||':'||p_reason,
    NULL,p_invoice_id,p_provider_kind,p_reason,p_payload,false)
$$;

CREATE OR REPLACE FUNCTION public.invoicing_managed_request_with_seller_policy(p_key text,p_source_kind text,p_source_id uuid,p_provider text,p_evidence jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_invoice uuid; v_old_invoice uuid; v_obligation uuid; v_result jsonb; v_existing boolean; v_parent public.accounting_invoices%ROWTYPE; v_timeout text:=current_setting('lock_timeout');
BEGIN
  IF nullif(btrim(p_key),'') IS NULL OR nullif(btrim(p_provider),'') IS NULL OR jsonb_typeof(p_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invoicing_managed_request_invalid' USING ERRCODE='22023'; END IF;
  IF p_source_kind='order_status_reversal' THEN
    IF p_source_id IS NULL THEN RAISE EXCEPTION 'accounting_reversal_invalid_input' USING ERRCODE='22023'; END IF;
    RETURN public.invoicing_managed_full_correction(p_key,p_source_id,NULL,p_provider,p_evidence->>'reason',p_evidence->'payload',true);
  END IF;
  IF p_source_kind='correction' THEN
    SELECT * INTO v_parent FROM public.accounting_invoices WHERE id=p_source_id AND correction_of_invoice_id IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invoicing_managed_parent_missing' USING ERRCODE='22023'; END IF;
    IF p_evidence->>'reason' IN ('order_canceled','order_refunded') AND (v_parent.provider_invoice_id IS NULL
      OR v_parent.metadata->>'reversalIdempotencyKey'=p_key
      OR EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE full_correction_key=p_key
        AND invoice_id=v_parent.id AND operation='reversal_requested')) THEN
      RETURN public.invoicing_managed_full_correction(p_key,v_parent.order_id,NULL,p_provider,p_evidence->>'reason',p_evidence,true);
    END IF;
    RETURN public.invoicing_managed_full_correction(p_key,NULL,p_source_id,p_provider,p_evidence->>'reason',p_evidence,true);
  ELSE
    PERFORM set_config('lock_timeout','100ms',true);
    IF p_source_kind='paid' THEN v_order:=p_source_id;
    ELSIF p_source_kind='handoff' THEN SELECT order_id INTO v_order FROM public.commerce_fulfillment_orders WHERE id=p_source_id FOR UPDATE;
    ELSE RAISE EXCEPTION 'invoicing_managed_source_unsupported' USING ERRCODE='22023'; END IF;
    PERFORM 1 FROM public.commerce_orders WHERE id=v_order FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invoicing_managed_order_missing' USING ERRCODE='22023'; END IF;
    SELECT id INTO v_old_invoice FROM public.accounting_invoices WHERE order_id=v_order ORDER BY created_at,id LIMIT 1;
    v_existing:=FOUND;
    IF p_source_kind='paid' THEN v_result:=public.accounting_invoice_issue_request_from_paid_order(p_key,p_source_id,p_provider);
    ELSE v_result:=public.accounting_invoice_issue_request_from_handoff(p_key,p_source_id,p_provider); END IF;
    v_invoice:=(v_result->'invoice'->>'id')::uuid;
    SELECT id INTO v_obligation FROM public.accounting_invoice_issue_outbox WHERE invoice_id=v_invoice AND provider_kind=p_provider;
  END IF;
  IF NOT v_existing AND v_obligation IS NOT NULL THEN
    INSERT INTO public.invoicing_managed_seller_revisions(obligation_kind,obligation_id,invoice_id,eligibility_version)
    VALUES('issue',v_obligation,v_invoice,'invoicing.seller.v1') ON CONFLICT DO NOTHING;
  END IF;
  PERFORM set_config('lock_timeout',v_timeout,true);
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.accounting_invoice_correction_outbox_claim(
  p_limit integer,
  p_lease_seconds integer,
  p_contract_version text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_rows jsonb;
BEGIN
  IF p_contract_version IS DISTINCT FROM 'accounting.correction.v2' THEN
    RAISE EXCEPTION 'accounting_invoice_correction_claim_contract_required' USING ERRCODE = '22023';
  END IF;
  WITH candidates AS (
    SELECT outbox.id
      FROM public.accounting_invoice_correction_outbox outbox
      JOIN public.accounting_invoices invoice ON invoice.id = outbox.invoice_id
     WHERE invoice.status = 'correction_requested'
       AND public.invoicing_managed_correction_clear(invoice.id,outbox.id,outbox.provider_kind,true)
       AND invoice.provider_invoice_id IS NOT NULL
       AND (outbox.attempt_count = 0
         OR outbox.payload->>'providerCreateIdentity' = 'accounting-correction:' || outbox.id::text)
       AND (
         outbox.status = 'pending'
         OR (outbox.status = 'failed' AND coalesce(outbox.next_attempt_at, outbox.created_at) <= now())
         OR (outbox.status = 'processing' AND outbox.next_attempt_at <= now())
       )
     ORDER BY outbox.created_at
     LIMIT greatest(least(coalesce(p_limit, 10), 50), 1)
     FOR UPDATE OF invoice, outbox SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.accounting_invoice_correction_outbox outbox
       SET status = 'processing',
           attempt_count = outbox.attempt_count + 1,
           next_attempt_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 300), 60)),
           last_error = '{}'::jsonb,
           payload = CASE WHEN outbox.attempt_count = 0 THEN outbox.payload || jsonb_build_object(
             'providerCreateIdentity', 'accounting-correction:' || outbox.id::text
           ) ELSE outbox.payload END
      FROM candidates
     WHERE outbox.id = candidates.id
       AND public.invoicing_managed_correction_clear(outbox.invoice_id,outbox.id,outbox.provider_kind,true)
     RETURNING outbox.*
  ), remember_claim AS (
    -- Unlike the optional settlement receipt this survives a lost acknowledgement,
    -- including a late issue whose original void legitimately had no duty ID.
    UPDATE public.accounting_invoices i
       SET metadata=i.metadata||jsonb_build_object('managedCorrectionClaimId',c.id)
      FROM claimed c WHERE i.id=c.invoice_id AND NOT i.metadata ? 'managedCorrectionClaimId'
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'outboxId', claimed.id,
    'attemptCount', claimed.attempt_count,
    'providerKind', claimed.provider_kind,
    'invoiceId', invoice.id,
    'providerInvoiceId', invoice.provider_invoice_id,
    'correctionReason', claimed.correction_reason,
    'payload', claimed.payload,
    'invoice', jsonb_build_object(
      'id', invoice.id,
      'orderRef', invoice.order_ref,
      'invoiceRef', invoice.invoice_ref,
      'documentKind', invoice.document_kind,
      'ksefRequired', invoice.ksef_required,
      'currency', invoice.currency,
      'buyerSnapshot', invoice.buyer_snapshot,
      'linesSnapshot', invoice.lines_snapshot,
      'totalGrossCents', invoice.total_gross_cents,
      'providerInvoiceId', invoice.provider_invoice_id,
      'providerInvoiceNumber', invoice.provider_invoice_number
    )
  )), '[]'::jsonb)
    INTO v_rows
    FROM claimed
    JOIN public.accounting_invoices invoice ON invoice.id = claimed.invoice_id;
  RETURN v_rows;
END;
$$;

CREATE OR REPLACE FUNCTION public.accounting_invoice_correction_outbox_succeed(
  p_outbox_id uuid,
  p_provider_invoice_id text,
  p_provider_invoice_number text,
  p_provider_raw jsonb,
  p_claim_attempt_count integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_invoice_id uuid;
  v_outbox public.accounting_invoice_correction_outbox%ROWTYPE;
  v_invoice public.accounting_invoices%ROWTYPE;
  v_code text;
BEGIN
  SELECT invoice_id INTO v_invoice_id FROM public.accounting_invoice_correction_outbox WHERE id = p_outbox_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'accounting_correction_outbox_not_found' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_invoice FROM public.accounting_invoices WHERE id = v_invoice_id FOR UPDATE;
  SELECT * INTO v_outbox FROM public.accounting_invoice_correction_outbox WHERE id = p_outbox_id FOR UPDATE;

  IF p_claim_attempt_count IS NULL THEN
    v_code := 'accounting_invoice_correction_claim_fence_required';
  ELSIF v_outbox.attempt_count IS DISTINCT FROM p_claim_attempt_count THEN
    v_code := 'accounting_invoice_correction_claim_generation_mismatch';
  ELSIF v_outbox.payload->>'providerCreateIdentity' IS DISTINCT FROM 'accounting-correction:' || v_outbox.id::text THEN
    v_code := 'accounting_invoice_correction_claim_identity_missing';
  ELSIF nullif(btrim(p_provider_invoice_id), '') IS NULL OR p_provider_invoice_id = v_invoice.provider_invoice_id THEN
    v_code := 'accounting_invoice_correction_claim_provider_identity_invalid';
  ELSIF NOT public.invoicing_managed_full_evidence(v_invoice,NULL,coalesce(p_provider_raw,'{}'::jsonb))
     OR NOT public.invoicing_managed_receipt_clear(v_invoice,coalesce(p_provider_raw,'{}'::jsonb),p_provider_invoice_id)
     OR NOT public.invoicing_managed_correction_clear(v_invoice.id,v_outbox.id,v_outbox.provider_kind,credit=>p_provider_invoice_id) THEN
    v_code := 'accounting_invoice_correction_claim_inactive';
  ELSIF v_outbox.status = 'succeeded' THEN
    IF v_invoice.metadata->>'correctionOutboxId' = v_outbox.id::text
      AND v_invoice.metadata->>'correctionProviderInvoiceId' = p_provider_invoice_id
      AND v_invoice.metadata->>'correctionProviderInvoiceNumber' IS NOT DISTINCT FROM p_provider_invoice_number
    THEN
      RETURN jsonb_build_object('ok', true, 'replayed', true);
    END IF;
    v_code := 'accounting_invoice_correction_claim_provider_identity_conflict';
  ELSIF EXISTS (SELECT 1 FROM public.accounting_invoice_operations WHERE invoice_id=v_invoice.id AND operation='correction_issued')
    OR (v_invoice.metadata->>'correctionProviderInvoiceNumber' IS NOT NULL
      AND v_invoice.metadata->>'correctionProviderInvoiceNumber' IS DISTINCT FROM p_provider_invoice_number)
    OR (v_invoice.metadata->>'correctionProviderInvoiceId' IS NOT NULL
      AND v_invoice.metadata->>'correctionProviderInvoiceId' IS DISTINCT FROM p_provider_invoice_id)
    OR (v_invoice.status IS DISTINCT FROM 'correction_requested'
    AND (v_invoice.status IS DISTINCT FROM 'corrected'
      OR (v_invoice.metadata->>'correctionOutboxId' IS NOT NULL
        AND v_invoice.metadata->>'correctionOutboxId' IS DISTINCT FROM v_outbox.id::text)))
    OR v_outbox.status IS DISTINCT FROM 'processing'
    OR v_outbox.next_attempt_at IS NULL OR v_outbox.next_attempt_at <= clock_timestamp()
  THEN
    v_code := 'accounting_invoice_correction_claim_inactive';
  END IF;
  IF v_code IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_code); END IF;

  UPDATE public.accounting_invoice_correction_outbox
     SET status = 'succeeded', processed_at = now(), next_attempt_at = NULL, last_error = '{}'::jsonb
   WHERE id = p_outbox_id;
  UPDATE public.accounting_invoices
     SET status = 'corrected', correction_status = 'issued', email_status = 'pending',
         metadata = metadata || jsonb_build_object(
           'correctionOutboxId', v_outbox.id,
           'correctionProviderInvoiceId', p_provider_invoice_id,
           'correctionProviderInvoiceNumber', p_provider_invoice_number,
           'correctionReason', v_outbox.correction_reason
         ), updated_at = now()
   WHERE id = v_outbox.invoice_id RETURNING * INTO v_invoice;
  INSERT INTO public.accounting_invoice_operations (invoice_id, operation, provider_kind, provider_ref, payload)
  VALUES (v_invoice.id, 'correction_issued', v_outbox.provider_kind, p_provider_invoice_id, coalesce(p_provider_raw, '{}'::jsonb));
  INSERT INTO public.accounting_invoice_delivery_outbox (invoice_id, provider_kind, delivery_kind, status, metadata)
  VALUES (v_invoice.id, v_outbox.provider_kind, 'provider_email', 'pending', jsonb_build_object(
    'source', 'correction_issued', 'providerInvoiceId', p_provider_invoice_id, 'correctionReason', v_outbox.correction_reason
  ))
  ON CONFLICT (invoice_id, provider_kind, delivery_kind) DO UPDATE
    SET status = 'pending', processed_at = NULL, next_attempt_at = NULL,
        metadata = public.accounting_invoice_delivery_outbox.metadata || EXCLUDED.metadata, last_error = '{}'::jsonb;
  RETURN jsonb_build_object('ok', true, 'replayed', false, 'invoice', jsonb_build_object('id', v_invoice.id, 'status', v_invoice.status));
END;
$$;

CREATE OR REPLACE FUNCTION public.accounting_invoice_correction_outbox_fail(
  p_outbox_id uuid,
  p_error jsonb,
  p_retry_seconds integer,
  p_claim_attempt_count integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_invoice_id uuid;
  v_outbox public.accounting_invoice_correction_outbox%ROWTYPE;
  v_invoice public.accounting_invoices%ROWTYPE;
  v_code text;
BEGIN
  SELECT invoice_id INTO v_invoice_id FROM public.accounting_invoice_correction_outbox WHERE id = p_outbox_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'accounting_correction_outbox_not_found' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_invoice FROM public.accounting_invoices WHERE id = v_invoice_id FOR UPDATE;
  SELECT * INTO v_outbox FROM public.accounting_invoice_correction_outbox WHERE id = p_outbox_id FOR UPDATE;
  IF p_claim_attempt_count IS NULL THEN
    v_code := 'accounting_invoice_correction_claim_fence_required';
  ELSIF v_outbox.attempt_count IS DISTINCT FROM p_claim_attempt_count THEN
    v_code := 'accounting_invoice_correction_claim_generation_mismatch';
  ELSIF v_outbox.payload->>'providerCreateIdentity' IS DISTINCT FROM 'accounting-correction:' || v_outbox.id::text THEN
    v_code := 'accounting_invoice_correction_claim_identity_missing';
  ELSIF NOT public.invoicing_managed_correction_clear(v_invoice.id,v_outbox.id,v_outbox.provider_kind)
    OR (v_invoice.status IS DISTINCT FROM 'correction_requested'
    AND (v_invoice.status IS DISTINCT FROM 'corrected'
      OR (v_invoice.metadata->>'correctionOutboxId' IS NOT NULL
        AND v_invoice.metadata->>'correctionOutboxId' IS DISTINCT FROM v_outbox.id::text)))
    OR v_outbox.status IS DISTINCT FROM 'processing'
    OR v_outbox.next_attempt_at IS NULL OR v_outbox.next_attempt_at <= clock_timestamp()
  THEN
    v_code := 'accounting_invoice_correction_claim_inactive';
  END IF;
  IF v_code IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_code); END IF;
  UPDATE public.accounting_invoice_correction_outbox
     SET status = 'failed', last_error = coalesce(p_error, '{}'::jsonb),
         next_attempt_at = CASE WHEN p_error->>'kind' IN ('blocked', 'unsupported')
           OR p_error->>'retryable' = 'false' THEN 'infinity'::timestamptz
           ELSE now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 900), 60)) END
   WHERE id = p_outbox_id RETURNING * INTO v_outbox;
  INSERT INTO public.accounting_invoice_operations (invoice_id, operation, provider_kind, payload, correction_duty_id, correction_attempt)
  VALUES (v_outbox.invoice_id, 'correction_failed', v_outbox.provider_kind, coalesce(p_error, '{}'::jsonb), v_outbox.id, v_outbox.attempt_count);
  RETURN jsonb_build_object('ok', true, 'outbox', jsonb_build_object('id', v_outbox.id, 'status', v_outbox.status));
END;
$$;
