-- Validate the original v2 bytes before either receipt path.
CREATE FUNCTION public.catalog_price_setup_validate_v2(v_command jsonb, p_canonical_command text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_shape_probe jsonb := v_command;
  v_amount numeric := CASE WHEN jsonb_typeof(v_command->'unitPriceMinor')='number'
    THEN (v_command->'unitPriceMinor')::numeric END;
  v_previous numeric := CASE WHEN jsonb_typeof(v_command #> '{expected,unitPriceMinor}')='number'
    THEN (v_command #> '{expected,unitPriceMinor}')::numeric END;
  v_amount_issue text;
BEGIN
  -- The incumbent validator checks range too. Substitute only integral amounts
  -- so it can still reject fractional, wrongly typed or missing values.
  IF v_amount = trunc(v_amount) THEN
    v_shape_probe := jsonb_set(v_shape_probe,'{unitPriceMinor}','1');
  END IF;
  IF v_previous = trunc(v_previous) THEN
    v_shape_probe := jsonb_set(v_shape_probe,'{expected,unitPriceMinor}','0');
  END IF;
  IF public.catalog_price_setup_v2_command_valid(v_shape_probe) IS DISTINCT FROM true
    OR convert_to(public.catalog_publication_canonical(v_command,0),'UTF8') IS DISTINCT FROM convert_to(p_canonical_command,'UTF8') THEN
    RETURN '{"outcome":"validation_issue","reason":"command_invalid"}'::jsonb;
  END IF;
  v_amount_issue := CASE WHEN v_amount NOT BETWEEN 1 AND 2147483647 THEN 'unitPriceMinor'
    WHEN v_previous NOT BETWEEN 0 AND 2147483647 THEN 'expected.unitPriceMinor' END;
  IF v_amount_issue IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','validation_issue','reason','money_amount_out_of_range','path',v_amount_issue);
  END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
  RETURN '{"outcome":"validation_issue","reason":"command_invalid"}'::jsonb;
END;
$$;
REVOKE ALL ON FUNCTION public.catalog_price_setup_validate_v2(jsonb,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_validate_v2(jsonb,text) FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_validate_v2(jsonb,text) FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.catalog_price_setup_validate_v2(jsonb,text) FROM service_role;';
END IF; END; $$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_claim(p_canonical_command text, p_fingerprint text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid;
  v_command jsonb;
  v_expected jsonb;
  v_key text;
  v_gate jsonb;
  v_validation jsonb;
  v_variant_id uuid;
  v_list_id uuid;
  v_inserted integer;
  v_existing public.catalog_price_setup_receipts%ROWTYPE;
BEGIN
  -- 1. The actor: an active human administrator's session.
  v_actor := public.catalog_price_setup_require_human_admin();

  -- 2. The fingerprint binds the exact command bytes.
  IF p_canonical_command IS NULL OR octet_length(p_canonical_command) NOT BETWEEN 2 AND 4096
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR encode(sha256(convert_to(p_canonical_command, 'UTF8')), 'hex') <> p_fingerprint THEN
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'command_fingerprint_invalid');
  END IF;

  -- 3. The strict command: exactly these keys, one-time gross at minimum quantity
  -- one, a positive integer amount, and an expected state that is either wholly
  -- null (no base yet) or wholly set.
  BEGIN
    v_command := p_canonical_command::jsonb;
  EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
    RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'command_invalid');
  END;
  IF v_command->'schemaVersion' = '2'::jsonb THEN
    v_gate := public.catalog_price_basis_gate('command_invalid');
    IF v_gate IS NOT NULL THEN RETURN v_gate; END IF;
    v_validation := public.catalog_price_setup_validate_v2(v_command,p_canonical_command);
    IF v_validation IS NOT NULL THEN RETURN v_validation; END IF;
  ELSE
    IF jsonb_typeof(v_command) IS DISTINCT FROM 'object'
      OR jsonb_typeof(v_command->'expected') IS DISTINCT FROM 'object' THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'command_invalid');
    END IF;
    v_expected := v_command->'expected';
    IF EXISTS (SELECT FROM jsonb_object_keys(v_command) command_key WHERE command_key NOT IN (
        'schemaVersion', 'commandKey', 'variantId', 'priceListId', 'mode', 'minQty',
        'amountKind', 'unitPriceMinor', 'expected'))
      OR EXISTS (SELECT FROM jsonb_object_keys(v_expected) expected_key
        WHERE expected_key NOT IN ('entryId', 'unitPriceMinor'))
      OR v_command->'schemaVersion' IS DISTINCT FROM '1'::jsonb
      OR jsonb_typeof(v_command->'commandKey') IS DISTINCT FROM 'string'
      OR length(v_command->>'commandKey') NOT BETWEEN 1 AND 240
      OR btrim(v_command->>'commandKey') <> v_command->>'commandKey'
      OR jsonb_typeof(v_command->'variantId') IS DISTINCT FROM 'string'
      OR v_command->>'variantId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR jsonb_typeof(v_command->'priceListId') IS DISTINCT FROM 'string'
      OR v_command->>'priceListId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR v_command->'mode' IS DISTINCT FROM '"one_time"'::jsonb
      OR v_command->'minQty' IS DISTINCT FROM '1'::jsonb
      OR v_command->'amountKind' IS DISTINCT FROM '"gross"'::jsonb
      OR jsonb_typeof(v_command->'unitPriceMinor') IS DISTINCT FROM 'number'
      OR v_command->>'unitPriceMinor' !~ '^[1-9][0-9]{0,9}$'
      OR NOT (v_expected ? 'entryId' AND v_expected ? 'unitPriceMinor')
      OR NOT (
        (jsonb_typeof(v_expected->'entryId') = 'null'
          AND jsonb_typeof(v_expected->'unitPriceMinor') = 'null')
        OR (jsonb_typeof(v_expected->'entryId') = 'string'
          AND v_expected->>'entryId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND jsonb_typeof(v_expected->'unitPriceMinor') = 'number'
          AND v_expected->>'unitPriceMinor' ~ '^(0|[1-9][0-9]{0,9})$')) THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'command_invalid');
    END IF;
    -- Both amounts matched a digit pattern above, so these casts cannot fail.
    IF (v_command->>'unitPriceMinor')::bigint > 2147483647
      OR (v_expected->>'unitPriceMinor')::bigint > 2147483647 THEN
      RETURN jsonb_build_object('outcome', 'validation_issue', 'reason', 'command_invalid');
    END IF;
  END IF;
  v_key := v_command->>'commandKey';
  v_variant_id := (v_command->>'variantId')::uuid;
  v_list_id := (v_command->>'priceListId')::uuid;

  -- 4. The receipt, before the target is read, so that a completed command replays
  -- whatever has changed since. A refusal returned below removes this call's
  -- in-progress receipt; an exception rolls it back.
  INSERT INTO public.catalog_price_setup_receipts
    (scope, idempotency_key, request_fingerprint, status, metadata)
  VALUES ('catalog.price_setup.base', v_key, p_fingerprint, 'in_progress',
    jsonb_build_object('actorId', v_actor, 'variantId', v_variant_id, 'priceListId', v_list_id))
  ON CONFLICT (scope, idempotency_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT * INTO v_existing FROM public.catalog_price_setup_receipts
    WHERE scope = 'catalog.price_setup.base' AND idempotency_key = v_key FOR UPDATE;
    IF v_existing.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
      RETURN jsonb_build_object('outcome', 'conflict', 'reason', 'command_key_reused');
    ELSIF v_existing.status = 'completed' AND v_existing.response_payload IS NOT NULL THEN
      IF v_existing.metadata->>'actorId' IS DISTINCT FROM v_actor::text THEN
        RETURN jsonb_build_object('outcome', 'unauthorized', 'reason', 'operator_mismatch');
      END IF;
      RETURN v_existing.response_payload || jsonb_build_object('outcome', 'replayed');
    END IF;
    RETURN jsonb_build_object('outcome', 'conflict', 'reason', 'command_in_progress');
  END IF;

  RETURN jsonb_build_object('outcome', 'claimed', 'canonicalCommand', p_canonical_command, 'fingerprint', p_fingerprint);
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_apply_v2(p_canonical_command text, p_fingerprint text, p_approval_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid;
  v_command jsonb;
  v_claim jsonb;
  v_gate jsonb;
  v_saved public.catalog_price_setup_receipts%ROWTYPE;
  v_validation jsonb;
  v_candidate_ref text;
  v_approval public.catalog_publication_decisions%ROWTYPE;
  v_authored jsonb;
  v_issue_required CONSTANT jsonb := '{"outcome":"validation_issue","reason":"catalog_publication_price_issue_required"}';
BEGIN
  IF p_approval_id IS NULL AND session_user <> 'openlup_catalog_publication'
    AND current_setting('role') <> 'openlup_catalog_publication' THEN
    v_claim := public.catalog_price_setup_claim(p_canonical_command,p_fingerprint);
    IF v_claim->>'outcome' <> 'claimed' THEN RETURN v_claim; END IF;
    IF (p_canonical_command::jsonb)->'schemaVersion' IS DISTINCT FROM '2'::jsonb THEN
      RAISE EXCEPTION 'catalog_price_setup_claim_mismatch' USING ERRCODE='55000';
    END IF;
    RETURN public.catalog_price_setup_apply_claimed(v_claim,NULL);
  END IF;

  v_actor := public.catalog_price_setup_require_human_admin();
  IF p_canonical_command IS NULL OR octet_length(p_canonical_command) NOT BETWEEN 2 AND 4096
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR encode(sha256(convert_to(p_canonical_command,'UTF8')),'hex') <> p_fingerprint THEN
    RETURN '{"outcome":"validation_issue","reason":"command_fingerprint_invalid"}'::jsonb;
  END IF;
  v_gate := public.catalog_price_basis_gate('command_invalid');
  IF v_gate IS NOT NULL THEN RETURN v_gate; END IF;
  BEGIN
    v_command := p_canonical_command::jsonb;
  EXCEPTION WHEN invalid_text_representation OR untranslatable_character OR numeric_value_out_of_range THEN
    RETURN '{"outcome":"validation_issue","reason":"command_invalid"}'::jsonb;
  END;
  v_validation := public.catalog_price_setup_validate_v2(v_command,p_canonical_command);
  IF v_validation IS NOT NULL THEN RETURN v_validation; END IF;
  SELECT * INTO v_saved FROM public.catalog_price_setup_receipts
  WHERE scope='catalog.price_setup.base' AND idempotency_key=v_command->>'commandKey';
  IF NOT FOUND THEN
    RETURN v_issue_required;
  ELSIF v_saved.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
    RETURN '{"outcome":"conflict","reason":"command_key_reused"}'::jsonb;
  ELSIF v_saved.status <> 'completed' THEN
    RETURN '{"outcome":"conflict","reason":"command_in_progress"}'::jsonb;
  ELSIF v_saved.metadata->>'actorId' IS DISTINCT FROM v_actor::text THEN
    RETURN '{"outcome":"unauthorized","reason":"operator_mismatch"}'::jsonb;
  END IF;
  IF p_approval_id IS NULL THEN RETURN v_issue_required; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'catalog_publication_isolation_unsupported' USING ERRCODE='22023',
      DETAIL='isolation', HINT='Restart Prepare in REPEATABLE READ READ ONLY or the locked operation in READ COMMITTED READ WRITE.';
  END IF;

  -- Recheck after the same candidate fence used by Approve and Revoke.
  SELECT d.candidate_ref INTO v_candidate_ref FROM public.catalog_publication_decisions d WHERE d.id=p_approval_id;
  IF NOT FOUND THEN RETURN v_issue_required; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog-publication-candidate:' ||
    public.catalog_publication_canonical(to_jsonb(v_candidate_ref),0),0));
  SELECT d.* INTO v_approval FROM public.catalog_publication_decisions d
    WHERE d.id=p_approval_id AND d.action='approve' AND d.candidate_ref=v_candidate_ref;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.catalog_publication_decisions d
    WHERE (d.product_id,d.candidate_ref,d.candidate_digest)=(v_approval.product_id,v_approval.candidate_ref,v_approval.candidate_digest)
      AND (d.decided_at,d.id)>(v_approval.decided_at,v_approval.id)) THEN
    RETURN v_issue_required;
  END IF;
  PERFORM public.catalog_publication_assert_receipt(v_approval.product_id,v_approval.command_key);
  v_authored := public.catalog_publication_candidate_source(v_approval.product_id,v_approval.candidate_ref,v_approval.candidate_digest);
  IF (SELECT count(*) FROM jsonb_array_elements(public.catalog_publication_price_operations_v2(v_authored)) item
    WHERE item->'skuId'=v_command->'variantId' AND item->'productId'=to_jsonb(v_approval.product_id)
      AND convert_to(public.catalog_publication_canonical(item->'operation',0),'UTF8')=convert_to(p_canonical_command,'UTF8')) <> 1 THEN
    RETURN v_issue_required;
  END IF;

  RETURN v_saved.response_payload || '{"outcome":"replayed"}'::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_record_command(p_command jsonb) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_variable
DECLARE
  product_id uuid := (p_command->>'productId')::uuid;
  actor_id uuid := public.catalog_price_setup_require_human_admin();
  command_kind text := p_command->>'action';
  command_key text := p_command->>'commandKey';
  candidate_ref text := p_command->>'candidateRef';
  candidate_digest text := p_command->>'candidateDigest';
  stamp timestamptz;
  fingerprint text;
  receipt text;
  seal text := p_command->>'postStateText';
  seal_digest text := p_command->>'postStateDigest';
  body jsonb;
  latest timestamptz;
  new_id uuid := gen_random_uuid();
  previous_id uuid := (p_command #>> '{expectedHead,publicationId}')::uuid;
  next_revision integer := coalesce((p_command #>> '{expectedHead,revision}')::integer,0)+1;
  product jsonb := p_command->'product';
  roster jsonb;
  authored jsonb;
  dialect integer;
  changed jsonb;
  manifest text;
  manifest_digest text;
  head jsonb;
  price_context jsonb;
  price_v2 boolean;
  operations jsonb;
  mutation jsonb;
  plan jsonb;
  previous_manifest jsonb;
  evidence jsonb;
  verdict jsonb;
  operation jsonb;
  child_results jsonb := '{}';
  command_text text;
  at_price timestamptz;
  tax_class text;
  readiness_before jsonb;
  added jsonb;
  saved public.catalog_operator_receipts%ROWTYPE;
  draft public.catalog_draft_heads%ROWTYPE;
  prospective public.catalog_publications%ROWTYPE;
  approval public.catalog_publication_decisions%ROWTYPE;
  approved_state text;
BEGIN
  IF command_kind IN ('approve','revoke') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('catalog-publication-candidate:' ||
      public.catalog_publication_canonical(to_jsonb(candidate_ref),0),0));
    SELECT max(d.decided_at) INTO latest FROM public.catalog_publication_decisions d
    WHERE (d.product_id,d.candidate_ref,d.candidate_digest)=(product_id,candidate_ref,candidate_digest);
    stamp := greatest(clock_timestamp(),latest + interval '1 microsecond');
    body := jsonb_build_object('schemaVersion',2,'action',command_kind,'productId',product_id,'commandKey',command_key,
      'candidateRef',candidate_ref,'candidateDigest',candidate_digest,'reason',p_command->'reason');
    IF command_kind='approve' THEN
      body := body || jsonb_build_object('postStateDigest',seal_digest);
    END IF;
    fingerprint := encode(sha256(convert_to(public.catalog_publication_canonical(jsonb_build_array(body,actor_id),0),'UTF8')),'hex');
    receipt := public.catalog_publication_canonical(body || jsonb_build_object('actorId',actor_id,
      'fingerprint',fingerprint,'decidedAt',to_char(stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),0);
    INSERT INTO public.catalog_publication_decisions
      (id,product_id,candidate_ref,candidate_digest,candidate_reference_digest,action,actor_id,command_key,
       fingerprint,reason,post_state_canonical_text,post_state_digest,decided_at)
    VALUES (new_id,product_id,candidate_ref,candidate_digest,
      encode(sha256(convert_to(public.catalog_publication_canonical(jsonb_build_array(candidate_ref,candidate_digest),0),'UTF8')),'hex'),
      command_kind,actor_id,command_key,fingerprint,p_command->>'reason',seal,seal_digest,stamp);
    INSERT INTO public.catalog_operator_receipts(kind,scope_id,command_key,fingerprint,actor_id,result)
    VALUES(command_kind,product_id,command_key,fingerprint,actor_id,receipt);
    RETURN receipt;
  END IF;
  IF command_kind = 'assess_price_v2' THEN
    IF public.catalog_price_basis_gate('command_invalid') IS NULL THEN
      IF current_setting('transaction_isolation') <> 'repeatable read' OR current_setting('transaction_read_only') <> 'on' THEN
        RAISE EXCEPTION 'catalog_publication_isolation_unsupported' USING ERRCODE='22023',
          DETAIL='isolation', HINT='Restart Prepare in REPEATABLE READ READ ONLY or the locked operation in READ COMMITTED READ WRITE.';
      END IF;
      RETURN public.catalog_publication_assess_prices_v2(p_command);
    END IF;
  END IF;
  IF command_kind IS DISTINCT FROM 'publish' THEN
    RAISE EXCEPTION 'catalog_publication_candidate_invalid' USING ERRCODE='22023';
  END IF;
  -- Direct issuance takes the same fences as the publication host.
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog-publication-candidate:' ||
    public.catalog_publication_canonical(to_jsonb(candidate_ref),0),0));
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog-publication-command:' ||
    public.catalog_publication_canonical(jsonb_build_array(product_id,command_key),0),0));
  SELECT r.* INTO saved FROM public.catalog_operator_receipts r
    WHERE (r.scope_id,r.command_key)=(product_id,command_key);
  IF FOUND THEN
    IF saved.actor_id IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'operator_mismatch' USING ERRCODE='42501', CONSTRAINT='operator_mismatch';
    END IF;
    IF saved.kind<>command_kind OR saved.fingerprint IS DISTINCT FROM p_command->>'fingerprint'
      OR saved.fingerprint IS DISTINCT FROM encode(sha256(convert_to(public.catalog_publication_canonical(jsonb_build_array(
        jsonb_build_object('schemaVersion',2,'action',command_kind,'productId',product_id,'commandKey',command_key,
          'candidateRef',candidate_ref,'candidateDigest',candidate_digest,'expectedHead',p_command->'expectedHead','changes',p_command->'changes'),actor_id),0),'UTF8')),'hex') THEN
      RAISE EXCEPTION 'catalog_publication_command_key_reused' USING ERRCODE='23514', CONSTRAINT='catalog_publication_command_key_reused';
    END IF;
    RETURN public.catalog_publication_assert_receipt(product_id,command_key);
  END IF;

  authored := public.catalog_publication_candidate_source(product_id,candidate_ref,candidate_digest);
  price_context := authored #> '{publication,evidence,priceContext}';
  operations := public.catalog_publication_price_operations_v2(authored);
  price_v2 := price_context IS NOT NULL OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(operations) item WHERE item #> '{operation,schemaVersion}'='2');
  IF price_v2 THEN
    IF current_setting('transaction_isolation') <> 'read committed' OR current_setting('transaction_read_only') <> 'off' THEN
      RAISE EXCEPTION 'catalog_publication_isolation_unsupported' USING ERRCODE='22023',
        DETAIL='isolation', HINT='Restart Prepare in REPEATABLE READ READ ONLY or the locked operation in READ COMMITTED READ WRITE.';
    END IF;
    IF public.catalog_price_basis_gate('command_invalid') IS NOT NULL THEN
      RAISE EXCEPTION 'command_invalid' USING ERRCODE='23514', CONSTRAINT='command_invalid';
    END IF;
    SELECT d.* INTO draft FROM public.catalog_draft_heads d
      WHERE d.draft_id=split_part(substr(candidate_ref,4),'@',1)::uuid FOR NO KEY UPDATE;
    IF NOT FOUND OR draft.product_id<>product_id OR draft.status<>'open'
      OR draft.revision::text<>split_part(split_part(candidate_ref,'/',1),'@',2) THEN
      RAISE EXCEPTION 'catalog_publication_draft_advanced' USING ERRCODE='23514', CONSTRAINT='catalog_publication_draft_advanced';
    END IF;
    PERFORM public.catalog_publication_lock_projection();
    PERFORM 1 FROM public.catalog_products p WHERE p.id=product_id FOR NO KEY UPDATE NOWAIT;
    SELECT h.publication_id INTO prospective.previous_id FROM public.catalog_publication_heads h
      WHERE h.product_id=product_id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM public.catalog_skus s WHERE s.product_id=product_id ORDER BY s.id FOR NO KEY UPDATE NOWAIT;
    PERFORM public.catalog_publication_assert_head(product_id,false);
    IF nullif(p_command->'expectedHead','null'::jsonb) IS DISTINCT FROM
       public.catalog_publication_head_ref(product_id,prospective.previous_id)
      OR candidate_ref IS DISTINCT FROM 'v1:' || draft.draft_id || '@' || draft.revision || '/' ||
        coalesce(prospective.previous_id || '@' || (p_command #>> '{expectedHead,revision}'),'unpublished')
      OR product->'id' IS DISTINCT FROM to_jsonb(product_id)
      OR product->'type' IS DISTINCT FROM authored #> '{product,type}'
      OR product->'source' IS DISTINCT FROM (SELECT jsonb_build_object(
        'draftId',d.draft_id,'revision',d.revision,'commandKey',d.command_key,'fingerprint',d.fingerprint)
        FROM public.catalog_draft_revisions d WHERE (d.draft_id,d.revision)=(draft.draft_id,draft.revision)) THEN
      RAISE EXCEPTION 'catalog_publication_candidate_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_candidate_invalid';
    END IF;
    IF EXISTS (SELECT 1 FROM public.catalog_publications p
      WHERE (p.product_id,p.candidate_ref,p.candidate_digest)=(product_id,candidate_ref,candidate_digest)) THEN
      RAISE EXCEPTION 'catalog_publication_candidate_already_issued'
        USING ERRCODE='23514', CONSTRAINT='catalog_publication_candidate_already_issued';
    END IF;
  END IF;

  dialect := CASE WHEN authored->'schemaVersion'='4'::jsonb THEN 3 ELSE 2 END;
  IF (previous_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.catalog_publications p
    WHERE (p.product_id,p.id)=(product_id,previous_id) AND p.canonical_state::jsonb->'schemaVersion'=to_jsonb(dialect)
  )) THEN
    IF dialect=3 THEN
      RAISE EXCEPTION 'catalog_lifecycle_evidence_unavailable' USING ERRCODE='23514', CONSTRAINT='catalog_lifecycle_evidence_unavailable';
    END IF;
    RAISE EXCEPTION 'catalog_lifecycle_raw_status_fenced' USING ERRCODE='23514', CONSTRAINT='catalog_lifecycle_raw_status_fenced';
  END IF;
  IF dialect=3 AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(authored #> '{publication,operations}') op
    WHERE op->>'op' IN ('set_product_lifecycle','set_sku_lifecycle') AND op->>'state'='archived'
  ) THEN PERFORM public.catalog_lifecycle_assert_archive(product_id); END IF;

  -- Derive new references from accepted facts. Unchanged SKU revisions keep their original bytes.
  WITH prior AS (
    SELECT reference FROM public.catalog_publications p
    CROSS JOIN LATERAL jsonb_array_elements(p.canonical_state::jsonb->'skus') AS ref(reference)
    WHERE (p.product_id,p.id)=(product_id,previous_id)
  ), evaluated AS MATERIALIZED (
    SELECT facts, facts->>'id' AS sku_id, public.catalog_publication_canonical(facts,0) AS canonical
    FROM jsonb_array_elements(p_command->'skus') AS accepted(facts)
  ), digested AS (
    SELECT evaluated.*, encode(sha256(convert_to(canonical,'UTF8')),'hex') AS digest FROM evaluated
  ), delta AS MATERIALIZED (
    SELECT sku_id, facts->>'code' AS code, canonical, digest, gen_random_uuid() AS id,
      coalesce((prior.reference->>'revision')::integer,0)+1 AS revision,
      row_number() OVER (ORDER BY sku_id COLLATE "C") AS ordinal
    FROM digested LEFT JOIN prior ON prior.reference->>'skuId'=sku_id WHERE prior.reference->>'digest' IS DISTINCT FROM digest
  )
  SELECT coalesce(jsonb_agg(coalesce(prior.reference, '{}'::jsonb) || CASE WHEN delta.id IS NULL THEN '{}'::jsonb ELSE
      jsonb_build_object('skuId',d.sku_id,'revisionId',delta.id,'revision',delta.revision,'digest',delta.digest) END
      ORDER BY d.sku_id COLLATE "C"),'[]'::jsonb),
    coalesce(jsonb_agg(to_jsonb(delta)) FILTER (WHERE delta.id IS NOT NULL),'[]'::jsonb)
  INTO roster,changed FROM digested d LEFT JOIN prior ON prior.reference->>'skuId'=d.sku_id
  LEFT JOIN delta ON delta.sku_id=d.sku_id;

  IF price_v2 THEN
    prospective.id := new_id;
    prospective.product_id := product_id;
    prospective.candidate_ref := candidate_ref;
    prospective.candidate_digest := candidate_digest;
    prospective.approval_id := (p_command->>'approvalId')::uuid;
    SELECT d.* INTO approval FROM public.catalog_publication_decisions d WHERE d.id=prospective.approval_id;
    prospective.committed_at := greatest(clock_timestamp(),approval.decided_at);
    body := jsonb_build_object('schemaVersion',dialect,'product',product,'skus',(
      SELECT coalesce(jsonb_agg(jsonb_build_object('skuId',r->'skuId','digest',r->'digest') ORDER BY r->>'skuId' COLLATE "C"),'[]')
      FROM jsonb_array_elements(roster) r));
    PERFORM public.catalog_publication_assert_candidate(NULL,prospective,body);
    IF approval.id IS NULL THEN
      RAISE EXCEPTION 'catalog_publication_approval_wrong' USING ERRCODE='23514', CONSTRAINT='catalog_publication_approval_wrong';
    END IF;
    PERFORM public.catalog_publication_assert_receipt(product_id,approval.command_key);
    approved_state := public.catalog_publication_canonical(body,0);
    IF approval.post_state_digest IS DISTINCT FROM encode(sha256(convert_to(approved_state,'UTF8')),'hex') THEN
      RAISE EXCEPTION 'catalog_publication_post_state_changed' USING ERRCODE='23514', CONSTRAINT='catalog_publication_post_state_changed';
    END IF;

    SELECT public.catalog_publication_manifest_text(p.product_id,p.canonical_state,p.digest,false)::jsonb
      INTO previous_manifest FROM public.catalog_publications p WHERE (p.product_id,p.id)=(product_id,previous_id);
  END IF;
  INSERT INTO public.catalog_sku_revisions(id,sku_id,sku_code,product_id,revision,publication_id,issue_ordinal,full_facts,digest)
  SELECT id,sku_id,code,product_id,revision,new_id,ordinal,canonical,digest
  FROM jsonb_to_recordset(changed) AS item(id uuid,sku_id uuid,code text,revision integer,ordinal integer,canonical text,digest text);

  IF price_v2 THEN
    evidence := jsonb_build_object('lane','issuance','actor',actor_id,'issueId',new_id);
    plan := public.catalog_publication_decide_prices_v2(
      public.catalog_publication_price_revision_facts_v2(product_id,previous_manifest),
      public.catalog_publication_price_revision_facts_v2(product_id,jsonb_build_object('product',product,'skus',roster)),
      operations,price_context,evidence,NULL)->'plan';
    -- Reserve the validated receipt set before entering the price fence.
    FOR operation IN SELECT t->'operation' FROM jsonb_array_elements(plan) t
      ORDER BY convert_to(t #>> '{operation,commandKey}','UTF8') LOOP
      command_text := public.catalog_publication_canonical(operation,0);
      child_results := child_results || jsonb_build_object(operation->>'commandKey',
        public.catalog_price_setup_claim(command_text,encode(sha256(convert_to(command_text,'UTF8')),'hex')));
    END LOOP;
    evidence := evidence || jsonb_build_object('plan',plan);
    PERFORM public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,price_context,
      evidence || jsonb_build_object('claims',child_results),NULL);
    tax_class := public.catalog_publication_lock_price_plan_v2(plan,product,price_context);
    at_price := clock_timestamp();
    evidence := evidence || jsonb_build_object('taxClass',tax_class);
    evidence := evidence || jsonb_build_object('claims',child_results);
    verdict := public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,price_context,evidence,at_price);

    readiness_before := public.commerce_offer_policy_v2_readiness();
    FOR mutation IN SELECT value FROM jsonb_array_elements(verdict->'mutations') LOOP
      PERFORM public.catalog_price_setup_mutate_claimed(mutation->'claim',at_price,mutation->'publication');
    END LOOP;
    PERFORM public.catalog_publication_decide_prices_v2(NULL,NULL,NULL,price_context,evidence || jsonb_build_object('written',true),at_price);
    SELECT coalesce(jsonb_agg(code ORDER BY n),'[]') INTO added
    FROM jsonb_array_elements_text(public.commerce_offer_policy_v2_readiness()->'reasons') WITH ORDINALITY r(code,n)
    WHERE NOT (readiness_before->'reasons' ? code) AND code<>'catalog_1490_legacy_1340_invalid';
    IF jsonb_array_length(added)>0 THEN
      RAISE EXCEPTION 'catalog_price_setup_readiness_would_fail' USING ERRCODE='55000', DETAIL=added::text;
    END IF;
  END IF;

  SELECT greatest(clock_timestamp(),d.decided_at) INTO STRICT stamp FROM public.catalog_publication_decisions d
    WHERE d.id=(p_command->>'approvalId')::uuid;
  fingerprint := p_command->>'fingerprint';
  manifest := public.catalog_publication_canonical(jsonb_build_object('schemaVersion',dialect,'product',product,'skus',roster),0);
  manifest_digest := encode(sha256(convert_to(manifest,'UTF8')),'hex');
  INSERT INTO public.catalog_publications
    (id,product_id,revision,issued_count,approval_id,command_fingerprint,previous_id,draft_id,draft_revision,
     command_key,candidate_ref,candidate_digest,document_revision_id,canonical_state,digest,actor_id,committed_at)
  VALUES (new_id,product_id,next_revision,jsonb_array_length(changed),(p_command->>'approvalId')::uuid,fingerprint,
    previous_id,(product #>> '{source,draftId}')::uuid,(product #>> '{source,revision}')::integer,
    command_key,candidate_ref,candidate_digest,(product #>> '{document,id}')::uuid,manifest,manifest_digest,actor_id,stamp);

  head := public.catalog_publication_head_ref(product_id,new_id);
  SELECT coalesce(jsonb_agg(jsonb_build_object('productId',product_id,'variantId',r.sku_id,'sku',r.sku_code,
    'state',coalesce(r.full_facts::jsonb->>'lifecycleState',CASE WHEN r.full_facts::jsonb->>'status'='archived' THEN 'withdrawn' ELSE r.full_facts::jsonb->>'status' END),
    'variantRevision',r.revision,'publicationHead',head,
    'draftRef',jsonb_build_object('draftId',product #> '{source,draftId}','revision',product #> '{source,revision}'))
    ORDER BY r.issue_ordinal),'[]'::jsonb) INTO changed
  FROM public.catalog_sku_revisions r WHERE r.publication_id=new_id;
  receipt := public.catalog_publication_canonical(jsonb_build_object('schemaVersion',dialect,'productId',product_id,
    'commandKey',command_key,'fingerprint',fingerprint,'actorId',actor_id,'head',head,'previousHead',p_command->'expectedHead',
    'publicationDigest',manifest_digest,'committedAt',to_char(stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'changes',changed),0);
  INSERT INTO public.catalog_operator_receipts(kind,scope_id,command_key,fingerprint,actor_id,publication_id,result)
  VALUES(command_kind,product_id,command_key,fingerprint,actor_id,new_id,receipt);
  INSERT INTO public.catalog_publication_heads AS h(product_id,publication_id,revision)
  VALUES(product_id,new_id,next_revision) ON CONFLICT ON CONSTRAINT catalog_publication_heads_pkey
  DO UPDATE SET publication_id=EXCLUDED.publication_id,revision=EXCLUDED.revision;
  INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload)
  VALUES('catalog.publication',product_id,'catalog.publication.committed',new_id::text,
    jsonb_build_object('schemaVersion',1,'productId',product_id,'head',head,'digest',manifest_digest));
  RETURN receipt;
END;
$$;
DO $qualified_security_definer$
BEGIN
  IF EXISTS (SELECT 1 FROM ONLY public.platform_schema_migrations
    WHERE catalog_path OPERATOR(pg_catalog.=) 'db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql'::pg_catalog.text
      AND sha256 OPERATOR(pg_catalog.=) 'baf0999ba0d8dce9734282c71e4c796514e974f0e42b1fb9089e5c381c742bd8'::pg_catalog.text)
  THEN
    ALTER FUNCTION public.catalog_publication_record_command(jsonb) SECURITY DEFINER;
  END IF;
END
$qualified_security_definer$;
