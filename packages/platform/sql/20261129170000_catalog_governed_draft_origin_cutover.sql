SET LOCAL lock_timeout = '5s';
LOCK TABLE public.commerce_orders,
  public.commerce_order_items,
  public.commerce_order_adjustments,
  public.commerce_promotion_claims,
  public.outbox_events,
  public.commerce_order_draft_receipts IN SHARE ROW EXCLUSIVE MODE;
DO $catalog_origin_census$
DECLARE
  saved_path text := pg_catalog.current_setting('search_path');
  saved_rls text := pg_catalog.current_setting('row_security');
  relations oid[];
  owner_oid oid;
  roster text;
  core oid;
  guard oid;
  routine_pin text;
  restore_oid oid;
  orders bigint; receipts bigint; events bigint;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  IF current_setting('transaction_isolation') <> 'read committed' OR current_setting('session_replication_role') <> 'origin' THEN
    RAISE EXCEPTION 'catalog_origin_cutover_session_unverified' USING ERRCODE = '55000',
      HINT = 'Apply this forward in READ COMMITTED isolation with session_replication_role set to origin.';
  END IF;
  relations := ARRAY['public.commerce_orders'::regclass,
    'public.commerce_order_items'::regclass,
    'public.commerce_order_adjustments'::regclass,
    'public.commerce_promotion_claims'::regclass,
    'public.outbox_events'::regclass,
    'public.commerce_order_draft_receipts'::regclass];
  SELECT oid INTO STRICT owner_oid FROM pg_roles WHERE rolname = current_user;
  IF session_user <> current_user OR current_setting('role') <> 'none'
    OR NOT has_database_privilege(owner_oid, current_database(), 'TEMP')
  THEN
    RAISE EXCEPTION 'catalog_origin_cutover_authority_unverified' USING ERRCODE = '55000',
      HINT = 'Connect as the unswitched migration owner with effective database TEMP before retrying.';
  END IF;
  core := to_regprocedure('public.catalog_admission_write_governed_draft(text,uuid,jsonb)');
  guard := to_regprocedure('public.catalog_admission_owner_origin_guard()');
  IF core IS NULL OR guard IS NULL
    OR (SELECT count(*) FROM pg_class WHERE oid = ANY(relations) AND relowner = owner_oid AND relkind = 'r' AND relpersistence = 'p') <> 6
    OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class = ANY(relations))
    OR EXISTS (SELECT 1 FROM pg_proc p
        WHERE p.oid IN (guard, core)
        AND (p.proowner <> owner_oid
          OR EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> owner_oid)))
  THEN
    RAISE EXCEPTION 'catalog_origin_cutover_catalogue_unverified' USING ERRCODE = '55000',
      HINT = 'Restore the reviewed relation owners, routine definitions and ACLs, and rewrite rules before retrying.';
  END IF;
  SELECT encode(sha256(convert_to(coalesce(string_agg(
      jsonb_build_array(pg_get_triggerdef(t.oid), t.tgenabled, pg_get_functiondef(t.tgfoid))::text,
      E'\n' ORDER BY t.tgrelid::regclass::text COLLATE "C", t.tgname COLLATE "C"), ''), 'UTF8')), 'hex') INTO roster
  FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid = ANY(relations);
  IF roster <> '3b9721bd9880825ff8dad65de8146253de318ce861e165894737983baf2da68c' THEN
    RAISE EXCEPTION 'catalog_origin_cutover_trigger_roster_unverified' USING ERRCODE = '55000',
      HINT = 'Restore the reviewed trigger definitions and modes on the six locked relations before retrying.';
  END IF;
  SELECT oid INTO restore_oid FROM pg_roles
    WHERE rolname = current_setting('openlup.qualified.restore_login', true);
  -- The installed callable closure includes invoker dependencies of privileged
  -- routines and routines entered by triggers. Compare definitions and grants.
  WITH platform_routines AS (
    SELECT p.oid::regprocedure::text AS identity,
      jsonb_build_array(p.oid::regprocedure::text,
        CASE WHEN p.proowner = owner_oid THEN '@owner' ELSE p.proowner::regrole::text END,
        pg_get_functiondef(p.oid),
        ARRAY(SELECT jsonb_build_array(
          CASE WHEN a.grantee=0 THEN 'PUBLIC' WHEN a.grantee=p.proowner THEN '@owner'
            WHEN a.grantee=restore_oid AND n.nspname='public'
              AND p.proname IN ('client_import_retained_row','subscription_cycle_import_retained_row') THEN '@restore'
            ELSE a.grantee::regrole::text END,
          CASE WHEN a.grantor=p.proowner THEN '@owner' ELSE a.grantor::regrole::text END, a.privilege_type, a.is_grantable)::text
          FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          ORDER BY (a.grantee=0), (a.grantee=p.proowner),
            CASE WHEN a.grantee NOT IN (0,p.proowner) THEN a.grantee::regrole::text END COLLATE "C", a.is_grantable)
      )::text AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.prokind IN ('f','p') AND n.nspname IN ('public','auth','acquisition_private')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass
        AND d.objid=p.oid AND d.refclassid='pg_extension'::regclass AND d.deptype='e')
  )
  SELECT encode(sha256(convert_to(string_agg(body,E'\n' ORDER BY identity COLLATE "C"),'UTF8')),'hex')
    INTO routine_pin FROM platform_routines;
  IF (routine_pin IS DISTINCT FROM CASE
      WHEN EXISTS (SELECT 1 FROM public.platform_schema_migrations
        WHERE catalog_path='db/platform/migrations/q2_00000000000000_platform_baseline.sql')
        THEN '004cf7f306c8b288a6d96c3e1dacbc894ad6d3c441075c6f64efb9973b4bc6dc'
      WHEN EXISTS (SELECT 1 FROM public.platform_schema_migrations
        WHERE catalog_path='db/platform/migrations/qa_00000000000000_platform_baseline.sql')
        THEN 'd7eaf671a21d300c943a289eea0fe817aacf4f3466c5a7b39e297b4916555bcd'
      WHEN to_regrole('service_role') IS NOT NULL
        THEN 'a25122bf571bee2120a5818768d944e1ee1f6159a3f79874e34e7111863db8aa'
      ELSE '2e3ba9d0b8e50c7e3544240084cf86c6d8b975a6c54238f153d17819a4520b98' END)
    OR (SELECT encode(sha256(convert_to(pg_get_functiondef(core),'UTF8')),'hex'))
      <> '64b160355d34678f0b32e6d8116eedcae4108884ea4e057f10ee1cd637f965c6'
    OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid <> core AND p.prosrc ILIKE '%catalog_admission_owner_origin_writes%')
  THEN
    RAISE EXCEPTION 'catalog_origin_cutover_callable_roster_unverified' USING ERRCODE = '55000',
      HINT = 'Restore the reviewed privileged routines and the private marker issuer before retrying.';
  END IF;

  PERFORM set_config('row_security', 'off', true);
  SELECT count(*) INTO orders FROM public.commerce_orders
    WHERE jsonb_typeof(metadata) = 'object' AND metadata ? 'catalogAdmissionOwnerOrigin';
  SELECT count(*) INTO receipts FROM public.commerce_order_draft_receipts
    WHERE (jsonb_typeof(response_payload) = 'object' AND response_payload ? 'catalogAdmissionOwnerOrigin')
       OR (jsonb_typeof(response_payload->'orderDraft') = 'object' AND (response_payload->'orderDraft') ? 'catalogAdmissionOwnerOrigin');
  SELECT count(*) INTO events FROM public.outbox_events WHERE jsonb_typeof(metadata) = 'object'
    AND (metadata ? 'catalogAdmissionOwnerOrigin' OR (event_type = 'commerce.order_draft.created' AND metadata->>'boundary' = 'catalog_admission_write_governed_draft'));
  IF orders <> 0 OR receipts <> 0 OR events <> 0 THEN
    RAISE EXCEPTION 'catalog_origin_cutover_unproven_rows (orders=% receipts=% outbox_events=%)',
      orders, receipts, events USING ERRCODE = '55000',
      HINT = 'Use the documented owner lookup to identify and review the retained rows before retrying.';
  END IF;
  PERFORM set_config('row_security', saved_rls, true);
  PERFORM set_config('search_path', saved_path, true);
END;
$catalog_origin_census$;
CREATE OR REPLACE FUNCTION public.catalog_admission_owner_origin_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  origin_mode boolean := current_setting('session_replication_role') = 'origin';
  owner_oid oid;
  owner_name name;
  owner_session boolean;
  old_marked boolean := false;
  new_marked boolean := false;
  reserved_key boolean := false;
  governed boolean := false;
  previous uuid;
  upcoming uuid;
  previous_adjustment_order uuid;
  upcoming_adjustment_order uuid;
  parents uuid[];
  found_parents integer;
  marker_oid oid;
  authorized boolean := false;
BEGIN
  SELECT c.relowner, r.rolname INTO STRICT owner_oid, owner_name
  FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.commerce_orders'::regclass;
  owner_session := current_user = owner_name AND session_user = owner_name
    AND COALESCE(NULLIF(current_setting('role'), 'none'), session_user::text)::name = owner_name;

  IF TG_TABLE_NAME = 'commerce_orders' THEN
    IF TG_OP <> 'INSERT' THEN
      old_marked := COALESCE(jsonb_typeof(OLD.metadata) = 'object' AND OLD.metadata ? 'catalogAdmissionOwnerOrigin', false);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      new_marked := COALESCE(jsonb_typeof(NEW.metadata) = 'object' AND NEW.metadata ? 'catalogAdmissionOwnerOrigin', false);
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NOT new_marked THEN RETURN NEW; END IF;
      IF public.catalog_admission_is_governed(NEW.metadata->'catalogAdmissionOwnerOrigin', NEW.catalog_acceptance)
        AND jsonb_typeof(NEW.catalog_acceptance->'admission') = 'object'
        AND jsonb_typeof(NEW.metadata->'catalogAdmissionSubmit') = 'object' THEN
        upcoming := NEW.id;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.metadata->'catalogAdmissionOwnerOrigin' IS NOT DISTINCT FROM NEW.metadata->'catalogAdmissionOwnerOrigin'
        AND (NOT (public.catalog_admission_is_governed(OLD.metadata->'catalogAdmissionOwnerOrigin', OLD.catalog_acceptance)
          OR public.catalog_admission_is_governed(NEW.metadata->'catalogAdmissionOwnerOrigin', NEW.catalog_acceptance))
        OR (origin_mode AND
          (OLD.id,OLD.client_id,OLD.currency_code,OLD.total_amount_minor,OLD.created_at,OLD.catalog_acceptance,
           OLD.catalog_receipt_key,OLD.catalog_basket,OLD.renewal_operation_id,OLD.renewal_operation_fingerprint,
           OLD.subscription_cycle_id,OLD.recreated_from_order_id,OLD.recovery_root_order_id,OLD.money_version,
           OLD.metadata->'renewalOperationId',OLD.metadata->'catalogAdmissionSubmit',OLD.metadata->'quoteSnapshot',OLD.metadata->'orderDraftSnapshot')
           IS NOT DISTINCT FROM
          (NEW.id,NEW.client_id,NEW.currency_code,NEW.total_amount_minor,NEW.created_at,NEW.catalog_acceptance,
           NEW.catalog_receipt_key,NEW.catalog_basket,NEW.renewal_operation_id,NEW.renewal_operation_fingerprint,
           NEW.subscription_cycle_id,NEW.recreated_from_order_id,NEW.recovery_root_order_id,NEW.money_version,
           NEW.metadata->'renewalOperationId',NEW.metadata->'catalogAdmissionSubmit',NEW.metadata->'quoteSnapshot',NEW.metadata->'orderDraftSnapshot')))
      THEN RETURN NEW; END IF;
    ELSIF NOT old_marked THEN RETURN OLD;
    END IF;
  ELSIF TG_TABLE_NAME = 'outbox_events' THEN
    IF TG_OP <> 'INSERT' THEN
      old_marked := OLD.event_type = 'commerce.order_draft.created'
        AND COALESCE(OLD.metadata->>'boundary' = 'catalog_admission_write_governed_draft', false);
      reserved_key := jsonb_typeof(OLD.metadata) = 'object' AND OLD.metadata ? 'catalogAdmissionOwnerOrigin';
    END IF;
    IF TG_OP <> 'DELETE' THEN
      new_marked := NEW.event_type = 'commerce.order_draft.created'
        AND COALESCE(NEW.metadata->>'boundary' = 'catalog_admission_write_governed_draft', false);
      reserved_key := reserved_key OR (jsonb_typeof(NEW.metadata) = 'object' AND NEW.metadata ? 'catalogAdmissionOwnerOrigin');
    END IF;
    IF reserved_key THEN
      NULL; -- Reserved on every event type.
    ELSIF NOT old_marked AND NOT new_marked THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    ELSIF TG_OP = 'INSERT' AND NEW.aggregate_type = 'commerce_order' AND EXISTS (
      SELECT 1 FROM public.commerce_orders o WHERE o.id = NEW.aggregate_id
        AND public.catalog_admission_is_governed(o.metadata->'catalogAdmissionOwnerOrigin', o.catalog_acceptance)
    ) THEN
      upcoming := NEW.aggregate_id;
    ELSIF TG_OP = 'UPDATE' AND origin_mode AND old_marked AND new_marked
      AND (OLD.id,OLD.event_type,OLD.idempotency_key,OLD.aggregate_type,OLD.aggregate_id)
        IS NOT DISTINCT FROM (NEW.id,NEW.event_type,NEW.idempotency_key,NEW.aggregate_type,NEW.aggregate_id)
    THEN RETURN NEW;
    END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN previous := OLD.order_id; END IF;
    IF TG_OP <> 'DELETE' THEN upcoming := NEW.order_id; END IF;
    IF TG_TABLE_NAME = 'commerce_promotion_claims' THEN
      IF TG_OP <> 'INSERT' THEN
        SELECT order_id INTO previous_adjustment_order FROM public.commerce_order_adjustments WHERE id = OLD.adjustment_id;
      END IF;
      IF TG_OP <> 'DELETE' THEN
        SELECT order_id INTO upcoming_adjustment_order FROM public.commerce_order_adjustments WHERE id = NEW.adjustment_id;
      END IF;
      IF (previous IS NOT NULL AND previous_adjustment_order IS NULL)
        OR (upcoming IS NOT NULL AND upcoming_adjustment_order IS NULL) THEN
        upcoming := NULL;
      ELSE
        parents := ARRAY[previous, upcoming, previous_adjustment_order, upcoming_adjustment_order];
      END IF;
    ELSE
      parents := ARRAY[previous, upcoming];
    END IF;
    IF parents IS NOT NULL THEN
      SELECT count(*), COALESCE(bool_or(public.catalog_admission_is_governed(
        o.metadata->'catalogAdmissionOwnerOrigin', o.catalog_acceptance)), false)
      INTO found_parents, governed FROM public.commerce_orders o WHERE o.id = ANY(parents);
      IF TG_TABLE_NAME = 'commerce_order_draft_receipts' THEN
        IF TG_OP <> 'INSERT' THEN
          old_marked := (jsonb_typeof(OLD.response_payload) = 'object' AND OLD.response_payload ? 'catalogAdmissionOwnerOrigin')
            OR COALESCE(jsonb_typeof(OLD.response_payload->'orderDraft') = 'object'
              AND (OLD.response_payload->'orderDraft') ? 'catalogAdmissionOwnerOrigin', false);
        END IF;
        IF TG_OP <> 'DELETE' THEN
          new_marked := (jsonb_typeof(NEW.response_payload) = 'object' AND NEW.response_payload ? 'catalogAdmissionOwnerOrigin')
            OR COALESCE(jsonb_typeof(NEW.response_payload->'orderDraft') = 'object'
              AND (NEW.response_payload->'orderDraft') ? 'catalogAdmissionOwnerOrigin', false);
        END IF;
      END IF;
      IF old_marked OR new_marked OR (found_parents <> (SELECT count(DISTINCT id) FROM unnest(parents) AS ids(id)) AND NOT owner_session)
      THEN upcoming := NULL;
      ELSIF NOT governed THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      ELSIF TG_OP = 'INSERT' THEN
        IF upcoming_adjustment_order IS NOT NULL AND upcoming_adjustment_order <> upcoming THEN
          upcoming := NULL;
        END IF;
      ELSIF TG_OP = 'UPDATE' AND origin_mode THEN
        IF TG_TABLE_NAME = 'commerce_order_draft_receipts' THEN
          IF OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL AND btrim(NEW.invalidation_reason) <> ''
            AND (OLD.idempotency_key,OLD.order_id,OLD.request_fingerprint,OLD.response_payload,OLD.created_at)
              IS NOT DISTINCT FROM (NEW.idempotency_key,NEW.order_id,NEW.request_fingerprint,NEW.response_payload,NEW.created_at)
          THEN RETURN NEW; END IF;
        ELSIF TG_TABLE_NAME = 'commerce_promotion_claims' THEN
          IF (OLD.id,OLD.order_id,OLD.adjustment_id,OLD.promotion_id,OLD.definition_fingerprint,OLD.client_id,
              OLD.amount_off_minor,OLD.reserved_at,OLD.expires_at) IS NOT DISTINCT FROM
             (NEW.id,NEW.order_id,NEW.adjustment_id,NEW.promotion_id,NEW.definition_fingerprint,NEW.client_id,
              NEW.amount_off_minor,NEW.reserved_at,NEW.expires_at)
          THEN RETURN NEW; END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' AND upcoming IS NOT NULL AND origin_mode AND current_user = owner_name THEN
    IF owner_session THEN RETURN NEW; END IF;
    marker_oid := to_regclass('pg_temp.catalog_admission_owner_origin_writes');
    IF EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.oid = marker_oid AND c.relnamespace = pg_my_temp_schema() AND c.relkind = 'r'
        AND c.relpersistence = 't' AND c.relowner = owner_oid AND c.relnatts = 1
        AND a.attnum = 1 AND NOT a.attisdropped AND a.attname = 'order_id' AND a.atttypid = 'uuid'::regtype
        AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', owner_oid))) WHERE grantee <> owner_oid)
        AND NOT EXISTS (SELECT 1 FROM aclexplode(a.attacl) WHERE grantee <> owner_oid)
    ) THEN
      SELECT EXISTS (SELECT 1 FROM pg_temp.catalog_admission_owner_origin_writes m WHERE m.order_id = upcoming) INTO authorized;
      IF authorized THEN RETURN NEW; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'catalog_acceptance_immutable' USING ERRCODE = '55000', CONSTRAINT = 'catalog_owner_origin',
    HINT = 'Replay the owner command with its original acceptance and evidence.';
END;
$$;
CREATE OR REPLACE FUNCTION public.catalog_admission_guard_purchase_item(p_item public.commerce_order_items) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_trigger_depth()=0 THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM public.commerce_order_items i
    JOIN public.catalog_skus s ON s.id=i.sku_id
    JOIN public.commerce_orders o ON o.id=i.order_id
    WHERE i.id=p_item.id AND o.renewal_operation_id IS NULL
      AND public.catalog_admission_requires_quote_authority(ARRAY[s.sku],NULL)
      AND NOT COALESCE(
        (i.order_id, i.sku_id, i.line_ordinal, i.source_line_ordinal, i.quantity) IS NOT DISTINCT FROM
          (p_item.order_id, p_item.sku_id, p_item.line_ordinal, p_item.source_line_ordinal, p_item.quantity)
        AND public.catalog_admission_is_governed(o.metadata->'catalogAdmissionOwnerOrigin', o.catalog_acceptance)
        AND jsonb_typeof(o.metadata->'catalogAdmissionOwnerOrigin') = 'object'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE
            WHEN jsonb_typeof(o.catalog_acceptance#>'{admission,lineBindings}') = 'array'
              THEN o.catalog_acceptance#>'{admission,lineBindings}' ELSE '[]'::jsonb END) b
          WHERE b->'sourceOrdinal' = to_jsonb(coalesce(i.source_line_ordinal, i.line_ordinal))
            AND b->'skuId' = to_jsonb(i.sku_id)
            AND b->'quantity' = (SELECT to_jsonb(sum(x.quantity))
              FROM public.commerce_order_items x
              WHERE x.order_id = i.order_id AND x.sku_id = i.sku_id
                AND coalesce(x.source_line_ordinal, x.line_ordinal) = coalesce(i.source_line_ordinal, i.line_ordinal))
        ), false)
  ) THEN
    RAISE EXCEPTION 'catalog_admission_quote_authority_required' USING ERRCODE='55000',
      HINT='Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION public.catalog_order_acceptance_final(p_order_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target public.commerce_orders; basket jsonb; submit jsonb; origin jsonb; snapshot jsonb; draft jsonb; fingerprint text;
 mismatch_hint text;
BEGIN
 SELECT * INTO target FROM public.commerce_orders WHERE id=p_order_id;
 submit := target.metadata->'catalogAdmissionSubmit';
 origin := target.metadata->'catalogAdmissionOwnerOrigin';
 IF public.catalog_admission_is_governed(origin,target.catalog_acceptance) THEN
  snapshot:=target.metadata->'quoteSnapshot'; draft:=target.metadata->'orderDraftSnapshot';
  fingerprint:=md5(snapshot::text||'|'||draft::text||'|'||target.client_id::text);
  IF target.catalog_receipt_key IS NULL OR target.client_id IS NULL OR target.renewal_operation_id IS NOT NULL
   OR target.subscription_cycle_id IS NOT NULL OR target.catalog_acceptance#>>'{admission,quoteDigest}' IS NULL
   OR NOT public.catalog_admission_submit_valid(submit,target.client_id,target.catalog_receipt_key)
   OR origin IS DISTINCT FROM jsonb_build_object('schemaVersion',1,'orderId',p_order_id,
     'receiptKey',target.catalog_receipt_key,'nativeFingerprint',fingerprint,
     'ownerQuoteDigest',target.catalog_acceptance#>'{admission,quoteDigest}')
   OR snapshot#>'{quote,totalGross}' IS DISTINCT FROM jsonb_build_object('currency',target.currency_code,'amountMinor',target.total_amount_minor)
   OR draft#>'{totals,totalGross}' IS DISTINCT FROM snapshot#>'{quote,totalGross}'
   OR (draft->'context',draft->'lines',draft->'discounts') IS DISTINCT FROM
      (snapshot#>'{quote,context}',snapshot#>'{quote,lines}',snapshot#>'{quote,discounts}')
  THEN RAISE EXCEPTION 'catalog_acceptance_snapshot_mismatch' USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin',
    HINT='Use the original acceptance and its frozen snapshot.'; END IF;
  IF (SELECT count(*)=1 AND bool_and(r.idempotency_key=target.catalog_receipt_key
   AND r.request_fingerprint=fingerprint AND r.created_at=target.created_at AND r.response_payload=jsonb_build_object('contractVersion','commerce.v0','orderDraft',
     jsonb_build_object('orderId','order_'||p_order_id::text,'status','draft','paymentStatus','not_started',
       'idempotencyKey',target.catalog_receipt_key,'quoteSnapshot',snapshot,'replayed',false)))
   FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id) IS DISTINCT FROM true
  THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin',
    HINT='Supply the persisted draft receipt for this order and retry with its original key.'; END IF;
  WITH expected AS MATERIALIZED (
   SELECT * FROM public.catalog_admission_governed_companions(draft,target.catalog_acceptance#>'{admission,lineBindings}')
  ), actual_items AS (SELECT * FROM public.commerce_order_items WHERE order_id=p_order_id),
  actual_adjustments AS (SELECT * FROM public.commerce_order_adjustments WHERE order_id=p_order_id),
  claims AS (SELECT * FROM public.commerce_promotion_claims WHERE order_id=p_order_id)
  SELECT CASE WHEN EXISTS (
   SELECT 1 FROM (SELECT * FROM expected WHERE line_ordinal IS NOT NULL) e FULL JOIN actual_items i USING(line_ordinal)
   WHERE (e.sku_id,e.quantity,e.unit_amount_minor,e.line_amount_minor,e.source_line_ordinal,e.catalog_unit_amount_minor,
     e.catalog_line_amount_minor,e.promotion_discount_allocated_minor,e.promotion_allocation_fingerprint)
    IS DISTINCT FROM (i.sku_id,i.quantity,i.unit_amount_minor,i.line_amount_minor,i.source_line_ordinal,i.catalog_unit_amount_minor,
     i.catalog_line_amount_minor,i.promotion_discount_allocated_minor,i.promotion_allocation_fingerprint)
  ) THEN 'Reconcile the accepted SKU revisions and quantities with the authoritative basket before retrying.'
  WHEN EXISTS (
   SELECT 1 FROM (SELECT * FROM expected WHERE kind IS NOT NULL) e FULL JOIN actual_adjustments a
     ON e.kind=a.kind AND e.scope=a.scope AND coalesce(e.promotion_id,'')=coalesce(a.promotion_id,'')
   WHERE e.amount_minor IS DISTINCT FROM a.amount_minor
      OR (a.promotion_id IS NULL AND a.definition_fingerprint IS NOT NULL)
  ) OR EXISTS (
   SELECT 1 FROM (SELECT * FROM actual_adjustments WHERE promotion_id IS NOT NULL) a FULL JOIN claims c ON a.id=c.adjustment_id
   WHERE (a.promotion_id,a.definition_fingerprint,a.amount_minor,target.client_id)
     IS DISTINCT FROM (c.promotion_id,c.definition_fingerprint,c.amount_off_minor,c.client_id)
  ) THEN 'Recreate the draft from the frozen quote and its promotion records to reconcile adjustments and claims.'
  END INTO mismatch_hint;
  IF mismatch_hint IS NOT NULL THEN RAISE EXCEPTION 'catalog_acceptance_line_mismatch'
   USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin', HINT=mismatch_hint; END IF;
 ELSIF submit IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id
   AND public.catalog_admission_submit_valid(submit,target.client_id,r.idempotency_key)
   AND r.response_payload#>>'{orderDraft,idempotencyKey}'=r.idempotency_key
   AND r.response_payload#>>'{orderDraft,orderId}'='order_'||p_order_id::text
   AND (r.response_payload#>'{orderDraft,quoteSnapshot}'=target.metadata->'quoteSnapshot'
     OR pg_has_role(COALESCE(NULLIF(current_setting('role'),'none'),session_user::text)::name,current_user,'USAGE'))
   AND r.request_fingerprint=md5((r.response_payload#>'{orderDraft,quoteSnapshot}')::text || '|'
    || (target.metadata->'orderDraftSnapshot')::text || '|' || coalesce(target.client_id::text,''))
 ) THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023'; END IF;
 IF target.catalog_acceptance IS NULL THEN RETURN; END IF;
 IF target.renewal_operation_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=target.renewal_operation_id
   AND op.catalog_acceptance=target.catalog_acceptance AND op.catalog_acceptance_fingerprint=target.renewal_operation_fingerprint)
   THEN RAISE EXCEPTION 'catalog_acceptance_snapshot_mismatch' USING ERRCODE='22023',
   HINT='Use the stored renewal operation, its original acceptance and its frozen snapshot.'; END IF;
 ELSIF target.catalog_receipt_key IS NULL OR NOT EXISTS(
   SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id AND r.idempotency_key=target.catalog_receipt_key
  ) THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023',
   HINT='Supply the persisted draft receipt for this order and retry with its original key.';
 END IF;
 basket:=public.catalog_order_evidence_v2(p_order_id,target.metadata,target.catalog_acceptance,target.renewal_operation_id IS NULL);
 IF basket IS NULL OR (target.catalog_basket IS NOT NULL AND target.catalog_basket IS DISTINCT FROM basket)
  OR (target.catalog_basket IS NULL AND NOT EXISTS(SELECT 1 FROM public.commerce_order_items WHERE order_id=p_order_id)) THEN
  RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
   HINT='Reconcile the accepted SKU revisions and quantities with the authoritative basket before retrying.'; END IF;
 IF target.catalog_acceptance ? 'admission' AND (
  EXISTS (
   WITH expected AS (
    SELECT (line->>'sourceOrdinal')::integer coordinate,(line->>'skuId')::uuid sku_id,(line->>'quantity')::integer quantity
    FROM jsonb_array_elements(target.catalog_acceptance#>'{admission,lineBindings}') line
   ), actual AS (
    SELECT coalesce(source_line_ordinal,line_ordinal) coordinate,sku_id,sum(quantity) quantity
    FROM public.commerce_order_items WHERE order_id=p_order_id GROUP BY 1,2
   )
   SELECT 1 FROM expected FULL JOIN actual USING (coordinate,sku_id) WHERE expected.quantity IS DISTINCT FROM actual.quantity
  )
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(target.metadata#>'{orderDraftSnapshot,lines}') WITH ORDINALITY AS draft(line,coordinate)
   LEFT JOIN LATERAL (SELECT target.catalog_acceptance#>ARRAY['admission','lineBindings',(draft.coordinate-1)::text] AS binding) bound ON true
   WHERE (draft.line->'sku',draft.line->'quantity') IS DISTINCT FROM (bound.binding->'skuCode',bound.binding->'quantity'))
 ) THEN RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023'; END IF;
END;
$$;
CREATE TRIGGER commerce_order_adjustments_00_catalog_owner_origin_guard BEFORE INSERT OR UPDATE OR DELETE ON public.commerce_order_adjustments FOR EACH ROW EXECUTE FUNCTION public.catalog_admission_owner_origin_guard();
CREATE TRIGGER commerce_promotion_claims_catalog_owner_origin_guard BEFORE INSERT OR UPDATE OR DELETE ON public.commerce_promotion_claims FOR EACH ROW EXECUTE FUNCTION public.catalog_admission_owner_origin_guard();
CREATE TRIGGER outbox_events_catalog_owner_origin_guard BEFORE INSERT OR UPDATE OR DELETE ON public.outbox_events FOR EACH ROW EXECUTE FUNCTION public.catalog_admission_owner_origin_guard();
ALTER TABLE public.commerce_orders ENABLE ALWAYS TRIGGER commerce_orders_catalog_owner_origin_guard;
ALTER TABLE public.commerce_order_items ENABLE ALWAYS TRIGGER commerce_order_items_catalog_owner_origin_guard;
ALTER TABLE public.commerce_order_adjustments ENABLE ALWAYS TRIGGER commerce_order_adjustments_00_catalog_owner_origin_guard;
ALTER TABLE public.commerce_promotion_claims ENABLE ALWAYS TRIGGER commerce_promotion_claims_catalog_owner_origin_guard;
ALTER TABLE public.outbox_events ENABLE ALWAYS TRIGGER outbox_events_catalog_owner_origin_guard;
ALTER TABLE public.commerce_order_draft_receipts ENABLE ALWAYS TRIGGER commerce_order_draft_receipts_catalog_owner_origin_guard;
